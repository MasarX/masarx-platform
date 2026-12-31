-- Entitlement operation policy and trigger-boundary regression coverage.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[]}', 'active'),
  'healthy',
  'active tenants remain writable'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[]}', 'trial'),
  'trial',
  'trial tenants retain operational writes'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[{"within_plan":false,"enforced":false}]}', 'active'),
  'soft_limit',
  'soft limits warn without blocking operational writes'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[{"within_plan":false,"enforced":true}]}', 'active'),
  'hard_limit',
  'enforced limits resolve to a read-only state'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"past_due"},"usage":[]}', 'active'),
  'past_due',
  'past-due billing resolves to a read-only state'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[]}', 'suspended'),
  'suspended',
  'suspended billing resolves to a read-only state'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"canceled"},"usage":[]}', 'active'),
  'unknown',
  'unknown subscription states fail closed'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":null,"usage":[]}', 'active'),
  'unknown',
  'missing subscription state fails closed'
);
SELECT is(
  public.ui_entitlement_state_v1(NULL, NULL),
  'unknown',
  'missing entitlement summary and billing state fail closed'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[{"within_plan":true}]}', 'active'),
  'unknown',
  'malformed usage rows fail closed'
);

SELECT is(public.ui_entitlement_state_v1(summary, 'active'), 'unknown', label)
FROM (VALUES
  ('{"subscription":{"status":"active"}}'::jsonb, 'missing usage'),
  ('{"subscription":{"status":"active"},"usage":null}', 'null usage'),
  ('{"subscription":{"status":"active"},"usage":{}}', 'non-array usage'),
  ('{"subscription":{"status":"active"},"usage":[null]}', 'null usage row'),
  ('{"subscription":{"status":"active"},"usage":[{"enforced":true}]}', 'missing within_plan'),
  ('{"subscription":{"status":"active"},"usage":[{"within_plan":null,"enforced":true}]}', 'null within_plan'),
  ('{"subscription":{"status":"trialing"},"usage":[{"within_plan":true,"enforced":"false"}]}', 'nonboolean enforced on trial'),
  ('{"subscription":{"status":"active"},"usage":[{"within_plan":"yes","enforced":true}]}', 'nonboolean within_plan'),
  ('{"subscription":{"status":"active"},"usage":[{"within_plan":false,"enforced":true},{}]}', 'malformed row after a limit'),
  ('{"usage":[]}', 'missing subscription')
) AS invalid(summary, label);
SELECT is(public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[]}', NULL),
  'unknown', 'missing billing status fails closed');

SELECT ok(EXISTS (
  SELECT 1 FROM pg_trigger WHERE tgrelid = rel AND tgname = 'enforce_tenant_entitlement_write'
    AND tgenabled = 'O' AND NOT tgisinternal
), rel || ' enforces operational writes')
FROM unnest(ARRAY['public.shipments', 'public.tasks', 'public.route_runs', 'public.route_stops']::regclass[]) rel;
SELECT ok(NOT EXISTS (
  SELECT 1 FROM pg_trigger WHERE tgrelid = rel AND tgname = 'enforce_tenant_entitlement_write'
), rel || ' keeps its billing capability checks')
FROM unnest(ARRAY['public.saas_billing_profiles', 'public.saas_subscription_events',
                  'public.saas_subscriptions', 'public.saas_payments']::regclass[]) rel;

CREATE TEMP TABLE fixture AS SELECT gen_random_uuid() org, gen_random_uuid() other_org,
  gen_random_uuid() admin_id, gen_random_uuid() driver_id, gen_random_uuid() plan_id,
  gen_random_uuid() normal, gen_random_uuid() limited;
GRANT SELECT ON fixture TO authenticated;
INSERT INTO public.organizations (id, name, slug, billing_status)
SELECT org, 'Guard test', 'guard-' || left(org::text, 8), 'active' FROM fixture
UNION ALL SELECT other_org, 'Other test', 'other-' || left(other_org::text, 8), 'active' FROM fixture;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT id, org, id || '@example.test', 'Synthetic user', kind, 'active', 'tenant'
FROM fixture, LATERAL (VALUES (admin_id, 'ops_admin'), (driver_id, 'driver')) u(id, kind);
INSERT INTO public.rbac_user_role_assignments(organization_id, user_id, role_id)
SELECT org, admin_id, r.role_id FROM fixture,
  LATERAL public.provision_rbac_roles_from_templates_v1(org, ARRAY['ops_admin'], NULL) r
ON CONFLICT DO NOTHING;
INSERT INTO public.saas_plans (id, plan_key, name_en, name_ar, status)
SELECT plan_id, 'guard_test', 'Guard', 'تجربة', 'active' FROM fixture;
INSERT INTO public.saas_plan_versions (id, plan_id, version, price_month, entitlements, published_at)
SELECT normal, plan_id, 1, 100, '{}'::jsonb, now() FROM fixture
UNION ALL SELECT limited, plan_id, 2, 100, '{"users.active":0}'::jsonb, now() FROM fixture;
INSERT INTO public.saas_subscriptions (organization_id, plan_version_id, status, billing_interval,
  period_anchor, current_period_start, current_period_end)
