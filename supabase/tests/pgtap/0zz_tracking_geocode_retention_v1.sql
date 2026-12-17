-- Test file: 0zz_tracking_geocode_retention_v1.sql
-- Purpose: Fixed-clock synthetic-data verification of Phase 1 Row 3 privacy retention (#295):
--   - 30-day purge for expired tracking_sessions and public_tracking_access_events
--   - 90-day hard cap for geocodes cleanup, cache writes, and cache reads
--   - Deny-by-default EXECUTE grants, bounded batching, multi-tenant coverage, and worker/cron wiring

BEGIN;

SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(60);

-------------------------------------------------------------------------------
-- 1) Signatures, policy configuration, cron wiring, search_path, grants, bounds
-------------------------------------------------------------------------------

SELECT has_function(
  'public',
  'cleanup_expired_public_tracking_records_v1',
  ARRAY['integer', 'timestamp with time zone'],
  'cleanup_expired_public_tracking_records_v1(integer, timestamptz) exists'
);

SELECT has_function(
  'public',
  'cleanup_expired_geocodes_v2',
  ARRAY['integer', 'timestamp with time zone'],
  'cleanup_expired_geocodes_v2(integer, timestamptz) exists'
);

SELECT has_function(
  'public',
  'cleanup_expired_geocodes',
  ARRAY['integer'],
  'cleanup_expired_geocodes(integer) prior-release signature is preserved'
);

SELECT is(
  jsonb_build_object(
    'tracking_sessions_retention_days',
      (public.resolve_settings('maintenance_cleanup_policy', 'global', NULL)->>'tracking_sessions_retention_days')::int,
    'public_tracking_access_events_retention_days',
      (public.resolve_settings('maintenance_cleanup_policy', 'global', NULL)->>'public_tracking_access_events_retention_days')::int,
    'geocode_cache_max_retention_days',
      (public.resolve_settings('maintenance_cleanup_policy', 'global', NULL)->>'geocode_cache_max_retention_days')::int
  ),
  jsonb_build_object(
    'tracking_sessions_retention_days', 30,
    'public_tracking_access_events_retention_days', 30,
    'geocode_cache_max_retention_days', 90
  ),
  'maintenance_cleanup_policy global setting carries approved 30-day tracking and 90-day geocode limits'
);

SELECT is(
  (
    SELECT jsonb_build_object(
      'version', sr.version,
      'tracking_max', (sr.schema #>> '{properties,tracking_sessions_retention_days,maximum}')::int,
      'events_max', (sr.schema #>> '{properties,public_tracking_access_events_retention_days,maximum}')::int,
      'geocode_max', (sr.schema #>> '{properties,geocode_cache_max_retention_days,maximum}')::int
    )
    FROM public.schema_registry sr
    WHERE sr.category = 'maintenance_cleanup_policy'
      AND sr.is_active = TRUE
  ),
  jsonb_build_object(
    'version', 2,
    'tracking_max', 30,
    'events_max', 30,
    'geocode_max', 90
  ),
  'active maintenance_cleanup_policy schema v2 enforces approved retention ceilings'
);

SELECT is(
  (
    SELECT (sr.schema #>> '{properties,cache_ttl_minutes,maximum}')::int
    FROM public.schema_registry sr
    WHERE sr.category = 'geocoding_policy'
      AND sr.is_active = TRUE
  ),
  129600,
  'active geocoding_policy schema caps cache_ttl_minutes at 90 days (129600 minutes)'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM cron.job
    WHERE jobname = 'public_tracking_retention_cleanup'
      AND active AND username = current_user
      AND schedule = '7-59/15 * * * *'
      AND position('batch := public.cleanup_expired_public_tracking_records_v1();' IN command) > 0
  ),
  'public_tracking_retention_cleanup runs every 15 minutes'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM cron.job
    WHERE jobname = 'geocoding_cache_cleanup'
      AND schedule = '9 * * * *'
  ),
  'hourly geocoding_cache_cleanup pg_cron job stays scheduled'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM cron.job
    WHERE jobname = 'cache_cleanup_worker_tick'
      AND schedule = '0 3 * * 0'
  ),
  'weekly cache_cleanup_worker_tick pg_cron job stays scheduled'
);

SELECT ok(
  (SELECT 'search_path=pg_catalog, pg_temp' = ANY(proconfig)
   FROM pg_proc
   WHERE oid = 'public.cleanup_expired_public_tracking_records_v1(integer,timestamptz)'::regprocedure),
  'cleanup_expired_public_tracking_records_v1 pins search_path to pg_catalog, pg_temp'
);

SELECT ok(
  (SELECT 'search_path=pg_catalog, pg_temp' = ANY(proconfig)
   FROM pg_proc
   WHERE oid = 'public.cleanup_expired_geocodes_v2(integer,timestamptz)'::regprocedure),
  'cleanup_expired_geocodes_v2 pins search_path to pg_catalog, pg_temp'
);

SELECT ok(
  (SELECT 'search_path=pg_catalog, pg_temp' = ANY(proconfig)
   FROM pg_proc
   WHERE oid = 'public.cleanup_expired_geocodes(integer)'::regprocedure),
  'cleanup_expired_geocodes pins search_path to pg_catalog, pg_temp'
);

SELECT ok(
  NOT has_function_privilege('anon', 'public.cleanup_expired_public_tracking_records_v1(integer,timestamptz)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.cleanup_expired_public_tracking_records_v1(integer,timestamptz)', 'EXECUTE')
  AND NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
    WHERE p.oid = 'public.cleanup_expired_public_tracking_records_v1(integer,timestamptz)'::regprocedure
      AND acl.grantee = 0
      AND acl.privilege_type = 'EXECUTE'
  )
  AND has_function_privilege('service_role', 'public.cleanup_expired_public_tracking_records_v1(integer,timestamptz)', 'EXECUTE'),
  'cleanup_expired_public_tracking_records_v1 denies PUBLIC/anon/authenticated and grants service_role'
);

