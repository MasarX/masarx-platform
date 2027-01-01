-- BILL-07: adapter registry, fail-closed grants and webhook ledger invariants.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();
SELECT has_table('public', 'saas_payment_adapters', 'adapter registry exists');
SELECT has_table('public', 'saas_payment_checkout_sessions', 'checkout sessions exist');
SELECT has_table('public', 'saas_payment_event_ledger', 'event ledger exists');
SELECT has_table('public', 'saas_payment_reconciliation', 'reconciliation rows exist');
SELECT has_table('public', 'saas_payment_dunning', 'dunning state exists');
SELECT has_function('public', 'saas_payment_ingest_webhook_v1', ARRAY['text', 'text', 'jsonb'], 'webhook ingest exists');
SELECT has_function('api', 'saas_payment_checkout_v1', ARRAY['uuid', 'text', 'text'], 'checkout lifecycle exists');
SELECT ok((SELECT enabled FROM public.saas_payment_adapters WHERE provider_key = 'synthetic'), 'synthetic adapter is enabled');
SELECT ok((SELECT count(*) = 3 FROM public.saas_payment_retry_policies WHERE provider_key = 'synthetic'), 'synthetic retry schedule is row-driven');
SELECT ok(has_function_privilege('public', 'public.saas_payment_ingest_webhook_v1(text,text,jsonb)', 'EXECUTE') = false,
  'webhook ingest is not executable by public');
SELECT ok(NOT has_function_privilege('authenticated', 'public.saas_payment_dunning_tick_v1(timestamptz)', 'EXECUTE'), 'tenants cannot run the scheduler');
SELECT is((SELECT count(*) FROM cron.job WHERE active AND command LIKE '%saas_payment_dunning_tick_v1%'), 1::bigint, 'one active schedule');

CREATE FUNCTION pg_temp.uid(n integer) RETURNS uuid LANGUAGE sql IMMUTABLE AS
  $$ SELECT ('00000000-0000-4000-8000-5aa50700000' || n)::uuid $$;
INSERT INTO organizations (id, name, slug) VALUES (pg_temp.uid(1), 'Retry A', 'retry-a'), (pg_temp.uid(2), 'Retry B', 'retry-b');
INSERT INTO users (id, organization_id, email, full_name, user_type, access_scope_type)
VALUES (pg_temp.uid(3), pg_temp.uid(1), 'retry@example.test', 'Retry A', 'ops_admin', 'tenant'),
       (pg_temp.uid(6), pg_temp.uid(2), 'retry-b@example.test', 'Retry B', 'ops_admin', 'tenant');
INSERT INTO saas_plans (id, plan_key, name_en, name_ar) VALUES (pg_temp.uid(4), 'retry_test', 'Retry', 'اختبار');
INSERT INTO saas_plan_versions (id, plan_id, version, price_month, published_at) VALUES (pg_temp.uid(5), pg_temp.uid(4), 1, 100, now());
SELECT saas_start_subscription_v1(pg_temp.uid(n), pg_temp.uid(5), 'month', NULL, 0, true, now() - interval '31 days') FROM generate_series(1,2) n;
CREATE TEMP TABLE bills AS SELECT id, organization_id, total, currency FROM saas_invoices WHERE plan_version_id = pg_temp.uid(5);
GRANT SELECT ON bills TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.uid(integer) TO authenticated;
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.uid(3), 'role', 'authenticated')::text, true);
SELECT set_config('request.jwt.claim.sub', pg_temp.uid(3)::text, true);
SET LOCAL ROLE authenticated;
SELECT throws_ok($$ SELECT api.saas_payment_checkout_v1(id, 'synthetic', 'other') FROM bills WHERE organization_id = pg_temp.uid(2) $$,
  'P0002', 'invoice_not_open', 'cannot check out a different tenant invoice');
CREATE TEMP TABLE checkout AS SELECT api.saas_payment_checkout_v1(id, 'synthetic', 'retry') AS session,
  id FROM bills WHERE organization_id = pg_temp.uid(1);
SELECT ok(r = ((session - 'checkout_token' - 'checkout_url') || '{"replayed":true}'::jsonb), 'exact retry returns only safe metadata')
  FROM checkout c CROSS JOIN LATERAL api.saas_payment_checkout_v1(c.id, 'synthetic', 'retry') r;
