-- pgTAP: OPS-04 fair tenant queue claim contracts.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT plan(26);

SELECT has_function('public', 'async_queue_policy_v1', ARRAY['uuid','text'],
  'tenant queue policy resolver exists');
SELECT has_function('public', 'async_queue_active_count_v1', ARRAY['text','uuid'],
  'tenant active-count helper exists');
SELECT has_function('public', 'async_queue_claimable_organizations_v1', ARRAY['text'],
  'claimable tenant resolver exists');
SELECT has_function('public', 'claim_fair_tenant_queue_v1', ARRAY['text','integer','text'],
  'fair tenant claim RPC exists');
SELECT has_function('public', 'claim_next_webhook_inbox_v1', ARRAY['text'],
  'webhook claim wrapper exists');
SELECT ok(
  NOT has_function_privilege('anon', 'public.async_queue_outbound_scope_valid_v1(uuid,text,uuid,uuid,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.async_queue_outbound_scope_valid_v1(uuid,text,uuid,uuid,uuid)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.async_queue_outbound_scope_valid_v1(uuid,text,uuid,uuid,uuid)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.async_queue_policy_v1(uuid,text)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.async_queue_active_count_v1(text,uuid)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.async_queue_claimable_organizations_v1(text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.async_queue_policy_v1(uuid,text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.async_queue_policy_v1(uuid,text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.async_queue_active_count_v1(text,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.async_queue_active_count_v1(text,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.async_queue_claimable_organizations_v1(text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.async_queue_claimable_organizations_v1(text)', 'EXECUTE'),
  'queue policy helpers are executable only by service_role');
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
  'queue claim RPCs are executable only by service_role');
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
  'queue claims use additive tenant scope, renderer exclusion, and canonical import transitions');
SELECT ok(
  to_regclass('public.async_queue_fairness_state') IS NOT NULL,
  'durable fairness state table exists');
SELECT ok(
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.async_queue_fairness_state'::regclass),
  'fairness state is protected by RLS');
SELECT ok(
  pg_get_functiondef('public.claim_fair_tenant_queue_v1(text,integer,text)'::regprocedure) LIKE '%organization_id%',
  'claim function carries materialized tenant scope');
SELECT ok(
  pg_get_functiondef('public.claim_fair_tenant_queue_v1(text,integer,text)'::regprocedure) LIKE '%FOR UPDATE SKIP LOCKED%',
  'claims are idempotent under concurrent workers');
SELECT ok(
  pg_get_functiondef('public.claim_fair_tenant_queue_v1(text,integer,text)'::regprocedure) LIKE '%max_concurrency%',
  'claims enforce row-driven concurrency caps');
SELECT ok(
  pg_get_functiondef('public.claim_fair_tenant_queue_v1(text,integer,text)'::regprocedure) LIKE '%tokens_used%',
  'claims enforce row-driven token budgets');
SELECT throws_ok(
  $$SELECT * FROM public.claim_fair_tenant_queue_v1('unknown_queue', 1, 'pgtap-worker')$$,
  '22023', 'unknown async queue unknown_queue',
  'unknown queue names fail closed');
SELECT throws_ok(
  $$SELECT * FROM public.claim_fair_tenant_queue_v1('outbound_calls', 0, 'pgtap-worker')$$,
  '22023', 'batch size must be between 1 and 1000',
  'missing or invalid batch budgets fail closed');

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

