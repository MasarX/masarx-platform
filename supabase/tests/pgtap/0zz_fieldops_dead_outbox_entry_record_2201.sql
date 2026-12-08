-- #2201: a cleared dead FieldOps outbox entry is recorded once, only for the caller's own
-- assigned work, and shows for its tenant operator but not for another tenant.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL TIME ZONE 'UTC';

SELECT plan(31);

CREATE FUNCTION pg_temp.test_fieldops_dead_outbox_entry_record()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_other_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_driver UUID := gen_random_uuid();
  v_same_tenant_driver UUID := gen_random_uuid();
  v_foreign_driver UUID := gen_random_uuid();
  v_operator UUID := gen_random_uuid();
  v_foreign_operator UUID := gen_random_uuid();
  v_run UUID := gen_random_uuid();
  v_other_run UUID := gen_random_uuid();
  v_foreign_run UUID := gen_random_uuid();
  v_stop UUID := gen_random_uuid();
  v_other_stop UUID := gen_random_uuid();
  v_shipment UUID := gen_random_uuid();
  v_other_shipment UUID := gen_random_uuid();
  v_task UUID := gen_random_uuid();
  v_task_type UUID;
  v_policy JSONB;
  v_policy_schema INT;
  v_tenant UUID;
  v_entry JSONB;
  v_first JSONB;
  v_replay JSONB;
  v_result JSONB;
  v_timeline JSONB;
  v_record JSONB;
  v_call TEXT := 'SELECT api.record_fieldops_dead_outbox_entry_v1(%L::jsonb)';
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'Dead outbox fixture', 'pgt-dead-outbox-' || id FROM unnest(ARRAY[v_org, v_other_org]) AS o(id);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, org, id || '@example.test', 'Dead outbox fixture user', user_type, 'active', 'tenant'
  FROM (VALUES (v_driver, v_org, 'driver'), (v_same_tenant_driver, v_org, 'driver'),
    (v_foreign_driver, v_other_org, 'driver'), (v_operator, v_org, 'ops_admin'),
    (v_foreign_operator, v_other_org, 'ops_admin')) a(id, org, user_type);
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'Dead outbox client', 'pgt-dead-outbox-' || v_client, 'active');

  -- Each tenant's operator can read shipments and the audit log in its own tenant only.
  SELECT version INTO STRICT v_policy_schema FROM public.schema_registry
  WHERE category = 'access_control_policy' AND is_active ORDER BY version DESC LIMIT 1;
  FOREACH v_tenant IN ARRAY ARRAY[v_org, v_other_org] LOOP
    v_policy := public.resolve_settings_merged('access_control_policy', 'tenant', v_tenant);
    v_policy := jsonb_set(v_policy, '{roles}', COALESCE(v_policy->'roles', '[]'::jsonb) || jsonb_build_array(
      jsonb_build_object('key', 'dead_outbox_operator', 'label', 'dead_outbox_operator',
        'capability_keys', '["shipments.read","audit_log.read"]'::jsonb)));
    v_policy := jsonb_set(v_policy, '{assignments}', COALESCE(v_policy->'assignments', '{}'::jsonb) || jsonb_build_object(
      'user_id', COALESCE(v_policy #> '{assignments,user_id}', '{}'::jsonb) || jsonb_build_object(
        CASE WHEN v_tenant = v_org THEN v_operator ELSE v_foreign_operator END::text,
        '["dead_outbox_operator"]'::jsonb)));
    PERFORM public.upsert_settings_value_v1('access_control_policy', 'tenant', v_tenant, v_policy, v_policy_schema,
      'Dead outbox record fixture');
  END LOOP;

  INSERT INTO public.route_runs (id, organization_id, driver_user_id, status, planned_date)
  VALUES (v_run, v_org, v_driver, 'in_progress', current_date),
    (v_other_run, v_org, v_same_tenant_driver, 'in_progress', current_date),
    (v_foreign_run, v_other_org, v_foreign_driver, 'in_progress', current_date);
  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status, box_count, cod_amount)
  VALUES (v_shipment, v_org, v_client, 'PGT' || upper(left(v_shipment::text, 12)), 'delivery', 'out_for_delivery', 1, 0),
    (v_other_shipment, v_org, v_client, 'PGT' || upper(left(v_other_shipment::text, 12)), 'delivery', 'out_for_delivery', 1, 0);
  INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, sequence_order)
  VALUES (v_stop, v_org, v_run, v_client, v_shipment, 1),
    (v_other_stop, v_org, v_other_run, v_client, v_other_shipment, 1);
  INSERT INTO public.task_types (id, organization_id, key, name, default_priority, default_queue_key, enabled, metadata)
  VALUES (gen_random_uuid(), v_org, 'route_stop_execute', 'Route Stop Execute', 50, 'default', TRUE, '{}'::jsonb)
  ON CONFLICT (organization_id, key) DO UPDATE SET name = EXCLUDED.name
  RETURNING id INTO v_task_type;
  INSERT INTO public.tasks (id, organization_id, task_type_id, resource_type, resource_id, status, priority)
  VALUES (v_task, v_org, v_task_type, 'route_stop', v_stop, 'open', 50);

  v_entry := jsonb_build_object('entry_id', 'scan-' || v_stop, 'kind', 'record_scan_event_v1',
    'failure_reason', 'permission', 'queued_at', '2026-12-08T09:00:00Z', 'failed_at', '2026-12-08T09:05:00Z',
    'shipment_id', v_shipment, 'route_stop_id', v_stop);

  RETURN NEXT ok(has_function_privilege('authenticated', 'api.record_fieldops_dead_outbox_entry_v1(jsonb)', 'EXECUTE')
    AND has_function_privilege('authenticated', 'public.record_fieldops_dead_outbox_entry_v1(jsonb)', 'EXECUTE'),
    'authenticated can call the record contract');
  RETURN NEXT ok(NOT has_function_privilege('anon', 'api.record_fieldops_dead_outbox_entry_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.record_fieldops_dead_outbox_entry_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'api.record_fieldops_dead_outbox_entry_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'public.record_fieldops_dead_outbox_entry_v1(jsonb)', 'EXECUTE'),
    'anon and service_role lack EXECUTE on both functions');
  RETURN NEXT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.record_fieldops_dead_outbox_entry_v1(jsonb)'::regprocedure)
    AND NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'api.record_fieldops_dead_outbox_entry_v1(jsonb)'::regprocedure),
    TRUE, 'the public function is SECURITY DEFINER and the api wrapper is SECURITY INVOKER');

  EXECUTE 'SET LOCAL ROLE anon';
  RETURN NEXT throws_ok(format(v_call, v_entry), '42501', NULL, 'anon cannot record');

  -- Driver, own assigned work.
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  v_first := api.record_fieldops_dead_outbox_entry_v1(v_entry);
  RETURN NEXT is(v_first->>'recorded', 'true', 'the assigned driver records a cleared entry');
  RETURN NEXT is(v_first->>'resource_type' || ':' || (v_first->>'resource_id'), 'shipment:' || v_shipment,
    'the record is attached to the shipment of the assigned stop');
  v_replay := api.record_fieldops_dead_outbox_entry_v1(v_entry);
  RETURN NEXT is(v_replay->>'recorded', 'false', 'a second call for the same entry records nothing');
  RETURN NEXT is(v_replay->>'decision_log_id', v_first->>'decision_log_id', 'a replay returns the first record');
  v_result := api.record_fieldops_dead_outbox_entry_v1(v_entry || jsonb_build_object('failed_at', '2026-12-08T10:00:00Z'));
  RETURN NEXT is(v_result->>'decision_log_id', v_first->>'decision_log_id', 'the entry id alone keys the record');

  v_result := api.record_fieldops_dead_outbox_entry_v1(jsonb_build_object('entry_id', 'task-' || v_task,
    'kind', 'ui_execute_command_v1', 'action_key', 'tasks.complete', 'failure_reason', 'network',
    'queued_at', '2026-12-08T09:00:00Z', 'failed_at', '2026-12-08T09:05:00Z', 'task_id', v_task));
  RETURN NEXT is(v_result->>'resource_id', v_shipment::text, 'a task reference resolves to its stop shipment');
  v_result := api.record_fieldops_dead_outbox_entry_v1(jsonb_build_object('entry_id', 'departure-' || v_run,
    'kind', 'ui_confirm_route_run_departure_v1', 'failure_reason', 'conflict',
    'queued_at', '2026-12-08T09:00:00Z', 'failed_at', '2026-12-08T09:05:00Z', 'route_run_id', v_run));
  RETURN NEXT is(v_result->>'resource_type' || ':' || (v_result->>'resource_id'), 'route_run:' || v_run,
    'a route-only entry is recorded against the assigned run');

  RETURN NEXT throws_ok(format(v_call, v_entry || jsonb_build_object('entry_id', 'mix', 'shipment_id', v_other_shipment)),
    '42501', NULL, 'a shipment that does not match the assigned stop is denied');
  RETURN NEXT throws_ok(format(v_call, (v_entry - 'route_stop_id') || jsonb_build_object('entry_id', 'other',
    'shipment_id', v_other_shipment)), '42501', NULL, 'another driver''s shipment is denied');
  RETURN NEXT throws_ok(format(v_call, v_entry - 'shipment_id' - 'route_stop_id' || jsonb_build_object('entry_id', 'none')),
    '42501', NULL, 'an entry without a work reference is denied');
  RETURN NEXT throws_ok(format(v_call, v_entry || jsonb_build_object('entry_id', 'extra', 'barcode', 'PGT-1')),
    '22023', NULL, 'payload keys other than references and codes are rejected');
  RETURN NEXT throws_ok(format(v_call, v_entry || jsonb_build_object('entry_id', 'reason', 'failure_reason', 'free text')),
    '22023', NULL, 'a failure reason outside the lookup is rejected');
  RETURN NEXT throws_ok(format(v_call, v_entry || jsonb_build_object('entry_id', 'self',
    'kind', 'record_fieldops_dead_outbox_entry_v1')), '22023', NULL, 'a record of a record is rejected');

  -- Driver, same tenant but not assigned; driver of another tenant.
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_same_tenant_driver::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_same_tenant_driver, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(format(v_call, v_entry), '42501', NULL, 'an unassigned driver in the same tenant is denied');
  RETURN NEXT throws_ok(format(v_call, jsonb_build_object('entry_id', 't', 'kind', 'ui_execute_command_v1',
    'failure_reason', 'network', 'queued_at', '2026-12-08T09:00:00Z', 'failed_at', '2026-12-08T09:05:00Z',
    'task_id', v_task)), '42501', NULL, 'an unassigned driver cannot record through the assigned task');
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_foreign_driver::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_foreign_driver, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(format(v_call, v_entry), '42501', NULL, 'a driver from another tenant is denied');
  RETURN NEXT throws_ok(format(v_call, (v_entry - 'shipment_id' - 'route_stop_id') || jsonb_build_object('route_run_id', v_run)),
    '42501', NULL, 'a driver from another tenant cannot record against this tenant run');

  -- Operator of the same tenant sees the record on the shipment timeline (existing read contract).
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', v_operator::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_operator, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  v_timeline := api.ui_get_shipment_timeline_v1(v_shipment);
  RETURN NEXT is((SELECT count(*)::INT FROM jsonb_array_elements(COALESCE(v_timeline->'timeline_events', '[]'::jsonb)) e(value)
    WHERE e.value->>'event_source' = 'decision_log' AND e.value->>'event_type' = 'fieldops_outbox_dead_cleared'), 2,
    'the tenant operator sees one timeline event per cleared entry on the shipment');
  RETURN NEXT ok(EXISTS (
    SELECT 1 FROM jsonb_array_elements(COALESCE(v_timeline->'timeline_events', '[]'::jsonb)) e(value)
    WHERE e.value->>'event_source' = 'decision_log' AND e.value->>'event_id' = v_first->>'decision_log_id'
      AND e.value->>'summary' = 'permission'
  ), 'the cleared entry shows on its operator''s shipment timeline with its failure reason');

  -- Operator of another tenant cannot see it.
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', v_foreign_operator::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_foreign_operator, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_like(format('SELECT api.ui_get_shipment_timeline_v1(%L::uuid)', v_shipment),
    '%not found or inaccessible%', 'an operator of another tenant cannot open the shipment timeline');
  RETURN NEXT throws_ok('SELECT count(*) FROM public.decision_log', '42501', NULL,
    'an operator of another tenant has no direct read of the decision log');

  -- Stored content, read as the table owner.
  EXECUTE 'RESET ROLE';
  SELECT to_jsonb(dl) INTO v_record FROM public.decision_log dl
  WHERE dl.id = (v_first->>'decision_log_id')::UUID;
  RETURN NEXT is(v_record->>'organization_id', v_org::text, 'the record belongs to the driver''s tenant');
  RETURN NEXT is(v_record->'decision_inputs' - 'actor_user_id', jsonb_build_object('kind', 'record_scan_event_v1',
    'failure_reason', 'permission', 'queued_at', '2026-12-08T09:00:00+00:00', 'failed_at', '2026-12-08T09:05:00+00:00',
    'shipment_id', v_shipment, 'route_stop_id', v_stop, 'route_run_id', v_run),
    'the record holds kind, reason, times and references only');
  RETURN NEXT is(v_record#>>'{decision_inputs,actor_user_id}', v_driver::text, 'the record names the recording driver');

  -- The driver who recorded it cannot record into, or read from, another tenant.
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(format(v_call, (v_entry - 'shipment_id' - 'route_stop_id')
    || jsonb_build_object('entry_id', 'foreign-run', 'route_run_id', v_foreign_run)),
    '42501', NULL, 'the driver cannot record against another tenant run');

  EXECUTE 'RESET ROLE';
  RETURN NEXT is((SELECT count(*)::INT FROM public.decision_log dl
    WHERE dl.organization_id = v_org AND dl.decision_category = 'fieldops_outbox_dead_cleared'), 3,
    'exactly three records exist after the replays and denials');
  RETURN NEXT is((SELECT count(*)::INT FROM public.decision_log dl
    WHERE dl.organization_id = v_other_org AND dl.decision_category = 'fieldops_outbox_dead_cleared'), 0,
    'no record was written for the other tenant');
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_dead_outbox_entry_record();

SELECT * FROM finish();
ROLLBACK;
