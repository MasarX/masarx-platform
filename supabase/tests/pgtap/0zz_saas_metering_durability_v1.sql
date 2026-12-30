-- pgTAP: BILL-03, BILL-04, BILL-05 metering durability and quota periods.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(29);

CREATE TEMP TABLE billing_fixture (org_id UUID PRIMARY KEY, plan_version_id UUID);
INSERT INTO public.organizations (id, name, slug)
VALUES
  ('00000000-0000-4000-8000-5aa500003001', 'Metering Durability A', 'metering-durability-a'),
  ('00000000-0000-4000-8000-5aa500003002', 'Metering Durability B', 'metering-durability-b');
INSERT INTO public.clients (id, organization_id, name, slug, status)
VALUES
  ('00000000-0000-4000-8000-5aa500003021', '00000000-0000-4000-8000-5aa500003001', 'Metering Client A', 'metering-client-a', 'active'),
  ('00000000-0000-4000-8000-5aa500003022', '00000000-0000-4000-8000-5aa500003002', 'Metering Client B', 'metering-client-b', 'active');

SELECT ok(
  EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.saas_usage_counters'::regclass
      AND conname = 'saas_usage_counters_org_metric_period_key'
      AND contype = 'u'
  ),
  'usage counters have a unique organization/metric/period key'
);

SELECT ok(
  position('ON CONFLICT (organization_id, metric_key, period_start)' IN
    pg_get_functiondef('public.saas_count_usage_v1(uuid,text,timestamptz,numeric)'::regprocedure)) > 0,
  'usage counter writer uses an atomic ON CONFLICT upsert'
);

WITH internal_definers(signature) AS (
  SELECT unnest(ARRAY[
    'public.saas_entitlement_period_start_v1(timestamptz,text)',
    'public.saas_entitlement_usage_v1(uuid,text,text,timestamptz)',
    'public.saas_entitlement_usage_v1(uuid,text)',
    'public.check_plan_entitlement_v1(uuid,text,numeric,timestamptz)',
    'public.check_plan_entitlement_v1(uuid,text,numeric)',
    'public.assert_plan_entitlement_v1(uuid,text,numeric)',
    'public.saas_count_usage_v1(uuid,text,timestamptz,numeric)',
    'public.saas_meter_shipments_v1()'
  ]::text[])
)
SELECT is(
  (SELECT count(*) FROM internal_definers
   WHERE has_function_privilege('anon', signature, 'EXECUTE')
      OR has_function_privilege('authenticated', signature, 'EXECUTE')),
  0::bigint,
  'new metering SECURITY DEFINER functions have no anon or authenticated EXECUTE grant'
);
WITH internal_definers(signature) AS (
  SELECT unnest(ARRAY[
    'public.saas_entitlement_period_start_v1(timestamptz,text)',
    'public.saas_entitlement_usage_v1(uuid,text,text,timestamptz)',
    'public.saas_entitlement_usage_v1(uuid,text)',
    'public.check_plan_entitlement_v1(uuid,text,numeric,timestamptz)',
    'public.check_plan_entitlement_v1(uuid,text,numeric)',
    'public.assert_plan_entitlement_v1(uuid,text,numeric)',
    'public.saas_count_usage_v1(uuid,text,timestamptz,numeric)',
    'public.saas_meter_shipments_v1()'
  ]::text[])
)
SELECT is(
  (SELECT count(*) FROM internal_definers
   WHERE has_function_privilege('service_role', signature, 'EXECUTE')),
  3::bigint,
  'service_role EXECUTE is limited to the three checked entitlement entry points'
);
SELECT ok(
  has_function_privilege('authenticated', 'api.check_my_plan_entitlement_v1(text)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.check_my_plan_entitlement_v1(text)', 'EXECUTE'),
  'the API entitlement contract remains authenticated-only'
);
SELECT ok(
  to_regclass('api.saas_usage_counters') IS NULL,
  'internal usage counters have no API contract view'
);

SELECT public.saas_count_usage_v1(
  '00000000-0000-4000-8000-5aa500003001', 'shipments.created', '2026-03-08 06:59:59+00', 2
);
SELECT public.saas_count_usage_v1(
  '00000000-0000-4000-8000-5aa500003001', 'shipments.created', '2026-03-08 07:00:00+00', 3
);
SELECT public.saas_count_usage_v1(
  '00000000-0000-4000-8000-5aa500003002', 'shipments.created', '2026-03-08 07:00:00+00', 7
);

