-- pgTAP: OPS-04 fair tenant queue claim contracts.
BEGIN;
SELECT plan(16);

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
  has_function_privilege('service_role', 'public.async_queue_policy_v1(uuid,text)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.async_queue_active_count_v1(text,uuid)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.async_queue_claimable_organizations_v1(text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.async_queue_policy_v1(uuid,text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.async_queue_policy_v1(uuid,text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.async_queue_active_count_v1(text,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.async_queue_active_count_v1(text,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.async_queue_claimable_organizations_v1(text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.async_queue_claimable_organizations_v1(text)', 'EXECUTE'),
  'queue policy helpers are executable only by service_role'
);
SELECT ok(
  has_function_privilege('service_role', 'public.claim_fair_tenant_queue_v1(text,integer,text)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.claim_fair_tenant_queue_v1(text,integer,text,uuid)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.claim_pending_jobs(integer)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.claim_next_tabular_import_task_v1(text)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.claim_next_webhook_inbox_v1(text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.claim_fair_tenant_queue_v1(text,integer,text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.claim_fair_tenant_queue_v1(text,integer,text,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.claim_pending_jobs(integer)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.claim_next_tabular_import_task_v1(text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.claim_next_webhook_inbox_v1(text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.claim_fair_tenant_queue_v1(text,integer,text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.claim_fair_tenant_queue_v1(text,integer,text,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.claim_pending_jobs(integer)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.claim_next_tabular_import_task_v1(text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.claim_next_webhook_inbox_v1(text)', 'EXECUTE'),
  'queue claim RPCs are executable only by service_role'
);
SELECT ok(
  EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.outbound_calls'::regclass
      AND attname = 'organization_id' AND NOT attisdropped
  )
  AND EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.webhook_inbox'::regclass
      AND attname = 'organization_id' AND NOT attisdropped
  )
  AND pg_get_functiondef('public.async_queue_claimable_organizations_v1(text)'::regprocedure)
      LIKE '%renderer_credential_ref IS NULL%'
  AND pg_get_functiondef('public.claim_fair_tenant_queue_v1(text,integer,text)'::regprocedure)
      LIKE '%tabular_import_transition_task_system_v1%'
  AND pg_get_functiondef('public.claim_fair_tenant_queue_v1(text,integer,text)'::regprocedure)
      LIKE '%t.status IN (''open'', ''queued'') AND r.queue_lease_expires_at IS NULL%'
  AND pg_get_functiondef('public.claim_fair_tenant_queue_v1(text,integer,text)'::regprocedure)
      LIKE '%r.status = ''queued''%'
  AND pg_get_functiondef('public.async_queue_claimable_organizations_v1(text)'::regprocedure)
      LIKE '%r.task_id = t.id%'
  AND pg_get_functiondef('public.claim_fair_tenant_queue_v1(text,integer,text)'::regprocedure)
      LIKE '%t.status IN (''open'', ''queued'', ''in_progress'')%'
  AND pg_get_functiondef('public.claim_fair_tenant_queue_v1(text,integer,text)'::regprocedure)
      LIKE '%r.queue_lease_expires_at IS NOT NULL%'
  AND pg_get_functiondef('public.claim_fair_tenant_queue_v1(text,integer,text)'::regprocedure)
      LIKE '%v_skipped_orgs%'
  AND pg_get_functiondef('public.claim_fair_tenant_queue_v1(text,integer,text)'::regprocedure)
      LIKE '%organization_id = ANY(v_skipped_orgs)%'
  AND pg_get_functiondef('public.claim_tabular_import_task_v1(uuid,text)'::regprocedure)
      LIKE '%claim_fair_tenant_queue_v1(%',
  'queue claims use additive tenant scope, renderer exclusion, and canonical import transitions'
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
