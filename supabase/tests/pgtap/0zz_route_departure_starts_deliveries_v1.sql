-- pgTAP: confirming departure moves the run's delivery shipments out for delivery.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(28);

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true);
  PERFORM set_config('request.jwt.claim.role', CASE WHEN p_user IS NULL THEN '' ELSE 'authenticated' END, true);
  PERFORM set_config('request.jwt.claims', CASE WHEN p_user IS NULL THEN ''
    ELSE json_build_object('sub', p_user, 'role', 'authenticated')::text END, true);
END;
$$;

CREATE FUNCTION pg_temp.check_departure() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other_org uuid := gen_random_uuid();
  v_branch uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_strict_client uuid := gen_random_uuid();
  v_ops uuid := gen_random_uuid();
  v_driver uuid := gen_random_uuid();
  v_viewer uuid := gen_random_uuid();
  v_other_ops uuid := gen_random_uuid();
  v_case record;
  v_ids jsonb := '{}';
  v_run uuid;
  v_task_type uuid;
  v_token text := gen_random_uuid()::text;
  v_track jsonb;
  v_policy jsonb;
  v_result jsonb;
  v_replay jsonb;
  v_actions bigint;
  v_input jsonb;
  v_confirm text;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO organizations (id, name, slug) VALUES
    (v_org, 'Departure org', 'departure-' || left(v_org::text, 8)),
    (v_other_org, 'Other departure org', 'departure-' || left(v_other_org::text, 8));
  INSERT INTO branches (id, organization_id, code, name, timezone)
  VALUES (v_branch, v_org, 'dep-' || left(v_org::text, 6), 'Departure branch', 'Asia/Riyadh');
  INSERT INTO clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Departure client', 'departure-' || left(v_client::text, 8), 'active'),
    (v_strict_client, v_org, 'Strict client', 'departure-' || left(v_strict_client::text, 8), 'active');
  INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT u.id, u.org, 'departure-' || u.id || '@example.com', 'Fixture', u.kind, 'active', 'tenant'
    FROM (VALUES (v_ops, v_org, 'ops_admin'), (v_driver, v_org, 'driver'),
                 (v_viewer, v_org, 'billing_viewer'), (v_other_ops, v_other_org, 'ops_admin')) u(id, org, kind);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  PERFORM provision_rbac_roles_from_templates_v1(v_org, ARRAY['ops_admin', 'driver'], v_ops);
  PERFORM provision_rbac_roles_from_templates_v1(v_other_org, ARRAY['ops_admin'], v_other_ops);
  INSERT INTO rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT r.organization_id, a.user_id, r.id, a.user_id
    FROM (VALUES (v_ops, v_org, 'ops_admin'), (v_driver, v_org, 'driver'),
                 (v_other_ops, v_other_org, 'ops_admin')) a(user_id, org, role_key)
    JOIN rbac_roles r ON r.organization_id = a.org AND r.key = a.role_key
  ON CONFLICT DO NOTHING;

  -- A status the global list does not know, as a tenant could add for holds.
  INSERT INTO lookup_values (lookup_definition_id, value, label, status)
  SELECT id, 'on_hold', 'On hold', 'active' FROM lookup_definitions WHERE category = 'shipment_status'
  ON CONFLICT DO NOTHING;

  -- This client's own policy only lets created shipments leave.
  v_policy := resolve_shipment_operation_policy_v1('{}');
  PERFORM upsert_settings_value_v1('shipment_operation_policy', 'client', v_strict_client,
    v_policy || '{"departure":{"allowed_statuses":["created"]}}', 1, 'pgtap strict departure');

  FOR v_case IN
    SELECT * FROM (VALUES
      ('pending', 'pending', 'delivery', v_client),
      ('created', 'created', 'delivery', v_client),
      ('pending_dispatch', 'pending_dispatch', 'delivery', v_client),
      ('in_transit', 'in_transit', 'delivery', v_client),
      ('retry', 'delivery_failed', 'delivery', v_client),
      ('delivered', 'delivered', 'delivery', v_client),
      ('cancelled', 'cancelled', 'delivery', v_client),
      ('returned', 'return_to_origin', 'delivery', v_client),
      ('held', 'on_hold', 'delivery', v_client),
      ('finished', 'delivery_failed', 'delivery', v_client),
      ('return_leg', 'pending', 'delivery', v_client),
      ('pickup', 'pending', 'pickup', v_client),
      ('rto', 'pending', 'return_to_origin', v_client),
      ('strict_pending', 'pending', 'delivery', v_strict_client),
      ('strict_created', 'created', 'delivery', v_strict_client),
      ('unrouted', 'pending', NULL, v_client)
    ) c(name, status, stop_kind, client_id)
  LOOP
    v_ids := v_ids || jsonb_build_object(v_case.name, gen_random_uuid());
    INSERT INTO shipments (id, organization_id, client_id, tracking_number, service_type, status)
    VALUES ((v_ids->>v_case.name)::uuid, v_org, v_case.client_id,
            'DEP-' || upper(left(v_ids->>v_case.name, 8)), 'delivery', v_case.status);
  END LOOP;

  SELECT route_run_id INTO v_run FROM create_route_run_v1(jsonb_build_object(
    'organization_id', v_org, 'branch_id', v_branch,
    'stops', (
      SELECT jsonb_agg(jsonb_build_object(
        'client_id', s.client_id, 'shipment_id', s.id, 'sequence_order', n.ord,
        'stop_kind', CASE n.key WHEN 'pickup' THEN 'pickup' WHEN 'rto' THEN 'return_to_origin' ELSE 'delivery' END,
        'metadata', CASE n.key WHEN 'return_leg' THEN '{"shipment_action":"return"}'::jsonb ELSE '{}'::jsonb END
      ) ORDER BY n.ord)
      FROM jsonb_each_text(v_ids) WITH ORDINALITY n(key, id, ord)
      JOIN shipments s ON s.id = n.id::uuid
      WHERE n.key <> 'unrouted')));
  UPDATE route_runs SET driver_user_id = v_driver WHERE id = v_run;

  SELECT id INTO v_task_type FROM task_types WHERE organization_id = v_org AND key = 'route_stop_execute';
  IF v_task_type IS NULL THEN
    INSERT INTO task_types (organization_id, key, name, enabled, default_priority, default_queue_key)
    VALUES (v_org, 'route_stop_execute', 'Route stop', true, 50, 'default') RETURNING id INTO v_task_type;
  END IF;
  INSERT INTO tasks (organization_id, task_type_id, resource_type, resource_id, status, completed_at, priority)
  SELECT v_org, v_task_type, 'route_stop', rs.id, 'completed', now(), 50
    FROM route_stops rs WHERE rs.route_run_id = v_run AND rs.shipment_id = (v_ids->>'finished')::uuid;

  INSERT INTO tracking_sessions (organization_id, client_id, shipment_id, token, expires_at)
  VALUES (v_org, v_client, (v_ids->>'pending')::uuid, v_token, now() + interval '1 hour');
  v_policy := public_tracking_policy_v1(jsonb_build_object('organization_id', v_org))
    || '{"live_delivery":{"eta_enabled":true,"area_enabled":true,"max_stops_ahead":50,"minutes_per_stop":8,"eta_window_minutes":20,"grid_m":500}}';
  PERFORM upsert_settings_value_v1('public_tracking_policy', 'tenant', v_org, v_policy, 1, 'pgtap live delivery');

  v_input := jsonb_build_object('route_run_id', v_run);
  v_confirm := format('SELECT api.ui_confirm_route_run_departure_v1(%L::jsonb)', v_input);

  -- Access
  RETURN NEXT ok(NOT EXISTS (
    SELECT 1 FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r
     WHERE has_function_privilege(r, 'public.route_run_start_deliveries_v1(uuid,uuid,timestamptz)', 'EXECUTE')
  ), 'no application role can call the internal departure step');

  PERFORM pg_temp.act_as(NULL);
  EXECUTE 'SET LOCAL ROLE anon';
  RETURN NEXT throws_ok(v_confirm, '42501', NULL, 'anon cannot confirm departure');
  RESET ROLE;
  PERFORM pg_temp.act_as(v_viewer);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(v_confirm, '42501', NULL, 'a user without the departure permissions is refused');
  PERFORM pg_temp.act_as(v_other_ops);
  RETURN NEXT throws_ok(v_confirm, '42501', NULL, 'another tenant is refused');
  PERFORM pg_temp.act_as(v_driver);
  RETURN NEXT throws_ok(v_confirm, '23514', NULL, 'departure is refused before the load is scanned');
  RESET ROLE;
  RETURN NEXT is((SELECT status FROM shipments WHERE id = (v_ids->>'pending')::uuid), 'pending',
    'refused departures leave the shipment pending');
  RETURN NEXT is(
    (SELECT count(*) FROM shipment_actions WHERE shipment_id IN (SELECT value::uuid FROM jsonb_each_text(v_ids))),
    0::bigint, 'refused departures write no shipment action');

  INSERT INTO scan_events (id, organization_id, actor_user_id, route_run_id, route_stop_id, branch_id,
    client_id, shipment_id, scan_type, barcode, captured_at)
  SELECT gen_random_uuid(), v_org, v_driver, v_run, rs.id, v_branch, rs.client_id, rs.shipment_id, 'load',
         'LOAD-' || rs.sequence_order, now()
    FROM route_stops rs WHERE rs.route_run_id = v_run;

  -- The assigned driver departs
  PERFORM pg_temp.act_as(v_driver);
  EXECUTE 'SET LOCAL ROLE authenticated';
  v_result := api.ui_confirm_route_run_departure_v1(v_input);
  RESET ROLE;

  RETURN NEXT is(v_result->>'status', 'in_progress', 'the run is in progress');
  RETURN NEXT is(
    (SELECT jsonb_object_agg(n.key, s.status) FROM jsonb_each_text(v_ids) n JOIN shipments s ON s.id = n.value::uuid
      WHERE n.key IN ('pending', 'created', 'pending_dispatch', 'in_transit', 'retry')),
    '{"pending":"out_for_delivery","created":"out_for_delivery","pending_dispatch":"out_for_delivery","in_transit":"out_for_delivery","retry":"out_for_delivery"}'::jsonb,
    'open delivery stops move out for delivery');
  RETURN NEXT is(
    (SELECT jsonb_object_agg(n.key, s.status) FROM jsonb_each_text(v_ids) n JOIN shipments s ON s.id = n.value::uuid
      WHERE n.key IN ('delivered', 'cancelled', 'returned', 'held')),
    '{"delivered":"delivered","cancelled":"cancelled","returned":"return_to_origin","held":"on_hold"}'::jsonb,
    'delivered, cancelled, returned and held shipments keep their status');
  RETURN NEXT is((SELECT status FROM shipments WHERE id = (v_ids->>'finished')::uuid), 'delivery_failed',
    'a stop that is already finished keeps its result');
  RETURN NEXT is(
    (SELECT jsonb_object_agg(n.key, s.status) FROM jsonb_each_text(v_ids) n JOIN shipments s ON s.id = n.value::uuid
      WHERE n.key IN ('pickup', 'rto', 'return_leg', 'unrouted')),
    '{"pickup":"pending","rto":"pending","return_leg":"pending","unrouted":"pending"}'::jsonb,
    'pickup, return and unrouted shipments do not change');
  RETURN NEXT is(
    (SELECT jsonb_object_agg(n.key, s.status) FROM jsonb_each_text(v_ids) n JOIN shipments s ON s.id = n.value::uuid
      WHERE n.key IN ('strict_pending', 'strict_created')),
    '{"strict_pending":"pending","strict_created":"out_for_delivery"}'::jsonb,
    'the client policy decides which statuses may depart');
  RETURN NEXT is((v_result #>> '{route_departure,shipment_status,updated_count}')::int, 6, 'the reply counts moved shipments');
  RETURN NEXT is(jsonb_array_length(v_result #> '{route_departure,shipment_status,skipped}'), 5,
    'the reply lists the delivery shipments that could not move');
  RETURN NEXT ok((SELECT status_updated_at IS NOT NULL FROM shipments WHERE id = (v_ids->>'pending')::uuid),
    'the status time is recorded');

  -- Audit
  RETURN NEXT is(
    (SELECT count(*) FROM shipment_actions sa
      WHERE sa.action_data->>'route_run_id' = v_run::text AND sa.canonical_status = 'out_for_delivery'
        AND sa.action_type = 'status_change' AND sa.performed_by_user_id = v_driver
        AND sa.action_data->>'previous_status' IS NOT NULL),
    6::bigint, 'each moved shipment has one status action by the driver');
  RETURN NEXT is(
    (SELECT count(*) FROM domain_events e
      WHERE e.organization_id = v_org AND e.event_type = 'shipment_action.status_change'
        AND e.payload->>'canonical_status' = 'out_for_delivery'),
    6::bigint, 'each move emits one shipment event');
  RETURN NEXT is(
    (SELECT count(*) FROM decision_log d WHERE d.organization_id = v_org AND d.decision_point = 'route_departure'
        AND d.decision_outcome = 'status_changed' AND d.settings_resolution_id IS NOT NULL),
    6::bigint, 'each move records the policy that decided it');
  RETURN NEXT is(
    (SELECT count(*) FROM decision_log d WHERE d.organization_id = v_org AND d.decision_point = 'route_departure'
        AND d.decision_outcome = 'skipped' AND d.decision_reason = 'shipment_status_not_allowed'),
    5::bigint, 'each shipment that could not move records why');

  -- The customer sees the live delivery
  INSERT INTO location_pings (organization_id, route_run_id, actor_user_id, coordinates, captured_at)
  SELECT v_org, v_run, v_driver, ST_SetSRID(ST_MakePoint(46.6753, 24.7136), 4326)::geography, rr.started_at
    FROM route_runs rr WHERE rr.id = v_run;
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  EXECUTE 'SET LOCAL ROLE service_role';
  v_track := api.public_tracking_live_session_v1(
    jsonb_build_object('session_token', v_token, 'ip_hash', gen_random_uuid()));
  RESET ROLE;
  RETURN NEXT is(v_track #>> '{tracking,shipment,status}', 'out_for_delivery', 'tracking shows out for delivery');
  RETURN NEXT is(jsonb_typeof(v_track #> '{tracking,live_delivery}'), 'object', 'live tracking starts at departure');

  -- Replay
  SELECT count(*) INTO v_actions FROM shipment_actions WHERE organization_id = v_org;
  UPDATE shipments SET status = 'pending' WHERE id = (v_ids->>'retry')::uuid AND client_id = v_client;
  PERFORM pg_temp.act_as(v_ops);
  EXECUTE 'SET LOCAL ROLE authenticated';
  v_replay := api.ui_confirm_route_run_departure_v1(v_input);
  RESET ROLE;
  RETURN NEXT is(v_replay->'route_departure', v_result->'route_departure', 'a replay returns the first departure');
  RETURN NEXT is((SELECT count(*) FROM shipment_actions WHERE organization_id = v_org), v_actions,
    'a replay writes no further action');
  RETURN NEXT is((SELECT status FROM shipments WHERE id = (v_ids->>'retry')::uuid), 'pending',
    'a replay does not move a shipment that changed after departure');

  -- A failed step undoes the whole departure
  UPDATE route_runs SET metadata = metadata - 'route_departure', status = 'planned', started_at = NULL WHERE id = v_run;
  -- Clear the first run's actions so they are written again, then refuse the write.
  DELETE FROM domain_events WHERE organization_id = v_org;
  DELETE FROM shipment_actions WHERE organization_id = v_org;
  SET CONSTRAINTS ALL IMMEDIATE;
  ALTER TABLE shipment_actions ADD CONSTRAINT pgtap_refuse_departure
    CHECK (performed_by_system <> 'route_departure') NOT VALID;
  PERFORM pg_temp.act_as(v_ops);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(v_confirm, '23514', NULL, 'departure fails when a shipment action cannot be written');
  RESET ROLE;
  RETURN NEXT is(
    (SELECT status || ':' || COALESCE(metadata->>'route_departure', 'none') FROM route_runs WHERE id = v_run),
    'planned:none', 'the run stays planned when a shipment cannot move');
  RETURN NEXT is((SELECT status FROM shipments WHERE id = (v_ids->>'retry')::uuid), 'pending',
    'the shipment stays pending when departure fails');
END;
$$;

SELECT * FROM pg_temp.check_departure();
SELECT * FROM finish();
ROLLBACK;
