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

SELECT ok(
  to_regprocedure('public.assert_tenant_entitlement_operation_v1(uuid,text)') IS NOT NULL
  AND to_regprocedure('public.enforce_tenant_entitlement_write_v1()') IS NOT NULL,
  'server-side entitlement write guards exist'
);
SELECT ok(
  EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.shipments'::regclass
      AND tgname = 'enforce_tenant_entitlement_write'
      AND NOT tgisinternal
  )
  AND EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.tasks'::regclass
      AND tgname = 'enforce_tenant_entitlement_write'
      AND NOT tgisinternal
  ),
  'Console and FieldOps operational tables have a write-boundary trigger'
);

CREATE TEMP TABLE entitlement_fixture (organization_id uuid, user_id uuid) ON COMMIT DROP;
INSERT INTO entitlement_fixture VALUES (gen_random_uuid(), gen_random_uuid());
INSERT INTO organizations (id, name, slug, billing_status)
SELECT organization_id, 'Entitlement Guard Org', 'entitlement-guard-' || left(organization_id::text, 8), 'suspended'
  FROM entitlement_fixture;
INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT user_id, organization_id, user_id || '@example.test', 'Synthetic Entitlement Admin', 'ops_admin', 'active', 'tenant'
  FROM entitlement_fixture;
SELECT set_config('request.jwt.claim.sub', user_id::text, true)
  FROM entitlement_fixture;
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', user_id, 'role', 'authenticated')::text, true)
  FROM entitlement_fixture;
SET LOCAL ROLE authenticated;
SELECT throws_ok(
  $$SELECT public.assert_tenant_entitlement_operation_v1((SELECT organization_id FROM entitlement_fixture), 'write')$$,
  '42501', NULL,
  'suspended tenants cannot execute operational writes'
);
SELECT lives_ok(
  $$SELECT public.assert_tenant_entitlement_operation_v1((SELECT organization_id FROM entitlement_fixture), 'billing')$$,
  'suspended tenants retain billing recovery operations'
);
RESET ROLE;
UPDATE organizations SET billing_status = 'active'
 WHERE id = (SELECT organization_id FROM entitlement_fixture);
DELETE FROM saas_subscriptions
 WHERE organization_id = (SELECT organization_id FROM entitlement_fixture);
SET LOCAL ROLE authenticated;
SELECT throws_ok(
  $$SELECT public.assert_tenant_entitlement_operation_v1((SELECT organization_id FROM entitlement_fixture), 'write')$$,
  '42501', NULL,
  'tenants without a subscription cannot execute operational writes'
);
SELECT lives_ok(
  $$SELECT public.assert_tenant_entitlement_operation_v1((SELECT organization_id FROM entitlement_fixture), 'recovery')$$,
  'tenants without a subscription retain recovery operations'
);
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
