-- pgTAP: BILL-01/BILL-10 operation standing, recovery allowlist, limits, and isolation.
BEGIN;
SET search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(45);

DO $fixture$
DECLARE
  a UUID := '00000000-0000-4000-8000-00000000b101';
  b UUID := '00000000-0000-4000-8000-00000000b102';
  p UUID := '00000000-0000-4000-8000-00000000b103';
  v UUID := '00000000-0000-4000-8000-00000000b104';
  c UUID := '00000000-0000-4000-8000-00000000b105';
BEGIN
  INSERT INTO public.organizations(id, name, slug, billing_status)
  VALUES (a, 'Billing Guard A', 'billing-guard-a', 'active'), (b, 'Billing Guard B', 'billing-guard-b', 'active')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.saas_plans(id, plan_key, name_en, name_ar, status, is_public)
  VALUES (p, 'billing_guard', 'Billing Guard', 'حارس الفوترة', 'active', TRUE)
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.saas_plan_versions(id, plan_id, version, entitlements, published_at)
  VALUES (v, p, 1, jsonb_build_object('tasks.completed', 1, 'shipments.created', 10), now())
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.clients(id, organization_id, name, slug)
  VALUES (c, a, 'Billing Guard Client', 'billing-guard-client')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.saas_subscriptions(
    organization_id, plan_version_id, status, billing_interval, period_anchor,
    current_period_start, current_period_end
  ) VALUES (a, v, 'active', 'month', now(), date_trunc('month', now()), date_trunc('month', now()) + interval '1 month')
  ON CONFLICT (organization_id) DO UPDATE SET plan_version_id = EXCLUDED.plan_version_id, status = EXCLUDED.status;
  PERFORM public.upsert_settings_value_v1(
    'saas_entitlements_policy', 'tenant', a,
    '{"version":1,"enabled":true,"enforcement_mode":"log_only","limits":[{"metric_key":"tasks.completed","period":"month","max":1}]}'::jsonb,
    'pgtap:saas-operation-entitlement-guard', 1, 'pgtap billing guard'
  );
END;
$fixture$;

SELECT ok(EXISTS (
  SELECT 1
  FROM pg_trigger t
  JOIN pg_proc p ON p.oid = t.tgfoid
  WHERE t.tgrelid = 'public.shipments'::regclass
    AND t.tgname = 'saas_guard_shipments_created_before_v1'
    AND p.oid = 'public.saas_guard_operation_row_v1()'::regprocedure
    AND t.tgenabled = 'O'
), 'shipment writes use the centralized BEFORE standing guard');
SELECT ok(EXISTS (
  SELECT 1
  FROM pg_trigger t
  JOIN pg_proc p ON p.oid = t.tgfoid
  WHERE t.tgrelid = 'public.shipments'::regclass
    AND t.tgname = 'saas_meter_shipments'
    AND p.oid = 'public.saas_meter_shipments_v1()'::regprocedure
    AND t.tgenabled = 'O'
), 'shipment usage is metered by one statement-level trigger');
SELECT ok(
  has_function_privilege('service_role', 'public.saas_operation_entitlement_v1(uuid,text,numeric)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.assert_saas_operation_entitlement_v1(uuid,text,numeric)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.assert_saas_operation_entitlement_post_meter_v1(uuid,text)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.record_usage_event_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.saas_operation_entitlement_v1(uuid,text,numeric)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.saas_operation_entitlement_v1(uuid,text,numeric)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.assert_saas_operation_entitlement_v1(uuid,text,numeric)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.assert_saas_operation_entitlement_v1(uuid,text,numeric)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.assert_saas_operation_entitlement_post_meter_v1(uuid,text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.assert_saas_operation_entitlement_post_meter_v1(uuid,text)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.assert_saas_operation_entitlement_v1(uuid,text,numeric,timestamptz)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.record_usage_event_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.record_usage_event_v1(jsonb)', 'EXECUTE'),
  'SECURITY DEFINER billing helpers keep the service-only execute boundary');
