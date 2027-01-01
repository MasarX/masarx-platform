-- pgTAP: BILL-01/BILL-10 operation standing, recovery allowlist, limits, and isolation.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL TIME ZONE 'UTC';
SELECT plan(82);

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
  AND has_function_privilege('service_role', 'public.record_usage_event_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.saas_operation_entitlement_v1(uuid,text,numeric)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.saas_operation_entitlement_v1(uuid,text,numeric)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.assert_saas_operation_entitlement_v1(uuid,text,numeric)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.assert_saas_operation_entitlement_v1(uuid,text,numeric)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.assert_saas_operation_entitlement_v1(uuid,text,numeric,timestamptz)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.saas_operation_entitlement_v1(uuid,text,numeric,text,timestamptz)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.record_usage_event_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.record_usage_event_v1(jsonb)', 'EXECUTE'),
  'SECURITY DEFINER billing helpers keep the service-only execute boundary');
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
             AND period = 'day' AND period_start = '2026-03-08'::date), 1::numeric,
  'counter upserts use the configured UTC period');
SELECT public.saas_count_usage_v1(
  '00000000-0000-4000-8000-00000000b101', 'shipments.created',
  '2026-03-08 23:59:30+00', 2);
SELECT is((SELECT quantity FROM public.saas_usage_counters
           WHERE organization_id = '00000000-0000-4000-8000-00000000b101'
             AND metric_key = 'shipments.created'
             AND period = 'day' AND period_start = '2026-03-08'::date), 3::numeric,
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
  'a task is permitted below the hard limit');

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
             AND period = 'day' AND period_start = (now() AT TIME ZONE 'UTC')::date), 1::numeric,
  'the shipment usage counter includes the new row exactly once');

SELECT * FROM public.upsert_settings_value_v1(
  'saas_entitlements_policy', 'tenant', '00000000-0000-4000-8000-00000000b101',
  '{"version":1,"enabled":true,"enforcement_mode":"log_only","limits":[{"metric_key":"tasks.completed","period":"month","max":1}]}',
  'pgtap:saas-operation-entitlement-guard', 1, 'pgtap soft limit');
INSERT INTO public.saas_usage_counters(organization_id, metric_key, period, period_start, quantity)
VALUES ('00000000-0000-4000-8000-00000000b101', 'tasks.completed', 'month', date_trunc('month', now() AT TIME ZONE 'UTC')::date, 1);
SELECT is(public.saas_operation_entitlement_v1('00000000-0000-4000-8000-00000000b101', 'tasks.completed', 1)->>'reason',
  'limit_reached', 'soft limit is visible');
SELECT lives_ok($$SELECT public.assert_saas_operation_entitlement_v1('00000000-0000-4000-8000-00000000b101', 'tasks.completed', 1)$$,
  'soft policy permits an over-limit task');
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
INSERT INTO public.saas_usage_counters(organization_id, metric_key, period, period_start, quantity)
VALUES ('00000000-0000-4000-8000-00000000b101', 'shipments.created', 'month', date_trunc('month', now() AT TIME ZONE 'UTC')::date, 9)
ON CONFLICT (organization_id, metric_key, period, period_start)
DO UPDATE SET quantity = EXCLUDED.quantity;
SELECT is((SELECT quantity FROM public.saas_usage_counters
           WHERE organization_id = '00000000-0000-4000-8000-00000000b101'
             AND metric_key = 'shipments.created'
             AND period = 'month' AND period_start = date_trunc('month', now() AT TIME ZONE 'UTC')::date), 9::numeric,
  'the exact-limit fixture starts at nine of ten shipments');
SELECT lives_ok($$INSERT INTO public.shipments(id, organization_id, client_id, tracking_number, service_type, status)
  VALUES ('00000000-0000-4000-8000-00000000b110', '00000000-0000-4000-8000-00000000b101',
          '00000000-0000-4000-8000-00000000b105', 'BILL-GUARD-EXACT-LIMIT', 'delivery', 'created')$$,
  'the shipment that reaches the exact limit is accepted');
