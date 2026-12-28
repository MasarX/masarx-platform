-- pgTAP: every run that an intake or an internal function creates belongs to one organization. The webhook and the API
-- gateway are called as their Edge Functions call them: through the schema api, as the service, with a name as the subject.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(12);

CREATE TEMP TABLE wio(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO wio(key) SELECT unnest(ARRAY['org_a', 'client', 'sender', 'mapping', 'template', 'webhook', 'gateway', 'pack', 'provider']);
CREATE TEMP TABLE wio_answer(key text, r jsonb);
GRANT SELECT ON wio TO service_role;
GRANT INSERT ON wio_answer TO service_role;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM wio WHERE key = $1 $$;
SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations(id, name, slug) VALUES (pg_temp.i('org_a'), 'Intake', 'wio-' || pg_temp.i('org_a'));
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO clients(id, organization_id, name, slug, status) VALUES (pg_temp.i('client'), pg_temp.i('org_a'), 'Intake client', 'wio-' || pg_temp.i('client'), 'active');
INSERT INTO senders(id, client_id, name, status) VALUES (pg_temp.i('sender'), pg_temp.i('client'), 'Intake sender', 'active');
INSERT INTO mapping_configs(id, organization_id, mapping_type, mapping_key, mapping_config)
VALUES (pg_temp.i('mapping'), pg_temp.i('org_a'), 'webhook_inbound', 'wio-' || pg_temp.i('mapping'), '{"target":"custom.event"}');
INSERT INTO workflow_templates(id, name, version, status, scope_type, scope_id) VALUES (pg_temp.i('template'), 'wio ' || pg_temp.i('template'), 1, 'active', 'tenant', pg_temp.i('org_a'));
INSERT INTO workflow_template_steps(id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled, metadata)
VALUES (gen_random_uuid(), pg_temp.i('template'), 1, 'context_set_defaults', 'success', 'context_set_defaults', 'v1', true, '{"defaults":{"note":"x"}}');
INSERT INTO webhook_sources(id, organization_id, source_identifier, name, provider_type, auth_token_hash, sender_id, mapping_config_id, enabled, rate_limit_per_hour)
SELECT pg_temp.i(k), pg_temp.i('org_a'), 'wio-' || pg_temp.i(k), 'Intake ' || k, t, extensions.crypt('wio-' || pg_temp.i(k), extensions.gen_salt('bf')), pg_temp.i('sender'), pg_temp.i('mapping'), true, 100
  FROM (VALUES ('webhook', 'generic'), ('gateway', 'api_gateway')) v(k, t);
SELECT upsert_webhook_ingest_policy('source', pg_temp.i('webhook'), jsonb_build_object('version', 1, 'ack', jsonb_build_object('mode', 'accepted_async', 'status_code', 202),
  'workflow', jsonb_build_object('template_id', pg_temp.i('template'), 'intent', 'custom.event')));
INSERT INTO api_route_packs(id, name, enabled) VALUES (pg_temp.i('pack'), 'wio', true);
INSERT INTO providers(id, organization_id, name, provider_type, enabled, metadata) VALUES (pg_temp.i('provider'), pg_temp.i('org_a'), 'Intake provider', 'delivery', true, '{"base_url":"https://carrier.example.test"}');
INSERT INTO api_routes(pack_id, route_name, method, path_template, scope_type, scope_id, provider_id, upstream_method, upstream_path_template, policy)
VALUES (pg_temp.i('pack'), 'wio', 'POST', '/wio/orders', 'source', pg_temp.i('gateway'), pg_temp.i('provider'), 'POST', '/orders', '{"delivery":{"mode":"accepted_async","status_code":202}}');

CREATE TEMP TABLE wio_before AS SELECT id FROM workflow_runs;
SELECT set_config('request.jwt.claims', '{"role":"service_role","sub":"edge-function"}', true), set_config('request.jwt.claim.sub', '', true), set_config('request.jwt.claim.role', '', true);
SET LOCAL ROLE service_role;
INSERT INTO wio_answer SELECT 'webhook', api.workflow_intake_webhook('wio-' || (SELECT id FROM wio WHERE key = 'webhook'), jsonb_build_object('x-correlation-id', gen_random_uuid()), b::text, b)
  FROM (SELECT jsonb_build_object('event', jsonb_build_object('id', gen_random_uuid(), 'type', 'custom.event')) AS b) v;
INSERT INTO wio_answer SELECT 'gateway', api.workflow_intake_api_gateway_v1('wio-' || (SELECT id FROM wio WHERE key = 'gateway'), 'POST', '/wio/orders', '', jsonb_build_object('x-correlation-id', gen_random_uuid()), '{"order":"1"}');
RESET ROLE;

-- 1. Orders and events from outside -------------------------------------------------------------------------------------
SELECT is(r->>'status', '202', 'the ' || key || ' accepts the call of its Edge Function') FROM wio_answer ORDER BY key;
CREATE TEMP TABLE wio_runs AS SELECT r.id, r.entry_point, t.name, r.context FROM workflow_runs r JOIN workflow_templates t ON t.id = r.workflow_template_id WHERE r.id NOT IN (SELECT id FROM wio_before);
SELECT is(count(*)::int, 1, 'one ' || kind || ' for the organization of the source')
  FROM (VALUES ('run that receives the webhook', 'webhook_intake_v1'), ('run that follows it', 'wio ' || pg_temp.i('template')), ('run for the call to the carrier', 'outbound_wrapper_v1')) v(kind, name)
  LEFT JOIN wio_runs r ON r.name = v.name AND r.context->>'organization_id' = pg_temp.i('org_a')::text GROUP BY kind ORDER BY kind;
SELECT is((SELECT count(*)::int FROM wio_runs), 3, 'and no other run');
SELECT set_config('request.jwt.claims', '{"role":"service_role","sub":"edge-function"}', true);
SELECT is((SELECT public.progress_workflow_run(id)->>'status' FROM wio_runs WHERE name LIKE 'wio %'), 'completed', 'the run that follows does its step');

-- 2. Runs that a function creates by itself --------------------------------------------------------------------------------
SELECT is((SELECT string_agg(p.proname, ' ' ORDER BY p.proname) FROM pg_proc p WHERE p.prosrc ~* 'INSERT\s+INTO\s+("?public"?\.)?"?workflow_runs\M'),
  'enqueue_label_renderer_edge_v1 ensure_label_job_workflow_context ensure_outbound_call_has_step start_workflow_run', 'only these functions create a run. Add a case here for a new one');
CREATE FUNCTION pg_temp.wrapper_of(p_context jsonb) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_call uuid := gen_random_uuid();
BEGIN
  -- Not inside a step, so the call gets a run of its own.
  PERFORM set_config('app.workflow_run_id', '', true), set_config('app.workflow_run_step_id', '', true);
  INSERT INTO public.outbound_calls(id, call_type, target_type, target_id, method, url, status, context)
  VALUES (v_call, 'provider_api', 'provider', pg_temp.i('provider'), 'POST', 'https://carrier.example.test/orders', 'pending', p_context);
  RETURN (SELECT COALESCE((SELECT w.key FROM wio w WHERE w.id::text = r.context->>'organization_id'), 'none')
    FROM public.outbound_calls o JOIN public.workflow_run_steps s ON s.id = o.workflow_run_step_id JOIN public.workflow_runs r ON r.id = s.workflow_run_id WHERE o.id = v_call);
END;
$$;
SELECT is(pg_temp.wrapper_of(context), result, 'the run of an outbound call that names ' || what)
  FROM (VALUES (jsonb_build_object('organization_id', pg_temp.i('org_a')), 'org_a', 'an organization'), (jsonb_build_object('client_id', pg_temp.i('client')), 'org_a', 'only a client'),
    ('{}', 'none', 'nobody is still stored')) v(context, result, what);
SELECT set_config('app.workflow_run_id', '', true), set_config('app.workflow_run_step_id', '', true);
CREATE TEMP TABLE wio_label AS SELECT workflow_run_id FROM public.ensure_label_job_workflow_context(jsonb_build_object('organization_id', pg_temp.i('org_a')));
SELECT is((SELECT r.context->>'organization_id' FROM wio_label l JOIN workflow_runs r ON r.id = l.workflow_run_id),
  pg_temp.i('org_a')::text, 'the run of a label job belongs to the organization of the job');
SELECT * FROM finish();
ROLLBACK;
