-- Entitlement operation policy and trigger-boundary regression coverage.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[{"within_plan":true,"enforced":false}]}', 'active'),
  'healthy',
  'active tenants remain writable'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[{"within_plan":true,"enforced":false}]}', 'trial'),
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
  public.ui_entitlement_state_v1('{"subscription":{"status":"past_due"},"usage":[{"within_plan":true,"enforced":false}]}', 'active'),
  'past_due',
  'past-due billing resolves to a read-only state'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[{"within_plan":true,"enforced":false}]}', 'suspended'),
  'suspended',
  'suspended billing resolves to a read-only state'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"canceled"},"usage":[{"within_plan":true,"enforced":false}]}', 'active'),
  'unknown',
  'unknown subscription states fail closed'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":null,"usage":[{"within_plan":true,"enforced":false}]}', 'active'),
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
  ('{"subscription":{"status":"active"},"usage":[]}', 'empty usage'),
  ('{"subscription":{"status":"trialing"},"usage":[]}', 'empty usage on trial'),
  ('{"subscription":{"status":"active"},"usage":null}', 'null usage'),
  ('{"subscription":{"status":"active"},"usage":{}}', 'non-array usage'),
  ('{"subscription":{"status":"active"},"usage":[null]}', 'null usage row'),
  ('{"subscription":{"status":"active"},"usage":[{"enforced":true}]}', 'missing within_plan'),
  ('{"subscription":{"status":"active"},"usage":[{"within_plan":null,"enforced":true}]}', 'null within_plan'),
  ('{"subscription":{"status":"trialing"},"usage":[{"within_plan":true,"enforced":"false"}]}', 'nonboolean enforced on trial'),
  ('{"subscription":{"status":"active"},"usage":[{"within_plan":"yes","enforced":true}]}', 'nonboolean within_plan'),
  ('{"subscription":{"status":"active"},"usage":[{"within_plan":false,"enforced":true},{}]}', 'malformed row after a limit'),
  ('{"usage":[{"within_plan":true,"enforced":false}]}', 'missing subscription')
) AS invalid(summary, label);
SELECT is(public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[{"within_plan":true,"enforced":false}]}', NULL),
  'unknown', 'missing billing status fails closed');

SELECT is(public.ui_entitlement_state_v1(
  '{"subscription":{"status":"active"},"usage":[{"within_plan":false,"enforced":true}]}', 'trial'),
  'hard_limit', 'billing trial cannot mask a hard limit');
SELECT ok(NOT has_function_privilege(role_name, sig, 'EXECUTE'), role_name || ' cannot call ' || sig)
FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) role_name
CROSS JOIN unnest(ARRAY['public.ui_entitlement_state_v1(jsonb,text)',
  'public.resolve_tenant_entitlement_state_v1(uuid,jsonb,text)', 'public.assert_tenant_entitlement_operation_v1(uuid)',
  'public.enforce_tenant_entitlement_write_v1()']) sig;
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

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
END;
$$;
GRANT EXECUTE ON FUNCTION pg_temp.act_as(uuid) TO authenticated;

