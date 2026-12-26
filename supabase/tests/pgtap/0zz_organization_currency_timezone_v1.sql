-- Server functions use the currency and time zone of the organization, else the platform default.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT plan(38);

CREATE TEMP TABLE ids AS SELECT
  gen_random_uuid() AS org_a, gen_random_uuid() AS org_b, gen_random_uuid() AS driver_a, gen_random_uuid() AS driver_b,
  gen_random_uuid() AS admin_a, gen_random_uuid() AS admin_b,
  gen_random_uuid() AS client_a, gen_random_uuid() AS branch_a, gen_random_uuid() AS run_a,
  gen_random_uuid() AS ship_plain, gen_random_uuid() AS ship_usd,
  gen_random_uuid() AS stop_plain, gen_random_uuid() AS stop_usd,
  gen_random_uuid() AS profile, gen_random_uuid() AS request, gen_random_uuid() AS offer, gen_random_uuid() AS award,
  gen_random_uuid() AS contract, gen_random_uuid() AS package;
GRANT SELECT ON ids TO authenticated;
CREATE FUNCTION pg_temp.id(p_name text) RETURNS uuid LANGUAGE sql AS $$ SELECT (to_jsonb(i)->>p_name)::uuid FROM ids i $$;
CREATE FUNCTION pg_temp.as_user(p_user uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', p_user)::text, true);
END $$;

-- A known platform default. Organization A chooses its own values, organization B follows the default.
SELECT public.upsert_settings_value_v1('tenant_currency', 'global', NULL, '{"iso_code":"SAR"}', 'test', 1, 'test');
SELECT public.upsert_settings_value_v1('tenant_default_timezone', 'global', NULL, '{"iana":"Asia/Riyadh"}', 'test', 1, 'test');
INSERT INTO public.organizations (id, name, slug)
SELECT org_a, 'Org currency A', 'org-currency-a-' || left(org_a::text, 8) FROM ids
UNION ALL SELECT org_b, 'Org currency B', 'org-currency-b-' || left(org_b::text, 8) FROM ids;
SELECT public.upsert_settings_value_v1('tenant_currency', 'tenant', org_a, '{"iso_code":"AED"}', 'test', 1, 'test') FROM ids;
SELECT public.upsert_settings_value_v1('tenant_default_timezone', 'tenant', org_a, '{"iana":"Asia/Dubai"}', 'test', 1, 'test') FROM ids;

INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type)
SELECT pg_temp.id(u.name), pg_temp.id(u.org), u.name || '-' || left(pg_temp.id(u.name)::text, 8) || '@example.com', u.name, u.type, 'tenant'
FROM (VALUES ('driver_a', 'org_a', 'driver'), ('driver_b', 'org_b', 'driver'),
             ('admin_a', 'org_a', 'ops_admin'), ('admin_b', 'org_b', 'ops_admin')) u(name, org, type);
SELECT public.provision_rbac_roles_from_templates_v1(pg_temp.id(o), ARRAY['driver', 'ops_admin'], pg_temp.id(a))
FROM (VALUES ('org_a', 'admin_a'), ('org_b', 'admin_b')) x(o, a);
INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
SELECT u.organization_id, u.id, r.id, u.id FROM public.users u
JOIN public.rbac_roles r ON r.organization_id = u.organization_id AND r.key = u.user_type
WHERE u.organization_id IN (pg_temp.id('org_a'), pg_temp.id('org_b'))
ON CONFLICT DO NOTHING;

-- Helper
SELECT is(public.organization_currency_v1(pg_temp.id('org_a')), 'AED', 'the own currency is in force');
SELECT is(public.organization_currency_v1(pg_temp.id('org_b')), 'SAR', 'without one, the platform default');
SELECT is(public.organization_currency_v1(NULL), 'SAR', 'also without an organization');
SELECT ok(NOT has_function_privilege('authenticated', 'public.organization_currency_v1(uuid)', 'EXECUTE')
      AND NOT has_function_privilege('anon', 'public.organization_currency_v1(uuid)', 'EXECUTE'), 'users may not ask for other organizations');

-- Driver wallet: every driver earned 100 AED and 40 SAR
SELECT public.record_finance_event_v1(jsonb_build_object(
  'organization_id', pg_temp.id(d.org), 'event_type', 'payout', 'direction', 'in', 'amount', c.amount, 'currency', c.currency,
  'account_type', 'driver_wallet', 'account_id', pg_temp.id(d.driver), 'subject_type', 'driver_shift', 'subject_id', pg_temp.id(d.driver),
  'idempotency_key', 'currency-test-' || d.driver || c.currency))