SELECT is(
  (SELECT count(*) FROM public.saas_usage_counters
   WHERE organization_id = '00000000-0000-4000-8000-5aa500003001' AND metric_key = 'shipments.created'),
  1::bigint,
  'repeated writes for one tenant and period remain one counter row'
);
SELECT is(
  (SELECT quantity FROM public.saas_usage_counters
   WHERE organization_id = '00000000-0000-4000-8000-5aa500003001' AND metric_key = 'shipments.created'),
  5::numeric,
  'repeated writes add quantities without losing a concurrent-safe increment'
);
SELECT is(
  (SELECT quantity FROM public.saas_usage_counters
   WHERE organization_id = '00000000-0000-4000-8000-5aa500003002' AND metric_key = 'shipments.created'),
  7::numeric,
  'counter reads remain tenant-scoped by organization key'
);

-- Rows created before the durable trigger are already represented by the counter.
-- A later statement-level insert must add only its own usage event once.
INSERT INTO public.saas_usage_counters (organization_id, metric_key, period_start, quantity)
VALUES (
  '00000000-0000-4000-8000-5aa500003001', 'shipments.created',
  date_trunc('month', now() AT TIME ZONE 'UTC')::date, 2
);
ALTER TABLE public.shipments DISABLE TRIGGER saas_meter_shipments;
INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status, created_at)
VALUES
  ('00000000-0000-4000-8000-5aa500003031', '00000000-0000-4000-8000-5aa500003001',
   '00000000-0000-4000-8000-5aa500003021', 'METER-PRE-1', 'delivery', 'pending', now() - interval '2 hours'),
  ('00000000-0000-4000-8000-5aa500003032', '00000000-0000-4000-8000-5aa500003001',
   '00000000-0000-4000-8000-5aa500003021', 'METER-PRE-2', 'delivery', 'pending', now() - interval '1 hour');
ALTER TABLE public.shipments ENABLE TRIGGER saas_meter_shipments;
INSERT INTO public.shipments (organization_id, client_id, tracking_number, service_type, status)
SELECT '00000000-0000-4000-8000-5aa500003001',
  '00000000-0000-4000-8000-5aa500003021', 'METER-NEW-' || n, 'delivery', 'pending'
