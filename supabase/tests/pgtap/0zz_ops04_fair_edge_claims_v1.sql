-- Exercise the deployed API wrappers and the ordinary SQL worker in one window.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT no_plan();

SELECT ok(bool_and(has_function_privilege('service_role', sig, 'EXECUTE')
    AND has_function_privilege('edge_api_caller_role', sig, 'EXECUTE')
    AND NOT has_function_privilege('anon', sig, 'EXECUTE')
    AND NOT has_function_privilege('authenticated', sig, 'EXECUTE')),
  'both API and public claims retain their worker-only grants')
FROM unnest(ARRAY['public.claim_pending_edge_job_ids_v1(integer)', 'public.claim_edge_job_by_id_v1(uuid)',
                  'api.claim_pending_edge_job_ids_v1(integer)', 'api.claim_edge_job_by_id_v1(uuid)']) sig;
SELECT ok(bool_and(NOT has_function_privilege(r,
  'public.lease_outbound_edge_turn_v1(uuid,uuid,timestamptz,boolean)', 'EXECUTE')
  AND NOT has_function_privilege(r, 'public.outbound_queue_optout_context_v1(public.outbound_calls)', 'EXECUTE')),
  'no external role can bypass the scheduler via the lease helper')
FROM unnest(ARRAY['anon','authenticated','edge_api_caller_role','service_role','ui_rpc_executor']) r;

UPDATE public.outbound_calls SET scheduled_at = now() + interval '1 day'
WHERE status IN ('pending','pending_edge','failed') AND organization_id IS NOT NULL AND scheduled_at <= now();
CREATE TEMP TABLE edge_test_tenants AS SELECT gen_random_uuid() AS org, n FROM (VALUES (8), (1)) t(n);
INSERT INTO public.organizations(id, name, slug)
SELECT org, 'Edge fairness fixture', 'edge-fair-' || org FROM edge_test_tenants;
SELECT public.upsert_settings_value_v1('async_queue_fairness_policy', 'tenant', org,
  '{"queues":{"outbound_calls":{"weight":2,"max_concurrency":2,"token_budget":{"tokens":3,"window_seconds":60}},
              "webhook_inbox":{"weight":1,"max_concurrency":4,"token_budget":{"tokens":20,"window_seconds":60}}}}'::jsonb,
  'test:edge-fairness', 1, 'Synthetic outbound override') FROM edge_test_tenants WHERE n = 8;

CREATE TEMP TABLE edge_test_jobs AS
SELECT org, n, i, gen_random_uuid() AS id FROM edge_test_tenants CROSS JOIN LATERAL generate_series(1,n) i;
INSERT INTO public.outbound_calls(id, organization_id, call_type, target_type, target_id, method, url,
  status, priority, scheduled_at, retry_count, max_retries)
SELECT id, org, 'provider_api', 'organization', org, 'GET', 'https://example.test/fair',
  CASE WHEN i = 3 THEN 'failed' ELSE 'pending_edge' END, n * 100 - i, now(), 0, 2 FROM edge_test_jobs;

CREATE TEMP TABLE edge_test_leases (job_id uuid PRIMARY KEY, lease_token uuid UNIQUE NOT NULL);
GRANT SELECT, INSERT ON edge_test_leases TO edge_api_caller_role;
GRANT SELECT ON edge_test_jobs TO edge_api_caller_role;
SET LOCAL ROLE edge_api_caller_role;
INSERT INTO edge_test_leases SELECT * FROM api.claim_pending_edge_job_ids_v1(0);
RESET ROLE;
SELECT is((SELECT count(*) FROM edge_test_leases), 0::bigint, 'invalid batch is idle');
SET LOCAL ROLE edge_api_caller_role;
INSERT INTO edge_test_leases SELECT * FROM api.claim_pending_edge_job_ids_v1(100);
RESET ROLE;
SELECT is((SELECT count(*) FROM edge_test_leases), 1::bigint, 'one worker starts only one lease');
INSERT INTO edge_test_leases SELECT * FROM api.claim_pending_edge_job_ids_v1(1);
SELECT results_eq(
  $$SELECT j.id FROM edge_test_jobs j JOIN edge_test_leases l ON l.job_id = j.id ORDER BY j.id$$,
  $$SELECT id FROM edge_test_jobs WHERE i = 1 ORDER BY id$$,
  'the low-priority small tenant gets a turn before the noisy tenant repeats');