SELECT lives_ok($$SELECT public.assert_plan_entitlement_v1(
  '00000000-0000-4000-8000-00000000b101', 'shipments.created', 0)$$,
  'post-meter validation accepts a committed counter exactly at the limit');
SELECT is((SELECT quantity FROM public.saas_usage_counters
           WHERE organization_id = '00000000-0000-4000-8000-00000000b101'
             AND metric_key = 'shipments.created'
             AND period = 'month' AND period_start = date_trunc('month', now() AT TIME ZONE 'UTC')::date), 10::numeric,
  'the exact-limit shipment is counted once after the write');
SELECT is((SELECT count(*)::numeric FROM public.usage_events
           WHERE organization_id = '00000000-0000-4000-8000-00000000b101'
             AND metric_key = 'shipments.created'), 2::numeric,
  'pre-existing and exact-limit shipment rows have one ledger event each');
SELECT throws_like($$INSERT INTO public.shipments(id, organization_id, client_id, tracking_number, service_type, status)
  VALUES
    ('00000000-0000-4000-8000-00000000b111', '00000000-0000-4000-8000-00000000b101', '00000000-0000-4000-8000-00000000b105', 'BILL-GUARD-BATCH-OVER-1', 'delivery', 'created'),
    ('00000000-0000-4000-8000-00000000b112', '00000000-0000-4000-8000-00000000b101', '00000000-0000-4000-8000-00000000b105', 'BILL-GUARD-BATCH-OVER-2', 'delivery', 'created')$$,
  'plan_limit:%', 'a batch beyond the limit is rejected atomically');
SELECT is((SELECT count(*)::numeric FROM public.shipments
           WHERE id IN ('00000000-0000-4000-8000-00000000b111', '00000000-0000-4000-8000-00000000b112')), 0::numeric,
  'no over-limit batch shipment is persisted');
SELECT is((SELECT quantity FROM public.saas_usage_counters
           WHERE organization_id = '00000000-0000-4000-8000-00000000b101'
             AND metric_key = 'shipments.created'
             AND period = 'month' AND period_start = date_trunc('month', now() AT TIME ZONE 'UTC')::date), 10::numeric,
  'the rejected batch does not change the usage counter');
SELECT is((SELECT count(*) FROM public.usage_events
           WHERE organization_id = '00000000-0000-4000-8000-00000000b101'
             AND metric_key = 'shipments.created'), 2::bigint,
  'the rejected batch rolls back its grouped ledger event');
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

-- The creation day, month and year are already full. Choose a different
-- solve month from the transaction clock within the pre-created partitions.
CREATE TEMP VIEW route_periods AS
SELECT '00000000-0000-4000-8000-00000000b101'::uuid AS org,
       date_trunc('year', now()) - interval '1 second' AS created,
       date_trunc('month', now()) + interval '1 month 1 second' AS solved;
SELECT * FROM public.upsert_settings_value_v1(
  'saas_entitlements_policy', 'tenant', '00000000-0000-4000-8000-00000000b101',
  '{"version":1,"enabled":true,"enforcement_mode":"hard_fail","limits":[
    {"metric_key":"routes.optimized","period":"day","max":2},
    {"metric_key":"routes.optimized","period":"month","max":2},
    {"metric_key":"routes.optimized","period":"year","max":2},
    {"metric_key":"api.requests","period":"day","max":1}]}',
  'pgtap:saas-operation-entitlement-guard', 1, 'route and direct event periods'
);
SELECT public.saas_count_usage_v1(org, 'routes.optimized', created, 2) FROM route_periods;
SELECT lives_ok($$INSERT INTO public.route_plans(id, organization_id, status, created_at, solved_at)
  SELECT '00000000-0000-4000-8000-00000000b120', org, 'solved', created, solved FROM route_periods$$,
  'a solved insert checks and bills the solve instant despite full creation windows');
SELECT is((SELECT occurred_at FROM public.usage_events
  WHERE subject_id = '00000000-0000-4000-8000-00000000b120' AND metric_key = 'routes.optimized'),
  (SELECT solved FROM route_periods), 'one inserted route produces one event at solved_at');
