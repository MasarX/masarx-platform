-- pgTAP: a workflow run keeps its organization, and its steps load a record only from it. Tenant A names tenant B, and a task, a message, a
-- shipment and a finished task of tenant B. Every refusal is paired with the same call on A's own data.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(101);

CREATE TEMP TABLE wso(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO wso(key) SELECT unnest(ARRAY['org_a', 'org_b', 'ops_a', 'ops_b', 'tpl_a', 'step_a', 'tpl_client', 'tpl_sender', 'tpl_open', 'mapping_a', 'mapping_b', 'client_a', 'client_b', 'sender_a', 'sender_b', 'shipment_a', 'shipment_b', 'task_a', 'task_b', 'recipient_a', 'recipient_b', 'staff', 'stranger']);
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
  BEGIN
    v_run := public.start_workflow_run(pg_temp.i('tpl_a'), jsonb_build_object('organization_id', pg_temp.i('org_a')) || p_context);
  EXCEPTION WHEN insufficient_privilege THEN
    RETURN jsonb_build_object('org', pg_temp.i('org_a'), 'status', 'not started', 'reason', SQLERRM);
  END;
  PERFORM public.progress_workflow_run(v_run);
  RETURN (SELECT jsonb_build_object('run', id, 'org', context->>'organization_id', 'status', workflow_status, 'reason', failure_reason,
    'note', context->>'note') FROM public.workflow_runs WHERE id = v_run);
END;
$$;
CREATE TEMP TABLE wso_result(key text, r jsonb);
-- The result of a step ------------------------------------------------------------------------------------------------
CREATE FUNCTION pg_temp.after_patch(p_defaults jsonb, p_context jsonb DEFAULT '{}') RETURNS text LANGUAGE sql AS $$
  SELECT COALESCE(r->>'reason', 'went on') || CASE WHEN lower(r->>'org') = pg_temp.i('org_a')::text THEN '' ELSE ', moved' END
    FROM pg_temp.run_with_step('context_set_defaults', jsonb_build_object('mode', 'overwrite', 'defaults', p_defaults), p_context) r;
$$;
SELECT is(pg_temp.after_patch(jsonb_build_object('organization_id', pg_temp.i('org_b'))), 'workflow_run_organization_mismatch', 'a step cannot move the run to another organization');
SELECT is(pg_temp.after_patch(jsonb_build_object('organization_id', value)), 'workflow_run_organization_mismatch', 'a step cannot clear the organization: ' || value::text) FROM (VALUES ('null'::jsonb), ('""')) v(value);
SELECT is(pg_temp.after_patch(jsonb_build_object('organization_id', upper(pg_temp.i('org_a')::text))), 'went on', 'a step can repeat it in capitals');
SELECT is(pg_temp.after_patch('{"note":"x"}'), 'went on', 'a step can leave it out');
SELECT is(pg_temp.after_patch('{"note":"x"}', jsonb_build_object('label_print', jsonb_build_object('organization_id', value))),
  CASE o WHEN 'a' THEN 'went on' ELSE 'workflow_run_organization_mismatch' END, 'the label state names organization ' || o)
  FROM (VALUES ('a', upper(pg_temp.i('org_a')::text)), ('b', pg_temp.i('org_b')::text)) v(o, value);

INSERT INTO clients(id, organization_id, name, slug, status)
SELECT pg_temp.i('client_' || o), pg_temp.i('org_' || o), 'Client ' || o, 'wso-' || pg_temp.i('client_' || o), 'active' FROM unnest(ARRAY['a', 'b']) o;
SELECT is(pg_temp.after_patch(jsonb_build_object('client_id', pg_temp.i('client_' || o))), CASE o WHEN 'a' THEN 'went on' ELSE 'workflow_run_organization_mismatch' END, 'a step names a client of ' || o) FROM unnest(ARRAY['a', 'b']) o;
SELECT is(pg_temp.after_patch(jsonb_build_object('label_print', jsonb_build_object('organization_id', pad || pg_temp.i('org_' || o)))),
  CASE o WHEN 'a' THEN 'went on' ELSE 'workflow_run_organization_mismatch' END, 'a step writes the label state for ' || o || CASE pad WHEN '' THEN '' ELSE ', with a space' END) FROM unnest(ARRAY['a', 'b']) o, unnest(ARRAY['', ' ']) pad;
SELECT is(pg_temp.after_patch(jsonb_build_object('organization_id', ' ' || pg_temp.i('org_b'))), 'workflow_run_organization_mismatch', 'a space does not hide another organization');
SELECT is(pg_temp.after_patch('{"client_id":"ERP-12"}'), 'went on', 'the client id of another system passes');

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
SELECT is((SELECT count(*)::int FROM workflow_handlers.resolve_shipment_target_v1(jsonb_build_object('payload', payload))), 0, 'the payload does not choose the organization: ' || how)
  FROM (VALUES ('its own field', jsonb_build_object('organization_id', pg_temp.i('org_b'), 'shipment_id', pg_temp.i('shipment_b'))),
    ('the shipment in it', jsonb_build_object('shipment', jsonb_build_object('organization_id', pg_temp.i('org_b'), 'id', pg_temp.i('shipment_b'))))) v(how, payload);
SELECT is(pg_temp.found(NULL, 'a', how), 0, 'a step without an organization finds no shipment by ' || how) FROM unnest(ARRAY['id', 'tracking number']) how;
INSERT INTO wso_result SELECT 'delete_' || o, pg_temp.run_with_step('shipment_delete', '{}', jsonb_build_object('payload', jsonb_build_object('shipment_id', pg_temp.i('shipment_' || o)))) FROM unnest(ARRAY['a', 'b']) o;
SELECT is((SELECT status FROM shipments WHERE id = pg_temp.i('shipment_b')), 'pending', 'a run does not delete a shipment of another organization');
SELECT is(r->>'reason', 'shipment_not_found', 'and does not find it') FROM wso_result WHERE key = 'delete_b';
SELECT isnt(r->>'reason', 'shipment_not_found', 'a run finds its own shipment') FROM wso_result WHERE key = 'delete_a';
INSERT INTO tasks(id, organization_id, task_type_id, status, priority)
SELECT pg_temp.i('task_' || o), pg_temp.i('org_' || o), tt.id, 'completed', 50 FROM unnest(ARRAY['a', 'b']) o JOIN task_types tt ON tt.organization_id = pg_temp.i('org_' || o) AND tt.key = 'wso_task';
INSERT INTO wso_result SELECT 'task_' || o, pg_temp.run_with_step('task_completion_effects', '{}', jsonb_build_object('payload',
  jsonb_build_object('task_id', pg_temp.i('task_' || o), 'task_event_id', gen_random_uuid()))) FROM unnest(ARRAY['a', 'b']) o;
SELECT is(r->>'reason', 'task_completion_effects: task is outside the workflow run scope', 'a run does not finish a task of another organization') FROM wso_result WHERE key = 'task_b';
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
SELECT is(public.resolve_workflow_context_org_id(jsonb_build_object('client_id', pg_temp.i('client_b')), pg_temp.i(tpl)), CASE tpl WHEN 'tpl_open' THEN pg_temp.i('org_b') ELSE pg_temp.i('org_a') END,
  'the template comes before a client in the context: ' || tpl) FROM unnest(ARRAY['tpl_a', 'tpl_client', 'tpl_open']) tpl;
SELECT is(public.resolve_workflow_context_org_id(jsonb_build_object('organization_id', pg_temp.i('org_b')), pg_temp.i('tpl_client')), pg_temp.i('org_b'),
  'the organization in the context still comes first');

-- A run without an organization ----------------------------------------------------------------------------------------
INSERT INTO workflow_template_steps(id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled)
SELECT gen_random_uuid(), pg_temp.i(tpl), 1, 'context_set_defaults', 'success', 'context_set_defaults', 'v1', true FROM unnest(ARRAY['tpl_client', 'tpl_open']) tpl;
CREATE FUNCTION pg_temp.open_run(p_template text, p_context jsonb, p_org text, p_defaults jsonb DEFAULT '{}') RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_run uuid;
BEGIN
  UPDATE public.workflow_template_steps SET metadata = jsonb_build_object('mode', 'overwrite', 'defaults',
    jsonb_strip_nulls(jsonb_build_object('note', 'x', 'organization_id', pg_temp.i(p_org))) || p_defaults) WHERE workflow_template_id = pg_temp.i(p_template);
  BEGIN
    v_run := public.start_workflow_run(pg_temp.i(p_template), p_context);
  EXCEPTION WHEN insufficient_privilege THEN
    RETURN SQLERRM;
  END;
  PERFORM public.progress_workflow_run(v_run);
  RETURN (SELECT COALESCE(failure_reason, (SELECT w.key FROM wso w WHERE w.id::text = context->>'organization_id'), 'went on') FROM public.workflow_runs WHERE id = v_run);
END;
$$;
SELECT is(pg_temp.open_run('tpl_client', '{}', NULL), 'org_a', 'a run of a client template gets the organization of the template');
SELECT is(pg_temp.open_run('tpl_client', '{}', 'org_a'), 'org_a', 'and a step can name the organization of the template');
SELECT is(pg_temp.open_run('tpl_client', '{}', 'org_b'), 'workflow_run_organization_mismatch', 'but no other');
SELECT is(pg_temp.open_run('tpl_client', jsonb_build_object('client_id', pg_temp.i('client_b')), 'org_b'), 'workflow_run_organization_mismatch', 'not even when the context names a client of the other');
SELECT is(pg_temp.open_run('tpl_open', jsonb_build_object('client_id', pg_temp.i('client_a')), NULL), 'org_a', 'a run of a shared template gets the organization of its client');
SELECT is(pg_temp.open_run('tpl_open', jsonb_build_object('client_id', pg_temp.i('client_a')), 'org_a'), 'org_a', 'and a step can name the organization of the client');
SELECT is(pg_temp.open_run('tpl_open', jsonb_build_object('client_id', pg_temp.i('client_a')), 'org_b'), 'workflow_run_organization_mismatch', 'but no other');
SELECT is(pg_temp.open_run('tpl_open', '{}', 'org_b'), 'workflow_run_organization_mismatch', 'a step cannot choose an organization for a run that has none');

SELECT alike(pg_temp.open_run('tpl_open', '{}', NULL), 'record_workflow_decision: unable to resolve organization_id%', 'the engine still ends a run without one at its first decision');
SELECT is(pg_temp.open_run('tpl_open', '{}', NULL, defaults), 'workflow_run_organization_mismatch', 'and no step gives it one: ' || what)
  FROM (VALUES ('a client', jsonb_build_object('client_id', pg_temp.i('client_b'))), ('the label state', jsonb_build_object('label_print', jsonb_build_object('organization_id', pg_temp.i('org_b'))))) v(what, defaults);
SELECT is(pg_temp.open_run('tpl_open', jsonb_build_object('label_print', jsonb_build_object('organization_id', pg_temp.i('org_b'))), NULL), 'workflow_run_organization_mismatch', 'nor does the label state at the start');
SELECT is(pg_temp.open_run('tpl_open', jsonb_build_object('organization_id', '00000000-0000-0000-0000-000000000000', 'client_id', pg_temp.i('client_b')), NULL),
  'went on', 'a run of the platform can be about a client');

-- A run from before the rule, as it is stored at deploy ------------------------------------------------------------------
CREATE FUNCTION pg_temp.earlier_run(p_template text, p_context jsonb, p_org text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_run uuid;
BEGIN
  UPDATE public.workflow_template_steps SET metadata = jsonb_build_object('mode', 'overwrite', 'defaults',
    jsonb_strip_nulls(jsonb_build_object('note', 'x', 'organization_id', pg_temp.i(p_org)))) WHERE workflow_template_id = pg_temp.i(p_template);
  -- Writes the row without the rule, as an earlier release did.
  v_run := public.start_workflow_run(pg_temp.i(p_template), p_context || jsonb_build_object('idempotency_key', gen_random_uuid()));
  SET LOCAL session_replication_role = replica;
  UPDATE public.workflow_runs SET context = context - 'organization_id' WHERE id = v_run;
  SET LOCAL session_replication_role = origin;
  PERFORM public.progress_workflow_run(v_run);
  RETURN (SELECT COALESCE(failure_reason, (SELECT w.key FROM wso w WHERE w.id::text = context->>'organization_id'), 'went on') FROM public.workflow_runs WHERE id = v_run);
END;
$$;
SELECT is(pg_temp.earlier_run('tpl_client', '{}', org), result, 'an earlier run of a client template, when a step names ' || COALESCE(org, 'nothing'))
  FROM (VALUES (NULL, 'went on'), ('org_a', 'org_a'), ('org_b', 'workflow_run_organization_mismatch')) v(org, result);

-- Who can start a run ------------------------------------------------------------------------------------------------------
-- The Data API shows only the schema api. There, every start sets the organization after the context that the tenant wrote.
SELECT is(to_regprocedure('api.start_workflow_run(uuid,jsonb)'), NULL, 'the Data API has no function that starts a run with a free context');
CREATE FUNCTION pg_temp.as_tenant(p_call text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_result text;
BEGIN
  PERFORM pg_temp.act('ops_a');
  SET LOCAL ROLE authenticated;
  BEGIN
    EXECUTE p_call INTO v_result;
  EXCEPTION WHEN insufficient_privilege THEN
    v_result := SQLERRM;
  END;
  RESET ROLE;
  PERFORM pg_temp.act(NULL);
  RETURN COALESCE((SELECT w.key FROM public.workflow_runs r JOIN wso w ON w.id::text = r.context->>'organization_id' WHERE r.id::text = v_result), v_result);
END;
$$;
SELECT is(pg_temp.as_tenant(format('SELECT public.start_workflow_run(%L, %L)', pg_temp.i('tpl_open'), context)), result, 'a tenant that calls the function itself ' || what)
  FROM (VALUES ('{}'::jsonb, 'new row violates row-level security policy for table "workflow_runs"', 'cannot write a run'),
    (jsonb_build_object('organization_id', pg_temp.i('org_b')), 'workflow_run_organization_mismatch', 'cannot name another organization')) v(context, result, what);
SELECT is(pg_temp.as_tenant(format($q$SELECT api.ui_start_workflow_run_v1(%L, %L)->>'workflow_run_id'$q$, pg_temp.i('tpl_open'), jsonb_build_object('organization_id', pg_temp.i('org_b')))),
  'org_a', 'a run that a tenant starts is its own');
SELECT is(pg_temp.as_tenant(format($q$SELECT api.ui_run_workflow_schedule_trigger_v1((api.ui_create_workflow_schedule_trigger_v1(%L, %L, %L, false, NULL)->>'workflow_schedule_trigger_id')::uuid)->>'workflow_run_id'$q$,
  pg_temp.i('tpl_a'), '{"type":"interval","interval_seconds":3600}', jsonb_build_object('organization_id', named))), 'org_a', 'so is a run of its schedule, which names ' || how)
  FROM (VALUES (pg_temp.i('org_b')::text, 'another'), ('', 'an empty one'), (NULL, 'none')) v(named, how);
CREATE FUNCTION pg_temp.child_of(p_named text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_parent text := pg_temp.run_with_step('start_workflow', jsonb_build_object('child_workflow_template_id', pg_temp.i('tpl_open'),
  'context_patch', jsonb_build_object('organization_id', p_named, 'idempotency_key', gen_random_uuid())))->>'run';
BEGIN
  RETURN (SELECT w.key FROM public.workflow_runs r JOIN wso w ON w.id::text = r.context->>'organization_id' WHERE r.metadata->>'started_by_run_id' = v_parent);
END;
$$;
SELECT is(pg_temp.child_of(named), 'org_a', 'and a child run, whose settings name ' || how)
  FROM (VALUES (pg_temp.i('org_b')::text, 'another'), ('', 'an empty one'), (NULL, 'none')) v(named, how);
CREATE FUNCTION pg_temp.by_trigger(p_patch jsonb) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_trigger uuid; v_source uuid; v_result text;
BEGIN
  PERFORM pg_temp.act('ops_a');
  SET LOCAL ROLE authenticated;
  v_trigger := (api.ui_create_workflow_run_trigger_v1(pg_temp.i('tpl_a'), pg_temp.i('tpl_open'), ARRAY['completed'], p_patch, true, NULL)->>'workflow_run_trigger_id')::uuid;
  RESET ROLE;
  PERFORM pg_temp.act(NULL);
  UPDATE public.workflow_run_triggers SET created_at = now() - interval '1 hour' WHERE id = v_trigger;
  v_source := public.start_workflow_run(pg_temp.i('tpl_a'), jsonb_build_object('organization_id', pg_temp.i('org_a'), 'idempotency_key', gen_random_uuid()));
  UPDATE public.workflow_runs SET workflow_status = 'completed', completed_at = now() WHERE id = v_source;
  UPDATE public.cron_config SET last_run_at = NULL WHERE worker_name = 'workflow_run_triggers_worker';
  PERFORM public.run_workflow_run_triggers_worker();
  SELECT COALESCE((SELECT w.key FROM wso w WHERE w.id::text = r.context->>'organization_id'), f.last_error, f.fire_status) INTO v_result
    FROM public.workflow_trigger_fires f LEFT JOIN public.workflow_runs r ON r.id = f.target_workflow_run_id WHERE f.workflow_run_trigger_id = v_trigger AND f.source_workflow_run_id = v_source;
  DELETE FROM public.workflow_trigger_fires WHERE workflow_run_trigger_id = v_trigger;
  DELETE FROM public.workflow_run_triggers WHERE id = v_trigger;
  RETURN v_result;
END;
$$;
SELECT is(pg_temp.by_trigger(patch), result, 'a run trigger that names ' || what)
  FROM (VALUES (jsonb_build_object('organization_id', pg_temp.i('org_b')), 'org_a', 'another organization starts its own'), ('{"organization_id":""}', 'org_a', 'an empty one starts its own'), ('{}', 'org_a', 'none starts its own'),
    (jsonb_build_object('client_id', pg_temp.i('client_b')), 'workflow_run_organization_mismatch', 'a client of another one starts nothing')) v(patch, result, what);
-- Functions that run with the rights of their owner still start a run only for the caller.
CREATE FUNCTION pg_temp.started_by(p_user text, p_org text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_run uuid;
BEGIN
  PERFORM pg_temp.act(p_user);
  BEGIN
    v_run := public.start_workflow_run(pg_temp.i('tpl_open'), jsonb_strip_nulls(jsonb_build_object('organization_id', COALESCE(pg_temp.i(p_org)::text, p_org), 'idempotency_key', gen_random_uuid())));
  EXCEPTION WHEN insufficient_privilege THEN
    PERFORM pg_temp.act(NULL);
    RETURN SQLERRM;
  END;
  PERFORM pg_temp.act(NULL);
  RETURN (SELECT COALESCE((SELECT w.key FROM wso w WHERE w.id::text = context->>'organization_id'), context->>'organization_id', 'none') FROM public.workflow_runs WHERE id = v_run);
END;
$$;
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
VALUES (pg_temp.i('staff'), '00000000-0000-0000-0000-000000000000', 'staff-' || pg_temp.i('staff') || '@example.test', 'Staff', 'ops_admin', 'active', 'platform');
SELECT is(pg_temp.started_by(who, org), result, COALESCE(who, 'a worker') || ' starts a run for ' || COALESCE(org, 'nobody'))
  FROM (VALUES ('ops_a', NULL, 'org_a'), ('ops_a', 'org_a', 'org_a'), ('ops_a', 'org_b', 'workflow_run_organization_mismatch'),
    ('ops_a', '00000000-0000-0000-0000-000000000000', 'workflow_run_organization_mismatch'), ('staff', '00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000000'),
    ('stranger', '00000000-0000-0000-0000-000000000000', 'workflow_run_organization_mismatch'), ('ops_a', 'no uuid', 'workflow_run_organization_mismatch'),
    ('stranger', NULL, 'workflow_run_organization_mismatch'), ('staff', 'org_b', 'org_b'), (NULL, 'org_b', 'org_b'), (NULL, NULL, 'none')) v(who, org, result);
-- An Edge Function calls with its name as the subject, which is no user id.
CREATE FUNCTION pg_temp.started_by_edge(p_org text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_run uuid;
BEGIN
  PERFORM set_config('request.jwt.claims', '{"role":"service_role","sub":"edge-function"}', true), set_config('request.jwt.claim.sub', '', true);
  v_run := public.start_workflow_run(pg_temp.i('tpl_open'), jsonb_strip_nulls(jsonb_build_object('organization_id', pg_temp.i(p_org), 'idempotency_key', gen_random_uuid())));
  UPDATE public.workflow_runs SET context = context || jsonb_build_object('client_id', pg_temp.i('client_b')) WHERE id = v_run AND p_org = 'org_b';
  PERFORM pg_temp.act(NULL);
  RETURN (SELECT COALESCE((SELECT w.key FROM wso w WHERE w.id::text = context->>'organization_id'), 'none') FROM public.workflow_runs WHERE id = v_run);
END;
$$;
SELECT is(pg_temp.started_by_edge(org), COALESCE(org, 'none'), 'an Edge Function starts a run for ' || COALESCE(org, 'nobody')) FROM unnest(ARRAY['org_b', NULL]) org;
-- A caller with the role of a user is a user, also without a valid user id.
CREATE FUNCTION pg_temp.started_with(p_claims text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', p_claims, true), set_config('request.jwt.claim.sub', '', true), set_config('request.jwt.claim.role', '', true);
  PERFORM public.start_workflow_run(pg_temp.i('tpl_open'), jsonb_build_object('organization_id', pg_temp.i('org_b'), 'idempotency_key', gen_random_uuid()));
  PERFORM pg_temp.act(NULL);
  RETURN 'started';
EXCEPTION WHEN insufficient_privilege THEN
  PERFORM pg_temp.act(NULL);
  RETURN SQLERRM;
END;
$$;
SELECT is(pg_temp.started_with(claims), 'workflow_run_organization_mismatch', 'nobody starts a run with ' || claims) FROM unnest(ARRAY['{"role":"anon"}', '{"role":"authenticated"}', '{"role":"authenticated","sub":"edge-function"}']) claims;

-- How the organization is stored -----------------------------------------------------------------------------------------
CREATE FUNCTION pg_temp.direct_run(p_context jsonb) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_run uuid := gen_random_uuid();
BEGIN
  PERFORM set_config('app.workflow_run_id', v_run::text, true);
  INSERT INTO public.workflow_runs(id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
  VALUES (v_run, pg_temp.i('tpl_a'), 1, 'test', 'pending', p_context);
  RETURN v_run;
END;
$$;
CREATE TEMP TABLE wso_stored AS
SELECT 'one notation' AS how, public.start_workflow_run(pg_temp.i('tpl_open'), jsonb_build_object('organization_id', ' ' || upper(pg_temp.i('org_a')::text))) AS id
UNION ALL SELECT 'a context that was ' || c::text, pg_temp.direct_run(c) FROM unnest(ARRAY['[]', 'null', '7']::jsonb[]) c;
SELECT is(r.context, jsonb_build_object('organization_id', pg_temp.i('org_a')), 'the organization is stored in ' || how) FROM wso_stored t JOIN workflow_runs r USING (id);
CREATE TEMP TABLE wso_open AS SELECT public.start_workflow_run(pg_temp.i('tpl_open'), jsonb_build_object('idempotency_key', gen_random_uuid())) AS id;
SELECT throws_ok(format('UPDATE public.workflow_runs SET workflow_template_id = %L WHERE id = %L', pg_temp.i('tpl_a'), id), '42501', 'workflow_run_organization_mismatch', 'another template does not give a run an organization') FROM wso_open;

SELECT ok(NOT has_function_privilege(role, 'public.workflow_runs_keep_organization_v1()', 'EXECUTE'), role || ' cannot call the rule') FROM unnest(ARRAY['anon', 'authenticated']) role;

SELECT * FROM finish();
ROLLBACK;
