-- MasarX plans, subscriptions, limits, invoices and payments.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

CREATE FUNCTION pg_temp.act_as(p_user UUID) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  SET LOCAL ROLE authenticated;
END $$;
CREATE FUNCTION pg_temp.uid(n INTEGER) RETURNS UUID LANGUAGE sql IMMUTABLE AS
  $$ SELECT ('00000000-0000-4000-8000-5aa500000' || lpad(n::text, 3, '0'))::uuid $$;
GRANT EXECUTE ON FUNCTION pg_temp.act_as(UUID), pg_temp.uid(INTEGER) TO authenticated;

INSERT INTO organizations (id, name, slug) VALUES
  (pg_temp.uid(1), 'Saas Org A', 'saas-org-a'), (pg_temp.uid(2), 'Saas Org B', 'saas-org-b'), (pg_temp.uid(3), 'Saas Platform', 'saas-platform');
INSERT INTO users (id, organization_id, email, full_name, user_type, access_scope_type) VALUES
  (pg_temp.uid(11), pg_temp.uid(1), 'saas-a@example.test', 'Admin A', 'ops_admin', 'tenant'),
  (pg_temp.uid(12), pg_temp.uid(2), 'saas-b@example.test', 'Admin B', 'ops_admin', 'tenant'),
  (pg_temp.uid(13), pg_temp.uid(3), 'saas-p@example.test', 'Staff', 'super_admin', 'platform'),
  (pg_temp.uid(14), pg_temp.uid(1), 'saas-f@example.test', 'Finance A', 'finance_viewer', 'tenant'),
  (pg_temp.uid(15), pg_temp.uid(1), 'saas-d@example.test', 'Driver A', 'driver', 'tenant');

-- Table access
SELECT is((SELECT count(*) FROM pg_class c CROSS JOIN (VALUES ('anon'), ('authenticated'), ('service_role')) r(name)
  WHERE c.relnamespace = 'public'::regnamespace AND c.relname LIKE 'saas\_%' AND c.relkind = 'r'
    AND has_table_privilege(r.name, c.oid, 'SELECT,INSERT,UPDATE,DELETE')), 0::bigint, 'no API role reaches a saas table directly');
SELECT is((SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname LIKE 'saas\_%'
  AND relkind = 'r' AND NOT relrowsecurity), 0::bigint, 'every saas table has row level security');
SELECT is((check_plan_entitlement_v1(pg_temp.uid(1), 'clients.active'))->>'reason', 'no_subscription', 'no subscription means no limits');
SELECT throws_ok($$ SELECT check_plan_entitlement_v1(pg_temp.uid(1), 'nope') $$, '22023', NULL, 'an unknown key fails');

-- Role boundaries
SELECT pg_temp.act_as(pg_temp.uid(15));
SELECT throws_ok('SELECT api.saas_billing_overview_v1()', '42501', NULL, 'a driver cannot open billing');
SELECT pg_temp.act_as(pg_temp.uid(14));
SELECT lives_ok('SELECT api.saas_billing_overview_v1()', 'a finance viewer can read billing');
SELECT throws_ok($$ SELECT api.saas_set_cancellation_v1(true, 'x') $$, '42501', NULL, 'a finance viewer cannot change it');
SELECT pg_temp.act_as(pg_temp.uid(11));
SELECT throws_ok('SELECT api.saas_admin_overview_v1()', '42501', NULL, 'a tenant admin cannot open the platform page');
SELECT throws_ok($$ SELECT api.saas_save_plan_v1('{}') $$, '42501', NULL, 'a tenant admin cannot edit plans');
SELECT throws_ok($$ SELECT api.saas_assign_plan_v1('{}') $$, '42501', NULL, 'a tenant admin cannot assign plans');
SELECT throws_ok($$ SELECT api.saas_end_subscription_v1(pg_temp.uid(2), 'x') $$, '42501', NULL, 'a tenant admin cannot end a subscription');
SELECT throws_ok($$ SELECT api.saas_save_agreed_limits_v1(pg_temp.uid(1), '{}', 'x') $$, '42501', NULL, 'a tenant admin cannot raise its limits');
SELECT throws_ok($$ SELECT api.saas_set_plan_state_v1(pg_temp.uid(1), 'publish') $$, '42501', NULL, 'a tenant admin cannot publish');
SELECT throws_ok($$ SELECT api.saas_save_billing_settings_v1('{}', false) $$, '42501', NULL, 'a tenant admin cannot change billing settings');
SELECT throws_ok($$ SELECT api.saas_admin_organization_v1(pg_temp.uid(2)) $$, '42501', NULL, 'a tenant admin cannot read another organization');
SELECT is(jsonb_array_length(api.saas_billing_overview_v1()->'plans'), 0, 'draft plans are hidden');

