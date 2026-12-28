-- Issue #1267 regression: public tracking polls must not take a row lock on public.shipments.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(15);

-- 1-3) Definition and privilege invariants
SELECT ok(
  regexp_replace(
    pg_get_functiondef('public.public_tracking_live_payload_v1(uuid,jsonb)'::regprocedure),
    '--[^\n]*',
    '',
    'g'
  ) !~* '\yFOR\s+(NO\s+KEY\s+|KEY\s+)?(UPDATE|SHARE)\y',
  'public_tracking_live_payload_v1 does not lock the shipment row with FOR SHARE or FOR UPDATE'
);
SELECT ok(
  has_function_privilege('service_role', 'public.public_tracking_live_payload_v1(uuid,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.public_tracking_live_payload_v1(uuid,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.public_tracking_live_payload_v1(uuid,jsonb)', 'EXECUTE'),
  'public_tracking_live_payload_v1 remains executable by service_role only'
);
SELECT ok(
  (SELECT prosecdef
     AND proconfig @> ARRAY['search_path=pg_catalog, pg_temp']
     AND has_function_privilege('ui_rpc_executor', oid, 'EXECUTE')
     AND NOT has_function_privilege('anon', oid, 'EXECUTE')
     AND NOT has_function_privilege('authenticated', oid, 'EXECUTE')
     AND NOT has_function_privilege('service_role', oid, 'EXECUTE')
   FROM pg_proc
   WHERE oid = 'public.remove_ended_public_tracking_live_cell_v1()'::regprocedure),
  'remove_ended_public_tracking_live_cell_v1 preserves definer search_path and postgres/ui_rpc_executor grants'
);