SELECT ok(count(*) = 2 AND bool_and(o.status = 'in_progress_edge'
    AND o.lease_expires_at = now() + interval '12 minutes' AND o.edge_lease_token = l.lease_token),
  'the ownership envelope matches both 12-minute leases')
FROM edge_test_leases l JOIN public.outbound_calls o ON o.id = l.job_id;

CREATE FUNCTION pg_temp.denied(p_id uuid, p_description text) RETURNS text LANGUAGE sql AS $$
  SELECT throws_ok(format('SELECT * FROM api.claim_edge_job_by_id_v1(%L::uuid)', p_id),
    'P0001', format('claim_edge_job_by_id_v1: outbound call %s is not claimable', p_id), p_description);
$$;
SELECT pg_temp.denied(id, 'a duplicate targeted attempt cannot rotate a live token') FROM edge_test_jobs WHERE i = 1 AND n = 8;
SET LOCAL ROLE edge_api_caller_role;
INSERT INTO edge_test_leases SELECT l.* FROM edge_test_jobs j CROSS JOIN LATERAL api.claim_edge_job_by_id_v1(j.id) l WHERE j.i = 3;
RESET ROLE;
SELECT ok(EXISTS (SELECT FROM edge_test_leases l JOIN edge_test_jobs j ON j.id = l.job_id WHERE j.i = 3),
  'targeting leases the requested retryable failure without substituting a higher priority row');
SELECT ok(tokens_used = 2 AND virtual_finish = 1, 'one debit per attempt at the configured weight')
FROM public.async_queue_fairness_state s JOIN edge_test_tenants t ON t.org = s.organization_id
WHERE s.queue_name = 'outbound_calls' AND n = 8;

-- The same tenant can have both Edge jobs and workflow leases after ACK.
-- Changing inbox status must neither free a slot nor consume an outbound slot.
WITH mapping AS (
  INSERT INTO public.mapping_configs (mapping_type, mapping_key, mapping_config)
  VALUES ('webhook_inbound', gen_random_uuid()::text, '{}') RETURNING id
), source AS (
  INSERT INTO public.webhook_sources (organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id)
  SELECT t.org, gen_random_uuid()::text, 'Mixed queue fixture', 'generic', gen_random_uuid()::text, m.id
  FROM edge_test_tenants t CROSS JOIN mapping m WHERE t.n = 8 RETURNING id, organization_id
)
INSERT INTO public.webhook_inbox (webhook_source_id, organization_id, provider_type, raw_payload,
  processing_status, correlation_id, queue_lease_token, queue_lease_expires_at)
SELECT s.id, s.organization_id, 'generic', jsonb_build_object('event', gen_random_uuid()),
       j.status, gen_random_uuid(), gen_random_uuid(), now() + j.duration
FROM source s CROSS JOIN (VALUES ('pending', interval '1 minute'), ('in_progress', interval '1 minute'),
  ('in_progress', interval '-1 second')) j(status, duration);
SELECT is(public.async_queue_active_count_v1('webhook_inbox', org), 2,
  'raw and post-ACK leases count together, excluding the expired lease and active Edge jobs')
FROM edge_test_tenants WHERE n = 8;
SELECT is(public.async_queue_active_count_v1('outbound_calls', org), 2,
  'only the two live Edge jobs occupy outbound slots') FROM edge_test_tenants WHERE n = 8;
INSERT INTO public.system_work_noisy_neighbor_policy(scope_type, scope_id, queue_key, max_inflight, max_per_minute)
SELECT 'tenant', org, 'events_received', 2, 1 FROM edge_test_tenants WHERE n = 8;
INSERT INTO public.webhook_inbox (webhook_source_id, organization_id, provider_type, raw_payload, processing_status, correlation_id)
SELECT s.id, s.organization_id, 'generic', jsonb_build_object('event', gen_random_uuid()), 'pending', gen_random_uuid()
FROM public.webhook_sources s JOIN edge_test_tenants t ON s.organization_id = t.org
CROSS JOIN generate_series(1, 2) WHERE t.n = 8 AND s.name = 'Mixed queue fixture';
SELECT is(public.claim_next_webhook_inbox_v1('mixed'), NULL::jsonb,
  'a live post-ACK workflow lease keeps the stricter inbox concurrency cap full');