FROM (VALUES ('org_a', 'driver_a'), ('org_b', 'driver_b')) d(org, driver), (VALUES ('AED', 100), ('SAR', 40)) c(currency, amount);
CREATE FUNCTION pg_temp.wallet(p_org text, p_driver text, p_currency text DEFAULT NULL) RETURNS text LANGUAGE sql AS $$
  SELECT concat_ws(' ', s->>'currency', s->>'ledger_balance_sar', s->>'pending_withdrawal_sar', s->>'available_sar')
    FROM public.compute_fieldops_wallet_summary_v1(pg_temp.id(p_org), pg_temp.id(p_driver), p_currency) s
$$;
SELECT is(pg_temp.wallet('org_a', 'driver_a'), 'AED 100 0 100', 'the wallet counts the own currency');
SELECT is(pg_temp.wallet('org_b', 'driver_b'), 'SAR 40 0 40', 'or the platform default');
SELECT is(pg_temp.wallet('org_a', 'driver_a', 'sar'), 'SAR 40 0 40', 'a currency in the call still wins');

-- A withdrawal from before this migration has no currency. It was checked against SAR.
SELECT public.log_decision(
  p_organization_id := pg_temp.id('org_a'), p_decision_category := 'fieldops_wallet_withdraw',
  p_resource_type := 'wallet_withdraw', p_resource_id := gen_random_uuid(), p_decision_point := 'request_withdraw',
  p_decision_outcome := 'requested', p_performed_by_system := 'fieldops_mobile_v2',
  p_decision_inputs := jsonb_build_object('amount_sar', 15, 'actor_user_id', pg_temp.id('driver_a')));
SELECT public.backfill_driver_withdrawal_tasks_v1();
SELECT is(pg_temp.wallet('org_a', 'driver_a'), 'AED 100 0 100', 'an old withdrawal does not reduce the AED balance');
SELECT is(pg_temp.wallet('org_a', 'driver_a', 'SAR'), 'SAR 40 15 25', 'it reduces the SAR balance');