SELECT ok(EXISTS (
  SELECT 1
  FROM pg_constraint
  WHERE conrelid = 'public.saas_usage_counters'::regclass
    AND conname = 'saas_usage_counters_org_metric_period_key'
    AND contype = 'u'
), 'usage counters have one unique tenant, metric, and period row');
SELECT ok(position('SKIP LOCKED' IN upper(pg_get_functiondef(
  'public.saas_count_usage_v1(uuid,text,timestamptz,numeric)'::regprocedure))) = 0
  AND position('ON CONFLICT (organization_id, metric_key, period_start)' IN
    pg_get_functiondef('public.saas_count_usage_v1(uuid,text,timestamptz,numeric)'::regprocedure)) > 0,
  'counter writes use an atomic upsert instead of an unlocked row search');
SELECT ok(position('pg_advisory_xact_lock' IN pg_get_functiondef(
  'public.check_plan_entitlement_v1(uuid,text,numeric)'::regprocedure)) > 0,
  'quota checks serialize concurrent reservations for one tenant and metric');
SELECT ok(position('assert_saas_operation_entitlement_post_meter_v1' IN pg_get_functiondef(
  'public.saas_meter_shipments_v1()'::regprocedure)) > 0,
  'shipment trigger uses the explicit post-meter validation phase');
SELECT ok(position('assert_saas_operation_entitlement_v1' IN pg_get_functiondef(
  'public.record_usage_event_v1(jsonb)'::regprocedure)) > 0,
  'usage events check entitlements at their occurred_at instant');
SELECT is(public.saas_operation_entitlement_v1(
  '00000000-0000-4000-8000-00000000b101', 'shipments.created', 0)->>'reason',
  'invalid_request', 'pre-write checks cannot use zero quantity to bypass reservation');
SELECT lives_ok($$SELECT public.upsert_settings_value_v1(
  'saas_entitlements_policy', 'tenant',
  '00000000-0000-4000-8000-00000000b101',
  '{"version":1,"enabled":true,"enforcement_mode":"hard_fail","limits":[{"metric_key":"shipments.created","period":"day","max":100}]}',
  'pgtap:saas-operation-entitlement-guard', 1, 'pgtap day period')$$,
  'tenant policy accepts a period-aware daily shipment limit');
SELECT public.saas_count_usage_v1(
  '00000000-0000-4000-8000-00000000b101', 'shipments.created',
  '2026-03-08 23:59:00+00', 1);
SELECT is((SELECT quantity FROM public.saas_usage_counters
           WHERE organization_id = '00000000-0000-4000-8000-00000000b101'
             AND metric_key = 'shipments.created'
             AND period_start = '2026-03-08'::date), 1::numeric,
  'counter upserts use the configured UTC period');
SELECT public.saas_count_usage_v1(
  '00000000-0000-4000-8000-00000000b101', 'shipments.created',
  '2026-03-08 23:59:30+00', 2);
SELECT is((SELECT quantity FROM public.saas_usage_counters
           WHERE organization_id = '00000000-0000-4000-8000-00000000b101'
             AND metric_key = 'shipments.created'
             AND period_start = '2026-03-08'::date), 3::numeric,
  'repeated counter increments remain exact on the unique key');
SELECT is((public.check_plan_entitlement_v1(
  '00000000-0000-4000-8000-00000000b101', 'shipments.created', 0,
  '2026-03-08 23:59:30+00') ->> 'used'), '3',
  'delayed entitlement checks use the supplied occurred_at period');

SELECT ok((public.saas_operation_entitlement_v1('00000000-0000-4000-8000-00000000b101', 'tasks.completed', 1)->>'allowed')::boolean,
  'healthy tenant is allowed within its limit');
SELECT is(public.saas_operation_entitlement_v1('00000000-0000-4000-8000-00000000b101', 'tasks.completed', 1)->>'reason',
  'within_limit', 'healthy limit check is within limit');
