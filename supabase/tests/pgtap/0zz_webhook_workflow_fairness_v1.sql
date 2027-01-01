-- Exercise both cron paths against real entry/child lineage, including an
-- inline ACK, an older noisy backlog and a late single delivery.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SET LOCAL request.jwt.claims = '{"role":"service_role"}';
SET LOCAL app.force_worker = 'webhook_processor_worker';

CREATE TEMP TABLE tenants AS
SELECT label, backlog, gen_random_uuid() AS org, gen_random_uuid() AS source,
       gen_random_uuid() AS client, gen_random_uuid() AS sender,
       gen_random_uuid() AS template, gen_random_uuid() AS mapping, gen_random_uuid()::text AS token
FROM (VALUES ('busy', 8), ('small', 1), ('inline', 1)) x(label, backlog);

INSERT INTO public.organizations(id, name, slug)
SELECT org, 'Worker fixture', 'worker-' || org FROM tenants;
INSERT INTO public.clients(id, organization_id, name, slug, status)
SELECT client, org, 'Worker fixture', 'worker-' || client, 'active' FROM tenants;
INSERT INTO public.senders(id, client_id, name, brand_name, auto_provisioned, auto_recreate, status)
SELECT sender, client, 'Worker fixture', 'Worker fixture', true, true, 'active' FROM tenants;
INSERT INTO public.mapping_configs(id, mapping_type, mapping_key, mapping_config, mapping_version)
SELECT mapping, 'webhook_inbound', 'worker-' || mapping, '{}', 1 FROM tenants;
INSERT INTO public.workflow_templates(id, name, description, version, status, scope_type, scope_id)
SELECT template, 'worker_' || template, 'Worker fixture', 1, 'active', 'tenant', org FROM tenants;
INSERT INTO public.workflow_template_steps(workflow_template_id, sequence_order, operation_name,
    operation_settings_category, transition_condition, handler_key, handler_version, metadata, enabled)
SELECT template, 1, 'workflow_control', 'workflow', 'always', 'workflow_control', 'v1',
       '{"action":"complete"}', true FROM tenants;
INSERT INTO public.webhook_sources(id, organization_id, source_identifier, name, provider_type,
                                  auth_token, mapping_config_id, enabled, sender_id)
SELECT source, org, 'worker-' || source, 'Worker fixture', 'provider', token, mapping, true, sender FROM tenants;

WITH policies AS (
  INSERT INTO public.settings_versions(category, scope_type, scope_id, version, value, schema_version,
                                       change_reason, approved_at, effective_from)
  SELECT 'webhook_ingest_policy', 'source', source, 1,
         jsonb_build_object('version', 1, 'ack', jsonb_build_object('mode','synchronous_success'),
           'workflow', jsonb_build_object('intent', 'pgtap.followup', 'template_id', template,
             'launch_mode', CASE WHEN label = 'inline' THEN 'sync_only' ELSE 'in_background' END)),
         1, 'Worker fixture', now(), now() FROM tenants
  UNION ALL
  SELECT 'async_queue_fairness_policy', 'tenant', org, 1,
         '{"queues":{"webhook_inbox":{"weight":2,"max_concurrency":2,"token_budget":{"tokens":3,"window_seconds":60}}}}'::jsonb,
         1, 'Worker fixture', now(), now() FROM tenants WHERE label = 'busy'
  RETURNING *
)
INSERT INTO public.settings(category, scope_type, scope_id, settings_version_id, cached_value, last_updated)
SELECT category, scope_type, scope_id, id, value, now() FROM policies
ON CONFLICT (category, scope_type, scope_hash) DO UPDATE
SET settings_version_id = excluded.settings_version_id, cached_value = excluded.cached_value;

CREATE TEMP TABLE receipts AS
SELECT label, org, n, public.workflow_intake_webhook(token, '{"content-type":"application/json"}',
                                                     body::text, body) AS ack
FROM tenants CROSS JOIN LATERAL generate_series(1, backlog) n
CROSS JOIN LATERAL (SELECT jsonb_build_object('event',
  jsonb_build_object('type','pgtap.followup','id', source || '-' || n)) AS body) payload;
CREATE TEMP VIEW jobs AS
SELECT label, org, n, (ack->>'webhook_id')::uuid AS inbox, (ack->>'workflow_run_id')::uuid AS entry,
       (ack->>'followup_workflow_run_id')::uuid AS child FROM receipts;