SELECT pg_temp.as_user(pg_temp.id('driver_a'));
SET LOCAL ROLE authenticated;
SELECT is(api.resolve_fieldops_wallet_v1()->'latest_withdrawal', 'null'::jsonb, 'the AED wallet does not show it');
SELECT is(api.request_fieldops_wallet_withdraw_v1(60, gen_random_uuid())->>'state', 'requested', 'a driver withdraws from the AED balance');
SELECT is(api.resolve_fieldops_wallet_v1()->'wallet'->>'currency', 'AED', 'the wallet names its currency');
SELECT is(api.resolve_fieldops_wallet_v1()->'wallet'->>'balance_sar', '40', 'the withdrawal reduces the balance');
SELECT is(api.resolve_fieldops_wallet_v1() #>> '{latest_withdrawal,currency}', 'AED', 'the withdrawal records its currency');
SELECT throws_ok($q$SELECT api.request_fieldops_wallet_withdraw_v1(41, gen_random_uuid())$q$, '22023', NULL, 'no more than the AED balance can be withdrawn');
SELECT is(api.resolve_fieldops_settlements_v1()->'summary'->>'currency', 'AED', 'an empty settlement list is in the own currency');
RESET ROLE;

-- Settlements
INSERT INTO public.settlement_batches (organization_id, kind, scope_type, subject_type, subject_id, status, metadata)
SELECT org_a, 'payout', 'driver_shift', 'driver', driver_a, 'open', m
FROM ids, (VALUES ('{"title":"plain"}'::jsonb), ('{"title":"stored","currency":"USD"}')) v(m);
SET LOCAL ROLE authenticated;
SELECT is((SELECT string_agg(s->>'title' || ' ' || (s->>'currency'), ', ' ORDER BY s->>'title')
             FROM jsonb_array_elements(api.resolve_fieldops_settlements_v1()->'settlements') s),
  'plain AED, stored USD', 'a batch keeps a stored currency, otherwise the own one is used');
RESET ROLE;

-- Payment terms
CREATE FUNCTION pg_temp.terms(p_org text, p_currency text) RETURNS text LANGUAGE sql AS $$
  SELECT public.resolve_route_stop_payment_terms_v1(pg_temp.id(p_org), NULL, NULL, NULL, 10, p_currency)->>'currency'
$$;
SELECT set_config('request.jwt.claims', '', true), set_config('request.jwt.claim.sub', '', true), set_config('request.jwt.claim.role', '', true);
SELECT public.upsert_settings_value_v1('cod_policy', 'tenant', pg_temp.id(o),
  (SELECT s.cached_value - 'currency' FROM public.settings s WHERE s.category = 'cod_policy' AND s.scope_type = 'global'), 'test', 1, 'test')
FROM (VALUES ('org_a'), ('org_b')) x(o);
SELECT is(pg_temp.terms('org_a', NULL), 'AED', 'payment terms use the own currency');
SELECT is(pg_temp.terms('org_b', NULL), 'SAR', 'or the platform default');
SELECT is(pg_temp.terms('org_a', 'KWD'), 'KWD', 'the currency stored on the shipment wins');

-- Prices
CREATE FUNCTION pg_temp.quote(p_context jsonb, p_policy jsonb DEFAULT '{}') RETURNS text LANGUAGE sql AS $$
  SELECT currency FROM public.compute_pricing_quote_v1(p_context, p_policy)
$$;
SELECT is(pg_temp.quote(jsonb_build_object('organization_id', pg_temp.id('org_a'))), 'AED', 'a price uses the own currency');
SELECT is(pg_temp.quote(jsonb_build_object('organization_id', pg_temp.id('org_b'))), 'SAR', 'or the platform default');
SELECT is(pg_temp.quote(jsonb_build_object('organization_id', pg_temp.id('org_a')), '{"currency":"USD"}'), 'USD', 'the pricing policy wins');
SELECT is(pg_temp.quote('{"organization_id":"none"}'), 'SAR', 'a malformed organization gives the platform default');
SELECT public.upsert_settings_value_v1('pricing_policy', 'tenant', pg_temp.id('org_a'),
  (SELECT s.cached_value - 'currency' FROM public.settings s WHERE s.category = 'pricing_policy' AND s.scope_type = 'global'), 'test', 1, 'test');
SELECT ok(public.quote_and_promise_v1(jsonb_build_object('organization_id', pg_temp.id('org_a')), gen_random_uuid(), 'delivery', 'standard')::text
  LIKE '%"currency": "AED"%', 'a full quote passes the organization on');

-- Stop detail: 20:30 UTC is 00:30 in Dubai and 23:30 in Riyadh
INSERT INTO public.clients (id, organization_id, name, slug) SELECT client_a, org_a, 'Client', 'org-currency-' || left(client_a::text, 8) FROM ids;
INSERT INTO public.branches (id, organization_id, name, code, branch_type) SELECT branch_a, org_a, 'Branch', left(branch_a::text, 8), 'warehouse' FROM ids;
INSERT INTO public.shipments (id, organization_id, client_id, service_type, tracking_number, box_count, status, cod_amount, cod_currency)
SELECT ship_plain, org_a, client_a, 'delivery', 'CUR-' || left(ship_plain::text, 8), 1, 'pending', 10, NULL::text FROM ids
UNION ALL SELECT ship_usd, org_a, client_a, 'delivery', 'CUR-' || left(ship_usd::text, 8), 1, 'pending', 10, 'USD' FROM ids;
INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date)
SELECT run_a, org_a, branch_a, driver_a, 'in_progress', CURRENT_DATE FROM ids;
INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, sequence_order, planned_window_start_at)
SELECT stop_plain, org_a, run_a, client_a, ship_plain, 1, '2026-01-10 20:30+00'::timestamptz FROM ids
UNION ALL SELECT stop_usd, org_a, run_a, client_a, ship_usd, 2, '2026-01-10 20:30+00' FROM ids;
SELECT pg_temp.as_user(pg_temp.id('driver_a'));
SELECT is(public.resolve_fieldops_stop_detail_base_v1(pg_temp.id('stop_plain')) #>> '{cod,currency}', 'AED', 'a stop without a stored currency uses the own one');
SELECT is(public.resolve_fieldops_stop_detail_base_v1(pg_temp.id('stop_usd')) #>> '{cod,currency}', 'USD', 'a stored currency wins');
SELECT ok(public.resolve_fieldops_stop_detail_base_v1(pg_temp.id('stop_plain'))::text LIKE '%"00:30"%', 'the time window is in the own time zone');
SELECT public.log_decision(
  p_organization_id := pg_temp.id('org_a'), p_decision_category := 'fieldops_wallet_withdraw', p_resource_type := 'route_stop',
  p_resource_id := pg_temp.id('stop_plain'), p_decision_point := 'arrive', p_decision_outcome := 'arrived', p_performed_by_system := 'test');
SELECT ok((SELECT count(*) > 0 AND bool_and(e->>'time' = to_char(d.timestamp AT TIME ZONE 'Asia/Dubai', 'HH24:MI'))
             FROM jsonb_array_elements(public.resolve_fieldops_stop_detail_base_v1(pg_temp.id('stop_plain'))->'timeline') e
             JOIN public.decision_log d ON d.id = (e->>'id')::uuid), 'so are the times of events');
SELECT ok(pg_get_functiondef(p) NOT LIKE '%Riyadh%', p::text || ' has no fixed time zone')
FROM unnest(ARRAY['public.resolve_fieldops_stop_detail_contact_base_v1(uuid,text,jsonb)', 'public.resolve_fieldops_cash_drop_v1(text,jsonb)',
                  'public.resolve_fieldops_eor_v1(text,jsonb)']::regprocedure[]) p;

-- Marketplace: A pays, B delivers, nobody agreed on a currency, and B completes the settlement
INSERT INTO public.marketplace_participant_profiles (id, organization_id, participant_type_key, display_name) SELECT profile, org_b, 'freelancer_driver', 'Supplier' FROM ids;
INSERT INTO public.marketplace_requests (id, requester_organization_id, request_kind_key, title, status) SELECT request, org_a, 'capacity_block', 'Request', 'completed' FROM ids;
INSERT INTO public.marketplace_offers (id, request_id, supplier_participant_profile_id, supplier_organization_id, pricing) SELECT offer, request, profile, org_b, '{"amount":91}' FROM ids;
INSERT INTO public.marketplace_awards (id, request_id, offer_id, requester_organization_id, supplier_organization_id, supplier_participant_profile_id) SELECT award, request, offer, org_a, org_b, profile FROM ids;
INSERT INTO public.marketplace_contracts (id, request_id, award_id, requester_organization_id, supplier_organization_id, supplier_participant_profile_id, status, settlement_mode_key)
SELECT contract, request, award, org_a, org_b, profile, 'completed', 'auto_recorded_internal' FROM ids;
INSERT INTO public.marketplace_work_packages (id, contract_id, request_id, award_id, requester_organization_id, supplier_organization_id, supplier_participant_profile_id, status)
SELECT package, contract, request, award, org_a, org_b, profile, 'completed' FROM ids;
CREATE FUNCTION pg_temp.booked() RETURNS text LANGUAGE sql AS $$
  SELECT string_agg(DISTINCT currency, ',') || ' ' || count(*) FROM public.finance_events WHERE subject_id = pg_temp.id('contract')
$$;
SELECT pg_temp.as_user(pg_temp.id('admin_b'));
SET LOCAL ROLE authenticated;
SELECT is(public.marketplace_settlement_finalize_v1(pg_temp.id('package'), pg_temp.id('contract'))->>'status', 'settled', 'the supplier can settle');
RESET ROLE;
SELECT is(pg_temp.booked(), 'AED 2', 'both sides are booked in the currency of the payer');
SELECT set_config('request.jwt.claims', '', true), set_config('request.jwt.claim.sub', '', true), set_config('request.jwt.claim.role', '', true);
SELECT public.upsert_settings_value_v1('tenant_currency', 'tenant', pg_temp.id('org_a'), '{"iso_code":"USD"}', 'test', 1, 'test');
SELECT pg_temp.as_user(pg_temp.id('admin_b'));
SET LOCAL ROLE authenticated;
SELECT is(public.marketplace_settlement_reverse_v1(pg_temp.id('package'), 'test')->>'status', 'completed', 'the settlement is reversed after the payer changed currency');
RESET ROLE;
SELECT is(pg_temp.booked(), 'AED 4', 'in the currency that was booked');

-- Service catalog of a new organization
SELECT set_config('request.jwt.claims', '', true), set_config('request.jwt.claim.sub', '', true), set_config('request.jwt.claim.role', '', true);
SELECT public.bootstrap_tenant_service_catalog_defaults_v1(pg_temp.id('org_a'), '{"service_catalog_defaults":{"branch":{"code":"own"}}}', 'test');
SELECT public.bootstrap_tenant_service_catalog_defaults_v1(pg_temp.id('org_a'),
  '{"service_catalog_defaults":{"branch":{"code":"policy","timezone":"Asia/Kuwait"},"offerings":[{"level_key":"standard","currency":"KWD"}]}}', 'test');
CREATE FUNCTION pg_temp.catalog(p_code text) RETURNS text LANGUAGE sql AS $$
  SELECT b.timezone || ' ' || string_agg(DISTINCT so.metadata->>'currency', ',')
    FROM public.branches b JOIN public.service_offerings so ON so.branch_id = b.id
   WHERE b.organization_id = pg_temp.id('org_a') AND b.code = p_code GROUP BY b.timezone
$$;
SELECT is(pg_temp.catalog('own'), 'Asia/Dubai USD', 'the catalog uses the own currency and time zone');
SELECT is(pg_temp.catalog('policy'), 'Asia/Kuwait KWD', 'values of the onboarding policy win');

SELECT * FROM finish();
ROLLBACK;