SELECT is((SELECT jsonb_object_agg(period, quantity)
  FROM public.saas_usage_counters CROSS JOIN route_periods
  WHERE organization_id = org AND metric_key = 'routes.optimized'
    AND period_start = date_trunc(period, solved)::date),
  '{"day":1,"month":1,"year":1}'::jsonb, 'one solve reaches each applicable UTC window once');

INSERT INTO public.route_plans(id, organization_id, status, created_at)
SELECT id, org, 'created', created FROM route_periods
CROSS JOIN (VALUES ('00000000-0000-4000-8000-00000000b121'::uuid),
                   ('00000000-0000-4000-8000-00000000b122'::uuid)) AS pending(id);
SELECT lives_ok($$UPDATE public.route_plans SET status = 'solved', solved_at = (SELECT solved FROM route_periods)
  WHERE id = '00000000-0000-4000-8000-00000000b121'$$, 'an update reaches the exact cap');
SELECT lives_ok($$UPDATE public.route_plans SET status = 'solved'
  WHERE id = '00000000-0000-4000-8000-00000000b121'$$, 'repeating solved status does not reserve again');
SELECT throws_ok($$INSERT INTO public.route_plans(id, organization_id, status, created_at, solved_at)
  SELECT '00000000-0000-4000-8000-00000000b123', org, 'solved', now(), solved FROM route_periods$$,
  'P0001', 'billing_entitlement_denied', 'a third solved insert is rejected');
SELECT throws_ok($$UPDATE public.route_plans SET status = 'solved', solved_at = (SELECT solved FROM route_periods)
  WHERE id = '00000000-0000-4000-8000-00000000b122'$$,
  'P0001', 'billing_entitlement_denied', 'a third solve transition is rejected');
SELECT ok(NOT EXISTS (SELECT FROM public.route_plans WHERE id = '00000000-0000-4000-8000-00000000b123')
  AND EXISTS (SELECT FROM public.route_plans WHERE id = '00000000-0000-4000-8000-00000000b122'
              AND status = 'created' AND solved_at IS NULL),
  'rejected solves leave the insert absent and the prior status intact');
SELECT ok((SELECT count(*) = 2 AND count(DISTINCT subject_id) = 2 AND sum(quantity) = 2
             AND bool_and(occurred_at = solved)
  FROM public.usage_events CROSS JOIN route_periods
  WHERE organization_id = org AND metric_key = 'routes.optimized'),
  'only the two accepted solves appear in the ledger, both at solved_at');
SELECT ok((SELECT count(*) = 6 AND bool_and(quantity = 2)
             AND count(*) FILTER (WHERE period_start = date_trunc(period, created)::date) = 3
             AND count(*) FILTER (WHERE period_start = date_trunc(period, solved)::date) = 3
  FROM public.saas_usage_counters CROSS JOIN route_periods
  WHERE organization_id = org AND metric_key = 'routes.optimized'),
  'all three solve windows stay at the exact cap and all three creation windows remain unchanged');

-- Keep the creation day full, but leave today's two slots open. The
-- fallback must agree in the BEFORE guard, the writer and the ledger.
SELECT * FROM public.upsert_settings_value_v1(
  'saas_entitlements_policy', 'tenant', '00000000-0000-4000-8000-00000000b101',
  '{"version":1,"enabled":true,"enforcement_mode":"hard_fail","limits":[
    {"metric_key":"routes.optimized","period":"day","max":2},
    {"metric_key":"api.requests","period":"day","max":1}]}',
  'pgtap:saas-operation-entitlement-guard', 1, 'fallback solve time'
);
INSERT INTO public.route_plans(id, organization_id, status, created_at)
SELECT '00000000-0000-4000-8000-00000000b124', org,
       'solved', created FROM route_periods;
INSERT INTO public.route_plans(id, organization_id, created_at)
SELECT '00000000-0000-4000-8000-00000000b125', org,
       created FROM route_periods;
UPDATE public.route_plans SET status = 'solved' WHERE id = '00000000-0000-4000-8000-00000000b125';
SELECT ok((SELECT count(*) = 2 AND bool_and(occurred_at = now()) FROM public.usage_events
  WHERE organization_id = '00000000-0000-4000-8000-00000000b101' AND metric_key = 'routes.optimized'
    AND subject_id IN ('00000000-0000-4000-8000-00000000b124','00000000-0000-4000-8000-00000000b125')),
  'insert and update both use the transaction instant when solved_at is absent');

