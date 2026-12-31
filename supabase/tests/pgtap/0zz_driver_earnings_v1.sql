-- Driver earnings: off until an organization turns it on, each piece of work is paid once, undone work is taken back
-- once, and a failure never touches the delivery.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(87);

-- NULL is the scheduled job: no caller at all.
CREATE FUNCTION pg_temp.act_as(p_user uuid)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_user IS NULL THEN
    PERFORM set_config(name, '', true) FROM unnest(ARRAY['request.jwt.claim.sub', 'request.jwt.claim.role', 'request.jwt.claims']) name;
    RETURN;
  END IF;
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
END;
$$;

CREATE TEMP TABLE f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS other_org, gen_random_uuid() AS driver_a,
  gen_random_uuid() AS driver_b, gen_random_uuid() AS finance, gen_random_uuid() AS viewer, gen_random_uuid() AS outsider,
  gen_random_uuid() AS client, gen_random_uuid() AS client_user, gen_random_uuid() AS sender, gen_random_uuid() AS branch;
-- n: 1-2 run 1 (driver A), 3-4 run 2 (handed from A to B), 5 finished while the setting was off, 6-8 no route, 9 pickup failed
CREATE TEMP TABLE s AS SELECT n, gen_random_uuid() AS shipment, gen_random_uuid() AS stop, gen_random_uuid() AS task
FROM generate_series(1, 9) n;
CREATE TEMP TABLE r AS SELECT n, gen_random_uuid() AS run FROM generate_series(1, 3) n;
GRANT SELECT ON f, s, r TO authenticated;

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations(id, name, slug)
  SELECT org, 'Earnings fixture', 'pgt-de-' || org FROM f UNION ALL SELECT other_org, 'Other fixture', 'pgt-de-' || other_org FROM f;
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO public.clients(id, organization_id, name, slug, sla_tier, status, settings_override)
  SELECT client, org, 'Fixture client', 'pgt-de-' || left(client::text, 8), 'standard', 'active', '{}' FROM f;
INSERT INTO public.senders(id, client_id, name, brand_name, auto_provisioned, status)
  SELECT sender, client, 'Fixture sender', 'Fixture sender', true, 'active' FROM f;
INSERT INTO public.users(id, organization_id, access_scope_id, email, full_name, user_type, status, access_scope_type)
  SELECT u.id, u.o, u.c, u.id || '@example.test', u.name, u.kind, 'active', u.scope
  FROM f, LATERAL (VALUES
    (driver_a, org, NULL::uuid, 'Driver A', 'driver', 'tenant'), (driver_b, org, NULL, 'Driver B', 'driver', 'tenant'),
    (finance, org, NULL, 'Fixture finance', 'ops_admin', 'tenant'), (viewer, org, NULL, 'Fixture viewer', 'finance_viewer', 'tenant'),
    (outsider, other_org, NULL, 'Outside finance', 'ops_admin', 'tenant'),
    (client_user, org, client, 'Client user', 'client_admin', 'client')) u(id, o, c, name, kind, scope);
SELECT public.bootstrap_tenant_onboarding_v1(org, 'pgtap:driver-earnings') IS NOT NULL AS ready FROM f;
INSERT INTO public.driver_profiles(organization_id, user_id, driver_code, status)
  SELECT org, driver_a, 'PGT-A', 'active' FROM f UNION ALL SELECT org, driver_b, 'PGT-B', 'active' FROM f;
INSERT INTO public.rbac_user_role_assignments(organization_id, user_id, role_id)
  SELECT u.o, u.id, role.role_id FROM f, LATERAL (VALUES (driver_a, org, 'driver'), (driver_b, org, 'driver'),
    (finance, org, 'ops_admin'), (outsider, other_org, 'ops_admin')) u(id, o, role),
  LATERAL public.provision_rbac_roles_from_templates_v1(u.o, ARRAY[u.role], NULL) role ON CONFLICT DO NOTHING;
INSERT INTO public.branches(id, organization_id, name, code, branch_type, timezone, is_active)
  SELECT branch, org, 'Fixture branch', 'pgt-de-' || left(branch::text, 8), 'primary', 'Asia/Riyadh', true FROM f;