-- Defer entries, leaving real children runnable. The inline child is already complete.
UPDATE public.workflow_run_steps SET run_at = now() + interval '1 day'
WHERE workflow_run_id IN (SELECT entry FROM jobs WHERE label <> 'inline');
UPDATE public.webhook_inbox i SET created_at = now() - (10 - j.n) * interval '1 minute'
FROM jobs j WHERE i.id = j.inbox AND j.label = 'busy';
UPDATE public.workflow_runs r SET created_at = now() - (10 - j.n) * interval '1 minute'
FROM jobs j WHERE r.id = j.child AND j.label = 'busy';
INSERT INTO public.organization_lifecycle(organization_id, status, reason)
SELECT org, 'suspended', 'Worker fixture' FROM tenants WHERE label = 'inline';

-- Keep ordinary work in the same tick, even with the default webhook entry_point.
CREATE TEMP TABLE ordinary AS
SELECT public.start_workflow_run(template, jsonb_build_object('organization_id', org, 'idempotency_key', gen_random_uuid())) AS id
FROM tenants WHERE label = 'busy';

WITH cadence AS (
  UPDATE public.settings_versions SET value = jsonb_set(value,
    '{workers,webhook_processor_worker,batch_size}', '3')
  WHERE category = 'worker_cadence' AND scope_type = 'global' RETURNING id, value
)
UPDATE public.settings s SET cached_value = c.value FROM cadence c WHERE s.settings_version_id = c.id;
UPDATE public.cron_config SET enabled = true, batch_size = 3 WHERE worker_name = 'webhook_processor_worker';

SELECT plan(36);
SELECT is((SELECT count(DISTINCT child) FROM jobs), 10::bigint, 'each delivery has a distinct follow-up');
SELECT is((SELECT count(*) FROM jobs j JOIN public.webhook_inbox i ON i.id = j.inbox
           WHERE i.workflow_run_id = j.entry AND i.processing_status = 'in_progress' AND j.label <> 'inline'),
          9::bigint, 'actual background intake owns in-progress inbox rows');
SELECT is((SELECT workflow_status FROM public.workflow_runs WHERE id = (SELECT child FROM jobs WHERE label = 'inline')),
          'completed', 'sync_only still completes its follow-up inline');
SELECT is((SELECT tokens_used FROM public.async_queue_fairness_state WHERE queue_name = 'webhook_inbox'
  AND organization_id = (SELECT org FROM tenants WHERE label = 'inline')), 1,
  'sync_only charges exactly once including inline finalization');
SELECT is((SELECT count(*) FROM jobs j JOIN public.webhook_inbox i ON i.id = j.inbox
  WHERE i.queue_lease_token IS NOT NULL), 0::bigint, 'successful sync releases the lease');
SELECT is((SELECT batch_size FROM public.check_throttle('webhook_processor_worker')), 3, 'three-slot tick');
SELECT is(public.run_webhook_processor_worker()::jsonb,
          '{"status":"completed","items_processed":3,"error":false}'::jsonb, 'real mixed tick runs three jobs');
SELECT is((SELECT count(*) FROM public.workflow_run_steps WHERE workflow_run_id IN (SELECT id FROM ordinary)
           AND step_status = 'completed'), 1::bigint, 'ordinary run advances under webhook pressure');
SELECT is((SELECT count(DISTINCT org) FROM jobs j JOIN public.workflow_run_steps s ON j.child = s.workflow_run_id
           WHERE s.step_status = 'completed' AND label <> 'inline'), 2::bigint, 'small tenant advances in the first tick');
SELECT is((SELECT count(*) FROM public.async_queue_fairness_state a JOIN tenants t ON a.organization_id = t.org
           WHERE t.label <> 'inline' AND a.queue_name = 'webhook_inbox' AND a.tokens_used = 1 AND
             a.virtual_finish = CASE t.label WHEN 'busy' THEN 0.5 ELSE 1 END), 2::bigint,
          'each background step debits the shared account at its configured weight');
SELECT ok(NOT EXISTS (SELECT FROM public.async_queue_fairness_state a JOIN tenants t ON a.organization_id = t.org
                      WHERE t.label = 'inline' AND a.queue_name = 'webhook_inbox' AND a.tokens_used <> 1), 'paused entry consumes nothing');

