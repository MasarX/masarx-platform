-- pgTAP: move the window of a pickup request.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(47);

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true);
  PERFORM set_config('request.jwt.claim.role', CASE WHEN p_user IS NULL THEN '' ELSE 'authenticated' END, true);
  PERFORM set_config('request.jwt.claims', CASE WHEN p_user IS NULL THEN ''
    ELSE json_build_object('sub', p_user, 'role', 'authenticated')::text END, true);
END;
$$;

-- Calls the browser wrapper as the caller, with the real SQL role.
CREATE FUNCTION pg_temp.reschedule(p_user uuid, p_input jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM pg_temp.act_as(p_user);
  EXECUTE 'SET LOCAL ROLE authenticated';
  v_result := api.pickup_request_reschedule_v1(p_input);
  EXECUTE 'RESET ROLE';
  RETURN v_result;
END;
$$;

CREATE FUNCTION pg_temp.check_reschedule() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other_org uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_client_x uuid := gen_random_uuid();
  v_ops uuid := gen_random_uuid();
  v_reader uuid := gen_random_uuid();
  v_client_user uuid := gen_random_uuid();
  v_other_ops uuid := gen_random_uuid();
  v_user record;
  v_role uuid;
  v_permission uuid;
  v_day timestamptz := date_trunc('day', now()) + interval '3 days';
  v_pickup uuid;
  v_neighbour uuid;
  v_loose uuid;
  v_foreign uuid;
  v_delivery uuid := gen_random_uuid();
  v_run uuid;
  v_new_window tstzrange;
  v_input jsonb;
  v_wave_input jsonb;
  v_result jsonb;
  v_again jsonb;
  v_status text;
  v_case record;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO organizations (id, name, slug) VALUES
    (v_org, 'Pickup org', 'pickup-' || v_org), (v_other_org, 'Other org', 'pickup-' || v_other_org);
  INSERT INTO clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Client A', 'pickup-' || v_client, 'active'),
    (v_client_x, v_other_org, 'Client X', 'pickup-' || v_client_x, 'active');
  INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (v_ops, v_org, v_ops || '@example.com', 'Ops', 'ops_admin', 'active', 'tenant', NULL),
    (v_reader, v_org, v_reader || '@example.com', 'Reader', 'ops_admin', 'active', 'tenant', NULL),
    (v_client_user, v_org, v_client_user || '@example.com', 'Client user', 'ops_admin', 'active', 'client', v_client),
    (v_other_ops, v_other_org, v_other_ops || '@example.com', 'Other ops', 'ops_admin', 'active', 'tenant', NULL);
  PERFORM set_config('app.organization_onboarding_source', '', true);

  -- shipments.write for everyone but the reader.
  SELECT lv.id INTO v_permission FROM lookup_values lv JOIN lookup_definitions ld ON ld.id = lv.lookup_definition_id
   WHERE ld.category = 'rbac_permission' AND lv.value = 'shipments.write';
  DELETE FROM rbac_user_role_assignments WHERE user_id = v_reader;
  FOR v_user IN SELECT * FROM (VALUES (v_org, v_ops), (v_org, v_client_user), (v_other_org, v_other_ops)) u(org, id) LOOP
    INSERT INTO rbac_roles (organization_id, key, name) VALUES (v_user.org, 'pickup_' || v_user.id, 'Pickup writer')
    RETURNING id INTO v_role;
    INSERT INTO rbac_role_permissions (organization_id, role_id, permission_id) VALUES (v_user.org, v_role, v_permission);
    INSERT INTO rbac_user_role_assignments (organization_id, user_id, role_id) VALUES (v_user.org, v_user.id, v_role);
  END LOOP;

  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  v_wave_input := jsonb_build_object('requested_window_start_at', v_day + interval '9 hours',
    'requested_window_end_at', v_day + interval '10 hours', 'origin_address', '{"line1":"Synthetic street 1","city":"Riyadh","province":"Riyadh","country":"SA"}'::jsonb);
  v_pickup := (create_pickup_request_v1(v_wave_input || jsonb_build_object('organization_id', v_org, 'client_id', v_client,
    'idempotency_key', gen_random_uuid()))->>'shipment_id')::uuid;
  v_neighbour := (create_pickup_request_v1(v_wave_input || jsonb_build_object('organization_id', v_org, 'client_id', v_client,
    'idempotency_key', gen_random_uuid()))->>'shipment_id')::uuid;
  v_loose := (create_pickup_request_v1(v_wave_input || jsonb_build_object('organization_id', v_org, 'client_id', v_client,
    'idempotency_key', gen_random_uuid()))->>'shipment_id')::uuid;
  v_foreign := (create_pickup_request_v1(v_wave_input || jsonb_build_object('organization_id', v_other_org, 'client_id', v_client_x,
    'idempotency_key', gen_random_uuid()))->>'shipment_id')::uuid;
  INSERT INTO shipments (id, organization_id, client_id, tracking_number, service_type, status)
  VALUES (v_delivery, v_org, v_client, 'PUR-' || v_delivery, 'delivery', 'pending');

  v_new_window := tstzrange(v_day + interval '13 hours', v_day + interval '15 hours');
  v_input := jsonb_build_object('pickup_request_id', v_loose, 'window_start_at', lower(v_new_window), 'window_end_at', upper(v_new_window),
    'reason', 'Sender asked for the afternoon', 'idempotency_key', gen_random_uuid());

  -- Grants
  RETURN NEXT ok(NOT has_function_privilege('anon', 'api.pickup_request_reschedule_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.pickup_request_reschedule_v1(jsonb)', 'EXECUTE'), 'anon has no EXECUTE');
  RETURN NEXT ok(has_function_privilege('authenticated', 'api.pickup_request_reschedule_v1(jsonb)', 'EXECUTE'),
    'authenticated can call the browser wrapper');
  PERFORM pg_temp.act_as(NULL);
  EXECUTE 'SET LOCAL ROLE anon';
  RETURN NEXT throws_ok(format('SELECT api.pickup_request_reschedule_v1(%L::jsonb)', v_input), '42501', NULL, 'anon is denied');
  RESET ROLE;

  -- Scope and capability
  FOR v_case IN SELECT * FROM (VALUES
    (v_reader, v_loose, 'a tenant user without shipments.write is denied'),
    (v_client_user, v_loose, 'a client user is denied, as for creating a pickup request'),
    (v_other_ops, v_loose, 'another tenant is denied'),
    (v_ops, v_foreign, 'a request of another tenant is denied'),
    (v_ops, gen_random_uuid(), 'an unknown request reads the same as one of another tenant')
  ) c(user_id, id, label) LOOP
    RETURN NEXT throws_ok(format('SELECT pg_temp.reschedule(%L, %L::jsonb)', v_case.user_id,
      v_input || jsonb_build_object('pickup_request_id', v_case.id)),
      '42501', 'pickup_request_reschedule_v1 requires shipments.write in the scope of the request', v_case.label);
  END LOOP;

  -- Input
  FOR v_case IN SELECT * FROM (VALUES
    (v_input - 'pickup_request_id', 'invalid_request', 'a request is needed'),
    (v_input || '{"window_start_at":"not a time"}', 'invalid_request', 'an unreadable time is refused'),
    (v_input || jsonb_build_object('pickup_request_id', v_delivery), 'pickup_request_not_found', 'a delivery is not a pickup request'),
    (v_input - 'window_end_at', 'window_required', 'both ends of the window are needed'),
    (v_input || '{"window_end_at":"infinity"}', 'window_required', 'an endless window is refused'),
    (v_input || jsonb_build_object('window_end_at', lower(v_new_window)), 'window_end_before_start', 'the end is after the start'),
    (v_input || jsonb_build_object('window_start_at', now() - interval '2 hours', 'window_end_at', now() - interval '1 hour'),
      'window_in_past', 'a past window is refused'),
    (v_input || '{"reason":" "}', 'reason_required', 'a reason is needed'),
    (v_input - 'idempotency_key', 'idempotency_key_required', 'an idempotency key is needed')
  ) c(input, code, label) LOOP
    RETURN NEXT is(pg_temp.reschedule(v_ops, v_case.input) #>> '{error,code}', v_case.code, v_case.label);
  END LOOP;

  -- Status
  FOREACH v_status IN ARRAY ARRAY['in_transit', 'delivered', 'cancelled'] LOOP
    UPDATE shipments SET status = v_status WHERE id = v_loose AND client_id = v_client;
    RETURN NEXT is(pg_temp.reschedule(v_ops, v_input) #>> '{error,code}', 'pickup_status_not_allowed', 'refused when ' || v_status);
  END LOOP;
  UPDATE shipments SET status = 'pickup_failed' WHERE id = v_loose AND client_id = v_client;
  RETURN NEXT ok((pg_temp.reschedule(v_ops, v_input || '{"dry_run":true}')->>'ok')::boolean, 'a failed pickup can move');
  UPDATE shipments SET status = 'pickup_requested' WHERE id = v_loose AND client_id = v_client;

  -- Dry run
  v_result := pg_temp.reschedule(v_ops, (v_input - 'idempotency_key') || '{"dry_run":true}');
  RETURN NEXT ok((v_result->>'ok')::boolean AND (v_result->>'dry_run')::boolean AND (v_result->>'changed')::boolean
    AND (v_result->>'window_start_at')::timestamptz = lower(v_new_window)
    AND (v_result->>'previous_window_start_at')::timestamptz = v_day + interval '9 hours'
    AND v_result->'route_run_ids' = '[]'::jsonb, 'a dry run shows the old and the new window');
  RETURN NEXT is(
    (SELECT (SELECT count(*) FROM shipment_actions WHERE organization_id = v_org AND action_type = 'pickup_reschedule')
          + (SELECT count(*) FROM decision_log WHERE organization_id = v_org AND decision_point = 'pickup_request_reschedule_v1')
          + (SELECT count(*) FROM shipments WHERE id = v_loose AND promised_window_start_at <> v_day + interval '9 hours')),
    0::bigint, 'refusals and previews write nothing');

  -- A request in no wave
  v_result := pg_temp.reschedule(v_ops, v_input);
  RETURN NEXT ok((v_result->>'ok')::boolean AND (v_result->>'changed')::boolean AND NOT (v_result->>'dry_run')::boolean, 'the request moves');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM pickup_requests WHERE shipment_id = v_loose AND status = 'pickup_requested'
    AND requested_window_start_at = lower(v_new_window) AND requested_window_end_at = upper(v_new_window)),
    'the list shows the new window and the same status');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM shipment_actions sa WHERE sa.id = (v_result->>'shipment_action_id')::uuid
    AND sa.action_type = 'pickup_reschedule' AND sa.performed_by_user_id = v_ops AND sa.notes = 'Sender asked for the afternoon'
    AND (sa.action_data->>'previous_window_start_at')::timestamptz = v_day + interval '9 hours'
    AND (sa.action_data->>'window_start_at')::timestamptz = lower(v_new_window)), 'a shipment action records who, why and both windows');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM decision_log d WHERE d.id = (v_result->>'decision_id')::uuid AND d.organization_id = v_org
    AND d.resource_id = v_loose AND d.decision_outcome = 'updated' AND d.decision_inputs->>'actor_user_id' = v_ops::text
    AND d.decision_inputs->>'settings_version_id' IS NOT NULL), 'a decision records the policy version used');
  RETURN NEXT is((SELECT count(*) FROM domain_events e WHERE e.resource_id = v_loose
    AND e.event_type = 'shipment_action.pickup_reschedule'), 1::bigint, 'one shipment event is emitted');

  -- Replay
  v_again := pg_temp.reschedule(v_ops, v_input);
  RETURN NEXT ok((v_again->>'already_processed')::boolean AND v_again->>'shipment_action_id' = v_result->>'shipment_action_id'
    AND (v_again->>'previous_window_start_at')::timestamptz = v_day + interval '9 hours'
    AND (SELECT count(*) FROM shipment_actions WHERE shipment_id = v_loose AND action_type = 'pickup_reschedule') = 1,
    'a replay returns the first result and writes nothing');
  RETURN NEXT is(pg_temp.reschedule(v_ops, v_input || jsonb_build_object('window_end_at', upper(v_new_window) + interval '1 hour'))
    #>> '{error,code}', 'idempotency_key_conflict', 'the same key with another window is refused');
  v_result := pg_temp.reschedule(v_ops, v_input || jsonb_build_object('idempotency_key', gen_random_uuid()));
  RETURN NEXT ok((v_result->>'ok')::boolean AND NOT (v_result->>'changed')::boolean
    AND EXISTS (SELECT 1 FROM decision_log WHERE id = (v_result->>'decision_id')::uuid AND decision_outcome = 'no_op'),
    'the same window is reported as no change');

  -- A request in a planned wave
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  v_run := (create_pickup_wave_v1(jsonb_build_object('organization_id', v_org, 'shipment_ids', jsonb_build_array(v_pickup, v_neighbour),
    'planned_start_at', v_day + interval '8 hours', 'planned_end_at', v_day + interval '17 hours'))->>'route_run_id')::uuid;
  v_input := v_input || jsonb_build_object('pickup_request_id', v_pickup, 'idempotency_key', gen_random_uuid());
  v_result := pg_temp.reschedule(v_ops, v_input || jsonb_build_object(
    'window_start_at', v_day + interval '1 day 9 hours', 'window_end_at', v_day + interval '1 day 10 hours'));
  RETURN NEXT ok(v_result #>> '{error,code}' = 'window_outside_wave' AND v_result #>> '{error,route_run_id}' = v_run::text,
    'a window outside the hours of the wave is refused');
  v_result := pg_temp.reschedule(v_ops, v_input);
  RETURN NEXT ok((v_result->>'ok')::boolean AND v_result->'route_run_ids' = jsonb_build_array(v_run)
    AND v_result->>'status' = 'pickup_scheduled', 'a scheduled request in a planned wave moves');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM route_stops WHERE route_run_id = v_run AND shipment_id = v_pickup
    AND planned_window_start_at = lower(v_new_window) AND planned_window_end_at = upper(v_new_window)), 'its stop moves with it');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM route_stops WHERE route_run_id = v_run AND shipment_id = v_neighbour
    AND planned_window_start_at = v_day + interval '9 hours'), 'the other stops of the wave stay');

  -- A wave on the road
  UPDATE route_runs SET status = 'in_progress', started_at = now() WHERE id = v_run;
  v_input := v_input || jsonb_build_object('window_end_at', upper(v_new_window) + interval '30 minutes', 'idempotency_key', gen_random_uuid());
  FOR v_case IN SELECT * FROM (VALUES (v_input, 'a started wave is refused'), (v_input || '{"dry_run":true}', 'also in a preview')) c(input, label) LOOP
    RETURN NEXT is(pg_temp.reschedule(v_ops, v_case.input) #>> '{error,code}', 'pickup_wave_started', v_case.label);
  END LOOP;
  RETURN NEXT ok((SELECT promised_window_end_at FROM shipments WHERE id = v_pickup) = upper(v_new_window)
    AND (SELECT planned_window_end_at FROM route_stops WHERE route_run_id = v_run AND shipment_id = v_pickup) = upper(v_new_window),
    'and nothing moves');

  -- A finished wave no longer holds the request
  UPDATE route_runs SET status = 'completed', ended_at = now() WHERE id = v_run;
  UPDATE shipments SET status = 'pickup_failed' WHERE id = v_pickup AND client_id = v_client;
  PERFORM pg_temp.act_as(NULL);
  FOREACH v_status IN ARRAY ARRAY['dispatch_reschedule_pickup', 'dispatch_pickup_escalation_review'] LOOP
    INSERT INTO task_types (organization_id, key, name) VALUES (v_org, v_status, v_status) ON CONFLICT DO NOTHING;
    INSERT INTO tasks (organization_id, client_id, task_type_id, task_type_key, resource_type, resource_id, status, priority)
    SELECT v_org, v_client, tt.id, tt.key, 'shipment', v_pickup, 'open', 50 FROM task_types tt
     WHERE tt.organization_id = v_org AND tt.key = v_status;
  END LOOP;
  v_result := pg_temp.reschedule(v_ops, v_input);
  RETURN NEXT ok((v_result->>'ok')::boolean AND v_result->'route_run_ids' = '[]'::jsonb
    AND (SELECT planned_window_end_at FROM route_stops WHERE route_run_id = v_run AND shipment_id = v_pickup) = upper(v_new_window),
    'a failed pickup moves after its wave is finished, and the finished stop keeps its window');
  RETURN NEXT ok(v_result->>'previous_status' = 'pickup_failed' AND v_result->>'status' = 'pickup_requested'
    AND (SELECT status = 'pickup_requested' AND status_updated_at = workflow_now() FROM shipments WHERE id = v_pickup),
    'and is open again, waiting for a wave');
  RETURN NEXT ok((SELECT sa.action_data->>'previous_status' = 'pickup_failed' AND sa.action_data->>'status' = 'pickup_requested'
    FROM shipment_actions sa WHERE sa.id = (v_result->>'shipment_action_id')::uuid), 'its history keeps both statuses');
  RETURN NEXT is((SELECT string_agg(t.task_type_key || ' ' || t.status, ', ' ORDER BY t.task_type_key) FROM tasks t WHERE t.resource_id = v_pickup),
    'dispatch_pickup_escalation_review open, dispatch_reschedule_pickup completed', 'the follow-up asking for a new window is done');
  PERFORM pg_temp.act_as(v_ops);
  RETURN NEXT ok(EXISTS (SELECT 1 FROM api.pickup_failures_list_v1() f WHERE f.shipment_id = v_pickup),
    'an open review keeps the pickup among the failures');
  PERFORM pg_temp.act_as(NULL);
  UPDATE tasks SET status = 'canceled' WHERE resource_id = v_pickup AND status = 'open';
  PERFORM pg_temp.act_as(v_ops);
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM api.pickup_failures_list_v1() f WHERE f.shipment_id = v_pickup),
    'and without open follow-up it leaves the list');
  UPDATE shipments SET status = 'pickup_failed' WHERE id = v_pickup AND client_id = v_client;
  RETURN NEXT ok(EXISTS (SELECT 1 FROM api.pickup_failures_list_v1() f WHERE f.shipment_id = v_pickup AND jsonb_array_length(f.followup_tasks) = 2),
    'a pickup that fails again is back, with its past follow-ups');
  UPDATE shipments SET status = 'pickup_requested' WHERE id = v_pickup AND client_id = v_client;

  -- Failed while a wave still holds it
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  v_run := (create_pickup_wave_v1(jsonb_build_object('organization_id', v_org, 'shipment_ids', jsonb_build_array(v_pickup),
    'planned_start_at', v_day + interval '8 hours', 'planned_end_at', v_day + interval '17 hours'))->>'route_run_id')::uuid;
  UPDATE shipments SET status = 'pickup_failed' WHERE id = v_pickup AND client_id = v_client;
  v_input := v_input || jsonb_build_object('idempotency_key', gen_random_uuid());
  v_result := pg_temp.reschedule(v_ops, v_input || '{"dry_run":true}');
  RETURN NEXT ok(v_result->>'status' = 'pickup_scheduled' AND (v_result->>'changed')::boolean
    AND (SELECT status FROM shipments WHERE id = v_pickup) = 'pickup_failed', 'a preview shows the new status and writes nothing');
  v_result := pg_temp.reschedule(v_ops, v_input);
  RETURN NEXT ok((v_result->>'changed')::boolean AND (SELECT status FROM shipments WHERE id = v_pickup) = 'pickup_scheduled',
    'the same window still opens a failed pickup, as scheduled in its wave');
END;
$$;

SELECT * FROM pg_temp.check_reschedule();
SELECT * FROM finish();
ROLLBACK;
