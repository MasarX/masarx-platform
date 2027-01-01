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

-- BILL-08: tenant-scoped tax rows, VAT validation and ZATCA lifecycle.
SELECT is((SELECT count(*) FROM saas_tax_jurisdictions WHERE organization_id = pg_temp.uid(1)), 1::bigint,
  'organization A has one default tax jurisdiction');
SELECT is((SELECT count(*) FROM saas_tax_jurisdictions WHERE organization_id = pg_temp.uid(2)), 1::bigint,
  'organization B has its own tax jurisdiction');
SELECT is((SELECT count(*) FROM saas_tax_rates r JOIN saas_tax_jurisdictions j ON j.id = r.jurisdiction_id
  WHERE j.organization_id = pg_temp.uid(1) AND r.rate = 0.15), 1::bigint,
  'the effective tax rate is a tenant row');
SELECT pg_temp.act_as(pg_temp.uid(11));
SELECT throws_ok($$ SELECT api.saas_save_tax_configuration_v1(jsonb_build_object(
  'organization_id', pg_temp.uid(1), 'code', 'sa', 'country_code', 'SA', 'currency', 'SAR',
  'vat_number_pattern', '^3[0-9]{13}3$', 'rate', 0)) $$, '42501', NULL, 'buyers cannot set their own VAT rate');
SELECT throws_ok($$ SELECT api.saas_save_billing_profile_v1('{"legal_name":"A","billing_email":"a@example.test","vat_number":"bad"}') $$,
  '22023', NULL, 'an invalid VAT number is rejected with a safe code');
SELECT lives_ok($$ SELECT api.saas_save_billing_profile_v1('{"legal_name":"A","billing_email":"a@example.test","vat_number":"312345678901233"}') $$,
  'a jurisdiction-valid VAT number is accepted');
RESET ROLE;
SELECT throws_ok($$ SELECT public.saas_issue_invoice_tax_v1(pg_temp.uid(1), (SELECT small FROM ver), 'exempt-sale', 10, now(), now() + interval '1 month', now(), 'exempt', NULL, NULL) $$,
  '22023', NULL, 'an exemption requires a validated exemption code');
CREATE TEMP TABLE bill08_tax AS
SELECT public.saas_issue_invoice_tax_v1(pg_temp.uid(1), (SELECT small FROM ver), 'exempt-sale', 10, now(), now() + interval '1 month', now(), 'exempt', 'export', NULL) AS exempt_id,
       public.saas_issue_invoice_tax_v1(pg_temp.uid(1), (SELECT small FROM ver), 'reverse-sale', 10, now(), now() + interval '1 month', now(), 'reverse_charge', NULL, 'B2B outside place of supply') AS reverse_id;
SELECT is((SELECT tax_amount FROM saas_invoices WHERE id = exempt_id), 0.00::numeric, 'exempt invoice has zero tax') FROM bill08_tax;
SELECT is((SELECT tax_amount FROM saas_invoices WHERE id = reverse_id), 0.00::numeric, 'reverse-charge invoice has zero seller tax') FROM bill08_tax;
SELECT is((SELECT tax_treatment FROM saas_invoices WHERE id = reverse_id), 'reverse_charge', 'reverse-charge treatment is persisted') FROM bill08_tax;
RESET ROLE;
SELECT throws_ok($$ SELECT public.saas_invoice_zatca_transition_v1((SELECT id FROM inv WHERE n = 1), 'prepare', NULL, NULL, NULL, NULL, 'bill08-prepare') $$,
  '22023', NULL, 'ZATCA prepare requires a UUID, QR and XML payload');
SELECT throws_ok($$ SELECT public.saas_invoice_zatca_transition_v1((SELECT id FROM inv WHERE n = 1), 'prepare', gen_random_uuid(), repeat('q', 4097), '<Invoice/>', NULL, 'bill08-oversize-qr') $$,
  '22023', NULL, 'ZATCA rejects an oversized QR payload before mutation');
SELECT throws_ok($$ SELECT public.saas_invoice_zatca_transition_v1((SELECT id FROM inv WHERE n = 1), 'prepare', gen_random_uuid(), 'qr-data', '<Invoice>' || repeat('x', 1000000) || '</Invoice>', NULL, 'bill08-oversize-xml') $$,
  '22023', NULL, 'ZATCA rejects an oversized XML payload before mutation');
SELECT throws_ok($$ SELECT public.saas_invoice_zatca_transition_v1((SELECT id FROM inv WHERE n = 1), 'prepare', gen_random_uuid(), 'qr-data', '<Invoice', NULL, 'bill08-malformed-xml') $$,
  '22023', NULL, 'ZATCA rejects malformed XML before mutation');