FROM generate_series(1, 2) AS n;
SELECT is(
  (SELECT quantity FROM public.saas_usage_counters
   WHERE organization_id = '00000000-0000-4000-8000-5aa500003001'
     AND metric_key = 'shipments.created'
     AND period_start = date_trunc('month', now() AT TIME ZONE 'UTC')::date),
  4::numeric,
  'pre-existing shipments plus a new batch are counted exactly once'
);
SELECT is(
  (SELECT count(*) FROM public.usage_events
   WHERE organization_id = '00000000-0000-4000-8000-5aa500003001'
     AND metric_key = 'shipments.created'
     AND occurred_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
  1::bigint,
  'the new statement produces one grouped usage event rather than one per path'
);
SELECT is(
  (SELECT COALESCE(sum(quantity), 0) FROM public.usage_events
   WHERE organization_id = '00000000-0000-4000-8000-5aa500003001'
     AND metric_key = 'shipments.created'
     AND occurred_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
  2::numeric,
  'the grouped event carries exactly the two new shipments'
);
SELECT is(
  (SELECT count(*) FROM public.shipments
   WHERE organization_id = '00000000-0000-4000-8000-5aa500003001'
     AND created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
  4::bigint,
  'the tenant shipment rows include both pre-existing and new rows'
);
SELECT ok(
  position('pg_advisory_xact_lock' IN pg_get_functiondef('public.saas_meter_shipments_v1()'::regprocedure)) > 0,
  'shipment metering serializes quota checks at the tenant and metric boundary'
);

SELECT is(public.saas_entitlement_period_start_v1('2026-03-08 06:59:59+00', 'day'), '2026-03-08'::date,
  'day period uses the UTC calendar date before a DST transition');
SELECT is(public.saas_entitlement_period_start_v1('2026-03-08 07:00:00+00', 'day'), '2026-03-08'::date,
  'day period stays stable at the DST transition instant');
SELECT is(public.saas_entitlement_period_start_v1('2026-03-31 23:59:59+00', 'month'), '2026-03-01'::date,
  'month period starts at the UTC month boundary');
SELECT is(public.saas_entitlement_period_start_v1('2026-12-31 23:59:59+00', 'year'), '2026-01-01'::date,
  'year period starts at the UTC year boundary');
SELECT throws_ok(
  $$SELECT public.saas_entitlement_period_start_v1('2026-03-08 00:00:00+00', 'quarter')$$,
  '22023', NULL, 'unsupported entitlement periods fail closed'
);

INSERT INTO public.saas_plans (id, plan_key, name_en, name_ar, status)
VALUES ('00000000-0000-4000-8000-5aa500003011', 'metering_durability', 'Metering Durability', 'سلامة القياس', 'active');
INSERT INTO public.saas_plan_versions (id, plan_id, version, entitlements, published_at)
VALUES ('00000000-0000-4000-8000-5aa500003012', '00000000-0000-4000-8000-5aa500003011', 1,
  '{"shipments.created":100}'::jsonb, now());
INSERT INTO billing_fixture VALUES
  ('00000000-0000-4000-8000-5aa500003001', '00000000-0000-4000-8000-5aa500003012');
INSERT INTO public.saas_subscriptions (
  organization_id, plan_version_id, status, billing_interval, period_anchor,
  current_period_start, current_period_end
)
VALUES (
  '00000000-0000-4000-8000-5aa500003001', '00000000-0000-4000-8000-5aa500003012',
  'active', 'month', '2026-03-01 00:00:00+00', '2026-03-01 00:00:00+00', '2026-04-01 00:00:00+00'
);
INSERT INTO public.saas_usage_counters (organization_id, metric_key, period_start, quantity)
VALUES
  ('00000000-0000-4000-8000-5aa500003001', 'shipments.created', '2026-03-08', 1),
  ('00000000-0000-4000-8000-5aa500003001', 'shipments.created', '2026-01-01', 9);

SELECT * FROM public.upsert_settings_value_v1(
  'saas_entitlements_policy', 'tenant', '00000000-0000-4000-8000-5aa500003001',
  '{"version":1,"enabled":true,"enforcement_mode":"hard_fail","limits":[{"metric_key":"shipments.created","period":"day","max":1}]}'::jsonb,
  'pgtap:saas-metering-durability', 1, 'period coverage'
);

SELECT is(
  (public.check_plan_entitlement_v1(
    '00000000-0000-4000-8000-5aa500003001', 'shipments.created', 0,
    '2026-03-08 07:00:00+00') ->> 'period'),
  'day', 'entitlement check selects the configured day period'
);
SELECT is(
  (public.check_plan_entitlement_v1(
    '00000000-0000-4000-8000-5aa500003001', 'shipments.created', 0,
    '2026-03-08 07:00:00+00') ->> 'used')::numeric,
  1::numeric, 'day entitlement usage is read from the day counter only'
);
SELECT * FROM public.upsert_settings_value_v1(
  'saas_entitlements_policy', 'tenant', '00000000-0000-4000-8000-5aa500003001',
  '{"version":1,"enabled":true,"enforcement_mode":"hard_fail","limits":[{"metric_key":"shipments.created","period":"month","max":10}]}'::jsonb,
  'pgtap:saas-metering-durability', 1, 'period coverage'
);
SELECT is((public.check_plan_entitlement_v1(
  '00000000-0000-4000-8000-5aa500003001', 'shipments.created', 0,
  '2026-03-08 07:00:00+00')->>'period'), 'month',
  'entitlement check selects the configured month period');
SELECT is((public.check_plan_entitlement_v1(
  '00000000-0000-4000-8000-5aa500003001', 'shipments.created', 0,
  '2026-03-08 07:00:00+00')->>'used')::numeric, 5::numeric,
  'month entitlement usage is read from the month counter only');
SELECT * FROM public.upsert_settings_value_v1(
  'saas_entitlements_policy', 'tenant', '00000000-0000-4000-8000-5aa500003001',
  '{"version":1,"enabled":true,"enforcement_mode":"hard_fail","limits":[{"metric_key":"shipments.created","period":"year","max":10}]}'::jsonb,
  'pgtap:saas-metering-durability', 1, 'period coverage'
);
SELECT is((public.check_plan_entitlement_v1(
  '00000000-0000-4000-8000-5aa500003001', 'shipments.created', 0,
  '2026-03-08 07:00:00+00')->>'period'), 'year',
  'entitlement check selects the configured year period');
SELECT is((public.check_plan_entitlement_v1(
  '00000000-0000-4000-8000-5aa500003001', 'shipments.created', 0,
  '2026-03-08 07:00:00+00')->>'used')::numeric, 9::numeric,
  'year entitlement usage is read from the year counter only');

SELECT unlike(
  pg_get_functiondef('public.saas_meter_shipments_v1()'::regprocedure),
  '.*saas_count_usage_v1.*',
  'shipment metering has no counter-only fallback'
);
SELECT like(
  pg_get_functiondef('public.saas_meter_shipments_v1()'::regprocedure),
  '.*Retry the shipment transaction.*',
  'missing ledger partitions return a durable retry instruction'
);
SELECT ok(
  to_regclass('public.' || public.generate_partition_name_range_monthly('usage_events', now()) || '_p0') IS NOT NULL,
  'the current usage_events monthly partition is pre-created'
);
SELECT ok(
  to_regclass('public.' || public.generate_partition_name_range_monthly('usage_events', now() + interval '1 month') || '_p0') IS NOT NULL,
  'the next usage_events monthly partition is pre-created'
);

SELECT * FROM finish();
ROLLBACK;
