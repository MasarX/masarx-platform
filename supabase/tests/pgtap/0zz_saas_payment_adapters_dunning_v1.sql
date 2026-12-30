-- BILL-07: adapter registry, fail-closed grants and webhook ledger invariants.
BEGIN;
SELECT plan(10);
SELECT has_table('public', 'saas_payment_adapters', 'adapter registry exists');
SELECT has_table('public', 'saas_payment_checkout_sessions', 'checkout sessions exist');
SELECT has_table('public', 'saas_payment_event_ledger', 'event ledger exists');
SELECT has_table('public', 'saas_payment_reconciliation', 'reconciliation rows exist');
SELECT has_table('public', 'saas_payment_dunning', 'dunning state exists');
SELECT has_function('public', 'saas_payment_ingest_webhook_v1', ARRAY['text', 'text', 'jsonb'], 'webhook ingest exists');
SELECT has_function('public', 'saas_payment_checkout_v1', ARRAY['uuid', 'text', 'text'], 'checkout lifecycle exists');
SELECT ok((SELECT enabled FROM public.saas_payment_adapters WHERE provider_key = 'synthetic'), 'synthetic adapter is enabled');
SELECT ok((SELECT count(*) = 3 FROM public.saas_payment_retry_policies WHERE provider_key = 'synthetic'), 'synthetic retry schedule is row-driven');
SELECT ok(has_function_privilege('public', 'public.saas_payment_ingest_webhook_v1(text,text,jsonb)', 'EXECUTE') = false,
  'webhook ingest is not executable by public');
SELECT * FROM finish();
ROLLBACK;
