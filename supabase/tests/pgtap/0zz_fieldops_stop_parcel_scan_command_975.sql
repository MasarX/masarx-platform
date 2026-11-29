SET search_path TO public, pgtap, extensions, pg_temp;
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(11);

CREATE FUNCTION pg_temp.test_stop_parcel_scan_registry_975()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  active_registry record;
  registry record;
  command jsonb;
  later_reason constant text := 'pgTAP later FieldOps stop parcel registry version';
  changed_label constant jsonb := '"Changed command label"'::jsonb;
BEGIN
  SELECT s.cached_value, active.value, active.schema_version, active.approved_at, active.effective_until
    INTO STRICT active_registry
  FROM public.settings s
  JOIN public.settings_versions active ON active.id = s.settings_version_id
    AND active.category = s.category AND active.scope_type = s.scope_type AND active.scope_hash = s.scope_hash
  WHERE s.category = 'ui_command_registry' AND s.scope_type = 'global' AND s.scope_id IS NULL;

  RETURN NEXT ok(active_registry.cached_value = active_registry.value
    AND active_registry.approved_at IS NOT NULL AND active_registry.effective_until IS NULL,
    'The registry cache equals the approved open active version');

  PERFORM public.upsert_settings_value_v1('ui_command_registry', 'global', NULL,
    jsonb_set(active_registry.value, '{commands,0,label}', changed_label, FALSE),
    active_registry.schema_version, later_reason);

  SELECT s.cached_value, active.value AS active_value, active.version AS active_version,
         active.change_reason AS active_reason, active.approved_at AS active_approved_at,
         active.effective_until AS active_end,
         added.version AS added_version, added.value AS added_value, prior.value AS prior_value
    INTO STRICT registry
  FROM public.settings s
  JOIN public.settings_versions active ON active.id = s.settings_version_id
    AND active.category = s.category AND active.scope_type = s.scope_type AND active.scope_hash = s.scope_hash
  LEFT JOIN public.settings_versions added ON added.category = s.category
    AND added.scope_type = s.scope_type AND added.scope_hash = s.scope_hash
    AND added.change_reason = 'Register the FieldOps stop parcel scan and its manual-entry reason lookup'
    AND added.approved_at IS NOT NULL
  LEFT JOIN LATERAL (
    SELECT sv.value
    FROM public.settings_versions sv
    WHERE sv.category = added.category AND sv.scope_type = added.scope_type AND sv.scope_hash = added.scope_hash
      AND sv.approved_at IS NOT NULL AND sv.version < added.version
    ORDER BY sv.version DESC
    LIMIT 1
  ) prior ON TRUE
  WHERE s.category = 'ui_command_registry' AND s.scope_type = 'global' AND s.scope_id IS NULL;

  RETURN NEXT ok(registry.active_version > registry.added_version
    AND registry.active_reason = later_reason
    AND registry.active_approved_at IS NOT NULL AND registry.active_end IS NULL
    AND registry.cached_value = registry.active_value
    AND registry.active_value#>'{commands,0,label}' = changed_label,
    'A later approved registry version becomes active and matches the cache');

  RETURN QUERY
  SELECT is(
    candidate.value#>>'{commands,-1,key}' = 'stop_parcel_scan.record'
      AND NOT (registry.prior_value->'commands' @> '[{"key":"stop_parcel_scan.record"}]'::jsonb)
      AND (candidate.value #- '{commands,-1}')::text = registry.prior_value::text,
    candidate.expected, candidate.description)
  FROM (VALUES
    (registry.added_value, TRUE,
      'The migration appends only the stop parcel command and preserves every other command and its order'),
    (jsonb_set(registry.added_value, '{commands,0,label}', changed_label, FALSE), FALSE,
      'The same comparison detects a changed label on another command')
  ) AS candidate(value, expected, description);

  command := registry.added_value#>'{commands,-1}';
  RETURN NEXT ok(COALESCE(
    command->>'capability' = 'tasks.complete'
    AND command#>>'{execution,type}' = 'rpc'
    AND command#>>'{execution,rpc}' = 'record_scan_event_v1'
    AND command#>>'{execution,payload_key}' = 'p_scan'
    AND pg_get_function_identity_arguments('api.record_scan_event_v1(jsonb)'::regprocedure)
      = (command#>>'{execution,payload_key}') || ' jsonb'
    AND command#>'{execution,params}' = '{"p_scan":{"scan_type":"stop_parcel"}}'::jsonb,
    FALSE), 'The stop parcel command uses tasks.complete and the scan RPC p_scan argument');

  RETURN NEXT is((
    SELECT jsonb_agg(field - 'label' ORDER BY ord)
    FROM jsonb_array_elements(command#>'{execution,input_schema,fields}') WITH ORDINALITY AS fields(field, ord)
  ), '[
    {"key":"barcode","type":"text","required":true},
    {"key":"metadata.scan_input_mode","type":"text","required":true,"default_value":"manual_entry"},
    {"key":"metadata.scan_reason_code","type":"lookup","lookup_category":"stop_scan_manual_entry_reason","required":true},
    {"key":"metadata.scan_reason_note","type":"textarea","required":false}
  ]'::jsonb, 'The input schema matches the documented barcode and manual-entry metadata');
END;
$test$;

SELECT * FROM pg_temp.test_stop_parcel_scan_registry_975();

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
  WHERE ld.category = 'stop_scan_manual_entry_reason' AND lv.organization_id IS NULL AND lv.status = 'active'
    AND (lv.effective_from IS NULL OR lv.effective_from <= now())
    AND (lv.effective_until IS NULL OR lv.effective_until > now());

  -- Issue #674 seeds these global lookup codes for manual-entry policy validation.
  RETURN NEXT is(expected_codes, '["barcode_unreadable","scanner_unavailable"]'::jsonb,
    'Active reason codes match the lookup seed used by the manual-entry scan policy');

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
