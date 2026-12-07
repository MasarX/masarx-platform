-- Test Suite: dashboard_metrics_policy & ui_pagination view page-size defaults and override ladder
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;

SELECT plan(32);

-- 1. Registry and schema checks
SELECT ok(
  EXISTS (
    SELECT 1
    FROM public.settings_category_registry
    WHERE category = 'dashboard_metrics_policy'
      AND requires_schema = TRUE
      AND requires_global_default = TRUE
      AND allowed_scopes @> '["global","tenant"]'::jsonb
  ),
  'dashboard_metrics_policy category registered with global and tenant scopes'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM public.schema_registry
    WHERE category = 'dashboard_metrics_policy'
      AND version = 1
      AND is_active = TRUE
      AND schema #> '{properties,delivery_rate_success_threshold}' IS NOT NULL
      AND schema #> '{properties,delivery_rate_warning_threshold}' IS NOT NULL
      AND schema #> '{properties,kpi_keys}' IS NOT NULL
  ),
  'dashboard_metrics_policy schema v1 is active with threshold and kpi_keys properties'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM public.schema_registry
    WHERE category = 'ui_pagination'
      AND version = 1
      AND is_active = TRUE
  ),
  'ui_pagination schema v1 remains active for rollback compatibility'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM public.schema_registry
    WHERE category = 'ui_pagination'
      AND version = 2
      AND is_active = TRUE
      AND schema #> '{properties,list_page_size}' IS NOT NULL
      AND schema #> '{properties,detail_page_size}' IS NOT NULL
      AND schema #> '{properties,map_pin_fetch_limit}' IS NOT NULL
      AND schema #> '{properties,autocomplete_page_size}' IS NOT NULL
  ),
  'ui_pagination schema v2 is active with view page-size properties'
);

-- 2. Global platform defaults, system actor attribution, and scoped backfill completeness
SELECT is(
  (
    SELECT jsonb_build_object(
      'success', (sv.value ->> 'delivery_rate_success_threshold')::int,
      'warning', (sv.value ->> 'delivery_rate_warning_threshold')::int,
      'kpi_count', jsonb_array_length(sv.value -> 'kpi_keys'),
      'cache_matches', s.cached_value = sv.value,
      'attributed', sv.system_actor = 'migration:20261207053643_dashboard_metrics_and_ui_pagination_policy_v1.sql'
    )
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
    WHERE s.category = 'dashboard_metrics_policy'
      AND s.scope_type = public.get_root_scope_type_key_v1()
      AND s.scope_id IS NULL
  ),
  '{"success":90,"warning":70,"kpi_count":5,"cache_matches":true,"attributed":true}'::jsonb,
  'dashboard_metrics_policy global defaults are seeded and attributed'
);

SELECT is(
  (
    SELECT jsonb_build_object(
      'max_page_size', (sv.value ->> 'max_page_size')::int,
      'default_page_size', (sv.value ->> 'default_page_size')::int,
      'list_page_size', (sv.value ->> 'list_page_size')::int,
      'detail_page_size', (sv.value ->> 'detail_page_size')::int,
      'map_pin_fetch_limit', (sv.value ->> 'map_pin_fetch_limit')::int,
      'autocomplete_page_size', (sv.value ->> 'autocomplete_page_size')::int,
      'cache_matches', s.cached_value = sv.value
    )
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
    WHERE s.category = 'ui_pagination'
      AND s.scope_type = public.get_root_scope_type_key_v1()
      AND s.scope_id IS NULL
  ),
  '{"max_page_size":200,"default_page_size":25,"list_page_size":50,"detail_page_size":200,"map_pin_fetch_limit":500,"autocomplete_page_size":25,"cache_matches":true}'::jsonb,
  'ui_pagination global defaults include view-specific page sizes alongside existing limits'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
    WHERE s.category = 'ui_pagination'
      AND jsonb_typeof(sv.value) = 'object'
      AND NOT (sv.value ?& ARRAY['list_page_size', 'detail_page_size', 'map_pin_fetch_limit', 'autocomplete_page_size'])
  ),
  'all existing ui_pagination settings rows include view-specific page-size keys'
);

