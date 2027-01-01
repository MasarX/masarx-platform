-- A real policy refusal is required before accepting a device discard request.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL TIME ZONE 'UTC';

CREATE FUNCTION pg_temp.set_outbox_actor(p_actor UUID, p_session UUID)
RETURNS VOID LANGUAGE plpgsql AS $fixture$
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', p_actor::TEXT, true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', p_actor, 'role', 'authenticated', 'session_id', p_session)::TEXT, true);
END;
$fixture$;

SELECT plan(50);

CREATE FUNCTION pg_temp.test_fieldops_dead_outbox_entry_record()
RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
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
  v_driver_role UUID;
  v_rider_role UUID;
  v_foreign_role UUID;
  v_device UUID := gen_random_uuid();
  v_other_device UUID := gen_random_uuid();
  v_wrong_role_device UUID := gen_random_uuid();
  v_unassigned_device UUID := gen_random_uuid();
  v_foreign_device UUID := gen_random_uuid();
  v_session UUID := gen_random_uuid();
  v_entry TEXT := gen_random_uuid()::TEXT;
  v_run_entry TEXT := gen_random_uuid()::TEXT;
  v_task_entry TEXT := gen_random_uuid()::TEXT;
  v_scan_entry TEXT := gen_random_uuid()::TEXT;
  v_scan JSONB;
  v_first_scan JSONB;
  v_proof JSONB;
  v_report JSONB;
  v_first JSONB;
  v_before TIMESTAMPTZ;
  v_timeline JSONB;
  v_row JSONB;
  v_call TEXT := 'SELECT api.record_fieldops_dead_outbox_entry_v1(%L::jsonb)';
  v_dispatch TEXT := 'SELECT api.execute_fieldops_outbox_entry_v1(%L::uuid, %L, %L::timestamptz, %L, %L::jsonb)';
  v_queued_at TIMESTAMPTZ := statement_timestamp() - INTERVAL '5 minutes';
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
  INSERT INTO public.tasks (id, organization_id, task_type_id, resource_type, resource_id, status, priority, assigned_to)
  VALUES (v_task, v_org, v_task_type, 'route_stop', v_stop, 'open', 50, v_same_tenant_driver);

  INSERT INTO public.rbac_roles (organization_id, key, name)
  VALUES (v_org, 'driver', 'Driver')
  ON CONFLICT (organization_id, key) DO UPDATE SET is_active = TRUE RETURNING id INTO v_driver_role;
  INSERT INTO public.rbac_roles (organization_id, key, name)
  VALUES (v_other_org, 'driver', 'Driver')
  ON CONFLICT (organization_id, key) DO UPDATE SET is_active = TRUE RETURNING id INTO v_foreign_role;
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  VALUES (v_org, v_driver, v_driver_role), (v_org, v_same_tenant_driver, v_driver_role),
         (v_other_org, v_foreign_driver, v_foreign_role) ON CONFLICT DO NOTHING;
  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  SELECT v_org, v_driver_role, lv.id
  FROM public.lookup_values lv JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
  WHERE ld.category = 'rbac_permission' AND lv.value = 'tasks.complete' ON CONFLICT DO NOTHING;
  INSERT INTO public.user_devices (id, organization_id, user_id, device_platform, device_identifier_sha256)
  SELECT id, org, actor, 'web', encode(digest(id::TEXT, 'sha256'), 'hex')
  FROM (VALUES (v_device, v_org, v_driver), (v_other_device, v_org, v_driver),
    (v_wrong_role_device, v_org, v_operator), (v_unassigned_device, v_org, v_same_tenant_driver),
    (v_foreign_device, v_other_org, v_foreign_driver)) AS fixture(id, org, actor);
  v_proof := jsonb_build_object('p_stop_id', v_stop, 'p_outcome', 'invalid_fixture_outcome',
    'p_idempotency_key', gen_random_uuid(), 'p_evidence', jsonb_build_object('note', 'Synthetic proof note'));
  v_report := jsonb_build_object('entry_id', v_entry, 'device_id', v_device, 'queued_at', v_queued_at);

  RETURN NEXT ok(has_function_privilege('authenticated', 'api.record_fieldops_dead_outbox_entry_v1(jsonb)', 'EXECUTE')
    AND has_function_privilege('authenticated', 'public.record_fieldops_dead_outbox_entry_v1(jsonb)', 'EXECUTE'),
    'authenticated can call the report contract');
  RETURN NEXT ok(NOT has_function_privilege('anon', 'api.record_fieldops_dead_outbox_entry_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.record_fieldops_dead_outbox_entry_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'api.record_fieldops_dead_outbox_entry_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'public.record_fieldops_dead_outbox_entry_v1(jsonb)', 'EXECUTE'),
    'anon and service_role lack EXECUTE on both report entry points');
  RETURN NEXT ok(has_function_privilege('authenticated',
    'api.execute_fieldops_outbox_entry_v1(uuid,text,timestamptz,text,jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.execute_fieldops_outbox_entry_v1(uuid,text,timestamptz,text,jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'api.execute_fieldops_outbox_entry_v1(uuid,text,timestamptz,text,jsonb)', 'EXECUTE'),
    'only authenticated can dispatch an outbox attempt');
  RETURN NEXT ok((SELECT prosecdef FROM pg_proc WHERE oid = 'public.record_fieldops_dead_outbox_entry_v1(jsonb)'::regprocedure)
    AND NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'api.record_fieldops_dead_outbox_entry_v1(jsonb)'::regprocedure),
    'the public report function is a definer and the api wrapper is an invoker');
  RETURN NEXT ok(NOT has_table_privilege('authenticated', 'public.fieldops_outbox_rejections', 'SELECT, INSERT, UPDATE, DELETE')
    AND NOT has_table_privilege('service_role', 'public.fieldops_outbox_rejections', 'SELECT, INSERT, UPDATE, DELETE')
    AND (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.fieldops_outbox_rejections'::regclass),
    'direct reads and writes are closed and RLS is enabled');

  EXECUTE 'SET LOCAL ROLE anon';
  RETURN NEXT throws_ok(format(v_call, v_report), '42501', NULL, 'anon cannot report a discard');
  EXECUTE 'RESET ROLE';
  PERFORM pg_temp.set_outbox_actor(v_driver, v_session);
  -- A second live persona must not rescue the device's selected driver role.
  UPDATE public.user_devices SET active_role_id = v_driver_role WHERE id = v_device;
  INSERT INTO public.rbac_roles (organization_id, key, name, metadata)
  VALUES (v_org, 'outbox_rider', 'Outbox rider', '{"mobile_v2_role":"rider"}') RETURNING id INTO v_rider_role;
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  VALUES (v_org, v_driver, v_rider_role);
  UPDATE public.rbac_user_role_assignments SET effective_from = now() + interval '1 microsecond'
  WHERE user_id = v_driver AND role_id = v_driver_role;
  RETURN NEXT is(public.fieldops_outbox_device_eligible_v1(v_device), false,
    'the selected driver role is unavailable before its start');
  RETURN NEXT is(public.fieldops_outbox_device_eligible_v1(v_other_device), true,
    'an unpinned device can use the caller’s other valid rider assignment');
  UPDATE public.rbac_user_role_assignments SET effective_from = now(), effective_to = now() + interval '1 microsecond'
  WHERE user_id = v_driver AND role_id = v_driver_role;
  RETURN NEXT is(public.fieldops_outbox_device_eligible_v1(v_device), true,
    'the selected role is eligible at the inclusive start and just before the end');
  UPDATE public.rbac_user_role_assignments SET effective_from = now() - interval '1 hour', effective_to = now()
  WHERE user_id = v_driver AND role_id = v_driver_role;
  RETURN NEXT is(public.fieldops_outbox_device_eligible_v1(v_device), false,
    'the selected driver role expires at its end even before revocation');
  UPDATE public.rbac_user_role_assignments SET revoked_at = now() WHERE user_id = v_driver AND role_id = v_rider_role;
  UPDATE public.user_devices SET active_role_id = NULL WHERE id = v_device;
  RETURN NEXT is(public.fieldops_outbox_device_eligible_v1(v_device), false,
    'an unpinned device cannot use either an expired driver or revoked rider');
  UPDATE public.rbac_user_role_assignments SET effective_from = now(), effective_to = NULL
  WHERE user_id = v_driver AND role_id = v_driver_role;
  EXECUTE 'SET LOCAL ROLE authenticated';

  RETURN NEXT throws_ok(format(v_call, v_report), '42501', NULL, 'cannot invent a dead entry');
  RETURN NEXT throws_ok(format(v_call, v_report || jsonb_build_object('action_kind', 'forged')),
    '22023', NULL, 'report rejects additional action or payload fields');
  RETURN NEXT throws_ok(format(v_dispatch, v_device, v_entry, 'infinity', 'submit_fieldops_proof_v1', v_proof),
    '22023', NULL, 'rejects an infinite device queue time');
  RETURN NEXT throws_ok(format(v_dispatch, v_device, v_entry, statement_timestamp() + INTERVAL '1 day',
    'submit_fieldops_proof_v1', v_proof), '22023', NULL, 'rejects queue time later than the server attempt');
  RETURN NEXT is(api.execute_fieldops_outbox_entry_v1(v_device, v_task_entry, v_queued_at, 'ui_execute_command_v1',
    jsonb_build_object('p_action_key', 'tasks.complete', 'p_resource_key', 'tasks',
      'p_selection_id', v_task, 'p_selection_ids', jsonb_build_array(v_task), 'p_selection_count', 1))->>'state',
    'untracked', 'route assignment alone cannot track a task explicitly assigned to someone else');
  RETURN NEXT is(api.execute_fieldops_outbox_entry_v1(v_device, v_task_entry, v_queued_at, 'submit_fieldops_proof_v1',
    v_proof || jsonb_build_object('p_stop_id', v_other_stop))->>'state', 'untracked', 'another driver stop cannot create a rejection');

  RETURN NEXT is(api.execute_fieldops_outbox_entry_v1(v_device, v_entry, v_queued_at, 'submit_fieldops_proof_v1',
    v_proof)->>'state', 'rejected', 'canonical proof refusal creates the server rejection using p_stop_id');
  RETURN NEXT is(api.execute_fieldops_outbox_entry_v1(v_device, v_run_entry, v_queued_at, 'ui_record_route_load_action_v1',
    jsonb_build_object('p_input', jsonb_build_object('route_run_id', v_run, 'actor_user_id', v_driver,
      'organization_id', v_org, 'idempotency_key', v_run_entry, 'action', 'invalid_fixture_action')))->>'state',
    'rejected', 'a canonical run-only refusal is captured');
  RETURN NEXT throws_ok(format(v_call, v_report || jsonb_build_object('device_id', v_other_device)),
    '42501', NULL, 'another registered device of the same account cannot claim the report');
  PERFORM pg_temp.set_outbox_actor(v_driver, gen_random_uuid());
  RETURN NEXT throws_ok(format(v_call, v_report), '42501', NULL, 'a different session cannot claim the original rejection');
  PERFORM pg_temp.set_outbox_actor(v_driver, v_session);
  v_first := api.record_fieldops_dead_outbox_entry_v1(v_report);
  RETURN NEXT is(v_first->>'status', 'accepted', 'original device and session can report after a confirmed rejection');
  RETURN NEXT is(api.record_fieldops_dead_outbox_entry_v1(v_report)->>'report_id', v_first->>'report_id',
    'an immediate report replay returns the same receipt');
  RETURN NEXT is(api.record_fieldops_dead_outbox_entry_v1(
    v_report || jsonb_build_object('entry_id', v_run_entry))->>'status', 'accepted',
    'the run-only rejection can be reported');

  -- A valid scan keeps its canonical row result and writes once.
  v_scan := jsonb_build_object('p_scan', jsonb_build_object('organization_id', v_org, 'route_stop_id', v_stop,
    'scan_type', 'pickup', 'barcode', 'PGT-SCAN', 'device_id', v_device, 'idempotency_key', v_scan_entry));
  v_first_scan := api.execute_fieldops_outbox_entry_v1(v_device, v_scan_entry, v_queued_at, 'record_scan_event_v1', v_scan);
  RETURN NEXT ok(v_first_scan->>'state' = 'accepted' AND v_first_scan#>'{result,0,created}' = 'true'::jsonb
    AND jsonb_array_length(v_first_scan->'result') = 1, 'a valid scan returns the canonical rows');
  RETURN NEXT is(api.execute_fieldops_outbox_entry_v1(v_device, v_scan_entry, v_queued_at, 'record_scan_event_v1', v_scan)->'result',
    jsonb_build_array(jsonb_build_object('scan_event_id', v_first_scan#>'{result,0,scan_event_id}', 'created', FALSE)),
    'a repeated scan returns the original event');
  RETURN NEXT throws_ok(format(v_call, v_report || jsonb_build_object('entry_id', v_scan_entry)),
    '42501', NULL, 'an accepted scan cannot be reported as discarded');

  -- An engine error is recorded apart from a refusal.
  RETURN NEXT is(api.execute_fieldops_outbox_entry_v1(v_device, v_task_entry, v_queued_at, 'submit_fieldops_proof_v1',
    v_proof || '{"p_idempotency_key":"not-a-uuid"}'::jsonb)->>'state', 'rejected', 'a processing error is terminal');

  -- A route departure reuses its entry ID. A later enqueue is a new attempt with its own evidence.
  RETURN NEXT throws_ok(format(v_call, v_report || jsonb_build_object('queued_at', v_queued_at + INTERVAL '1 minute')),
    '42501', NULL, 'an earlier discard does not cover a later enqueue of the same entry');
  RETURN NEXT is(api.execute_fieldops_outbox_entry_v1(v_device, v_entry, v_queued_at + INTERVAL '1 minute',
    'submit_fieldops_proof_v1', v_proof) #>> '{error,message}' IS NOT NULL, TRUE,
    'a later enqueue runs again instead of replaying the earlier rejection');

  EXECUTE 'RESET ROLE';
  RETURN NEXT is((SELECT jsonb_object_agg(error_code, failure_reason) FROM public.fieldops_outbox_rejections
      WHERE organization_id = v_org AND error_code = '22P02')
    || jsonb_build_object('scans', (SELECT count(*) FROM public.scan_events WHERE organization_id = v_org)),
    '{"22P02":"processing_error","scans":1}'::jsonb, 'the processing error keeps its own reason and the scan was written once');
  SELECT discard_accepted_at INTO v_before FROM public.fieldops_outbox_rejections WHERE id = (v_first->>'report_id')::UUID;
  UPDATE public.route_stops SET shipment_id = v_other_shipment WHERE id = v_stop;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(api.record_fieldops_dead_outbox_entry_v1(v_report)->>'report_id', v_first->>'report_id',
    'attachment changes cannot create a second record or redirect the first');
  EXECUTE 'RESET ROLE';
  UPDATE public.route_stops SET shipment_id = v_shipment WHERE id = v_stop;
  UPDATE public.route_runs SET driver_user_id = v_same_tenant_driver WHERE id = v_run;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(api.record_fieldops_dead_outbox_entry_v1(v_report)->>'report_id', v_first->>'report_id',
    'reassignment after rejection does not erase the original authorization');

  PERFORM pg_temp.set_outbox_actor(v_operator, v_session);
  RETURN NEXT throws_ok(format(v_call, v_report || jsonb_build_object('device_id', v_wrong_role_device)),
    '42501', NULL, 'an operator cannot use an owned device to report driver work');
  PERFORM pg_temp.set_outbox_actor(v_same_tenant_driver, v_session);
  RETURN NEXT throws_ok(format(v_call, v_report || jsonb_build_object('device_id', v_unassigned_device)),
    '42501', NULL, 'a different same-tenant driver cannot claim the original driver receipt');
  PERFORM pg_temp.set_outbox_actor(v_foreign_driver, v_session);
  RETURN NEXT throws_ok(format(v_call, v_report || jsonb_build_object('device_id', v_foreign_device)),
    '42501', NULL, 'a cross-tenant driver cannot claim the rejection');
  RETURN NEXT is(api.execute_fieldops_outbox_entry_v1(v_foreign_device, v_entry, v_queued_at, 'submit_fieldops_proof_v1',
    v_proof)->>'state', 'untracked', 'cross-tenant work cannot create a tracked rejection');

  PERFORM pg_temp.set_outbox_actor(v_operator, v_session);
  v_timeline := api.ui_get_shipment_timeline_v1(v_shipment)->'timeline_events';
  SELECT event INTO v_row FROM jsonb_array_elements(v_timeline) event
  WHERE event->>'event_id' = v_first->>'report_id';
  RETURN NEXT is(v_row->>'event_type', 'fieldops_outbox_discard_accepted', 'authorized operator sees the discard request');
  RETURN NEXT is(v_row #>> '{metadata,action_kind}', 'delivery_proof', 'timeline exposes the canonical dropped action kind');
  RETURN NEXT is((v_row #>> '{metadata,device_queued_at}')::TIMESTAMPTZ, v_queued_at, 'timeline exposes the claimed queue time');
  RETURN NEXT ok((v_row #>> '{metadata,server_rejected_at}')::TIMESTAMPTZ BETWEEN statement_timestamp() AND v_before,
    'timeline exposes the server failure time between dispatch and discard');
  RETURN NEXT ok(v_row #>> '{metadata,failure_reason}' IN ('permission', 'rejected'),
    'timeline exposes a bounded reason code');
  RETURN NEXT is((SELECT count(*) FROM jsonb_array_elements(v_timeline) event
    WHERE event #>> '{metadata,action_kind}' = 'route_load'), 1::BIGINT,
    'operator shipment timeline shows one run-only discard from the associated route');
  RETURN NEXT ok(v_row::TEXT NOT LIKE '%Synthetic proof note%' AND v_row::TEXT NOT LIKE '%' || v_driver::TEXT || '%',
    'timeline projection contains neither the proof nor the driver identity');

  PERFORM pg_temp.set_outbox_actor(v_foreign_operator, v_session);
  RETURN NEXT throws_ok(format('SELECT api.ui_get_shipment_timeline_v1(%L::uuid)', v_shipment),
    'P0001', NULL, 'a foreign operator cannot read the shipment timeline');
  EXECUTE 'RESET ROLE';
  RETURN NEXT is((SELECT count(*) FROM public.fieldops_outbox_rejections WHERE organization_id = v_other_org),
    0::BIGINT, 'no cross-tenant writes persisted');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.fieldops_outbox_rejections
    WHERE id = (v_first->>'report_id')::UUID AND discard_accepted_at = v_before
      AND expires_at - failed_at = INTERVAL '30 days' AND shipment_id = v_shipment),
    'the original attachment, acceptance timestamp and retention deadline remain stable');

  UPDATE public.fieldops_outbox_rejections SET expires_at = statement_timestamp()
  WHERE id = (v_first->>'report_id')::UUID;
  PERFORM pg_temp.set_outbox_actor(v_driver, v_session);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(format(v_call, v_report), '42501', NULL, 'expired rejection cannot be reported or replayed');
  PERFORM pg_temp.set_outbox_actor(v_operator, v_session);
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM jsonb_array_elements(api.ui_get_shipment_timeline_v1(v_shipment)->'timeline_events') event
    WHERE event->>'event_id' = v_first->>'report_id'), 'the timeline hides expired rows before physical purge');
  EXECUTE 'RESET ROLE';
  EXECUTE (SELECT command FROM cron.job WHERE jobname = 'fieldops_outbox_rejections_purge_hourly');
  RETURN NEXT is((SELECT count(*) FROM public.fieldops_outbox_rejections WHERE organization_id = v_org),
    3::BIGINT, 'the scheduled command deletes the expired row and preserves the fresh rejections');
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_dead_outbox_entry_record();
SELECT * FROM finish();
ROLLBACK;