UPDATE public.webhook_inbox SET queue_lease_expires_at = now() - interval '1 second'
WHERE organization_id = (SELECT org FROM edge_test_tenants WHERE n = 8) AND processing_status = 'in_progress';
SELECT is(public.claim_next_webhook_inbox_v1('mixed')->>'organization_id', org::text,
  'the remaining inbox minute token was not spent on the blocked attempt')
FROM edge_test_tenants WHERE n = 8;
UPDATE public.webhook_inbox SET queue_lease_expires_at = now() - interval '1 second'
WHERE organization_id = (SELECT org FROM edge_test_tenants WHERE n = 8) AND queue_lease_token IS NOT NULL;
SELECT is(public.claim_next_webhook_inbox_v1('mixed'), NULL::jsonb,
  'an expired lease cannot replenish the system minute budget');
SELECT is((SELECT sum(units) FROM public.system_work_charges
           WHERE organization_id = (SELECT org FROM edge_test_tenants WHERE n = 8)
             AND queue_key = 'events_received'), 1::bigint, 'only the successful inbox lease incurred a debit');

UPDATE public.outbound_calls SET status = 'pending' WHERE id = (SELECT id FROM edge_test_jobs WHERE i = 4);
SELECT is_empty('SELECT * FROM public.claim_pending_jobs(1)', 'two Edge leases fill SQL capacity');
SELECT is_empty('SELECT * FROM api.claim_pending_edge_job_ids_v1(1)', 'two Edge leases fill batch capacity');
SELECT pg_temp.denied(id, 'the targeted path also observes the concurrency cap') FROM edge_test_jobs WHERE i = 2;

UPDATE public.outbound_calls SET lease_expires_at = now() - interval '1 second'
WHERE id = (SELECT id FROM edge_test_jobs WHERE i = 3);
SELECT results_eq('SELECT job_id FROM public.claim_pending_jobs(1)', 'SELECT id FROM edge_test_jobs WHERE i = 4',
  'SQL can use the released slot and the last token');
SELECT pg_temp.denied(id, 'SQL plus Edge occupy the shared slots') FROM edge_test_jobs WHERE i = 2;
SELECT public.handoff_outbound_call_to_edge_v1(id, 'GET', '{}', 3) FROM edge_test_jobs WHERE i = 4;
SELECT pg_temp.denied(id, 'an unrelated job cannot spend the handoff credit') FROM edge_test_jobs WHERE i = 2;
INSERT INTO edge_test_leases SELECT * FROM api.claim_pending_edge_job_ids_v1(1);
SELECT ok(EXISTS (SELECT FROM edge_test_jobs j JOIN edge_test_leases l ON j.id = l.job_id
    JOIN public.outbound_calls o ON o.id = l.job_id
    WHERE j.i = 4 AND o.queue_lease_token IS NULL AND o.queue_budget_window_started_at IS NULL
      AND o.edge_lease_token = l.lease_token), 'the paid handoff still runs after the final token');
SELECT ok(tokens_used = 3 AND virtual_finish = 1.5, 'handoff does not double-charge tokens or weight')
FROM public.async_queue_fairness_state s JOIN edge_test_tenants t ON t.org = s.organization_id
WHERE s.queue_name = 'outbound_calls' AND n = 8;
UPDATE public.outbound_calls SET status = 'failed', retry_count = 1, lease_expires_at = NULL, edge_lease_token = NULL
WHERE id = (SELECT id FROM edge_test_jobs WHERE i = 4);
SELECT pg_temp.denied(id, 'a failed attempt cannot reuse a spent handoff') FROM edge_test_jobs WHERE i = 4;
SELECT is_empty('SELECT * FROM api.claim_pending_edge_job_ids_v1(1)', 'no tokens left for a new batch job');