CREATE TEMP VIEW busy_account AS
SELECT * FROM public.async_queue_fairness_state
WHERE queue_name = 'webhook_inbox' AND organization_id = (SELECT org FROM tenants WHERE label = 'busy');
UPDATE public.webhook_inbox SET processing_status = 'pending', queue_lease_expires_at = now() + interval '1 minute',
    queue_lease_token = gen_random_uuid() WHERE id = (SELECT inbox FROM jobs WHERE label = 'busy' AND n = 2);
SELECT is(public.run_webhook_processor_worker()->>'items_processed', '1', 'one existing external lease uses one of two slots');
SELECT is((SELECT step_status FROM public.workflow_run_steps WHERE workflow_run_id = (
  SELECT child FROM jobs WHERE label = 'busy' AND n = 2)), 'pending', 'live lease prevents double claiming');
SELECT is((SELECT tokens_used FROM busy_account), 2, 'only a locked ready run is charged');
UPDATE public.webhook_inbox SET queue_lease_expires_at = now() - interval '1 second'
WHERE id = (SELECT inbox FROM jobs WHERE label = 'busy' AND n = 2);
SELECT is(public.run_webhook_processor_worker()->>'items_processed', '1', 'remaining token bounds the next batch');
SELECT is((SELECT step_status FROM public.workflow_run_steps WHERE workflow_run_id = (
  SELECT child FROM jobs WHERE label = 'busy' AND n = 2)), 'completed', 'expired lease re-enters FIFO');
SELECT ok((SELECT queue_lease_token IS NULL AND queue_lease_expires_at IS NULL AND processing_status <> 'pending'
  FROM public.webhook_inbox WHERE id = (SELECT inbox FROM jobs WHERE label = 'busy' AND n = 2)),
  'completed retry cannot be claimed again as raw pending work');
SELECT is(public.run_webhook_processor_worker()->>'items_processed', '0', 'token exhaustion stops the processor');
SELECT is(public.run_workflow_engine_worker_step_v1((SELECT child FROM jobs WHERE label = 'busy' AND n = 8))->>'status',
          'idle', 'directed workflow engine continuation cannot bypass the same budget');

UPDATE public.async_queue_fairness_state SET window_started_at = now() - interval '61 seconds'
WHERE organization_id = (SELECT org FROM tenants WHERE label = 'busy') AND queue_name = 'webhook_inbox';
SELECT is(public.run_webhook_processor_worker()->>'items_processed', '2', 'window replenishes, concurrency caps the batch');
SELECT is((SELECT tokens_used FROM busy_account), 2, 'new window starts with exactly two charges');

-- A handler replacing its fence must roll back both the handler's write and
-- the completed step. Its failed reservation expires before another attempt.
CREATE FUNCTION pg_temp.replace_worker_lease() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.webhook_inbox SET queue_lease_token = gen_random_uuid()
  WHERE queue_claimed_by = 'workflow:' || NEW.workflow_run_id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER replace_worker_lease AFTER UPDATE OF step_status ON public.workflow_run_steps
  FOR EACH ROW WHEN (NEW.step_status = 'completed') EXECUTE FUNCTION pg_temp.replace_worker_lease();
SELECT is(public.run_webhook_processor_worker()::jsonb,
          '{"status":"completed","items_processed":0,"error":true}'::jsonb, 'lost lease refuses completion');
DROP TRIGGER replace_worker_lease ON public.workflow_run_steps;
SELECT is(public.async_queue_active_count_v1('webhook_inbox', (SELECT org FROM tenants WHERE label = 'busy')),
          1, 'raw queue sees the failed in-progress workflow lease');
SELECT is((SELECT step_status FROM public.workflow_run_steps WHERE workflow_run_id = (
  SELECT child FROM jobs WHERE label = 'busy' AND n = 6)), 'pending', 'failed fence rolls back progression');
UPDATE public.async_queue_fairness_state SET window_started_at = now() - interval '61 seconds'
WHERE organization_id = (SELECT org FROM tenants WHERE label = 'busy') AND queue_name = 'webhook_inbox';
SELECT is(public.run_workflow_engine_worker_step_v1((SELECT child FROM jobs WHERE label = 'busy' AND n = 6))->>'status',
          'idle', 'another worker cannot take the failed reservation before expiry');