SELECT is((SELECT zatca_status FROM saas_invoices WHERE id = (SELECT id FROM inv WHERE n = 1)), 'pending',
  'invalid ZATCA payloads leave the invoice pending');
SELECT lives_ok($$ SELECT public.saas_invoice_zatca_transition_v1((SELECT id FROM inv WHERE n = 1), 'prepare', gen_random_uuid(), 'qr-data', '<Invoice/>', NULL, 'bill08-prepare') $$,
  'ZATCA prepare stores a complete lifecycle payload');
SELECT lives_ok($$ SELECT public.saas_invoice_zatca_transition_v1((SELECT id FROM inv WHERE n = 1), 'prepare', gen_random_uuid(), 'qr-data', '<Invoice/>', NULL, 'bill08-prepare') $$,
  'repeating the same ZATCA state is idempotent');
SELECT is((SELECT zatca_status FROM saas_invoices WHERE id = (SELECT id FROM inv WHERE n = 1)), 'prepared',
  'ZATCA prepared state is persisted');
SELECT lives_ok($$ SELECT public.saas_invoice_zatca_transition_v1((SELECT id FROM inv WHERE n = 1), 'submit', NULL, NULL, NULL, NULL, 'bill08-submit') $$,
  'prepared invoice can be submitted');
SELECT lives_ok($$ SELECT public.saas_invoice_zatca_transition_v1((SELECT id FROM inv WHERE n = 1), 'accept', NULL, NULL, NULL, NULL, 'bill08-accept') $$,
  'submitted invoice can be accepted');
SELECT is((SELECT zatca_status FROM saas_invoices WHERE id = (SELECT id FROM inv WHERE n = 1)), 'accepted',
  'ZATCA accepted state is persisted');
SELECT pg_temp.act_as(pg_temp.uid(12));
SELECT throws_ok($$ SELECT public.saas_invoice_zatca_transition_v1((SELECT id FROM inv WHERE n = 1), 'reject') $$,
  '42501', NULL, 'authenticated users cannot call the service-only transition');
RESET ROLE; -- Exercise the internal scope check with B's JWT still set.
SELECT throws_ok($$ SELECT public.saas_invoice_zatca_transition_v1((SELECT id FROM inv WHERE n = 1), 'reject', NULL, NULL, NULL, 'other-tenant', 'bill08-cross-tenant') $$,
  'P0002', NULL, 'a tenant cannot transition another tenant invoice');
SELECT pg_temp.act_as(pg_temp.uid(11));
RESET ROLE;

-- The public issuer and the tax path share the exact #3059 period identity.
SET LOCAL TIME ZONE 'UTC';
CREATE TEMP TABLE bill08_default_seller AS
SELECT public.saas_issue_invoice_v1(pg_temp.uid(1), small, 'default-seller-vat', 10,
  '2026-12-01 00:00:00.000001Z', '2027-01-01 00:00:00.000001Z', now() + interval '31 days') AS invoice_id FROM ver;
SET LOCAL TIME ZONE 'Asia/Riyadh';
SELECT is(public.saas_issue_invoice_tax_v1(pg_temp.uid(1), small, 'default-seller-vat', 99,
  '2026-12-01 03:00:00.000001+03', '2027-01-01 03:00:00.000001+03', now()),
  invoice_id, 'a zone change and new amount cannot reissue the same period') FROM ver, bill08_default_seller;
SET LOCAL TIME ZONE 'UTC';
SELECT is((SELECT seller FROM saas_invoices WHERE id = invoice_id), '{}'::jsonb,
  'an invoice without seller VAT keeps a non-null empty seller snapshot') FROM bill08_default_seller;
SELECT is((SELECT seller_vat_number FROM saas_invoices WHERE id = invoice_id), NULL::text,
  'an invoice without seller VAT preserves the nullable VAT snapshot') FROM bill08_default_seller;
SELECT is((SELECT idempotency_key FROM saas_invoices WHERE id = invoice_id),
  format('saas:%s:%s:default-seller-vat:2026-12-01T00:00:00.000001Z:2027-01-01T00:00:00.000001Z', pg_temp.uid(1), small),
  'the durable key includes both UTC microsecond boundaries') FROM ver, bill08_default_seller;
SELECT is((SELECT count(*) FROM saas_invoice_tax_rows t WHERE t.invoice_id = d.invoice_id
  AND taxable_amount = 10 AND tax_amount = 1.50), 1::bigint, 'replay leaves one original tax line') FROM bill08_default_seller d;
SELECT is((SELECT count(*) FROM saas_subscription_events WHERE event_type = 'invoice.issued'
  AND payload->>'invoice_id' = invoice_id::text), 1::bigint, 'replay emits one issuance event') FROM bill08_default_seller;