UPDATE public.async_queue_fairness_state SET window_started_at = now() - interval '61 seconds'
WHERE organization_id = (SELECT org FROM edge_test_tenants WHERE n = 8) AND queue_name = 'outbound_calls';
INSERT INTO public.organization_lifecycle (organization_id, status, reason)
SELECT org, 'suspended', 'Synthetic pause' FROM edge_test_tenants WHERE n = 8;
SELECT pg_temp.denied(id, 'paused organization cannot request a job') FROM edge_test_jobs WHERE i = 2;
SELECT is_empty('SELECT * FROM api.claim_pending_edge_job_ids_v1(1)', 'paused organization receives no batch turn');
UPDATE public.organization_lifecycle SET status = 'active' WHERE organization_id = (SELECT org FROM edge_test_tenants WHERE n = 8);
UPDATE public.outbound_calls SET context = COALESCE(context, '{}'::jsonb) || '{"source":"user_notice","channel":"email"}'
WHERE id = (SELECT id FROM edge_test_jobs WHERE i = 2);
SELECT pg_temp.denied(id, 'a targeted attempt cannot send a suppressed notice') FROM edge_test_jobs WHERE i = 2;
SELECT is_empty('SELECT * FROM api.claim_pending_edge_job_ids_v1(1)', 'suppressed work returns no lease');
SELECT is((SELECT status::text FROM public.outbound_calls WHERE id = (SELECT id FROM edge_test_jobs WHERE i = 2)),
  'skipped', 'batch suppression is persisted without a transport call');
SELECT results_eq('SELECT job_id FROM api.claim_pending_edge_job_ids_v1(1)', 'SELECT id FROM edge_test_jobs WHERE i = 4',
  'a retry can use the replenished window');
SELECT is((SELECT tokens_used FROM public.async_queue_fairness_state WHERE queue_name = 'outbound_calls'
  AND organization_id = (SELECT org FROM edge_test_tenants WHERE n = 8)), 1, 'only a successful admission consumes a new token');

-- Legacy imports could share a shipment UUID across client partitions.
-- Each provider job has its own verified workflow and no job-context tenant.
UPDATE public.outbound_calls SET scheduled_at = now() + interval '1 day' WHERE id IN (SELECT id FROM edge_test_jobs);
CREATE TEMP TABLE edge_test_partners AS
SELECT gen_random_uuid() AS org, gen_random_uuid() AS client, gen_random_uuid() AS template,
       gen_random_uuid() AS job, gen_random_uuid() AS recipient, n FROM generate_series(1, 2) n;
CREATE TEMP TABLE edge_test_shared_refs AS SELECT gen_random_uuid() AS shipment, gen_random_uuid() AS provider;
INSERT INTO public.organizations(id, name, slug)
SELECT org, 'Edge partner', 'partner-' || org FROM edge_test_partners;
INSERT INTO public.clients(id, organization_id, name, slug, status)
SELECT client, org, 'Queue client', 'qc-' || client, 'active' FROM edge_test_partners;
INSERT INTO public.providers(id, organization_id, name, provider_type, health_status)
SELECT provider, '00000000-0000-0000-0000-000000000000', 'Shared ' || provider, 'http', 'healthy' FROM edge_test_shared_refs;
INSERT INTO public.recipients(id, organization_id, client_id, name, phone_number)
SELECT recipient, org, client, 'Synthetic', '+96650000440' || n FROM edge_test_partners;
INSERT INTO public.recipient_preferences(recipient_id, channel, language, opted_out, opted_out_at)
SELECT recipient, 'whatsapp', 'en', true, now() FROM edge_test_partners WHERE n = 1;
ALTER TABLE public.shipments DISABLE TRIGGER trg_zz_shipments_keep_id_unique;
INSERT INTO public.shipments(id, organization_id, client_id, recipient_id, service_type, tracking_number, status)
SELECT shipment, org, client, recipient, 'delivery', gen_random_uuid()::text, 'pending' FROM edge_test_partners CROSS JOIN edge_test_shared_refs;
ALTER TABLE public.shipments ENABLE TRIGGER trg_zz_shipments_keep_id_unique;
INSERT INTO public.workflow_templates(id, name, status, scope_type, scope_id)
SELECT template, 'queue_' || template, 'active', 'tenant', org FROM edge_test_partners;
INSERT INTO public.workflow_template_steps(workflow_template_id, sequence_order, operation_name, transition_condition, handler_key)
SELECT template, 1, 'call_supplier_api', 'success', 'outbound_http' FROM edge_test_partners;
DO $fixture$
DECLARE
  v_partner record;
  v_run uuid;
  v_step uuid;
