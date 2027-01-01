-- Entitlement operation policy and trigger-boundary regression coverage.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[{"kind":"gauge","within_plan":true,"enforced":false}]}', 'active'),
  'healthy',
  'active tenants remain writable'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[{"kind":"gauge","within_plan":true,"enforced":false}]}', 'trial'),
  'trial',
  'trial tenants retain operational writes'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[{"kind":"gauge","within_plan":false,"enforced":false}]}', 'active'),
  'soft_limit',
  'soft limits warn without blocking operational writes'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[{"kind":"gauge","within_plan":false,"enforced":true}]}', 'active'),
  'hard_limit',
  'enforced limits resolve to a read-only state'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"past_due"},"usage":[{"kind":"gauge","within_plan":true,"enforced":false}]}', 'active'),
  'past_due',
  'past-due billing resolves to a read-only state'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[{"kind":"gauge","within_plan":true,"enforced":false}]}', 'suspended'),
  'suspended',
  'suspended billing resolves to a read-only state'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"canceled"},"usage":[{"kind":"gauge","within_plan":true,"enforced":false}]}', 'active'),
  'unknown',
  'unknown subscription states fail closed'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":null,"usage":[{"kind":"gauge","within_plan":true,"enforced":false}]}', 'active'),
  'unknown',
  'missing subscription state fails closed'
);
SELECT is(
  public.ui_entitlement_state_v1(NULL, NULL),
  'unknown',
  'missing entitlement summary and billing state fail closed'
);
SELECT is(
  public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[{"kind":"gauge","within_plan":true}]}', 'active'),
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
  ('{"subscription":{"status":"active"},"usage":[{"within_plan":true,"enforced":false}]}', 'missing kind'),
  ('{"subscription":{"status":"active"},"usage":[{"kind":"other","within_plan":true,"enforced":false}]}', 'unknown kind'),
  ('{"subscription":{"status":"active"},"usage":[null]}', 'null usage row'),
  ('{"subscription":{"status":"active"},"usage":[{"kind":"gauge","enforced":true}]}', 'missing within_plan'),
  ('{"subscription":{"status":"active"},"usage":[{"kind":"gauge","within_plan":null,"enforced":true}]}', 'null within_plan'),
  ('{"subscription":{"status":"trialing"},"usage":[{"kind":"gauge","within_plan":true,"enforced":"false"}]}', 'nonboolean enforced on trial'),
  ('{"subscription":{"status":"active"},"usage":[{"kind":"gauge","within_plan":"yes","enforced":true}]}', 'nonboolean within_plan'),
  ('{"subscription":{"status":"active"},"usage":[{"kind":"gauge","within_plan":false,"enforced":true},{}]}', 'malformed row after a limit'),
  ('{"usage":[{"kind":"gauge","within_plan":true,"enforced":false}]}', 'missing subscription')
) AS invalid(summary, label);
SELECT is(public.ui_entitlement_state_v1('{"subscription":{"status":"active"},"usage":[{"kind":"gauge","within_plan":true,"enforced":false}]}', NULL),
  'unknown', 'missing billing status fails closed');

SELECT is(public.ui_entitlement_state_v1(
  '{"subscription":{"status":"active"},"usage":[{"kind":"gauge","within_plan":false,"enforced":true}]}', 'trial'),
  'hard_limit', 'billing trial cannot mask a hard limit');
SELECT ok(NOT has_function_privilege(role_name, sig, 'EXECUTE'), role_name || ' cannot call ' || sig)
FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) role_name
CROSS JOIN unnest(ARRAY['public.ui_entitlement_state_v1(jsonb,text)',
  'public.resolve_tenant_entitlement_state_v1(uuid,jsonb,text)', 'public.assert_tenant_entitlement_operation_v1(uuid)',
  'public.enforce_tenant_entitlement_write_v1()']) sig;
SELECT ok(NOT has_function_privilege(role_name, 'api.ui_entitlement_summary_v1(uuid)', 'EXECUTE'),
  role_name || ' cannot call the scoped UI wrapper') FROM unnest(ARRAY['anon', 'service_role']) role_name;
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

