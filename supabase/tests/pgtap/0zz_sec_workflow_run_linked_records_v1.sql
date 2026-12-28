-- pgTAP: a workflow run reads renderer responses, completes domain events and marks webhooks only of its own organization.
-- A record of another organization gets the answer of a record that does not exist, and stays as it was.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(42);

CREATE TEMP TABLE rlr(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO rlr(key) SELECT unnest(ARRAY['org_a', 'org_b', 'ops_a', 'ops_b', 'staff', 'client_a', 'client_b', 'sender_a', 'sender_b', 'source_a', 'source_b', 'missing']);
INSERT INTO rlr(key, id) VALUES ('org_platform', '00000000-0000-0000-0000-000000000000');
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM rlr WHERE key = $1 $$;
CREATE FUNCTION pg_temp.act(p_key text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', pg_temp.i(p_key),
           'role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END))::text, true),
         set_config('request.jwt.claim.sub', COALESCE(pg_temp.i(p_key)::text, ''), true),
         set_config('request.jwt.claim.role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END, true);
$$;

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations(id, name, slug) SELECT id, 'Linked ' || key, 'rlr-' || id FROM rlr WHERE key IN ('org_a', 'org_b');
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT pg_temp.i('ops_' || o), pg_temp.i('org_' || o), 'ops-' || pg_temp.i('ops_' || o) || '@example.test', 'Ops', 'ops_admin', 'active', 'tenant'
  FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
VALUES (pg_temp.i('staff'), pg_temp.i('org_platform'), 'staff-' || pg_temp.i('staff') || '@example.test', 'Staff', 'super_admin', 'active', 'platform');
SELECT provision_rbac_roles_from_templates_v1(pg_temp.i('org_a'), ARRAY['ops_admin'], pg_temp.i('ops_a'));
INSERT INTO rbac_user_role_assignments(organization_id, user_id, role_id, assigned_by_user_id)
SELECT r.organization_id, pg_temp.i('ops_a'), r.id, pg_temp.i('ops_a') FROM rbac_roles r WHERE r.organization_id = pg_temp.i('org_a') AND r.key = 'ops_admin'
ON CONFLICT DO NOTHING;
INSERT INTO clients(id, organization_id, name, slug, status) SELECT pg_temp.i('client_' || o), pg_temp.i('org_' || o), 'Client ' || o, 'rlr-' || pg_temp.i('client_' || o), 'active' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO senders(id, client_id, name, status) SELECT pg_temp.i('sender_' || o), pg_temp.i('client_' || o), 'Sender ' || o, 'active' FROM unnest(ARRAY['a', 'b']) o;
SELECT pg_temp.act(NULL);

-- A run on a template that the platform owns and that every organization uses.
CREATE FUNCTION pg_temp.run(p_org text, p_context jsonb, p_metadata jsonb DEFAULT '{}') RETURNS workflow_runs LANGUAGE plpgsql AS $$
DECLARE v_run public.workflow_runs;
BEGIN
  v_run.id := gen_random_uuid();
  PERFORM set_config('app.workflow_run_id', v_run.id::text, true);
  INSERT INTO public.workflow_runs(id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context, metadata)
  SELECT v_run.id, t.id, t.version, 'test', 'in_progress', jsonb_build_object('organization_id', pg_temp.i(p_org)) || p_context, p_metadata
    FROM public.workflow_templates t WHERE t.name = 'labels_print_workflow_v1' AND t.scope_type = 'global' AND t.status = 'active' ORDER BY t.version DESC LIMIT 1
  RETURNING * INTO STRICT v_run;
  RETURN v_run;
END;
$$;

-- Label responses: each organization has one finished renderer call.
SELECT upsert_label_provider_settings_v1('global', NULL, jsonb_build_object('version', 1, 'providers', jsonb_build_array(jsonb_build_object(
  'name', 'linked-records-fixture', 'invoke_url', concat('https://', gen_random_uuid(), '.', 'invalid', '/functions/v1/label-renderer'),
  'invoke_secret', encode(gen_random_bytes(20), 'hex')))), 'Synthetic fixture');
CREATE TEMP TABLE rlr_call(o text PRIMARY KEY, request_id bigint);
CREATE FUNCTION pg_temp.render(p_org text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_receipt jsonb := public.invoke_label_renderer(NULL, jsonb_build_object('organization_id', pg_temp.i('org_' || p_org), 'bundle', '{}'::jsonb));
  v_claim record;
BEGIN
  SELECT * INTO STRICT v_claim FROM public.claim_edge_job_by_id_v1((v_receipt->>'edge_job_id')::uuid);
  PERFORM public.mark_claimed_edge_job_success_v1((v_receipt->>'edge_job_id')::uuid, v_claim.lease_token, 200, '{}',
    jsonb_build_object('status', 'ok', 'bundle', jsonb_build_object('status', 'ok', 'signed_url', 'https://example.test/' || p_org || '.pdf')), 1);
  INSERT INTO rlr_call VALUES (p_org, (v_receipt->>'request_id')::bigint);
END;
$$;
SELECT pg_temp.render('a'), pg_temp.render('b');
INSERT INTO rlr_call VALUES ('missing', -9007199254740991);
CREATE FUNCTION pg_temp.q(text) RETURNS bigint LANGUAGE sql AS $$ SELECT request_id FROM rlr_call WHERE o = $1 $$;
CREATE FUNCTION pg_temp.answer(p_run workflow_runs, p_call text) RETURNS jsonb LANGUAGE sql AS $$ SELECT public.workflow_run_async_response_v1(p_run, pg_temp.q(p_call)) $$;

SELECT is(public.check_async_response(pg_temp.q('b')) #>> '{body,bundle,signed_url}', 'https://example.test/b.pdf', 'the server has the response to the call of organization B');
SELECT is(pg_temp.answer(pg_temp.run('org_a', '{}'), 'a'), public.check_async_response(pg_temp.q('a')), 'a run gets the response to a call of its organization');
SELECT is(pg_temp.answer(pg_temp.run('org_a', '{}'), 'b'), public.check_async_response(pg_temp.q('missing')), 'the response to a call of another organization is that of an unknown call');
SELECT is(pg_temp.answer(pg_temp.run('org_a', '{}'), 'missing'), public.check_async_response(pg_temp.q('missing')), 'an unknown call keeps its answer');
SELECT is(pg_temp.answer(pg_temp.run('org_platform', '{}'), 'b'), public.check_async_response(pg_temp.q('b')), 'a run of the platform serves every organization');
SELECT is(pg_temp.answer(jsonb_populate_record(NULL::workflow_runs, jsonb_build_object('context', jsonb_build_object('client_id', pg_temp.i('client_a')))), 'a'),
  public.check_async_response(pg_temp.q('a')), 'an earlier run that names only its client belongs to the organization of the client');
SELECT is(pg_temp.answer(jsonb_populate_record(NULL::workflow_runs, '{"context": {}}'), 'a'), public.check_async_response(pg_temp.q('missing')), 'a run without an organization gets no response');
SELECT is(pg_temp.answer(NULL, 'a'), public.check_async_response(pg_temp.q('missing')), 'no run gets no response');
SELECT ok(NOT has_function_privilege(r, 'public.workflow_run_async_response_v1(public.workflow_runs, bigint)', 'EXECUTE'), r || ' cannot call the lookup')
  FROM unnest(ARRAY['anon', 'authenticated']) r;

-- The status of a print: everything it says apart from the run, the times and the number asked for.
CREATE FUNCTION pg_temp.status(p_user text, p_context jsonb, p_metadata jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_run uuid := (pg_temp.run('org_a', p_context, p_metadata)).id;
  v_answer jsonb;
BEGIN
  PERFORM pg_temp.act(p_user);
  SET LOCAL ROLE authenticated;
  v_answer := api.ui_get_workflow_run_output_status_v1(v_run, NULL);
  RESET ROLE;
  PERFORM pg_temp.act(NULL);
  RETURN v_answer - ARRAY['workflow_run_id', 'status_checked_at', 'print_async_request_id', 'bundle_async_request_id'];
END;
$$;
CREATE FUNCTION pg_temp.print(p_kind text, p_call text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('label_print', jsonb_build_object(p_kind, jsonb_build_object('request_id', pg_temp.q(p_call))));
$$;
SELECT is(pg_temp.status('ops_a', pg_temp.print(k, 'a'))->>'output_url', 'https://example.test/a.pdf', k || ': the status shows the own label') FROM unnest(ARRAY['execute_async', 'bundle_async']) k;
SELECT is(pg_temp.status('ops_a', pg_temp.print(k, 'b')), pg_temp.status('ops_a', pg_temp.print(k, 'missing')), k || ': the status treats a call of another organization as unknown')
  FROM unnest(ARRAY['execute_async', 'bundle_async']) k;
SELECT is(pg_temp.status('ops_a', '{}', pg_temp.print(k, 'b')), pg_temp.status('ops_a', '{}', pg_temp.print(k, 'missing')), k || ' in the metadata: the status treats a call of another organization as unknown')
  FROM unnest(ARRAY['execute_async', 'bundle_async']) k;
SELECT is(pg_temp.status('staff', pg_temp.print('bundle_async', 'a'))->>'output_url', 'https://example.test/a.pdf', 'platform staff sees the label of the run');
SELECT is(pg_temp.status('staff', pg_temp.print('bundle_async', 'b')), pg_temp.status('staff', pg_temp.print('bundle_async', 'missing')), 'for platform staff too, the run decides which response it has');

-- The two steps that wait for a renderer response.
CREATE FUNCTION pg_temp.step(p_kind text, p_call text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_step workflow_run_steps;
  v_run workflow_runs;
  v_answer jsonb;
BEGIN
  v_step.id := gen_random_uuid();
  v_step.max_retries := 7;
  v_run := pg_temp.run('org_a', jsonb_build_object('label_print', jsonb_build_object('organization_id', pg_temp.i('org_a'),
    'policy', '{"default_expires_seconds": 600, "max_labels_per_bundle": 10, "quick_poll_attempts": 1, "quick_poll_interval_ms": 25}'::jsonb,
    'targets', jsonb_build_array(jsonb_build_object('shipment_id', pg_temp.i('missing'))),
    'ready', jsonb_build_array(jsonb_build_object('label_id', pg_temp.i('missing'), 'file_url', 'https://example.test/one.pdf')),
    p_kind, jsonb_build_object('request_id', pg_temp.q(p_call), 'requested_at', now()))));
  v_answer := CASE p_kind WHEN 'execute_async' THEN to_jsonb(workflow_handlers.execute_label_print_execute_v1(v_step, v_run, '{}'))
    ELSE to_jsonb(workflow_handlers.execute_label_bundle_v1(v_step, v_run, '{}')) END;
  PERFORM set_config('search_path', 'public,pgtap,extensions,pg_temp', true);
  -- The run, the step and the number asked for say nothing about whether the call was found.
  RETURN jsonb_build_object('status', v_answer->'status', 'text', replace(replace(replace(v_answer::text, v_run.id::text, 'run'), v_step.id::text, 'step'), '"request_id": ' || pg_temp.q(p_call), '"request_id": 0'));
END;
$$;
SELECT ok(pg_temp.step(k, 'a')->>'text' LIKE '%https://example.test/a.pdf%', k || ': the step takes the response to its own call') FROM unnest(ARRAY['execute_async', 'bundle_async']) k;
SELECT is(pg_temp.step(k, 'b'), pg_temp.step(k, 'missing'), k || ': the step treats a call of another organization as unknown') FROM unnest(ARRAY['execute_async', 'bundle_async']) k;
SELECT is(pg_temp.step(k, 'b')->>'status', 'pending', k || ': and keeps waiting') FROM unnest(ARRAY['execute_async', 'bundle_async']) k;

-- Domain events: a run that ends settles the event that started it.
CREATE FUNCTION pg_temp.event(p_event_org text, p_run_org text, p_end text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_event uuid := gen_random_uuid();
  v_before jsonb;
  v_run uuid;
BEGIN
  INSERT INTO public.domain_events(id, organization_id, event_type, resource_type, resource_id, status, payload)
  VALUES (v_event, pg_temp.i(p_event_org), 'linked.note', 'organization', pg_temp.i(p_event_org), 'pending', '{}');
  SELECT to_jsonb(e) INTO v_before FROM public.domain_events e WHERE e.id = v_event;
  v_run := (pg_temp.run(p_run_org, jsonb_build_object('domain_event_id', v_event))).id;
  UPDATE public.workflow_runs SET workflow_status = p_end, completed_at = now() WHERE id = v_run;
  RETURN (SELECT jsonb_build_object('run', (SELECT workflow_status FROM public.workflow_runs WHERE id = v_run), 'event', e.status, 'linked', e.workflow_run_id = v_run,
      'same', to_jsonb(e) = v_before, 'logged', (SELECT count(*) FROM public.decision_log d WHERE d.resource_id = v_event AND d.decision_point = 'workflow_completion'))
    FROM public.domain_events e WHERE e.id = v_event);
END;
$$;
SELECT is(pg_temp.event('org_a', 'org_a', 'completed'), '{"run": "completed", "event": "completed", "linked": true, "same": false, "logged": 1}', 'a run completes the event of its organization');
SELECT is(pg_temp.event('org_a', 'org_a', 'failed'), '{"run": "failed", "event": "failed", "linked": true, "same": false, "logged": 1}', 'a failed run fails the event of its organization');
SELECT is(pg_temp.event('org_a', 'org_a', 'cancelled'), '{"run": "cancelled", "event": "skipped", "linked": true, "same": false, "logged": 1}', 'a cancelled run skips the event of its organization');
SELECT is(pg_temp.event('org_b', 'org_a', s), jsonb_build_object('run', s, 'event', 'pending', 'linked', NULL, 'same', true, 'logged', 0), s || ': the event of another organization stays as it was, and the run still ends')
  FROM unnest(ARRAY['completed', 'failed', 'cancelled']) s;
SELECT is(pg_temp.event('org_b', 'org_platform', 'completed')->>'event', 'completed', 'a run of the platform completes the event of an organization');
SELECT is(pg_temp.event('org_platform', 'org_platform', 'completed')->>'event', 'completed', 'a run of the platform completes an event of the platform');

-- Webhooks: a step that cannot create the shipment marks its webhook as failed.
INSERT INTO webhook_sources(id, organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id, rate_limit_per_hour, enabled, sender_id)
SELECT pg_temp.i('source_' || o), pg_temp.i('org_' || o), 'rlr-' || pg_temp.i('source_' || o), 'Source ' || o, 'logestechs_3pl', encode(gen_random_bytes(16), 'hex'), (SELECT m.id FROM mapping_configs m ORDER BY m.id LIMIT 1), 1000, true, pg_temp.i('sender_' || o)
  FROM unnest(ARRAY['a', 'b']) o;
CREATE FUNCTION pg_temp.webhook(p_kind text, p_source text, p_run_org text, p_named boolean DEFAULT true) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_webhook uuid := gen_random_uuid();
  v_before jsonb;
  v_run public.workflow_runs;
BEGIN
  INSERT INTO public.webhook_inbox(id, webhook_source_id, organization_id, provider_type, event_type, raw_payload, processing_status, correlation_id)
  VALUES (v_webhook, pg_temp.i('source_' || p_source), CASE WHEN p_named THEN pg_temp.i('org_' || p_source) END, 'logestechs_3pl', 'shipment.create', '{}', 'pending', gen_random_uuid());
  SELECT to_jsonb(w) INTO v_before FROM public.webhook_inbox w WHERE w.id = v_webhook;
  v_run := pg_temp.run(p_run_org, CASE p_kind WHEN 'patch' THEN jsonb_build_object('workflow', jsonb_build_object('context_patch', jsonb_build_object('webhook_id', v_webhook)))
    ELSE jsonb_build_object('webhook_id', v_webhook) END);
  INSERT INTO public.workflow_run_steps(id, workflow_run_id, workflow_template_step_id, sequence_order, step_status, operation_name, handler_key, handler_version, max_retries, operation_result, last_error)
  SELECT gen_random_uuid(), v_run.id, t.id, t.sequence_order, CASE p_kind WHEN 'create' THEN 'failed' ELSE 'completed' END, 'linked',
      CASE p_kind WHEN 'create' THEN 'shipment_create' ELSE 'dispatch_followup_workflow' END, 'v1', 1,
      CASE p_kind WHEN 'create' THEN jsonb_build_object('webhook_id', v_webhook) ELSE '{"workflow_enqueued": false}' END, CASE p_kind WHEN 'create' THEN 'create failed' END
    FROM public.workflow_template_steps t WHERE t.workflow_template_id = v_run.workflow_template_id ORDER BY t.sequence_order LIMIT 1;
  RETURN (SELECT jsonb_build_object('status', w.processing_status, 'same', to_jsonb(w) = v_before,
      'logged', (SELECT count(*) FROM public.decision_log d WHERE d.resource_id = v_webhook AND d.decision_point = 'shipment_create_followup'))
    FROM public.webhook_inbox w WHERE w.id = v_webhook);
END;
$$;
SELECT is(pg_temp.webhook(k, 'a', 'org_a'), jsonb_build_object('status', 'failed', 'same', false, 'logged', CASE k WHEN 'create' THEN 0 ELSE 1 END), k || ': the step marks the webhook of its organization')
  FROM unnest(ARRAY['followup', 'patch', 'create']) k;
SELECT is(pg_temp.webhook(k, 'b', 'org_a'), '{"status": "pending", "same": true, "logged": 0}', k || ': the webhook of another organization stays as it was')
  FROM unnest(ARRAY['followup', 'patch', 'create']) k;
SELECT is(pg_temp.webhook(k, 'a', 'org_a', false)->>'status', 'failed', k || ': a webhook without an organization belongs to that of its source')
  FROM unnest(ARRAY['followup', 'create']) k;
SELECT is(pg_temp.webhook(k, 'b', 'org_a', false)->>'status', 'pending', k || ': also when the source is of another organization')
  FROM unnest(ARRAY['followup', 'create']) k;

SELECT * FROM finish();
ROLLBACK;