SELECT ok(
  NOT has_function_privilege('anon', 'public.cleanup_expired_geocodes_v2(integer,timestamptz)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.cleanup_expired_geocodes_v2(integer,timestamptz)', 'EXECUTE')
  AND NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
    WHERE p.oid = 'public.cleanup_expired_geocodes_v2(integer,timestamptz)'::regprocedure
      AND acl.grantee = 0
      AND acl.privilege_type = 'EXECUTE'
  )
  AND has_function_privilege('service_role', 'public.cleanup_expired_geocodes_v2(integer,timestamptz)', 'EXECUTE'),
  'cleanup_expired_geocodes_v2 denies PUBLIC/anon/authenticated and grants service_role'
);

SELECT ok(
  NOT has_function_privilege('anon', 'public.cleanup_expired_geocodes(integer)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.cleanup_expired_geocodes(integer)', 'EXECUTE')
  AND NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
    WHERE p.oid = 'public.cleanup_expired_geocodes(integer)'::regprocedure
      AND acl.grantee = 0
      AND acl.privilege_type = 'EXECUTE'
  )
  AND has_function_privilege('service_role', 'public.cleanup_expired_geocodes(integer)', 'EXECUTE'),
  'cleanup_expired_geocodes(integer) denies PUBLIC/anon/authenticated and grants service_role'
);

SELECT ok(
  NOT has_function_privilege('anon', 'public.run_cache_cleanup_worker()', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.run_cache_cleanup_worker()', 'EXECUTE')
  AND NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
    WHERE p.oid = 'public.run_cache_cleanup_worker()'::regprocedure
      AND acl.grantee = 0
      AND acl.privilege_type = 'EXECUTE'
  )
  AND has_function_privilege('service_role', 'public.run_cache_cleanup_worker()', 'EXECUTE'),
  'run_cache_cleanup_worker denies PUBLIC/anon/authenticated and grants service_role'
);

SELECT throws_ok(
  $$SELECT public.cleanup_expired_public_tracking_records_v1(0, '2026-12-17T12:00:00Z'::timestamptz)$$,
  '22023',
  'Public tracking retention cleanup batch must be between 1 and 50000',
  'cleanup_expired_public_tracking_records_v1 rejects batch limit < 1'
);

SELECT throws_ok(
  $$SELECT public.cleanup_expired_geocodes_v2(0, '2026-12-17T12:00:00Z'::timestamptz)$$,
  '22023',
  'Geocode cache cleanup batch must be between 1 and 50000',
  'cleanup_expired_geocodes_v2 rejects batch limit < 1'
);

-------------------------------------------------------------------------------
-- 2) Fixed-clock synthetic multi-tenant retention & geocode cap verification
-------------------------------------------------------------------------------