-- Use the real no-subscription rows and damage one field at a time.
WITH baseline AS (
  SELECT org, public.saas_organization_plan_summary_v1(org) AS summary FROM fixture
)
SELECT is(public.resolve_tenant_entitlement_state_v1(org, broken, 'active'), 'unknown', label)
FROM baseline, LATERAL (VALUES
  (summary - 'subscription', 'no explicit null subscription'),
  (summary - 'usage', 'no usage key before enrollment'),
  (jsonb_set(summary, '{usage}', '[]'), 'empty usage before enrollment'),
  (jsonb_set(summary, '{usage}', '{}'), 'malformed usage before enrollment'),
  (summary #- '{usage,0}', 'missing metric before enrollment'),
  (summary #- '{usage,0,enforced}', 'missing enforcement before enrollment'),
  (jsonb_set(summary, '{usage,0,allowed}', 'false'), 'contradictory allowance before enrollment'),
  (jsonb_set(summary, '{usage,0,reason}', '"unlimited"'), 'wrong reason before enrollment'),
  (jsonb_set(summary, '{usage,1}', summary#>'{usage,0}'), 'duplicate metric before enrollment')
) AS cases(broken, label);

SELECT pg_temp.act_as(admin_id) FROM fixture;
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'healthy', 'canonical pre-enrollment usage permits operations');
SELECT lives_ok($$SELECT api.create_manual_task_v1('general_task','Test','new')$$, 'pre-enrollment write');
RESET ROLE;
UPDATE public.feature_flags SET enabled = false WHERE name = 'saas_unenrolled_operations';
SET LOCAL ROLE authenticated;
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'unknown', 'rollout disabled');
SELECT throws_ok($$SELECT api.create_manual_task_v1('general_task','Test','disabled')$$,
  '42501', 'tenant_entitlement_read_only', 'rollout off requires enrollment');
RESET ROLE;
UPDATE public.feature_flags SET enabled = true WHERE name = 'saas_unenrolled_operations';
SELECT public.saas_start_subscription_v1(org, normal, 'month', NULL, 0, true, now()) FROM fixture;
CREATE TEMP TABLE invoice AS SELECT id FROM public.saas_invoices WHERE organization_id = (SELECT org FROM fixture);
GRANT SELECT ON invoice TO authenticated;
WITH baseline AS (
  SELECT org, public.saas_organization_plan_summary_v1(org) AS summary FROM fixture
)
SELECT is(public.resolve_tenant_entitlement_state_v1(org, broken, 'active'), 'unknown', label)
FROM baseline, LATERAL (VALUES
  (summary - 'subscription', 'lost subscription on enrolled organization'),
  (summary #- '{usage,0}', 'incomplete enrolled catalog'),
  (summary #- '{usage,0,enforced}', 'missing enforcement for enrolled organization'),
  (jsonb_set(summary, '{usage,0,reason}', 'false'), 'malformed usage reason'),
  (jsonb_set(summary, '{usage,0,used}', '"wrong"'), 'malformed usage count'),
  (jsonb_set(summary, '{usage,0,reason}', '"no_subscription"'), 'enrolled metric claims no subscription')
) AS cases(broken, label);

-- This RPC delegates to a system helper that temporarily rewrites claim.role.
-- The original database role must still be subject to the organization's guard.
SELECT pg_temp.act_as(admin_id) FROM fixture;
SELECT throws_ok('SELECT public.ui_entitlement_summary_v1(other_org) FROM fixture',
  '42501', 'tenant_entitlement_forbidden', 'tenant cannot read another organization');
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'healthy', 'healthy plan');
SELECT lives_ok($$SELECT api.create_manual_task_v1('general_task','Test','healthy')$$, 'healthy write');
RESET ROLE;
CREATE TEMP TABLE active_metrics AS SELECT key FROM public.saas_entitlements WHERE is_active;
UPDATE public.saas_entitlements SET is_active = false WHERE is_active;
SET LOCAL ROLE authenticated;
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'unknown', 'empty catalog fails closed');
SELECT throws_ok($$SELECT api.create_manual_task_v1('general_task','Test','empty')$$,
  '42501', 'tenant_entitlement_read_only', 'empty catalog blocks a write under temporary service claims');
RESET ROLE;
UPDATE public.saas_entitlements SET is_active = true WHERE key IN (SELECT key FROM active_metrics);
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
UPDATE public.saas_subscriptions SET status = 'trialing' WHERE organization_id = (SELECT org FROM fixture);
SET LOCAL ROLE authenticated;
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'hard_limit', 'trial with enforced overage');
SELECT throws_ok($$SELECT api.create_manual_task_v1('general_task','Test','hard_trial')$$,
  '42501', 'tenant_entitlement_read_only', 'trial cannot override an enforced limit');
RESET ROLE;
UPDATE public.saas_subscriptions SET status = 'past_due', plan_version_id = normal
  FROM fixture WHERE organization_id = org;
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.create_manual_task_v1('general_task','Test','late')$$,
  '42501', 'tenant_entitlement_read_only', 'past due blocks a real write');
SELECT lives_ok($$SELECT api.saas_report_payment_v1((SELECT id FROM invoice), 'payment-test')$$,
  'past due allows reporting payment');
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
SELECT is((SELECT count(*) FROM public.saas_payments WHERE invoice_id = (SELECT id FROM invoice)
  AND status = 'reported' AND reported_by = (SELECT admin_id FROM fixture)), 1::bigint,
  'authorized payment persisted against the open invoice');
SELECT is((SELECT count(*) FROM public.saas_subscription_events WHERE organization_id = (SELECT org FROM fixture)
  AND event_type IN ('billing_details.updated','cancellation.scheduled','subscription.kept','payment.reported')), 4::bigint,
  'recovery writes persist their audit events');
UPDATE public.saas_subscriptions SET status = 'canceled' WHERE organization_id = (SELECT org FROM fixture);
SELECT pg_temp.act_as(admin_id) FROM fixture;
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'unknown', 'unrecognized subscription status');
SELECT throws_ok($$SELECT api.create_manual_task_v1('general_task','Test','canceled')$$,
  '42501', 'tenant_entitlement_read_only', 'unknown status blocks a real write');
RESET ROLE;
DELETE FROM public.saas_subscriptions WHERE organization_id = (SELECT org FROM fixture);
SELECT pg_temp.act_as(admin_id) FROM fixture;
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'unknown', 'lost subscription is unknown');
SELECT throws_ok($$SELECT api.create_manual_task_v1('general_task','Test','missing')$$,
  '42501', 'tenant_entitlement_read_only', 'missing subscription blocks a real write');
SELECT lives_ok($$SELECT api.saas_save_billing_profile_v1('{"legal_name":"Test","billing_email":"recover@example.test"}')$$,
  'missing subscription allows recovery');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.tasks WHERE organization_id = (SELECT org FROM fixture)
  AND task_type_key = 'general_task'), 4::bigint, 'only new, healthy, trial and soft-limit tasks persisted');
-- Trial enrollment is durable evidence even without invoices.
SELECT public.saas_start_subscription_v1(other_org, normal, 'month', NULL, 7, false, now()) FROM fixture;
DELETE FROM public.saas_subscriptions WHERE organization_id = (SELECT other_org FROM fixture);
SELECT is(public.resolve_tenant_entitlement_state_v1(other_org,
  public.saas_organization_plan_summary_v1(other_org), 'active'), 'unknown',
  'losing a free trial never reopens pre-enrollment access') FROM fixture;
SELECT * FROM finish();
ROLLBACK;