BEGIN
  FOR v_partner IN SELECT * FROM edge_test_partners LOOP
    v_run := public.start_workflow_run(v_partner.template, jsonb_build_object('organization_id', v_partner.org));
    SELECT id INTO STRICT v_step FROM public.workflow_run_steps WHERE workflow_run_id = v_run;
    PERFORM set_config('app.workflow_run_id', v_run::text, true), set_config('app.workflow_run_step_id', v_step::text, true);
    INSERT INTO public.outbound_calls(id, call_type, target_type, target_id, method, url, status,
      workflow_run_step_id, shipment_id, context)
    SELECT v_partner.job, 'provider_api', 'provider', provider, 'GET', 'https://example.test/shared',
      'pending_edge', v_step, shipment, '{}' FROM edge_test_shared_refs;
  END LOOP;
END;
$fixture$;
SELECT set_config('app.workflow_run_id', '', true), set_config('app.workflow_run_step_id', '', true);
INSERT INTO public.organization_lifecycle (organization_id, status, reason)
SELECT org, 'suspended', 'Synthetic pause' FROM edge_test_partners WHERE n = 1;
SELECT pg_temp.denied(job, 'matching shipment in another tenant cannot unpause a shared-provider job')
FROM edge_test_partners WHERE n = 1;
SELECT results_eq('SELECT job_id FROM api.claim_pending_edge_job_ids_v1(1)', 'SELECT job FROM edge_test_partners WHERE n = 2',
  'batch uses the independently proven active tenant despite duplicate shipment IDs');
UPDATE public.organization_lifecycle SET status = 'active' WHERE organization_id = (SELECT org FROM edge_test_partners WHERE n = 1);
SELECT results_eq('SELECT job_id FROM api.claim_edge_job_by_id_v1((SELECT job FROM edge_test_partners WHERE n = 1))',
  'SELECT job FROM edge_test_partners WHERE n = 1', 'reactivated shared-provider job is directly claimable');
SELECT is((SELECT count(*) FROM public.async_queue_fairness_state s JOIN edge_test_partners p ON p.org = s.organization_id
           WHERE s.queue_name = 'outbound_calls' AND s.tokens_used = 1), 2::bigint,
  'the shared provider consumes one token from each verified tenant');

-- Both tenants have one delivery. Two SQL turns must not move A behind B's second delivery.
CREATE TEMP TABLE mixed_jobs AS SELECT gen_random_uuid() id, p.*, i FROM edge_test_partners p CROSS JOIN generate_series(1,2) i;
INSERT INTO public.outbound_calls(id, call_type, target_type, target_id, method, url, status, priority)
SELECT id, 'provider_api', 'client', client, 'GET', 'https://example.test/mixed',
       CASE n WHEN 2 THEN 'pending' ELSE 'pending_edge' END, i FROM mixed_jobs;
SELECT results_eq('SELECT job_id FROM public.claim_pending_jobs(2)', 'SELECT id FROM mixed_jobs WHERE n=2 ORDER BY i DESC',
  'A has two paid SQL attempts');
SELECT public.handoff_outbound_call_to_edge_v1(id,'GET','{}',3) FROM mixed_jobs WHERE n=2 AND i=1;
SELECT * FROM api.claim_edge_job_by_id_v1((SELECT id FROM mixed_jobs WHERE n=1 AND i=1));
SELECT results_eq('SELECT job_id FROM api.claim_pending_edge_job_ids_v1(1)', 'SELECT id FROM mixed_jobs WHERE n=2 AND i=1',
  'A receives its paid transport turn before B repeats');
UPDATE public.outbound_calls SET scheduled_at = now() + interval '1 day' WHERE id IN (SELECT id FROM mixed_jobs WHERE n=1);

