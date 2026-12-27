-- Finance decides driver withdrawals: V2 requests become tasks, pay comes from driver_wallet only, and only
-- finance staff of the same tenant can finish a request.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(72);

CREATE FUNCTION pg_temp.act_as(p_user uuid, p_role text DEFAULT 'authenticated')
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true);
  PERFORM set_config('request.jwt.claim.role', p_role, true);
  PERFORM set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', p_user, 'role', p_role))::text, true);
END;
$$;

CREATE TEMP TABLE f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS other_org, gen_random_uuid() AS driver,
  gen_random_uuid() AS finance, gen_random_uuid() AS viewer, gen_random_uuid() AS outsider, gen_random_uuid() AS client,
  gen_random_uuid() AS client_user, gen_random_uuid() AS k1, gen_random_uuid() AS k2, gen_random_uuid() AS k3,
  gen_random_uuid() AS legacy_key, NULL::uuid AS t1, NULL::uuid AS t2, NULL::uuid AS t3;
GRANT SELECT, UPDATE ON f TO authenticated;

INSERT INTO public.organizations(id, name, slug)
  SELECT org, 'Withdrawal fixture', 'pgt-wd-' || org FROM f UNION ALL SELECT other_org, 'Other fixture', 'pgt-wd-' || other_org FROM f;
INSERT INTO public.clients(id, organization_id, name, slug, sla_tier, status, settings_override)
  SELECT client, org, 'Fixture client', 'pgt-wd-' || left(client::text, 8), 'standard', 'active', '{}' FROM f;
INSERT INTO public.users(id, organization_id, access_scope_id, email, full_name, user_type, status, access_scope_type)
  SELECT u.id, u.o, u.c, u.id || '@example.test', u.name, u.kind, 'active', u.scope
  FROM f, LATERAL (VALUES
    (driver, org, NULL::uuid, 'Fixture driver', 'driver', 'tenant'), (finance, org, NULL, 'Fixture finance', 'ops_admin', 'tenant'),
    (viewer, org, NULL, 'Fixture viewer', 'finance_viewer', 'tenant'),
    (outsider, other_org, NULL, 'Outside finance', 'ops_admin', 'tenant'),
    (client_user, org, client, 'Client user', 'client_admin', 'client')) u(id, o, c, name, kind, scope);
INSERT INTO public.driver_profiles(organization_id, user_id, driver_code, status) SELECT org, driver, 'PGT-1', 'active' FROM f;
INSERT INTO public.driver_profiles(organization_id, user_id, driver_code, status) SELECT org, finance, 'PGT-2', 'active' FROM f;
INSERT INTO public.rbac_user_role_assignments(organization_id, user_id, role_id)
  SELECT u.o, u.id, r.role_id FROM f, LATERAL (VALUES (driver, org, 'driver'), (finance, org, 'ops_admin'), (outsider, other_org, 'ops_admin')) u(id, o, role),
  LATERAL public.provision_rbac_roles_from_templates_v1(u.o, ARRAY[u.role], NULL) r ON CONFLICT DO NOTHING;

-- COD cash the driver holds is not the driver's money.
SELECT public.record_finance_event_v1(jsonb_build_object('organization_id', org, 'event_type', 'cod_collected', 'direction', 'in',
  'amount', 900, 'currency', 'SAR', 'account_type', 'driver', 'account_id', driver, 'idempotency_key', 'pgt-cod-' || driver)) FROM f;

-- Grants
SELECT ok(has_function_privilege('authenticated', sig, 'EXECUTE') AND NOT has_function_privilege('anon', sig, 'EXECUTE'), sig || ' is for signed-in callers only')
FROM unnest(ARRAY['api.ui_list_driver_withdrawals_v1(integer)', 'api.decide_driver_withdrawal_v1(uuid,text,text,text,text)',
  'api.adjust_driver_wallet_v1(uuid,text,numeric,text,text,text)', 'public.request_fieldops_wallet_withdraw_v1(integer,uuid)']) sig;
SELECT ok(NOT has_function_privilege('authenticated', sig, 'EXECUTE') AND NOT has_function_privilege('anon', sig, 'EXECUTE'), sig || ' is internal')
FROM unnest(ARRAY['public.create_task_as_service_v1(jsonb)', 'public.backfill_driver_withdrawal_tasks_v1()',
  'public.compute_fieldops_wallet_summary_v1(uuid,uuid,text)', 'public.driver_withdrawal_state_v1(public.tasks)']) sig;

SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(driver) FROM f;
SELECT is(api.resolve_fieldops_wallet_v1()#>>'{wallet,balance_sar}', '0', 'COD cash in the driver''s hands is not shown as pay');
SELECT throws_ok(format('SELECT api.request_fieldops_wallet_withdraw_v1(10, %L)', k1), '22023', NULL, 'COD cash cannot be withdrawn') FROM f;

-- Crediting the wallet
SELECT throws_ok(format('SELECT api.adjust_driver_wallet_v1(%L, ''in'', 10, ''SAR'', ''self'', ''d'')', driver), '42501', NULL, 'a driver cannot credit a wallet') FROM f;
SELECT pg_temp.act_as(viewer) FROM f;
SELECT throws_ok(format('SELECT api.adjust_driver_wallet_v1(%L, ''in'', 10, ''SAR'', ''x'', ''v'')', driver), '42501', NULL, 'a finance viewer cannot credit a wallet') FROM f;
SELECT pg_temp.act_as(outsider) FROM f;
SELECT throws_ok(format('SELECT api.adjust_driver_wallet_v1(%L, ''in'', 10, ''SAR'', ''x'', ''o'')', driver), 'P0002', 'driver_wallet_driver_not_found', 'another tenant''s driver is not found') FROM f;
SELECT pg_temp.act_as(finance) FROM f;
SELECT throws_ok(format('SELECT api.adjust_driver_wallet_v1(%L, ''in'', 10, ''SAR'', ''x'', ''own'')', finance), '42501', 'driver_wallet_adjustment_own_wallet', 'finance staff cannot credit themselves') FROM f;
SELECT throws_ok(format('SELECT api.adjust_driver_wallet_v1(%L, ''in'', 10, ''SAR'', '' '', ''r'')', driver), '22023', 'driver_wallet_reason_required', 'a wallet entry needs a reason') FROM f;
SELECT throws_ok(format('SELECT api.adjust_driver_wallet_v1(%L, ''in'', 10, ''XXX'', ''x'', ''c'')', driver), '22023', 'driver_wallet_invalid_currency', 'an unknown currency is refused') FROM f;
SELECT is(api.adjust_driver_wallet_v1(driver, 'in', 100.75, 'SAR', 'Week 1 pay', 'credit')#>>'{wallet,available}', '100.75', 'finance credits a wallet') FROM f;
SELECT is(api.adjust_driver_wallet_v1(driver, 'in', 100.75, 'SAR', 'Week 1 pay', 'credit')->>'status', 'existing', 'a retried credit is posted once') FROM f;
SELECT throws_ok(format('SELECT api.adjust_driver_wallet_v1(%L, ''in'', 5, ''SAR'', ''Week 1 pay'', ''credit'')', driver), '23505', NULL, 'a changed retry is a conflict') FROM f;
SELECT throws_ok(format('SELECT api.adjust_driver_wallet_v1(%L, ''out'', 101, ''SAR'', ''x'', ''big'')', driver), '23514', NULL, 'a deduction cannot overdraw the wallet') FROM f;

-- Requests
SELECT pg_temp.act_as(driver) FROM f;
SELECT is(api.resolve_fieldops_wallet_v1()#>>'{wallet,balance_sar}', '100', 'the app rounds down');
UPDATE f SET t1 = (api.request_fieldops_wallet_withdraw_v1(60, k1)->>'task_id')::uuid;
SELECT is((SELECT count(*) FROM public.tasks t WHERE t.id = f.t1 AND t.task_type_key = 'wallet_withdrawal_request' AND t.queue_key = 'finance' AND t.resource_id = f.driver), 1::bigint, 'a request makes a finance task') FROM f;
SELECT is(api.request_fieldops_wallet_withdraw_v1(60, k1)->>'state', 'replayed', 'the same key is one request') FROM f;
SELECT is((SELECT count(*) FROM public.tasks t WHERE t.task_type_key = 'wallet_withdrawal_request'), 1::bigint, 'a retry makes no second task');
SELECT is(api.resolve_fieldops_wallet_v1()#>>'{latest_withdrawal,state}', 'requested', 'the driver sees it waiting');
SELECT is(api.resolve_fieldops_wallet_v1()#>>'{wallet,balance_sar}', '40', 'the requested money is held');
SELECT throws_ok(format('SELECT api.request_fieldops_wallet_withdraw_v1(41, %L)', k2), '22023', NULL, 'held money cannot be asked for twice') FROM f;
SELECT throws_ok('SELECT api.ui_list_driver_withdrawals_v1()', '42501', NULL, 'a driver cannot list withdrawals');
SELECT throws_ok(format('SELECT api.decide_driver_withdrawal_v1(%L, ''approve'', ''d'')', t1), '42501', NULL, 'a driver cannot approve') FROM f;
SELECT throws_ok(format('SELECT api.transition_task_v1(%L, ''completed'', NULL, ''{}'', ''sneak'')', t1), '42501', 'driver_withdrawal_finance_decision_required', 'the shared task action cannot finish a request') FROM f;
SELECT throws_ok(format('SELECT api.transition_task_v1(%L, ''rejected'', NULL, ''{}'', ''sneak2'')', t1), '42501', 'driver_withdrawal_finance_decision_required', 'nor refuse it') FROM f;

-- Not even a server function may write the decision, or change what was asked for.
RESET ROLE;
SELECT throws_ok(format('UPDATE public.tasks SET %s WHERE id = %L', change, t1), '42501', 'driver_withdrawal_finance_decision_required', what || ' cannot be changed')
FROM f, LATERAL (VALUES ('the decision', $$metadata = metadata || '{"withdrawal_decision":"approved"}'$$),
  ('the payout', $$metadata = metadata || '{"payout_finance_event_id":"x"}'$$), ('the payment reference', $$metadata = metadata || '{"payment_reference":"x"}'$$),
  ('the amount', $$metadata = metadata || '{"requested_amount":1}'$$), ('the currency', $$metadata = metadata - 'currency'$$),
  ('the driver', format('resource_id = %L', finance)), ('the cancel time', 'canceled_at = now()')) v(what, change);
SELECT lives_ok(format('UPDATE public.tasks SET priority = 5, assigned_to = %L, metadata = metadata || %L WHERE id = %L', finance, '{"note":"x"}', t1), 'other details can be changed') FROM f;
SELECT throws_ok(format('SELECT public.create_task_as_service_v1(%L)', jsonb_build_object('task_type_key', 'wallet_withdrawal_request', 'resource_type', 'user',
  'resource_id', driver, 'idempotency_key', 'preset-' || k, 'actor_system', 'pgtap', 'context', jsonb_build_object('organization_id', org),
  'metadata', jsonb_build_object('requested_amount', 5, 'currency', 'SAR', k, 'approved'))), '42501', 'driver_withdrawal_finance_decision_required', 'a new request cannot carry ' || k)
FROM f, unnest(ARRAY['withdrawal_decision', 'payout_finance_event_id', 'payment_reference']) k;
SELECT is((SELECT count(*) FROM public.tasks t, f WHERE t.organization_id = f.org AND t.task_type_key = 'wallet_withdrawal_request'), 1::bigint, 'and none is made');
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(driver) FROM f;
SELECT lives_ok(format('SELECT api.transition_task_v1(%L, ''in_progress'', NULL, ''{"withdrawal_decision":"approved"}'', ''sneak3'')', t1), 'starting the task is allowed') FROM f;

-- Who may see and decide
SELECT pg_temp.act_as(outsider) FROM f;
SELECT is(api.ui_list_driver_withdrawals_v1()->>'total', '0', 'another tenant sees none');
SELECT throws_ok(format('SELECT api.decide_driver_withdrawal_v1(%L, ''approve'', ''o'')', t1), 'P0002', 'driver_withdrawal_not_found', 'another tenant cannot decide') FROM f;
SELECT pg_temp.act_as(client_user) FROM f;
SELECT throws_ok('SELECT api.ui_list_driver_withdrawals_v1()', '42501', NULL, 'a client cannot list withdrawals');
SELECT throws_ok(format('SELECT api.decide_driver_withdrawal_v1(%L, ''approve'', ''c'')', t1), '42501', NULL, 'a client cannot decide') FROM f;
SELECT pg_temp.act_as(viewer) FROM f;
SELECT is(api.ui_list_driver_withdrawals_v1()#>>'{items,0,driver_name}', 'Fixture driver', 'a finance viewer sees the request');
SELECT is(api.ui_list_driver_withdrawals_v1()#>>'{items,0,wallet_balance}', '100.75', 'with the wallet balance');
SELECT throws_ok(format('SELECT api.decide_driver_withdrawal_v1(%L, ''approve'', ''v'')', t1), '42501', NULL, 'a finance viewer cannot decide') FROM f;

-- Decisions
SELECT pg_temp.act_as(finance) FROM f;
SELECT throws_ok(format('SELECT api.decide_driver_withdrawal_v1(%L, ''mark_paid'', ''p0'', NULL, ''BANK-1'')', t1), '55000', NULL, 'an unapproved request cannot be paid') FROM f;
SELECT throws_ok(format('SELECT api.decide_driver_withdrawal_v1(%L, ''refuse'', ''r0'')', t1), '22023', 'driver_withdrawal_reason_required', 'a refusal needs a reason') FROM f;
SELECT is(api.decide_driver_withdrawal_v1(t1, 'approve', 'a1')->>'state', 'approved', 'finance approves') FROM f;
SELECT is(api.decide_driver_withdrawal_v1(t1, 'approve', 'a1')->>'status', 'existing', 'a retried approval is recorded once') FROM f;
SELECT throws_ok(format('SELECT api.decide_driver_withdrawal_v1(%L, ''mark_paid'', ''p1'')', t1), '22023', 'driver_withdrawal_payment_reference_required', 'a payment needs its reference') FROM f;
SELECT is(api.decide_driver_withdrawal_v1(t1, 'mark_paid', 'p1', NULL, 'BANK-1')->>'state', 'paid', 'finance marks it paid') FROM f;
SELECT is(api.decide_driver_withdrawal_v1(t1, 'mark_paid', 'p1', NULL, 'BANK-1')->>'status', 'existing', 'a retried payment is recorded once') FROM f;
SELECT throws_ok(format('SELECT api.decide_driver_withdrawal_v1(%L, ''refuse'', ''late'', ''no'')', t1), '55000', NULL, 'a paid request cannot be refused') FROM f;
SELECT pg_temp.act_as(driver) FROM f;
SELECT is(api.resolve_fieldops_wallet_v1()#>>'{latest_withdrawal,state}', 'paid', 'the driver sees it paid');
SELECT is(api.ui_get_driver_wallet_summary_v1('SAR')->>'balance', '40.75', 'both apps read the same balance after payment');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.finance_events e, f WHERE e.organization_id = f.org AND e.account_type = 'driver_wallet' AND e.event_type = 'payout' AND e.amount = 60), 1::bigint, 'one payout is posted');
UPDATE public.tasks SET created_at = now() - interval '1 day' FROM f WHERE tasks.id = f.t1;
SET LOCAL ROLE authenticated;

UPDATE f SET t2 = (api.request_fieldops_wallet_withdraw_v1(30, k2)->>'task_id')::uuid;
SELECT pg_temp.act_as(finance) FROM f;
SELECT is(api.decide_driver_withdrawal_v1(t2, 'refuse', 'r2', 'Bank details are missing')->>'state', 'rejected', 'finance refuses') FROM f;
SELECT pg_temp.act_as(driver) FROM f;
SELECT is(api.resolve_fieldops_wallet_v1()#>>'{latest_withdrawal,reason}', 'Bank details are missing', 'the driver sees why');
SELECT is(api.resolve_fieldops_wallet_v1()#>>'{wallet,balance_sar}', '40', 'a refusal gives the money back');

-- A request from before this release, only in the decision log and checked against the wrong ledger.
RESET ROLE;
SELECT public.log_decision(org, 'fieldops_wallet_withdraw', 'wallet_withdraw', gen_random_uuid(), 'request_withdraw', 'requested',
  'fieldops_mobile_v2', legacy_key, jsonb_build_object('amount_sar', 800, 'actor_user_id', driver)) FROM f;
SELECT is(public.backfill_driver_withdrawal_tasks_v1(), 1, 'a logged request becomes a finance task');
SELECT is(public.backfill_driver_withdrawal_tasks_v1(), 0, 'only once');
UPDATE f SET t3 = (SELECT t.id FROM public.tasks t WHERE t.idempotency_key = 'fieldops:wallet-withdrawal:' || f.driver || ':' || f.legacy_key);
SET LOCAL ROLE authenticated;
SELECT is(api.request_fieldops_wallet_withdraw_v1(800, legacy_key)->>'state', 'replayed', 'the phone''s retry finds it') FROM f;
SELECT pg_temp.act_as(finance) FROM f;
SELECT throws_ok(format('SELECT api.decide_driver_withdrawal_v1(%L, ''approve'', ''a3'')', t3), '23514', 'driver_wallet_insufficient_available_balance', 'money the wallet does not hold cannot be approved') FROM f;
SELECT is(api.decide_driver_withdrawal_v1(t3, 'refuse', 'r3', 'Asked against COD cash')->>'state', 'rejected', 'and can be refused') FROM f;

-- Nobody decides on their own money, and nobody signed out decides at all.
SELECT api.adjust_driver_wallet_v1(driver, 'in', 10, 'SAR', 'Top up', 'credit2') FROM f;
SELECT pg_temp.act_as(NULL, 'anon');
SELECT throws_ok('SELECT api.ui_list_driver_withdrawals_v1()', '42501', NULL, 'a caller without a user is refused');
RESET ROLE;
SELECT set_config('app.driver_withdrawal_task_id', t2::text, true) FROM f;
UPDATE public.tasks SET resource_id = f.finance FROM f WHERE tasks.id = f.t2;
SELECT set_config('app.driver_withdrawal_task_id', '', true);
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(finance) FROM f;
SELECT throws_ok(format('SELECT api.decide_driver_withdrawal_v1(%L, ''approve'', ''own'')', t2), '42501', 'driver_withdrawal_own_request', 'finance staff cannot decide their own request') FROM f;

SELECT * FROM finish();
ROLLBACK;