SELECT lives_ok($$SELECT public.assert_saas_operation_entitlement_v1('00000000-0000-4000-8000-00000000b101', 'tasks.completed', 1)$$,
  'soft policy reports limits without blocking');

INSERT INTO public.shipments(id, organization_id, client_id, tracking_number, service_type, status)
VALUES ('00000000-0000-4000-8000-00000000b106', '00000000-0000-4000-8000-00000000b101',
        '00000000-0000-4000-8000-00000000b105', 'BILL-GUARD-HEALTHY', 'delivery', 'created');
SELECT ok(EXISTS (
  SELECT 1 FROM public.shipments
  WHERE id = '00000000-0000-4000-8000-00000000b106'
), 'healthy shipment write crosses the guarded trigger boundary');
SELECT is((SELECT count(*)::numeric FROM public.usage_events
           WHERE organization_id = '00000000-0000-4000-8000-00000000b101'
             AND metric_key = 'shipments.created'), 1::numeric,
  'a new shipment creates exactly one shipment usage event');
SELECT is((SELECT quantity FROM public.saas_usage_counters
           WHERE organization_id = '00000000-0000-4000-8000-00000000b101'
             AND metric_key = 'shipments.created'
             AND period_start = date_trunc('month', now() AT TIME ZONE 'UTC')::date), 1::numeric,
  'the shipment usage counter includes the new row exactly once');

INSERT INTO public.saas_usage_counters(organization_id, metric_key, period_start, quantity)
VALUES ('00000000-0000-4000-8000-00000000b101', 'tasks.completed', date_trunc('month', now() AT TIME ZONE 'UTC')::date, 1);
SELECT is(public.saas_operation_entitlement_v1('00000000-0000-4000-8000-00000000b101', 'tasks.completed', 1)->>'reason',
  'limit_reached', 'soft limit is visible');
SELECT lives_ok($$SELECT public.upsert_settings_value_v1('saas_entitlements_policy','tenant','00000000-0000-4000-8000-00000000b101', '{"version":1,"enabled":true,"enforcement_mode":"hard_fail","limits":[{"metric_key":"tasks.completed","period":"month","max":1}]}', 'pgtap:saas-operation-entitlement-guard', 1, 'pgtap hard limit')$$,
  'hard policy can be enabled for one tenant');
SELECT throws_ok($$SELECT public.assert_saas_operation_entitlement_v1('00000000-0000-4000-8000-00000000b101', 'tasks.completed', 1)$$,
  'P0001', 'billing_entitlement_denied', 'hard limit denies the operation');

UPDATE public.saas_subscriptions SET status = 'past_due' WHERE organization_id = '00000000-0000-4000-8000-00000000b101';
SELECT is(public.saas_operation_entitlement_v1('00000000-0000-4000-8000-00000000b101', 'tasks.completed', 1)->>'code',
  'billing_entitlement_standing_denied', 'past_due blocks operational writes');
SELECT is(public.saas_operation_entitlement_v1('00000000-0000-4000-8000-00000000b101', 'billing.invoice.report_payment', 1)->>'code',
  'billing_recovery_allowed', 'past_due permits the explicit recovery allowlist');
INSERT INTO public.saas_billing_profiles(organization_id, legal_name, billing_email)
VALUES ('00000000-0000-4000-8000-00000000b101', 'Billing Guard A', 'billing-guard-a@example.test');
SELECT ok(EXISTS (
  SELECT 1 FROM public.saas_billing_profiles
  WHERE organization_id = '00000000-0000-4000-8000-00000000b101'
), 'past_due allowlisted billing write crosses its guarded boundary');
UPDATE public.saas_subscriptions SET status = 'active'
WHERE organization_id = '00000000-0000-4000-8000-00000000b101';
SELECT lives_ok($$SELECT public.upsert_settings_value_v1(
  'saas_entitlements_policy', 'tenant',
  '00000000-0000-4000-8000-00000000b101',
  '{"version":1,"enabled":true,"enforcement_mode":"hard_fail","limits":[{"metric_key":"shipments.created","period":"month","max":10}]}',
  'pgtap:saas-operation-entitlement-guard', 1, 'pgtap exact monthly limit')$$,
  'exact-limit fixture switches shipment enforcement to the monthly period');