CREATE TEMP TABLE bill08_boundaries AS
SELECT public.saas_issue_invoice_v1(pg_temp.uid(1), small, 'default-seller-vat', 20,
  '2026-12-01 00:00:00.000002Z', '2027-01-01 00:00:00.000001Z', now() + interval '31 days') AS changed_start FROM ver;
SELECT isnt(changed_start, invoice_id, 'one microsecond at the start is distinct') FROM bill08_boundaries, bill08_default_seller;
SELECT isnt(public.saas_issue_invoice_v1(pg_temp.uid(1), small, 'default-seller-vat', 30,
  '2026-12-01 00:00:00.000001Z', '2027-01-01 00:00:00.000002Z', now() + interval '31 days'),
  invoice_id, 'one microsecond at the end is distinct') FROM ver, bill08_default_seller;
SELECT is((SELECT count(*) FROM saas_invoices WHERE lines #>> '{0,kind}' = 'default-seller-vat'), 3::bigint,
  'only distinct periods issue invoices');
SELECT is((SELECT count(*) FROM saas_invoices), (SELECT max(sequence_no) FROM saas_invoices), 'replay leaves no number gaps');
SELECT is(to_regprocedure('public.saas_invoices_json_v1(uuid,text,integer)'), NULL::regprocedure, 'no competing overload');
SELECT pg_temp.act_as(pg_temp.uid(11));
CREATE TEMP TABLE bill08_page AS SELECT api.saas_invoices_json_v1(NULL, NULL, 2, NULL) AS first_page;
SELECT ok((first_page->>'has_more')::boolean AND first_page->>'cursor' IS NOT NULL
  AND (first_page #>> '{rows,0,total}')::numeric = 34.50 AND (first_page #>> '{rows,1,total}')::numeric = 23,
  'cursor rows include totals in descending sequence order') FROM bill08_page;
SELECT ok(row_json @> '{"total":11.50,"taxes":[{"taxable_amount":10,"tax_amount":1.50,"code":"vat"}]}'::jsonb,
  'next page includes the original total and tax line at tied issuance times')
FROM (SELECT api.saas_invoices_json_v1(NULL, NULL, 2, first_page->>'cursor') #> '{rows,0}' AS row_json FROM bill08_page) q;
SELECT ok(doc->'invoices' = doc #> '{invoice_page,rows}' AND doc->'events' @> jsonb_build_array(
  jsonb_build_object('actor_user_id', pg_temp.uid(11), 'event_type', 'invoice.issued')),
  'billing overview retains the invoice array, page and actor IDs') FROM (SELECT api.saas_billing_overview_v1() AS doc) q;
RESET ROLE;

CREATE TEMP TABLE bill08_replay AS
SELECT public.saas_issue_invoice_tax_v1(pg_temp.uid(1), (SELECT small FROM ver), 'replay-idempotency', 10,
  now(), now() + interval '1 month', now()) AS invoice_id;
SELECT is((public.saas_invoice_zatca_transition_v1((SELECT invoice_id FROM bill08_replay), 'prepare',
  gen_random_uuid(), 'qr-data', '<Invoice/>', NULL, 'bill08-replay-key')->>'zatca_status'), 'prepared',
  'the first ZATCA operation stores its lifecycle state');
SELECT is(public.saas_invoice_zatca_transition_v1(invoice_id, 'prepare', p_operation_key => 'bill08-noop')->>'already_processed',
  'true', 'a new key at the current state is a no-op') FROM bill08_replay;
SELECT is(public.saas_invoice_zatca_transition_v1(invoice_id, 'submit', p_operation_key => 'bill08-noop')->>'zatca_status',
  'prepared', 'the no-op key cannot later submit the invoice') FROM bill08_replay;
CREATE TEMP TABLE bill08_replay_before AS
SELECT zatca_status, zatca_lifecycle_version FROM saas_invoices WHERE id = (SELECT invoice_id FROM bill08_replay);
SELECT is((public.saas_invoice_zatca_transition_v1((SELECT invoice_id FROM bill08_replay), 'submit',
  NULL, NULL, NULL, NULL, 'bill08-replay-key')->>'zatca_status'), 'prepared',
  'replaying an operation key returns its original lifecycle result');
SELECT is((SELECT zatca_status FROM saas_invoices WHERE id = (SELECT invoice_id FROM bill08_replay)),
  (SELECT zatca_status FROM bill08_replay_before),
  'replaying an operation key cannot mutate the invoice lifecycle');
SELECT is((SELECT zatca_lifecycle_version FROM saas_invoices WHERE id = (SELECT invoice_id FROM bill08_replay)),
  (SELECT zatca_lifecycle_version FROM bill08_replay_before),
  'replaying an operation key cannot increment the lifecycle version');
SELECT is((SELECT zatca_lifecycle_version FROM saas_invoices WHERE id = (SELECT invoice_id FROM bill08_replay)),
  1, 'neither kind of replay advances the preparation version');
SELECT is((SELECT count(*) FROM saas_invoice_zatca_events
  WHERE invoice_id = (SELECT invoice_id FROM bill08_replay) AND operation_key = 'bill08-replay-key'), 1::bigint,
  'a replayed operation key has one audit event');

-- Cross-currency upgrades convert the old price once and tax the difference in the target currency.
SELECT public.saas_start_subscription_v1(pg_temp.uid(2), small, 'month', NULL, 0, FALSE, now()) FROM ver;
INSERT INTO saas_plans (id, plan_key, name_en, name_ar, status)
VALUES (pg_temp.uid(71), 'bill08_usd', 'USD', 'دولار', 'active');
INSERT INTO saas_plan_versions (id, plan_id, version, currency, price_month, published_at)
VALUES (pg_temp.uid(72), pg_temp.uid(71), 1, 'USD', 100, now());
SELECT throws_ok($$ SELECT public.saas_plan_change_quote_v1(pg_temp.uid(2), pg_temp.uid(72), 'month', now()) $$,
  '22023', 'saas_fx_currency_mismatch', 'missing FX permission is rejected before tax resolution');
SELECT pg_temp.act_as(pg_temp.uid(13));
SELECT lives_ok($$ SELECT api.saas_save_tax_configuration_v1(jsonb_build_object(
  'organization_id', pg_temp.uid(2), 'code', 'sa', 'country_code', 'SA', 'currency', 'SAR',
  'vat_number_pattern', '^3[0-9]{13}3$', 'rate', 0.12)) $$, 'platform staff can set B’s tax rate');
SELECT lives_ok($$ SELECT api.saas_save_billing_settings_v1(
  '{"fx_policy":{"mode":"explicit_rates","rates":{"SAR_USD":0.25}}}', true) $$, 'the v2 writer enables the FX pair');
SELECT pg_temp.act_as(pg_temp.uid(12));
SELECT ok(api.saas_change_plan_v1(pg_temp.uid(72), 'month', 1) @>
  '{"currency":"USD","charge_now":22.50,"tax_now":2.70,"total_now":25.20}'::jsonb,
  'FX upgrade quotes 12% tenant VAT on 100 USD minus 310 SAR at 0.25');
SELECT ok(api.saas_invoices_json_v1() #> '{rows,0}' @>
  '{"currency":"USD","total":25.20,"taxes":[{"currency":"USD","tax_amount":2.70}]}'::jsonb,
  'the issued invoice and tax line agree with the FX quote');
SELECT pg_temp.act_as(pg_temp.uid(13));
SELECT lives_ok($$ SELECT api.saas_save_billing_settings_v1('{"fx_policy":{"rates":{}}}', true) $$,
  'platform withdraws the SAR to USD rate');
SELECT pg_temp.act_as(pg_temp.uid(11));
SELECT throws_ok($$ SELECT api.saas_change_plan_v1(pg_temp.uid(72), 'month',
  (api.saas_billing_overview_v1() #>> '{subscription,version}')::integer) $$,
  '22023', 'saas_fx_currency_mismatch', 'A cannot switch to USD after the rate is withdrawn');
RESET ROLE;
SELECT is((public.saas_tax_configuration_v1(pg_temp.uid(1), 'SAR')->>'rate')::numeric, 0.15,
  'changing B’s rate leaves A’s jurisdiction intact');
SELECT is(public.saas_tax_configuration_v1(pg_temp.uid(2), 'SAR'), NULL::jsonb,
  'the jurisdiction currency cannot authorize an unapproved switch back to SAR');
CREATE TEMP TABLE bill08_due AS
SELECT current_period_end AS due FROM saas_subscriptions WHERE organization_id = pg_temp.uid(2);
SELECT public.saas_billing_run_v1(due) FROM bill08_due;
SELECT is((SELECT status FROM saas_billing_run_receipts WHERE organization_id = pg_temp.uid(2)
  AND subscription_period_end = (SELECT due FROM bill08_due) AND attempt_count = 1), 'succeeded',
  'the existing USD subscription renews on its first attempt without an FX rate');
SELECT is((SELECT count(*) FROM saas_invoices i JOIN saas_invoice_tax_rows t ON t.invoice_id = i.id
  WHERE i.organization_id = pg_temp.uid(2) AND i.period_start = (SELECT due FROM bill08_due)
    AND i.plan_version_id = pg_temp.uid(72) AND i.currency = 'USD' AND i.total = 112
    AND t.currency = 'USD' AND t.taxable_amount = 100 AND t.rate = 0.12 AND t.tax_amount = 12),
  1::bigint, 'the USD renewal records one full-price invoice and its 12% VAT line');

SELECT * FROM finish();
ROLLBACK;
