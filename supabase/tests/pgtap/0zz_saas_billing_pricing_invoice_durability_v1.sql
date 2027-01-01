-- BILL-06, BILL-09, BILL-16 and BILL-13 regression coverage.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();
SET LOCAL TIME ZONE 'UTC';

CREATE TEMP TABLE billing_ids (
  org UUID,
  sar_plan UUID,
  sar_version UUID,
  usd_plan UUID,
  usd_version UUID,
  broken_org UUID,
  broken_plan UUID,
  broken_version UUID
);
INSERT INTO billing_ids VALUES
  ('00000000-0000-4000-8000-5aa500000091', '00000000-0000-4000-8000-5aa500000092',
   '00000000-0000-4000-8000-5aa500000093', '00000000-0000-4000-8000-5aa500000094',
   '00000000-0000-4000-8000-5aa500000095', '00000000-0000-4000-8000-5aa500000096',
   '00000000-0000-4000-8000-5aa500000097', '00000000-0000-4000-8000-5aa500000098');

INSERT INTO organizations (id, name, slug)
SELECT fixture.organization_id, fixture.name, fixture.slug
FROM billing_ids i
CROSS JOIN LATERAL (VALUES
  (i.org, 'Billing durability test', 'billing-durability-test'),
  (i.broken_org, 'Billing durability broken-price test', 'billing-durability-broken-price-test')
) AS fixture(organization_id, name, slug);
INSERT INTO saas_plans (id, plan_key, name_en, name_ar, status, is_public)
SELECT sar_plan, 'durability_sar', 'Durability SAR', 'اختبار ريال', 'active', true FROM billing_ids
UNION ALL
SELECT usd_plan, 'durability_usd', 'Durability USD', 'اختبار دولار', 'active', true FROM billing_ids
UNION ALL
SELECT broken_plan, 'durability_broken', 'Broken price', 'سعر مفقود', 'active', true FROM billing_ids;
INSERT INTO saas_plan_versions (id, plan_id, version, currency, price_month, published_at)
SELECT sar_version, sar_plan, 1, 'SAR', 100, now() FROM billing_ids
UNION ALL
SELECT usd_version, usd_plan, 1, 'USD', 200, now() FROM billing_ids
UNION ALL
SELECT broken_version, broken_plan, 1, 'SAR', NULL, now() FROM billing_ids;

SELECT public.upsert_settings_value_v1(
  'saas_billing_policy', 'global', NULL,
  '{"tax_rate":0.15,"payment_terms_days":14,"grace_days":14,"invoice_prefix":"MX","seller":{},"bank_transfer":{},"fx_policy":{"mode":"same_currency","rates":{}}}'::jsonb,
  'pgtap:billing-durability', 2, 'test same-currency policy'
);

CREATE TEMP TABLE issued AS
SELECT public.saas_issue_invoice_v1(org, sar_version, 'subscription', 100,
  '2026-12-01 00:00:00.000001Z', '2027-01-01 00:00:00.000001Z', now()) AS id FROM billing_ids;
SET LOCAL TIME ZONE 'Asia/Riyadh';
SELECT is(public.saas_issue_invoice_v1(org, sar_version, 'subscription', 100,
  '2026-12-01 03:00:00.000001+03', '2027-01-01 03:00:00.000001+03', now()),
  (SELECT id FROM issued), 'reissuing the same invoice period in a different zone returns the same invoice')
FROM billing_ids;
SET LOCAL TIME ZONE 'UTC';
SELECT is((SELECT count(*) FROM saas_invoices WHERE organization_id = i.org), 1::bigint,
  'the idempotency key prevents a duplicate invoice') FROM billing_ids i;
SELECT is((public.saas_invoices_json_v1(i.org, NULL, 1, NULL)->>'cursor'), NULL,
  'a single-page invoice result has a null cursor when there is no next page') FROM billing_ids i;

SELECT public.saas_issue_invoice_v1(i.org, i.sar_version, 'upgrade', 25, now() - interval '1 day', now() + interval '29 days', now())
FROM billing_ids i;
SELECT is(jsonb_array_length(public.saas_invoices_json_v1(i.org, NULL, 1, NULL)->'rows'), 1,
  'cursor page returns the requested row count') FROM billing_ids i;
SELECT is(jsonb_array_length(public.saas_invoices_json_v1(i.org, NULL, 1,
  public.saas_invoices_json_v1(i.org, NULL, 1, NULL)->>'cursor')->'rows'), 1,
  'the next cursor returns the next keyset page') FROM billing_ids i;
SELECT is((public.saas_invoices_json_v1(i.org, NULL, 1, NULL)->>'has_more')::boolean, true,
  'cursor pagination reports more rows') FROM billing_ids i;

SELECT isnt(public.saas_issue_invoice_v1(org, sar_version, 'subscription', 100,
  '2026-12-01 00:00:00.000002Z', '2027-01-01 00:00:00.000001Z', now()),
  (SELECT id FROM issued), 'invoice keys retain microseconds in the period start') FROM billing_ids;
