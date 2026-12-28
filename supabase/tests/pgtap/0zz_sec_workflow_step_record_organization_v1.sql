-- pgTAP: a workflow run keeps its organization, and its steps load a record only from it. Tenant A names tenant B, and a task, a message, a
-- shipment and a finished task of tenant B. Every refusal is paired with the same call on A's own data.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(44);

CREATE TEMP TABLE wso(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO wso(key) SELECT unnest(ARRAY['org_a', 'org_b', 'ops_a', 'ops_b', 'tpl_a', 'step_a', 'tpl_client', 'tpl_sender', 'tpl_open', 'mapping_a', 'mapping_b', 'client_a', 'client_b', 'sender_a', 'sender_b', 'shipment_a', 'shipment_b', 'task_a', 'task_b', 'recipient_a', 'recipient_b']);
GRANT SELECT ON wso TO authenticated;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM wso WHERE key = $1 $$;
CREATE FUNCTION pg_temp.act(p_key text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', pg_temp.i(p_key),
           'role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END))::text, true),
         set_config('request.jwt.claim.sub', COALESCE(pg_temp.i(p_key)::text, ''), true),
         set_config('request.jwt.claim.role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END, true);
$$;

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations(id, name, slug) SELECT id, 'Step ' || key, 'wso-' || id FROM wso WHERE key LIKE 'org\__';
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
INSERT INTO workflow_templates(id, name, version, status, scope_type, scope_id)
VALUES (pg_temp.i('tpl_a'), 'wso steps', 1, 'active', 'tenant', pg_temp.i('org_a'));
INSERT INTO workflow_template_steps(id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled, metadata)
VALUES (pg_temp.i('step_a'), pg_temp.i('tpl_a'), 1, 'context_set_defaults', 'success', 'context_set_defaults', 'v1', true, '{}');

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
  v_run := public.start_workflow_run(pg_temp.i('tpl_a'), jsonb_build_object('organization_id', pg_temp.i('org_a')) || p_context);
  PERFORM public.progress_workflow_run(v_run);
  RETURN (SELECT jsonb_build_object('org', context->>'organization_id', 'status', workflow_status, 'reason', failure_reason,
    'note', context->>'note') FROM public.workflow_runs WHERE id = v_run);
END;
$$;
CREATE TEMP TABLE wso_result(key text, r jsonb);
-- The result of a step ------------------------------------------------------------------------------------------------
CREATE FUNCTION pg_temp.after_patch(p_defaults jsonb, p_context jsonb DEFAULT '{}') RETURNS text LANGUAGE sql AS $$
  SELECT COALESCE(r->>'reason', 'went on') || CASE WHEN lower(r->>'org') = pg_temp.i('org_a')::text THEN '' ELSE ', moved' END
    FROM pg_temp.run_with_step('context_set_defaults', jsonb_build_object('mode', 'overwrite', 'defaults', p_defaults), p_context) r;
$$;
SELECT is(pg_temp.after_patch(jsonb_build_object('organization_id', pg_temp.i('org_b'))), 'workflow_run_reference_outside_organization: the step names a record of another organization', 'a step cannot move the run to another organization');
SELECT is(pg_temp.after_patch(jsonb_build_object('organization_id', value)), 'workflow_run_organization_mismatch', 'a step cannot clear the organization: ' || value::text) FROM (VALUES ('null'::jsonb), ('""')) v(value);
SELECT is(pg_temp.after_patch(jsonb_build_object('organization_id', upper(pg_temp.i('org_a')::text))), 'went on', 'a step can repeat it in capitals');
SELECT is(pg_temp.after_patch('{"note":"x"}'), 'went on', 'a step can leave it out');
SELECT is(pg_temp.after_patch('{"note":"x"}', jsonb_build_object('label_print', jsonb_build_object('organization_id', value))),
  CASE o WHEN 'a' THEN 'went on' ELSE 'workflow_run_organization_mismatch' END, 'the label state names organization ' || o)
  FROM (VALUES ('a', upper(pg_temp.i('org_a')::text)), ('b', pg_temp.i('org_b')::text)) v(o, value);

-- A task for another organization ---------------------------------------------------------------------------------
INSERT INTO task_types(organization_id, key, name)
SELECT pg_temp.i('org_' || o), 'wso_task', 'Run task' FROM unnest(ARRAY['a', 'b']) o;
SELECT pg_temp.run_with_step('task_enqueue_dynamic', '{}', jsonb_build_object('binding_payload', jsonb_build_object('task',
  jsonb_build_object('task_type_key', 'wso_task', 'organization_id', pg_temp.i('org_' || o))))) FROM unnest(ARRAY['b', 'a']) o;
SELECT is((SELECT count(*)::int FROM tasks t JOIN task_types tt ON tt.id = t.task_type_id WHERE tt.key = 'wso_task' AND t.organization_id = pg_temp.i('org_b')),
  0, 'a run does not give a task to another organization');
SELECT is((SELECT count(*)::int FROM tasks t JOIN task_types tt ON tt.id = t.task_type_id WHERE tt.key = 'wso_task' AND t.organization_id = pg_temp.i('org_a')),
  1, 'a run gives a task to its own organization');

SELECT pg_temp.run_with_step('task_enqueue_dynamic', '{}', jsonb_build_object('binding_payload', jsonb_build_object('task',
  jsonb_build_object('task_type_key', 'wso_task', 'idempotency_key', 'wso-context', 'context', jsonb_build_object('organization_id', gen_random_uuid(), 'note', 'kept')))));
SELECT is((SELECT string_agg(CASE organization_id WHEN pg_temp.i('org_a') THEN 'own' ELSE 'other' END, ',') FROM tasks WHERE idempotency_key = 'wso-context'),
  'own', 'the context of a task does not choose its organization');

-- A message to another organization's customer ---------------------------------------------------------------------------
INSERT INTO clients(id, organization_id, name, slug, status)
SELECT pg_temp.i('client_' || o), pg_temp.i('org_' || o), 'Client ' || o, 'wso-' || pg_temp.i('client_' || o), 'active' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO recipients(id, organization_id, client_id, name, phone_number, email)
SELECT pg_temp.i('recipient_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 'Recipient ' || o, '+966500000000',
  'recipient-' || o || '@example.test' FROM unnest(ARRAY['a', 'b']) o;
CREATE FUNCTION pg_temp.messages(p_recipient text, p_org text) RETURNS int LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.run_with_step('recipient_notification_dynamic', '{}', jsonb_build_object('binding_payload', jsonb_build_object('notification',
    jsonb_strip_nulls(jsonb_build_object('recipient_id', pg_temp.i(p_recipient), 'organization_id', pg_temp.i(p_org), 'channel', 'email', 'message', 'Hello')))));
  RETURN (SELECT count(*) FROM public.outbound_calls WHERE target_type = 'recipient' AND target_id = pg_temp.i(p_recipient));
END;
$$;
SELECT is(pg_temp.messages('recipient_b', 'org_b'), 0, 'a run does not write to a recipient in the name of another organization');
SELECT is(pg_temp.messages('recipient_b', NULL), 0, 'nor in the name of its own');
SELECT is(pg_temp.messages('recipient_a', NULL), 1, 'a run writes to a recipient of its own organization');

-- A shipment or a task of another organization ------------------------------------------------------------------------
INSERT INTO senders(id, client_id, name, status)
SELECT pg_temp.i('sender_' || o), pg_temp.i('client_' || o), 'Sender ' || o, 'active' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO shipments(id, organization_id, client_id, sender_id, service_type, tracking_number, status)
SELECT pg_temp.i('shipment_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), pg_temp.i('sender_' || o), 'delivery', 'WSO' || upper(o) || left(pg_temp.i('shipment_' || o)::text, 8), 'pending'
  FROM unnest(ARRAY['a', 'b']) o;
UPDATE shipments SET client_reference_number = 'CR-1' WHERE id IN (pg_temp.i('shipment_a'), pg_temp.i('shipment_b'));
INSERT INTO shipment_reference_numbers(organization_id, client_id, shipment_id, reference_type, reference_value, source_type)
SELECT organization_id, client_id, id, 'carrier_reference_number', 'CARRIER-1', 'api' FROM shipments WHERE id IN (pg_temp.i('shipment_a'), pg_temp.i('shipment_b'));
CREATE FUNCTION pg_temp.found(p_org text, p_key text, p_how text) RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.shipments s, workflow_handlers.resolve_shipment_target_v1(jsonb_strip_nulls(jsonb_build_object('organization_id', pg_temp.i(p_org), 'payload',
    CASE p_how WHEN 'id' THEN jsonb_build_object('shipment_id', s.id) WHEN 'tracking number' THEN jsonb_build_object('client_id', s.client_id, 'tracking_number', s.tracking_number)
      WHEN 'client reference' THEN jsonb_build_object('client_id', s.client_id, 'client_reference_number', 'cr-1')
      ELSE jsonb_build_object('client_id', s.client_id, 'carrier_reference_number', 'carrier-1') END))) t
   WHERE s.id = pg_temp.i('shipment_' || p_key) AND t.shipment_id = s.id;
$$;
SELECT is(pg_temp.found('org_a', o, how), CASE o WHEN 'a' THEN 1 ELSE 0 END, 'a step of A looks for the shipment of ' || o || ' by ' || how)
  FROM unnest(ARRAY['a', 'b']) o, unnest(ARRAY['id', 'tracking number', 'client reference', 'carrier reference']) how;
SELECT is(pg_temp.found(NULL, 'a', how), 0, 'a step without an organization finds no shipment by ' || how) FROM unnest(ARRAY['id', 'tracking number']) how;
INSERT INTO wso_result SELECT 'delete_' || o, pg_temp.run_with_step('shipment_delete', '{}', jsonb_build_object('payload', jsonb_build_object('shipment_id', pg_temp.i('shipment_' || o)))) FROM unnest(ARRAY['a', 'b']) o;
SELECT is((SELECT status FROM shipments WHERE id = pg_temp.i('shipment_b')), 'pending', 'a run does not delete a shipment of another organization');
SELECT is(r->>'reason', 'shipment_not_found', 'and does not find it') FROM wso_result WHERE key = 'delete_b';
SELECT isnt(r->>'reason', 'shipment_not_found', 'a run finds its own shipment') FROM wso_result WHERE key = 'delete_a';
INSERT INTO tasks(id, organization_id, task_type_id, status, priority)
SELECT pg_temp.i('task_' || o), pg_temp.i('org_' || o), tt.id, 'completed', 50 FROM unnest(ARRAY['a', 'b']) o JOIN task_types tt ON tt.organization_id = pg_temp.i('org_' || o) AND tt.key = 'wso_task';
INSERT INTO wso_result SELECT 'task_' || o, pg_temp.run_with_step('task_completion_effects', '{}', jsonb_build_object('payload',
  jsonb_build_object('task_id', pg_temp.i('task_' || o), 'task_event_id', gen_random_uuid()))) FROM unnest(ARRAY['a', 'b']) o;
SELECT is(r->>'reason', 'workflow_run_reference_outside_organization: the step names a record of another organization', 'a run does not finish a task of another organization') FROM wso_result WHERE key = 'task_b';
SELECT throws_ok(format('SELECT * FROM public.workflow_run_steps s JOIN public.workflow_runs w ON w.id = s.workflow_run_id, workflow_handlers.execute_task_completion_effects_v1(s, w) WHERE w.context #>> ''{payload,task_id}'' = %L', pg_temp.i('task_b')),
  '42501', 'task_completion_effects: task is outside the workflow run scope', 'nor does the handler itself');
SELECT isnt(r->>'reason', 'task_completion_effects: task is outside the workflow run scope', 'a run finishes a task of its own organization') FROM wso_result WHERE key = 'task_a';


-- A template of a client or a sender ------------------------------------------------------------------------------------
INSERT INTO workflow_templates(id, name, version, status, scope_type, scope_id) VALUES
  (pg_temp.i('tpl_client'), 'wso client', 1, 'active', 'client', pg_temp.i('client_a')),
  (pg_temp.i('tpl_sender'), 'wso sender', 1, 'active', 'sender', pg_temp.i('sender_a')),
  (pg_temp.i('tpl_open'), 'wso open', 1, 'active', 'global', NULL);
SELECT is(public.resolve_workflow_context_org_id('{}', pg_temp.i(tpl)), CASE tpl WHEN 'tpl_open' THEN NULL ELSE pg_temp.i('org_a') END, 'the organization of ' || tpl)
  FROM unnest(ARRAY['tpl_a', 'tpl_client', 'tpl_sender', 'tpl_open']) tpl;
INSERT INTO mapping_configs(id, organization_id, mapping_type, mapping_key, mapping_config)
SELECT pg_temp.i('mapping_' || o), pg_temp.i('org_' || o), 'webhook_response', 'wso-' || o, '{}' FROM unnest(ARRAY['a', 'b']) o;
SELECT is((SELECT string_agg(mapping_key, ',') FROM mapping_configs WHERE mapping_key LIKE 'wso-_' AND organization_id = public.resolve_workflow_context_org_id('{}', pg_temp.i(tpl))),
  'wso-a', 'so ' || tpl || ' finds the mapping of its own organization, and no other') FROM unnest(ARRAY['tpl_client', 'tpl_sender']) tpl;
SELECT is(public.resolve_workflow_context_org_id(jsonb_build_object('organization_id', pg_temp.i('org_b')), pg_temp.i('tpl_client')), pg_temp.i('org_b'),
  'the organization in the context still comes first');

-- A run without an organization ----------------------------------------------------------------------------------------
INSERT INTO workflow_template_steps(id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled)
SELECT gen_random_uuid(), pg_temp.i(tpl), 1, 'context_set_defaults', 'success', 'context_set_defaults', 'v1', true FROM unnest(ARRAY['tpl_client', 'tpl_open']) tpl;
CREATE FUNCTION pg_temp.open_run(p_template text, p_context jsonb, p_org text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_run uuid;
BEGIN
  UPDATE public.workflow_template_steps SET metadata = jsonb_build_object('mode', 'overwrite', 'defaults',
    jsonb_strip_nulls(jsonb_build_object('note', 'x', 'organization_id', pg_temp.i(p_org)))) WHERE workflow_template_id = pg_temp.i(p_template);
  v_run := public.start_workflow_run(pg_temp.i(p_template), p_context);
  PERFORM public.progress_workflow_run(v_run);
  RETURN (SELECT COALESCE(failure_reason, (SELECT w.key FROM wso w WHERE w.id::text = context->>'organization_id'), 'went on') FROM public.workflow_runs WHERE id = v_run);
END;
$$;
SELECT is(pg_temp.open_run('tpl_client', '{}', NULL), 'went on', 'a run of a client template goes on');
SELECT is(pg_temp.open_run('tpl_client', '{}', 'org_a'), 'org_a', 'and a step can name the organization of the template');
SELECT is(pg_temp.open_run('tpl_client', '{}', 'org_b'), 'workflow_run_reference_outside_organization: the step names a record of another organization', 'but no other');
SELECT is(pg_temp.open_run('tpl_client', jsonb_build_object('client_id', pg_temp.i('client_b')), 'org_b'), 'workflow_run_reference_outside_organization: the step names a record of another organization', 'not even when the context names a client of the other');
SELECT is(pg_temp.open_run('tpl_open', jsonb_build_object('client_id', pg_temp.i('client_a')), NULL), 'went on', 'a run of a shared template goes on for a client');
SELECT is(pg_temp.open_run('tpl_open', jsonb_build_object('client_id', pg_temp.i('client_a')), 'org_a'), 'org_a', 'and a step can name the organization of the client');
SELECT is(pg_temp.open_run('tpl_open', jsonb_build_object('client_id', pg_temp.i('client_a')), 'org_b'), 'workflow_run_reference_outside_organization: the step names a record of another organization', 'but no other');
SELECT is(pg_temp.open_run('tpl_open', '{}', 'org_b'), 'workflow_run_reference_outside_organization: the step names a record of another organization', 'a step cannot choose an organization for a run that has none');

SELECT * FROM finish();
ROLLBACK;