INSERT INTO public.saas_usage_counters(organization_id, metric_key, period_start, quantity)
VALUES ('00000000-0000-4000-8000-00000000b101', 'shipments.created', date_trunc('month', now() AT TIME ZONE 'UTC')::date, 9)
ON CONFLICT (organization_id, metric_key, period_start)
DO UPDATE SET quantity = EXCLUDED.quantity;
SELECT is((SELECT quantity FROM public.saas_usage_counters
           WHERE organization_id = '00000000-0000-4000-8000-00000000b101'
             AND metric_key = 'shipments.created'
             AND period_start = date_trunc('month', now() AT TIME ZONE 'UTC')::date), 9::numeric,
  'the exact-limit fixture starts at nine of ten shipments');
SELECT lives_ok($$INSERT INTO public.shipments(id, organization_id, client_id, tracking_number, service_type, status)
  VALUES ('00000000-0000-4000-8000-00000000b110', '00000000-0000-4000-8000-00000000b101',
          '00000000-0000-4000-8000-00000000b105', 'BILL-GUARD-EXACT-LIMIT', 'delivery', 'created')$$,
  'the shipment that reaches the exact limit is accepted');
SELECT lives_ok($$SELECT public.assert_saas_operation_entitlement_post_meter_v1(
  '00000000-0000-4000-8000-00000000b101', 'shipments.created')$$,
  'post-meter validation accepts a committed counter exactly at the limit');
SELECT is((SELECT quantity FROM public.saas_usage_counters
           WHERE organization_id = '00000000-0000-4000-8000-00000000b101'
             AND metric_key = 'shipments.created'
             AND period_start = date_trunc('month', now() AT TIME ZONE 'UTC')::date), 10::numeric,
  'the exact-limit shipment is counted once after the write');
SELECT is((SELECT count(*)::numeric FROM public.usage_events
           WHERE organization_id = '00000000-0000-4000-8000-00000000b101'
             AND metric_key = 'shipments.created'), 2::numeric,
  'pre-existing and exact-limit shipment rows have one ledger event each');
SELECT throws_ok($$INSERT INTO public.shipments(id, organization_id, client_id, tracking_number, service_type, status)
  VALUES
    ('00000000-0000-4000-8000-00000000b111', '00000000-0000-4000-8000-00000000b101', '00000000-0000-4000-8000-00000000b105', 'BILL-GUARD-BATCH-OVER-1', 'delivery', 'created'),
    ('00000000-0000-4000-8000-00000000b112', '00000000-0000-4000-8000-00000000b101', '00000000-0000-4000-8000-00000000b105', 'BILL-GUARD-BATCH-OVER-2', 'delivery', 'created')$$,
  'P0001', 'billing_entitlement_denied', 'a batch beyond the limit is rejected atomically');
SELECT is((SELECT count(*)::numeric FROM public.shipments
           WHERE id IN ('00000000-0000-4000-8000-00000000b111', '00000000-0000-4000-8000-00000000b112')), 0::numeric,
  'no over-limit batch shipment is persisted');
SELECT is((SELECT quantity FROM public.saas_usage_counters
           WHERE organization_id = '00000000-0000-4000-8000-00000000b101'
             AND metric_key = 'shipments.created'
             AND period_start = date_trunc('month', now() AT TIME ZONE 'UTC')::date), 10::numeric,
  'the rejected batch does not change the usage counter');