-- Direct writes must apply the event's quota even if today's window is open.
CREATE TEMP VIEW direct_usage AS
SELECT jsonb_build_object('organization_id', org, 'metric_key', 'api.requests',
  'quantity', 1, 'unit', 'count', 'occurred_at', solved, 'idempotency_key', 'direct-a') AS event
FROM route_periods;
SELECT is((SELECT created FROM public.record_usage_event_v1((SELECT event FROM direct_usage))),
  TRUE, 'an event outside the current window reaches its own exact limit');
SELECT is((SELECT created FROM public.record_usage_event_v1((SELECT event FROM direct_usage))),
  FALSE, 'a retry at the limit reuses the prior event');
SELECT throws_ok($$SELECT * FROM public.record_usage_event_v1(
  (SELECT event || '{"idempotency_key":"direct-b"}'::jsonb FROM direct_usage))$$,
  'P0001', 'billing_entitlement_denied', 'a new event is denied in its full window even when today is empty');
SELECT ok(NOT EXISTS (SELECT FROM public.usage_event_dedupe WHERE idempotency_key = 'direct-b'
  AND organization_id = '00000000-0000-4000-8000-00000000b101')
  AND (SELECT count(*) = 1 AND sum(quantity) = 1 AND bool_and(occurred_at = solved)
       FROM public.usage_events CROSS JOIN route_periods WHERE organization_id = org AND metric_key = 'api.requests'),
  'denial rolls back the dedupe claim and leaves one event at the requested instant');

-- The task plan's monthly allowance is exhausted now, but not next month.
INSERT INTO public.task_types(id, organization_id, key, name)
SELECT '00000000-0000-4000-8000-00000000b130', org, 'billing_guard', 'Billing Guard' FROM route_periods;
INSERT INTO public.tasks(id, organization_id, task_type_id, status, priority)
SELECT '00000000-0000-4000-8000-00000000b131', org, '00000000-0000-4000-8000-00000000b130',
       'pending', 50 FROM route_periods;
SELECT lives_ok($$UPDATE public.tasks SET status = 'completed', completed_at = (SELECT solved FROM route_periods)
  WHERE id = '00000000-0000-4000-8000-00000000b131'$$, 'a task checks its own completion period');
SELECT is((SELECT occurred_at FROM public.usage_events
  WHERE subject_id = '00000000-0000-4000-8000-00000000b131' AND metric_key = 'tasks.completed'),
  (SELECT solved FROM route_periods), 'the task ledger uses the completion instant exactly once');

-- A contactless signature can first link to a task and later to its shipment action.
CREATE TEMP TABLE proof AS
SELECT org, gen_random_uuid() AS asset, gen_random_uuid() AS attachment, gen_random_uuid() AS action,
       '00000000-0000-4000-8000-00000000b102'::uuid AS peer, gen_random_uuid() AS peer_asset,
       '00000000-0000-4000-8000-00000000b131'::uuid AS task, '00000000-0000-4000-8000-00000000b106'::uuid AS shipment
FROM route_periods;
SELECT * FROM public.upsert_settings_value_v1(
  'saas_entitlements_policy', 'tenant', '00000000-0000-4000-8000-00000000b101',
  '{"version":1,"enabled":true,"enforcement_mode":"hard_fail","limits":[{"metric_key":"pod.artifacts.stored","period":"day","max":1}]}',
  'pgtap:saas-operation-entitlement-guard', 1, 'one proof per day');
INSERT INTO public.artifacts(id, organization_id, storage_bucket, storage_key, created_at)
SELECT asset, org, 'fieldops-evidence', 'proof-a', now() - interval '1 day' FROM proof;
SELECT is((SELECT count(*) FROM public.usage_events CROSS JOIN proof
  WHERE organization_id = org AND metric_key = 'pod.artifacts.stored'), 0::bigint, 'registration alone is not proof');