UPDATE public.webhook_inbox SET queue_lease_expires_at = now() - interval '1 second'
WHERE id = (SELECT inbox FROM jobs WHERE label = 'busy' AND n = 6);
SELECT is(public.run_workflow_engine_worker_step_v1((SELECT child FROM jobs WHERE label = 'busy' AND n = 6))->>'items_processed',
          '1', 'engine recovers the due step after expiry');
SELECT is(public.run_workflow_engine_worker_step_v1((SELECT child FROM jobs WHERE label = 'busy' AND n = 6))->>'status',
          'idle', 'completed child cannot execute twice');
SELECT is(public.run_workflow_engine_worker_step_v1((SELECT entry FROM jobs WHERE label = 'busy' AND n = 6))->>'status',
          'idle', 'future entry retry cannot spend tokens');

-- A real child with contradictory ownership cannot borrow the other account.
UPDATE public.workflow_runs SET context = jsonb_set(context, '{webhook_id}', to_jsonb((SELECT inbox FROM jobs WHERE label = 'small')))
WHERE id = (SELECT child FROM jobs WHERE label = 'busy' AND n = 8);
SELECT is(public.run_workflow_engine_worker_step_v1((SELECT child FROM jobs WHERE label = 'busy' AND n = 8))->>'status',
          'idle', 'forged context is neither an authorized webhook nor unrestricted ordinary work');
UPDATE public.settings SET cached_value = '{"queues":{}}' WHERE category = 'async_queue_fairness_policy'
  AND scope_id = (SELECT org FROM tenants WHERE label = 'busy');
SELECT is(public.run_webhook_processor_worker()->>'items_processed', '0', 'missing tenant queue policy fails closed');
-- Exhaust the inline tenant's existing account, then replay the same event.
UPDATE public.organization_lifecycle SET status = 'active' WHERE organization_id = (SELECT org FROM tenants WHERE label = 'inline');
UPDATE public.async_queue_fairness_state SET tokens_used = 100
WHERE queue_name = 'webhook_inbox' AND organization_id = (SELECT org FROM tenants WHERE label = 'inline');
CREATE TEMP VIEW inline_call AS
SELECT public.workflow_intake_webhook(token, '{"content-type":"application/json"}', body::text, body) AS ack
FROM tenants CROSS JOIN LATERAL (SELECT jsonb_build_object('event', jsonb_build_object(
  'id', source || '-deferred', 'type', 'pgtap.followup')) AS body) payload WHERE label = 'inline';
CREATE TEMP TABLE deferred AS SELECT * FROM inline_call;
SELECT is((SELECT ack->>'followup_sync' FROM deferred), 'false', 'no inline execution outside the budget');
SELECT is((SELECT r.workflow_status FROM public.workflow_runs r JOIN deferred d
  ON r.id = (d.ack->>'followup_workflow_run_id')::uuid), 'pending', 'deferred child remains durable');
SELECT ok((SELECT c.ack->>'ack_outcome' = 'ack_replayed' AND c.ack->>'webhook_id' = d.ack->>'webhook_id'
  FROM inline_call c CROSS JOIN deferred d), 'replay returns the same inbox without duplicate work');
UPDATE public.async_queue_fairness_state SET window_started_at = now() - interval '61 seconds'
WHERE queue_name = 'webhook_inbox' AND organization_id = (SELECT org FROM tenants WHERE label = 'inline');
SELECT is(public.run_workflow_engine_worker_step_v1((SELECT (ack->>'followup_workflow_run_id')::uuid FROM deferred))->>'items_processed',
          '1', 'deferred sync child runs after window reset');

UPDATE public.cron_config SET enabled = false WHERE worker_name = 'webhook_processor_worker';
SELECT is(public.run_webhook_processor_worker()->>'status', 'throttled', 'disabled cadence takes precedence');
SELECT ok(NOT EXISTS (
  SELECT FROM (VALUES ('anon'), ('authenticated'), ('service_role')) roles(role_name)
  WHERE has_function_privilege(role_name,
    'public.claim_webhook_workflows_v1(integer,text[],boolean,uuid,uuid[])', 'EXECUTE')
), 'no external caller can choose a pause list, target or batch');
SELECT * FROM finish();
ROLLBACK;
