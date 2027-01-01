-- Exercise SQL dispatch, Edge leases and synthetic results without invoking transport.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SET LOCAL app.force_worker = 'outbound_worker';
SELECT plan(19);
SELECT public.create_next_partitions();

SELECT ok(bool_and(has_function_privilege('service_role', sig, 'EXECUTE')
    AND NOT has_function_privilege('anon', sig, 'EXECUTE')
    AND NOT has_function_privilege('authenticated', sig, 'EXECUTE')),
  'the resolver and answer guards keep their restricted grants')
FROM unnest(ARRAY['public.resolve_organization_id_strict(text,uuid)',
                  'public.apply_outbound_call_failover_v1(uuid,jsonb,text,uuid)',
                  'public.provider_answer_setting_organization_v1(text)',
                  'public.provider_answer_setting_allowed_v1(text,jsonb,jsonb)']) sig;

SELECT ok(has_function_privilege('authenticated', 'public.run_outbound_worker()', 'EXECUTE')
      AND has_function_privilege('service_role', 'public.run_outbound_worker()', 'EXECUTE')
      AND NOT has_function_privilege('anon', 'public.run_outbound_worker()', 'EXECUTE'),
  'inline and service callers retain worker access, anonymous callers do not');

-- Only the fixture should be due in this disposable database.
UPDATE public.outbound_calls SET scheduled_at = now() + interval '1 day'
 WHERE status = 'pending' AND organization_id IS NOT NULL AND scheduled_at <= now();

CREATE TEMP TABLE partners AS
SELECT n, gen_random_uuid() AS org, gen_random_uuid() AS client, gen_random_uuid() AS recipient
  FROM generate_series(1, 2) n;
CREATE TEMP TABLE shared_refs AS SELECT gen_random_uuid() AS shipment, gen_random_uuid() AS provider;
INSERT INTO public.organizations(id, name, slug)
SELECT org, 'Worker fixture', 'worker-' || org FROM partners;
INSERT INTO public.clients(id, organization_id, name, slug, status)
SELECT client, org, 'Worker client', 'client-' || client, 'active' FROM partners;
INSERT INTO public.providers(id, organization_id, name, provider_type, health_status)
SELECT provider, '00000000-0000-0000-0000-000000000000', 'Shared ' || provider, 'http', 'healthy'
  FROM shared_refs;
INSERT INTO public.recipients(id, organization_id, client_id, name, phone_number)
SELECT recipient, org, client, 'Synthetic', '+96650000450' || n FROM partners;
INSERT INTO public.recipient_preferences(recipient_id, channel, language, opted_out, opted_out_at)
SELECT recipient, 'whatsapp', 'en', true, now() FROM partners;

-- Simulate a legacy collision across client partitions. Keep all claim and
-- outbound ownership checks enabled, and restore uniqueness before dispatch.
ALTER TABLE public.shipments DISABLE TRIGGER trg_zz_shipments_keep_id_unique;
INSERT INTO public.shipments(id, organization_id, client_id, recipient_id, service_type, tracking_number, status)
SELECT shipment, org, client, recipient, 'delivery', gen_random_uuid()::text, 'pending'
  FROM partners CROSS JOIN shared_refs;
ALTER TABLE public.shipments ENABLE TRIGGER trg_zz_shipments_keep_id_unique;

CREATE TEMP TABLE policies AS
SELECT p.org, w.settings_id, w.settings_version_id, w.settings_version_number
  FROM partners p CROSS JOIN LATERAL public.upsert_settings_value_v1(
    'workflow_defaults', 'tenant', p.org,
    public.resolve_settings('workflow_defaults', 'global', NULL)
      || jsonb_build_object('outbound_poll_seconds', 10 + p.n, 'inline_kick_on_outbound_complete', false),
    'test:outbound-worker-tenant', 1, 'Distinct workflow policy per partner') w;