UPDATE public.saas_subscriptions SET status = 'past_due'
WHERE organization_id = '00000000-0000-4000-8000-00000000b101';
SELECT throws_ok($$INSERT INTO public.shipments(id, organization_id, client_id, tracking_number, service_type, status)
  VALUES ('00000000-0000-4000-8000-00000000b107', '00000000-0000-4000-8000-00000000b101',
          '00000000-0000-4000-8000-00000000b105', 'BILL-GUARD-PAST-DUE', 'delivery', 'created')$$,
  'P0001', 'billing_entitlement_denied', 'past_due non-allowlisted shipment write is denied at the trigger boundary');
SELECT ok(NOT EXISTS (
  SELECT 1 FROM public.shipments
  WHERE id = '00000000-0000-4000-8000-00000000b107'
), 'past_due denied shipment is not persisted');

UPDATE public.saas_subscriptions SET status = 'suspended' WHERE organization_id = '00000000-0000-4000-8000-00000000b101';
SELECT is(public.saas_operation_entitlement_v1('00000000-0000-4000-8000-00000000b101', 'billing.invoice.report_payment', 1)->>'code',
  'billing_recovery_allowed', 'suspended permits only recovery operations');
SELECT is(public.saas_operation_entitlement_v1('00000000-0000-4000-8000-00000000b101', 'scan_events.ingested', 1)->>'code',
  'billing_entitlement_standing_denied', 'suspended denies scan ingestion');
SELECT throws_ok($$INSERT INTO public.shipments(id, organization_id, client_id, tracking_number, service_type, status)
  VALUES ('00000000-0000-4000-8000-00000000b108', '00000000-0000-4000-8000-00000000b101',
          '00000000-0000-4000-8000-00000000b105', 'BILL-GUARD-SUSPENDED', 'delivery', 'created')$$,
  'P0001', 'billing_entitlement_denied', 'suspended shipment write is denied at the trigger boundary');

SELECT is(public.saas_operation_entitlement_v1('00000000-0000-4000-8000-00000000b101', 'not.a.real.operation', 1)->>'code',
  'billing_entitlement_unknown_operation', 'unknown operations fail closed');
SELECT throws_ok($$SELECT public.assert_saas_operation_entitlement_v1('00000000-0000-4000-8000-00000000b101', 'not.a.real.operation', 1)$$,
  '22023', 'billing_entitlement_unknown_operation', 'unknown operation assertion is bilingual-safe and stable');
UPDATE public.saas_subscriptions SET status = 'active' WHERE organization_id = '00000000-0000-4000-8000-00000000b101';
CREATE TRIGGER pgtap_unknown_operation_before_shipments
  BEFORE INSERT ON public.shipments FOR EACH ROW
  EXECUTE FUNCTION public.saas_guard_operation_row_v1('not.a.real.operation');
SELECT throws_ok($$INSERT INTO public.shipments(id, organization_id, client_id, tracking_number, service_type, status)
  VALUES ('00000000-0000-4000-8000-00000000b109', '00000000-0000-4000-8000-00000000b101',
          '00000000-0000-4000-8000-00000000b105', 'BILL-GUARD-UNKNOWN', 'delivery', 'created')$$,
  '22023', 'billing_entitlement_unknown_operation', 'unknown operation fails closed at a write trigger boundary');
DROP TRIGGER pgtap_unknown_operation_before_shipments ON public.shipments;

SELECT is(public.saas_operation_entitlement_v1('00000000-0000-4000-8000-00000000b102', 'tasks.completed', 1)->>'reason',
  'no_subscription', 'organization isolation does not inherit another tenant subscription');
SELECT ok(NOT ((public.saas_operation_entitlement_v1(NULL, 'tasks.completed', 1)->>'allowed')::boolean),
  'missing organization fails closed');
SELECT ok(NOT ((public.saas_operation_entitlement_v1('00000000-0000-4000-8000-00000000b101', NULL, 1)->>'allowed')::boolean),
  'missing operation fails closed');

SELECT * FROM finish();
ROLLBACK;