SELECT isnt(public.saas_issue_invoice_v1(org, sar_version, 'subscription', 100,
  '2026-12-01 00:00:00.000001Z', '2027-01-01 00:00:00.000002Z', now()),
  (SELECT id FROM issued), 'invoice keys retain microseconds in the period end') FROM billing_ids;

INSERT INTO saas_subscriptions (organization_id, plan_version_id, status, billing_interval,
  period_anchor, current_period_start, current_period_end)
SELECT org, sar_version, 'active', 'month', now() - interval '15 days', now() - interval '15 days', now() + interval '15 days'
FROM billing_ids;
SELECT throws_ok($$ SELECT public.saas_plan_change_quote_v1(
  (SELECT org FROM billing_ids), (SELECT usd_version FROM billing_ids), 'month', now()) $$,
  '22023', 'saas_fx_currency_mismatch', 'same-currency policy rejects a cross-currency quote');
SELECT public.upsert_settings_value_v1(
  'saas_billing_policy', 'global', NULL,
  '{"tax_rate":0.15,"payment_terms_days":14,"grace_days":14,"invoice_prefix":"MX","seller":{},"bank_transfer":{},"fx_policy":{"mode":"explicit_rates","rates":{"SAR_USD":0.27}}}'::jsonb,
  'pgtap:billing-durability', 2, 'test explicit FX policy'
);
SELECT lives_ok($$ SELECT public.saas_plan_change_quote_v1(
  (SELECT org FROM billing_ids), (SELECT usd_version FROM billing_ids), 'month', now()) $$,
  'an explicit FX rate permits a cross-currency quote');
SELECT is(public.saas_plan_change_quote_v1((SELECT org FROM billing_ids), (SELECT usd_version FROM billing_ids), 'month', now())->>'currency', 'USD',
  'explicit FX quote keeps the target currency');
SELECT public.upsert_settings_value_v1(
  'saas_billing_policy', 'global', NULL,
  '{"tax_rate":0.15,"payment_terms_days":14,"grace_days":14,"invoice_prefix":"MX","seller":{},"bank_transfer":{},"fx_policy":{"mode":"same_currency","rates":{}}}'::jsonb,
  'pgtap:billing-durability', 2, 'test FX mismatch'
);
SELECT throws_ok($$ SELECT public.saas_plan_change_quote_v1(
  (SELECT org FROM billing_ids), (SELECT usd_version FROM billing_ids), 'month', now()) $$,
  '22023', 'saas_fx_currency_mismatch', 'unconfigured currency changes fail closed');
SELECT is(public.saas_fx_rate_v1(NULL, 'USD',
  public.resolve_settings('saas_billing_policy', 'global', NULL)), NULL::numeric,
  'NULL source currencies fail closed instead of bypassing FX validation');

INSERT INTO saas_subscriptions (organization_id, plan_version_id, status, billing_interval,
  period_anchor, current_period_start, current_period_end)
SELECT broken_org, broken_version, 'active', 'month', now() - interval '31 days', now() - interval '31 days', now() - interval '1 day'
FROM billing_ids;
SELECT is(public.saas_billing_run_v1(now())->>'failed', '1', 'a failed renewal is counted');
SELECT is((SELECT status FROM saas_billing_run_receipts WHERE organization_id = i.broken_org), 'retry',
  'a failed renewal retains retry state') FROM billing_ids i;
SELECT is((SELECT attempt_count FROM saas_billing_run_receipts WHERE organization_id = i.broken_org), 1,
  'the first failed renewal records its attempt') FROM billing_ids i;
SET LOCAL TIME ZONE 'Asia/Riyadh';
SELECT is(public.saas_billing_run_v1(now())->>'failed', '0', 'a different session zone cannot bypass retry backoff');
SELECT is((SELECT count(*) FROM saas_billing_run_receipts WHERE organization_id = i.broken_org), 1::bigint,
  'the same period has one receipt across time zones') FROM billing_ids i;
SELECT public.saas_billing_run_v1(now() + make_interval(hours => n)) FROM generate_series(1, 5) n;
SELECT is((SELECT status || ':' || attempt_count FROM saas_billing_run_receipts WHERE organization_id = i.broken_org),
  'dead_letter:5', 'the fifth failure is terminal even on subsequent runs') FROM billing_ids i;
SELECT is((SELECT count(*) FROM lookup_column_contracts
  WHERE table_schema = 'public' AND table_name = 'saas_billing_run_receipts'
    AND column_name = 'status' AND lookup_category = 'saas_billing_run_receipt_status'), 1::bigint,
  'billing receipt status uses the row-driven lookup contract');
SELECT is((SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
  WHERE c.relname = 'saas_billing_run_receipts' AND t.tgname = 'trg_saas_billing_run_receipts_set_updated_at'), 1::bigint,
  'billing receipt updates have the canonical timestamp trigger');

SELECT * FROM finish();
ROLLBACK;