-- Both tenants use the same platform provider, with a distinct tenant-owned
-- workflow step as evidence. Neither job supplies a tenant in its own context.
UPDATE public.outbound_calls SET scheduled_at = now() + interval '1 day'
WHERE organization_id IN (SELECT id FROM queue_tenants);
UPDATE public.async_queue_fairness_state SET tokens_used = 0, virtual_finish = 0
WHERE organization_id IN (SELECT id FROM queue_tenants) AND queue_name = 'outbound_calls';
CREATE TEMP TABLE queue_providers AS SELECT gen_random_uuid() AS shared_id, gen_random_uuid() AS private_id;
INSERT INTO public.providers(id, organization_id, name, provider_type)
SELECT shared_id, '00000000-0000-0000-0000-000000000000'::uuid, 'Shared ' || shared_id, 'http' FROM queue_providers
UNION ALL SELECT private_id, id, 'Private ' || private_id, 'http' FROM queue_providers, queue_tenants WHERE backlog = 8;
CREATE TEMP TABLE queue_workflows AS SELECT id AS tenant, gen_random_uuid() AS template FROM queue_tenants;
INSERT INTO public.workflow_templates(id, name, status, scope_type, scope_id)
SELECT template, 'fair_' || template, 'active', 'tenant', tenant FROM queue_workflows;
INSERT INTO public.workflow_template_steps(workflow_template_id, sequence_order, operation_name, transition_condition, handler_key)
SELECT template, 1, 'call_supplier_api', 'success', 'outbound_http' FROM queue_workflows;
CREATE TEMP TABLE queue_runs AS
SELECT tenant, public.start_workflow_run(template, jsonb_build_object('organization_id', tenant)) AS run_id FROM queue_workflows;
CREATE TEMP TABLE queue_steps AS
SELECT r.*, s.id AS step FROM queue_runs r JOIN public.workflow_run_steps s ON s.workflow_run_id = r.run_id;
SELECT ok(count(*) = 2 AND bool_and(
  public.async_queue_outbound_scope_valid_v1(a.tenant, 'provider', shared_id, NULL, b.step) IS NOT TRUE
  AND public.async_queue_outbound_scope_valid_v1(a.tenant, 'provider', shared_id, NULL, NULL) IS NOT TRUE),
  'a shared provider cannot establish a missing tenant or override another workflow tenant')
FROM queue_steps a JOIN queue_steps b ON b.tenant <> a.tenant CROSS JOIN queue_providers;
DO $fixture$
DECLARE w RECORD;
BEGIN
  FOR w IN SELECT * FROM queue_steps JOIN queue_tenants ON tenant = id LOOP
    PERFORM set_config('app.workflow_run_id', w.run_id::text, true), set_config('app.workflow_run_step_id', w.step::text, true);
    INSERT INTO public.outbound_calls(call_type, target_type, target_id, method, url, priority, workflow_run_step_id, scheduled_at)
    SELECT 'provider_api', 'provider', shared_id, 'GET', 'https://example.test/shared', 100, w.step, now() + interval '1 day'
    FROM queue_providers CROSS JOIN generate_series(1, 2)
    UNION ALL SELECT 'provider_api', 'provider', private_id, 'GET', 'https://example.test/private', 999, w.step, now()
    FROM queue_providers WHERE w.backlog = 8;
  END LOOP;
END;
$fixture$;
-- An eligible provider can become foreign between enqueue and claim.
UPDATE public.providers SET organization_id = (SELECT id FROM queue_tenants WHERE backlog = 1)
WHERE id = (SELECT private_id FROM queue_providers);
SELECT is((SELECT count(*) FROM public.async_queue_claimable_organizations_v1('outbound_calls')
           WHERE organization_id IN (SELECT id FROM queue_tenants)), 0::bigint, 'foreign provider cannot qualify a tenant');

UPDATE public.outbound_calls SET scheduled_at = now() WHERE target_id = (SELECT shared_id FROM queue_providers);
CREATE TEMP TABLE shared_claims AS SELECT * FROM public.claim_pending_jobs(2);
SELECT ok(count(*) = 2 AND count(DISTINCT q.organization_id) = 2 AND count(DISTINCT q.queue_lease_token) = 2
          AND bool_and(q.lease_expires_at > now() AND q.organization_id = s.tenant),
          'two independent leases retain the verified workflow tenants on one shared provider')
FROM shared_claims j JOIN public.outbound_calls q ON q.id = j.job_id JOIN queue_steps s ON s.step = q.workflow_run_step_id
WHERE q.target_id = (SELECT shared_id FROM queue_providers);
SELECT is((SELECT count(*) FROM public.async_queue_fairness_state WHERE queue_name = 'outbound_calls'
           AND organization_id IN (SELECT id FROM queue_tenants) AND tokens_used = 1), 2::bigint,
          'each shared-provider job debits its own tenant once');
UPDATE public.async_queue_fairness_state SET tokens_used = 100
WHERE queue_name = 'outbound_calls' AND organization_id = (SELECT id FROM queue_tenants WHERE backlog = 8);
SELECT results_eq(
  $$SELECT q.organization_id FROM public.claim_pending_jobs(10) j JOIN public.outbound_calls q ON q.id = j.job_id$$,
  $$SELECT id FROM queue_tenants WHERE backlog = 1$$,
  'exhaustion blocks only that tenant even when the provider is shared');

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