INSERT INTO public.route_runs(id, organization_id, branch_id, driver_user_id, status, planned_date)
  SELECT run, org, branch, driver_a, 'in_progress', CURRENT_DATE FROM f, r;
INSERT INTO public.shipments(id, organization_id, client_id, sender_id, service_type, tracking_number, box_count, status, driver_user_id)
  SELECT shipment, org, client, sender, CASE n WHEN 9 THEN 'pickup' ELSE 'delivery' END, 'PGTDE-' || n || left(shipment::text, 6), 1, 'pending', driver_a FROM f, s;
INSERT INTO public.route_stops(id, organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order, metadata)
  SELECT stop, org, (SELECT run FROM r WHERE r.n = CASE WHEN s.n IN (1, 2) THEN 1 WHEN s.n IN (3, 4) THEN 2 ELSE 3 END), client, shipment,
    CASE n WHEN 9 THEN 'pickup' ELSE 'delivery' END, n, '{"status":"open"}' FROM f, s WHERE n NOT IN (6, 7, 8);
INSERT INTO public.task_types(organization_id, key, name, default_priority, default_queue_key, enabled, metadata)
  SELECT org, 'route_stop_execute', 'Route Stop Execute', 50, 'default', true, '{}' FROM f ON CONFLICT (organization_id, key) DO NOTHING;
INSERT INTO public.tasks(id, organization_id, client_id, sender_id, task_type_id, resource_type, resource_id, status, priority, queue_key, assigned_to, assigned_at, idempotency_key, metadata)
  SELECT task, org, client, sender, tt.id, 'route_stop', stop, 'open', 50, 'default', CASE WHEN n = 4 THEN driver_b ELSE driver_a END, now(), 'pgt-de-' || stop,
    jsonb_build_object('route_stop_id', stop, 'shipment_id', shipment)
  FROM f, s, public.task_types tt WHERE tt.organization_id = org AND tt.key = 'route_stop_execute' AND n NOT IN (6, 7, 8);
INSERT INTO public.artifacts(id, organization_id, storage_bucket, storage_key, mime_type, size_bytes, created_by_user_id, source_system, metadata)
  SELECT shipment, org, 'fieldops-pod', org || '/pgtap/' || shipment || '.jpg', 'image/jpeg', 128, CASE n WHEN 4 THEN driver_b ELSE driver_a END, 'fieldops_mobile_v2',
    jsonb_build_object('artifact_kind', 'photo', 'proof_type', 'photo', 'route_stop_id', stop) FROM f, s;

-- The driver's own app call, start to finish.
CREATE FUNCTION pg_temp.deliver(p_n integer, p_driver uuid, p_outcome text DEFAULT 'delivered')
RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_result jsonb;
BEGIN
  PERFORM pg_temp.act_as(p_driver);
  SELECT public.submit_fieldops_proof_v1(s.stop, p_outcome, CASE p_outcome WHEN 'failed' THEN '{"status_reason":"no_answer"}'::jsonb
    ELSE jsonb_build_object('pod_methods', 'scan', 'scan_codes', jsonb_build_array(sh.tracking_number || ':1'),
      'artifact_ids', jsonb_build_array(s.shipment), 'handover_mode', 'mailroom') END, gen_random_uuid())
  INTO v_result FROM s JOIN public.shipments sh ON sh.id = s.shipment WHERE s.n = p_n;
  SET CONSTRAINTS public.trg_shipments_driver_work_v1 IMMEDIATE;
  SET CONSTRAINTS public.trg_shipments_driver_work_v1 DEFERRED;
  PERFORM pg_temp.act_as(NULL);
  RETURN v_result->>'state';