-- The same 503 schedules a retry for one tenant and exhausts the other.
CREATE TEMP TABLE retries AS
SELECT p.org, 20 + p.n AS delay, w.*
  FROM partners p CROSS JOIN LATERAL public.upsert_settings_value_v1(
    'outbound_retry_policy', 'tenant', p.org,
    public.resolve_settings('outbound_retry_policy', 'global', NULL)
      || jsonb_build_object('backoff_seconds', jsonb_build_array(20 + p.n), 'call_type_overrides', '{}'::jsonb),
    'test:outbound-worker-tenant', 1, 'Distinct retry delays per partner') w;

-- Each job has an independent workflow. Neither the tenant nor the recipient
-- is supplied by the job context. The ordinary client job is a parity control.
CREATE TEMP TABLE jobs AS
SELECT gen_random_uuid() AS job, gen_random_uuid() AS template, p.org, r.shipment,
       target.kind, target.id, target.code, target.attempts, gen_random_uuid() AS trace
  FROM partners p CROSS JOIN shared_refs r
 CROSS JOIN LATERAL (VALUES ('recipient', p.recipient, NULL, 1), ('provider', r.provider, 200, 1),
                            ('provider', r.provider, 503, p.n), ('client', p.client, 200, 1))
   target(kind, id, code, attempts)
 WHERE target.kind <> 'client' OR p.n = 1;

INSERT INTO public.workflow_templates(id, name, status, scope_type, scope_id)
SELECT template, 'worker_' || template, 'active', 'tenant', org FROM jobs;
INSERT INTO public.workflow_template_steps(workflow_template_id, sequence_order, operation_name, transition_condition, handler_key)
SELECT template, 1, 'call_supplier_api', 'success', 'outbound_http' FROM jobs;

DO $fixture$
DECLARE
  j record;
  v_run uuid;
  v_step uuid;
BEGIN
  FOR j IN SELECT * FROM jobs LOOP
    v_run := public.start_workflow_run(j.template, jsonb_build_object('organization_id', j.org));
    SELECT id INTO STRICT v_step FROM public.workflow_run_steps WHERE workflow_run_id = v_run;
    PERFORM set_config('app.workflow_run_id', v_run::text, true),
            set_config('app.workflow_run_step_id', v_step::text, true);
    INSERT INTO public.outbound_calls(id, call_type, target_type, target_id, method, url, headers,
                                      status, workflow_run_step_id, shipment_id, context, correlation_id, max_retries)
    VALUES (j.job, CASE WHEN j.kind = 'recipient' THEN 'comms_whatsapp' ELSE 'provider_api' END,
            j.kind, j.id, 'POST', 'https://example.test/worker', '{"accept":"application/json"}',
            'pending', v_step, j.shipment, '{}', j.trace, j.attempts);
  END LOOP;
END;
$fixture$;
SELECT set_config('app.workflow_run_id', '', true), set_config('app.workflow_run_step_id', '', true);

SELECT results_eq(
  $$SELECT o.id, o.organization_id FROM public.outbound_calls o JOIN jobs j ON j.job = o.id
     WHERE o.status = 'pending' AND o.context = '{}'::jsonb ORDER BY o.id$$,
  $$SELECT job, org FROM jobs ORDER BY job$$,
  'each call starts with its verified tenant and no context hint');

SELECT ok(public.run_outbound_worker()::jsonb @>
          '{"status":"completed","items_processed":7,"error_occurred":false}'::jsonb,
  'a single mixed batch processes both opt-outs, four shared-provider calls and a client call');

SELECT results_eq(
  $$SELECT o.id, o.organization_id FROM public.outbound_calls o JOIN jobs j ON j.job = o.id
     WHERE o.status = 'skipped' AND o.error_message = 'recipient_opted_out' AND o.completed_at IS NOT NULL
       AND o.lease_expires_at IS NULL AND o.queue_lease_token IS NULL AND NOT (o.context ? 'edge_dispatch')
     ORDER BY o.id$$,
  $$SELECT job, org FROM jobs WHERE kind = 'recipient' ORDER BY job$$,
  'only the two opted-out recipients are skipped and neither retains a handoff');

