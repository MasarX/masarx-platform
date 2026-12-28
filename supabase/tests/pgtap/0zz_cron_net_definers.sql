BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(32);

SELECT is(COALESCE(has_function_privilege(role_name, to_regprocedure(signature), 'EXECUTE'), false),
          role_name = 'service_role' AND service_polling,
          format('%s execute privilege on %s', role_name, signature))
FROM (VALUES
  ('public.ops_sweeper_ensure_cron_jobs(jsonb)', false),
  ('public.check_async_response(bigint)', true),
  ('public.ops_sweeper_label_renderer_cron_guard(jsonb)', false),
  ('public.update_cron_config(text)', false),
  ('public.run_ops_sweeper_worker()', false),
  ('public.run_edge_api_caller_worker()', false)
) AS routines(signature, service_polling)
CROSS JOIN (VALUES ('anon'), ('authenticated'), ('service_role')) AS roles(role_name);

SET LOCAL ROLE postgres;

SELECT ok(EXISTS (
  SELECT 1 FROM cron.job j
  WHERE j.jobname = tick.jobname AND j.command = tick.command
    AND j.username = current_user
    AND has_function_privilege(j.username, tick.signature, 'EXECUTE')
    AND has_function_privilege(j.username, 'public.update_cron_config(text)', 'EXECUTE')
), tick.jobname || ' keeps its command and scheduler role privileges')
FROM (VALUES
  ('ops_sweeper_tick', 'SELECT public.run_ops_sweeper_worker();', 'public.run_ops_sweeper_worker()'),
  ('workflow_engine_tick', 'CALL public.run_workflow_engine_worker_batch_v1();', 'public.run_workflow_engine_worker_batch_v1()')
) AS tick(jobname, command, signature);
SELECT ok(NOT EXISTS (SELECT FROM cron.job WHERE jobname = 'api_caller_batch_tick')
  AND NOT EXISTS (
    SELECT FROM (VALUES ('public.run_edge_api_caller_worker()'), ('public.run_api_caller_batch(integer)')) f(signature)
    JOIN pg_proc p ON p.oid = to_regprocedure(f.signature)
    WHERE EXISTS (SELECT FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
      WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')
    OR EXISTS (SELECT FROM (VALUES ('anon'), ('authenticated'), ('service_role'), (current_user::text)) r(name)
      WHERE has_function_privilege(r.name, p.oid, 'EXECUTE'))
  ), 'the shared-secret job is absent and neither routine is executable by a caller or the scheduler');

UPDATE public.settings
SET cached_value = '{"enabled":true,"tasks":[
  {"task_key":"ensure_cron_jobs","handler_key":"ops_sweeper_ensure_cron_jobs","arguments":{"jobs":[
    {"jobname":"pgtap_sweeper_fixture_tick","worker_name":"cache_cleanup_worker"}
  ]}},
  {"task_key":"label_renderer_cron_guard","handler_key":"ops_sweeper_label_renderer_cron_guard"}
]}'::jsonb
WHERE category = 'ops_sweeper_policy' AND scope_type = 'global' AND scope_id IS NULL;

UPDATE public.settings SET cached_value = jsonb_set(cached_value, '{providers}', '[]'::jsonb)
WHERE category = 'label_provider' AND scope_type = 'global' AND scope_id IS NULL;

UPDATE public.cron_config SET enabled = true, last_run_at = NULL
WHERE worker_name IN ('ops_sweeper_worker', 'edge_api_caller_worker');

WITH tick AS MATERIALIZED (SELECT public.run_ops_sweeper_worker()::jsonb AS result)
SELECT is(result #>> '{results,0,result,created}', '1', 'sweeper dispatches the cron reconciliation handler') FROM tick
UNION ALL
SELECT is(result #>> '{results,1,result,status}', 'disabled', 'sweeper dispatches the label renderer guard') FROM tick;

SELECT ok(EXISTS (
  SELECT 1 FROM cron.job WHERE jobname = 'pgtap_sweeper_fixture_tick'
    AND command = 'SELECT public.run_cache_cleanup_worker();' AND username = current_user
), 'sweeper registers the fixture job as the scheduler owner');

CREATE TEMP TABLE retired_reconciliation AS SELECT public.ops_sweeper_ensure_cron_jobs(
  '{"arguments":{"jobs":[
    {"jobname":"retired-worker-reconcile-fixture","schedule":"* * * * *","worker_name":"edge_api_caller_worker"},
    {"jobname":"retired-batch-reconcile-fixture","schedule":"* * * * *","function_name":"run_api_caller_batch",
     "args":[1],"arg_types":["integer"]}
  ]}}'::jsonb) AS result;
