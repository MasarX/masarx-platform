-- Test Suite: dashboard_metrics_policy & ui_pagination view page-size defaults and override ladder
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;

SELECT plan(24);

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

-- 2. Global platform defaults and system actor attribution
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

-- 3. Override ladder and tenant isolation fixture
CREATE TEMP TABLE ui_policy_fixture AS
SELECT
  gen_random_uuid() AS tenant_override_org,
  gen_random_uuid() AS tenant_default_org,
  gen_random_uuid() AS tenant_override_user,
  gen_random_uuid() AS tenant_default_user;

GRANT SELECT ON ui_policy_fixture TO authenticated, service_role;

INSERT INTO public.organizations (id, name, slug, billing_status)
SELECT tenant_override_org, 'Policy Override Org', 'policy-override-' || tenant_override_org, 'active'
FROM ui_policy_fixture
UNION ALL
SELECT tenant_default_org, 'Policy Default Org', 'policy-default-' || tenant_default_org, 'active'
FROM ui_policy_fixture;

INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT tenant_override_user, tenant_override_org, 'override-' || tenant_override_user || '@example.test', 'Override Admin', 'ops_admin', 'active', 'tenant', tenant_override_org
FROM ui_policy_fixture
UNION ALL
SELECT tenant_default_user, tenant_default_org, 'default-' || tenant_default_user || '@example.test', 'Default Admin', 'ops_admin', 'active', 'tenant', tenant_default_org
FROM ui_policy_fixture;

DO $tenant_setup$
DECLARE
  v_fixture RECORD;
  v_policy JSONB;
  v_schema_version INT;
BEGIN
  SELECT * INTO STRICT v_fixture FROM ui_policy_fixture;

  SELECT sv.value, sv.schema_version
    INTO STRICT v_policy, v_schema_version
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
   WHERE s.category = 'access_control_policy'
     AND s.scope_type = public.get_root_scope_type_key_v1()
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

  -- Write tenant overrides only for tenant_override_org; tenant_default_org inherits platform defaults.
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
END;
$tenant_setup$;

-- 4. Anon access denied on ui_settings_preview_v1
SELECT ok(
  NOT has_function_privilege('anon', 'public.ui_settings_preview_v1(text,text,uuid)', 'EXECUTE'),
  'anon has no execute privilege on ui_settings_preview_v1'
);

-- 5. Tenant WITH override resolves tenant values via ui_settings_preview_v1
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

-- 6. Tenant WITHOUT override inherits platform global defaults and cannot read foreign tenant scope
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