CREATE FUNCTION pg_temp.test_tracking_geocode_retention_v1()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $test$
DECLARE
  v_now TIMESTAMPTZ := '2026-12-17T12:00:00Z'::timestamptz;
  v_org_a UUID := gen_random_uuid();
  v_client_a UUID := gen_random_uuid();
  v_sender_a UUID := gen_random_uuid();
  v_ship_a UUID := gen_random_uuid();
  v_addr_a UUID := gen_random_uuid();
  v_addr_cap UUID := gen_random_uuid();

  v_org_b UUID := gen_random_uuid();
  v_client_b UUID := gen_random_uuid();
  v_sender_b UUID := gen_random_uuid();
  v_ship_b UUID := gen_random_uuid();
  v_addr_b UUID := gen_random_uuid();

  -- Tracking sessions
  v_ts_a_due UUID := gen_random_uuid();
  v_ts_a_boundary UUID := gen_random_uuid();
  v_ts_a_fresh_expired UUID := gen_random_uuid();
  v_ts_a_active UUID := gen_random_uuid();
  v_ts_b_due UUID := gen_random_uuid();
  v_ts_b_fresh_expired UUID := gen_random_uuid();
  v_ts_b_null_expiry UUID := gen_random_uuid();

  -- Public tracking access events
  v_ev_a_due UUID := gen_random_uuid();
  v_ev_a_boundary UUID := gen_random_uuid();
  v_ev_a_fresh UUID := gen_random_uuid();
  v_ev_b_due UUID := gen_random_uuid();
  v_ev_b_fresh UUID := gen_random_uuid();

  -- Geocodes
  v_geo_a_exp_due UUID := gen_random_uuid();
  v_geo_a_exp_boundary UUID := gen_random_uuid();
  v_geo_a_cap_future_exp UUID := gen_random_uuid();
  v_geo_a_fresh UUID := gen_random_uuid();
  v_geo_b_cap_boundary UUID := gen_random_uuid();
  v_geo_b_cap_null_exp UUID := gen_random_uuid();
  v_geo_b_fresh_null_exp UUID := gen_random_uuid();
  v_geo_wrapper_due UUID := gen_random_uuid();
  v_geo_stale_read UUID := gen_random_uuid();

  -- Worker sweep fixtures (wall-clock based)
  v_worker_ts_due UUID := gen_random_uuid();
  v_worker_ts_fresh UUID := gen_random_uuid();
  v_worker_ev_due UUID := gen_random_uuid();
  v_worker_ev_fresh UUID := gen_random_uuid();

  -- Workflow geocode cache write/read fixtures
  v_wf_template UUID := gen_random_uuid();
  v_wf_step_write_tpl UUID := gen_random_uuid();
  v_wf_step_read_tpl UUID := gen_random_uuid();
  v_wf_run UUID := gen_random_uuid();
  v_wf_step_write UUID := gen_random_uuid();
  v_wf_step_read UUID := gen_random_uuid();
  v_base_geo_policy JSONB;
  v_written_id_over UUID := gen_random_uuid();
  v_written_id_zero UUID := gen_random_uuid();
  v_cache_resp public.workflow_handler_response;
  v_written_row RECORD;

  v_res1 JSONB;
  v_res2 JSONB;
  v_res3 JSONB;
  v_geo_del1 INTEGER;
  v_geo_del2 INTEGER;
  v_geo_del3 INTEGER;
  v_geo_wrapper_del INTEGER;
  v_worker_res JSON;
  v_cron_command TEXT;
  v_cron_due TIMESTAMPTZ := now() - interval '60 days';
  v_caller_path TEXT := current_setting('search_path');
  v_saved_policy JSONB;
