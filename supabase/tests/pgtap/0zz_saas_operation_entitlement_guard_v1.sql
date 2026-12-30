-- pgTAP: BILL-01/BILL-10 operation standing, recovery allowlist, limits, and isolation.
BEGIN;
SET search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(21);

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
