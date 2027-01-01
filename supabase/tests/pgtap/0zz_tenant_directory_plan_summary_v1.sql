BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT ok(NOT has_function_privilege(r, 'public.platform_tenant_batch_v1(uuid[],uuid)', 'EXECUTE'),
  r || ' cannot bypass the guarded list and detail RPCs')
FROM unnest(ARRAY['anon','authenticated','service_role']) r;

CREATE FUNCTION pg_temp.directory_actor(actor uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', actor::text, true),
    set_config('request.jwt.claim.role', 'authenticated', true),
    set_config('request.jwt.claims', jsonb_build_object('sub', actor, 'role', 'authenticated', 'aal', 'aal2')::text, true);
$$;

CREATE FUNCTION pg_temp.directory_plans() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  home uuid := gen_random_uuid();
  a uuid := gen_random_uuid();
  b uuid := gen_random_uuid();
  c uuid := gen_random_uuid();
  staff uuid := gen_random_uuid();
  reader uuid := gen_random_uuid();
  tenant_admin uuid := gen_random_uuid();
  plan_id_fixture uuid := gen_random_uuid();
  version_id uuid := gen_random_uuid();
  failure_limit integer := public.tenant_lifecycle_policy_v1('attention_failed_work_7d');
  term text := 'dir-' || gen_random_uuid();
  first_page jsonb;
  next_page jsonb;
  last_page jsonb;
  legacy jsonb;
  detail jsonb;
  directory_only jsonb;
  expected_health jsonb;
  global_mode text;
  request_id uuid;
  visit jsonb;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug, billing_status) VALUES
    (home, 'Staff home', 'home-' || home, 'active'),
    (a, term || ' A', 'first-' || a, 'active'),
    (b, term || ' B', 'second-' || b, 'active'),
    (c, term || ' C', 'last-' || c, 'active');
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO auth.users (id, email)
    SELECT id, id || '@example.test' FROM unnest(ARRAY[staff, reader, tenant_admin]) id;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
    SELECT id, org, id || '@example.test', 'Synthetic user', kind, 'active', scope_type
    FROM (VALUES (staff, home, 'super_admin', 'platform'), (reader, home, 'ops_admin', 'platform'),
      (tenant_admin, a, 'ops_admin', 'tenant')) actors(id, org, kind, scope_type)
    ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type,
      status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;

  -- Exercise the inherited failed-work threshold without dispatching work.
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.workflow_runs (workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
    SELECT gen_random_uuid(), 1, 'manual', 'failed', jsonb_build_object('organization_id', a)
    FROM generate_series(1, failure_limit);
  SET LOCAL session_replication_role = origin;

  INSERT INTO public.saas_plans (id, plan_key, name_en, name_ar, status)
    VALUES (plan_id_fixture, 'directory_' || replace(a::text, '-', ''), 'Launch', 'الانطلاق', 'active');
  INSERT INTO public.saas_plan_versions (id, plan_id, version, price_month, entitlements, published_at)
    VALUES (version_id, plan_id_fixture, 1, 100, '{"users.active":10}', now());
  PERFORM public.saas_start_subscription_v1(a, version_id, 'month', 80, 7, false, now());
  PERFORM public.saas_start_subscription_v1(b, version_id, 'month', NULL, 0, false, now());
  DELETE FROM public.saas_subscriptions WHERE organization_id = c;
  PERFORM public.upsert_settings_value_v1('saas_entitlements_policy', 'tenant', a,
    '{"version":1,"enabled":true,"enforcement_mode":"hard_fail","limits":[]}'::jsonb,
    'pgtap', 1, 'Test tenant policy');
  global_mode := public.resolve_settings('saas_entitlements_policy', 'tenant', b)->>'enforcement_mode';
  SELECT jsonb_build_object('health', h.health, 'health_score', h.health_score,
    'health_dimensions', h.health_dimensions, 'health_reason_codes', h.health_reason_codes,
    'health_policy_scope', h.health_policy_scope)
    INTO STRICT expected_health FROM public.platform_tenant_health_v1(ARRAY[a], true) h;
  RETURN NEXT is((SELECT id FROM public.platform_tenant_activity_v1(ARRAY[a,b,c], true)), a,
    'the compact activity projection finds just the tenant at the failure limit');
  RETURN NEXT is((SELECT count(*) FROM public.platform_tenant_batch_v1('{}', home)), 0::bigint,
    'an empty page cannot return subscriptions from the full directory');

  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.directory_actor(reader);
  RETURN NEXT ok(public.is_platform_user() AND public.user_has_capability_v1('organizations.read')
    AND NOT public.user_has_capability_v1('saas_plans.read'), 'platform directory reader lacks plan access');
  directory_only := api.ui_platform_tenant_detail_v1(a)->'tenant';
  RETURN NEXT ok(directory_only->>'id' = a::text AND NOT (directory_only ? 'plan_summary'),
    'directory-only detail retains the tenant without the plan');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM jsonb_array_elements(api.ui_platform_tenants_v1()->'tenants') item
    WHERE item ? 'plan_summary'), 'no legacy list row discloses a plan to directory-only staff');
  RETURN NEXT is(api.ui_platform_tenants_v1(term, p_limit => 1)->'tenants', jsonb_build_array(directory_only),
    'the bounded directory also withholds the plan');

  PERFORM pg_temp.directory_actor(staff);
  detail := api.ui_platform_tenant_detail_v1(a)->'tenant';
  RETURN NEXT is(detail - 'plan_summary', directory_only, 'adding plan access changes only the summary');
  RETURN NEXT is(detail->'plan_summary', '{"plan_name_en":"Launch","plan_name_ar":"الانطلاق",
    "status":"trialing","entitlement_mode":"hard_fail"}'::jsonb, 'only bilingual plan, subscription and policy fields');
  RETURN NEXT ok(detail @> expected_health AND detail->'health_reason_codes' ? 'failed_work_high'
    AND (detail->>'failed_runs_7d')::integer = failure_limit,
    'health details, weights, reasons and policy scope are preserved');
  first_page := api.ui_platform_tenants_v1(term, 'active', 'active', p_limit => 1, p_group => 'total');
  next_page := api.ui_platform_tenants_v1(term, 'active', 'active', first_page->'next_cursor', 1, 'total');
  last_page := api.ui_platform_tenants_v1(term, 'active', 'active', next_page->'next_cursor', 1, 'total');
  RETURN NEXT is(first_page->'counts', '{"total":3,"active":3,"stopped":0,"attention":1}'::jsonb,
    'plan joins preserve filtered counts across all pages');
  RETURN NEXT is(first_page->'tenants', jsonb_build_array(detail), 'ordered first page equals detail');
  RETURN NEXT is(api.ui_platform_tenants_v1(term, p_group => 'attention')->'tenants', first_page->'tenants',
    'attention membership and the enriched page agree');
  RETURN NEXT is(next_page->'tenants', jsonb_build_array(api.ui_platform_tenant_detail_v1(b)->'tenant'),
    'the second page uses its own tenant and matches detail');
  RETURN NEXT is(next_page#>'{tenants,0,plan_summary}', jsonb_build_object('plan_name_en','Launch',
    'plan_name_ar','الانطلاق','status','active','entitlement_mode',global_mode), 'global policy fallback matches settings');
  RETURN NEXT is(last_page->'tenants', jsonb_build_array(api.ui_platform_tenant_detail_v1(c)->'tenant'),
    'the unenrolled tenant is still present');
  RETURN NEXT ok(last_page#>'{tenants,0,plan_summary}' = 'null'::jsonb AND last_page->'next_cursor' = 'null'::jsonb,
    'the last tenant has no subscription and no continuation');
  SELECT jsonb_agg(item ORDER BY pos) INTO legacy
    FROM jsonb_array_elements(api.ui_platform_tenants_v1()->'tenants') WITH ORDINALITY rows(item, pos)
    WHERE item->>'id' IN (a::text,b::text,c::text);
  RETURN NEXT is(legacy, (first_page->'tenants') || (next_page->'tenants') || (last_page->'tenants'),
    'legacy list and cursor pages preserve order and identical projections');

  RESET ROLE;
  PERFORM public.upsert_settings_value_v1('saas_entitlements_policy', 'tenant', b,
    '{"version":1,"enabled":false,"enforcement_mode":"hard_fail"}'::jsonb,
    'pgtap', 1, 'Disabled enforcement overrides mode');
  PERFORM public.upsert_settings_value_v1('tenant_health_score_policy', 'tenant', b,
    '{"dimensions":{"access":{"weight":40}}}'::jsonb, 'pgtap', 1, 'Custom weights');
  -- Model an unscorable cached policy, as in the health projection tests.
  SET LOCAL session_replication_role = replica;
  UPDATE public.settings SET cached_value = '{"dimensions":{"access":{"enabled":false},
    "volume":{"enabled":false},"failed_work":{"enabled":false},"exceptions":{"enabled":false}}}'::jsonb
    WHERE category = 'tenant_health_score_policy' AND scope_type = 'tenant' AND scope_id = b;
  SET LOCAL session_replication_role = origin;
  SET LOCAL ROLE authenticated;
  detail := api.ui_platform_tenant_detail_v1(b)->'tenant';
  RETURN NEXT ok(detail @> '{"health":"attention","health_score":null,"health_policy_scope":"tenant",
    "health_dimensions":[],"health_reason_codes":[],"plan_summary":{"entitlement_mode":"disabled"}}',
    'a disabled policy and a null health score remain distinct');
  RETURN NEXT is(api.ui_platform_tenants_v1(term, p_group => 'attention')->'tenants',
    (first_page->'tenants') || jsonb_build_array(detail), 'the attention group includes the unscored tenant');

  PERFORM pg_temp.directory_actor(tenant_admin);
  RETURN NEXT throws_ok('SELECT api.ui_platform_tenants_v1()', '42501', NULL, 'tenant cannot read directory');
  RETURN NEXT throws_ok(format('SELECT api.ui_platform_tenant_detail_v1(%L)', a), '42501', NULL,
    'tenant cannot use its own directory detail');

  PERFORM pg_temp.directory_actor(staff);
  request_id := (api.support_access_request_v1(jsonb_build_object('organization_id', a, 'minutes', 15,
    'reason', 'Test visit', 'ticket_reference', 'TEST-1', 'allow_changes', false,
    'resource_scopes', jsonb_build_array('support.read')))->>'request_id')::uuid;
  PERFORM pg_temp.directory_actor(reader);
  RETURN NEXT is(api.support_access_approve_v1(request_id)->>'status', 'approved', 'independent approval');
  PERFORM pg_temp.directory_actor(staff);
  visit := api.support_access_start_approved_v1(request_id);
  RETURN NEXT is(public.is_platform_user(), false, 'support suspends effective platform scope');
  RETURN NEXT throws_ok(format('SELECT api.ui_platform_tenants_v1(%L)', term), '42501', NULL,
    'support cannot read paged plans');
  RETURN NEXT throws_ok(format('SELECT api.ui_platform_tenant_detail_v1(%L)', a), '42501', NULL,
    'support cannot read the visited tenant through the directory');
  RETURN NEXT is(api.support_access_end_v1((visit#>>'{session,id}')::uuid)#>>'{session,status}', 'ended',
    'the staff member can still end the visit');
END;
$test$;

SELECT * FROM pg_temp.directory_plans();
SELECT * FROM finish();
ROLLBACK;