SELECT ok(result @> '{"created":0,"updated":0,"errors":2}'::jsonb
  AND NOT EXISTS (SELECT FROM cron.job WHERE
    command ~* '\m(run_edge_api_caller_worker|run_api_caller_batch)\M'),
  'reconciliation cannot recreate either retired dispatcher under an alternate name') FROM retired_reconciliation;

SELECT is((SELECT last_run_at FROM public.cron_config WHERE worker_name = 'ops_sweeper_worker'), now(),
  'the sweeper still advances its cadence');
SELECT ok(NOT EXISTS (SELECT FROM public.cron_config WHERE worker_name = 'edge_api_caller_worker'),
  'the retired cadence stays absent');

-- Reuse a completed transport fixture across the polling callers.
SELECT public.dispatch_api_request_v1('https://example.test/polling-result') AS fixture_receipt \gset
UPDATE public.outbound_calls SET status = 'permanently_failed', response_status_code = 502,
  response_headers = '{}', response_body = '{"status":"failed","error":"fixture_response"}'
WHERE sql_request_id = :fixture_receipt;
SELECT set_config('app.pgtap_poll_fixture_receipt', :'fixture_receipt', true);

UPDATE public.settings SET cached_value = jsonb_set(cached_value, '{enabled}', 'false'::jsonb)
WHERE category = 'edge_dispatch_policy' AND scope_type = 'global' AND scope_id IS NULL;

CREATE OR REPLACE FUNCTION public.dispatch_api_request_v1(
  p_url text, p_method text DEFAULT 'POST', p_headers jsonb DEFAULT '{}'::jsonb,
  p_body jsonb DEFAULT '{}'::jsonb, p_timeout_seconds integer DEFAULT NULL
)
RETURNS bigint LANGUAGE sql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$ SELECT current_setting('app.pgtap_poll_fixture_receipt')::bigint $$;

SET LOCAL ROLE service_role;
SELECT is(public.check_async_response(:fixture_receipt) #>> '{body,error}', 'fixture_response',
          'service role reads the completed response');
SELECT is(public.call_api_wait('https://example.test/fixture', 'POST', '{}', '{}', 1, 1) ->> 'status', '502',
          'blocking API wrapper reads the completed response');
SET LOCAL ROLE postgres;