-- Plan authoring
SELECT pg_temp.act_as(pg_temp.uid(13));
SELECT throws_ok($$ SELECT api.saas_save_plan_v1('{"plan_key":"t_bad","name_en":"x","name_ar":"x","entitlements":{"nope":1}}') $$,
  '22023', NULL, 'an unknown limit is refused');
CREATE TEMP TABLE made AS SELECT
  (api.saas_save_plan_v1('{"plan_key":"t_small","name_en":"Small","name_ar":"صغير","price_month":310,"price_year":3000,"entitlements":{"clients.active":1,"users.active":50,"shipments.created":2}}')->>'id')::uuid AS small,
  (api.saas_save_plan_v1('{"plan_key":"t_big","name_en":"Big","name_ar":"كبير","price_month":620,"price_year":6000,"entitlements":{"clients.active":5}}')->>'id')::uuid AS big,
  (api.saas_save_plan_v1('{"plan_key":"t_trial","name_en":"Trial","name_ar":"تجربة","price_month":100,"trial_days":10,"entitlements":{}}')->>'id')::uuid AS trial;
SELECT lives_ok('SELECT api.saas_set_plan_state_v1(p, ''publish'') FROM made, unnest(ARRAY[small, big, trial]) p', 'plans publish');
RESET ROLE;
CREATE TEMP TABLE ver AS SELECT (SELECT id FROM saas_plan_versions WHERE plan_id = small) AS small,
  (SELECT id FROM saas_plan_versions WHERE plan_id = big) AS big, (SELECT id FROM saas_plan_versions WHERE plan_id = trial) AS trial FROM made;
GRANT SELECT ON made, ver TO authenticated;
SELECT throws_ok('UPDATE saas_plan_versions SET price_month = 1 WHERE id = (SELECT small FROM ver)', '55000', NULL, 'a published version cannot change');

