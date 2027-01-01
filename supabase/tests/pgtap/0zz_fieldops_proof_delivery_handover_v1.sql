BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(26);

SELECT is(
  (
    SELECT array_agg(acl.grantee::regrole::text ORDER BY acl.grantee::regrole::text)
    FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(p.proacl) acl
    WHERE p.oid = 'public.submit_fieldops_proof_v1(uuid,text,jsonb,uuid)'::regprocedure
      AND acl.grantee <> p.proowner
      AND acl.privilege_type = 'EXECUTE'
  ),
  ARRAY['authenticated', 'service_role']::text[],
  'proof RPC grants EXECUTE to authenticated and service_role'
);

CREATE FUNCTION pg_temp.test_fieldops_proof_delivery_handover_v1()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $test$
DECLARE
  org_id UUID := gen_random_uuid();
  other_org_id UUID := gen_random_uuid();
  driver_id UUID := gen_random_uuid();
  other_driver_id UUID := gen_random_uuid();
  client_id UUID := gen_random_uuid();
  sender_id UUID := gen_random_uuid();
  branch_id UUID := gen_random_uuid();
  run_id UUID := gen_random_uuid();
  stop_ids UUID[] := ARRAY[gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid()];
  shipment_ids UUID[] := ARRAY[gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid()];
  stop_kinds TEXT[] := ARRAY['delivery', 'delivery', 'delivery', 'pickup', 'swap'];
  task_type_id UUID;
  signature_id UUID := gen_random_uuid();
  other_stop_signature_id UUID := gen_random_uuid();
  other_tenant_signature_id UUID := gen_random_uuid();
  signature_stop_photo_id UUID := gen_random_uuid();
  legacy_stop_photo_id UUID := gen_random_uuid();
  active_mode TEXT := 'signature_' || gen_random_uuid();
  inactive_mode TEXT := 'inactive_' || gen_random_uuid();
  unknown_mode TEXT := 'unknown_' || gen_random_uuid();
  invalid_mode_message CONSTANT TEXT := 'Select an available handover mode to complete the delivery';
  rpc_sql CONSTANT TEXT := 'SELECT public.submit_fieldops_proof_v1(%L::uuid, %L, %L::jsonb, gen_random_uuid())';
  scan_proof JSONB;
  invalid_mode_case RECORD;
  error_state TEXT;
  error_message TEXT;
  error_detail TEXT;
  result JSONB;
  event_id UUID;
  event_payload JSONB;
  expected_proof JSONB;
  proof_key UUID := gen_random_uuid();
  proof_device UUID := gen_random_uuid();
  proof_args JSONB;
  queued_at TIMESTAMPTZ := statement_timestamp();
  accepted JSONB;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
  VALUES (org_id, 'Proof fixture', 'proof-' || org_id),
         (other_org_id, 'Other proof fixture', 'proof-' || other_org_id);
  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status)
  VALUES (driver_id, org_id, driver_id || '@example.test', 'Driver fixture', 'fieldops_money_driver', 'active'),
         (other_driver_id, other_org_id, other_driver_id || '@example.test', 'Other driver fixture', 'driver', 'active');

  INSERT INTO public.clients (id, organization_id, name, slug)
  VALUES (client_id, org_id, 'Client fixture', 'proof-' || client_id);
  INSERT INTO public.senders (id, client_id, name, brand_name, auto_provisioned, status)
  VALUES (sender_id, client_id, 'Sender fixture', 'Sender fixture', true, 'active');

  PERFORM public.bootstrap_tenant_onboarding_v1(org_id, 'pgtap:fieldops-handover-bootstrap');
  PERFORM public.provision_rbac_roles_from_templates_v1(org_id, ARRAY['driver'], driver_id);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT org_id, driver_id, r.id, driver_id
  FROM public.rbac_roles r
  WHERE r.organization_id = org_id AND r.key = 'driver'
  ON CONFLICT DO NOTHING;

  PERFORM public.provision_rbac_roles_from_templates_v1(other_org_id, ARRAY['driver'], other_driver_id);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT other_org_id, other_driver_id, r.id, other_driver_id
  FROM public.rbac_roles r
  WHERE r.organization_id = other_org_id AND r.key = 'driver'
  ON CONFLICT DO NOTHING;

  INSERT INTO public.branches (id, organization_id, name, code, branch_type, timezone, is_active)
  VALUES (branch_id, org_id, 'Branch fixture', 'proof-' || left(branch_id::text, 8), 'primary', 'Asia/Riyadh', true);
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date, planned_start_at)
  VALUES (run_id, org_id, branch_id, driver_id, 'in_progress', CURRENT_DATE, now());

  INSERT INTO public.shipments (id, organization_id, client_id, sender_id, service_type, tracking_number,
                                box_count, priority_score, status, status_updated_at)
  SELECT fixture.shipment_id, org_id, client_id, sender_id, fixture.kind,
         'POD-' || left(fixture.shipment_id::text, 8), 1, 50, 'pending', now()
  FROM unnest(shipment_ids, stop_kinds) AS fixture(shipment_id, kind);

  INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, stop_kind,
                                  sequence_order, planned_window_start_at, metadata)
  SELECT fixture.stop_id, org_id, run_id, client_id, fixture.shipment_id, fixture.kind,
         fixture.sequence_order::int, now(), '{"status":"open"}'::jsonb
  FROM unnest(stop_ids, shipment_ids, stop_kinds) WITH ORDINALITY AS fixture(stop_id, shipment_id, kind, sequence_order);

  INSERT INTO public.task_types (organization_id, key, name, default_priority, default_queue_key, enabled, metadata)
  VALUES (org_id, 'route_stop_execute', 'Route Stop Execute', 50, 'default', true, '{}'::jsonb)
  ON CONFLICT (organization_id, key) DO UPDATE SET name = EXCLUDED.name
  RETURNING id INTO task_type_id;
  INSERT INTO public.tasks (
    organization_id, client_id, sender_id, task_type_id, resource_type, resource_id,
    status, priority, queue_key, assigned_to, assigned_at, idempotency_key, metadata
  )
  SELECT org_id, client_id, sender_id, task_type_id, 'route_stop', fixture.stop_id,
         'open', 50, 'default', driver_id, now(), 'pgtap-proof-' || fixture.stop_id,
         jsonb_build_object('route_run_id', run_id, 'route_stop_id', fixture.stop_id, 'shipment_id', fixture.shipment_id)
  FROM unnest(stop_ids, shipment_ids) AS fixture(stop_id, shipment_id);

  INSERT INTO public.lookup_values (lookup_definition_id, value, label, status, metadata)
  SELECT ld.id, fixture.mode, fixture.label, fixture.status, '{"requires_signature":true}'::jsonb
  FROM public.lookup_definitions ld
  CROSS JOIN (VALUES (active_mode, 'Signature fixture', 'active'),
                     (inactive_mode, 'Unavailable fixture', 'draft')) AS fixture(mode, label, status)
  WHERE ld.category = 'delivery_handover_mode';

  INSERT INTO public.artifacts (
    id, organization_id, storage_bucket, storage_key, mime_type, size_bytes, created_by_user_id, source_system, metadata
  )
  VALUES
    (signature_id, org_id, 'fieldops-pod', 'pgtap/' || signature_id || '.png', 'image/png', 128,
     driver_id, 'fieldops_mobile_v2',
     jsonb_build_object('artifact_kind', 'signature', 'proof_type', 'sig', 'route_stop_id', stop_ids[1])),
    (other_stop_signature_id, org_id, 'fieldops-pod', 'pgtap/' || other_stop_signature_id || '.png', 'image/png', 128,
     driver_id, 'fieldops_mobile_v2',
     jsonb_build_object('artifact_kind', 'signature', 'proof_type', 'sig', 'route_stop_id', stop_ids[2])),
    (other_tenant_signature_id, other_org_id, 'fieldops-pod', 'pgtap/' || other_tenant_signature_id || '.png', 'image/png', 128,
     other_driver_id, 'fieldops_mobile_v2',
     jsonb_build_object('artifact_kind', 'signature', 'proof_type', 'sig', 'route_stop_id', stop_ids[1])),
    (signature_stop_photo_id, org_id, 'fieldops-pod', 'pgtap/' || signature_stop_photo_id || '.jpg', 'image/jpeg', 128,
     driver_id, 'fieldops_mobile_v2',
     jsonb_build_object('artifact_kind', 'photo', 'proof_type', 'photo', 'route_stop_id', stop_ids[1])),
    (legacy_stop_photo_id, org_id, 'fieldops-pod', 'pgtap/' || legacy_stop_photo_id || '.jpg', 'image/jpeg', 128,
     driver_id, 'fieldops_mobile_v2',
     jsonb_build_object('artifact_kind', 'photo', 'proof_type', 'photo', 'route_stop_id', stop_ids[2]));

  SET LOCAL ROLE anon;
  RETURN NEXT throws_ok(format(rpc_sql, stop_ids[1], 'delivered', '{}'::jsonb),
    '42501', 'permission denied for schema public', 'anon cannot invoke the proof RPC');
  RESET ROLE;

  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  SET LOCAL ROLE service_role;
  RETURN NEXT throws_ok(format(rpc_sql, stop_ids[1], 'delivered', '{}'::jsonb),
    '42501', 'submit_fieldops_proof_v1 requires authenticated user',
    'service_role can invoke the proof RPC and still needs a driver identity');
  RESET ROLE;

  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', other_driver_id::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', other_driver_id, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format(rpc_sql, stop_ids[1], 'delivered', jsonb_build_object('handover_mode', active_mode)),
    '42501', format('submit_fieldops_proof_v1: stop %s outside tenant scope', stop_ids[1]),
    'authenticated driver cannot submit delivery proof for another tenant');
  RESET ROLE;

  PERFORM set_config('request.jwt.claim.sub', driver_id::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', driver_id, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  scan_proof := jsonb_build_object('pod_methods', 'scan',
    'scan_codes', jsonb_build_array('POD-' || left(shipment_ids[1]::text, 8) || ':1'),
    'artifact_ids', jsonb_build_array(signature_stop_photo_id));

  FOR invalid_mode_case IN
    SELECT * FROM (VALUES
      ('delivered', jsonb_build_object('handover_mode', unknown_mode),
       'delivery proof rejects an unknown handover mode'),
      ('partial', jsonb_build_object('pod', jsonb_build_object('handover_mode', inactive_mode)),
       'partial delivery proof rejects an inactive handover mode'),
      ('delivered', '{}'::jsonb, 'delivery proof requires a handover mode'),
      ('partial', '{}'::jsonb, 'partial delivery proof requires a handover mode')
    ) AS cases(outcome, evidence, description)
  LOOP
    error_state := NULL;
    error_message := NULL;
    error_detail := NULL;
    BEGIN
      PERFORM public.submit_fieldops_proof_v1(
        stop_ids[1], invalid_mode_case.outcome, scan_proof || invalid_mode_case.evidence, gen_random_uuid());
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS error_state = RETURNED_SQLSTATE,
        error_message = MESSAGE_TEXT, error_detail = PG_EXCEPTION_DETAIL;
    END;
    RETURN NEXT is(
      ARRAY[error_state, error_message, error_detail],
      ARRAY['23514', invalid_mode_message, 'fieldops_handover_mode_invalid'],
      invalid_mode_case.description);
  END LOOP;
  RETURN NEXT throws_ok(format(rpc_sql, stop_ids[1], 'delivered', scan_proof || jsonb_build_object('handover_mode', active_mode)),
    '23514', format('delivery handover mode %s requires signature_artifact_id', active_mode),
    'signature-required handover refuses delivery proof without a signature');
  RETURN NEXT throws_ok(format(rpc_sql, stop_ids[1], 'delivered',
                          scan_proof || jsonb_build_object('handover_mode', active_mode, 'signature_artifact_id', gen_random_uuid())),
    '23514', 'Capture the delivery signature again', 'delivery proof rejects an unregistered signature reference');
  RETURN NEXT throws_ok(format(rpc_sql, stop_ids[1], 'delivered',
                          scan_proof || jsonb_build_object('handover_mode', active_mode, 'signature_artifact_id', other_stop_signature_id)),
    '23514', 'Capture the delivery signature again', 'delivery proof rejects a signature registered for another stop');
  RETURN NEXT throws_ok(format(rpc_sql, stop_ids[1], 'delivered',
                          scan_proof || jsonb_build_object('handover_mode', active_mode, 'signature_artifact_id', other_tenant_signature_id)),
    '23514', 'Capture the delivery signature again', 'delivery proof rejects a signature registered for another tenant');

  expected_proof := jsonb_build_object('handover_mode', active_mode, 'signature_artifact_id', signature_id);
  result := public.submit_fieldops_proof_v1(stop_ids[1], 'delivered',
    scan_proof || jsonb_build_object('pod_methods', 'scan+sig', 'pod', expected_proof), gen_random_uuid());
  event_id := (result->>'task_event_id')::uuid;
  RETURN NEXT ok(result->>'state' = 'done' AND event_id IS NOT NULL,
    'assigned driver completes a signature-required handover with saved signature evidence');

  -- Spend the tenant's full rolling request allowance. Both the direct proof
  -- and a tracked replay must roll back, leaving no permanent device refusal.
  RESET ROLE;
  UPDATE public.shipments SET cod_amount = 80, cod_currency = 'SAR' WHERE id = shipment_ids[2];
  INSERT INTO public.user_devices (id, organization_id, user_id, device_platform, device_identifier_sha256)
    VALUES (proof_device, org_id, driver_id, 'web', encode(extensions.digest(proof_device::text, 'sha256'), 'hex'));
  INSERT INTO public.system_work_noisy_neighbor_policy (scope_type, scope_id, queue_key, max_per_minute)
    VALUES ('tenant', org_id, 'requests', 100);
  PERFORM public.system_work_charge_v1('requests', org_id, 100);
  proof_args := jsonb_build_object('p_stop_id', stop_ids[2], 'p_outcome', 'delivered',
    'p_idempotency_key', proof_key, 'p_evidence', jsonb_build_object('pod_methods', 'scan',
      'scan_codes', jsonb_build_array('POD-' || left(shipment_ids[2]::text, 8) || ':1'),
      'artifact_ids', jsonb_build_array(legacy_stop_photo_id),
      'payment_collection', jsonb_build_object('method', 'cash', 'collected_amount', 80),
      'handover_mode', 'mailroom'));
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', driver_id, 'role', 'authenticated', 'session_id', gen_random_uuid())::text, true);
  SET LOCAL ROLE authenticated;
  error_state := NULL;
  error_detail := NULL;
  BEGIN
    PERFORM api.submit_fieldops_proof_v1(stop_ids[2], 'delivered', proof_args->'p_evidence', proof_key);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS error_state = RETURNED_SQLSTATE, error_detail = PG_EXCEPTION_DETAIL;
  END;
  RETURN NEXT is(ARRAY[error_state, error_detail], ARRAY['PT429', 'route_stop_closeout_deferred'],
    'the API preserves the exact deferred admission signal');
  RETURN NEXT throws_ok(format(
    'SELECT api.execute_fieldops_outbox_entry_v1(%L::uuid, %L, %L::timestamptz, %L, %L::jsonb)',
    proof_device, proof_key, queued_at, 'submit_fieldops_proof_v1', proof_args),
    'PT429', NULL, 'tracked proof replay propagates deferral instead of recording a rejection');
  RESET ROLE;
  RETURN NEXT ok(NOT EXISTS (SELECT FROM public.fieldops_outbox_rejections WHERE device_id = proof_device)
    AND NOT EXISTS (SELECT FROM public.decision_log WHERE correlation_id = proof_key)
    AND NOT EXISTS (SELECT FROM public.task_events WHERE idempotency_key = 'fieldops_proof:' || proof_key)
    AND NOT EXISTS (SELECT FROM public.shipment_actions WHERE shipment_id = shipment_ids[2]
      AND payment_collection_outcome = 'collected'), 'no refusal, proof decision, transition or payment committed');
  RETURN NEXT is((SELECT sum(units) FROM public.system_work_charges
    WHERE organization_id = org_id AND queue_key = 'requests'), 100::bigint, 'deferral did not spend another unit');

  UPDATE public.system_work_charges SET charged_at = clock_timestamp() - interval '61 seconds'
    WHERE organization_id = org_id AND queue_key = 'requests';
  SET LOCAL ROLE authenticated;
  accepted := api.execute_fieldops_outbox_entry_v1(proof_device, proof_key::text, queued_at,
    'submit_fieldops_proof_v1', proof_args);
  RETURN NEXT is(accepted->>'state', 'accepted', 'tracked proof is accepted after capacity returns');
  result := accepted->'result';
  RETURN NEXT is(result->>'state', 'done', 'delivery proof completes with a mode that needs no signature');
  accepted := api.submit_fieldops_proof_v1(stop_ids[2], 'delivered', proof_args->'p_evidence', proof_key);
  RETURN NEXT ok(accepted->>'state' = 'replayed' AND accepted->>'shipment_action_id' = result->>'shipment_action_id'
    AND accepted->>'task_event_id' = result->>'task_event_id', 'lost response replay returns the original closeout');
  RESET ROLE;
  RETURN NEXT is((SELECT count(*) FROM public.task_events WHERE idempotency_key = 'fieldops_proof:' || proof_key),
    1::bigint, 'one proof transition after recovery and replay');
  RETURN NEXT is((SELECT array_agg(sa.payment_collected_amount) FROM public.shipment_actions sa
    WHERE sa.shipment_id = shipment_ids[2] AND sa.payment_collection_outcome = 'collected'),
    ARRAY[80::numeric], 'one COD collection for the original amount');
  UPDATE public.system_work_noisy_neighbor_policy SET enabled = false WHERE scope_id = org_id AND queue_key = 'requests';
  SET LOCAL ROLE authenticated;

  result := public.submit_fieldops_proof_v1(stop_ids[3], 'failed',
    jsonb_build_object('status_reason', 'no_answer', 'handover_mode', unknown_mode), gen_random_uuid());
  RETURN NEXT is(result->>'state', 'failed', 'failed delivery retains its closeout behavior');

  result := public.submit_fieldops_proof_v1(stop_ids[4], 'delivered',
    '{"source":"fieldops_mobile_v2_pickup","stop_kind":"pickup","pickup_action":"handoff","pod_methods":"pickup_handoff","confirmed_quantity":1,"expected_quantity":1}',
    gen_random_uuid());
  RETURN NEXT is(result->>'state', 'done', 'pickup handoff completes without a delivery handover mode');

  result := public.submit_fieldops_proof_v1(stop_ids[5], 'delivered',
    jsonb_build_object('pod_methods', 'scan', 'scan_codes',
      jsonb_build_array('POD-' || left(shipment_ids[5]::text, 8) || ':1')), gen_random_uuid());
  RETURN NEXT is(result->>'state', 'done', 'swap stop completes without a delivery handover mode');
  RESET ROLE;

  SELECT te.payload INTO event_payload FROM public.task_events te WHERE te.id = event_id;
  RETURN NEXT ok(event_payload @> expected_proof AND event_payload->'pod' @> expected_proof,
    'task event stores the handover mode and signature at both payload paths');
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_proof_delivery_handover_v1();
SELECT * FROM finish();
ROLLBACK;