CREATE TEMP TABLE fixture AS SELECT gen_random_uuid() org, gen_random_uuid() other_org, gen_random_uuid() home,
  gen_random_uuid() staff, gen_random_uuid() reviewer, gen_random_uuid() outsider,
  gen_random_uuid() admin_id, gen_random_uuid() driver_id, gen_random_uuid() plan_id,
  gen_random_uuid() client_id, gen_random_uuid() sender_id, gen_random_uuid() client_user, gen_random_uuid() sender_user,
  gen_random_uuid() normal, gen_random_uuid() limited;
GRANT SELECT ON fixture TO authenticated;
INSERT INTO public.organizations (id, name, slug, billing_status)
SELECT org, 'Guard test', 'guard-' || left(org::text, 8), 'active' FROM fixture
UNION ALL SELECT home, 'Staff home', 'home-' || left(home::text, 8), 'active' FROM fixture
UNION ALL SELECT other_org, 'Other test', 'other-' || left(other_org::text, 8), 'active' FROM fixture;
INSERT INTO public.clients (id, organization_id, name, slug, status)
SELECT client_id, org, 'Guard client', 'guard-' || left(client_id::text, 8), 'active' FROM fixture;
INSERT INTO public.senders (id, client_id, name, status)
SELECT sender_id, client_id, 'Guard sender', 'active' FROM fixture;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT id, tenant, id || '@example.test', 'Synthetic user', kind, 'active', scope, scope_id
FROM fixture, LATERAL (VALUES (admin_id, org, 'ops_admin', 'tenant', NULL), (driver_id, org, 'driver', 'tenant', NULL),
  (client_user, org, 'client_admin', 'client', client_id), (sender_user, org, 'sender_user', 'sender', sender_id),
  (outsider, other_org, 'ops_admin', 'tenant', NULL), (staff, home, 'super_admin', 'platform', NULL),
  (reviewer, home, 'ops_admin', 'platform', NULL)) u(id, tenant, kind, scope, scope_id);
INSERT INTO public.rbac_user_role_assignments(organization_id, user_id, role_id)
SELECT org, admin_id, r.role_id FROM fixture,
  LATERAL public.provision_rbac_roles_from_templates_v1(org, ARRAY['ops_admin'], NULL) r
ON CONFLICT DO NOTHING;
INSERT INTO public.saas_entitlements (key, kind, name_en, name_ar)
VALUES ('guard.optional', 'feature', 'Optional feature', 'ميزة اختيارية');
INSERT INTO public.saas_plans (id, plan_key, name_en, name_ar, status)
SELECT plan_id, 'guard_test', 'Guard', 'تجربة', 'active' FROM fixture;
INSERT INTO public.saas_plan_versions (id, plan_id, version, price_month, entitlements, published_at)
SELECT normal, plan_id, 1, 100, '{"shipments.created":1,"guard.optional":false}'::jsonb, now() FROM fixture
UNION ALL SELECT limited, plan_id, 2, 100, '{"users.active":0}'::jsonb, now() FROM fixture;

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  SET LOCAL ROLE authenticated;
END;
$$;
GRANT EXECUTE ON FUNCTION pg_temp.act_as(uuid) TO authenticated;

-- Requires #3021. Keep the exact request and visit IDs local to each scenario.
CREATE FUNCTION pg_temp.check_support(p_state text, p_staff_exit boolean)
RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  f fixture%ROWTYPE;
  args jsonb;
  visit jsonb;
  v_request_id uuid;
  v_session_id uuid;
  label text := p_state || CASE WHEN p_staff_exit THEN ' staff exit: ' ELSE ' tenant termination: ' END;
  operation text := 'INSERT INTO public.route_runs (organization_id) SELECT org FROM fixture';