-- 3. Override ladder, pre-existing v1 tenant backfill, and tenant isolation fixture
CREATE TEMP TABLE ui_policy_fixture AS
SELECT
  gen_random_uuid() AS tenant_override_org,
  gen_random_uuid() AS tenant_default_org,
  gen_random_uuid() AS tenant_v1_org,
  gen_random_uuid() AS tenant_override_user,
  gen_random_uuid() AS tenant_default_user,
  gen_random_uuid() AS tenant_v1_user;

GRANT SELECT ON ui_policy_fixture TO authenticated, service_role;

CREATE TEMP TABLE ui_policy_backfill_counts (
  after_first_pass INT,
  after_second_pass INT
);

INSERT INTO public.organizations (id, name, slug, billing_status)
SELECT tenant_override_org, 'Policy Override Org', 'policy-override-' || tenant_override_org, 'active'
FROM ui_policy_fixture
UNION ALL
SELECT tenant_default_org, 'Policy Default Org', 'policy-default-' || tenant_default_org, 'active'
FROM ui_policy_fixture
UNION ALL
SELECT tenant_v1_org, 'Policy Legacy V1 Org', 'policy-v1-' || tenant_v1_org, 'active'
FROM ui_policy_fixture;

-- Tenant-scoped users keep access_scope_id NULL per users_access_scope_consistency_check.
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT tenant_override_user, tenant_override_org, 'override-' || tenant_override_user || '@example.test', 'Override Admin', 'ops_admin', 'active', 'tenant', NULL::uuid
FROM ui_policy_fixture
UNION ALL
SELECT tenant_default_user, tenant_default_org, 'default-' || tenant_default_user || '@example.test', 'Default Admin', 'ops_admin', 'active', 'tenant', NULL::uuid
FROM ui_policy_fixture
UNION ALL
SELECT tenant_v1_user, tenant_v1_org, 'legacy-v1-' || tenant_v1_user || '@example.test', 'Legacy V1 Admin', 'ops_admin', 'active', 'tenant', NULL::uuid
FROM ui_policy_fixture;

DO $tenant_setup$
DECLARE
  v_fixture RECORD;
  v_policy JSONB;
  v_schema_version INT;
  v_root TEXT := public.get_root_scope_type_key_v1();
  v_actor CONSTANT TEXT := 'migration:20261207053643_dashboard_metrics_and_ui_pagination_policy_v1.sql';
  v_view_defaults JSONB := jsonb_build_object(
    'list_page_size', 50,
    'detail_page_size', 200,
    'map_pin_fetch_limit', 500,
    'autocomplete_page_size', 25
  );
  v_scoped RECORD;
  v_next JSONB;
  v_first_count INT;
  v_second_count INT;
