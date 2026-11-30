BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;

SELECT plan(36);

CREATE FUNCTION pg_temp.fieldops_scoped_policy_matrix() RETURNS SETOF TEXT
LANGUAGE plpgsql AS $test$
DECLARE
  own_org UUID := gen_random_uuid();
  other_org UUID := gen_random_uuid();
  own_driver UUID := gen_random_uuid();
  other_driver UUID := gen_random_uuid();
  own_context JSONB := jsonb_build_object('organization_id', own_org);
  policy RECORD;
  baseline RECORD;
  written RECORD;
  read_sql TEXT;
  expected_sql TEXT;
BEGIN
  INSERT INTO public.organizations (id, name, slug, billing_status) VALUES
    (own_org, 'Policy fixture A', 'policy-' || own_org, 'active'),
    (other_org, 'Policy fixture B', 'policy-' || other_org, 'active');

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type) VALUES
    (own_driver, own_org, own_driver || '@example.test', 'Policy driver A', 'driver', 'active', 'tenant'),
    (other_driver, other_org, other_driver || '@example.test', 'Policy driver B', 'driver', 'active', 'tenant');

  FOR policy IN SELECT * FROM (VALUES
    ('map_policy', 'resolve_map_policy', FALSE),
    ('scan_policy', 'resolve_scan_policy', FALSE),
    ('mobile_pod_policy', 'resolve_mobile_pod_policy_v1', TRUE),
    ('mobile_loader_policy', 'resolve_mobile_loader_policy_v1', TRUE),
    ('mobile_incident_policy', 'resolve_mobile_incident_policy_v1', TRUE),
    ('pickup_policy', 'resolve_pickup_policy', FALSE),
    ('mobile_damage_severity_policy', 'resolve_mobile_damage_severity_policy_v1', TRUE),
    ('delivery_slot_policy', 'resolve_delivery_slot_policy_v1', TRUE)
  ) AS rows(category, rpc, binds_own_tenant)
  LOOP
    SELECT sv.value, sv.schema_version INTO STRICT baseline
    FROM public.settings s JOIN public.settings_versions sv ON sv.id = s.settings_version_id
    WHERE s.category = policy.category AND s.scope_type = 'global' AND s.scope_id IS NULL;

    SELECT * INTO STRICT written FROM public.upsert_settings_value_v1(
      policy.category, 'tenant', own_org, baseline.value, baseline.schema_version, 'FieldOps policy fixture'
    );

    read_sql := format(
      'SELECT settings_id, settings_version_id, scope_type, scope_id FROM api.%I(%L::jsonb)',
      policy.rpc, own_context
    );
    expected_sql := format('SELECT %L::uuid, %L::uuid, %L::text, %L::uuid',
      written.settings_id, written.settings_version_id, 'tenant', own_org);

    PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
    PERFORM set_config('request.jwt.claim.sub', own_driver::text, TRUE);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', own_driver)::text, TRUE);
    EXECUTE 'SET LOCAL ROLE authenticated';
    RETURN NEXT results_eq(read_sql, expected_sql, policy.category || ': tenant driver gets the exact policy row');
    IF policy.binds_own_tenant THEN
      RETURN NEXT results_eq(
        format('SELECT settings_id, settings_version_id, scope_type, scope_id FROM api.%I(%L::jsonb)', policy.rpc, '{}'),
        expected_sql, policy.category || ': omitted organization resolves the caller tenant'
      );
    END IF;

    PERFORM set_config('request.jwt.claim.sub', other_driver::text, TRUE);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', other_driver)::text, TRUE);
    RETURN NEXT throws_ok(read_sql, '42501', NULL, policy.category || ': driver of another tenant is refused');

    PERFORM set_config('request.jwt.claim.sub', '', TRUE);
    IF policy.binds_own_tenant THEN
      PERFORM set_config('request.jwt.claims', '{"role":"authenticated"}', TRUE);
      RETURN NEXT throws_ok(read_sql, '42501', NULL, policy.category || ': authenticated role alone is refused');
    END IF;

    PERFORM set_config('request.jwt.claim.role', 'anon', TRUE);
    PERFORM set_config('request.jwt.claims', '{"role":"anon"}', TRUE);
    EXECUTE 'SET LOCAL ROLE anon';
    RETURN NEXT throws_ok(read_sql, '42501', NULL, policy.category || ': anon is refused');

    RESET ROLE;
    PERFORM set_config('request.jwt.claim.role', '', TRUE);
    PERFORM set_config('request.jwt.claims', '{}', TRUE);
  END LOOP;
END;
$test$;

SELECT * FROM pg_temp.fieldops_scoped_policy_matrix();
SELECT ok(
  NOT has_function_privilege('authenticated', 'api.resolve_settings_row_from_policy_context_v1(text,jsonb)', 'EXECUTE'),
  'authenticated cannot call the generic settings API'
);
SELECT ok(
  NOT has_function_privilege('anon', 'api.resolve_settings_row_from_policy_context_v1(text,jsonb)', 'EXECUTE'),
  'anon cannot call the generic settings API'
);

SELECT * FROM finish();
ROLLBACK;