BEGIN
  SELECT * INTO STRICT f FROM fixture;
  PERFORM pg_temp.act_as(f.staff);
  args := jsonb_build_object('organization_id', f.org, 'minutes', 15, 'reason', 'Test visit',
    'allow_changes', true, 'ticket_reference', 'TEST-1', 'resource_scopes', jsonb_build_array('support.read', 'support.write'));
  v_request_id := (api.support_access_request_v1(args)->>'request_id')::uuid;
  PERFORM pg_temp.act_as(f.reviewer);
  RETURN NEXT is(api.support_access_approve_v1(v_request_id)->>'status', 'approved', label || 'independent approval');
  PERFORM pg_temp.act_as(f.staff);
  visit := api.support_access_start_approved_v1(v_request_id);
  v_session_id := (visit #>> '{session,id}')::uuid;
  RETURN NEXT is(visit->>'request_id', v_request_id::text, label || 'visit uses the approved request');
  RETURN NEXT is(visit #>> '{session,status}', 'active', label || 'session started');
  RETURN NEXT is(public.is_platform_user(), false, label || 'no platform bypass');
  RETURN NEXT is(api.ui_entitlement_summary_v1()->>'organization_id', f.org::text, label || 'default follows support');
  RETURN NEXT is(api.ui_entitlement_summary_v1(f.org),
    jsonb_build_object('organization_id', f.org, 'state', p_state, 'recovery_href', '/portal/billing'),
    label || 'visited tenant state without billing details');
  RETURN NEXT throws_ok(format('SELECT api.ui_entitlement_summary_v1(%L)', f.home),
    '42501', 'tenant_entitlement_forbidden', label || 'home organization inaccessible');
  RETURN NEXT throws_ok(format('SELECT api.ui_entitlement_summary_v1(%L)', f.other_org),
    '42501', 'tenant_entitlement_forbidden', label || 'another tenant inaccessible');
  PERFORM set_config('request.method', 'POST', true);
  PERFORM set_config('request.path', '/rpc/support_access_end_v1', true);
  RETURN NEXT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', label || 'request guard permits exit');
  RETURN NEXT ok(request_guard.support_session_allows_v1('POST', '/route_runs'), label || 'session permits changes');
  IF p_state = 'healthy' THEN
    RETURN NEXT lives_ok(operation, label || 'authorized route creation works');
  ELSE
    RETURN NEXT throws_ok(operation, '42501', 'tenant_entitlement_read_only', label || 'route creation blocked');
  END IF;

  PERFORM pg_temp.act_as(f.driver_id);
  RETURN NEXT throws_ok(format('SELECT api.support_access_end_v1(%L)', v_session_id),
    '42501', 'support_session_not_found', label || 'driver cannot end session');
  PERFORM pg_temp.act_as(f.outsider);
  RETURN NEXT throws_ok(format('SELECT api.support_access_end_v1(%L)', v_session_id),
    '42501', 'support_session_not_found', label || 'unrelated admin cannot end session');
  IF p_staff_exit THEN
    PERFORM pg_temp.act_as(f.staff);
    RETURN NEXT is(api.support_access_end_v1(v_session_id) #>> '{session,status}', 'ended', label || 'visit ended');
  ELSE
    RETURN NEXT throws_ok(format('SELECT api.support_access_revoke_v1(%L)', f.org),
      '42501', 'support_access_revoke_denied', label || 'unrelated admin cannot revoke');
    PERFORM pg_temp.act_as(f.admin_id);
    RETURN NEXT is(api.ui_tenant_support_alert_v1()->>'session_id', v_session_id::text, label || 'tenant sees this visit');
    PERFORM set_config('request.path', '/rpc/support_access_revoke_v1', true);
    RETURN NEXT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', label || 'request guard permits revoke');
    RETURN NEXT is(api.support_access_revoke_v1(f.org)->>'sessions_ended', '1', label || 'admin revokes access');
    RETURN NEXT is(api.ui_tenant_support_alert_v1()->>'active', 'false', label || 'support alert cleared');
  END IF;
  -- Only the test owner can read the private approval ledger.
  RESET ROLE;
  RETURN NEXT ok(EXISTS (
    SELECT 1 FROM public.tenant_support_access_requests r
    JOIN public.tenant_support_sessions s ON s.support_access_request_id = r.id AND s.organization_id = r.organization_id
    WHERE r.id = v_request_id AND r.organization_id = f.org AND r.requested_by = f.staff
      AND r.approved_by = f.reviewer AND r.approved_at IS NOT NULL
      AND s.id = v_session_id AND s.staff_user_id = f.staff AND s.ended_at IS NOT NULL
      AND CASE WHEN p_staff_exit THEN r.status = 'started' AND r.revoked_at IS NULL AND s.ended_by = f.staff
               ELSE r.status = 'revoked' AND r.revoked_at IS NOT NULL AND s.ended_by = f.admin_id END
  ), label || 'linked approval and session record the correct termination and actor');
  PERFORM pg_temp.act_as(f.staff);
  RETURN NEXT is(api.ui_entitlement_summary_v1()->>'organization_id', f.home::text, label || 'home restored');
  RETURN NEXT is(public.is_platform_user(), true, label || 'platform scope restored');
  PERFORM pg_temp.act_as(f.admin_id);
  IF p_state IN ('past_due', 'hard_limit') THEN
    RETURN NEXT throws_ok($sql$SELECT api.create_manual_task_v1('general_task','Test','after exit')$sql$,
      '42501', 'tenant_entitlement_read_only', label || 'tenant admin still cannot create a task');
  END IF;
END;
$$;
GRANT EXECUTE ON FUNCTION pg_temp.check_support(text, boolean) TO authenticated;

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
SELECT public.saas_count_usage_v1(org, 'shipments.created', now(), 1) FROM fixture;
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

-- The zero-quantity meter check is at the cap. A contradictory claim
-- about the count must fail closed, even under report-only enforcement.
WITH baseline AS (
  SELECT org, public.saas_organization_plan_summary_v1(org) AS summary FROM fixture
), meter AS (
  SELECT org, summary, ARRAY['usage', (n - 1)::text] AS path
  FROM baseline, jsonb_array_elements(summary->'usage') WITH ORDINALITY AS entries(item, n)
  WHERE item->>'key' = 'shipments.created'
)
SELECT is(public.resolve_tenant_entitlement_state_v1(org,
  jsonb_set(summary, path || ARRAY['used'], '2'), 'active'), 'unknown', 'meter count contradicts within_limit')
FROM meter;

-- Break the actual feature row, independent of catalog sort order.
WITH baseline AS (
  SELECT org, public.saas_organization_plan_summary_v1(org) AS summary FROM fixture
), feature AS (
  SELECT org, summary, ARRAY['usage', (n - 1)::text] AS path
  FROM baseline, jsonb_array_elements(summary->'usage') WITH ORDINALITY AS entries(item, n)
  WHERE item->>'key' = 'guard.optional'
)
SELECT is(public.resolve_tenant_entitlement_state_v1(org, broken, 'active'), 'unknown', label)
FROM feature, LATERAL (VALUES
  (summary #- path, 'missing optional feature'),
  (summary #- (path || ARRAY['enforced']), 'missing enforcement on optional feature'),
  (jsonb_set(summary, path || ARRAY['reason'], '"limit_reached"'), 'feature claims usage overage'),
  (jsonb_set(summary, path || ARRAY['kind'], '"meter"'), 'feature masquerades as meter')
) AS cases(broken, label);

-- Strict equality rejects every extra key, including nested usage figures.
SELECT pg_temp.act_as(driver_id) FROM fixture;
SELECT is(api.ui_entitlement_summary_v1(),
  jsonb_build_object('organization_id', org, 'state', 'healthy', 'recovery_href', '/portal/billing'),
  'driver sees only operational state') FROM fixture;
SELECT throws_ok('SELECT api.saas_billing_overview_v1()', '42501', NULL, 'driver cannot read figures');
SELECT pg_temp.act_as(client_user) FROM fixture;
SELECT is(api.ui_entitlement_summary_v1(org),
  jsonb_build_object('organization_id', org, 'state', 'healthy', 'recovery_href', '/portal/billing'),
  'client sees only operational state') FROM fixture;
SELECT throws_ok('SELECT api.saas_billing_overview_v1()', '42501', NULL, 'client cannot read figures');
SELECT pg_temp.act_as(sender_user) FROM fixture;
SELECT is(public.ui_entitlement_summary_v1(org),
  jsonb_build_object('organization_id', org, 'state', 'healthy', 'recovery_href', '/portal/billing'),
  'sender sees only operational state through the public function') FROM fixture;
SELECT throws_ok('SELECT api.saas_billing_overview_v1()', '42501', NULL, 'sender cannot read figures');

-- This RPC delegates to a system helper that temporarily rewrites claim.role.
-- The original database role must still be subject to the organization's guard.
SELECT pg_temp.act_as(admin_id) FROM fixture;
SELECT throws_ok('SELECT public.ui_entitlement_summary_v1(other_org) FROM fixture',
  '42501', 'tenant_entitlement_forbidden', 'tenant cannot read another organization');
SELECT throws_ok('SELECT api.ui_entitlement_summary_v1(other_org) FROM fixture',
  '42501', 'tenant_entitlement_forbidden', 'scoped wrapper refuses cross-tenant access');
SELECT is(api.ui_entitlement_summary_v1(org), api.ui_entitlement_summary_v1(), 'explicit own tenant matches default') FROM fixture;
SELECT is(api.check_my_plan_entitlement_v1('guard.optional'),
  '{"key":"guard.optional","allowed":true,"reason":"not_in_plan"}'::jsonb, 'feature exclusion is report-only');
SELECT is(api.ui_entitlement_summary_v1(),
  jsonb_build_object('organization_id', org, 'state', 'healthy', 'recovery_href', '/portal/billing'),
  'no quota warning or figures for a billing reader at the meter cap with an excluded feature') FROM fixture;
SELECT ok(api.saas_billing_overview_v1() @> '{
  "subscription":{"plan":{"plan_key":"guard_test"}},
  "usage":[{"key":"shipments.created","used":1,"limit":1,"within_plan":true},
           {"key":"guard.optional","kind":"feature","within_plan":false,"enforced":false,"reason":"not_in_plan"}]
}'::jsonb, 'authorized reader gets the plan and figures through billing');
SELECT lives_ok($$SELECT api.create_manual_task_v1('general_task','Test','healthy')$$, 'healthy write');
SELECT * FROM pg_temp.check_support('healthy', true);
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
UPDATE public.saas_subscriptions SET plan_version_id = normal FROM fixture WHERE organization_id = org;
SET LOCAL ROLE authenticated;
SELECT is(api.check_my_plan_entitlement_v1('guard.optional'),
  '{"key":"guard.optional","allowed":false,"reason":"not_in_plan"}'::jsonb, 'hard enforcement denies the feature');
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'healthy', 'feature denial alone imposes no quota restriction');
SELECT lives_ok($$SELECT api.create_manual_task_v1('general_task','Test','feature')$$, 'unrelated write still works');
RESET ROLE;
SELECT public.saas_count_usage_v1(org, 'shipments.created', now(), 1) FROM fixture;
SET LOCAL ROLE authenticated;
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'hard_limit', 'actual meter overage with excluded feature');
SELECT throws_ok($$SELECT api.create_manual_task_v1('general_task','Test','meter')$$,
  '42501', 'tenant_entitlement_read_only', 'meter overage blocks a write');
RESET ROLE;
UPDATE public.saas_subscriptions SET plan_version_id = limited FROM fixture WHERE organization_id = org;
SET LOCAL ROLE authenticated;
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'hard_limit', 'actual gauge overage with excluded feature');
SELECT throws_ok($$SELECT api.create_manual_task_v1('general_task','Test','hard')$$,
  '42501', 'tenant_entitlement_read_only', 'hard limit blocks a real write');
SELECT lives_ok($$SELECT api.saas_save_billing_profile_v1('{"legal_name":"Test","billing_email":"test@example.test"}')$$,
  'authorized profile and subscription event writes work at a hard limit');
SELECT pg_temp.act_as(reviewer) FROM fixture;
SELECT ok(public.is_platform_user() AND public.user_has_capability_v1('organizations.read')
  AND NOT public.user_has_capability_v1('saas_plans.read'), 'directory reader lacks cross-tenant plan access');
SELECT throws_ok('SELECT api.ui_entitlement_summary_v1(org) FROM fixture',
  '42501', 'tenant_entitlement_forbidden', 'directory access alone cannot read plan usage');
SELECT pg_temp.act_as(staff) FROM fixture;
SELECT is(api.ui_entitlement_summary_v1(p_organization_id => org),
  jsonb_build_object('organization_id', org, 'state', 'hard_limit', 'recovery_href', '/portal/billing'),
  'picker tenant A has no billing details') FROM fixture;
SELECT is(api.ui_entitlement_summary_v1(other_org),
  jsonb_build_object('organization_id', other_org, 'state', 'healthy', 'recovery_href', '/portal/billing'),
  'picker tenant B has its own state without billing details') FROM fixture;
SELECT is(api.ui_entitlement_summary_v1(org)->>'state', 'hard_limit', 'switching back to A restores its state') FROM fixture;
SELECT is(api.ui_entitlement_summary_v1()->>'organization_id', home::text, 'picker does not mutate home') FROM fixture;
SELECT throws_ok($$SELECT api.ui_entitlement_summary_v1('00000000-0000-0000-0000-000000000000')$$,
  '42501', 'tenant_entitlement_forbidden', 'shared records are not a picker tenant');
SELECT * FROM pg_temp.check_support('hard_limit', false);
SELECT * FROM pg_temp.check_support('hard_limit', true);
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
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'past_due', 'past due overrides meter overage and feature denial');
SELECT throws_ok($$SELECT api.create_manual_task_v1('general_task','Test','late')$$,
  '42501', 'tenant_entitlement_read_only', 'past due blocks a real write');
SELECT * FROM pg_temp.check_support('past_due', false);
SELECT * FROM pg_temp.check_support('past_due', true);
SELECT lives_ok($$SELECT api.saas_report_payment_v1((SELECT id FROM invoice), 'payment-test')$$,
  'past due allows reporting payment');
SELECT lives_ok($$SELECT api.saas_set_cancellation_v1(true, 'Test')$$, 'past due allows cancellation');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.tenant_support_sessions s, fixture f WHERE s.organization_id = f.org
  AND s.staff_user_id = f.staff AND s.ended_at IS NOT NULL AND s.ended_by = f.admin_id), 2::bigint,
  'tenant admin ended both restricted visits');