-- Both skips alone would pass with an unscoped shipment lookup. Compare exact
-- rows so a second decision or policy record in the wrong tenant also fails.
SELECT results_eq(
  $$SELECT d.resource_id, d.organization_id, d.decision_inputs->>'recipient_id', d.decision_outcome::text
      FROM public.decision_log d JOIN jobs j ON j.job = d.resource_id
     WHERE d.decision_point = 'opt_out' AND d.resource_type = 'outbound_call'
     ORDER BY d.resource_id$$,
  $$SELECT job, org, id::text, 'skipped'::text FROM jobs WHERE kind = 'recipient' ORDER BY job$$,
  'each opt-out records its own tenant, job and recipient despite the duplicate shipment ID');

SELECT results_eq(
  $$SELECT l.inputs->>'job_id', l.organization_id, l.winning_scope_type::text, l.winning_scope_id,
           l.winning_settings_id, l.winning_settings_version_id, l.winning_version
      FROM public.settings_resolution_log l JOIN jobs j ON j.job::text = l.inputs->>'job_id'
     WHERE l.category = 'workflow_defaults' AND l.merge_notes->>'source' = 'run_outbound_worker'
     ORDER BY j.job$$,
  $$SELECT j.job::text, j.org, 'tenant'::text, j.org, p.settings_id, p.settings_version_id, p.settings_version_number
      FROM jobs j JOIN policies p ON p.org = j.org ORDER BY j.job$$,
  'each job resolved the exact policy version of its tenant, including calls to a shared provider');

SELECT results_eq(
  $$SELECT d.resource_id, d.organization_id, d.decision_point::text, d.decision_outcome::text
      FROM public.decision_log d JOIN jobs j ON j.job = d.resource_id
      JOIN public.settings_resolution_log l ON l.id = d.settings_resolution_id
       AND l.organization_id = d.organization_id AND l.inputs->>'job_id' = j.job::text
     WHERE d.performed_by_system = 'outbound_worker' AND d.decision_category = 'outbound_call'
       AND l.category = 'workflow_defaults' AND l.merge_notes->>'source' = 'run_outbound_worker'
     ORDER BY j.job$$,
  $$SELECT job, org, CASE WHEN kind = 'recipient' THEN 'opt_out' ELSE 'http_execution' END,
           CASE WHEN kind = 'recipient' THEN 'skipped' ELSE 'async_pending' END FROM jobs ORDER BY job$$,
  'each worker decision links to the same job and tenant policy resolution');

SELECT results_eq(
  $$SELECT o.id, o.organization_id FROM public.outbound_calls o JOIN jobs j ON j.job = o.id
     WHERE o.status = 'pending_edge' AND o.lease_expires_at IS NULL AND o.edge_lease_token IS NULL
       AND o.queue_lease_token IS NOT NULL AND o.queue_budget_window_started_at IS NOT NULL
       AND o.context->'edge_dispatch' @> '{"method":"POST","headers":{"accept":"application/json"}}'::jsonb
       AND NOT (o.context->'edge_dispatch' ?| ARRAY['url','body','authorization'])
     ORDER BY o.id$$,
  $$SELECT job, org FROM jobs WHERE kind IN ('provider','client') ORDER BY job$$,
  'all shared-provider calls and the ordinary client call retain a paid, fenced Edge handoff');

CREATE TEMP TABLE leases AS
SELECT l.job_id, l.lease_token, j.code
  FROM jobs j CROSS JOIN LATERAL api.claim_edge_job_by_id_v1(j.job) l
 WHERE j.code IS NOT NULL;
SELECT results_eq(
  $$SELECT o.id, o.organization_id FROM public.outbound_calls o JOIN leases l ON l.job_id = o.id
     WHERE o.status = 'in_progress_edge' AND o.edge_lease_token = l.lease_token
       AND o.queue_lease_token IS NULL AND o.lease_expires_at > now() ORDER BY o.id$$,
  $$SELECT job, org FROM jobs WHERE code IS NOT NULL ORDER BY job$$,
  'Edge leases every handoff for its original tenant');