SELECT public.mark_outbound_call_failure_v2(id,503,'{}','{}','synthetic','test',NULL) FROM mixed_jobs WHERE n=2 AND i=2;
UPDATE public.outbound_calls SET scheduled_at = now() WHERE id IN (SELECT id FROM mixed_jobs WHERE n=2 AND i=2);
UPDATE public.async_queue_fairness_state SET tokens_used = 100
WHERE organization_id = (SELECT org FROM edge_test_partners WHERE n=2) AND queue_name='outbound_calls';
SELECT is(public.dispatch_outbound_call_inline(id,
  '{"timeout_seconds":3,"poll_max_seconds":0,"poll_interval_ms":10,"pending_reschedule_seconds":1,"lease_seconds":30}')->>'status',
  'pending','inline redispatch really hands the failed SQL attempt back to Edge') FROM mixed_jobs WHERE n=2 AND i=2;
SELECT ok(status='pending_edge' AND retry_count=1 AND queue_lease_token IS NULL AND queue_budget_window_started_at IS NULL,
  'SQL failure cancels its payment before inline handoff') FROM public.outbound_calls WHERE id=(SELECT id FROM mixed_jobs WHERE n=2 AND i=2);
SELECT pg_temp.denied(id,'redispatch cannot reuse the failed SQL admission') FROM mixed_jobs WHERE n=2 AND i=2;
UPDATE public.async_queue_fairness_state SET window_started_at = now() - interval '61 seconds'
WHERE organization_id = (SELECT org FROM edge_test_partners WHERE n=2) AND queue_name='outbound_calls';
SELECT results_eq('SELECT job_id FROM api.claim_pending_edge_job_ids_v1(1)', 'SELECT id FROM mixed_jobs WHERE n=2 AND i=2',
  'the inline retry can start once the budget replenishes');

-- Renderer jobs carry a Vault reference as target_id. Their leases must not
-- expose it to the SQL transport or return it in the admission envelope.
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
SELECT set_config('request.jwt.claim.role', 'service_role', true);
SELECT public.upsert_label_provider_settings_v1('global', NULL,
  jsonb_build_object('version', 1, 'providers', jsonb_build_array(jsonb_build_object(
    'name', 'edge-turn-fixture', 'invoke_url', 'https://renderer.example.test/functions/v1/label-renderer',
    'invoke_secret', encode(gen_random_bytes(20), 'hex')))), 'Synthetic renderer admission');
CREATE TEMP TABLE edge_test_render_jobs AS
SELECT (public.invoke_label_renderer(1)->>'edge_job_id')::uuid AS id, 'global' AS kind
UNION ALL
SELECT (public.invoke_label_renderer_print_sync_v1(gen_random_uuid(), gen_random_uuid(),
  jsonb_build_object('organization_id', org, 'execute_dispatch_mode', 'sync_wait'))->>'edge_job_id')::uuid, 'tenant'
FROM edge_test_partners WHERE n = 1;
UPDATE public.outbound_calls SET status = 'failed', retry_count = 0, max_retries = 1, scheduled_at = now()
WHERE id = (SELECT id FROM edge_test_render_jobs WHERE kind = 'global');
-- A legacy receipt can have the right bridge and Vault reference but a URL
-- absent from every approved version. It must not abort a valid retry behind it.
CREATE TEMP TABLE edge_test_invalid_renderer AS
SELECT (public.invoke_label_renderer(1)->>'edge_job_id')::uuid AS id;
SET LOCAL session_replication_role = replica;
UPDATE public.outbound_calls SET url = 'https://unapproved.example.test/renderer', priority = 1000
WHERE id = (SELECT id FROM edge_test_invalid_renderer);
SET LOCAL session_replication_role = origin;
SELECT pg_temp.denied(id, 'targeting cannot lease a renderer outside its approved binding')
FROM edge_test_invalid_renderer;
SELECT is_empty('SELECT * FROM public.claim_pending_jobs(1)', 'SQL cannot acquire renderer jobs');
CREATE TEMP TABLE edge_test_render_leases AS
SELECT * FROM api.claim_edge_job_by_id_v1((SELECT id FROM edge_test_render_jobs WHERE kind = 'tenant'));
INSERT INTO edge_test_render_leases SELECT * FROM api.claim_pending_edge_job_ids_v1(1);
SELECT ok(count(*) = 2 AND bool_and(o.renderer_credential_ref IS NOT NULL
  AND o.edge_lease_token = l.lease_token AND o.lease_expires_at = now() + interval '12 minutes'
  AND public.async_queue_active_count_v1('outbound_calls', o.organization_id) > 0
  AND to_jsonb(l) - 'lease_token' - 'job_id' = '{}'::jsonb),
  'both renderer scopes get fenced, counted leases without secrets')