END;
$$;
-- A correction from outside a route, such as a carrier message.
CREATE FUNCTION pg_temp.set_status(p_n integer, p_status text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  -- Everything here is one transaction; earlier visits must look earlier.
  UPDATE public.shipment_actions SET created_at = created_at - interval '1 hour' WHERE shipment_id = (SELECT shipment FROM s WHERE n = p_n);
  UPDATE public.shipments SET status = p_status WHERE id = (SELECT shipment FROM s WHERE n = p_n);
  SET CONSTRAINTS public.trg_shipments_driver_work_v1 IMMEDIATE;
  SET CONSTRAINTS public.trg_shipments_driver_work_v1 DEFERRED;
END;
$$;
CREATE FUNCTION pg_temp.balance(p_driver uuid, p_currency text DEFAULT 'SAR') RETURNS numeric LANGUAGE sql AS $$
  SELECT (public.compute_driver_wallet_summary_v1((SELECT org FROM f), p_driver, p_currency)->>'balance')::numeric $$;
CREATE FUNCTION pg_temp.save(p_value text, p_org uuid DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS $$
  SELECT api.ui_apply_settings_value_v1('driver_earnings_policy', 'tenant', COALESCE(p_org, (SELECT org FROM f)), p_value::jsonb, 'pgtap') $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO authenticated;
CREATE FUNCTION pg_temp.entries(p_n integer, p_kind text) RETURNS text LANGUAGE sql AS $$
  SELECT COALESCE(string_agg(CASE fe.direction WHEN 'in' THEN '+' ELSE '-' END || trim_scale(fe.amount) || ' ' || (fe.metadata->>'attempt'), ', '
    ORDER BY (fe.metadata->>'attempt')::int, fe.direction), '')
  FROM public.finance_events fe WHERE fe.account_type = 'driver_wallet' AND fe.metadata->>'rule_kind' = p_kind
    AND fe.metadata->>'work_item_id' = (CASE p_kind WHEN 'delivered_shipment' THEN (SELECT shipment FROM s WHERE n = p_n)
      WHEN 'completed_stop' THEN (SELECT stop FROM s WHERE n = p_n) ELSE (SELECT run FROM r WHERE n = p_n) END)::text $$;

-- Grants
SELECT ok(has_function_privilege('authenticated', sig, 'EXECUTE') AND NOT has_function_privilege('anon', sig, 'EXECUTE'), sig || ' is for signed-in callers only')
FROM unnest(ARRAY['api.ui_driver_earnings_v1(integer)', 'api.ui_driver_wallet_breakdown_v1(uuid,text)', 'api.ui_retry_driver_earnings_v1()']) sig;
SELECT ok(NOT has_function_privilege('authenticated', sig, 'EXECUTE') AND NOT has_function_privilege('anon', sig, 'EXECUTE')
  AND NOT has_function_privilege('service_role', sig, 'EXECUTE'), sig || ' is internal')
FROM unnest(ARRAY['public.note_driver_work_v1(uuid,text,uuid,boolean,uuid)', 'public.process_driver_earnings_v1(uuid,integer)',
  'public.apply_driver_earning_event_v1(public.driver_earning_events)']) sig;
SELECT ok(NOT has_table_privilege(role, 'public.driver_earning_events', 'SELECT, INSERT, UPDATE, DELETE'), role || ' cannot touch the table')
FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) role;
SELECT is((SELECT count(*) FROM cron.job WHERE jobname = 'driver_earnings_tick' AND active), 1::bigint, 'the wallet job is scheduled');

-- Off by default
SELECT is((SELECT count(*) FROM public.settings WHERE category = 'driver_earnings_policy'), 0::bigint, 'nobody has the setting');
SELECT is((SELECT count(*) FROM public.settings_versions WHERE category = 'driver_earnings_policy'), 0::bigint, 'and no amount is on record');
SELECT is(pg_temp.deliver(5, driver_a), 'done', 'a delivery works while the setting is off') FROM f;
SELECT is(public.process_driver_earnings_v1()->>'processed', '0', 'nothing waits to be paid');
SELECT is((SELECT count(*) FROM public.driver_earning_events), 0::bigint, 'and nothing is written down');

-- Who may set the rules, and what they accept
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(driver_a) FROM f;
SELECT throws_ok($$SELECT pg_temp.save('{"enabled":true,"rules":[{"kind":"completed_stop","amount":"5","currency":"SAR"}]}')$$, '42501', NULL, 'a driver cannot set the rules');
SELECT throws_ok('SELECT api.ui_driver_earnings_v1()', '42501', NULL, 'a driver cannot read them');
SELECT throws_ok('SELECT api.ui_retry_driver_earnings_v1()', '42501', NULL, 'a driver cannot start the job');
SELECT pg_temp.act_as(viewer) FROM f;
SELECT throws_ok($$SELECT pg_temp.save('{"enabled":false,"rules":[]}')$$, '42501', NULL, 'a finance viewer cannot set the rules');
SELECT throws_ok('SELECT api.ui_retry_driver_earnings_v1()', '42501', NULL, 'a finance viewer cannot start the job');
SELECT is(api.ui_driver_earnings_v1()->'policy', 'null'::jsonb, 'a finance viewer sees that nothing is set');
SELECT is(api.ui_driver_earnings_v1()->>'currency', 'SAR', 'with the currency rules must use');
SELECT pg_temp.act_as(client_user) FROM f;
SELECT throws_ok('SELECT api.ui_driver_earnings_v1()', '42501', NULL, 'a client cannot read them');
SELECT pg_temp.act_as(outsider) FROM f;
SELECT throws_ok(format('SELECT pg_temp.save(%L, %L)', '{"enabled":false,"rules":[]}', org), '42501', NULL, 'another tenant cannot set them') FROM f;
SELECT pg_temp.act_as(finance) FROM f;
SELECT throws_ok(format('SELECT pg_temp.save(%L)', bad.value), '22023', bad.code, bad.why) FROM (VALUES
  ('{"enabled":true,"rules":[]}', 'driver_earnings_rule_required', 'it cannot be on without a rule'),
  ('{"enabled":true,"rules":[{"kind":"completed_stop","amount":"0","currency":"SAR"}]}', 'driver_earnings_invalid_amount', 'an amount of zero is refused'),
  ('{"enabled":true,"rules":[{"kind":"completed_stop","amount":"NaN","currency":"SAR"}]}', 'driver_earnings_invalid_amount', 'NaN is refused'),
  ('{"enabled":true,"rules":[{"kind":"completed_stop","amount":"1e9","currency":"SAR"}]}', 'driver_earnings_invalid_amount', 'a huge amount is refused'),
  ('{"enabled":true,"rules":[{"kind":"completed_stop","amount":5,"currency":"SAR"}]}', 'driver_earnings_invalid_amount', 'a floating number is refused'),
  ('{"enabled":true,"rules":[{"kind":"completed_stop","amount":"-5","currency":"SAR"}]}', 'driver_earnings_invalid_amount', 'a negative amount is refused'),
  ('{"enabled":true,"rules":[{"kind":"completed_stop","amount":"5","currency":"USD"}]}', 'driver_earnings_currency_mismatch', 'another currency is refused'),
  ('{"enabled":true,"rules":[{"kind":"tips","amount":"5","currency":"SAR"}]}', 'driver_earnings_invalid_rules', 'an unknown kind is refused'),
  ('{"enabled":true,"rules":[{"kind":"completed_stop","amount":"5","currency":"SAR"},{"kind":"completed_stop","amount":"6","currency":"SAR"}]}', 'driver_earnings_invalid_rules', 'the same kind twice is refused'),
  ('{"enabled":true,"rules":[{"kind":"completed_stop","amount":"5","currency":"SAR","starts_on":"2026-02-31"}]}', 'driver_earnings_invalid_start_date', 'an impossible date is refused')
) bad(value, code, why);
SELECT is(pg_temp.save('{"enabled":true,"rules":[{"kind":"completed_stop","amount":"2.25","currency":"SAR"},{"kind":"delivered_shipment","amount":"5","currency":"SAR"},{"kind":"finished_run","amount":"20","currency":"SAR"}]}')->>'settings_version_number', '1', 'finance turns it on');
RESET ROLE;
SELECT pg_temp.act_as(NULL);
SELECT is(public.process_driver_earnings_v1()->>'processed', '0', 'turning it on pays nothing for the past');

-- Paid once
SELECT is(pg_temp.deliver(1, driver_a), 'done', 'driver A delivers the first stop') FROM f;
SELECT is(pg_temp.balance(driver_a), 0::numeric, 'the delivery itself does not touch the wallet') FROM f;
SELECT is(public.process_driver_earnings_v1()->>'failed', '0', 'the job pays');
SELECT is(pg_temp.balance(driver_a), 7.25, 'for the stop and the shipment') FROM f;
SELECT is(public.process_driver_earnings_v1()->>'processed', '0', 'a second round finds nothing');
SELECT public.note_driver_work_v1(org, 'completed_stop', stop, true, driver_a) FROM f, s WHERE n = 1;
SELECT public.process_driver_earnings_v1();
SELECT is(pg_temp.entries(1, 'completed_stop'), '+2.25 1', 'the same stop reported again is not paid again');
SELECT is((SELECT reason FROM public.driver_earning_events ORDER BY id DESC LIMIT 1), 'already_paid', 'and the reason is on record');
SELECT ok((SELECT bool_and(srl.winning_settings_version_id = (SELECT settings_version_id FROM public.settings WHERE category = 'driver_earnings_policy')
    AND dl.decision_inputs->>'attempt' = '1' AND dl.settings_resolution_id = srl.id)
  FROM public.finance_events fe JOIN public.decision_log dl ON dl.id = fe.decision_log_id
  JOIN public.settings_resolution_log srl ON srl.id = fe.settings_resolution_id WHERE fe.event_type = 'driver_earning'),
  'each entry names its decision and the rules that decided it');

-- A changed rule pays new work only
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(finance) FROM f;
SELECT is(pg_temp.save('{"enabled":true,"rules":[{"kind":"completed_stop","amount":"3","currency":"SAR"},{"kind":"delivered_shipment","amount":"10","currency":"SAR"},{"kind":"finished_run","amount":"20","currency":"SAR"}]}')->>'settings_version_number', '2', 'finance changes the amounts');
RESET ROLE;
SELECT pg_temp.act_as(NULL);
SELECT public.note_driver_work_v1(org, 'delivered_shipment', shipment, true, driver_a) FROM f, s WHERE n = 1;
SELECT public.process_driver_earnings_v1();
SELECT is(pg_temp.entries(1, 'delivered_shipment'), '+5 1', 'a changed amount does not pay the same shipment again');
SELECT is(pg_temp.deliver(2, driver_a), 'done', 'driver A finishes the run') FROM f;
SELECT public.process_driver_earnings_v1();
SELECT is(pg_temp.entries(1, 'finished_run'), '+20 1', 'the finished run is paid once');
SELECT is(pg_temp.balance(driver_a), 40.25, 'new work gets the new amounts') FROM f;

-- Undone, then done again
SELECT pg_temp.set_status(1, 'in_transit');
SELECT pg_temp.set_status(1, 'cancelled');
SELECT public.process_driver_earnings_v1();
SELECT is(pg_temp.entries(1, 'delivered_shipment'), '+5 1, -5 1', 'a corrected delivery is taken back with the original amount');
SELECT is(pg_temp.entries(1, 'completed_stop'), '+2.25 1, -2.25 1', 'and so is its stop');
SELECT is(pg_temp.balance(driver_a), 33::numeric, 'once') FROM f;
SELECT is((SELECT count(*) FROM public.finance_events rev JOIN public.finance_events org_event ON org_event.id::text = rev.metadata->>'reverses_finance_event_id'
  WHERE rev.event_type = 'adjustment' AND rev.amount = org_event.amount AND rev.currency = org_event.currency AND rev.account_id = org_event.account_id), 2::bigint, 'each entry points at its original');
SELECT pg_temp.set_status(1, 'delivered');
SELECT public.process_driver_earnings_v1();
SELECT is(pg_temp.entries(1, 'delivered_shipment'), '+5 1, -5 1, +10 2', 'delivered again is paid again, once, by the rule in force');
SELECT is(pg_temp.entries(1, 'completed_stop'), '+2.25 1, -2.25 1, +3 2', 'and so is the stop');
SELECT is(public.process_driver_earnings_v1()->>'processed', '0', 'and nothing more');

-- The driver changes half way
SELECT is(pg_temp.deliver(3, driver_a), 'done', 'driver A delivers one stop of run 2') FROM f;
UPDATE public.route_runs SET driver_user_id = driver_b FROM f, r WHERE id = r.run AND r.n = 2;
SELECT is(pg_temp.deliver(4, driver_b), 'done', 'driver B takes over and finishes it') FROM f;
SELECT public.process_driver_earnings_v1();
SELECT is(pg_temp.balance(driver_b), 33::numeric, 'driver B gets the last stop and the run') FROM f;
SELECT is(pg_temp.balance(driver_a), 59::numeric, 'driver A keeps the stop made before') FROM f;

-- By hand and by the job: one reversal
SELECT is(pg_temp.deliver(9, driver_a, 'failed'), 'failed', 'a failed visit is recorded') FROM f;
CREATE TEMP TABLE paid AS SELECT e.finance_event_id AS id FROM public.driver_earning_events e, s
  WHERE s.n = 3 AND e.work_item_id = s.shipment AND e.state = 'credited';
GRANT SELECT ON paid TO authenticated;
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(finance) FROM f;
SELECT lives_ok(format('SELECT public.ui_reverse_finance_event_v1(%L)', jsonb_build_object('finance_event_id', id, 'reason', 'Checked by hand')), 'finance reverses an entry by hand') FROM paid;
RESET ROLE;
SELECT pg_temp.act_as(NULL);
SELECT pg_temp.set_status(3, 'return_to_origin');
SELECT public.process_driver_earnings_v1();
SELECT is(pg_temp.entries(3, 'delivered_shipment'), '+10 1, -10 1', 'the job does not reverse it a second time');
SELECT is(pg_temp.entries(9, 'completed_stop'), '', 'a failed visit is not paid');

-- A failure stays visible, keeps its order and can be repeated
CREATE FUNCTION pg_temp.break_ledger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'ledger down'; END $$;
CREATE TRIGGER pgt_break BEFORE INSERT ON public.finance_event_dedupe FOR EACH ROW EXECUTE FUNCTION pg_temp.break_ledger();
SELECT pg_temp.set_status(6, 'delivered');
SELECT is((SELECT status FROM public.shipments JOIN s ON s.shipment = id WHERE n = 6), 'delivered', 'the delivery is saved while the ledger fails');
SELECT is(public.process_driver_earnings_v1()->>'failed', '1', 'the job reports the failure');
SELECT matches((SELECT state || ' ' || failures || ' ' || last_error FROM public.driver_earning_events JOIN s ON s.shipment = work_item_id WHERE n = 6), 'failed 1 .*ledger down', 'and keeps it with its error');
DROP TRIGGER pgt_break ON public.finance_event_dedupe;
SELECT is(public.process_driver_earnings_v1()->>'processed', '0', 'it waits before the next try');
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(viewer) FROM f;
SELECT is(api.ui_driver_earnings_v1()->>'failed' || ' ' || (api.ui_driver_earnings_v1()#>>'{items,0,state}'), '1 failed', 'finance sees it first in the list');
SELECT pg_temp.act_as(outsider) FROM f;
SELECT is(api.ui_retry_driver_earnings_v1()->>'processed' || ' ' || (api.ui_driver_earnings_v1()->>'total'), '0 0', 'another tenant neither sees nor repeats it');
SELECT pg_temp.act_as(finance) FROM f;
SELECT is(api.ui_retry_driver_earnings_v1()->>'still_failed', '0', 'finance tries again and it is paid');
RESET ROLE;
SELECT pg_temp.act_as(NULL);
SELECT is(pg_temp.entries(6, 'delivered_shipment'), '+10 1', 'once');

CREATE TRIGGER pgt_break BEFORE INSERT ON public.driver_earning_events FOR EACH ROW EXECUTE FUNCTION pg_temp.break_ledger();
SELECT pg_temp.set_status(8, 'delivered');
DROP TRIGGER pgt_break ON public.driver_earning_events;
SELECT is((SELECT status FROM public.shipments JOIN s ON s.shipment = id WHERE n = 8), 'delivered', 'a delivery is saved even when its work cannot be written down');
SELECT is((SELECT count(*) FROM public.decision_log JOIN s ON s.shipment = resource_id WHERE n = 8 AND decision_point = 'driver_earning_note' AND decision_outcome = 'failed'), 1::bigint, 'and the decision log says so');
SELECT pg_temp.set_status(8, 'in_transit');

-- What finance sees in a wallet
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(viewer) FROM f;
SELECT ok(api.ui_driver_wallet_breakdown_v1(driver_b, 'SAR') @> '[{"key":"earning_completed_stop","amount":"3","count":1},{"key":"earning_delivered_shipment","amount":"10","count":1},{"key":"earning_finished_run","amount":"20","count":1}]', 'a wallet is broken down by what was earned') FROM f;
SELECT pg_temp.act_as(outsider) FROM f;
SELECT is(api.ui_driver_wallet_breakdown_v1(driver_b, 'SAR'), '[]'::jsonb, 'another tenant sees nothing of it') FROM f;
SELECT pg_temp.act_as(driver_b) FROM f;
SELECT throws_ok(format('SELECT api.ui_driver_wallet_breakdown_v1(%L, ''SAR'')', driver_b), '42501', NULL, 'a driver cannot use the finance read') FROM f;
RESET ROLE;
SELECT pg_temp.act_as(NULL);

-- Below zero
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(finance) FROM f;
SELECT api.adjust_driver_wallet_v1(driver_a, 'out', 40, 'SAR', 'Paid in cash', 'de-out') IS NOT NULL AS deducted FROM f;
RESET ROLE;
SELECT pg_temp.act_as(NULL);
SELECT pg_temp.set_status(6, 'cancelled');
SELECT pg_temp.set_status(2, 'cancelled');
SELECT public.process_driver_earnings_v1();
SELECT ok(pg_temp.balance(driver_a) < 0, 'a reversal after the money left makes the balance negative') FROM f;
SELECT pg_temp.act_as(driver_a) FROM f;
SET LOCAL ROLE authenticated;
SELECT throws_ok('SELECT api.request_fieldops_wallet_withdraw_v1(1, gen_random_uuid())', '22023', NULL, 'and nothing can be withdrawn');
SELECT ok(api.resolve_fieldops_wallet_v1()->'breakdown' @> '[{"id":"finance-earning_taken_back"},{"id":"finance-earning_completed_stop"},{"id":"finance-earning_finished_run","sar":20,"count":1}]', 'the driver sees what was earned and what was taken back');

-- Start date, currency change, off again
SELECT pg_temp.act_as(finance) FROM f;
SELECT pg_temp.save(format('{"enabled":true,"rules":[{"kind":"delivered_shipment","amount":"10","currency":"SAR","starts_on":"%s"}]}', CURRENT_DATE + 5)) IS NOT NULL AS saved;
RESET ROLE;
SELECT pg_temp.act_as(NULL);
SELECT pg_temp.set_status(7, 'delivered');
SELECT public.process_driver_earnings_v1();
SELECT is((SELECT state || ' ' || reason FROM public.driver_earning_events JOIN s ON s.shipment = work_item_id WHERE n = 7), 'not_paid before_start', 'work before the start date is not paid');
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(finance) FROM f;
SELECT pg_temp.save('{"enabled":true,"rules":[{"kind":"delivered_shipment","amount":"10","currency":"SAR"}]}') IS NOT NULL AS saved;
RESET ROLE;
SELECT pg_temp.act_as(NULL);
SELECT public.upsert_settings_value_v1('tenant_currency', 'tenant', org, '{"iso_code":"AED"}', 'pgtap', 1, 'pgtap') IS NOT NULL AS changed FROM f;
SELECT pg_temp.set_status(8, 'delivered');
SELECT public.process_driver_earnings_v1();
SELECT is((SELECT state || ' ' || reason FROM public.driver_earning_events JOIN s ON s.shipment = work_item_id WHERE n = 8), 'not_paid currency_changed', 'a rule in the old currency pays nothing');
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(finance) FROM f;
SELECT lives_ok($$SELECT pg_temp.save('{"enabled":false,"rules":[{"kind":"delivered_shipment","amount":"10","currency":"SAR"}]}')$$, 'it can still be turned off');
RESET ROLE;
SELECT pg_temp.act_as(NULL);
SELECT pg_temp.set_status(7, 'in_transit');
SELECT pg_temp.set_status(7, 'delivered');
SELECT pg_temp.set_status(1, 'in_transit');
SELECT public.process_driver_earnings_v1();
SELECT is(pg_temp.entries(7, 'delivered_shipment'), '', 'off pays nothing');
SELECT is(pg_temp.entries(1, 'delivered_shipment'), '+5 1, -5 1, +10 2, -10 2', 'but undone work is still taken back');
SELECT is((SELECT count(*) FROM (SELECT idempotency_key FROM public.finance_events WHERE account_type = 'driver_wallet' GROUP BY 1 HAVING count(*) > 1) twice), 0::bigint, 'no ledger key was used twice');
SELECT is((SELECT count(*) FROM public.driver_earning_events WHERE state IN ('waiting', 'failed')), 0::bigint, 'nothing is left open');

SELECT * FROM finish();
ROLLBACK;