SELECT is(public.resolve_organization_id_strict('provider', provider),
          '00000000-0000-0000-0000-000000000000'::uuid,
          'the provider itself still belongs to the platform') FROM shared_refs;

SELECT results_eq(
  $$SELECT j.job, p.org FROM jobs j CROSS JOIN partners p
     WHERE public.outbound_job_matches_organization_v1(j.job, p.org) ORDER BY j.job$$,
  $$SELECT job, org FROM jobs ORDER BY job$$,
  'the caller check matches only the owning tenant even with the same provider and shipment UUID');

SELECT set_config('app.answered_call_id', job::text, true) FROM jobs WHERE kind = 'client';
SELECT ok(public.provider_answer_setting_organization_v1('label_design') = a.org
      AND public.provider_answer_setting_allowed_v1('label_design', jsonb_build_object('client_id', a.client), NULL)
      AND NOT public.provider_answer_setting_allowed_v1('label_design',
        jsonb_build_object('organization_id', a.org, 'client_id', b.client), NULL)
      AND public.provider_answer_setting_organization_v1('outbound_retry_policy') IS NULL,
  'the answer permits only the bound tenant, its clients and answer-time categories')
  FROM partners a CROSS JOIN partners b WHERE a.n = 1 AND b.n = 2;
SELECT set_config('app.answered_call_id', '', true);

SELECT throws_ok(format('SELECT api.mark_claimed_edge_job_failure_v1(%L,%L,503,%L,%L,%L,5)',
                        job_id, gen_random_uuid(), '{}', '{}', 'synthetic'),
                 'P0001', format('mark_claimed_edge_job_failure_v1: active lease for job %s not found', job_id),
                 'a foreign lease cannot log a failure or consume a retry')
  FROM leases l JOIN jobs j ON j.job = l.job_id WHERE l.code = 503 AND j.attempts = 1;

GRANT SELECT ON pg_temp.leases TO edge_api_caller_role;
SET LOCAL ROLE edge_api_caller_role;
SELECT api.mark_claimed_edge_job_success_v1(job_id, lease_token, code, '{}', '{"ok":true}', 5)
  FROM leases WHERE code = 200;
SELECT api.mark_claimed_edge_job_failure_v1(job_id, lease_token, code, '{}', '{}', 'synthetic', 5)
  FROM leases WHERE code = 503;
RESET ROLE;

SELECT results_eq(
  $$SELECT o.id, o.organization_id, o.status::text, o.response_status_code, o.retry_count,
           o.completed_at IS NOT NULL, CASE WHEN o.status = 'failed' THEN o.scheduled_at END
      FROM public.outbound_calls o JOIN jobs j ON j.job = o.id
     WHERE j.code IS NOT NULL AND o.edge_lease_token IS NULL AND o.lease_expires_at IS NULL
       AND NOT (o.context ?| ARRAY['edge_dispatch','answer_not_processed']) ORDER BY o.id$$,
  $$SELECT j.job, j.org, CASE WHEN code = 200 THEN 'completed' WHEN attempts = 1 THEN 'permanently_failed' ELSE 'failed' END,
           code, (code = 503)::int, code = 200 OR attempts = 1,
           CASE WHEN code = 503 AND attempts > 1 THEN now() + make_interval(secs => r.delay) END
      FROM jobs j JOIN retries r USING (org) WHERE code IS NOT NULL ORDER BY job$$,
  'each result releases its lease and only the retryable call is scheduled at its tenant delay');

SELECT results_eq(
  $$SELECT a.correlation_id, a.organization_id, a.provider_id, a.response_status, a.error_message::text
      FROM public.api_call_log a JOIN jobs j ON j.trace = a.correlation_id ORDER BY a.correlation_id$$,
  $$SELECT trace, org, CASE WHEN kind = 'provider' THEN id END, code,
           CASE WHEN code = 503 THEN 'outbound_call_failed' END
      FROM jobs WHERE code IS NOT NULL ORDER BY trace$$,
  'exactly one API log per result belongs to the calling tenant on both success and failure');