INSERT INTO public.artifact_links(organization_id, artifact_id, resource_type, resource_id, relation_type)
SELECT org, asset, 'task', task, 'pod' FROM proof;
SELECT is((SELECT subject_id FROM public.usage_events CROSS JOIN proof WHERE organization_id = org
  AND metric_key = 'pod.artifacts.stored' AND subject_type = 'artifacts' AND occurred_at = now()),
  (SELECT asset FROM proof), 'first POD link bills the existing artifact at link time');
SELECT lives_ok($$INSERT INTO public.artifact_links(organization_id, artifact_id, resource_type, resource_id, relation_type)
  SELECT org, asset, 'shipment_action', action, 'pod' FROM proof UNION ALL
  SELECT org, asset, 'task', task, 'pod' FROM proof WHERE TRUE ON CONFLICT DO NOTHING$$,
  'another POD link and a conflict retry succeed at the cap');
SELECT lives_ok($$INSERT INTO public.artifacts(id, organization_id, storage_bucket, storage_key, source_system)
  SELECT gen_random_uuid(), org, 'support-case-files', 'case-file', 'support-case-files' FROM proof UNION ALL
  SELECT attachment, org, 'shipment-files', 'attachment', 'shipment_update_attachment' FROM proof$$,
  'support files and shipment attachments remain writable at the POD cap');
INSERT INTO public.artifact_links(organization_id, artifact_id, resource_type, resource_id, relation_type)
SELECT org, attachment, 'shipment', shipment, 'evidence' FROM proof;
SELECT throws_ok($$INSERT INTO public.artifact_links(organization_id, artifact_id, resource_type, resource_id, relation_type)
  SELECT org, attachment, 'shipment_action', action, 'pod' FROM proof$$,
  'P0001', 'billing_entitlement_denied', 'a new proof cannot exceed quota');
SELECT throws_ok($$UPDATE public.artifact_links SET relation_type = 'pod' FROM proof WHERE artifact_id = attachment$$,
  'P0001', 'billing_entitlement_denied', 'changing a relationship to POD also enforces quota');
SELECT throws_ok($$INSERT INTO public.artifact_links(organization_id, artifact_id, resource_type, resource_id, relation_type)
  SELECT peer, asset, 'task', task, 'pod' FROM proof$$,
  '23514', 'billing_meter_invalid_scope', 'another tenant cannot claim the same artifact');
SELECT ok((SELECT count(*) = 1 AND sum(quantity) = 1 AND bool_and(idempotency_key = 'billing:pod.artifacts.stored:' || asset)
  FROM public.usage_events CROSS JOIN proof WHERE metric_key = 'pod.artifacts.stored' AND organization_id = org)
  AND (SELECT quantity = 1 FROM public.saas_usage_counters CROSS JOIN proof WHERE organization_id = org
       AND metric_key = 'pod.artifacts.stored' AND period = 'day' AND period_start = current_date)
  AND (SELECT count(*) = 2 FROM public.artifact_links CROSS JOIN proof WHERE artifact_id = asset AND relation_type = 'pod')
  AND (SELECT count(*) = 1 AND bool_and(relation_type = 'evidence') FROM public.artifact_links CROSS JOIN proof WHERE artifact_id = attachment)
  AND NOT EXISTS (SELECT FROM public.usage_event_dedupe CROSS JOIN proof WHERE idempotency_key = 'billing:pod.artifacts.stored:' || attachment),
  'only one artifact is charged and denied writes leave the original evidence link and no claim');
INSERT INTO public.artifacts(id, organization_id, storage_bucket, storage_key)
SELECT peer_asset, peer, 'fieldops-evidence', 'proof-a' FROM proof;
INSERT INTO public.artifact_links(organization_id, artifact_id, resource_type, resource_id, relation_type, created_at)
SELECT peer, peer_asset, 'shipment_action', gen_random_uuid(), 'evidence', now() - interval '1 day' FROM proof;
UPDATE public.artifact_links SET relation_type = 'pod' FROM proof WHERE artifact_id = peer_asset;
SELECT is((SELECT subject_id FROM public.usage_events CROSS JOIN proof WHERE organization_id = peer
  AND metric_key = 'pod.artifacts.stored' AND occurred_at = now()), (SELECT peer_asset FROM proof),
  'promoting older evidence bills the other tenant at promotion time despite the shared storage key');

