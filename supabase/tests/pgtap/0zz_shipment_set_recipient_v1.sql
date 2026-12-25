-- pgTAP: link a recipient to an existing shipment.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(50);

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true);
  PERFORM set_config('request.jwt.claim.role', CASE WHEN p_user IS NULL THEN '' ELSE 'authenticated' END, true);
  PERFORM set_config('request.jwt.claims', CASE WHEN p_user IS NULL THEN ''
    ELSE json_build_object('sub', p_user, 'role', 'authenticated')::text END, true);
END;
$$;

-- Calls the browser wrapper as the caller, with the real SQL role.
CREATE FUNCTION pg_temp.set_recipient(p_user uuid, p_input jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM pg_temp.act_as(p_user);
  EXECUTE 'SET LOCAL ROLE authenticated';
  v_result := api.shipment_set_recipient_v1(p_input);
  EXECUTE 'RESET ROLE';
  RETURN v_result;
END;
$$;

CREATE FUNCTION pg_temp.check_set_recipient() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other_org uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_client_b uuid := gen_random_uuid();
  v_client_x uuid := gen_random_uuid();
  v_sender uuid := gen_random_uuid();
  v_sender_two uuid := gen_random_uuid();
  v_ops uuid := gen_random_uuid();
  v_client_user uuid := gen_random_uuid();
  v_client_b_user uuid := gen_random_uuid();
  v_sender_user uuid := gen_random_uuid();
  v_driver uuid := gen_random_uuid();
  v_other_ops uuid := gen_random_uuid();
  v_ship uuid := gen_random_uuid();
  v_ship_routed uuid := gen_random_uuid();
  v_ship_other uuid := gen_random_uuid();
  v_rec uuid := gen_random_uuid();
  v_rec_b uuid := gen_random_uuid();
  v_rec_x uuid := gen_random_uuid();
  v_address uuid := gen_random_uuid();
  v_run uuid;
  v_stop uuid;
  v_task uuid;
  v_task_type uuid;
  v_session uuid;
  v_key text := gen_random_uuid()::text;
  v_input jsonb;
  v_new jsonb;
  v_result jsonb;
  v_again jsonb;
  v_status text;
  v_case record;
  v_created uuid;
  v_before jsonb;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO organizations (id, name, slug) VALUES
    (v_org, 'Recipient org', 'recipient-' || v_org), (v_other_org, 'Other org', 'recipient-' || v_other_org);
  INSERT INTO clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Client A', 'recipient-' || v_client, 'active'),
    (v_client_b, v_org, 'Client B', 'recipient-' || v_client_b, 'active'),
    (v_client_x, v_other_org, 'Client X', 'recipient-' || v_client_x, 'active');
  INSERT INTO senders (id, client_id, name, brand_name, status) VALUES
    (v_sender, v_client, 'Sender one', 'Sender one', 'active'),
    (v_sender_two, v_client, 'Sender two', 'Sender two', 'active');
  INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  SELECT u.id, u.org, u.id || '@example.com', 'Fixture', u.kind, 'active', u.scope, u.scope_id
    FROM (VALUES
      (v_ops, v_org, 'ops_admin', 'tenant', NULL::uuid),
      (v_client_user, v_org, 'ops_admin', 'client', v_client),
      (v_client_b_user, v_org, 'ops_admin', 'client', v_client_b),
      (v_sender_user, v_org, 'ops_admin', 'sender', v_sender),
      (v_driver, v_org, 'driver', 'tenant', NULL),
      (v_other_ops, v_other_org, 'ops_admin', 'tenant', NULL)
    ) u(id, org, kind, scope, scope_id);
  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO recipients (id, organization_id, client_id, name, phone_number) VALUES
    (v_rec, v_org, v_client, 'First Recipient', '+966500000101'),
    (v_rec_b, v_org, v_client_b, 'Client B Recipient', '+966500000102'),
    (v_rec_x, v_other_org, v_client_x, 'Other Tenant Recipient', '+966500000103');
  INSERT INTO addresses (id, organization_id, client_id, raw_input, line1, city, province, country, validation_status)
  VALUES (v_address, v_org, v_client, 'Synthetic street 1', 'Synthetic street 1', 'Riyadh', 'Riyadh', 'SA', 'pending');
  INSERT INTO shipments (id, organization_id, client_id, sender_id, tracking_number, service_type, status, destination_address_id)
  VALUES (v_ship, v_org, v_client, v_sender, 'REC-' || v_ship, 'delivery', 'pending', NULL),
         (v_ship_routed, v_org, v_client, v_sender, 'REC-' || v_ship_routed, 'delivery', 'pending', v_address),
         (v_ship_other, v_other_org, v_client_x, NULL, 'REC-' || v_ship_other, 'delivery', 'pending', NULL);

  v_input := jsonb_build_object('shipment_id', v_ship, 'recipient_id', v_rec, 'reason', 'Portal order had no recipient',
    'idempotency_key', v_key, 'surface', 'console');
  v_new := (v_input - 'recipient_id') || jsonb_build_object('idempotency_key', gen_random_uuid(), 'new_recipient',
    jsonb_build_object('name', 'New Recipient', 'phone_number', '+966500000201', 'email', 'new@example.com', 'preferred_language', 'ar'));

  -- Grants
  RETURN NEXT ok(NOT has_function_privilege('anon', 'api.shipment_set_recipient_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.shipment_set_recipient_v1(jsonb)', 'EXECUTE'), 'anon has no EXECUTE');
  RETURN NEXT ok(has_function_privilege('authenticated', 'api.shipment_set_recipient_v1(jsonb)', 'EXECUTE'),
    'authenticated can call the browser wrapper');
  RETURN NEXT ok(NOT has_function_privilege('authenticated',
    'public.shipment_recipient_readback_v1(public.shipments, public.recipients)', 'EXECUTE'), 'the readback helper is internal');
  PERFORM pg_temp.act_as(NULL);
  EXECUTE 'SET LOCAL ROLE anon';
  RETURN NEXT throws_ok(format('SELECT api.shipment_set_recipient_v1(%L::jsonb)', v_input), '42501', NULL, 'anon is denied');
  RESET ROLE;

  -- Scope and capability
  FOR v_case IN SELECT * FROM (VALUES
    (v_driver, 'a user without shipments.write is denied'),
    (v_other_ops, 'another tenant is denied'),
    (v_client_b_user, 'another client of the tenant is denied')
  ) c(user_id, label) LOOP
    RETURN NEXT throws_ok(format('SELECT pg_temp.set_recipient(%L, %L::jsonb)', v_case.user_id, v_input), '42501', NULL, v_case.label);
    RETURN NEXT throws_ok(format('SELECT pg_temp.set_recipient(%L, %L::jsonb)', v_case.user_id, v_new), '42501', NULL,
      v_case.label || ' when creating a recipient');
  END LOOP;
  RETURN NEXT throws_ok(format('SELECT pg_temp.set_recipient(%L, %L::jsonb)', v_ops,
    v_input || jsonb_build_object('shipment_id', v_ship_other)), '42501', NULL, 'a shipment of another tenant is denied');
  RETURN NEXT is(pg_temp.set_recipient(v_ops, v_input || jsonb_build_object('recipient_id', v_rec_b)) #>> '{error,code}',
    'recipient_not_found', 'a recipient of another client is refused');
  RETURN NEXT is(pg_temp.set_recipient(v_ops, v_input || jsonb_build_object('recipient_id', v_rec_x)) #>> '{error,code}',
    'recipient_not_found', 'a recipient of another tenant is refused');
  RETURN NEXT is(pg_temp.set_recipient(v_sender_user, v_input) #>> '{error,code}', 'recipient_not_found',
    'a sender cannot link a recipient it cannot see');
  RETURN NEXT is(pg_temp.set_recipient(v_sender_user, v_new || jsonb_build_object('new_recipient',
      jsonb_build_object('name', 'Probe', 'phone_number', '+966500000101'))) -> 'error',
    '{"code":"recipient_phone_exists"}'::jsonb, 'a sender does not learn which hidden recipient has a phone');

  -- Input
  FOR v_case IN SELECT * FROM (VALUES
    (v_input - 'recipient_id', 'invalid_request', 'one of recipient_id and new_recipient is needed'),
    (v_input || jsonb_build_object('new_recipient', v_new->'new_recipient'), 'invalid_request', 'both together are refused'),
    (v_input - 'reason', 'reason_required', 'a reason is needed'),
    (v_input - 'idempotency_key', 'idempotency_key_required', 'an idempotency key is needed'),
    (jsonb_set(v_new, '{new_recipient,name}', '" "'), 'recipient_name_required', 'a name is needed'),
    (jsonb_set(v_new, '{new_recipient,phone_number}', '""'), 'recipient_phone_required', 'a phone is needed'),
    (jsonb_set(v_new, '{new_recipient,phone_number}', '"0500000201"'), 'recipient_phone_invalid', 'a local phone is refused'),
    (jsonb_set(v_new, '{new_recipient,preferred_language}', '"zz"'), 'recipient_language_invalid', 'an unknown language is refused')
  ) c(input, code, label) LOOP
    RETURN NEXT is(pg_temp.set_recipient(v_ops, v_case.input) #>> '{error,code}', v_case.code, v_case.label);
  END LOOP;

  -- Dry run
  v_result := pg_temp.set_recipient(v_ops, (v_new - 'idempotency_key') || '{"dry_run":true}');
  RETURN NEXT ok((v_result->>'ok')::boolean AND (v_result->>'dry_run')::boolean AND (v_result->>'changed')::boolean
    AND v_result #>> '{shipment,recipient,name}' = 'New Recipient', 'a dry run previews the new recipient');

  -- The amend lock
  FOREACH v_status IN ARRAY ARRAY['out_for_delivery', 'delivered', 'cancelled', 'return_to_origin'] LOOP
    UPDATE shipments SET status = v_status WHERE id = v_ship AND client_id = v_client;
    v_result := pg_temp.set_recipient(v_ops, v_input);
    RETURN NEXT ok(v_result #>> '{error,code}' = 'shipment_status_not_allowed'
      AND v_result #>> '{lock_state,lock_source}' = 'shipment_operation_policy', 'locked when ' || v_status);
  END LOOP;
  UPDATE shipments SET status = 'pending' WHERE id = v_ship AND client_id = v_client;

  RETURN NEXT is(
    (SELECT (SELECT count(*) FROM shipment_actions WHERE organization_id = v_org)
          + (SELECT count(*) FROM decision_log WHERE organization_id = v_org AND decision_point = 'shipment_set_recipient_v1')
          + (SELECT count(*) FROM recipients WHERE phone_number = '+966500000201')
          + (SELECT count(*) FROM shipments WHERE id = v_ship AND recipient_id IS NOT NULL)),
    0::bigint, 'refusals and previews write nothing');

  -- Link an existing recipient
  v_result := pg_temp.set_recipient(v_ops, v_input);
  RETURN NEXT ok((v_result->>'ok')::boolean AND (v_result->>'changed')::boolean AND NOT (v_result->>'recipient_created')::boolean
    AND v_result #>> '{shipment,id}' = v_ship::text AND v_result #>> '{shipment,recipient_id}' = v_rec::text
    AND v_result #>> '{shipment,recipient,phone_number}' = '+966500000101', 'the reply returns the linked row');
  RETURN NEXT is((SELECT recipient_id FROM shipments WHERE id = v_ship), v_rec, 'the shipment has the recipient');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM shipment_actions sa WHERE sa.id = (v_result->>'shipment_action_id')::uuid
      AND sa.action_type = 'recipient_update' AND sa.performed_by_user_id = v_ops
      AND sa.performed_by_system = 'console.shipment_set_recipient' AND sa.notes = 'Portal order had no recipient'
      AND sa.action_data->>'recipient_id' = v_rec::text), 'a shipment action records who and why');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM decision_log d WHERE d.id = (v_result->>'decision_id')::uuid
      AND d.organization_id = v_org AND d.resource_id = v_ship AND d.decision_outcome = 'updated'
      AND d.decision_inputs->>'actor_user_id' = v_ops::text), 'a decision is logged');
  RETURN NEXT is((SELECT count(*) FROM domain_events e WHERE e.resource_id = v_ship
      AND e.event_type = 'shipment_action.recipient_update'), 1::bigint, 'one shipment event is emitted');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM shipment_actions sa JOIN domain_events e ON e.resource_id = sa.shipment_id
      WHERE sa.shipment_id = v_ship AND (sa.action_data::text || e.payload::text) LIKE '%+966500000101%'),
    'the action and event hold no phone number');

  -- Replay
  v_again := pg_temp.set_recipient(v_ops, v_input);
  RETURN NEXT ok((v_again->>'already_processed')::boolean AND v_again->>'shipment_action_id' = v_result->>'shipment_action_id'
    AND (SELECT count(*) FROM shipment_actions WHERE shipment_id = v_ship) = 1, 'a replay returns the first result and writes nothing');
  RETURN NEXT is(pg_temp.set_recipient(v_ops, v_input || '{"reason":"Something else"}') #>> '{error,code}',
    'idempotency_key_conflict', 'the same key with other input is refused');

  -- Replace it with a new recipient on a routed shipment, as a client user who cannot read the run
  UPDATE shipments SET recipient_id = v_rec WHERE id = v_ship_routed AND client_id = v_client;
  SELECT route_run_id INTO v_run FROM create_route_run_v1(jsonb_build_object('organization_id', v_org, 'stops',
    jsonb_build_array(jsonb_build_object('client_id', v_client, 'shipment_id', v_ship_routed, 'stop_kind', 'delivery', 'sequence_order', 1))));
  SELECT id INTO v_stop FROM route_stops WHERE route_run_id = v_run;
  SELECT id INTO v_task_type FROM task_types WHERE organization_id = v_org AND key = 'route_stop_execute';
  IF v_task_type IS NULL THEN
    INSERT INTO task_types (organization_id, key, name, enabled, default_priority, default_queue_key)
    VALUES (v_org, 'route_stop_execute', 'Route stop', true, 50, 'default') RETURNING id INTO v_task_type;
  END IF;
  PERFORM pg_temp.act_as(v_ops);
  INSERT INTO tasks (organization_id, task_type_id, resource_type, resource_id, status, priority)
  VALUES (v_org, v_task_type, 'route_stop', v_stop, 'queued', 50) RETURNING id, metadata INTO v_task, v_before;
  INSERT INTO tracking_sessions (organization_id, client_id, shipment_id, recipient_id, token, expires_at)
  VALUES (v_org, v_client, v_ship_routed, v_rec, gen_random_uuid()::text, now() + interval '1 hour') RETURNING id INTO v_session;

  v_new := v_new || jsonb_build_object('shipment_id', v_ship_routed, 'surface', 'portal');
  v_result := pg_temp.set_recipient(v_client_user, v_new);
  v_created := (v_result #>> '{shipment,recipient_id}')::uuid;
  RETURN NEXT ok((v_result->>'ok')::boolean AND (v_result->>'recipient_created')::boolean
    AND (SELECT recipient_id FROM shipments WHERE id = v_ship_routed) = v_created
    AND EXISTS (SELECT 1 FROM recipients WHERE id = v_created AND client_id = v_client AND organization_id = v_org
      AND preferred_language = 'ar' AND email = 'new@example.com'), 'a client user can create and link a recipient');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM decision_log WHERE organization_id = v_org AND decision_category = 'recipients.create'
      AND resource_id = v_created), 'creating the recipient keeps its own audit');
  RETURN NEXT ok(v_before #>> '{contact,phone_number}' = '+966500000101'
    AND (SELECT metadata #>> '{contact,phone_number}' = '+966500000201' AND metadata #>> '{customer,name}' = 'New Recipient'
      FROM tasks WHERE id = v_task), 'the open stop has the new contact');
  RETURN NEXT ok(v_before->'address' IS NOT NULL
    AND (SELECT metadata->'address' FROM tasks WHERE id = v_task) = v_before->'address', 'the open stop keeps its address');
  RETURN NEXT is(auth.uid()::text || ':' || COALESCE(auth.jwt()->>'role', ''), v_client_user || ':authenticated',
    'the caller identity is restored');
  RETURN NEXT is((SELECT status FROM tracking_sessions WHERE id = v_session), 'revoked',
    'tracking opened by the previous recipient ends');

  -- A phone the client already uses
  RETURN NEXT is(pg_temp.set_recipient(v_ops, v_new || jsonb_build_object('idempotency_key', gen_random_uuid())) -> 'error',
    jsonb_build_object('code', 'recipient_phone_exists', 'recipient_id', v_created), 'an existing phone points to its recipient');

  -- shipments.write alone cannot create recipients
  PERFORM upsert_settings_value_v1('access_control_policy', 'tenant', v_org,
    (SELECT policy FROM resolve_access_control_policy_v1('tenant', v_org, FALSE) LIMIT 1)
      || '{"denies":[{"capability_key":"recipients.write"}]}', 1, 'pgtap deny recipients.write');
  RETURN NEXT throws_ok(format('SELECT pg_temp.set_recipient(%L, %L::jsonb)', v_ops,
    jsonb_set(v_new, '{new_recipient,phone_number}', '"+966500000202"') || jsonb_build_object('idempotency_key', gen_random_uuid())),
    '42501', 'Capability denied: recipients.write', 'creating needs recipients.write');
  RETURN NEXT is(pg_temp.set_recipient(v_ops, v_input || jsonb_build_object('shipment_id', v_ship_routed,
    'idempotency_key', gen_random_uuid())) #>> '{shipment,recipient_id}', v_rec::text, 'linking an existing recipient does not');

  -- Changes made outside this function, such as the resource editor
  SET CONSTRAINTS trg_shipments_recipient_change_history_v1 IMMEDIATE;
  RETURN NEXT is((SELECT count(*) FROM shipment_actions WHERE organization_id = v_org AND action_data->>'surface' = 'direct_edit'),
    1::bigint, 'only the change made without the function was recorded here');
  UPDATE tracking_sessions SET status = 'active', revoked_at = NULL, recipient_id = v_rec WHERE id = v_session;
  PERFORM pg_temp.act_as(v_ops);
  UPDATE shipments SET recipient_id = NULL WHERE id = v_ship_routed AND client_id = v_client;
  RETURN NEXT ok(EXISTS (SELECT 1 FROM shipment_actions sa WHERE sa.shipment_id = v_ship_routed AND sa.action_type = 'recipient_update'
    AND sa.action_data->>'surface' = 'direct_edit' AND sa.action_data->>'previous_recipient_id' = v_rec::text
    AND NOT sa.action_data ? 'recipient_id' AND sa.performed_by_user_id = v_ops), 'removing a recipient directly records who and from');
  RETURN NEXT is((SELECT status FROM tracking_sessions WHERE id = v_session), 'revoked', 'and ends the tracking of the previous recipient');
  UPDATE shipments SET recipient_id = NULL, special_instructions = 'Gate 2' WHERE id = v_ship_routed AND client_id = v_client;
  RETURN NEXT is((SELECT count(*) FROM shipment_actions WHERE shipment_id = v_ship_routed AND action_data->>'surface' = 'direct_edit'),
    2::bigint, 'saving the same recipient records nothing');
END;
$$;

SELECT * FROM pg_temp.check_set_recipient();
SELECT * FROM finish();
ROLLBACK;
