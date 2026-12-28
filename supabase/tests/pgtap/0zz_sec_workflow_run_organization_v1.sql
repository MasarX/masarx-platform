-- pgTAP: a workflow step names only records of the organization of its run, and a label step reads only its own responses.
-- Tenant A names records and calls of tenant B. Every refusal is paired with the same call on A's own data.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(109);

CREATE TEMP TABLE wro(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO wro(key) SELECT unnest(ARRAY['org_a', 'org_b', 'ops_a', 'ops_b', 'tpl_a', 'step_a', 'tpl_label', 'client_a', 'client_b', 'sender_a', 'sender_b', 'shipment_a', 'shipment_b', 'task_a', 'task_b', 'recipient_a', 'recipient_b']);
CREATE TEMP TABLE wro_calls(key text PRIMARY KEY, request_id bigint, url text);
GRANT SELECT ON wro, wro_calls TO authenticated;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM wro WHERE key = $1 $$;
CREATE FUNCTION pg_temp.act(p_key text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', pg_temp.i(p_key),
           'role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END))::text, true),
         set_config('request.jwt.claim.sub', COALESCE(pg_temp.i(p_key)::text, ''), true),
         set_config('request.jwt.claim.role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END, true);
$$;

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations(id, name, slug) SELECT id, 'Run ' || key, 'wro-' || id FROM wro WHERE key LIKE 'org\__';
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT pg_temp.i('ops_' || o), pg_temp.i('org_' || o), 'ops-' || pg_temp.i('ops_' || o) || '@example.test', 'Ops', 'ops_admin', 'active', 'tenant'
  FROM unnest(ARRAY['a', 'b']) o;
SELECT provision_rbac_roles_from_templates_v1(pg_temp.i('org_' || o), ARRAY['ops_admin'], pg_temp.i('ops_' || o)) FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO rbac_user_role_assignments(organization_id, user_id, role_id, assigned_by_user_id)
SELECT r.organization_id, u.id, r.id, u.id
  FROM users u JOIN rbac_roles r ON r.organization_id = u.organization_id AND r.key = 'ops_admin'
 WHERE u.id IN (pg_temp.i('ops_a'), pg_temp.i('ops_b'))
ON CONFLICT DO NOTHING;
INSERT INTO workflow_templates(id, name, version, status, scope_type, scope_id) VALUES
  (pg_temp.i('tpl_a'), 'wro steps', 1, 'active', 'tenant', pg_temp.i('org_a')),
  (pg_temp.i('tpl_label'), 'wro label', 1, 'active', 'tenant', pg_temp.i('org_a'));
INSERT INTO workflow_template_steps(id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled, metadata)
VALUES (pg_temp.i('step_a'), pg_temp.i('tpl_a'), 1, 'context_set_defaults', 'success', 'context_set_defaults', 'v1', true, '{}'),
  (gen_random_uuid(), pg_temp.i('tpl_label'), 1, 'execute_label_print', 'success', 'label_print_execute', 'v1', true, '{}');

-- 1. Steps and records -------------------------------------------------------------------------------------------------
CREATE FUNCTION pg_temp.run_with_step(p_handler text, p_metadata jsonb, p_context jsonb DEFAULT '{}')
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE v_run uuid;
BEGIN
  -- The tenant's own administrator writes the step.
  PERFORM pg_temp.act('ops_a');
  SET LOCAL ROLE authenticated;
  PERFORM api.ui_update_workflow_template_step_v1(jsonb_build_object('step_id', pg_temp.i('step_a'),
    'patch', jsonb_build_object('handler_key', p_handler, 'metadata', p_metadata)));
  RESET ROLE;
  PERFORM pg_temp.act(NULL);
  v_run := public.start_workflow_run(pg_temp.i('tpl_a'), jsonb_build_object('organization_id', pg_temp.i('org_a'), 'idempotency_key', gen_random_uuid()) || p_context);
  PERFORM public.progress_workflow_run(v_run);
  RETURN (SELECT jsonb_build_object('org', context->>'organization_id', 'status', workflow_status, 'reason', failure_reason,
    'note', context->>'note') FROM public.workflow_runs WHERE id = v_run);
END;
$$;
INSERT INTO task_types(organization_id, key, name)
SELECT pg_temp.i('org_' || o), 'wro_task', 'Run task' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO clients(id, organization_id, name, slug, status)
SELECT pg_temp.i('client_' || o), pg_temp.i('org_' || o), 'Client ' || o, 'wro-' || pg_temp.i('client_' || o), 'active' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO recipients(id, organization_id, client_id, name, phone_number, email)
SELECT pg_temp.i('recipient_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 'Recipient ' || o, '+966500000000',
  'recipient-' || o || '@example.test' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO senders(id, client_id, name, status)
SELECT pg_temp.i('sender_' || o), pg_temp.i('client_' || o), 'Sender ' || o, 'active' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO shipments(id, organization_id, client_id, sender_id, service_type, tracking_number, status)
SELECT pg_temp.i('shipment_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), pg_temp.i('sender_' || o), 'delivery', 'WRO' || upper(o) || left(pg_temp.i('shipment_' || o)::text, 8), 'pending'
  FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO tasks(id, organization_id, task_type_id, status, priority)
SELECT pg_temp.i('task_' || o), pg_temp.i('org_' || o), tt.id, 'completed', 50 FROM unnest(ARRAY['a', 'b']) o JOIN task_types tt ON tt.organization_id = pg_temp.i('org_' || o) AND tt.key = 'wro_task';
-- 3. The response to another organization's label call -----------------------------------------------------------------
SELECT pg_temp.act(NULL);
SELECT lives_ok($$ SELECT public.upsert_label_provider_settings_v1('global', NULL, jsonb_build_object('version', 1, 'providers',
  jsonb_build_array(jsonb_build_object('name', 'wro-renderer', 'invoke_url', 'https://renderer.example.invalid/functions/v1/label-renderer',
  'invoke_secret', encode(gen_random_bytes(20), 'hex')))), 'Synthetic renderer') $$, 'the fixture renderer is set up');
DO $$
DECLARE o text; v_receipt jsonb; v_lease uuid;
BEGIN
  FOREACH o IN ARRAY ARRAY['a', 'b'] LOOP
    v_receipt := public.enqueue_label_renderer_edge_v1(pg_temp.i('org_' || o), jsonb_build_object('organization_id', pg_temp.i('org_' || o)));
    INSERT INTO wro_calls VALUES (o, (v_receipt->>'request_id')::bigint, 'https://files.example.invalid/' || o || '.pdf');
    SELECT c.lease_token INTO v_lease FROM public.claim_edge_job_by_id_v1((v_receipt->>'edge_job_id')::uuid) c;
    PERFORM public.mark_claimed_edge_job_success_v1((v_receipt->>'edge_job_id')::uuid, v_lease, 200, '{}'::jsonb,
      jsonb_build_object('status', 'ok', 'bundle', jsonb_build_object('signed_url', 'https://files.example.invalid/' || o || '.pdf')), 1);
  END LOOP;
END;
$$;
CREATE FUNCTION pg_temp.label_context(p_call text, p_kind text, p_label_org text DEFAULT 'org_a') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('organization_id', pg_temp.i('org_a'), 'label_print', jsonb_build_object(
    'organization_id', pg_temp.i(p_label_org), 'policy', '{}'::jsonb,
    'targets', jsonb_build_array(jsonb_build_object('shipment_id', gen_random_uuid())),
    p_kind, jsonb_build_object('request_id', request_id))) FROM wro_calls WHERE key = p_call;
$$;
CREATE FUNCTION pg_temp.output(p_call text, p_kind text, p_paths text[] DEFAULT NULL) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_trigger uuid; v_run uuid; v_answer jsonb;
BEGIN
  -- The tenant's own administrator writes the context of a schedule and starts it by hand.
  PERFORM pg_temp.act('ops_a');
  SET LOCAL ROLE authenticated;
  v_trigger := (api.ui_create_workflow_schedule_trigger_v1(pg_temp.i('tpl_label'), '{"type":"interval","interval_seconds":3600}'::jsonb,
    pg_temp.label_context(p_call, p_kind), false, NULL)->>'workflow_schedule_trigger_id')::uuid;
  v_run := (api.ui_run_workflow_schedule_trigger_v1(v_trigger)->>'workflow_run_id')::uuid;
  RESET ROLE;
  -- No step is waiting, so the status read alone decides what comes back.
  UPDATE public.workflow_run_steps SET step_status = 'completed' WHERE workflow_run_id = v_run;
  SET LOCAL ROLE authenticated;
  v_answer := api.ui_get_workflow_run_output_status_v1(v_run, p_paths);
  RESET ROLE;
  RETURN v_answer::text;
END;
$$;
SELECT ok(pg_temp.output('a', kind) LIKE '%files.example.invalid/a.pdf%', 'the output status shows the response to its own call: ' || kind)
  FROM unnest(ARRAY['execute_async', 'bundle_async']) kind;
SELECT ok(pg_temp.output('b', kind) NOT LIKE '%files.example.invalid%', 'and not the response to another organization''s: ' || kind)
  FROM unnest(ARRAY['execute_async', 'bundle_async']) kind;
SELECT ok(pg_temp.output('b', 'execute_async', ARRAY['execute_async_response.body.bundle.signed_url']) NOT LIKE '%files.example.invalid%',
  'nor when the caller names where to look');

SELECT pg_temp.act(NULL);
CREATE FUNCTION pg_temp.step_result(p_call text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_step public.workflow_run_steps; v_run public.workflow_runs;
BEGIN
  v_step.id := gen_random_uuid(); v_step.retry_attempt := 1; v_step.max_retries := 5;
  v_run.id := gen_random_uuid(); v_run.metadata := '{}'; v_run.context := pg_temp.label_context(p_call, 'execute_async');
  RETURN to_jsonb(workflow_handlers.execute_label_print_execute_v1(v_step, v_run, '{}'::jsonb))::text;
END;
$$;
SELECT ok(pg_temp.step_result('a') LIKE '%files.example.invalid/a.pdf%', 'the print step takes the response to its own call');
SELECT ok(pg_temp.step_result('b') NOT LIKE '%files.example.invalid%', 'and leaves the response to another organization''s');

-- The label steps print for the organization in the label state.
CREATE FUNCTION pg_temp.label_run(p_label_org text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_run uuid := public.start_workflow_run(pg_temp.i('tpl_label'), pg_temp.label_context('a', 'execute_async', p_label_org));
BEGIN
  PERFORM public.progress_workflow_run(v_run);
  RETURN (SELECT failure_reason FROM public.workflow_runs WHERE id = v_run);
END;
$$;
SELECT is(pg_temp.label_run('org_b'), 'workflow_run_organization_mismatch', 'a run cannot print for another organization');
SELECT isnt(pg_temp.label_run('org_a'), 'workflow_run_organization_mismatch', 'a run prints for its own organization');

-- Records that a run names by id --------------------------------------------------------------------------------------
SELECT is(pg_temp.run_with_step('context_set_defaults', jsonb_build_object('defaults', '{"note":"x"}'::jsonb, 'resource_id', pg_temp.i('shipment_' || o)))->>'status',
  CASE o WHEN 'a' THEN 'in_progress' ELSE 'failed' END, 'the settings of a step name a shipment of ' || o) FROM unnest(ARRAY['a', 'b']) o;
CREATE FUNCTION pg_temp.with_input(p_shipment text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_run uuid := public.start_workflow_run(pg_temp.i('tpl_a'), jsonb_build_object('organization_id', pg_temp.i('org_a')));
BEGIN
  PERFORM public.progress_workflow_run(v_run, jsonb_build_object('shipment_id', pg_temp.i(p_shipment)));
  RETURN (SELECT COALESCE(failure_reason, 'went on') FROM public.workflow_runs WHERE id = v_run);
END;
$$;
SELECT pg_temp.run_with_step('context_set_defaults', '{"resource_id":null}');
SELECT is(pg_temp.with_input('shipment_' || o), CASE o WHEN 'a' THEN 'went on' ELSE 'workflow_run_reference_outside_organization: the step names a record of another organization' END, 'the input of a step names a shipment of ' || o)
  FROM unnest(ARRAY['a', 'b']) o;
-- A child run and a scheduled run carry the records of their own organization.
CREATE FUNCTION pg_temp.scheduled(p_shipment text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_trigger uuid; v_run uuid; v_child uuid;
BEGIN
  UPDATE public.workflow_template_steps SET handler_key = 'start_workflow', metadata = jsonb_build_object('child_workflow_template_id', pg_temp.i('tpl_label')) WHERE id = pg_temp.i('step_a');
  PERFORM pg_temp.act('ops_a');
  SET LOCAL ROLE authenticated;
  v_trigger := (api.ui_create_workflow_schedule_trigger_v1(pg_temp.i('tpl_a'), '{"type":"interval","interval_seconds":3600}'::jsonb,
    jsonb_build_object('shipment_id', pg_temp.i(p_shipment)), false, NULL)->>'workflow_schedule_trigger_id')::uuid;
  v_run := (api.ui_run_workflow_schedule_trigger_v1(v_trigger)->>'workflow_run_id')::uuid;
  RESET ROLE;
  PERFORM pg_temp.act(NULL);
  PERFORM public.progress_workflow_run(v_run);
  SELECT (context->>'latest_child_workflow_run_id')::uuid INTO v_child FROM public.workflow_runs WHERE id = v_run;
  RETURN (SELECT COALESCE(c.context->>'organization_id', r.failure_reason) FROM public.workflow_runs r LEFT JOIN public.workflow_runs c ON c.id = v_child WHERE r.id = v_run);
END;
$$;
SELECT is(pg_temp.scheduled('shipment_a'), pg_temp.i('org_a')::text, 'a scheduled run starts a child run for its own shipment');
SELECT is(pg_temp.scheduled('shipment_b'), 'workflow_run_reference_outside_organization: the step names a record of another organization', 'and stops for a shipment of another organization');

-- 4. The reader itself ------------------------------------------------------------------------------------------------
SELECT is(public.workflow_async_response_v1(request_id, pg_temp.i('org_a'))->>'completed', CASE key WHEN 'a' THEN 'true' ELSE 'false' END,
  'the reader answers for the call of ' || key) FROM wro_calls ORDER BY key;
SELECT is((SELECT public.workflow_async_response_v1(o.renderer_request_id, NULL)->>'completed' FROM outbound_calls o JOIN wro_calls c ON c.request_id = o.renderer_request_id WHERE c.key = 'b'),
  'false', 'the reader refuses a missing organization');
SELECT is(public.workflow_async_response_v1(request_id, NULL)->>'completed', 'false', 'the reader needs an organization') FROM wro_calls WHERE key = 'a';
SELECT ok(NOT has_function_privilege(role, 'public.workflow_async_response_v1(bigint, uuid)', 'EXECUTE'), role || ' cannot call the reader')
  FROM unnest(ARRAY['anon', 'authenticated']) role;

-- 5. A record named under any key, in any notation -----------------------------------------------------------------------
-- A step can read an id from a configured path, so the key says nothing about the record.
SELECT is(pg_temp.run_with_step('context_set_defaults', '{"defaults":{"note":"x"}}', jsonb_build_object('custom', jsonb_build_object('ref', value)))->>'reason',
  CASE o WHEN 'a' THEN NULL ELSE 'workflow_run_reference_outside_organization: the step names a record of another organization' END, 'a run names a shipment of ' || o || ' under its own key: ' || how)
  FROM unnest(ARRAY['a', 'b']) o CROSS JOIN LATERAL (VALUES
    ('plain', pg_temp.i('shipment_' || o)::text), ('capitals', upper(pg_temp.i('shipment_' || o)::text)),
    ('no hyphens', replace(pg_temp.i('shipment_' || o)::text, '-', '')), ('braces', '{' || pg_temp.i('shipment_' || o) || '}'),
    ('inside text', jsonb_build_array(pg_temp.i('shipment_' || o))::text)) v(how, value);
SELECT is(pg_temp.run_with_step('task_wait', jsonb_build_object('task_id_path', '$.chosen'), jsonb_build_object('chosen', pg_temp.i('task_b')))->>'reason',
  'workflow_run_reference_outside_organization: the step names a record of another organization', 'a configured path does not lead to a task of another organization');

-- 6. Records that a step reaches through users, runs and settings ---------------------------------------------------------
SELECT pg_temp.act(NULL);
INSERT INTO wro(key) SELECT unnest(ARRAY['tpl_b', 'tpl_open', 'version_a', 'version_b', 'review_a', 'review_b', 'staff']);
INSERT INTO workflow_templates(id, name, version, status, scope_type, scope_id) VALUES
  (pg_temp.i('tpl_b'), 'wro other', 1, 'active', 'tenant', pg_temp.i('org_b')),
  (pg_temp.i('tpl_open'), 'wro open', 1, 'active', 'global', NULL);
INSERT INTO workflow_template_steps(id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled, metadata)
VALUES (gen_random_uuid(), pg_temp.i('tpl_open'), 1, 'context_set_defaults', 'success', 'context_set_defaults', 'v1', true, '{"defaults":{"note":"x"}}');
INSERT INTO wro(key, id) SELECT 'run_' || o, public.start_workflow_run(pg_temp.i('tpl_' || o), jsonb_build_object('organization_id', pg_temp.i('org_' || o))) FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO settings_versions(id, category, scope_type, scope_id, version, value)
SELECT pg_temp.i('version_' || o), 'workflow_defaults', 'tenant', pg_temp.i('org_' || o), 1, '{}' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO tasks(id, organization_id, task_type_id, status, priority, resource_type, resource_id)
SELECT pg_temp.i('review_' || o), tt.organization_id, tt.id, 'pending', 50, 'settings_version', pg_temp.i('version_' || o)
  FROM unnest(ARRAY['a', 'b']) o JOIN task_types tt ON tt.organization_id = pg_temp.i('org_a') AND tt.key = 'wro_task';
SELECT is(public.workflow_input_organizations_v1(jsonb_build_object('any', pg_temp.i(kind || '_' || o))), ARRAY[pg_temp.i('org_' || o)], 'the owner of ' || kind || ' ' || o)
  FROM unnest(ARRAY['a', 'b']) o, unnest(ARRAY['org', 'ops', 'tpl', 'run', 'client', 'sender', 'recipient', 'shipment', 'task', 'version']) kind;
SELECT is(cardinality(public.workflow_input_organizations_v1(jsonb_build_object('task_id', pg_temp.i('review_' || o)))),
  CASE o WHEN 'a' THEN 1 ELSE 2 END, 'a task leads to the owner of settings ' || o) FROM unnest(ARRAY['a', 'b']) o;
SELECT is(pg_temp.run_with_step('wait_workflow', '{}', jsonb_build_object('latest_child_workflow_run_id', pg_temp.i('run_' || o)))->>'status',
  CASE o WHEN 'a' THEN 'in_progress' ELSE 'failed' END, 'a run waits for a run of ' || o) FROM unnest(ARRAY['a', 'b']) o;

-- 7. What stays usable ------------------------------------------------------------------------------------------------
SELECT is(public.workflow_input_organizations_v1('[{"client_id":"ERP-12","shipment_id":null,"task_id":7,"resource_id":""}]'), '{}', 'ids of other systems pass');
SELECT is(public.workflow_input_organizations_v1(jsonb_build_object('planned_shipment_id', gen_random_uuid(), 'digest', encode(sha256('x'), 'hex'))), '{}', 'an id that is not used yet passes');
INSERT INTO clients(id, organization_id, name, slug, status) VALUES ('00000000-0000-4000-8000-00000000c11e', '00000000-0000-0000-0000-000000000000', 'Shared', 'wro-shared', 'active');
SELECT is(public.workflow_input_organizations_v1('{"client_id":"00000000-0000-4000-8000-00000000c11e","organization_id":"00000000-0000-0000-0000-000000000000"}'), '{}', 'a record of the platform is shared');
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
VALUES (pg_temp.i('staff'), pg_temp.i('org_b'), 'staff-' || pg_temp.i('staff') || '@example.test', 'Staff', 'ops_admin', 'active', 'platform');
SELECT is(public.workflow_input_organizations_v1(jsonb_build_object('requested_by', pg_temp.i('staff'))), '{}', 'a user of the platform works for any organization');

CREATE FUNCTION pg_temp.platform_run(p_context jsonb) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_run uuid := public.start_workflow_run(pg_temp.i('tpl_open'), jsonb_build_object('organization_id', '00000000-0000-0000-0000-000000000000', 'idempotency_key', gen_random_uuid()) || p_context);
BEGIN
  PERFORM public.progress_workflow_run(v_run);
  RETURN (SELECT COALESCE(failure_reason, 'went on') FROM public.workflow_runs WHERE id = v_run);
END;
$$;
SELECT is(pg_temp.platform_run('{}'), 'went on', 'a run of the platform goes on');
SELECT is(pg_temp.platform_run(jsonb_build_object('client_id', pg_temp.i('client_b'), 'shipment_id', pg_temp.i('shipment_b'))), 'went on', 'also for one organization');
SELECT is(pg_temp.platform_run(jsonb_build_object('client_id', pg_temp.i('client_a'), 'shipment_id', pg_temp.i('shipment_b'))),
  'workflow_run_reference_outside_organization: the step names a record of another organization', 'but not for two at once');

-- A partner on the same platform sends its own ids: MasarX puts the shipment id in its updates to a customer.
CREATE TEMP TABLE wro_document AS SELECT place, jsonb_set('{"payload":{},"transformed_payload":{},"http_response":{}}', path,
    jsonb_build_object('event', 'shipment.status_changed', 'shipment', jsonb_build_object('id', pg_temp.i('shipment_b')))) AS context
  FROM (VALUES ('received document', '{payload}'::text[]), ('mapped document', '{transformed_payload}'), ('answer', '{http_response}')) v(place, path);
SELECT is(pg_temp.run_with_step('context_set_defaults', '{"defaults":{"note":"x"}}', context)->>'reason', NULL, 'a run accepts the ids of a partner in a ' || place) FROM wro_document;
SELECT is(pg_temp.run_with_step('shipment_delete', '{}', context)->>'reason', 'shipment_not_found', 'a shipment step does not find the shipment of the partner') FROM wro_document WHERE place = 'mapped document';
SELECT is((SELECT status FROM shipments WHERE id = pg_temp.i('shipment_b')), 'pending', 'and leaves it alone');
SELECT is(pg_temp.run_with_step('task_wait', '{"task_context_path":"$.payload"}', context)->>'reason', 'workflow_run_reference_outside_organization: the step names a record of another organization', 'a step with a configured path checks the whole document') FROM wro_document WHERE place = 'received document';
SELECT is(pg_temp.run_with_step('context_set_defaults', jsonb_build_object('defaults', '{"note":"x"}'::jsonb), jsonb_build_object('payload', jsonb_build_object('id', pg_temp.i('shipment_b')), 'shipment_id', pg_temp.i('shipment_b')))->>'reason',
  'workflow_run_reference_outside_organization: the step names a record of another organization', 'an id that the run took over from a document is checked');
-- A driver and a vehicle of a run belong to its organization, which the tables themselves require.
SELECT throws_ok(format('INSERT INTO route_runs(organization_id, driver_user_id, status) VALUES (%L, %L, ''planned'')', pg_temp.i('org_a'), pg_temp.i('ops_b')), '23514', NULL, 'a route never has the driver of another organization');

-- 8. The steps after a received document take only records of their own organization from it ---------------------------------
INSERT INTO wro(key) SELECT unnest(ARRAY['address_a', 'address_b', 'source_a', 'source_b', 'box_a', 'box_b']);
INSERT INTO addresses(id, organization_id, client_id, raw_input, city, province, validation_status)
SELECT pg_temp.i('address_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 'Street', 'Riyadh', 'Riyadh', 'pending' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO webhook_sources(id, organization_id, source_identifier, name, provider_type, mapping_config_id, auth_token_hash)
SELECT pg_temp.i('source_' || o), pg_temp.i('org_' || o), 'wro-' || pg_temp.i('source_' || o), 'Source ' || o, 'generic', (SELECT id FROM mapping_configs WHERE organization_id IS NULL LIMIT 1), 'wro-' || o FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO shipment_boxes(id, shipment_id, box_number, barcode, organization_id, client_id)
SELECT pg_temp.i('box_' || o), pg_temp.i('shipment_' || o), 1, 'WRO-' || pg_temp.i('box_' || o) || ':1', pg_temp.i('org_' || o), pg_temp.i('client_' || o) FROM unnest(ARRAY['a', 'b']) o;
CREATE FUNCTION pg_temp.found_in(p_document jsonb, p_org text DEFAULT 'org_a') RETURNS text LANGUAGE sql AS $$
  SELECT concat_ws(' ', (SELECT key FROM wro WHERE id = d.shipment_id), (SELECT key FROM wro WHERE id = d.address_id), (SELECT key FROM wro WHERE id = d.webhook_source_id))
    FROM (SELECT (jsonb_populate_record(NULL::workflow_runs, jsonb_build_object('workflow_template_id', pg_temp.i('tpl_a'),
      'context', jsonb_build_object('organization_id', COALESCE(pg_temp.i(p_org)::text, p_org), 'transformed_payload', p_document)))).*) r,
      LATERAL public.workflow_document_ids_v1(r::workflow_runs) d;
$$;
CREATE FUNCTION pg_temp.document(o text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('source_id', pg_temp.i('source_' || o), 'shipment', jsonb_build_object('id', pg_temp.i('shipment_' || o), 'address_id', pg_temp.i('address_' || o)));
$$;
SELECT is(pg_temp.found_in(pg_temp.document('a')), 'shipment_a address_a source_a', 'a document names the records of its organization');
SELECT is(pg_temp.found_in(pg_temp.document('b')), '', 'the records of another organization count as absent');
SELECT is(pg_temp.found_in('{"shipment_id":"ERP-12","source_id":7,"shipment":{"id":"","address_id":null}}'), '', 'and so do ids of other systems');
SELECT is(pg_temp.found_in(pg_temp.document('a') || jsonb_build_object('shipment_id', pg_temp.i('shipment_b'), 'webhook_source_id', pg_temp.i('source_b'))),
  'shipment_a address_a source_a', 'an own record next to a foreign one is still found');
SELECT is(pg_temp.found_in(pg_temp.document('b'), '00000000-0000-0000-0000-000000000000'), 'shipment_b address_b source_b', 'a run of the platform serves the organization of the document');

CREATE FUNCTION pg_temp.after_document(p_handler text, o text, p_metadata jsonb DEFAULT '{}', p_context jsonb DEFAULT '{}') RETURNS text LANGUAGE sql AS $$
  SELECT COALESCE(pg_temp.run_with_step(p_handler, p_metadata, jsonb_build_object('payload', pg_temp.document(o), 'transformed_payload', pg_temp.document(o)) || p_context)->>'reason', 'went on');
$$;
SELECT is(pg_temp.after_document(step, 'b', '{}', jsonb_build_object('address_id', pg_temp.i('address_a'))), 'went on', 'a run goes on after the document of a partner: ' || step)
  FROM unnest(ARRAY['geo_normalize', 'geocode_manual_review_enqueue', 'shipment_created_notification', 'basket_assign', 'promise_assign', 'zone_assign']) step;
SELECT is((SELECT count(*)::int FROM basket_items WHERE shipment_id = pg_temp.i('shipment_b')), 0, 'and leaves the shipment of the partner alone: no basket');
SELECT alike(pg_temp.after_document('label_job', 'b', '{"action":"enqueue"}'), 'execute_label_job_v1: shipment_id not available in workflow context%', 'a label step says that it has no shipment');
SELECT unalike(pg_temp.after_document('label_job', 'a', '{"action":"enqueue"}'), '%shipment_id not available%', 'and takes its own shipment from the document');
SELECT unalike(pg_temp.after_document('label_job', 'a', '{"action":"enqueue"}', jsonb_build_object('transformed_payload', pg_temp.document('a') || jsonb_build_object('shipment_box_id', pg_temp.i('box_b')))),
  '%does not belong%', 'a box of a partner does not stop the label of the shipment');
SELECT is((SELECT count(*)::int FROM label_jobs WHERE shipment_id = pg_temp.i('shipment_b')), 0, 'no label is made for the partner');
-- The step after a created shipment, with the recipient that the received document names.
SELECT is(pg_temp.run_with_step('shipment_created_notification', '{}', jsonb_build_object('shipment_id', pg_temp.i('shipment_a'),
  'payload', jsonb_build_object('resource', jsonb_build_object('metadata', jsonb_build_object('recipient_id', pg_temp.i('recipient_b'))))))->>'reason', NULL, 'the message step goes on');
SELECT is((SELECT recipient_id FROM shipments WHERE id = pg_temp.i('shipment_a')), NULL, 'without the recipient of the partner');
SELECT pg_temp.run_with_step('shipment_created_notification', '{}', jsonb_build_object('shipment_id', pg_temp.i('shipment_a'),
  'payload', jsonb_build_object('resource', jsonb_build_object('metadata', jsonb_build_object('recipient_id', pg_temp.i('recipient_a'))))));
SELECT is((SELECT recipient_id FROM shipments WHERE id = pg_temp.i('shipment_a')), pg_temp.i('recipient_a'), 'and with its own recipient');
-- The task step as the shipped return, swap and create templates set it up.
SELECT is(pg_temp.after_document('task_enqueue', 'b', '{"task_type_key":"wro_task","resource_type":"shipment","resource_id_path":"$.context.shipment.id"}', jsonb_build_object('shipment', jsonb_build_object('id', pg_temp.i('shipment_a')))),
  'went on', 'a task is made for the own shipment after the document of a partner');
SELECT is((SELECT count(*)::int FROM tasks WHERE resource_id = pg_temp.i('shipment_a')), 1, 'the task is there');
SELECT is(pg_temp.after_document('task_enqueue', 'b', jsonb_build_object('task_type_key', 'wro_task', 'resource_type', 'shipment') || path), 'workflow_run_reference_outside_organization: the step names a record of another organization', 'a task about the record of the partner is refused: ' || path::text)
  FROM unnest(ARRAY['{"resource_id_path":"$.context.payload.shipment.id"}', '{"task_context_path":"$.context.payload"}']::jsonb[]) path;

-- 9. What an operator sees -------------------------------------------------------------------------------------------------
SELECT is(pg_temp.run_with_step('context_set_defaults', '{"defaults":{"note":"x"}}', jsonb_build_object('shipment_id', pg_temp.i('shipment_b')))->>'status', 'failed', 'a refused run has failed');
CREATE TEMP TABLE wro_refused AS SELECT r.id, to_jsonb(r) AS run, to_jsonb(s) AS step FROM workflow_runs r JOIN workflow_run_steps s ON s.workflow_run_id = r.id
 WHERE r.context->>'shipment_id' = pg_temp.i('shipment_b')::text AND r.workflow_template_id = pg_temp.i('tpl_a') AND r.workflow_status = 'failed' ORDER BY r.created_at DESC, r.id LIMIT 1;
SELECT is(ARRAY[run->>'failure_reason', run#>>'{last_error,error}', step->>'last_error', step->>'step_status'], ARRAY['workflow_run_reference_outside_organization: the step names a record of another organization', 'workflow_run_reference_outside_organization: the step names a record of another organization', 'workflow_run_reference_outside_organization: the step names a record of another organization', 'failed'], 'the run and its step give the reason, and nothing about the record') FROM wro_refused;
SELECT is(public.progress_workflow_run(id)->>'status', 'failed', 'another try answers that it has failed') FROM wro_refused;
SELECT is(public.run_workflow_engine_worker_step_v1(id)->>'status', 'idle', 'the worker does not pick it up again') FROM wro_refused;
SELECT is((SELECT to_jsonb(r) FROM workflow_runs r WHERE r.id = f.id), run, 'nothing changed') FROM wro_refused f;

-- 10. A step that polls looks its records up once per transaction --------------------------------------------------------
INSERT INTO wro(key) VALUES ('late');
SELECT set_config('app.workflow_run_step_id', 'step one', true);
SELECT is(public.workflow_input_organizations_v1(jsonb_build_object('id', pg_temp.i('late'))), '{}', 'an id that names no record');
INSERT INTO clients(id, organization_id, name, slug, status) VALUES (pg_temp.i('late'), pg_temp.i('org_b'), 'Late', 'wro-late', 'active');
SELECT is(public.workflow_input_organizations_v1(jsonb_build_object('id', pg_temp.i('late'))), '{}', 'the same step keeps the answer for the same input');
SELECT is(public.workflow_input_organizations_v1(jsonb_build_object('id', pg_temp.i('late'), 'poll', 2)), ARRAY[pg_temp.i('org_b')], 'but looks again when the input changes');
SELECT set_config('app.workflow_run_step_id', 'step two', true);
SELECT is(public.workflow_input_organizations_v1(jsonb_build_object('id', pg_temp.i('late'))), ARRAY[pg_temp.i('org_b')], 'and the next step looks again');

-- 11. The lookup covers the tables that steps use ---------------------------------------------------------------------
SELECT is((SELECT string_agg(DISTINCT c.relname, ' ' ORDER BY c.relname)
  FROM pg_class c
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped
  JOIN pg_attribute i ON i.attrelid = c.oid AND i.attname = 'id' AND i.atttypid = 'uuid'::regtype
  JOIN pg_proc p ON p.pronamespace = 'workflow_handlers'::regnamespace AND p.prosrc ~* ('\m(FROM|JOIN|UPDATE)\s+(ONLY\s+)?(public\.)?' || c.relname || '\M')
 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
   -- Lists of values, which steps read by key and never by an id from the input.
   AND c.relname NOT IN ('lookup_definitions', 'lookup_values')
   AND (SELECT prosrc FROM pg_proc WHERE oid = 'public.workflow_input_organizations_v1(jsonb)'::regprocedure) !~ ('FROM public\.' || c.relname || ' ')),
  NULL, 'every table of an organization that a step reads is in the lookup');
SELECT ok(NOT has_function_privilege(role, fn, 'EXECUTE'), role || ' cannot call ' || fn)
  FROM unnest(ARRAY['anon', 'authenticated']) role, unnest(ARRAY['public.workflow_input_organizations_v1(jsonb)', 'public.workflow_document_ids_v1(public.workflow_runs)']) fn;

SELECT * FROM finish();
ROLLBACK;