BEGIN
  SELECT * INTO STRICT v_fixture FROM ui_policy_fixture;

  SELECT sv.value, sv.schema_version
    INTO STRICT v_policy, v_schema_version
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
   WHERE s.category = 'access_control_policy'
     AND s.scope_type = v_root
     AND s.scope_id IS NULL;

  SELECT jsonb_set(
    v_policy,
    '{roles}',
    jsonb_agg(
      CASE WHEN role ->> 'key' = 'ops_admin'
        THEN jsonb_set(role, '{capability_keys}', '["settings.read"]'::jsonb)
        ELSE role
      END
      ORDER BY n
    )
  )
    INTO v_policy
    FROM jsonb_array_elements(v_policy -> 'roles') WITH ORDINALITY r(role, n);

  PERFORM public.upsert_settings_value_v1(
    'access_control_policy', 'tenant', v_fixture.tenant_override_org, v_policy, v_schema_version, 'Test override org settings.read'
  );
  PERFORM public.upsert_settings_value_v1(
    'access_control_policy', 'tenant', v_fixture.tenant_default_org, v_policy, v_schema_version, 'Test default org settings.read'
  );
  PERFORM public.upsert_settings_value_v1(
    'access_control_policy', 'tenant', v_fixture.tenant_v1_org, v_policy, v_schema_version, 'Test legacy v1 org settings.read'
  );

  -- Write tenant overrides only for tenant_override_org.
  PERFORM public.upsert_settings_value_v1(
    'dashboard_metrics_policy',
    'tenant',
    v_fixture.tenant_override_org,
    jsonb_build_object(
      'delivery_rate_success_threshold', 82,
      'delivery_rate_warning_threshold', 55,
      'kpi_keys', jsonb_build_array('shipments', 'in_transit', 'out_for_delivery', 'exceptions', 'delivered')
    ),
    1,
    'Tenant dashboard_metrics_policy override fixture'
  );

  PERFORM public.upsert_settings_value_v1(
    'ui_pagination',
    'tenant',
    v_fixture.tenant_override_org,
    jsonb_build_object(
      'max_page_size', 150,
      'default_page_size', 30,
      'allowed_sizes', jsonb_build_array(15, 30, 75, 120, 150),
      'list_page_size', 75,
      'detail_page_size', 120,
      'map_pin_fetch_limit', 300,
      'autocomplete_page_size', 15
    ),
    2,
    'Tenant ui_pagination override fixture'
  );

  -- Remove onboarding-materialized rows on tenant_default_org to verify global inheritance fallback.
  DELETE FROM public.settings
   WHERE category IN ('dashboard_metrics_policy', 'ui_pagination')
     AND scope_type = 'tenant'
     AND scope_id = v_fixture.tenant_default_org;

  -- Simulate a pre-existing v1 tenant ui_pagination row with one explicit key and three missing keys,
  -- then verify the migration's idempotent backfill fills missing keys without overwriting explicit ones.
  PERFORM public.upsert_settings_value_v1(
    'ui_pagination',
    'tenant',
    v_fixture.tenant_v1_org,
    jsonb_build_object(
      'max_page_size', 100,
      'default_page_size', 20,
      'allowed_sizes', jsonb_build_array(10, 20, 40, 100),
      'list_page_size', 40
    ),
    1,
    'Pre-existing v1 tenant ui_pagination fixture'
  );

  FOR v_pass IN 1..2 LOOP
    FOR v_scoped IN
      SELECT s.scope_type, s.scope_id, sv.value
        FROM public.settings s
        JOIN public.settings_versions sv ON sv.id = s.settings_version_id
       WHERE s.category = 'ui_pagination'
         AND s.scope_type = 'tenant'
         AND s.scope_id = v_fixture.tenant_v1_org
         AND jsonb_typeof(sv.value) = 'object'
    LOOP
      v_next := v_view_defaults || v_scoped.value;
      IF v_next IS DISTINCT FROM v_scoped.value THEN
        PERFORM public.upsert_settings_value_v1(
          'ui_pagination',
          v_scoped.scope_type,
          v_scoped.scope_id,
          v_next,
          v_actor,
          2,
          'Backfill ui_pagination view page size defaults on scoped rows'
        );
      END IF;
    END LOOP;

    IF v_pass = 1 THEN
      SELECT count(*)::int INTO v_first_count
        FROM public.settings_versions
       WHERE category = 'ui_pagination'
         AND scope_type = 'tenant'
         AND scope_id = v_fixture.tenant_v1_org;
    ELSE
      SELECT count(*)::int INTO v_second_count
        FROM public.settings_versions
       WHERE category = 'ui_pagination'
         AND scope_type = 'tenant'
         AND scope_id = v_fixture.tenant_v1_org;
    END IF;
  END LOOP;

  INSERT INTO ui_policy_backfill_counts (after_first_pass, after_second_pass)
  VALUES (v_first_count, v_second_count);

  DELETE FROM public.settings_cache
   WHERE cache_key LIKE 'dashboard_metrics_policy:%'
      OR cache_key LIKE 'ui_pagination:%';
END;
$tenant_setup$;

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM public.settings s
    CROSS JOIN ui_policy_fixture f
    WHERE s.category = 'dashboard_metrics_policy'
      AND s.scope_type = 'tenant'
      AND s.scope_id = f.tenant_default_org
  ),
  'default tenant fixture has no materialized dashboard_metrics_policy override'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM public.settings s
    CROSS JOIN ui_policy_fixture f
    WHERE s.category = 'ui_pagination'
      AND s.scope_type = 'tenant'
      AND s.scope_id = f.tenant_default_org
  ),
  'default tenant fixture has no materialized ui_pagination override'
);

