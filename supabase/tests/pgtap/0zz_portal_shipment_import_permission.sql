BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(20);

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

CREATE FUNCTION pg_temp.test_portal_shipment_import_permission()
RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid();
  v_operator UUID := gen_random_uuid();
  v_client_admin UUID := gen_random_uuid();
  v_sender_user UUID := gen_random_uuid();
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
  VALUES (v_org, 'Shipment import fixture', 'shipment-import-' || v_org::text);
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'Fixture client', 'shipment-import-' || v_client::text, 'active');
  INSERT INTO public.senders (id, client_id, name, brand_name, status)
  VALUES (v_sender, v_client, 'Fixture sender', 'Fixture sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES (v_operator, v_org, v_operator::text || '@example.invalid', 'Fixture operator', 'ops_admin', 'active', 'tenant', NULL),
         (v_client_admin, v_org, v_client_admin::text || '@example.invalid', 'Fixture client admin', 'client_admin', 'active', 'client', v_client),
         (v_sender_user, v_org, v_sender_user::text || '@example.invalid', 'Fixture sender user', 'sender_user', 'active', 'sender', v_sender);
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

  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  FOR v_actor IN SELECT * FROM (VALUES (v_client_admin, 'client_admin'), (v_sender_user, 'sender_user')) AS actors(id, role_key)
  LOOP
    PERFORM set_config('request.jwt.claim.sub', v_actor.id::text, TRUE);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_actor.id)::text, TRUE);
    SET LOCAL ROLE authenticated;
    RETURN NEXT throws_ok('SELECT * FROM api.ui_tabular_import_profiles_v1(''shipments'')',
      '42501', 'Capability denied: shipments.write', v_actor.role_key || ' cannot use legacy shipment import preflight');
    RETURN NEXT throws_ok('SELECT * FROM api.ui_tabular_import_profiles_v1(''shipments'', ''{}'')',
      '42501', 'Capability denied: shipments.write', v_actor.role_key || ' cannot pass shipment import preflight');
    RETURN NEXT throws_ok(v_prepare,
      '42501', 'Capability denied: shipments.write', v_actor.role_key || ' cannot prepare a shipment import');
    RETURN NEXT throws_ok(v_start,
      '42501', 'Capability denied: shipments.write', v_actor.role_key || ' cannot start a prepared shipment import');
    RESET ROLE;
  END LOOP;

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
END;
$test$;

SELECT * FROM pg_temp.test_portal_shipment_import_permission();
SELECT * FROM finish();
ROLLBACK;
