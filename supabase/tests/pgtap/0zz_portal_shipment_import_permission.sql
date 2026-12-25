BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT no_plan();

SELECT ok(
  NOT has_function_privilege('anon', 'public.tabular_import_prepare_base_v1(jsonb)', 'EXECUTE'),
  'anon cannot execute the internal import prepare helper'
);
SELECT ok(
  NOT has_function_privilege('authenticated', 'public.tabular_import_prepare_base_v1(jsonb)', 'EXECUTE'),
  'authenticated cannot execute the internal import prepare helper directly'
);
SELECT ok(
  has_function_privilege('service_role', 'public.tabular_import_prepare_base_v1(jsonb)', 'EXECUTE'),
  'service_role can execute the internal import prepare helper'
);

SELECT is(
  (SELECT count(*)::INT FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('shipment_import_create_only_v1', 'assert_shipment_import_parties_active_v1',
        'tabular_import_permission_v1', 'assert_own_shipment_import_run_v1', 'shipment_import_own_row_input_v1',
        'shipment_import_check_own_rows_v1', 'shipment_import_execute_own_row_v1')
      AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
        OR has_function_privilege('service_role', p.oid, 'EXECUTE'))),
  0,
  'the import helpers are owner-only'
);

CREATE FUNCTION pg_temp.act_as(p_user UUID) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.role', CASE WHEN p_user IS NULL THEN 'service_role' ELSE 'authenticated' END, TRUE);
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object(
    'role', CASE WHEN p_user IS NULL THEN 'service_role' ELSE 'authenticated' END, 'sub', p_user))::text, TRUE);
END;
$$;

-- A file whose columns also try to choose the owner, status and record ids.
CREATE FUNCTION pg_temp.sender_file(p_scope JSONB, p_rows JSONB) RETURNS JSONB LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'resource_key', 'shipments', 'scope_context', p_scope, 'source_format', 'csv', 'rule_source', 'manual',
    'write_mode', 'upsert',
    'headers', jsonb_build_array('Reference', 'Name', 'Mobile', 'Address', 'City', 'COD', 'Status', 'Tracking', 'Client', 'Sender', 'Recipient'),
    'rules', (SELECT jsonb_agg(jsonb_build_object('source_column', c, 'target_field', t)) FROM (VALUES
      ('Reference', 'client_reference_number'), ('Name', 'recipient.name'), ('Mobile', 'recipient.phone_number'),
      ('Address', 'destination_address.raw_input'), ('City', 'destination_address.city'), ('COD', 'cod_amount'),
      ('Status', 'status'), ('Tracking', 'tracking_number'), ('Client', 'client_id'), ('Sender', 'sender_id'),
      ('Recipient', 'recipient_id')) AS m(c, t)),
    'rows', p_rows);
$$;
CREATE FUNCTION pg_temp.file_row(p_reference TEXT, p_extra JSONB DEFAULT '{}') RETURNS JSONB LANGUAGE sql AS $$
  SELECT jsonb_build_object('Reference', p_reference, 'Name', 'File recipient', 'Mobile', '0500007701',
    'Address', 'Building 9, King Road', 'City', 'Riyadh', 'COD', '75.50') || p_extra;
$$;