SELECT throws_ok($$ SELECT api.saas_payment_checkout_v1(NULL, 'synthetic', 'retry') $$, '23505', 'payment_idempotency_conflict', 'NULL invoice');
SELECT throws_ok($$ SELECT api.saas_payment_checkout_v1(id, 'bank_transfer', 'retry') FROM checkout $$, '23505', 'payment_idempotency_conflict', 'provider changed');
SELECT throws_ok($$ SELECT api.saas_payment_checkout_v1(id, NULL, 'retry') FROM checkout $$, '22023', 'payment_request_invalid', 'NULL provider');
SELECT throws_ok($$ SELECT api.saas_payment_checkout_v1(id, 'synthetic', NULL) FROM checkout $$, '22023', 'payment_request_invalid', 'NULL key');
SELECT ok(api.saas_payment_checkout_v1(id, 'synthetic', 'new')->>'id' <> session->>'id', 'distinct key creates its own session') FROM checkout;
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.uid(6), 'role', 'authenticated')::text, true);
SELECT set_config('request.jwt.claim.sub', pg_temp.uid(6)::text, true);
SELECT ok(api.saas_payment_checkout_v1(id, 'synthetic', 'retry') ? 'checkout_token', 'another tenant owns its own key')
  FROM bills WHERE organization_id = pg_temp.uid(2);
RESET ROLE;

SELECT throws_ok($$ UPDATE saas_payment_checkout_sessions SET amount = amount + 1 WHERE invoice_id = (SELECT id FROM checkout) $$,
  '2F003', NULL, 'stored checkout intent is immutable');