CREATE FUNCTION pg_temp.check_workflow_polling()
RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  v_org uuid := gen_random_uuid();
  v_actor uuid := gen_random_uuid();
  v_template uuid := gen_random_uuid();
  v_label uuid := gen_random_uuid();
  v_run public.workflow_runs;
  v_step public.workflow_run_steps;
  v_print_status text;
  v_bundle_error text;
  v_receipt_id bigint := current_setting('app.pgtap_poll_fixture_receipt')::bigint;
  v_ui_result jsonb;
  v_call_run uuid := gen_random_uuid();
  v_call_step uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Workflow polling fixture', 'workflow-polling-' || v_org);
  -- A renderer call has a run of the organization that made it, and only runs of that organization read the response.
  PERFORM set_config('app.workflow_run_id', v_call_run::text, true);
  INSERT INTO public.workflow_runs SELECT (jsonb_populate_record(r, jsonb_build_object('id', v_call_run, 'idempotency_key', NULL,
      'context', jsonb_build_object('organization_id', v_org)))).*
    FROM public.outbound_calls o JOIN public.workflow_run_steps s ON s.id = o.workflow_run_step_id JOIN public.workflow_runs r ON r.id = s.workflow_run_id
   WHERE o.sql_request_id = v_receipt_id;
  INSERT INTO public.workflow_run_steps SELECT (jsonb_populate_record(s, jsonb_build_object('id', v_call_step, 'workflow_run_id', v_call_run))).*
    FROM public.outbound_calls o JOIN public.workflow_run_steps s ON s.id = o.workflow_run_step_id WHERE o.sql_request_id = v_receipt_id;
  PERFORM set_config('app.workflow_run_step_id', v_call_step::text, true);
  INSERT INTO public.outbound_calls SELECT (jsonb_populate_record(o, jsonb_build_object('id', gen_random_uuid(), 'workflow_run_step_id', v_call_step,
      'sql_request_id', nextval('public.outbound_request_id_seq'), 'idempotency_key', NULL))).*
    FROM public.outbound_calls o WHERE o.sql_request_id = v_receipt_id RETURNING sql_request_id INTO STRICT v_receipt_id;
  PERFORM set_config('app.workflow_run_step_id', '', true);
  v_run.id := gen_random_uuid();
  v_run.metadata := '{}'::jsonb;
  v_step.id := gen_random_uuid();
  v_step.retry_attempt := 2;
  v_step.max_retries := 7;

  v_run.context := jsonb_build_object('organization_id', v_org, 'label_print', jsonb_build_object(
    'organization_id', v_org, 'policy', '{}'::jsonb,
    'targets', jsonb_build_array(jsonb_build_object('shipment_id', gen_random_uuid())),
    'execute_async', jsonb_build_object('request_id', v_receipt_id)));
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  SET LOCAL ROLE service_role;
  v_print_status := (workflow_handlers.execute_label_print_execute_v1(v_step, v_run)).operation_result #>> '{execute,http_status}';
  v_run.context := jsonb_build_object('organization_id', v_org, 'label_print', jsonb_build_object(
    'organization_id', v_org, 'policy', '{"default_expires_seconds":60,"max_labels_per_bundle":10}'::jsonb,
    'fresh_generation_required', true, 'fresh_resolve_mode', 'workflow_scope_only',
    'ready', jsonb_build_array(jsonb_build_object('label_id', v_label, 'file_url', 'https://example.test/label.pdf')),
    'bundle_async', jsonb_build_object('request_id', v_receipt_id,
      'request_payload', jsonb_build_object('bundle', jsonb_build_object('label_ids', jsonb_build_array(v_label))))));
  v_bundle_error := (workflow_handlers.execute_label_bundle_v1(v_step, v_run)).last_error;
  SET LOCAL ROLE postgres;
  RETURN NEXT is(v_print_status, '502', 'service workflow print handler settles its transport response');
  RETURN NEXT is(v_bundle_error, 'fixture_response', 'service workflow bundle handler settles its transport response');

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES (v_actor, v_org, 'workflow-polling-' || v_actor || '@example.test', 'Workflow polling fixture', 'ops_admin', 'active', 'tenant', NULL);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['ops_admin'], v_actor);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id, metadata)
  SELECT v_org, v_actor, id, v_actor, '{"source":"pgtap"}'::jsonb
  FROM public.rbac_roles WHERE organization_id = v_org AND key = 'ops_admin' ON CONFLICT DO NOTHING;
  INSERT INTO public.workflow_templates (id, name, description, version, status, scope_type, scope_id)
  VALUES (v_template, 'workflow_polling_' || v_template, 'Workflow polling fixture', 1, 'active', 'tenant', v_org);
  PERFORM set_config('app.workflow_run_id', v_run.id::text, true);
  INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context, metadata)
  VALUES (v_run.id, v_template, (SELECT version FROM public.workflow_templates WHERE id = v_template), 'test', 'in_progress', jsonb_build_object('organization_id', v_org,
    'label_print', jsonb_build_object(
      'execute_async', jsonb_build_object('request_id', v_receipt_id),
      'bundle_async', jsonb_build_object('request_id', v_receipt_id))), '{}'::jsonb);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_actor, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_actor::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);

  SET LOCAL ROLE authenticated;
  v_ui_result := api.ui_get_workflow_run_output_status_v1(v_run.id, NULL);
  SET LOCAL ROLE postgres;
  RETURN NEXT ok(v_ui_result @> '{"print_async_completed":true,"bundle_async_completed":true}'::jsonb,
    'authenticated workflow output RPC reads scoped transport completion');
END;
$$;

SELECT * FROM pg_temp.check_workflow_polling();
SELECT * FROM finish();
ROLLBACK;
