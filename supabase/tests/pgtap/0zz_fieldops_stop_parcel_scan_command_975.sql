SET search_path TO public, pgtap, extensions, pg_temp;
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(8);

WITH added AS (
  SELECT version, value
  FROM public.settings_versions
  WHERE category = 'ui_command_registry' AND scope_type = 'global' AND scope_id IS NULL
    AND approved_at IS NOT NULL
    AND value->'commands' @> '[{"key":"stop_parcel_scan.record"}]'::jsonb
  ORDER BY version
  LIMIT 1
), prior AS (
  SELECT sv.value
  FROM public.settings_versions sv CROSS JOIN added
  WHERE sv.category = 'ui_command_registry' AND sv.scope_type = 'global' AND sv.scope_id IS NULL
    AND sv.approved_at IS NOT NULL AND sv.version < added.version
  ORDER BY sv.version DESC
  LIMIT 1
)
SELECT ok(COALESCE((
  SELECT added.value#>>'{commands,-1,key}' = 'stop_parcel_scan.record'
    AND jsonb_set(added.value, '{commands}', (added.value->'commands') - (-1), FALSE)::text = prior.value::text
  FROM added CROSS JOIN prior
), FALSE), 'The prior global registry is byte-for-byte identical after removing the appended command');

CREATE TEMP TABLE stop_parcel_scan_command_975 AS
SELECT command.value
FROM public.settings s
CROSS JOIN LATERAL jsonb_array_elements(s.cached_value->'commands') AS command(value)
WHERE s.category = 'ui_command_registry' AND s.scope_type = 'global' AND s.scope_id IS NULL
  AND command.value->>'key' = 'stop_parcel_scan.record';

SELECT ok(COALESCE((
  SELECT value->>'capability' = 'tasks.complete'
    AND value#>>'{execution,type}' = 'rpc'
    AND value#>>'{execution,rpc}' = 'record_scan_event_v1'
    AND value#>>'{execution,payload_key}' = 'p_scan'
    AND pg_get_function_identity_arguments('api.record_scan_event_v1(jsonb)'::regprocedure)
      = (value#>>'{execution,payload_key}') || ' jsonb'
    AND value#>'{execution,params}' = '{"p_scan":{"scan_type":"stop_parcel"}}'::jsonb
  FROM stop_parcel_scan_command_975
), FALSE), 'The stop parcel command uses tasks.complete and the scan RPC p_scan argument');

SELECT is((
  SELECT jsonb_agg(field - 'label' ORDER BY ord)
  FROM stop_parcel_scan_command_975 command
  CROSS JOIN LATERAL jsonb_array_elements(command.value#>'{execution,input_schema,fields}')
    WITH ORDINALITY AS fields(field, ord)
), '[
  {"key":"barcode","type":"text","required":true},
  {"key":"metadata.scan_input_mode","type":"text","required":true,"default_value":"manual_entry"},
  {"key":"metadata.scan_reason_code","type":"lookup","lookup_category":"stop_scan_manual_entry_reason","required":true},
  {"key":"metadata.scan_reason_note","type":"textarea","required":false}
]'::jsonb, 'The input schema matches the documented barcode and manual-entry metadata');

CREATE FUNCTION pg_temp.test_stop_parcel_scan_lookup_975()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  org_id uuid := gen_random_uuid();
  driver_id uuid := gen_random_uuid();
  fleet_manager_id uuid := gen_random_uuid();
  expected_codes jsonb;
  expected_labels jsonb;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (org_id, 'Scan Lookup Fixture', 'pgt-scan-lookup-' || left(org_id::text, 8));

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT actor.id, org_id, 'pgt-scan-lookup-' || actor.id::text || '@example.com',
    'Scan Lookup Fixture', actor.role_key, 'active', 'tenant'
  FROM (VALUES (driver_id, 'driver'), (fleet_manager_id, 'fleet_manager')) AS actor(id, role_key);

  PERFORM public.provision_rbac_roles_from_templates_v1(org_id, ARRAY['driver', 'fleet_manager'], driver_id);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT org_id, actor.id, r.id, driver_id
  FROM (VALUES (driver_id, 'driver'), (fleet_manager_id, 'fleet_manager')) AS actor(id, role_key)
  JOIN public.rbac_roles r ON r.organization_id = org_id AND r.key = actor.role_key
  ON CONFLICT DO NOTHING;

  SELECT jsonb_agg(lv.value ORDER BY lv.value), jsonb_agg(jsonb_build_array(lv.value, lv.label) ORDER BY lv.value)
    INTO expected_codes, expected_labels
  FROM public.lookup_definitions ld
  JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
  WHERE ld.category = 'stop_scan_manual_entry_reason' AND lv.status = 'active'
    AND (lv.effective_from IS NULL OR lv.effective_from <= now())
    AND (lv.effective_until IS NULL OR lv.effective_until > now());

  RETURN NEXT ok(expected_codes IS NOT NULL AND COALESCE((
    SELECT bool_and(COALESCE((
      SELECT jsonb_agg(code ORDER BY code)
      FROM jsonb_array_elements_text(example.value#>'{manual_entry,reason_codes}') AS codes(code)
    ) = expected_codes, FALSE))
    FROM public.schema_registry sr CROSS JOIN LATERAL jsonb_array_elements(sr.examples) AS example(value)
    WHERE sr.category = 'scan_policy' AND sr.version = 3
  ), FALSE), 'Active reason codes match the scan policy v3 examples');

  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  PERFORM set_config('request.jwt.claim.sub', driver_id::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', driver_id, 'role', 'authenticated')::text, TRUE);
  EXECUTE 'SET LOCAL ROLE authenticated';

  RETURN NEXT ok(public.user_has_permission_v1('tasks.complete', org_id)
    AND NOT public.user_has_resource_capability_v1('lookup_values', 'read'),
    'The driver has tasks.complete and lacks generic lookup read');
  RETURN NEXT is((
    SELECT jsonb_agg(jsonb_build_array(reason.value, reason.label) ORDER BY reason.value)
    FROM api.list_lookup_values_v1('stop_scan_manual_entry_reason') AS reason
  ), expected_labels, 'The driver can list active manual-entry reason codes and labels');

  PERFORM set_config('request.jwt.claim.sub', fleet_manager_id::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', fleet_manager_id, 'role', 'authenticated')::text, TRUE);

  RETURN NEXT ok(NOT public.user_has_permission_v1('tasks.complete', org_id)
    AND NOT public.user_has_capability_v1('tasks.complete', 'tenant', org_id)
    AND NOT public.user_has_resource_capability_v1('lookup_values', 'read'),
    'The fleet manager lacks both the command and generic lookup read');
  RETURN NEXT throws_ok(
    $$SELECT * FROM api.list_lookup_values_v1('stop_scan_manual_entry_reason')$$,
    '42501', 'list_lookup_values_v1 category not allowed for current role',
    'The lookup refuses the fleet manager with SQLSTATE 42501');

  EXECUTE 'SET LOCAL ROLE postgres';
END;
$test$;

SELECT * FROM pg_temp.test_stop_parcel_scan_lookup_975();
SELECT * FROM finish();
ROLLBACK;
