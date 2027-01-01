-- The Console can offer subscription recovery only while the organization still admits the caller.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(26);

CREATE FUNCTION pg_temp.check_summary_access() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  tenant uuid := gen_random_uuid();
  other_tenant uuid := gen_random_uuid();
  actor uuid := gen_random_uuid();
  test_plan uuid := gen_random_uuid();
  test_version uuid := gen_random_uuid();
  scenario record;
BEGIN
  INSERT INTO public.organizations (id, name, slug, billing_status) VALUES
    (tenant, 'Summary test', 'summary-' || left(tenant::text, 8), 'active'),
    (other_tenant, 'Other tenant', 'other-' || left(other_tenant::text, 8), 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (actor, tenant, actor || '@example.test', 'Synthetic admin', 'ops_admin', 'active', 'tenant');
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT tenant, actor, r.role_id
  FROM public.provision_rbac_roles_from_templates_v1(tenant, ARRAY['ops_admin'], NULL) r
  ON CONFLICT DO NOTHING;
  INSERT INTO public.saas_plans (id, plan_key, name_en, name_ar, status)
  VALUES (test_plan, 'summary_' || left(test_plan::text, 8), 'Summary plan', 'باقة اختبار', 'active');
  INSERT INTO public.saas_plan_versions (id, plan_id, version, price_month, published_at)
  VALUES (test_version, test_plan, 1, 100, now());
  PERFORM public.saas_start_subscription_v1(tenant, test_version, 'month', NULL, 0, false, now());
  UPDATE public.saas_subscriptions SET status = 'suspended', cancel_at_period_end = true
  WHERE organization_id = tenant;

  PERFORM set_config('request.jwt.claim.sub', actor::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', actor, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(public.current_user_org_id(), tenant, 'subscription suspension retains tenant identity');
  RETURN NEXT is(api.ui_entitlement_summary_v1()->>'state', 'suspended', 'default summary reports suspension');
  RETURN NEXT is(api.ui_entitlement_summary_v1(p_organization_id => tenant)->>'organization_id',
    tenant::text, 'explicit summary binds the same tenant');
  RETURN NEXT is(api.saas_billing_overview_v1()->>'organization_id', tenant::text, 'admin can open recovery');
  RETURN NEXT is(api.saas_set_cancellation_v1(false)->>'cancel_at_period_end', 'false',
    'authorized billing changes remain available');
  RESET ROLE;

  RETURN NEXT is((SELECT cancel_at_period_end FROM public.saas_subscriptions WHERE organization_id = tenant),
    false, 'the recovery write cleared the pending cancellation');

  -- Keep the user active and the subscription healthy. Each independent organization lock
  -- must remove the effective tenant even when an authenticated caller supplies a known UUID.
  UPDATE public.saas_subscriptions SET status = 'active' WHERE organization_id = tenant;
  FOR scenario IN
    SELECT * FROM (VALUES
      ('billing suspended', 'suspended', 'active'),
      ('lifecycle suspended', 'active', 'suspended'),
      ('lifecycle closed', 'active', 'closed'),
      ('lifecycle erased', 'active', 'erased')
    ) AS cases(label, billing, lifecycle)
  LOOP
    UPDATE public.organizations SET billing_status = scenario.billing WHERE id = tenant;
    INSERT INTO public.organization_lifecycle (organization_id, status) VALUES (tenant, scenario.lifecycle)
    ON CONFLICT (organization_id) DO UPDATE SET status = excluded.status;
    SET LOCAL ROLE authenticated;
    RETURN NEXT is(auth.uid(), actor, scenario.label || ' keeps the same authenticated caller');
    RETURN NEXT is(public.current_user_org_id(), NULL::uuid, scenario.label || ' removes tenant identity');
    RETURN NEXT throws_ok('SELECT api.ui_entitlement_summary_v1()',
      '42501', 'tenant_entitlement_forbidden', scenario.label || ' denies the default summary');
    RETURN NEXT throws_ok(format('SELECT api.ui_entitlement_summary_v1(p_organization_id => %L)', tenant),
      '42501', 'tenant_entitlement_forbidden', scenario.label || ' denies the explicit home tenant');
    RETURN NEXT throws_ok(format('SELECT api.ui_entitlement_summary_v1(p_organization_id => %L)', other_tenant),
      '42501', 'tenant_entitlement_forbidden', scenario.label || ' cannot fall back to another open tenant');
    RESET ROLE;
  END LOOP;
END;
$test$;

SELECT * FROM pg_temp.check_summary_access();
SELECT * FROM finish();
ROLLBACK;
