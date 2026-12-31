-- pgTAP: OPS-04 fair tenant queue claim contracts.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT plan(21);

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
  AND has_function_privilege('service_role', 'public.claim_tabular_import_task_v1(uuid,text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.claim_tabular_import_task_v1(uuid,text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.claim_tabular_import_task_v1(uuid,text)', 'EXECUTE')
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

-- Exercise the real worker against an asymmetric backlog and the seeded policy.
UPDATE public.outbound_calls SET scheduled_at = now() + interval '1 day'
WHERE organization_id IS NOT NULL AND status = 'pending' AND scheduled_at <= now();
CREATE TEMP TABLE queue_tenants AS
SELECT gen_random_uuid() AS id, n AS backlog FROM (VALUES (8), (1)) t(n);
INSERT INTO public.organizations(id, name, slug)
SELECT id, 'Fair queue fixture', 'fair-' || id FROM queue_tenants;
INSERT INTO public.outbound_calls(organization_id, call_type, target_type, target_id, method, url, status, priority, scheduled_at)
SELECT id, 'provider_api', 'organization', id, 'GET', 'https://example.test/fair', 'pending', backlog, now()
FROM queue_tenants CROSS JOIN LATERAL generate_series(1, backlog);
CREATE TEMP TABLE first_claims AS SELECT * FROM public.claim_pending_jobs(2);
SELECT is((SELECT count(DISTINCT target_id) FROM first_claims JOIN queue_tenants ON target_id = id),
          2::bigint, 'the first two claims include the smaller tenant despite lower priority');
SELECT is((SELECT count(*) FROM public.claim_pending_jobs(10) j JOIN queue_tenants t ON t.id = j.target_id),
          3::bigint, 'active leases limit the busy tenant to four concurrent jobs');
UPDATE public.outbound_calls SET lease_expires_at = now() - interval '1 second'
WHERE organization_id IN (SELECT id FROM queue_tenants);
UPDATE public.async_queue_fairness_state SET tokens_used = 100
WHERE organization_id IN (SELECT id FROM queue_tenants) AND queue_name = 'outbound_calls';
SELECT is((SELECT count(*) FROM public.claim_pending_jobs(10) j JOIN queue_tenants t ON t.id = j.target_id),
          0::bigint, 'exhausted budgets prevent new claims even when leases expire');

WITH mapping AS (
  INSERT INTO public.mapping_configs (mapping_type, mapping_key, mapping_config)
  VALUES ('webhook_inbound', gen_random_uuid()::text, '{}'::jsonb) RETURNING id
), source AS (
  INSERT INTO public.webhook_sources (organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id)
  SELECT t.id, gen_random_uuid()::text, 'Queue fixture', 'generic', gen_random_uuid()::text, m.id
  FROM queue_tenants t CROSS JOIN mapping m WHERE backlog = 1 RETURNING id, organization_id
)
INSERT INTO public.webhook_inbox (webhook_source_id, organization_id, provider_type, raw_payload, processing_status, correlation_id)
SELECT id, organization_id, 'generic', '{}'::jsonb, 'pending', gen_random_uuid() FROM source;
SELECT is(public.claim_next_webhook_inbox_v1('inbox-worker')->>'organization_id',
          (SELECT id::text FROM queue_tenants WHERE backlog = 1), 'inbox worker leases the source tenant');
SELECT is(public.claim_next_webhook_inbox_v1('inbox-worker'), NULL::jsonb, 'a leased webhook is unavailable');

SELECT * FROM finish();
ROLLBACK;