SELECT results_eq(
  $$SELECT j.job, l.organization_id, l.winning_scope_type::text, l.winning_scope_id,
           l.winning_settings_id, l.winning_settings_version_id, l.winning_version
      FROM public.settings_resolution_log l JOIN jobs j ON j.job::text = l.inputs->>'job_id'
     WHERE l.category = 'outbound_retry_policy' ORDER BY j.job$$,
  $$SELECT job, org, 'tenant'::text, org, r.settings_id, r.settings_version_id, r.settings_version_number
      FROM jobs JOIN retries r USING (org) WHERE code = 503 ORDER BY job$$,
  'only failures resolve retry policy, each against the exact tenant version');

SELECT results_eq(
  $$SELECT d.resource_id, d.organization_id, d.decision_outcome::text, d.decision_inputs->>'retry_reason',
           (d.decision_inputs->>'delay_seconds')::int, l.organization_id, l.inputs->>'job_id', l.winning_settings_version_id
      FROM public.decision_log d JOIN jobs j ON j.job = d.resource_id
      LEFT JOIN public.settings_resolution_log l ON l.id = d.settings_resolution_id
     WHERE d.performed_by_system = 'api_caller_edge' AND d.decision_category = 'outbound_call'
       AND d.resource_type = 'outbound_call' AND d.decision_point = 'http_execution' ORDER BY d.resource_id$$,
  $$SELECT job, j.org, CASE WHEN code = 200 THEN 'success' WHEN attempts = 1 THEN 'permanently_failed' ELSE 'failed' END,
           CASE WHEN code = 503 THEN CASE WHEN attempts = 1 THEN 'max_retries_exhausted' ELSE 'retry_scheduled' END END,
           r.delay, r.org, CASE WHEN code = 503 THEN job::text END, r.settings_version_id
      FROM jobs j LEFT JOIN retries r ON r.org = j.org AND j.code = 503 WHERE code IS NOT NULL ORDER BY job$$,
  'success and failure decisions stay with the job owner and failures link to the matching retry resolution');

-- Re-route the scheduled retry from the shared provider to the tenant's own provider.
CREATE TEMP TABLE fallback AS
SELECT job, org, id AS previous, gen_random_uuid() AS provider, gen_random_uuid() AS operation
  FROM jobs WHERE code = 503 AND attempts > 1;
INSERT INTO public.providers(id, organization_id, name, provider_type, health_status)
SELECT provider, org, 'Backup ' || provider, 'http', 'healthy' FROM fallback;
INSERT INTO public.mapping_configs(id, organization_id, mapping_type, mapping_key, mapping_config)
SELECT operation, org, 'provider_response', operation::text, '{}' FROM fallback;
INSERT INTO public.operation_templates(id, provider_id, operation_name, method, url_template, mapping_config_id, handler_key)
SELECT operation, provider, 'worker_retry', 'POST', 'https://backup.example.test/worker', operation, 'outbound_http'
  FROM fallback;
SELECT public.apply_outbound_call_failover_v1(job, jsonb_build_object('applied', true,
  'from_provider_id', previous, 'to_provider_id', provider, 'to_operation_template_id', operation)) FROM fallback;
SELECT results_eq(
  $$SELECT d.resource_id, d.organization_id, o.organization_id, o.target_id, d.decision_outcome::text
      FROM public.decision_log d JOIN jobs j ON j.job = d.resource_id JOIN public.outbound_calls o ON o.id = j.job
     WHERE d.decision_category = 'provider_selection' AND d.decision_point = 'failover_resolution'$$,
  $$SELECT job, org, org, provider, 'failed_over'::text FROM fallback$$,
  'failover records the call owner even when the previous provider belongs to the platform');

SELECT * FROM finish();
ROLLBACK;