-- Reuse one id across both sources and tenants. Keep capture and billing
-- on different UTC days within the current month's source partitions.
CREATE TEMP TABLE captures AS
SELECT '00000000-0000-4000-8000-00000000b150'::uuid AS id, org, n,
       date_trunc('month', now()) + interval '2 days' + n * interval '1 microsecond' AS captured,
       date_trunc('month', now()) + interval '3 days' AS billed
FROM (VALUES ('00000000-0000-4000-8000-00000000b101'::uuid, 0),
             ('00000000-0000-4000-8000-00000000b101'::uuid, 1),
             ('00000000-0000-4000-8000-00000000b102'::uuid, 0)) AS fixture(org, n);
SELECT * FROM public.upsert_settings_value_v1(
  'saas_entitlements_policy', 'tenant', '00000000-0000-4000-8000-00000000b101',
  '{"version":1,"enabled":true,"enforcement_mode":"hard_fail","limits":[
    {"metric_key":"scan_events.ingested","period":"day","max":2},
    {"metric_key":"location_pings.ingested","period":"day","max":2}]}',
  'pgtap:saas-operation-entitlement-guard', 1, 'capture identity at the daily limit');
INSERT INTO public.scan_events(id, organization_id, scan_type, barcode, captured_at, created_at)
SELECT id, org, 'pickup', 'BILL-SCAN', captured, billed FROM captures;
INSERT INTO public.location_pings(id, organization_id, coordinates, captured_at, created_at)
SELECT id, org, 'SRID=4326;POINT(1 1)'::geography, captured, billed FROM captures;

-- Reinsert the first synthetic row so the AFTER trigger actually runs on
-- replay. A skipped ON CONFLICT candidate alone would never test its key.
DELETE FROM public.scan_events s USING captures c
WHERE c.n = 0 AND (s.id, s.organization_id, s.captured_at) = (c.id, c.org, c.captured);
DELETE FROM public.location_pings p USING captures c
WHERE c.n = 0 AND (p.id, p.organization_id, p.captured_at) = (c.id, c.org, c.captured);
SET LOCAL TIME ZONE 'Asia/Riyadh';
SELECT lives_ok($$INSERT INTO public.scan_events(id, organization_id, scan_type, barcode, captured_at, created_at)
  SELECT id, org, 'pickup', 'BILL-SCAN', captured, billed + interval '1 second' FROM captures WHERE n = 0$$,
  'the same scan instant replays across time zones at the exact limit');
SELECT lives_ok($$INSERT INTO public.location_pings(id, organization_id, coordinates, captured_at, created_at)
  SELECT id, org, 'SRID=4326;POINT(1 1)'::geography, captured, billed + interval '1 second' FROM captures WHERE n = 0$$,
  'the same ping instant replays across time zones at the exact limit');
SET LOCAL TIME ZONE 'UTC';
SELECT throws_ok($$INSERT INTO public.scan_events(id, organization_id, scan_type, barcode, captured_at, created_at)
  SELECT id, org, 'pickup', 'BILL-SCAN', captured + interval '1 microsecond', billed FROM captures WHERE n = 1$$,
  'P0001', 'billing_entitlement_denied', 'a third distinct scan exceeds the daily limit');
SELECT throws_ok($$INSERT INTO public.location_pings(id, organization_id, coordinates, captured_at, created_at)
  SELECT id, org, 'SRID=4326;POINT(1 1)'::geography, captured + interval '1 microsecond', billed FROM captures WHERE n = 1$$,
  'P0001', 'billing_entitlement_denied', 'a third distinct ping exceeds the daily limit');
SELECT results_eq(
  $$SELECT organization_id, metric_key, count(*), count(DISTINCT idempotency_key), sum(quantity), min(occurred_at), max(occurred_at)
    FROM public.usage_events WHERE subject_id = (SELECT id FROM captures LIMIT 1)
    GROUP BY 1, 2 ORDER BY 1, 2$$,
  $$SELECT org, metric, count(*), count(*), count(*)::numeric, min(billed), max(billed)
    FROM captures CROSS JOIN (VALUES ('scan_events.ingested'), ('location_pings.ingested')) AS m(metric)
    GROUP BY 1, 2 ORDER BY 1, 2$$,
  'each tenant has one charge per capture microsecond and source, billed at original creation time');