FROM edge_test_render_leases l JOIN edge_test_render_jobs j ON j.id = l.job_id JOIN public.outbound_calls o ON o.id = j.id;
SELECT ok(EXISTS (SELECT FROM edge_test_invalid_renderer i JOIN public.outbound_calls o USING (id)
  WHERE o.status = 'pending_edge' AND o.edge_lease_token IS NULL AND o.lease_expires_at IS NULL),
  'batch skipped the invalid receipt without mutating it');
SELECT is_empty('SELECT * FROM api.claim_pending_edge_job_ids_v1(1)', 'idle batch never reissues active leases');

-- No active leases yet. Queued attempts alone cannot consume concurrency.
CREATE TEMP TABLE edge_test_system AS
SELECT gen_random_uuid() AS org, gen_random_uuid() AS sql_job, gen_random_uuid() AS direct_job,
       gen_random_uuid() AS next_job;
INSERT INTO public.organizations(id, name, slug) SELECT org, 'System limit', 'edge-system-' || org FROM edge_test_system;
INSERT INTO public.system_work_noisy_neighbor_policy(scope_type, scope_id, queue_key, max_inflight, max_per_minute)
SELECT 'tenant', org, 'messages_and_calls', 1, 2 FROM edge_test_system;
INSERT INTO public.outbound_calls(id, organization_id, call_type, target_type, target_id, method, url, status)
SELECT j.id, f.org, 'provider_api', 'organization', f.org, 'GET', 'https://example.test/system', j.status
FROM edge_test_system f CROSS JOIN LATERAL (VALUES
  (f.sql_job, 'pending'), (f.direct_job, 'pending_edge'), (f.next_job, 'pending_edge')) j(id, status);
SELECT results_eq('SELECT job_id FROM public.claim_pending_jobs(1)', 'SELECT sql_job FROM edge_test_system',
  'SQL takes the first system token even with other jobs waiting');
SELECT pg_temp.denied(direct_job, 'SQL occupies the one system slot') FROM edge_test_system;
SELECT public.handoff_outbound_call_to_edge_v1(sql_job, 'GET', '{}', 3) FROM edge_test_system;
SELECT results_eq('SELECT job_id FROM api.claim_edge_job_by_id_v1((SELECT direct_job FROM edge_test_system))',
  'SELECT direct_job FROM edge_test_system', 'a targeted lease takes the last system token');
SELECT pg_temp.denied(sql_job, 'even a paid handoff must wait for the system slot') FROM edge_test_system;
UPDATE public.outbound_calls SET lease_expires_at = now() - interval '1 second'
WHERE id = (SELECT direct_job FROM edge_test_system);
SELECT pg_temp.denied(next_job, 'a new attempt cannot spend the paid reservation') FROM edge_test_system;
-- A fairness window can roll while the independent system minute is still full.
UPDATE public.outbound_calls SET queue_budget_window_started_at = now() - interval '61 seconds'
WHERE id = (SELECT sql_job FROM edge_test_system);
UPDATE public.async_queue_fairness_state SET window_started_at = now() - interval '61 seconds'
WHERE queue_name = 'outbound_calls' AND organization_id = (SELECT org FROM edge_test_system);
SELECT results_eq('SELECT job_id FROM api.claim_pending_edge_job_ids_v1(1)', 'SELECT sql_job FROM edge_test_system',
  'a paid transfer resumes without an extra system charge');
UPDATE public.outbound_calls SET lease_expires_at = now() - interval '1 second'
WHERE id = (SELECT sql_job FROM edge_test_system);
UPDATE public.async_queue_fairness_state SET window_started_at = now() - interval '61 seconds'
WHERE queue_name = 'outbound_calls' AND organization_id = (SELECT org FROM edge_test_system);
SELECT is_empty('SELECT * FROM api.claim_pending_edge_job_ids_v1(1)', 'a new fairness window cannot reset the system minute');
SELECT is((SELECT sum(units) FROM public.system_work_charges
           WHERE queue_key = 'messages_and_calls' AND organization_id = (SELECT org FROM edge_test_system)),
          2::bigint, 'one SQL-to-Edge admission and one direct claim cost exactly two units');