SELECT is((SELECT count(*) FROM public.tenant_support_sessions s, fixture f WHERE s.organization_id = f.org
  AND s.staff_user_id = f.staff AND s.ended_at IS NOT NULL AND s.ended_by = f.staff), 3::bigint,
  'staff exited the healthy and both restricted visits');
SELECT is((SELECT count(*) FROM public.route_runs WHERE organization_id = (SELECT org FROM fixture)), 1::bigint,
  'only the healthy visit created a route');
UPDATE public.saas_subscriptions SET status = 'suspended' WHERE organization_id = (SELECT org FROM fixture);
SET LOCAL ROLE authenticated;
SELECT is(api.ui_entitlement_summary_v1()->>'state', 'suspended', 'suspension overrides quota and feature state');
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
  AND task_type_key = 'general_task'), 5::bigint, 'only new, healthy, trial, soft-limit and feature-excluded tasks persisted');
-- Trial enrollment is durable evidence even without invoices.
SELECT public.saas_start_subscription_v1(other_org, normal, 'month', NULL, 7, false, now()) FROM fixture;
DELETE FROM public.saas_subscriptions WHERE organization_id = (SELECT other_org FROM fixture);
SELECT is(public.resolve_tenant_entitlement_state_v1(other_org,
  public.saas_organization_plan_summary_v1(other_org), 'active'), 'unknown',
  'losing a free trial never reopens pre-enrollment access') FROM fixture;
SELECT * FROM finish();
ROLLBACK;