CREATE FUNCTION pg_temp.check_public_tracking_poll_no_shipment_lock()
RETURNS SETOF text
LANGUAGE plpgsql
AS $$
DECLARE
  v_org uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_driver uuid := gen_random_uuid();
  v_run uuid := gen_random_uuid();
  v_shipment uuid := gen_random_uuid();
  v_token text := gen_random_uuid()::text;
  v_input jsonb := jsonb_build_object('session_token', v_token, 'ip_hash', gen_random_uuid());
  v_cooldown_run uuid := gen_random_uuid();
  v_cooldown_shipment uuid := gen_random_uuid();
  v_cooldown_token text := gen_random_uuid()::text;
  v_cooldown_input jsonb := jsonb_build_object('session_token', v_cooldown_token, 'ip_hash', gen_random_uuid());
  v_policy jsonb;
  v_time timestamptz := date_trunc('month', now()) + interval '3 days';
  v_live jsonb;
  v_first_cell jsonb;
  v_second_cell jsonb;
  v_first_sampled timestamptz;
  v_second_sampled timestamptz;
  v_xmax_before text;
  v_xmax_after text;
  v_ins_before bigint;
  v_upd_before bigint;
  v_ins_after bigint;
  v_upd_after bigint;
  v_lock_key bigint;
  v_has_advisory boolean;
  v_cell_exists boolean;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Tracking lock test', 'tracking-lock-' || left(v_org::text, 8));
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'Tracking lock client', 'tracking-lock-' || left(v_client::text, 8), 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, access_scope_type)
  VALUES (v_driver, v_org, 'driver-lock-' || left(v_driver::text, 8) || '@example.com', 'Fixture', 'tenant');
  PERFORM set_config('app.organization_onboarding_source', '', true);
  PERFORM public.bootstrap_tenant_onboarding_v1(v_org, 'pgtap:tracking-live-no-lock');

  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status)
  VALUES (v_shipment, v_org, v_client, 'NOLOCK-' || left(v_shipment::text, 8), 'delivery', 'out_for_delivery');

  INSERT INTO public.route_runs (id, organization_id, driver_user_id, status, started_at)
  VALUES (v_run, v_org, v_driver, 'in_progress', v_time - interval '15 minutes');

  INSERT INTO public.route_stops
    (id, organization_id, route_run_id, client_id, shipment_id, sequence_order, planned_window_start_at, planned_window_end_at)
  VALUES
    (gen_random_uuid(), v_org, v_run, v_client, v_shipment, 1, v_time, v_time + interval '1 hour');

  INSERT INTO public.tracking_sessions (organization_id, client_id, shipment_id, token, expires_at)
  VALUES (v_org, v_client, v_shipment, v_token, v_time + interval '1 hour');

  INSERT INTO public.location_pings (organization_id, route_run_id, actor_user_id, coordinates, captured_at)
  VALUES (v_org, v_run, v_driver, ST_SetSRID(ST_MakePoint(46.6753, 24.7136), 4326)::geography, v_time);

  PERFORM set_config('platform.now_override', v_time::text, true);
  v_policy := public.public_tracking_policy_v1(jsonb_build_object('organization_id', v_org, 'client_id', v_client));

  -- Each poll runs inside a rolled-back subtransaction (PT001) so the parent fixture's
  -- FK FOR KEY SHARE lock (xmax = parent xid) is isolated from the poll call: any FOR SHARE
  -- or stronger row lock acquired by the poll upgrades xmax to a new MultiXactId and never
  -- leaks into subsequent assertions.

  -- 4-5) Non-area poll (area_enabled = false): read-only, leaves shipment xmax untouched.
  SELECT s.xmax::text INTO STRICT v_xmax_before
  FROM public.shipments s WHERE s.id = v_shipment AND s.client_id = v_client;
  v_ins_before := COALESCE((
    SELECT n_tup_ins FROM pg_stat_xact_user_tables
    WHERE schemaname = 'public' AND relname = 'public_tracking_live_cells'
  ), 0);
  v_upd_before := COALESCE((
    SELECT n_tup_upd FROM pg_stat_xact_user_tables
    WHERE schemaname = 'public' AND relname = 'public_tracking_live_cells'
  ), 0);

  BEGIN
    EXECUTE 'SET LOCAL ROLE service_role';
    v_live := api.public_tracking_live_session_v1(v_input) #> '{tracking,live_delivery}';
    RESET ROLE;
    SELECT s.xmax::text INTO STRICT v_xmax_after
    FROM public.shipments s WHERE s.id = v_shipment AND s.client_id = v_client;
    v_ins_after := COALESCE((
      SELECT n_tup_ins FROM pg_stat_xact_user_tables
      WHERE schemaname = 'public' AND relname = 'public_tracking_live_cells'
    ), 0);
    v_upd_after := COALESCE((
      SELECT n_tup_upd FROM pg_stat_xact_user_tables
      WHERE schemaname = 'public' AND relname = 'public_tracking_live_cells'
    ), 0);
    RAISE EXCEPTION USING ERRCODE = 'PT001';
  EXCEPTION WHEN sqlstate 'PT001' THEN
    NULL;
  END;

  RETURN NEXT is(v_live->>'status', 'hidden', 'default policy poll still returns hidden live delivery');
  RETURN NEXT ok(
    v_xmax_after = v_xmax_before AND v_ins_after = v_ins_before AND v_upd_after = v_upd_before,
    'non-area poll acquires no shipment row lock and leaves shipment xmax untouched'
  );

  -- Enable live area publishing.
  v_policy := v_policy || '{"live_delivery":{
    "eta_enabled":true,"area_enabled":true,"max_stops_ahead":2,
    "stale_after_seconds":120,"eta_window_minutes":20,"grid_m":500
  }}'::jsonb;
  PERFORM public.upsert_settings_value_v1('public_tracking_policy', 'tenant', v_org,
    v_policy, 1, 'pgtap enable live area for lock test');

  -- 6-7) Initial live poll creates the cell without upgrading the shipment tuple lock beyond FK key-share.
  SELECT s.xmax::text INTO STRICT v_xmax_before
  FROM public.shipments s WHERE s.id = v_shipment AND s.client_id = v_client;

  BEGIN
    EXECUTE 'SET LOCAL ROLE service_role';
    v_live := api.public_tracking_live_session_v1(v_input) #> '{tracking,live_delivery}';
    RESET ROLE;
    v_first_cell := v_live->'area';
    SELECT sampled_at INTO STRICT v_first_sampled
    FROM public.public_tracking_live_cells WHERE client_id = v_client AND shipment_id = v_shipment;
    SELECT s.xmax::text INTO STRICT v_xmax_after
    FROM public.shipments s WHERE s.id = v_shipment AND s.client_id = v_client;
    RAISE EXCEPTION USING ERRCODE = 'PT001';
  EXCEPTION WHEN sqlstate 'PT001' THEN
    NULL;
  END;

  RETURN NEXT ok(v_live->>'status' = 'live' AND v_first_cell IS NOT NULL AND v_first_cell <> 'null'::jsonb,
    'initial live poll publishes the coarse cell');
  RETURN NEXT is(v_xmax_after, v_xmax_before,
    'initial live poll does not acquire FOR SHARE or stronger lock on the shipment tuple');

  -- Persist the published cell in the parent transaction (FK key-share only) for cached and refresh polls.
  INSERT INTO public.public_tracking_live_cells
    (client_id, shipment_id, route_run_id, actor_user_id, captured_at, sampled_at, bounds)
  VALUES
    (v_client, v_shipment, v_run, v_driver, v_time, v_first_sampled, v_first_cell);

  -- 8-9) Cache-hit poll within 60 seconds: read-only fast path, zero shipment row lock, preserves cell.
  INSERT INTO public.location_pings (organization_id, route_run_id, actor_user_id, coordinates, captured_at)
  VALUES (v_org, v_run, v_driver, ST_SetSRID(ST_MakePoint(46.7053, 24.7436), 4326)::geography, v_time + interval '30 seconds');
  PERFORM set_config('platform.now_override', (v_time + interval '30 seconds')::text, true);

  SELECT s.xmax::text INTO STRICT v_xmax_before
  FROM public.shipments s WHERE s.id = v_shipment AND s.client_id = v_client;
  v_ins_before := COALESCE((
    SELECT n_tup_ins FROM pg_stat_xact_user_tables
    WHERE schemaname = 'public' AND relname = 'public_tracking_live_cells'
  ), 0);
  v_upd_before := COALESCE((
    SELECT n_tup_upd FROM pg_stat_xact_user_tables
    WHERE schemaname = 'public' AND relname = 'public_tracking_live_cells'
  ), 0);

  BEGIN
    EXECUTE 'SET LOCAL ROLE service_role';
    v_live := api.public_tracking_live_session_v1(v_input) #> '{tracking,live_delivery}';
    RESET ROLE;
    SELECT s.xmax::text INTO STRICT v_xmax_after
    FROM public.shipments s WHERE s.id = v_shipment AND s.client_id = v_client;
    SELECT sampled_at INTO STRICT v_second_sampled
    FROM public.public_tracking_live_cells WHERE client_id = v_client AND shipment_id = v_shipment;
    v_ins_after := COALESCE((
      SELECT n_tup_ins FROM pg_stat_xact_user_tables
      WHERE schemaname = 'public' AND relname = 'public_tracking_live_cells'
    ), 0);
    v_upd_after := COALESCE((
      SELECT n_tup_upd FROM pg_stat_xact_user_tables
      WHERE schemaname = 'public' AND relname = 'public_tracking_live_cells'
    ), 0);
    RAISE EXCEPTION USING ERRCODE = 'PT001';
  EXCEPTION WHEN sqlstate 'PT001' THEN
    NULL;
  END;

  RETURN NEXT ok(v_live->>'status' = 'live' AND v_live->'area' = v_first_cell AND v_second_sampled = v_first_sampled,
    'cached poll within 60s returns the existing cell without rewriting sampled_at');
  RETURN NEXT ok(
    v_xmax_after = v_xmax_before AND v_ins_after = v_ins_before AND v_upd_after = v_upd_before,
    'cached poll within 60s takes zero row lock on the shipment tuple'
  );

  -- 10-12) Periodic 60-second refresh poll: UPDATEs live_cells in place with zero shipment row lock
  -- and coordinates via the per-shipment transaction advisory lock.
  PERFORM set_config('platform.now_override', (v_time + interval '60 seconds')::text, true);
  v_lock_key := pg_catalog.hashtextextended(
    'public_tracking_live_cell:' || v_client::text || ':' || v_shipment::text,
    0::bigint
  );
  SELECT s.xmax::text INTO STRICT v_xmax_before
  FROM public.shipments s WHERE s.id = v_shipment AND s.client_id = v_client;
  v_ins_before := COALESCE((
    SELECT n_tup_ins FROM pg_stat_xact_user_tables
    WHERE schemaname = 'public' AND relname = 'public_tracking_live_cells'
  ), 0);
  v_upd_before := COALESCE((
    SELECT n_tup_upd FROM pg_stat_xact_user_tables
    WHERE schemaname = 'public' AND relname = 'public_tracking_live_cells'
  ), 0);

  BEGIN
    EXECUTE 'SET LOCAL ROLE service_role';
    v_live := api.public_tracking_live_session_v1(v_input) #> '{tracking,live_delivery}';
    RESET ROLE;
    v_second_cell := v_live->'area';
    SELECT s.xmax::text INTO STRICT v_xmax_after
    FROM public.shipments s WHERE s.id = v_shipment AND s.client_id = v_client;
    SELECT sampled_at INTO STRICT v_second_sampled
    FROM public.public_tracking_live_cells WHERE client_id = v_client AND shipment_id = v_shipment;
    v_ins_after := COALESCE((
      SELECT n_tup_ins FROM pg_stat_xact_user_tables
      WHERE schemaname = 'public' AND relname = 'public_tracking_live_cells'
    ), 0);
    v_upd_after := COALESCE((
      SELECT n_tup_upd FROM pg_stat_xact_user_tables
      WHERE schemaname = 'public' AND relname = 'public_tracking_live_cells'
    ), 0);
    SELECT EXISTS (
      SELECT 1 FROM pg_locks
      WHERE pid = pg_backend_pid()
        AND locktype = 'advisory'
        AND objsubid = 1
        AND ((classid::bigint << 32) | (objid::bigint & x'ffffffff'::bigint)) = v_lock_key
    ) INTO v_has_advisory;
    RAISE EXCEPTION USING ERRCODE = 'PT001';
  EXCEPTION WHEN sqlstate 'PT001' THEN
    NULL;
  END;

  RETURN NEXT ok(v_live->>'status' = 'live' AND v_second_cell <> v_first_cell
    AND v_second_sampled = v_time + interval '60 seconds',
    'refresh poll after 60s updates the live cell to the new coarse bounds');
  RETURN NEXT ok(
    v_xmax_after = v_xmax_before AND v_ins_after = v_ins_before AND v_upd_after = v_upd_before + 1,
    'periodic 60s live cell refresh takes zero row lock on the shipment tuple'
  );
  RETURN NEXT ok(v_has_advisory,
    'live cell refresh coordinates via the per-shipment transaction advisory lock');

  -- 13-15) Leaving out_for_delivery removes the cell, writes the cooldown, and enforces cooldown
  -- without locking the shipment tuple (using an independent shipment so prior probes cannot mask it).
  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status)
  VALUES (v_cooldown_shipment, v_org, v_client, 'NOLOCK-CD-' || left(v_cooldown_shipment::text, 8), 'delivery', 'out_for_delivery');

  INSERT INTO public.route_runs (id, organization_id, driver_user_id, status, started_at)
  VALUES (v_cooldown_run, v_org, v_driver, 'in_progress', v_time - interval '15 minutes');

  INSERT INTO public.route_stops
    (id, organization_id, route_run_id, client_id, shipment_id, sequence_order, planned_window_start_at, planned_window_end_at)
  VALUES
    (gen_random_uuid(), v_org, v_cooldown_run, v_client, v_cooldown_shipment, 1, v_time, v_time + interval '1 hour');

  INSERT INTO public.tracking_sessions (organization_id, client_id, shipment_id, token, expires_at)
  VALUES (v_org, v_client, v_cooldown_shipment, v_cooldown_token, v_time + interval '1 hour');

  INSERT INTO public.location_pings (organization_id, route_run_id, actor_user_id, coordinates, captured_at)
  VALUES (v_org, v_cooldown_run, v_driver, ST_SetSRID(ST_MakePoint(46.7053, 24.7436), 4326)::geography, v_time + interval '90 seconds');

  INSERT INTO public.public_tracking_live_cells
    (client_id, shipment_id, route_run_id, actor_user_id, captured_at, sampled_at, bounds)
  VALUES
    (v_client, v_cooldown_shipment, v_cooldown_run, v_driver, v_time + interval '90 seconds', v_time + interval '60 seconds', v_second_cell);

  UPDATE public.shipments SET status = 'delivered' WHERE id = v_cooldown_shipment AND client_id = v_client;
  RETURN NEXT ok(
    NOT EXISTS (SELECT 1 FROM public.public_tracking_live_cells WHERE client_id = v_client AND shipment_id = v_cooldown_shipment)
    AND EXISTS (SELECT 1 FROM public.public_tracking_live_cell_cooldowns
      WHERE client_id = v_client AND shipment_id = v_cooldown_shipment AND sampled_at = v_time + interval '60 seconds'),
    'leaving out_for_delivery removes the live cell and preserves the cooldown timestamp'
  );

  UPDATE public.shipments SET status = 'out_for_delivery' WHERE id = v_cooldown_shipment AND client_id = v_client;
  PERFORM set_config('platform.now_override', (v_time + interval '90 seconds')::text, true);
  SELECT s.xmax::text INTO STRICT v_xmax_before
  FROM public.shipments s WHERE s.id = v_cooldown_shipment AND s.client_id = v_client;

  BEGIN
    EXECUTE 'SET LOCAL ROLE service_role';
    v_live := api.public_tracking_live_session_v1(v_cooldown_input) #> '{tracking,live_delivery}';
    RESET ROLE;
    SELECT s.xmax::text INTO STRICT v_xmax_after
    FROM public.shipments s WHERE s.id = v_cooldown_shipment AND s.client_id = v_client;
    SELECT EXISTS (
      SELECT 1 FROM public.public_tracking_live_cells
      WHERE client_id = v_client AND shipment_id = v_cooldown_shipment
    ) INTO v_cell_exists;
    RAISE EXCEPTION USING ERRCODE = 'PT001';
  EXCEPTION WHEN sqlstate 'PT001' THEN
    NULL;
  END;

  RETURN NEXT ok(v_live->>'status' = 'hidden' AND v_live->'area' = 'null'::jsonb AND NOT v_cell_exists,
    'reactivation inside the cooldown window hides the area without publishing a new cell');
  RETURN NEXT is(v_xmax_after, v_xmax_before,
    'cooldown-blocked reactivation poll takes zero row lock on the shipment tuple');
END;
$$;

SELECT * FROM pg_temp.check_public_tracking_poll_no_shipment_lock();
SELECT * FROM finish();
ROLLBACK;