UPDATE public.system_work_charges SET charged_at = charged_at - interval '61 seconds'
WHERE queue_key = 'messages_and_calls' AND organization_id = (SELECT org FROM edge_test_system);
SELECT results_eq('SELECT job_id FROM api.claim_pending_edge_job_ids_v1(1)', 'SELECT next_job FROM edge_test_system',
  'the independent rolling minute replenishes once the old charges expire');
SELECT is((SELECT sum(units) FROM public.system_work_charges
           WHERE queue_key = 'messages_and_calls' AND organization_id = (SELECT org FROM edge_test_system)
             AND charged_at > now() - interval '60 seconds'), 1::bigint, 'the new batch lease costs one unit');

SELECT set_config('app.workflow_run_id', '', true), set_config('app.workflow_run_step_id', '', true);
CREATE TEMP TABLE notices AS SELECT gen_random_uuid() id, p.* FROM edge_test_partners p;
INSERT INTO public.outbound_calls(id, call_type, target_type, target_id, shipment_id, method, url, status, context)
SELECT a.id, 'comms_whatsapp', 'recipient', a.recipient, shipment, 'POST', 'https://example.test/notice',
       'pending_edge', jsonb_build_object('recipient_id', b.recipient)
FROM notices a JOIN notices b ON a.n <> b.n CROSS JOIN edge_test_shared_refs;
SELECT is_empty('SELECT * FROM api.claim_pending_edge_job_ids_v1(1)', 'foreign opt-in cannot authorize a delivery');
SELECT pg_temp.denied(id,'foreign opt-in cannot authorize a targeted delivery') FROM notices WHERE n=1;
SELECT ok(count(*)=2 AND bool_and(o.status='pending_edge' AND d.id IS NULL),
  'foreign opt-out cannot suppress work or enter the audit')
FROM notices j JOIN public.outbound_calls o USING(id)
LEFT JOIN public.decision_log d ON d.resource_id=j.id AND d.decision_point='opt_out_enforcement';
UPDATE public.outbound_calls SET status='pending' WHERE id IN (SELECT id FROM notices);
SELECT is_empty('SELECT * FROM public.claim_pending_jobs(1)','SQL cannot consult a foreign recipient either');
UPDATE public.outbound_calls SET status='pending_edge', context='{}' WHERE id IN (SELECT id FROM notices);
-- Legacy inconsistent shipment references cannot import another tenant's preferences.
SET LOCAL session_replication_role = replica;
UPDATE public.shipments SET recipient_id=(SELECT recipient FROM notices WHERE n=2) WHERE client_id=(SELECT client FROM notices WHERE n=1);
SET LOCAL session_replication_role = origin;
SELECT pg_temp.denied(id,'a foreign fallback cannot authorize delivery') FROM notices WHERE n=1;
SET LOCAL session_replication_role = replica;
UPDATE public.shipments s SET recipient_id=j.recipient FROM notices j WHERE s.client_id=j.client AND j.n=1;
SET LOCAL session_replication_role = origin;
UPDATE public.outbound_calls o SET context=jsonb_build_object('recipient_id',j.recipient) FROM notices j WHERE o.id=j.id AND j.n=1;
SELECT results_eq('SELECT job_id FROM api.claim_edge_job_by_id_v1((SELECT id FROM notices WHERE n=2))',
  'SELECT id FROM notices WHERE n=2','shipment fallback resolves only the local recipient despite duplicate shipment IDs');
SELECT is_empty('SELECT * FROM api.claim_pending_edge_job_ids_v1(1)', 'local opt-out suppresses delivery');
SELECT is((SELECT d.decision_inputs->>'recipient_id' FROM public.decision_log d JOIN notices j ON d.resource_id=j.id
  WHERE j.n=1 AND d.organization_id=j.org AND d.decision_point='opt_out_enforcement'),
  (SELECT recipient::text FROM notices WHERE n=1), 'only the verified recipient enters the suppression audit');

SELECT * FROM finish();
ROLLBACK;
