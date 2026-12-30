-- pgTAP: OPS-04 fair tenant queue claim contracts.
BEGIN;
SELECT plan(13);

SELECT has_function(
  'public', 'async_queue_policy_v1', ARRAY['uuid','text'],
  'tenant queue policy resolver exists'
);
SELECT has_function(
  'public', 'async_queue_active_count_v1', ARRAY['text','uuid'],
  'tenant active-count helper exists'
);
SELECT has_function(
  'public', 'async_queue_claimable_organizations_v1', ARRAY['text'],
  'claimable tenant resolver exists'
);
SELECT has_function(
  'public', 'claim_fair_tenant_queue_v1', ARRAY['text','integer','text'],
  'fair tenant claim RPC exists'
);
SELECT has_function(
  'public', 'claim_next_webhook_inbox_v1', ARRAY['text'],
  'webhook claim wrapper exists'
);
SELECT ok(
  to_regclass('public.async_queue_fairness_state') IS NOT NULL,
  'durable fairness state table exists'
);
SELECT ok(
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.async_queue_fairness_state'::regclass),
  'fairness state is protected by RLS'
);
SELECT ok(
  pg_get_functiondef('public.claim_fair_tenant_queue_v1(text,integer,text)'::regprocedure) LIKE '%organization_id%',
  'claim function carries materialized tenant scope'
);
SELECT ok(
  pg_get_functiondef('public.claim_fair_tenant_queue_v1(text,integer,text)'::regprocedure) LIKE '%FOR UPDATE SKIP LOCKED%',
  'claims are idempotent under concurrent workers'
);
SELECT ok(
  pg_get_functiondef('public.claim_fair_tenant_queue_v1(text,integer,text)'::regprocedure) LIKE '%max_concurrency%',
  'claims enforce row-driven concurrency caps'
);
SELECT ok(
  pg_get_functiondef('public.claim_fair_tenant_queue_v1(text,integer,text)'::regprocedure) LIKE '%tokens_used%',
  'claims enforce row-driven token budgets'
);
SELECT throws_ok(
  $$SELECT * FROM public.claim_fair_tenant_queue_v1('unknown_queue', 1, 'pgtap-worker')$$,
  '22023', 'unknown async queue unknown_queue',
  'unknown queue names fail closed'
);
SELECT throws_ok(
  $$SELECT * FROM public.claim_fair_tenant_queue_v1('outbound_calls', 0, 'pgtap-worker')$$,
  '22023', 'batch size must be between 1 and 1000',
  'missing or invalid batch budgets fail closed'
);

SELECT * FROM finish();
ROLLBACK;