CREATE FUNCTION pg_temp.event(event_key text, kind text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT saas_payment_ingest_webhook_v1('synthetic', event_key, jsonb_build_object(
    'event_id', event_key, 'type', kind, 'checkout_session_id', session->>'id', 'checkout_token', session->>'checkout_token',
    'amount', i.total, 'currency', i.currency, 'provider_reference', 'synthetic-retry')) FROM checkout JOIN saas_invoices i USING (id)
$$;
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.uid(3), 'role', 'authenticated')::text, true);
SELECT set_config('request.jwt.claim.sub', pg_temp.uid(3)::text, true);
UPDATE saas_invoices SET total = total + 1, subtotal = subtotal + 1 WHERE id = (SELECT id FROM checkout);
SET LOCAL ROLE authenticated;
SELECT throws_ok($$ SELECT api.saas_payment_checkout_v1(id, 'synthetic', 'retry') FROM checkout $$, '23505', 'payment_idempotency_conflict', 'amount changed');
RESET ROLE;
SELECT is(pg_temp.event('amount', 'payment.succeeded')->>'code', 'checkout_invoice_changed', 'cannot settle the revised total');
UPDATE saas_invoices SET total = total - 1, subtotal = subtotal - 1, currency = 'USD' WHERE id = (SELECT id FROM checkout);
SET LOCAL ROLE authenticated;
SELECT throws_ok($$ SELECT api.saas_payment_checkout_v1(id, 'synthetic', 'retry') FROM checkout $$, '23505', 'payment_idempotency_conflict', 'currency changed');
RESET ROLE;
SELECT is(pg_temp.event('currency', 'payment.succeeded')->>'code', 'checkout_invoice_changed', 'cannot settle in a different currency');
UPDATE saas_invoices i SET currency = b.currency FROM bills b WHERE i.id = b.id AND i.id = (SELECT id FROM checkout);
CREATE TEMP VIEW retry AS SELECT d.* FROM saas_payment_dunning d JOIN checkout c ON c.id = d.invoice_id;
SELECT is(pg_temp.event('decline', 'payment.failed')->>'accepted', 'false', 'decline schedules collection');
SELECT is((SELECT state FROM retry), 'due', 'declined invoice is due');
DO $$ BEGIN EXECUTE (SELECT command FROM cron.job WHERE jobname = 'saas_payment_dunning_hourly' AND schedule = '6 * * * *' AND active); END $$;
SELECT ok((SELECT state = 'retrying' AND attempt_no = 1 AND next_attempt_at = now() + interval '1 hour' FROM retry), 'scheduled command starts retry');
SELECT is(saas_payment_dunning_tick_v1(now() + interval '59 minutes'), 0, 'future retries are untouched');
SELECT is(saas_payment_dunning_tick_v1(now() + interval '1 hour'), 1, 'retry at the boundary');
SELECT ok((SELECT attempt_no = 2 AND next_attempt_at = now() + interval '7 hours' FROM retry), 'second delay comes from policy');
SELECT is(saas_payment_dunning_tick_v1(now() + interval '7 hours'), 1, 'enters grace once');
SELECT ok((SELECT state = 'grace' AND attempt_no = 3 AND next_attempt_at IS NULL AND grace_until = now() + interval '343 hours' FROM retry), 'full grace window');
SELECT is(pg_temp.event('another-decline', 'payment.failed')->>'accepted', 'false', 'new decline does not restart grace');
UPDATE saas_payment_adapters SET enabled = false WHERE provider_key = 'synthetic';
SELECT saas_refresh_standing_v1(pg_temp.uid(1), now() + interval '342 hours');
SELECT is((SELECT status FROM saas_subscriptions WHERE organization_id = pg_temp.uid(1)), 'past_due', 'ordinary standing refresh respects grace');
SELECT is(saas_payment_dunning_tick_v1(now() + interval '342 hours'), 0, 'no early suspension');
SELECT saas_refresh_standing_v1(pg_temp.uid(1), now() + interval '343 hours');
SELECT is((SELECT status FROM saas_subscriptions WHERE organization_id = pg_temp.uid(1)), 'suspended', 'standing enforces grace even if the tick was skipped');
SELECT is(saas_payment_dunning_tick_v1(now() + interval '343 hours'), 1, 'suspends at expiry');
SELECT is(saas_payment_dunning_tick_v1(now() + interval '343 hours'), 0, 'same tick is idempotent');
SELECT is((SELECT state FROM retry), 'suspended', 'dunning reached suspension');
SELECT is((SELECT status FROM saas_subscriptions WHERE organization_id = pg_temp.uid(1)), 'suspended', 'subscription suspended');
SELECT is((SELECT status FROM saas_subscriptions WHERE organization_id = pg_temp.uid(2)), 'active', 'other tenant untouched');
SELECT ok((SELECT attempt_no = 3 AND grace_until = now() + interval '343 hours' FROM retry), 'disabled provider preserves deadline and attempt');
UPDATE saas_payment_adapters SET enabled = true WHERE provider_key = 'synthetic';
SELECT is(pg_temp.event('settle', 'payment.succeeded')->>'accepted', 'true', 'synthetic settlement succeeds');
SELECT is(pg_temp.event('settle', 'payment.failed')->>'code', 'payment_event_conflict', 'conflicting payload cannot overwrite receipt');
SELECT is(pg_temp.event('settle', 'payment.succeeded')->>'accepted', 'true', 'original receipt still succeeds');
SELECT is(pg_temp.event('settle', 'payment.succeeded')->>'replayed', 'true', 'same event replays');
SELECT is(pg_temp.event('late', 'payment.failed')->>'accepted', 'false', 'late decline rejected');
SELECT is(saas_payment_dunning_tick_v1(now() + interval '400 hours'), 0, 'paid invoice never retried');
SELECT ok((SELECT state = 'resolved' AND grace_until IS NULL AND next_attempt_at IS NULL FROM retry), 'payment clears timers');
SELECT is((SELECT status FROM saas_subscriptions WHERE organization_id = pg_temp.uid(1)), 'active', 'standing restored');
SELECT is((SELECT count(*) FROM saas_payments WHERE invoice_id = (SELECT id FROM checkout) AND status = 'confirmed'), 1::bigint, 'one confirmed payment');
-- A stalled collection falls back to the invoice policy, never a fresh window from the tick.
CREATE TEMP VIEW stalled AS SELECT d.*, i.due_at + make_interval(days =>
  (resolve_settings('saas_billing_policy', 'global', NULL)->>'grace_days')::int) AS deadline
  FROM saas_payment_dunning d JOIN saas_invoices i ON i.id = d.invoice_id WHERE d.organization_id = pg_temp.uid(2);