SELECT org, normal, 'active', 'month', now(), now(), now() + interval '1 month' FROM fixture;

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
END;
$$;
GRANT EXECUTE ON FUNCTION pg_temp.act_as(uuid) TO authenticated;

-- This RPC delegates to a system helper that temporarily rewrites claim.role.
-- The original database role must still be subject to the organization's guard.
SELECT pg_temp.act_as(admin_id) FROM fixture;
SELECT throws_ok('SELECT public.ui_entitlement_summary_v1(other_org) FROM fixture',
  '42501', 'tenant_entitlement_forbidden', 'tenant cannot read another organization');
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'healthy', 'healthy plan');
SELECT lives_ok($$SELECT api.create_manual_task_v1('general_task','Test','healthy')$$, 'healthy write');
RESET ROLE;
UPDATE public.saas_subscriptions SET status = 'trialing' WHERE organization_id = (SELECT org FROM fixture);
SET LOCAL ROLE authenticated;
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'trial', 'trial plan');
SELECT lives_ok($$SELECT api.create_manual_task_v1('general_task','Test','trial')$$, 'trial write');
RESET ROLE;
UPDATE public.saas_subscriptions SET status = 'active', plan_version_id = limited
  FROM fixture WHERE organization_id = org;
SET LOCAL ROLE authenticated;
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'soft_limit', 'over a report-only limit');
SELECT lives_ok($$SELECT api.create_manual_task_v1('general_task','Test','soft')$$, 'soft-limit write');
RESET ROLE;
SELECT public.upsert_settings_value_v1('saas_entitlements_policy', 'tenant', org,
  '{"version":1,"enabled":true,"enforcement_mode":"hard_fail","limits":[]}'::jsonb,
  'pgtap', 1, 'Exercise enforced usage') FROM fixture;
SET LOCAL ROLE authenticated;
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'hard_limit', 'over an enforced limit');
SELECT throws_ok($$SELECT api.create_manual_task_v1('general_task','Test','hard')$$,
  '42501', 'tenant_entitlement_read_only', 'hard limit blocks a real write');
SELECT lives_ok($$SELECT api.saas_save_billing_profile_v1('{"legal_name":"Test","billing_email":"test@example.test"}')$$,
  'authorized profile and subscription event writes work at a hard limit');
RESET ROLE;
UPDATE public.saas_subscriptions SET status = 'past_due', plan_version_id = normal
  FROM fixture WHERE organization_id = org;
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.create_manual_task_v1('general_task','Test','late')$$,
  '42501', 'tenant_entitlement_read_only', 'past due blocks a real write');
SELECT lives_ok($$SELECT api.saas_set_cancellation_v1(true, 'Test')$$, 'past due allows cancellation');
RESET ROLE;
UPDATE public.saas_subscriptions SET status = 'suspended' WHERE organization_id = (SELECT org FROM fixture);
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.create_manual_task_v1('general_task','Test','suspended')$$,
  '42501', 'tenant_entitlement_read_only', 'suspension blocks a real write');
SELECT lives_ok('SELECT api.saas_set_cancellation_v1(false)', 'suspended user can keep a subscription');
SELECT pg_temp.act_as(driver_id) FROM fixture;
SELECT throws_ok($$SELECT api.saas_save_billing_profile_v1('{"legal_name":"Test","billing_email":"other@example.test"}')$$,
  '42501', NULL, 'recovery still requires billing permissions');
RESET ROLE;
SELECT is((SELECT billing_email FROM public.saas_billing_profiles WHERE organization_id = (SELECT org FROM fixture)),
  'test@example.test', 'only the authorized profile change persisted');
SELECT is((SELECT count(*) FROM public.saas_subscription_events WHERE organization_id = (SELECT org FROM fixture)
  AND event_type IN ('billing_details.updated','cancellation.scheduled','subscription.kept')), 3::bigint,
  'recovery writes persist their audit events');
DELETE FROM public.saas_subscriptions WHERE organization_id = (SELECT org FROM fixture);
SELECT pg_temp.act_as(admin_id) FROM fixture;
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'unknown', 'lost subscription is unknown');
SELECT throws_ok($$SELECT api.create_manual_task_v1('general_task','Test','missing')$$,
  '42501', 'tenant_entitlement_read_only', 'missing subscription blocks a real write');
SELECT lives_ok($$SELECT api.saas_save_billing_profile_v1('{"legal_name":"Test","billing_email":"recover@example.test"}')$$,
  'missing subscription allows recovery');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.tasks WHERE organization_id = (SELECT org FROM fixture)
  AND task_type_key = 'general_task'), 3::bigint, 'only healthy, trial and soft-limit tasks persisted');
SELECT * FROM finish();
ROLLBACK;