-- Choosing, upgrading, downgrading and cancelling
SELECT pg_temp.act_as(pg_temp.uid(11));
SELECT throws_ok('SELECT api.saas_change_plan_v1((SELECT small FROM ver), ''month'', 7)', '40001', NULL, 'a stale page cannot change the plan');
SELECT is(api.saas_change_plan_v1((SELECT small FROM ver), 'month', 0)->>'effect', 'start', 'the first plan starts now');
SELECT is((api.saas_billing_overview_v1()#>>'{invoices,0,total}')::numeric, 356.50, 'the invoice adds 15% tax');
RESET ROLE;
UPDATE saas_subscriptions SET current_period_start = now() - interval '15 days', current_period_end = now() + interval '15 days' WHERE organization_id = pg_temp.uid(1);
SELECT pg_temp.act_as(pg_temp.uid(11));
SELECT is((api.saas_plan_change_quote_v1((SELECT big FROM ver), 'month')->>'charge_now')::numeric, 155.00, 'an upgrade charges the remaining half');
SELECT is(api.saas_change_plan_v1((SELECT big FROM ver), 'month', 1)->>'effect', 'upgrade_now', 'an upgrade applies now');
SELECT is(api.saas_change_plan_v1((SELECT small FROM ver), 'month', 2)->>'effect', 'at_period_end', 'a downgrade waits for the period end');
SELECT is(api.saas_billing_overview_v1()#>>'{subscription,plan,plan_key}', 't_big', 'the plan stays until then');
SELECT throws_ok($$ SELECT api.saas_set_cancellation_v1(true, ' ') $$, '22023', NULL, 'cancelling needs a reason');
SELECT lives_ok($$ SELECT api.saas_set_cancellation_v1(true, 'closing') $$, 'cancelling works');
SELECT lives_ok($$ SELECT api.saas_set_cancellation_v1(false) $$, 'and can be undone');
SELECT lives_ok('SELECT api.saas_change_plan_v1((SELECT small FROM ver), ''month'', 5)', 'the downgrade is scheduled again');

-- Another organization sees and touches nothing
SELECT pg_temp.act_as(pg_temp.uid(12));
SELECT is(jsonb_array_length(api.saas_billing_overview_v1()->'invoices'), 0, 'organization B sees no invoice of A');
RESET ROLE;
CREATE TEMP TABLE inv AS SELECT id, row_number() OVER (ORDER BY sequence_no) AS n FROM saas_invoices WHERE organization_id = pg_temp.uid(1);
GRANT SELECT ON inv TO authenticated;
SELECT pg_temp.act_as(pg_temp.uid(12));
SELECT throws_ok($$ SELECT api.saas_report_payment_v1((SELECT id FROM inv WHERE n = 1), 'ref') $$, 'P0002', NULL, 'B cannot pay an invoice of A');

SELECT throws_ok($$ SELECT api.saas_invoices_json_v1(pg_temp.uid(1)) $$, '42501', NULL,
  'tenant invoice pagination rejects another organization');

-- Keep FX renewals isolated from B, whose lack of a subscription is tested below.
RESET ROLE;
INSERT INTO organizations (id, name, slug) VALUES (pg_temp.uid(5), 'FX tenant', 'saas-fx');
INSERT INTO users (id, organization_id, email, full_name, user_type, access_scope_type)
VALUES (pg_temp.uid(16), pg_temp.uid(5), 'fx@example.test', 'FX Admin', 'ops_admin', 'tenant');
SELECT pg_temp.act_as(pg_temp.uid(13));
SELECT lives_ok($$ SELECT api.saas_save_billing_settings_v1(
  jsonb_set((api.saas_admin_overview_v1()->'billing_policy') - 'fx_policy', '{invoice_prefix}', '"FX"'), false) $$,
  'a v1 billing settings payload is normalized to v2 without erasing fx defaults');
RESET ROLE;
SELECT is((SELECT schema_version FROM settings_versions
  WHERE category = 'saas_billing_policy' AND scope_type = 'global' AND scope_id IS NULL
  ORDER BY version DESC LIMIT 1), 2, 'billing settings writes use schema version 2');
SELECT is(public.resolve_settings('saas_billing_policy', 'global', NULL)->'fx_policy'->>'mode', 'same_currency',
  'omitting fx_policy preserves the active v2 default');
SELECT pg_temp.act_as(pg_temp.uid(13));
SELECT lives_ok($$ SELECT api.saas_save_billing_settings_v1(
  jsonb_set(api.saas_admin_overview_v1()->'billing_policy', '{fx_policy}',
    '{"mode":"explicit_rates","rates":{"SAR_USD":0.01,"USD_SAR":100}}'::jsonb, false), false) $$,
  'platform can enable explicit FX rates');
CREATE TEMP TABLE fx_plan_ids AS
SELECT (api.saas_save_plan_v1('{"plan_key":"t_fx_usd","name_en":"FX USD","name_ar":"FX USD","currency":"USD","price_month":1,"entitlements":{}}')->>'id')::uuid AS usd,
       (api.saas_save_plan_v1('{"plan_key":"t_fx_sar_low","name_en":"FX SAR","name_ar":"FX SAR","currency":"SAR","price_month":1,"entitlements":{}}')->>'id')::uuid AS sar;
SELECT lives_ok('SELECT api.saas_set_plan_state_v1(usd, ''publish'') FROM fx_plan_ids', 'the USD FX plan publishes');
SELECT lives_ok('SELECT api.saas_set_plan_state_v1(sar, ''publish'') FROM fx_plan_ids', 'the SAR FX plan publishes');
RESET ROLE;
CREATE TEMP TABLE fx_versions AS
SELECT (SELECT id FROM saas_plan_versions WHERE plan_id = usd) AS usd,
       (SELECT id FROM saas_plan_versions WHERE plan_id = sar) AS sar
FROM fx_plan_ids;
GRANT SELECT ON fx_plan_ids, fx_versions TO authenticated;
SELECT pg_temp.act_as(pg_temp.uid(13));
SELECT lives_ok($$ SELECT api.saas_assign_plan_v1(jsonb_build_object(
  'organization_id', pg_temp.uid(5), 'plan_version_id', (SELECT small FROM ver), 'interval', 'month',
  'custom_price', NULL, 'trial_days', 0, 'issue_invoice', true)) $$,
  'platform assigns the FX test subscription');
RESET ROLE;
UPDATE saas_subscriptions SET period_anchor = now() - interval '30 days',
  current_period_start = now() - interval '30 days', current_period_end = now() - interval '2 minutes'
WHERE organization_id = pg_temp.uid(5);
SELECT pg_temp.act_as(pg_temp.uid(16));
SELECT is(api.saas_change_plan_v1((SELECT usd FROM fx_versions), 'month',
  (api.saas_billing_overview_v1() #>> '{subscription,version}')::integer)->>'effect', 'at_period_end',
  'a cross-currency change is scheduled while its rate is approved');
SELECT pg_temp.act_as(pg_temp.uid(13));
SELECT lives_ok($$ SELECT api.saas_save_billing_settings_v1(
  jsonb_set(api.saas_admin_overview_v1()->'billing_policy', '{fx_policy,rates}', '{}'::jsonb, false), false) $$,
  'platform can remove an FX rate');
RESET ROLE;
SELECT is(saas_billing_run_v1(now())->>'failed', '1', 'execution fails closed after the scheduled FX rate is removed');
SELECT is((SELECT scheduled_plan_version_id FROM saas_subscriptions WHERE organization_id = pg_temp.uid(5)),
  (SELECT usd FROM fx_versions), 'failed FX execution keeps the scheduled plan');
SELECT is((SELECT plan_version_id FROM saas_subscriptions WHERE organization_id = pg_temp.uid(5)),
  (SELECT small FROM ver), 'failed FX execution keeps the current plan');
SELECT is((SELECT count(*) FROM saas_invoices WHERE organization_id = pg_temp.uid(5)), 1::bigint,
  'failed FX execution does not issue an invoice');
SELECT pg_temp.act_as(pg_temp.uid(13));
SELECT lives_ok($$ SELECT api.saas_save_billing_settings_v1(
  jsonb_set(api.saas_admin_overview_v1()->'billing_policy', '{fx_policy}',
    '{"mode":"explicit_rates","rates":{"SAR_USD":0.01,"USD_SAR":100}}'::jsonb, false), false) $$,
  'platform restores the approved FX rates');
RESET ROLE;
SELECT is(saas_billing_run_v1(now() + interval '10 minutes')->>'renewed', '1',
  'a retry renews after the FX rate is restored');
UPDATE saas_subscriptions SET period_anchor = now() - interval '30 days',
  current_period_start = now() - interval '30 days', current_period_end = now() - interval '1 minute'
WHERE organization_id = pg_temp.uid(5);
SELECT pg_temp.act_as(pg_temp.uid(16));
SELECT is(api.saas_change_plan_v1((SELECT sar FROM fx_versions), 'month',
  (api.saas_billing_overview_v1() #>> '{subscription,version}')::integer)->>'effect', 'at_period_end',
  'a second cross-currency change is scheduled under explicit rates');
SELECT pg_temp.act_as(pg_temp.uid(13));
SELECT lives_ok($$ SELECT api.saas_save_billing_settings_v1(
  jsonb_set(api.saas_admin_overview_v1()->'billing_policy', '{fx_policy}',
    '{"mode":"same_currency","rates":{}}'::jsonb, false), false) $$,
  'platform can switch the FX policy to same currency');
RESET ROLE;
SELECT is(saas_billing_run_v1(now())->>'failed', '1', 'same_currency policy rejects a scheduled cross-currency renewal');
SELECT is((SELECT scheduled_plan_version_id FROM saas_subscriptions WHERE organization_id = pg_temp.uid(5)),
  (SELECT sar FROM fx_versions), 'same_currency failure keeps the scheduled plan');

-- Renewal applies the scheduled plan
RESET ROLE;
SELECT is(saas_billing_run_v1(now() + interval '15 days 1 minute')->>'renewed', '1', 'the finished period renews');
SELECT is((SELECT plan_version_id FROM saas_subscriptions WHERE organization_id = pg_temp.uid(1)), (SELECT small FROM ver), 'on the scheduled plan');
SELECT is((SELECT count(*) FROM saas_invoices WHERE organization_id = pg_temp.uid(1)), 3::bigint, 'with a new invoice');
SELECT is(saas_billing_run_v1(now() + interval '15 days 2 minutes')->>'renewed', '0', 'a second run does nothing');
SELECT is((SELECT status FROM saas_subscriptions WHERE organization_id = pg_temp.uid(1)), 'past_due', 'a late invoice marks payment due');
SELECT lives_ok($$ SELECT saas_billing_run_v1(now() + interval '29 days') $$, 'the grace period ends');
SELECT is((SELECT status FROM saas_subscriptions WHERE organization_id = pg_temp.uid(1)), 'suspended', 'and the subscription is suspended');

-- Payments
SELECT pg_temp.act_as(pg_temp.uid(11));
SELECT lives_ok($$ SELECT api.saas_report_payment_v1((SELECT id FROM inv WHERE n = 1), 'TRF-1') $$, 'A reports a transfer');
SELECT throws_ok($$ SELECT api.saas_report_payment_v1((SELECT id FROM inv WHERE n = 1), 'TRF-1') $$, '55000', NULL, 'only once');
SELECT throws_ok($$ SELECT api.saas_review_invoice_v1((SELECT id FROM inv WHERE n = 1), 'confirm') $$, '42501', NULL, 'A cannot confirm its own payment');
SELECT pg_temp.act_as(pg_temp.uid(13));
SELECT lives_ok($$ SELECT api.saas_review_invoice_v1((SELECT id FROM inv WHERE n = 1), 'confirm') $$, 'staff confirm it');
SELECT throws_ok($$ SELECT api.saas_review_invoice_v1((SELECT id FROM inv WHERE n = 2), 'void') $$, '22023', NULL, 'voiding needs a reason');
SELECT lives_ok($$ SELECT api.saas_review_invoice_v1((SELECT id FROM inv WHERE n = 2), 'void', 'mistake') $$, 'staff void an invoice');
RESET ROLE;
SELECT is((SELECT status FROM saas_subscriptions WHERE organization_id = pg_temp.uid(1)), 'active', 'paying restores the subscription');
SELECT is((SELECT count(DISTINCT sequence_no) FROM saas_invoices), (SELECT max(sequence_no) FROM saas_invoices), 'invoice numbers have no gaps');

-- Limits: report first, then block
INSERT INTO clients (id, organization_id, name, slug) VALUES (pg_temp.uid(21), pg_temp.uid(1), 'C1', 'saas-c1'), (pg_temp.uid(22), pg_temp.uid(1), 'C2', 'saas-c2');
SELECT is((check_plan_entitlement_v1(pg_temp.uid(1), 'clients.active'))->>'within_plan', 'false', 'being over the limit is reported');
SELECT is((check_plan_entitlement_v1(pg_temp.uid(1), 'clients.active'))->>'allowed', 'true', 'but not blocked');
INSERT INTO shipments (organization_id, client_id, service_type, tracking_number, box_count, status)
SELECT pg_temp.uid(1), pg_temp.uid(21), (SELECT v.value FROM lookup_values v JOIN lookup_definitions d ON d.id = v.lookup_definition_id WHERE d.category = 'service_type' LIMIT 1), 'SAAS-' || n, 1,
  (SELECT v.value FROM lookup_values v JOIN lookup_definitions d ON d.id = v.lookup_definition_id WHERE d.category = 'shipment_status' ORDER BY sort_order LIMIT 1) FROM generate_series(1, 2) n;
SELECT is(saas_entitlement_usage_v1(pg_temp.uid(1), 'shipments.created'), 2::numeric, 'shipments are counted');
SELECT is((SELECT sum(quantity) FROM usage_events WHERE organization_id = pg_temp.uid(1)), 2::numeric, 'and written to the usage ledger');
SELECT pg_temp.act_as(pg_temp.uid(13));
SELECT lives_ok($$ SELECT api.saas_save_agreed_limits_v1(pg_temp.uid(1), '{"clients.active":3}', 'contract') $$, 'staff agree a higher limit');
SELECT lives_ok($$ SELECT api.saas_save_billing_settings_v1(api.saas_admin_overview_v1()->'billing_policy', true) $$, 'staff turn blocking on');
RESET ROLE;
SELECT is((check_plan_entitlement_v1(pg_temp.uid(1), 'clients.active', 0))->>'enforced', 'true', 'blocking reaches organizations with agreed limits');
SELECT lives_ok($$ INSERT INTO clients (organization_id, name, slug) VALUES (pg_temp.uid(1), 'C3', 'saas-c3') $$, 'the agreed limit wins over the plan');
SELECT throws_like($$ INSERT INTO clients (organization_id, name, slug) VALUES (pg_temp.uid(1), 'C4', 'saas-c4') $$, 'plan_limit:%', 'the next client is blocked');
SELECT throws_like($$ INSERT INTO shipments (organization_id, client_id, service_type, tracking_number, box_count, status)
  SELECT organization_id, client_id, service_type, 'SAAS-X', 1, status FROM shipments WHERE tracking_number = 'SAAS-1' $$, 'plan_limit:%', 'a shipment over the limit is blocked');
SELECT is(saas_entitlement_usage_v1(pg_temp.uid(1), 'shipments.created'), 2::numeric, 'a blocked shipment is not counted');
SELECT lives_ok($$ INSERT INTO clients (organization_id, name, slug) VALUES (pg_temp.uid(2), 'B1', 'saas-b1') $$, 'organization B is not affected');
SELECT pg_temp.act_as(pg_temp.uid(15));
SELECT is(api.check_my_plan_entitlement_v1('clients.active'), '{"key":"clients.active","allowed":false,"reason":"limit_reached"}'::jsonb, 'any user can ask about their own plan');

-- New organizations start on the default plan
SELECT pg_temp.act_as(pg_temp.uid(13));
SELECT lives_ok($$ SELECT api.saas_save_plan_v1(jsonb_build_object('id', (SELECT trial FROM made), 'name_en', 'Trial', 'name_ar', 'تجربة',
  'price_month', 100, 'trial_days', 10, 'is_default', true, 'entitlements', '{}'::jsonb)) $$, 'a plan becomes the default');
RESET ROLE;
SELECT is((SELECT count(*) FROM saas_plan_versions WHERE plan_id = (SELECT trial FROM made)), 1::bigint, 'an unchanged price makes no new version');
INSERT INTO organizations (id, name, slug) VALUES (pg_temp.uid(4), 'Saas New', 'saas-new');
SELECT is((SELECT status FROM saas_subscriptions WHERE organization_id = pg_temp.uid(4)), 'trialing', 'a new organization starts its trial');
SELECT lives_ok($$ SELECT saas_billing_run_v1(now() + interval '10 days 1 minute') $$, 'the trial ends');
SELECT is((SELECT total FROM saas_invoices WHERE organization_id = pg_temp.uid(4)), 115.00, 'and the first invoice is issued');

SELECT * FROM finish();
ROLLBACK;