INSERT INTO saas_payment_dunning (invoice_id, organization_id, provider_key)
SELECT id, organization_id, 'bank_transfer' FROM bills WHERE organization_id = pg_temp.uid(2);
SELECT is(saas_payment_dunning_tick_v1(now()), 1, 'enabled bank transfer enters grace');
SELECT is(saas_payment_dunning_tick_v1(grace_until), 1, 'enabled adapter expires at its deadline') FROM stalled;
SELECT is((SELECT status FROM saas_subscriptions WHERE organization_id = pg_temp.uid(2)), 'suspended', 'tick refreshes standing without a billing run');
UPDATE saas_payment_dunning SET state = 'due', attempt_no = 0, grace_until = NULL WHERE organization_id = pg_temp.uid(2);
UPDATE saas_payment_retry_policies SET grace_seconds = 0 WHERE provider_key = 'bank_transfer' AND attempt_no = 1;
SELECT is(saas_payment_dunning_tick_v1(now()), 1, 'zero grace takes effect immediately');
SELECT ok((SELECT state = 'suspended' AND attempt_no = 1 AND grace_until = now() FROM stalled), 'zero grace expires on the final attempt');
SELECT is(saas_payment_dunning_tick_v1(now()), 0, 'zero grace does not require another transition');
UPDATE saas_payment_dunning SET state = 'due', attempt_no = 0, grace_until = NULL WHERE organization_id = pg_temp.uid(2);
UPDATE saas_payment_adapters SET enabled = false WHERE provider_key = 'bank_transfer';
SELECT is(saas_payment_dunning_tick_v1(deadline), 0, 'disabled adapter respects ordinary grace boundary') FROM stalled;
SELECT is(saas_payment_dunning_tick_v1(deadline + interval '1 hour'), 1, 'disabled due invoice expires') FROM stalled;
SELECT ok((SELECT state = 'suspended' AND attempt_no = 0 FROM stalled), 'no disabled attempt');
UPDATE saas_payment_adapters SET enabled = true WHERE provider_key = 'bank_transfer';
UPDATE saas_payment_dunning SET state = 'retrying', attempt_no = 1 WHERE organization_id = pg_temp.uid(2);
SELECT saas_refresh_standing_v1(organization_id, deadline) FROM stalled;
SELECT is((SELECT status FROM saas_subscriptions WHERE organization_id = pg_temp.uid(2)), 'past_due', 'missing second step retains invoice grace');
SELECT is(saas_payment_dunning_tick_v1(deadline), 0, 'no early fallback suspension') FROM stalled;
SELECT saas_refresh_standing_v1(organization_id, deadline + interval '1 hour') FROM stalled;
SELECT is((SELECT status FROM saas_subscriptions WHERE organization_id = pg_temp.uid(2)), 'suspended', 'skipped tick cannot strand retry');
SELECT is(saas_payment_dunning_tick_v1(deadline + interval '1 day'), 1, 'late tick catches missing step') FROM stalled;
SELECT is(saas_payment_dunning_tick_v1(deadline + interval '1 day'), 0, 'missing step expires once') FROM stalled;
SELECT ok((SELECT state = 'suspended' AND attempt_no = 1 FROM stalled), 'missing policy cannot advance attempt');
-- Manual review uses the same standing refresh after closing an invoice.
UPDATE saas_payment_dunning SET state = 'due', attempt_no = 0, next_attempt_at = now() + interval '1 hour' WHERE organization_id = pg_temp.uid(2);
SELECT is(saas_payment_dunning_tick_v1(now()), 0, 'explicit future due date is respected');
UPDATE saas_invoices SET status = 'paid', paid_at = now() WHERE id IN (SELECT id FROM bills WHERE organization_id = pg_temp.uid(2));
SELECT saas_refresh_standing_v1(pg_temp.uid(2), now());
SELECT ok((SELECT state = 'resolved' AND next_attempt_at IS NULL FROM saas_payment_dunning WHERE organization_id = pg_temp.uid(2)), 'manual settlement clears retry');
SELECT is(saas_payment_dunning_tick_v1(now() + interval '1 hour'), 0, 'no work after manual settlement');
SELECT * FROM finish();
ROLLBACK;