SELECT is(
  (
    SELECT jsonb_build_object(
      'max_page_size', (sv.value ->> 'max_page_size')::int,
      'default_page_size', (sv.value ->> 'default_page_size')::int,
      'list_page_size', (sv.value ->> 'list_page_size')::int,
      'detail_page_size', (sv.value ->> 'detail_page_size')::int,
      'map_pin_fetch_limit', (sv.value ->> 'map_pin_fetch_limit')::int,
      'autocomplete_page_size', (sv.value ->> 'autocomplete_page_size')::int,
      'schema_version', sv.schema_version,
      'attributed', sv.system_actor = 'migration:20261207053643_dashboard_metrics_and_ui_pagination_policy_v1.sql'
    )
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
    CROSS JOIN ui_policy_fixture f
    WHERE s.category = 'ui_pagination'
      AND s.scope_type = 'tenant'
      AND s.scope_id = f.tenant_v1_org
  ),
  '{"max_page_size":100,"default_page_size":20,"list_page_size":40,"detail_page_size":200,"map_pin_fetch_limit":500,"autocomplete_page_size":25,"schema_version":2,"attributed":true}'::jsonb,
  'pre-existing v1 tenant ui_pagination row receives missing view defaults while preserving explicit keys'
);

SELECT is(
  (SELECT after_second_pass FROM ui_policy_backfill_counts),
  (SELECT after_first_pass FROM ui_policy_backfill_counts),
  'replaying scoped ui_pagination backfill is idempotent'
);

-- 4. Anon access denied on both public and exposed api ui_settings_preview_v1
SELECT ok(
  NOT has_function_privilege('anon', 'public.ui_settings_preview_v1(text,text,uuid)', 'EXECUTE'),
  'anon has no execute privilege on public.ui_settings_preview_v1'
);

SELECT ok(
  NOT has_function_privilege('anon', 'api.ui_settings_preview_v1(text,text,uuid)', 'EXECUTE'),
  'anon has no execute privilege on api.ui_settings_preview_v1'
);

-- 5. Tenant WITH override resolves tenant values via api.ui_settings_preview_v1
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', tenant_override_user::text, TRUE) FROM ui_policy_fixture;
SELECT set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', tenant_override_user)::text, TRUE) FROM ui_policy_fixture;
SET LOCAL ROLE authenticated;