SELECT is((SELECT jsonb_object_agg(metric_key, quantity) FROM public.saas_usage_counters
  WHERE organization_id = '00000000-0000-4000-8000-00000000b101' AND period = 'day'
    AND period_start = (SELECT billed::date FROM captures LIMIT 1)
    AND metric_key IN ('scan_events.ingested', 'location_pings.ingested')),
  '{"scan_events.ingested":2,"location_pings.ingested":2}'::jsonb,
  'both daily counters stay at two after replays and denials');
SELECT is((SELECT count(*) FROM public.usage_event_dedupe d JOIN (SELECT DISTINCT id, org FROM captures) c
  ON d.organization_id = c.org AND d.idempotency_key LIKE 'billing:%:' || c.id || ':%'),
  6::bigint, 'denials leave no dedupe claims and the second tenant owns its two keys');
SELECT results_eq(
  $$SELECT organization_id, captured_at FROM public.scan_events WHERE id = (SELECT id FROM captures LIMIT 1)
    UNION ALL SELECT organization_id, captured_at FROM public.location_pings WHERE id = (SELECT id FROM captures LIMIT 1)
    ORDER BY 1, 2$$,
  $$SELECT org, captured FROM captures CROSS JOIN generate_series(1, 2) ORDER BY 1, 2$$,
  'only the accepted captures remain in both sources');

-- Caller scope cannot be selected through the API, even by a second tenant
-- while the first is suspended.
INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
VALUES ('00000000-0000-4000-8000-00000000b140', '00000000-0000-4000-8000-00000000b102',
        'billing-guard-b@example.test', 'Billing Guard B', 'ops_admin', 'active', 'tenant');
UPDATE public.saas_subscriptions SET status = 'suspended'
WHERE organization_id = '00000000-0000-4000-8000-00000000b101';
SELECT throws_ok($$INSERT INTO public.artifacts(organization_id, storage_bucket, storage_key)
  SELECT org, 'support-case-files', 'suspended' FROM proof$$,
  'P0001', 'billing_entitlement_denied', 'generic artifact writes still require good standing');
SELECT throws_ok($$INSERT INTO public.artifact_links(organization_id, artifact_id, resource_type, resource_id, relation_type)
  SELECT org, asset, 'task', task, 'pod' FROM proof WHERE TRUE ON CONFLICT DO NOTHING$$,
  'P0001', 'billing_entitlement_denied', 'POD retries cannot bypass suspension');
SELECT throws_ok($$INSERT INTO public.scan_events(id, organization_id, scan_type, barcode, captured_at, created_at)
  SELECT id, org, 'pickup', 'BILL-SCAN', captured, billed FROM captures WHERE n = 1 ON CONFLICT DO NOTHING$$,
  'P0001', 'billing_entitlement_denied', 'suspended scan ingestion fails before conflict handling');
SELECT throws_ok($$INSERT INTO public.location_pings(id, organization_id, coordinates, captured_at, created_at)
  SELECT id, org, 'SRID=4326;POINT(1 1)'::geography, captured, billed FROM captures WHERE n = 1 ON CONFLICT DO NOTHING$$,
  'P0001', 'billing_entitlement_denied', 'suspended ping ingestion fails before conflict handling');
SELECT set_config('request.jwt.claim.sub', '', true);
SELECT set_config('request.jwt.claims', '{}', true);
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.check_my_operation_entitlement_v1('routes.optimized')$$,
  '42501', 'billing_entitlement_auth_required', 'an authenticated role without an active session is denied');
SELECT set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000b140', true);
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-00000000b140","role":"authenticated"}', true);
SELECT is(api.check_my_operation_entitlement_v1('routes.optimized'),
  '{"operation_key":"routes.optimized","allowed":true,"reason":"no_subscription",
    "code":"billing_entitlement_allowed","standing":"none"}'::jsonb,
  'the authenticated response exposes only the caller organization decision');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
