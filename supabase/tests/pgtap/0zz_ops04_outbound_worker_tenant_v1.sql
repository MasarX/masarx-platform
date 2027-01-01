-- Run the actual SQL worker and stop at the Edge lease. No transport is invoked.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SET LOCAL app.force_worker = 'outbound_worker';
SELECT plan(9);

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

-- Each job has an independent workflow. Neither the tenant nor the recipient
-- is supplied by the job context. The ordinary client job is a parity control.
CREATE TEMP TABLE jobs AS
SELECT gen_random_uuid() AS job, gen_random_uuid() AS template, p.org, r.shipment,
       target.kind, target.id
  FROM partners p CROSS JOIN shared_refs r
 CROSS JOIN LATERAL (VALUES ('recipient', p.recipient), ('provider', r.provider), ('client', p.client)) target(kind, id)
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
                                      status, workflow_run_step_id, shipment_id, context)
    VALUES (j.job, CASE WHEN j.kind = 'recipient' THEN 'comms_whatsapp' ELSE 'provider_api' END,
            j.kind, j.id, 'POST', 'https://example.test/worker', '{"accept":"application/json"}',
            'pending', v_step, j.shipment, '{}');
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
          '{"status":"completed","items_processed":5,"error_occurred":false}'::jsonb,
  'a single mixed batch processes both opt-outs, two shared-provider calls and a client call');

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
  'both shared-provider calls and the ordinary client call retain a paid, fenced Edge handoff');

CREATE TEMP TABLE provider_leases AS
SELECT l.job_id, l.lease_token
  FROM jobs j CROSS JOIN LATERAL api.claim_edge_job_by_id_v1(j.job) l
 WHERE j.kind = 'provider';
SELECT results_eq(
  $$SELECT o.id, o.organization_id FROM public.outbound_calls o JOIN provider_leases l ON l.job_id = o.id
     WHERE o.status = 'in_progress_edge' AND o.edge_lease_token = l.lease_token
       AND o.queue_lease_token IS NULL AND o.lease_expires_at > now() ORDER BY o.id$$,
  $$SELECT job, org FROM jobs WHERE kind = 'provider' ORDER BY job$$,
  'Edge can lease both shared-provider handoffs for their original tenants');

SELECT * FROM finish();
ROLLBACK;