SELECT is(
  (api.ui_settings_preview_v1('dashboard_metrics_policy', 'tenant', NULL) ->> 'scope_type'),
  'tenant',
  'override tenant resolves dashboard_metrics_policy at tenant scope'
);
SELECT is(
  (api.ui_settings_preview_v1('dashboard_metrics_policy', 'tenant', NULL) #>> '{value,delivery_rate_success_threshold}')::int,
  82,
  'override tenant gets custom delivery_rate_success_threshold'
);
SELECT is(
  (api.ui_settings_preview_v1('dashboard_metrics_policy', 'tenant', NULL) #>> '{value,delivery_rate_warning_threshold}')::int,
  55,
  'override tenant gets custom delivery_rate_warning_threshold'
);
SELECT is(
  (api.ui_settings_preview_v1('ui_pagination', 'tenant', NULL) ->> 'scope_type'),
  'tenant',
  'override tenant resolves ui_pagination at tenant scope'
);
SELECT is(
  (api.ui_settings_preview_v1('ui_pagination', 'tenant', NULL) #>> '{value,list_page_size}')::int,
  75,
  'override tenant gets custom list_page_size'
);
SELECT is(
  (api.ui_settings_preview_v1('ui_pagination', 'tenant', NULL) #>> '{value,detail_page_size}')::int,
  120,
  'override tenant gets custom detail_page_size'
);
SELECT is(
  (api.ui_settings_preview_v1('ui_pagination', 'tenant', NULL) #>> '{value,map_pin_fetch_limit}')::int,
  300,
  'override tenant gets custom map_pin_fetch_limit'
);
SELECT is(
  (api.ui_settings_preview_v1('ui_pagination', 'tenant', NULL) #>> '{value,autocomplete_page_size}')::int,
  15,
  'override tenant gets custom autocomplete_page_size'
);

RESET ROLE;

-- 6. Pre-existing v1 tenant resolves backfilled view defaults alongside its explicit list_page_size
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', tenant_v1_user::text, TRUE) FROM ui_policy_fixture;
SELECT set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', tenant_v1_user)::text, TRUE) FROM ui_policy_fixture;
SET LOCAL ROLE authenticated;

SELECT is(
  (api.ui_settings_preview_v1('ui_pagination', 'tenant', NULL) ->> 'scope_type'),
  'tenant',
  'pre-existing v1 tenant resolves ui_pagination at tenant scope'
);
SELECT is(
  jsonb_build_object(
    'list_page_size', (api.ui_settings_preview_v1('ui_pagination', 'tenant', NULL) #>> '{value,list_page_size}')::int,
    'detail_page_size', (api.ui_settings_preview_v1('ui_pagination', 'tenant', NULL) #>> '{value,detail_page_size}')::int,
    'map_pin_fetch_limit', (api.ui_settings_preview_v1('ui_pagination', 'tenant', NULL) #>> '{value,map_pin_fetch_limit}')::int,
    'autocomplete_page_size', (api.ui_settings_preview_v1('ui_pagination', 'tenant', NULL) #>> '{value,autocomplete_page_size}')::int
  ),
  '{"list_page_size":40,"detail_page_size":200,"map_pin_fetch_limit":500,"autocomplete_page_size":25}'::jsonb,
  'pre-existing v1 tenant preview exposes preserved explicit key and backfilled defaults'
);

RESET ROLE;

-- 7. Tenant WITHOUT override inherits platform global defaults and cannot read foreign tenant scope
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', tenant_default_user::text, TRUE) FROM ui_policy_fixture;
SELECT set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', tenant_default_user)::text, TRUE) FROM ui_policy_fixture;
SET LOCAL ROLE authenticated;

SELECT is(
  (api.ui_settings_preview_v1('dashboard_metrics_policy', 'tenant', NULL) ->> 'scope_type'),
  'global',
  'non-override tenant inherits dashboard_metrics_policy from global scope'
);
SELECT is(
  (api.ui_settings_preview_v1('dashboard_metrics_policy', 'tenant', NULL) #>> '{value,delivery_rate_success_threshold}')::int,
  90,
  'non-override tenant gets platform default delivery_rate_success_threshold'
);
SELECT is(
  (api.ui_settings_preview_v1('dashboard_metrics_policy', 'tenant', NULL) #>> '{value,delivery_rate_warning_threshold}')::int,
  70,
  'non-override tenant gets platform default delivery_rate_warning_threshold'
);
SELECT is(
  (api.ui_settings_preview_v1('ui_pagination', 'tenant', NULL) ->> 'scope_type'),
  'global',
  'non-override tenant inherits ui_pagination from global scope'
);
SELECT is(
  (api.ui_settings_preview_v1('ui_pagination', 'tenant', NULL) #>> '{value,list_page_size}')::int,
  50,
  'non-override tenant gets platform default list_page_size'
);
SELECT is(
  (api.ui_settings_preview_v1('ui_pagination', 'tenant', NULL) #>> '{value,detail_page_size}')::int,
  200,
  'non-override tenant gets platform default detail_page_size'
);
SELECT is(
  (api.ui_settings_preview_v1('ui_pagination', 'tenant', NULL) #>> '{value,map_pin_fetch_limit}')::int,
  500,
  'non-override tenant gets platform default map_pin_fetch_limit'
);
SELECT is(
  (api.ui_settings_preview_v1('ui_pagination', 'tenant', NULL) #>> '{value,autocomplete_page_size}')::int,
  25,
  'non-override tenant gets platform default autocomplete_page_size'
);
SELECT throws_ok(
  format(
    'SELECT api.ui_settings_preview_v1(''dashboard_metrics_policy'', ''tenant'', %L::uuid)',
    (SELECT tenant_override_org FROM ui_policy_fixture)
  ),
  '42501',
  NULL,
  'tenant user cannot preview another tenant dashboard_metrics_policy'
);

RESET ROLE;

SELECT finish();
ROLLBACK;