BEGIN
  -- Clear any pre-existing due rows before bounded count assertions inside this rolled-back test.
  PERFORM public.cleanup_expired_public_tracking_records_v1(50000, v_now);
  PERFORM public.cleanup_expired_geocodes_v2(50000, v_now);

  -- Seed two synthetic tenants (Org A and Org B).
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
  VALUES
    (v_org_a, 'Retention Synthetic Org A', 'ret-org-a-' || left(v_org_a::text, 8)),
    (v_org_b, 'Retention Synthetic Org B', 'ret-org-b-' || left(v_org_b::text, 8));
  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES
    (v_client_a, v_org_a, 'Retention Client A', 'ret-cli-a-' || left(v_client_a::text, 8), 'active'),
    (v_client_b, v_org_b, 'Retention Client B', 'ret-cli-b-' || left(v_client_b::text, 8), 'active');

  INSERT INTO public.senders (id, client_id, name, brand_name, auto_provisioned, status)
  VALUES
    (v_sender_a, v_client_a, 'Retention Sender A', 'Retention Sender A', TRUE, 'active'),
    (v_sender_b, v_client_b, 'Retention Sender B', 'Retention Sender B', TRUE, 'active');

  PERFORM public.bootstrap_tenant_onboarding_v1(v_org_a, 'pgtap:tracking-geocode-retention-a');
  PERFORM public.bootstrap_tenant_onboarding_v1(v_org_b, 'pgtap:tracking-geocode-retention-b');

  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status)
  VALUES
    (v_ship_a, v_org_a, v_client_a, 'RET-A-' || left(v_ship_a::text, 8), 'delivery', 'delivered'),
    (v_ship_b, v_org_b, v_client_b, 'RET-B-' || left(v_ship_b::text, 8), 'delivery', 'delivered');

  INSERT INTO public.addresses (
    id, organization_id, client_id, raw_input, line1, city, province, country, validation_status
  )
  VALUES
    (v_addr_a, v_org_a, v_client_a, '{"line1":"100 Synthetic Rd","country":"SA"}', '100 Synthetic Rd', 'Riyadh', 'Riyadh', 'SA', 'pending'),
    (v_addr_cap, v_org_a, v_client_a, '{"line1":"101 Synthetic Rd","country":"SA"}', '101 Synthetic Rd', 'Riyadh', 'Riyadh', 'SA', 'pending'),
    (v_addr_b, v_org_b, v_client_b, '{"line1":"200 Synthetic Rd","country":"SA"}', '200 Synthetic Rd', 'Jeddah', 'Makkah', 'SA', 'pending');

  -- Seed tracking_sessions across Org A & Org B (due, exact boundary, fresh-expired, active, null expiry).
  INSERT INTO public.tracking_sessions (
    id, organization_id, client_id, shipment_id, token, status, expires_at
  )
  VALUES
    (v_ts_a_due, v_org_a, v_client_a, v_ship_a, gen_random_uuid()::text, 'expired', v_now - interval '30 days' - interval '1 second'),
    (v_ts_a_boundary, v_org_a, v_client_a, v_ship_a, gen_random_uuid()::text, 'expired', v_now - interval '30 days'),
    (v_ts_a_fresh_expired, v_org_a, v_client_a, v_ship_a, gen_random_uuid()::text, 'expired', v_now - interval '30 days' + interval '1 second'),
    (v_ts_a_active, v_org_a, v_client_a, v_ship_a, gen_random_uuid()::text, 'active', v_now + interval '1 day'),
    (v_ts_b_due, v_org_b, v_client_b, v_ship_b, gen_random_uuid()::text, 'revoked', v_now - interval '45 days'),
    (v_ts_b_fresh_expired, v_org_b, v_client_b, v_ship_b, gen_random_uuid()::text, 'expired', v_now - interval '29 days'),
    (v_ts_b_null_expiry, v_org_b, v_client_b, v_ship_b, gen_random_uuid()::text, 'active', NULL);

  -- Seed public_tracking_access_events across Org A & Org B (due, exact boundary, fresh).
  INSERT INTO public.public_tracking_access_events (
    id, action_name, ip_hash, organization_id, client_id, shipment_id, session_id, outcome, created_at
  )
  VALUES
    (v_ev_a_due, 'lookup', gen_random_uuid()::text, v_org_a, v_client_a, v_ship_a, v_ts_a_due, 'accepted', v_now - interval '30 days' - interval '1 second'),
    (v_ev_a_boundary, 'verify', gen_random_uuid()::text, v_org_a, v_client_a, v_ship_a, v_ts_a_boundary, 'accepted', v_now - interval '30 days'),
    (v_ev_a_fresh, 'session', gen_random_uuid()::text, v_org_a, v_client_a, v_ship_a, v_ts_a_fresh_expired, 'accepted', v_now - interval '30 days' + interval '1 second'),
    (v_ev_b_due, 'lookup', gen_random_uuid()::text, v_org_b, v_client_b, v_ship_b, v_ts_b_due, 'accepted', v_now - interval '60 days'),
    (v_ev_b_fresh, 'request', gen_random_uuid()::text, v_org_b, v_client_b, v_ship_b, v_ts_b_fresh_expired, 'accepted', v_now - interval '1 hour');

  -- Execute tracking purge as service_role with bounded batching (p_limit = 1, then drain, then idempotent repeat).
  EXECUTE 'SET LOCAL ROLE service_role';
  v_res1 := public.cleanup_expired_public_tracking_records_v1(1, v_now);
  v_res2 := public.cleanup_expired_public_tracking_records_v1(100, v_now);
  v_res3 := public.cleanup_expired_public_tracking_records_v1(100, v_now);
  RESET ROLE;

  RETURN NEXT is((v_res1->>'tracking_sessions_deleted')::int, 1, 'bounded batch (p_limit=1) deletes exactly 1 tracking session');
  RETURN NEXT is((v_res1->>'public_tracking_access_events_deleted')::int, 1, 'bounded batch (p_limit=1) deletes exactly 1 access event');
  RETURN NEXT is((v_res2->>'tracking_sessions_deleted')::int, 2, 'second pass deletes remaining 2 due tracking sessions across both tenants');
  RETURN NEXT is((v_res2->>'public_tracking_access_events_deleted')::int, 2, 'second pass deletes remaining 2 due access events across both tenants');

  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.tracking_sessions WHERE id = v_ts_a_due), 'Org A due tracking session is deleted');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.tracking_sessions WHERE id = v_ts_a_boundary), 'Org A exact 30-day boundary tracking session is deleted');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.tracking_sessions WHERE id = v_ts_b_due), 'Org B due tracking session is deleted');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.tracking_sessions WHERE id = v_ts_a_fresh_expired), 'Org A fresh-expired tracking session (30d - 1s) is preserved');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.tracking_sessions WHERE id = v_ts_b_fresh_expired), 'Org B fresh-expired tracking session (29d) is preserved');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.tracking_sessions WHERE id = v_ts_a_active), 'Org A active unexpired tracking session is preserved');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.tracking_sessions WHERE id = v_ts_b_null_expiry), 'Org B active tracking session without expires_at is preserved');
  RETURN NEXT ok(
    EXISTS (SELECT 1 FROM public.shipments WHERE id = v_ship_a AND client_id = v_client_a)
    AND EXISTS (SELECT 1 FROM public.shipments WHERE id = v_ship_b AND client_id = v_client_b),
    'parent shipments in both tenants survive tracking session deletion'
  );

  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.public_tracking_access_events WHERE id = v_ev_a_due), 'Org A due access event is deleted');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.public_tracking_access_events WHERE id = v_ev_a_boundary), 'Org A exact 30-day boundary access event is deleted');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.public_tracking_access_events WHERE id = v_ev_b_due), 'Org B due access event is deleted');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.public_tracking_access_events WHERE id = v_ev_a_fresh), 'Org A fresh access event (30d - 1s) is preserved');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.public_tracking_access_events WHERE id = v_ev_b_fresh), 'Org B fresh access event is preserved');
  RETURN NEXT is((v_res3->>'total_deleted')::int, 0, 'idempotent repeat tracking purge deletes 0 rows');

  -- Seed geocodes across Org A & Org B covering expires_at, 90-day hard cap with future expires_at, NULL expires_at, and fresh rows.
  INSERT INTO public.geocodes (
    id, organization_id, client_id, address_id, provider_name, coordinates, is_primary, geocoded_at, expires_at
  )
  VALUES
    (v_geo_a_exp_due, v_org_a, v_client_a, v_addr_a, 'local', ST_SetSRID(ST_MakePoint(46.6753, 24.7136), 4326)::geography, FALSE, v_now - interval '10 days', v_now - interval '1 second'),
    (v_geo_a_exp_boundary, v_org_a, v_client_a, v_addr_a, 'local', ST_SetSRID(ST_MakePoint(46.6754, 24.7137), 4326)::geography, FALSE, v_now - interval '10 days', v_now),
    (v_geo_a_cap_future_exp, v_org_a, v_client_a, v_addr_a, 'local', ST_SetSRID(ST_MakePoint(46.6755, 24.7138), 4326)::geography, FALSE, v_now - interval '90 days' - interval '1 second', v_now + interval '180 days'),
    (v_geo_a_fresh, v_org_a, v_client_a, v_addr_a, 'local', ST_SetSRID(ST_MakePoint(46.6756, 24.7139), 4326)::geography, FALSE, v_now - interval '90 days' + interval '1 second', v_now + interval '1 second'),
    (v_geo_b_cap_boundary, v_org_b, v_client_b, v_addr_b, 'local', ST_SetSRID(ST_MakePoint(39.1979, 21.4858), 4326)::geography, FALSE, v_now - interval '90 days', v_now + interval '180 days'),
    (v_geo_b_cap_null_exp, v_org_b, v_client_b, v_addr_b, 'local', ST_SetSRID(ST_MakePoint(39.1980, 21.4859), 4326)::geography, FALSE, v_now - interval '91 days', NULL),
    (v_geo_b_fresh_null_exp, v_org_b, v_client_b, v_addr_b, 'local', ST_SetSRID(ST_MakePoint(39.1981, 21.4860), 4326)::geography, FALSE, v_now - interval '1 day', NULL);

  EXECUTE 'SET LOCAL ROLE service_role';
  v_geo_del1 := public.cleanup_expired_geocodes_v2(2, v_now);
  v_geo_del2 := public.cleanup_expired_geocodes_v2(100, v_now);
  v_geo_del3 := public.cleanup_expired_geocodes_v2(100, v_now);
  RESET ROLE;

  RETURN NEXT is(v_geo_del1, 2, 'bounded geocode cleanup (p_limit=2) deletes exactly 2 rows');
  RETURN NEXT is(v_geo_del2, 3, 'second geocode cleanup pass deletes remaining 3 due rows across both tenants');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.geocodes WHERE id = v_geo_a_exp_due), 'Org A geocode past expires_at is deleted');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.geocodes WHERE id = v_geo_a_exp_boundary), 'Org A geocode at exact expires_at boundary is deleted');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.geocodes WHERE id = v_geo_a_cap_future_exp), 'Org A geocode past 90-day hard cap is deleted even when expires_at is 180 days out');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.geocodes WHERE id = v_geo_b_cap_boundary), 'Org B geocode at exact 90-day boundary is deleted even when expires_at is 180 days out');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.geocodes WHERE id = v_geo_b_cap_null_exp), 'Org B geocode past 90-day hard cap with NULL expires_at is deleted');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.geocodes WHERE id = v_geo_a_fresh), 'Org A fresh geocode 1s inside both limits is preserved');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.geocodes WHERE id = v_geo_b_fresh_null_exp), 'Org B fresh geocode without expires_at is preserved');
  RETURN NEXT is(v_geo_del3, 0, 'idempotent repeat geocode cleanup deletes 0 rows');

  -- Verify prior-release 1-arg cleanup_expired_geocodes(integer) wrapper enforces the 90-day hard cap.
  PERFORM public.cleanup_expired_geocodes(50000);
  INSERT INTO public.geocodes (
    id, organization_id, client_id, address_id, provider_name, coordinates, is_primary, geocoded_at, expires_at
  )
  VALUES (
    v_geo_wrapper_due, v_org_a, v_client_a, v_addr_a, 'local',
    ST_SetSRID(ST_MakePoint(46.6757, 24.7140), 4326)::geography, FALSE,
    now() - interval '95 days', now() + interval '365 days'
  );
  EXECUTE 'SET LOCAL ROLE service_role';
  v_geo_wrapper_del := public.cleanup_expired_geocodes(1000);
  RESET ROLE;
  RETURN NEXT is(v_geo_wrapper_del, 1, 'prior-release cleanup_expired_geocodes(1000) enforces 90-day hard cap');

  -- Verify geocode cache write/read handler caps newly written rows and ignores >90-day rows.
  INSERT INTO public.workflow_templates (id, name, description, version, status, scope_type)
  VALUES (v_wf_template, 'pgtap_geo_cap_' || left(v_wf_template::text, 8), 'Geocode retention cap test', 1, 'active', 'global');

  INSERT INTO public.workflow_template_steps (id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled)
  VALUES
    (v_wf_step_write_tpl, v_wf_template, 1, 'cache_write', 'always', 'geocode_cache', 'v1', TRUE),
    (v_wf_step_read_tpl, v_wf_template, 2, 'lookup_cache', 'always', 'geocode_cache', 'v1', TRUE);

  PERFORM set_config('app.workflow_run_id', v_wf_run::text, true);
  INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
  VALUES (
    v_wf_run, v_wf_template, 1, 'pgtap', 'in_progress',
    jsonb_build_object(
      'organization_id', v_org_a,
      'client_id', v_client_a,
      'sender_id', v_sender_a,
      'address_id', v_addr_cap
    )
  );

  PERFORM set_config('app.workflow_run_step_id', v_wf_step_write::text, true);
  INSERT INTO public.workflow_run_steps (id, workflow_run_id, workflow_template_step_id, sequence_order, step_status, operation_name, handler_key, handler_version, max_retries, metadata)
  VALUES
    (v_wf_step_write, v_wf_run, v_wf_step_write_tpl, 1, 'pending', 'cache_write', 'geocode_cache', 'v1', 1, jsonb_build_object('action', 'write')),
    (v_wf_step_read, v_wf_run, v_wf_step_read_tpl, 2, 'pending', 'lookup_cache', 'geocode_cache', 'v1', 1, jsonb_build_object('action', 'read'));

  v_base_geo_policy := public.resolve_settings('geocoding_policy', 'global', NULL);

  -- Case A: sender policy requests 200000 minutes (>90 days) -> must cap at 129600 minutes (90 days).
  PERFORM public.upsert_settings_value_v1(
    'geocoding_policy', 'sender', v_sender_a,
    jsonb_set(v_base_geo_policy, '{cache_ttl_minutes}', to_jsonb(200000), TRUE),
    'pgtap:0zz_tracking_geocode_retention_v1', 6, 'Test excessive geocode cache_ttl_minutes cap'
  );
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'geocoding_policy:%';

  v_cache_resp := workflow_handlers.execute_geocode_cache_v1_base(
    (SELECT wrs FROM public.workflow_run_steps wrs WHERE id = v_wf_step_write),
    (SELECT wr FROM public.workflow_runs wr WHERE id = v_wf_run),
    jsonb_build_object(
      'geocode', jsonb_build_object(
        'id', v_written_id_over,
        'provider_name', 'local',
        'coordinates', jsonb_build_object('latitude', 24.7136, 'longitude', 46.6753),
        'confidence_score', 0.95,
        'is_primary', FALSE
      )
    )
  );

  SELECT geocoded_at, expires_at INTO STRICT v_written_row
  FROM public.geocodes
  WHERE id = v_written_id_over AND address_id = v_addr_cap;

  RETURN NEXT ok(
    (v_cache_resp.operation_result->>'ttl_minutes')::int = 129600
    AND v_written_row.expires_at IS NOT NULL
    AND v_written_row.expires_at <= v_written_row.geocoded_at + interval '90 days',
    'geocode cache write caps cache_ttl_minutes > 129600 to 90 days'
  );

  -- Case B: sender policy sets cache_ttl_minutes = 0 -> must still write a finite <= 90-day expires_at.
  PERFORM public.upsert_settings_value_v1(
    'geocoding_policy', 'sender', v_sender_a,
    jsonb_set(v_base_geo_policy, '{cache_ttl_minutes}', to_jsonb(0), TRUE),
    'pgtap:0zz_tracking_geocode_retention_v1', 6, 'Test zero geocode cache_ttl_minutes cap'
  );
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'geocoding_policy:%';

  v_cache_resp := workflow_handlers.execute_geocode_cache_v1_base(
    (SELECT wrs FROM public.workflow_run_steps wrs WHERE id = v_wf_step_write),
    (SELECT wr FROM public.workflow_runs wr WHERE id = v_wf_run),
    jsonb_build_object(
      'geocode', jsonb_build_object(
        'id', v_written_id_zero,
        'provider_name', 'local',
        'coordinates', jsonb_build_object('latitude', 24.7136, 'longitude', 46.6753),
        'confidence_score', 0.95,
        'is_primary', FALSE
      )
    )
  );

  SELECT geocoded_at, expires_at INTO STRICT v_written_row
  FROM public.geocodes
  WHERE id = v_written_id_zero AND address_id = v_addr_cap;

  RETURN NEXT ok(
    (v_cache_resp.operation_result->>'ttl_minutes')::int = 129600
    AND v_written_row.expires_at IS NOT NULL
    AND v_written_row.expires_at <= v_written_row.geocoded_at + interval '90 days',
    'geocode cache write with cache_ttl_minutes=0 enforces finite 90-day maximum expiry'
  );

  -- Exercise the runtime wrapper as well as the base handler. A session-level
  -- search_path change in the base leaks through both wrappers to the caller.
  v_cache_resp := workflow_handlers.execute_geocode_cache_v1(
    (SELECT wrs FROM public.workflow_run_steps wrs WHERE id = v_wf_step_read),
    (SELECT wr FROM public.workflow_runs wr WHERE id = v_wf_run),
    '{}'::jsonb
  );
  RETURN NEXT is(current_setting('search_path'), v_caller_path, 'geocode cache restores the caller search path');
  RETURN NEXT ok(
    (v_cache_resp.operation_result->>'cache_hit')::boolean
    AND (v_cache_resp.operation_result #>> '{geocode,id}')::uuid IN (v_written_id_over, v_written_id_zero),
    'the runtime geocode reader returns a fresh capped row for this address'
  );

  -- Case C: cache read ignores rows older than 90 days even if expires_at is far in the future.
  DELETE FROM public.geocodes WHERE address_id = v_addr_cap;
  INSERT INTO public.geocodes (
    id, organization_id, client_id, address_id, provider_name, coordinates, is_primary, geocoded_at, expires_at
  )
  VALUES (
    v_geo_stale_read, v_org_a, v_client_a, v_addr_cap, 'local',
    ST_SetSRID(ST_MakePoint(46.6753, 24.7136), 4326)::geography, TRUE,
    now() - interval '91 days', now() + interval '180 days'
  );

  v_cache_resp := workflow_handlers.execute_geocode_cache_v1_base(
    (SELECT wrs FROM public.workflow_run_steps wrs WHERE id = v_wf_step_read),
    (SELECT wr FROM public.workflow_runs wr WHERE id = v_wf_run),
    '{}'::jsonb
  );

  RETURN NEXT is(
    (v_cache_resp.operation_result->>'cache_hit')::boolean,
    FALSE,
    'geocode cache read treats rows older than 90 days as a cache miss even with future expires_at'
  );

  v_cache_resp := workflow_handlers.execute_geocode_cache_v1(
    (SELECT wrs FROM public.workflow_run_steps wrs WHERE id = v_wf_step_read),
    (SELECT wr FROM public.workflow_runs wr WHERE id = v_wf_run),
    '{}'::jsonb
  );
  RETURN NEXT is(
    (v_cache_resp.operation_result->>'cache_hit')::boolean,
    FALSE,
    'the runtime geocode reader also ignores the stale row before cleanup'
  );

  -- Verify run_cache_cleanup_worker() purges due tracking sessions & access events end to end.
  INSERT INTO public.tracking_sessions (
    id, organization_id, client_id, shipment_id, token, status, expires_at
  )
  VALUES
    (v_worker_ts_due, v_org_a, v_client_a, v_ship_a, gen_random_uuid()::text, 'expired', now() - interval '35 days'),
    (v_worker_ts_fresh, v_org_a, v_client_a, v_ship_a, gen_random_uuid()::text, 'active', now() + interval '2 days');

  INSERT INTO public.public_tracking_access_events (
    id, action_name, ip_hash, organization_id, client_id, shipment_id, session_id, outcome, created_at
  )
  VALUES
    (v_worker_ev_due, 'lookup', gen_random_uuid()::text, v_org_a, v_client_a, v_ship_a, v_worker_ts_due, 'accepted', now() - interval '35 days'),
    (v_worker_ev_fresh, 'lookup', gen_random_uuid()::text, v_org_a, v_client_a, v_ship_a, v_worker_ts_fresh, 'accepted', now() - interval '1 day');

  UPDATE public.cron_config
  SET enabled = TRUE, last_run_at = NULL
  WHERE worker_name = 'cache_cleanup_worker';

  v_worker_res := public.run_cache_cleanup_worker();

  RETURN NEXT is(v_worker_res->>'status', 'completed', 'run_cache_cleanup_worker completes with tracking purge wired');
  RETURN NEXT ok(
    NOT EXISTS (SELECT 1 FROM public.tracking_sessions WHERE id = v_worker_ts_due)
    AND EXISTS (SELECT 1 FROM public.tracking_sessions WHERE id = v_worker_ts_fresh)
    AND NOT EXISTS (SELECT 1 FROM public.public_tracking_access_events WHERE id = v_worker_ev_due)
    AND EXISTS (SELECT 1 FROM public.public_tracking_access_events WHERE id = v_worker_ev_fresh),
    'run_cache_cleanup_worker purges due tracking sessions/events while preserving fresh records'
  );

  -- Run the stored command itself. Sessions finish on pass two while events
  -- fill the five-batch budget. A later tick must pick up the remaining event.
  SELECT command INTO STRICT v_cron_command FROM cron.job
  WHERE jobname = 'public_tracking_retention_cleanup' AND active AND username = current_user;

  INSERT INTO public.tracking_sessions (id, organization_id, client_id, shipment_id, token, status, expires_at)
  SELECT gen_random_uuid(), v_org_a, v_client_a, v_ship_a, gen_random_uuid()::text, 'expired', v_cron_due
  FROM generate_series(1, 1001);

  INSERT INTO public.public_tracking_access_events (
    id, action_name, ip_hash, organization_id, client_id, shipment_id, outcome, created_at
  )
  SELECT gen_random_uuid(), 'lookup', gen_random_uuid()::text, v_org_b, v_client_b, v_ship_b, 'accepted', v_cron_due
  FROM generate_series(1, 5001);

  EXECUTE v_cron_command;
  RETURN NEXT is(
    (SELECT count(*) FROM public.tracking_sessions WHERE shipment_id = v_ship_a AND expires_at = v_cron_due),
    0::bigint, 'one scheduled tick clears all 1,001 expired sessions'
  );
  RETURN NEXT is(
    (SELECT count(*) FROM public.public_tracking_access_events WHERE shipment_id = v_ship_b AND created_at = v_cron_due),
    1::bigint, 'one scheduled tick stops after deleting 5,000 of 5,001 aged events'
  );

  EXECUTE v_cron_command;
  RETURN NEXT ok(
    NOT EXISTS (SELECT 1 FROM public.public_tracking_access_events WHERE shipment_id = v_ship_b AND created_at = v_cron_due)
    AND EXISTS (SELECT 1 FROM public.tracking_sessions WHERE id = v_worker_ts_fresh)
    AND EXISTS (SELECT 1 FROM public.public_tracking_access_events WHERE id = v_worker_ev_fresh),
    'the next scheduled tick drains the backlog and preserves fresh sessions and events'
  );

  -- Fail-closed validation when maintenance_cleanup_policy exceeds approved ceilings.
  v_saved_policy := public.resolve_settings('maintenance_cleanup_policy', 'global', NULL);

  PERFORM public.upsert_settings_value_v1(
    'maintenance_cleanup_policy', 'global', NULL::UUID,
    jsonb_set(v_saved_policy, '{tracking_sessions_retention_days}', to_jsonb(31), TRUE),
    'pgtap:0zz_tracking_geocode_retention_v1', 2, 'Test fail-closed tracking ceiling'
  );
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'maintenance_cleanup_policy:%';

  RETURN NEXT throws_ok(
    $$SELECT public.cleanup_expired_public_tracking_records_v1(10, '2026-12-17T12:00:00Z'::timestamptz)$$,
    'P0001',
    'maintenance_cleanup_policy_invalid_tracking_sessions_retention_days',
    'cleanup_expired_public_tracking_records_v1 fails closed if retention exceeds 30 days'
  );

  PERFORM public.upsert_settings_value_v1(
    'maintenance_cleanup_policy', 'global', NULL::UUID,
    jsonb_set(v_saved_policy, '{geocode_cache_max_retention_days}', to_jsonb(91), TRUE),
    'pgtap:0zz_tracking_geocode_retention_v1', 2, 'Test fail-closed geocode ceiling'
  );
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'maintenance_cleanup_policy:%';

  RETURN NEXT throws_ok(
    $$SELECT public.cleanup_expired_geocodes_v2(10, '2026-12-17T12:00:00Z'::timestamptz)$$,
    'P0001',
    'maintenance_cleanup_policy_invalid_geocode_cache_max_retention_days',
    'cleanup_expired_geocodes_v2 fails closed if max retention exceeds 90 days'
  );
END;
$test$;

SELECT * FROM pg_temp.test_tracking_geocode_retention_v1();

SELECT finish();

ROLLBACK;