CREATE FUNCTION pg_temp.test_portal_shipment_import_permission()
RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid();
  v_operator UUID := gen_random_uuid();
  v_client_admin UUID := gen_random_uuid();
  v_sender_user UUID := gen_random_uuid();
  v_other_org UUID := gen_random_uuid();
  v_other_client UUID := gen_random_uuid();
  v_foreign_sender UUID := gen_random_uuid();
  v_sibling_sender UUID := gen_random_uuid();
  v_inactive_sender UUID := gen_random_uuid();
  v_sibling_user UUID := gen_random_uuid();
  v_colleague UUID := gen_random_uuid();
  v_inactive_user UUID := gen_random_uuid();
  v_viewer UUID := gen_random_uuid();
  v_shared_recipient UUID := gen_random_uuid();
  v_own_scope JSONB;
  v_result JSONB;
  v_own_run UUID;
  v_client_run UUID;
  v_case RECORD;
  v_ship public.shipments;
  v_recipient public.recipients;
  v_before TEXT;
  v_run UUID := gen_random_uuid();
  v_registry JSONB;
  v_registry_version INT;
  v_actor RECORD;
  v_prepare TEXT := format('SELECT api.tabular_import_prepare_v1(%L::jsonb)', jsonb_build_object(
    'resource_key', 'shipments',
    'scope_context', jsonb_build_object('tenant', v_org, 'client', v_client, 'sender', v_sender),
    'source_format', 'csv',
    'rule_source', 'manual',
    'headers', jsonb_build_array('Tracking number'),
    'rules', jsonb_build_array(jsonb_build_object('source_column', 'Tracking number', 'target_field', 'tracking_number')),
    'rows', jsonb_build_array(jsonb_build_object('Tracking number', 'IMPORT-' || v_run::text))
  ));
  v_start TEXT := format('SELECT api.ui_start_tabular_import_run_v1(%L::uuid, NULL)', v_run);
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Shipment import fixture', 'shipment-import-' || v_org::text),
         (v_other_org, 'Other import fixture', 'shipment-import-' || v_other_org::text);
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'Fixture client', 'shipment-import-' || v_client::text, 'active'),
         (v_other_client, v_other_org, 'Other client', 'shipment-import-' || v_other_client::text, 'active');
  INSERT INTO public.senders (id, client_id, name, brand_name, status)
  VALUES (v_sender, v_client, 'Fixture sender', 'Fixture sender', 'active'),
         (v_sibling_sender, v_client, 'Sibling sender', 'Sibling sender', 'active'),
         (v_inactive_sender, v_client, 'Inactive sender', 'Inactive sender', 'inactive'),
         (v_foreign_sender, v_other_client, 'Foreign sender', 'Foreign sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES (v_operator, v_org, v_operator::text || '@example.invalid', 'Fixture operator', 'ops_admin', 'active', 'tenant', NULL),
         (v_client_admin, v_org, v_client_admin::text || '@example.invalid', 'Fixture client admin', 'client_admin', 'active', 'client', v_client),
         (v_sender_user, v_org, v_sender_user::text || '@example.invalid', 'Fixture sender user', 'sender_user', 'active', 'sender', v_sender),
         (v_sibling_user, v_org, v_sibling_user::text || '@example.invalid', 'Sibling user', 'sender_user', 'active', 'sender', v_sibling_sender),
         (v_colleague, v_org, v_colleague::text || '@example.invalid', 'Colleague', 'sender_user', 'active', 'sender', v_sender),
         (v_inactive_user, v_org, v_inactive_user::text || '@example.invalid', 'Inactive sender user', 'sender_user', 'active', 'sender', v_inactive_sender),
         (v_viewer, v_org, v_viewer::text || '@example.invalid', 'Viewer', 'finance_viewer', 'active', 'tenant', NULL);
  INSERT INTO public.recipients (id, organization_id, client_id, name, phone_number)
  VALUES (v_shared_recipient, v_org, v_client, 'Shared recipient', '+966500007701');
  INSERT INTO public.shipments (organization_id, client_id, sender_id, service_type, tracking_number, client_reference_number, status)
  VALUES (v_org, v_client, v_sibling_sender, 'delivery', 'SIB-' || v_run::text, 'SIBLING-REF', 'pending');
  v_own_scope := jsonb_build_object('tenant', v_org, 'client', v_client, 'sender', v_sender);
  INSERT INTO public.tabular_import_runs (id, organization_id, client_id, sender_id, resource_key, relation_name, total_rows)
  VALUES (v_run, v_org, v_client, v_sender, 'shipments', 'public.shipments', 1);

  -- An import-specific permission must never substitute for shipment creation permission.
  SELECT jsonb_set(sv.value, ARRAY['resources', (r.ordinal - 1)::text, 'import', 'capability'], '"shipments.read"'),
         sv.schema_version
    INTO STRICT v_registry, v_registry_version
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
    CROSS JOIN LATERAL jsonb_array_elements(sv.value->'resources') WITH ORDINALITY AS r(value, ordinal)
   WHERE s.category = 'ui_read_registry'
     AND s.scope_type = public.get_root_scope_type_key_v1()
     AND s.scope_id IS NULL
     AND r.value->>'key' = 'shipments';
  PERFORM public.upsert_settings_value_v1(
    'ui_read_registry', 'tenant', v_org, v_registry, v_registry_version, 'Shipment import permission fixture'
  );

  -- Neither shipment capability: still denied at every step.
  PERFORM pg_temp.act_as(v_viewer);
  SET LOCAL ROLE authenticated;
  FOR v_case IN SELECT * FROM (VALUES
    ('SELECT * FROM api.ui_tabular_import_profiles_v1(''shipments'')', 'use legacy preflight'),
    ('SELECT * FROM api.ui_tabular_import_profiles_v1(''shipments'', ''{}'')', 'pass preflight'),
    (v_prepare, 'prepare a shipment import'),
    (v_start, 'start a prepared shipment import')) AS c(command, label)
  LOOP
    RETURN NEXT throws_ok(v_case.command, '42501', 'Capability denied: shipments.write', 'a viewer cannot ' || v_case.label);
  END LOOP;
  RESET ROLE;

  -- shipments.create reaches the importer for shipments, and only for runs the caller prepared.
  FOR v_actor IN SELECT * FROM (VALUES (v_client_admin, 'client_admin'), (v_sender_user, 'sender_user')) AS actors(id, role_key)
  LOOP
    PERFORM pg_temp.act_as(v_actor.id);
    SET LOCAL ROLE authenticated;
    RETURN NEXT is_empty('SELECT * FROM api.ui_tabular_import_profiles_v1(''shipments'')', v_actor.role_key || ' passes preflight without tenant mappings');
    RETURN NEXT is_empty('SELECT * FROM api.ui_tabular_import_profiles_v1(''shipments'', ''{}'')', v_actor.role_key || ' passes scoped preflight');
    RETURN NEXT throws_ok('SELECT * FROM api.ui_tabular_import_profiles_v1(''recipients'')', '42501', NULL, v_actor.role_key || ' cannot import another resource');
    RETURN NEXT throws_ok(v_start, 'P0002', 'tabular import run not found', v_actor.role_key || ' cannot start an operator run');
    RETURN NEXT throws_ok(format('SELECT api.ui_get_tabular_import_run_v1(%L)', v_run), 'P0002', 'tabular import run not found', v_actor.role_key || ' cannot read an operator run');
    RETURN NEXT throws_ok(format('SELECT api.ui_cancel_tabular_import_run_v1(%L, ''wrong file'')', v_run), 'P0002', 'tabular import run not found', v_actor.role_key || ' cannot cancel an operator run');
    RESET ROLE;
  END LOOP;

  PERFORM pg_temp.act_as(v_sender_user);
  SET LOCAL ROLE authenticated;
  FOR v_case IN SELECT * FROM (VALUES
    (jsonb_build_object('tenant', v_org, 'client', v_client, 'sender', v_sibling_sender), 'another sender'),
    (jsonb_build_object('tenant', v_other_org, 'client', v_other_client, 'sender', v_foreign_sender), 'another tenant')) AS c(scope, label)
  LOOP
    RETURN NEXT throws_like(format('SELECT api.tabular_import_prepare_v1(%L::jsonb)', pg_temp.sender_file(v_case.scope, jsonb_build_array(pg_temp.file_row('X-1')))),
      '%ui_resolve_import_scope_context_v1%', 'a sender cannot prepare a file for ' || v_case.label);
  END LOOP;
  RESET ROLE;
  PERFORM pg_temp.act_as(v_inactive_user);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.tabular_import_prepare_v1(%L::jsonb)', pg_temp.sender_file('{}', jsonb_build_array(pg_temp.file_row('X-1')))),
    '42501', 'shipment import sender is inactive', 'an inactive sender cannot import');
  RESET ROLE;

  -- Bad rows are blocked with the create codes before anything is started.
  PERFORM pg_temp.act_as(v_sender_user);
  SET LOCAL ROLE authenticated;
  v_result := api.tabular_import_prepare_v1(pg_temp.sender_file('{}', jsonb_build_array(
    pg_temp.file_row('BAD-1', '{"Mobile":"12"}'), pg_temp.file_row('BAD-2', '{"Name":""}'), pg_temp.file_row('BAD-3', '{"City":""}'),
    pg_temp.file_row('BAD-4', '{"COD":"-5"}'), pg_temp.file_row('BAD-5', '{"COD":"1.234"}'), pg_temp.file_row('sibling-ref'),
    pg_temp.file_row('DUP-1'), pg_temp.file_row('DUP-1'))));
  RETURN NEXT is((SELECT jsonb_agg(d->>'code' ORDER BY d->>'code') FROM jsonb_array_elements(v_result->'blocking_diagnostics') d),
    '["client_reference_in_use","cod_amount_invalid","cod_amount_invalid","destination_address_required","duplicate_identity_in_file","recipient_name_required","recipient_phone_invalid"]'::jsonb,
    'each bad row is blocked with its create code');
  RETURN NEXT ok(v_result::text NOT LIKE '%SIB-%', 'a used reference does not reveal the other sender''s shipment');
  RETURN NEXT throws_like(format('SELECT api.ui_start_tabular_import_run_v1(%L, NULL)', v_result->>'run_id'), '%blocked rows%', 'a file with blocked rows cannot start');

  -- A good file. Owner, status, tracking and record columns are ignored.
  v_result := api.tabular_import_prepare_v1(pg_temp.sender_file('{}', jsonb_build_array(
    pg_temp.file_row('GOOD-1', jsonb_build_object('Status', 'delivered', 'Tracking', 'CHOSEN-1', 'Client', v_other_client, 'Sender', v_sibling_sender, 'Recipient', v_shared_recipient)),
    pg_temp.file_row('GOOD-2', '{"COD":""}'))));
  v_own_run := (v_result->>'run_id')::uuid;
  RETURN NEXT is(v_result->>'will_create' || '/' || (v_result->>'blocked_count') || '/' || (v_result->>'write_mode'), '2/0/create', 'the file is ready as create only: ' || (v_result->'blocking_diagnostics')::text);
  RETURN NEXT is(v_result->'available_profiles', '[]'::jsonb, 'prepare lists no tenant mappings');
  RESET ROLE;
  RETURN NEXT ok((SELECT own_scope_only AND client_id = v_client AND sender_id = v_sender AND created_by = v_sender_user FROM public.tabular_import_runs WHERE id = v_own_run),
    'the run is bound to the session client and sender');

  FOR v_actor IN SELECT * FROM (VALUES (v_sibling_user, 'another sender'), (v_colleague, 'another person of the sender'), (v_client_admin, 'the client admin')) AS actors(id, role_key)
  LOOP
    PERFORM pg_temp.act_as(v_actor.id);
    SET LOCAL ROLE authenticated;
    RETURN NEXT throws_ok(format('SELECT api.ui_start_tabular_import_run_v1(%L, NULL)', v_own_run), 'P0002', NULL, v_actor.role_key || ' cannot start the run');
    RETURN NEXT throws_ok(format('SELECT api.ui_get_tabular_import_run_v1(%L)', v_own_run), 'P0002', NULL, v_actor.role_key || ' cannot read the run');
    RETURN NEXT is_empty('SELECT id FROM public.tabular_import_runs', v_actor.role_key || ' sees no runs directly');
    RESET ROLE;
  END LOOP;

  SELECT md5(string_agg(s::text, '' ORDER BY s.id)) INTO v_before FROM public.shipments s WHERE s.sender_id = v_sibling_sender;
  PERFORM pg_temp.act_as(v_sender_user);
  SET LOCAL ROLE authenticated;
  v_result := api.ui_start_tabular_import_run_v1(v_own_run, '{"mode":"new","profile_name":"Sender mapping"}');
  RETURN NEXT is(v_result->>'status', 'queued', 'the sender starts its own run');
  RESET ROLE;
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.mapping_configs WHERE organization_id = v_org AND mapping_type = 'tabular_import'), 'starting saves no tenant mapping');

  PERFORM pg_temp.act_as(NULL);
  v_result := public.process_tabular_import_run_v1(v_own_run);
  RETURN NEXT is(v_result->>'status' || ':' || (v_result->>'created_count'), 'completed:2', 'the worker creates both shipments: ' || COALESCE(v_result#>>'{rows,0,diagnostics}', ''));
  SELECT * INTO v_ship FROM public.shipments WHERE client_id = v_client AND client_reference_number = 'GOOD-1';
  RETURN NEXT is(ROW(v_ship.organization_id, v_ship.client_id, v_ship.sender_id, v_ship.status, v_ship.cod_amount)::text,
    ROW(v_org, v_client, v_sender, 'pending'::text, v_ship.cod_amount)::text, 'the shipment belongs to the sender and starts pending');
  RETURN NEXT is(v_ship.cod_amount, 75.50::numeric, 'cash on delivery is stored');
  RETURN NEXT ok(v_ship.tracking_number IS NOT NULL AND v_ship.tracking_number <> 'CHOSEN-1', 'the tracking number is assigned');
  SELECT * INTO v_recipient FROM public.recipients WHERE id = v_ship.recipient_id;
  RETURN NEXT ok(v_recipient.id <> v_shared_recipient AND v_recipient.owner_sender_id = v_sender AND v_recipient.name = 'File recipient'
    AND v_recipient.phone_number = '+966500007701', 'the recipient belongs to the sender');
  RETURN NEXT is((SELECT name FROM public.recipients WHERE id = v_shared_recipient), 'Shared recipient', 'the shared recipient is unchanged');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.addresses a WHERE a.id = v_ship.destination_address_id AND a.city = 'Riyadh'), 'the address is stored');
  RETURN NEXT ok((SELECT cod_amount IS NULL OR cod_amount = 0 FROM public.shipments WHERE client_id = v_client AND client_reference_number = 'GOOD-2'), 'a blank amount means no cash on delivery');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.workflow_runs WHERE context->>'organization_id' = v_org::text AND context::text LIKE '%File recipient%'), 'workflow runs keep no recipient details');
  RETURN NEXT is((SELECT md5(string_agg(s::text, '' ORDER BY s.id)) FROM public.shipments s WHERE s.sender_id = v_sibling_sender), v_before, 'the other sender''s shipments are unchanged');

  PERFORM pg_temp.act_as(v_sender_user);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(api.ui_get_tabular_import_run_v1(v_own_run)->>'status', 'completed', 'the sender reads its own result');
  v_result := api.tabular_import_prepare_v1(pg_temp.sender_file('{}', jsonb_build_array(pg_temp.file_row('GOOD-1'), pg_temp.file_row('RACE-1'))));
  RETURN NEXT is(v_result->>'will_skip' || '/' || (v_result->>'will_create'), '1/1', 'repeating an own reference skips the row');
  PERFORM api.ui_start_tabular_import_run_v1((v_result->>'run_id')::uuid, NULL);
  RESET ROLE;
  -- The reference is taken by another sender between prepare and execution.
  INSERT INTO public.shipments (organization_id, client_id, sender_id, service_type, tracking_number, client_reference_number, status)
  VALUES (v_org, v_client, v_sibling_sender, 'delivery', 'RACE-' || v_run::text, 'RACE-1', 'pending');
  PERFORM pg_temp.act_as(NULL);
  v_result := public.process_tabular_import_run_v1((v_result->>'run_id')::uuid);
  RETURN NEXT is(v_result->>'failed_count' || '/' || (v_result->>'created_count'), '1/0', 'a reference taken meanwhile fails the row');
  RETURN NEXT is((SELECT metadata->>'execution_error' FROM public.tabular_import_run_rows WHERE run_id = (v_result->>'id')::uuid AND row_number = 2), 'client_reference_in_use', 'and says why');

  -- A client admin chooses one of its senders.
  PERFORM pg_temp.act_as(v_client_admin);
  SET LOCAL ROLE authenticated;
  v_result := api.tabular_import_prepare_v1(pg_temp.sender_file('{}', jsonb_build_array(pg_temp.file_row('CLIENT-1', jsonb_build_object('Sender', v_sender)))));
  RETURN NEXT ok((v_result->>'blocked_count')::int = 1 AND (v_result->'blocking_diagnostics')::text LIKE '%sender_id%', 'a client admin must choose a sender; a file column cannot');
  v_result := api.tabular_import_prepare_v1(pg_temp.sender_file(v_own_scope, jsonb_build_array(pg_temp.file_row('CLIENT-1'))));
  v_client_run := (v_result->>'run_id')::uuid;
  RETURN NEXT is(api.ui_start_tabular_import_run_v1(v_client_run, NULL)->>'status', 'queued', 'a client admin starts a file for its sender');
  RETURN NEXT is(api.ui_cancel_tabular_import_run_v1(v_client_run, 'wrong file')->>'status', 'canceled', 'and can cancel it');
  RESET ROLE;

  RETURN NEXT is((SELECT status FROM public.tabular_import_runs WHERE id = v_run), 'prepared', 'denied start leaves the run prepared');
  PERFORM set_config('request.jwt.claim.sub', v_operator::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_operator)::text, TRUE);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(public.tabular_import_resolve_resource_v1('shipments')#>>'{import,capability}', 'shipments.read',
    'the test tenant has an import-specific permission separate from shipment write');
  RETURN NEXT lives_ok('SELECT * FROM api.ui_tabular_import_profiles_v1(''shipments'', ''{}'')',
    'ops_admin can pass shipment import preflight');
  RETURN NEXT lives_ok(v_prepare, 'ops_admin can prepare a shipment import');
  RETURN NEXT is(api.ui_start_tabular_import_run_v1(v_run, NULL)->>'status', 'queued', 'ops_admin can start a prepared shipment import');
  RETURN NEXT throws_ok(format('SELECT api.ui_cancel_tabular_import_run_v1(%L::uuid)', v_run),
    '22023', 'ui_cancel_tabular_import_run_v1 requires non-empty cancel reason',
    'The signed-in compatibility call rejects a missing reason');
  RESET ROLE;
  RETURN NEXT is((SELECT status::text FROM public.tabular_import_runs WHERE id = v_run), 'queued',
    'The rejected cancellation leaves the queued import intact');

  -- The API wrappers run as the caller. Only the compatibility overload loses EXECUTE here.
  REVOKE EXECUTE ON FUNCTION public.ui_cancel_tabular_import_run_v1(uuid) FROM authenticated;
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.ui_cancel_tabular_import_run_v1(%L::uuid)', v_run),
    '42501', 'permission denied for function ui_cancel_tabular_import_run_v1',
    'The compatibility error requires access to the one-argument implementation');
  RETURN NEXT is(api.ui_cancel_tabular_import_run_v1(v_run, 'Operator canceled the import')->>'status',
    'canceled', 'The operator can still cancel with a reason through the two-argument API');
  RESET ROLE;

  -- A sender scope configured with a separate import permission still gets that check.
  PERFORM public.upsert_settings_value_v1('ui_read_registry', 'sender', v_sender,
    (SELECT jsonb_set(v_registry, ARRAY['resources', (r.ordinal - 1)::text, 'import', 'capability'], '"system.write"')
       FROM jsonb_array_elements(v_registry->'resources') WITH ORDINALITY AS r(value, ordinal) WHERE r.value->>'key' = 'shipments'),
    v_registry_version, 'Shipment import permission fixture');
  PERFORM pg_temp.act_as(v_sender_user);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(public.tabular_import_resolve_resource_v1('shipments')#>>'{import,capability}', 'system.write', 'the sender scope asks for system.write');
  RETURN NEXT throws_ok('SELECT * FROM api.ui_tabular_import_profiles_v1(''shipments'')', '42501', 'Capability denied: system.write',
    'shipments.create does not replace a separate import permission');
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.test_portal_shipment_import_permission();
SELECT * FROM finish();
ROLLBACK;
