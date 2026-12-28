-- pgTAP: a workflow does not do what the person who starts it may not do directly. The people have the shipped roles, and
-- every refusal is paired with somebody who may.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

-- A new handler belongs on the list. Without a line it needs system.write and stops at client level.
SELECT set_eq('SELECT handler_key FROM operation_handlers WHERE is_active', 'SELECT handler_key FROM workflow_step_rights_v1()', 'every active handler has one line in workflow_step_rights_v1, and no line is left over');
SELECT is_empty('SELECT handler_key FROM workflow_step_rights_v1() GROUP BY 1 HAVING count(*) > 1', 'and only one');
SELECT is_empty($$SELECT permission FROM workflow_step_rights_v1() WHERE permission IS NOT NULL EXCEPT SELECT jsonb_array_elements_text(r->'capability_keys') FROM settings, jsonb_array_elements(cached_value->'roles') r WHERE category = 'access_control_policy' AND scope_type = 'global'$$,
  'every permission on the list is one that a shipped role holds');
SELECT set_eq('SELECT handler_key FROM workflow_step_rights_v1() WHERE own_level', ARRAY['context_require', 'context_set_defaults', 'workflow_control', 'workflow_binding_noop', 'compute_webhook_ack', 'barcode_generate'],
  'a workflow of a client or sender only has steps that touch no record');

-- A step without a permission touches no record: neither its handler nor a function it calls reads or writes a table, except
-- the steps of its own run.
CREATE TEMP TABLE quiet AS SELECT r.handler_key, p.oid, regexp_replace(p.prosrc, '--[^\n]*', '', 'g') AS source FROM workflow_step_rights_v1() r JOIN operation_handlers h USING (handler_key) JOIN pg_proc p ON p.proname = h.handler_name AND p.pronamespace = 'workflow_handlers'::regnamespace WHERE r.permission IS NULL;
CREATE TEMP TABLE called AS SELECT DISTINCT q.handler_key, m[1]::name AS name FROM quiet q, regexp_matches(q.source, '\m([a-z_0-9]+)\s*\(', 'g') m;
INSERT INTO quiet SELECT c.handler_key, p.oid, regexp_replace(p.prosrc, '--[^\n]*', '', 'g') FROM called c JOIN pg_proc p ON p.proname = c.name AND p.prokind = 'f' AND p.pronamespace IN ('public'::regnamespace, 'workflow_handlers'::regnamespace);
SELECT cmp_ok((SELECT count(DISTINCT handler_key)::int FROM quiet), '=', (SELECT count(*)::int FROM workflow_step_rights_v1() WHERE permission IS NULL), 'the check below reads the handler of every step without a permission');
SELECT is_empty($$
  SELECT handler_key, oid::regproc, m[2] FROM quiet, regexp_matches(source, '\m(from|join|insert\s+into|update|delete\s+from)\s+(?:only\s+)?(?:public\.)?([a-z_0-9]+)', 'gi') m
   WHERE to_regclass('public.' || lower(m[2])) IS NOT NULL AND NOT (handler_key = 'workflow_control' AND lower(m[1]) = 'from' AND m[2] = 'workflow_run_steps')
$$, 'and none of them reads or writes a record');

CREATE TEMP TABLE f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS client, gen_random_uuid() AS other_client, gen_random_uuid() AS sender, gen_random_uuid() AS other_sender, gen_random_uuid() AS branch, gen_random_uuid() AS driver,
  gen_random_uuid() AS ops, gen_random_uuid() AS manager, gen_random_uuid() AS client_user, gen_random_uuid() AS sender_user, gen_random_uuid() AS staff, gen_random_uuid() AS batch, gen_random_uuid() AS shipment;
GRANT SELECT ON f TO authenticated;
INSERT INTO organizations (id, name, slug) SELECT org, 'Step rights', 'step-rights-' || org FROM f;
INSERT INTO clients (id, organization_id, name, slug, status) SELECT c, org, 'Client', 'step-rights-' || c, 'active' FROM f, unnest(ARRAY[client, other_client]) c;
INSERT INTO senders (id, client_id, name, brand_name, status) SELECT s.id, s.client, 'Sender', 'Sender', 'active' FROM f, LATERAL (VALUES (sender, client), (other_sender, other_client)) AS s(id, client);
INSERT INTO branches (id, organization_id, code, name) SELECT branch, org, 'sr-' || left(branch::text, 8), 'Branch' FROM f;
INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT u.id, org, u.id || '@example.invalid', u.type, u.type, 'active', u.level, u.level_id FROM f, LATERAL (VALUES (driver, 'driver', 'tenant', NULL::uuid), (ops, 'ops_admin', 'tenant', NULL), (manager, 'account_manager', 'tenant', NULL),
  (staff, 'super_admin', 'platform', NULL), (client_user, 'client_admin', 'client', client), (sender_user, 'sender_user', 'sender', sender)) AS u(id, type, level, level_id);
SET LOCAL session_replication_role = replica;
INSERT INTO settlement_batches (id, organization_id, kind, scope_type, branch_id, subject_type, subject_id, status) SELECT batch, org, 'cod', 'driver_shift', branch, 'driver', driver, 'locked' FROM f;
INSERT INTO shipments (id, organization_id, client_id, tracking_number, status, service_type) SELECT shipment, org, other_client, 'SR-' || left(shipment::text, 8), 'created', 'delivery' FROM f;
SET LOCAL session_replication_role = origin;

CREATE FUNCTION pg_temp.act(p_user UUID) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), TRUE), set_config('request.jwt.claim.role', CASE WHEN p_user IS NULL THEN 'service_role' ELSE 'authenticated' END, TRUE),
         set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', p_user, 'role', CASE WHEN p_user IS NULL THEN 'service_role' ELSE 'authenticated' END))::text, TRUE);
$$;
-- Runs a query as a signed-in person. Returns its value or why not.
CREATE FUNCTION pg_temp.as_person(p_user UUID, p_query TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_result TEXT;
BEGIN
  PERFORM pg_temp.act(p_user);
  BEGIN
    SET LOCAL ROLE authenticated;
    EXECUTE p_query INTO v_result;
  EXCEPTION WHEN OTHERS THEN
    v_result := sqlstate || ' ' || regexp_replace(sqlerrm, '^\w+_v1 ', '');
  END;
  RESET ROLE;
  RETURN v_result;
END;
$$;
CREATE FUNCTION pg_temp.new_workflow(p_user UUID, p_level TEXT, p_id UUID) RETURNS UUID LANGUAGE sql AS $$
  SELECT pg_temp.as_person(p_user, format('SELECT api.ui_create_workflow_template_v1(%L::jsonb)->>''workflow_template_id''', jsonb_build_object('name', 'step rights ' || gen_random_uuid(), 'scope_type', p_level, 'scope_id', p_id)))::uuid;
$$;
CREATE FUNCTION pg_temp.add_step(p_user UUID, p_workflow UUID, p_handler TEXT, p_metadata JSONB DEFAULT '{}') RETURNS TEXT LANGUAGE sql AS $$
  SELECT pg_temp.as_person(p_user, format('SELECT CASE WHEN api.ui_create_workflow_template_step_v1(%L::jsonb) IS NOT NULL THEN ''added'' END',
    jsonb_build_object('workflow_template_id', p_workflow, 'operation_name', 'step', 'transition_condition', 'always', 'handler_key', p_handler, 'sequence_order', 1, 'metadata', p_metadata)));
$$;
CREATE FUNCTION pg_temp.activate(p_workflow UUID) RETURNS TEXT LANGUAGE sql AS $$ SELECT pg_temp.as_person(ops, format('SELECT api.ui_set_workflow_template_status_v1(%L, ''active'', ''x'')::text', p_workflow)) FROM pg_temp.f $$;
CREATE FUNCTION pg_temp.outcome(p_run UUID) RETURNS TEXT LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.act(NULL);
  FOR i IN 1..5 LOOP
    EXIT WHEN public.progress_workflow_run(p_run)->>'status' = 'failed';
  END LOOP;
  RETURN (SELECT concat_ws(' ', workflow_status, failure_reason) FROM public.workflow_runs WHERE id = p_run);
END;
$$;
-- Starts by hand and follows the run. Returns how it ended or why it did not start.
CREATE FUNCTION pg_temp.start(p_user UUID, p_workflow UUID, p_input JSONB DEFAULT '{}', p_active BOOLEAN DEFAULT TRUE) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_run TEXT := pg_temp.as_person(p_user, format('SELECT api.ui_start_workflow_run_v1(%L, %L::jsonb, %L)->>''workflow_run_id''', p_workflow, p_input, p_active));
BEGIN
  RETURN CASE WHEN v_run ~ '^[0-9a-f-]{36}$' THEN pg_temp.outcome(v_run::uuid) ELSE v_run END;
END;
$$;
CREATE FUNCTION pg_temp.shipped(p_name TEXT) RETURNS UUID LANGUAGE sql AS $$ SELECT id FROM public.workflow_templates WHERE name = p_name AND scope_type = 'global' $$;
CREATE FUNCTION pg_temp.records() RETURNS TEXT LANGUAGE sql AS $$ SELECT (SELECT status FROM public.settlement_batches WHERE id = batch) || ' ' || (SELECT status FROM public.shipments WHERE id = shipment) FROM pg_temp.f $$;

-- Every shipped workflow: who may start it by hand.
CREATE FUNCTION pg_temp.may_start(p_user UUID, p_workflow UUID) RETURNS BOOLEAN LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.act(p_user);
  PERFORM public.assert_workflow_start_right_v1(p_workflow, 'test');
  RETURN TRUE;
EXCEPTION WHEN insufficient_privilege THEN RETURN FALSE;
END;
$$;
CREATE TEMP TABLE may AS SELECT t.name, pg_temp.may_start(ops, t.id) AS ops, pg_temp.may_start(manager, t.id) AS manager, pg_temp.may_start(client_user, t.id) AS client_user, pg_temp.may_start(sender_user, t.id) AS sender_user
  FROM workflow_templates t, f WHERE t.scope_type = 'global' AND t.status = 'active';
SELECT is_empty('SELECT name FROM may WHERE NOT ops', 'an operator may start every shipped workflow');
SELECT set_eq('SELECT name FROM may WHERE client_user', ARRAY['outbound_wrapper_v1', 'recurring_shipment_create_v1', 'three_day_whatsapp_reminder_v1'], 'a client administrator only those without a step of the organization; outbound_wrapper_v1 has no enabled step');
SELECT set_eq('SELECT name FROM may WHERE sender_user', ARRAY['outbound_wrapper_v1', 'recurring_shipment_create_v1', 'three_day_whatsapp_reminder_v1'], 'and so does a sender');
SELECT is_empty($$SELECT name FROM may WHERE manager AND EXISTS (SELECT 1 FROM workflow_template_steps s JOIN workflow_step_rights_v1() r USING (handler_key) WHERE s.workflow_template_id = pg_temp.shipped(name) AND s.enabled AND r.permission NOT IN
  (SELECT jsonb_array_elements_text(r->'capability_keys') FROM settings, jsonb_array_elements(cached_value->'roles') r WHERE category = 'access_control_policy' AND scope_type = 'global' AND r->>'key' = 'account_manager'))$$, 'an account manager none with a step whose permission the role does not hold');
SELECT set_eq('SELECT name FROM may WHERE manager', ARRAY['labels_print_workflow_v2', 'outbound_wrapper_v1', 'three_day_whatsapp_reminder_v1'], 'which leaves printing labels and those without a step of the organization');

-- By hand, for real.
SELECT is(pg_temp.start(p.id, pg_temp.shipped('shipment_delete_v1'), jsonb_build_object('shipment_id', shipment)), p.reason, p.who || ' cannot cancel a shipment through a shipped workflow')
  FROM f, LATERAL (VALUES (client_user, 'a client administrator', '42501 workflow_step_not_allowed: a client or sender cannot use the step context_extract_from_mapping'), (manager, 'an account manager', '42501 Capability denied: mappings.read for the step context_extract_from_mapping')) AS p(id, who, reason);
CREATE TEMP TABLE own AS SELECT pg_temp.new_workflow(client_user, 'client', client) AS client_draft, pg_temp.new_workflow(manager, 'tenant', org) AS draft, pg_temp.new_workflow(ops, 'client', client) AS client_active, pg_temp.new_workflow(ops, 'tenant', org) AS active,
  pg_temp.new_workflow(ops, 'client', client) AS client_old, pg_temp.new_workflow(ops, 'tenant', org) AS ops_draft FROM f;
SELECT is(pg_temp.add_step(p.id, p.workflow, 'workflow_control'), 'added', p.who || ' can still draft a workflow') FROM f, own, LATERAL (VALUES (client_user, client_draft, 'a client administrator'), (manager, draft, 'an account manager')) AS p(id, workflow, who);
SELECT is(pg_temp.start(p.id, p.workflow, jsonb_build_object('settlement_batch_id', batch), FALSE), '42501 Capability denied: system.write to start a workflow that is not active', p.who || ' cannot start a draft')
  FROM f, own, LATERAL (VALUES (client_user, client_draft, 'a client administrator'), (manager, draft, 'an account manager')) AS p(id, workflow, who);
-- A step needs its direct permission on every way into the table, also when it looks like one of a platform workflow.
CREATE TEMP TABLE strong AS SELECT DISTINCT ON (s.handler_key) s.handler_key AS key, s.metadata, r.permission FROM workflow_template_steps s JOIN workflow_templates t ON t.id = s.workflow_template_id JOIN workflow_step_rights_v1() r USING (handler_key)
 WHERE t.scope_type = 'global' AND s.handler_key IN ('settlement_batch', 'finance_transfer', 'settings_apply', 'warehouse_transfer', 'shipment_delete', 'shipment_create', 'task_enqueue_dynamic', 'recipient_notification_dynamic') ORDER BY s.handler_key, s.id;
SELECT is((SELECT count(*)::int FROM strong), 8, 'eight kinds of steps from platform workflows');
SELECT is(pg_temp.add_step(p.id, p.workflow, key, metadata), CASE p.level WHEN 'tenant' THEN format('42501 Capability denied: %s for the step %s', permission, key) ELSE '42501 workflow_step_not_allowed: a client or sender cannot use the step ' || key END, format('%s cannot add %s', p.who, key))
  FROM strong, f, own, LATERAL (VALUES (client_user, client_draft, 'client', 'a client administrator'), (manager, draft, 'tenant', 'an account manager')) AS p(id, workflow, level, who);
SELECT is(pg_temp.add_step(ops, ops_draft, key, metadata), 'added', 'an operator can add ' || key) FROM strong, own, f;
CREATE FUNCTION pg_temp.as_owner(p_user UUID, p_statement TEXT, p_copy TEXT DEFAULT '') RETURNS TEXT LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.act(p_user), set_config('app.workflow_copy', p_copy, TRUE);
  EXECUTE p_statement;
  PERFORM set_config('app.workflow_copy', '', TRUE);
  RETURN 'done';
EXCEPTION WHEN insufficient_privilege THEN RETURN sqlerrm;
END;
$$;
SELECT is(pg_temp.as_owner(manager, format(c.call, (SELECT s.id FROM workflow_template_steps s WHERE s.workflow_template_id = ops_draft AND s.handler_key = 'finance_transfer'), draft)), 'Capability denied: finance.write for the step finance_transfer', 'an account manager cannot ' || c.what) FROM f, own, (VALUES
  ('move a step to another workflow', 'UPDATE workflow_template_steps SET workflow_template_id = %2$L WHERE id = %1$L'), ('move a step to another place', 'UPDATE workflow_template_steps SET sequence_order = 99 WHERE id = %1$L'), ('change its condition', 'UPDATE workflow_template_steps SET transition_condition = ''success'', condition_jsonlogic = ''{}'' WHERE id = %1$L')) AS c(what, call);
SELECT is(pg_temp.as_owner(manager, format('UPDATE workflow_templates SET status = ''active'' WHERE id = %L', ops_draft), ops_draft::text) ~ '^Capability denied: [a-z_.]+ for the step ', TRUE, 'switching a workflow on answers for all its steps') FROM f, own;
SELECT is(pg_temp.as_person(p.id, format('SELECT api.ui_create_workflow_template_v1(%L::jsonb)::text', jsonb_build_object('name', 'step rights copy ' || p.who, 'scope_type', p.level, 'scope_id', p.level_id, 'clone_from', pg_temp.shipped('cod_driver_shift_settlement_v1')))), p.reason, p.who || ' cannot copy a workflow with such steps')
  FROM f, LATERAL (VALUES (client_user, 'client', client, 'a client administrator', '42501 workflow_step_not_allowed: a client or sender cannot use the step settlement_batch'), (manager, 'tenant', org, 'an account manager', '42501 Capability denied: settlements.write for the step settlement_batch')) AS p(id, level, level_id, who, reason);
SELECT pg_temp.add_step(ops, w, 'workflow_binding_noop') FROM f, own, unnest(ARRAY[client_active, active]) w;
SELECT pg_temp.activate(w) FROM own, unnest(ARRAY[client_active, active]) w;
-- Only a copy made active together with its steps may add them; these two are older.
UPDATE workflow_templates SET created_at = now() - interval '1 day' WHERE id IN (SELECT unnest(ARRAY[client_active, active]) FROM own);
CREATE TEMP TABLE changes AS SELECT p.id, p.who, p.workflow, c.what, format(c.call, CASE WHEN c.what = 'adding' THEN p.workflow ELSE (SELECT s.id FROM workflow_template_steps s WHERE s.workflow_template_id = p.workflow) END) AS call
  FROM f, own, LATERAL (VALUES (client_user, client_active, 'a client administrator'), (manager, active, 'an account manager'), (ops, active, 'an operator')) AS p(id, workflow, who), (VALUES
  (1, 'adding', 'SELECT CASE WHEN api.ui_create_workflow_template_step_v1(jsonb_build_object(''workflow_template_id'', %L, ''operation_name'', ''x'', ''transition_condition'', ''always'', ''handler_key'', ''settlement_batch'', ''enabled'', false)) IS NOT NULL THEN ''done'' END'),
  (2, 'changing', 'SELECT CASE WHEN api.ui_update_workflow_template_step_v1(jsonb_build_object(''step_id'', %L, ''patch'', ''{"label": "x"}''::jsonb)) IS NOT NULL THEN ''done'' END'),
  (3, 'copying', 'SELECT CASE WHEN api.ui_duplicate_workflow_template_step_v1(jsonb_build_object(''step_id'', %L)) IS NOT NULL THEN ''done'' END'),
  (4, 'deleting', 'SELECT CASE WHEN api.ui_delete_workflow_template_step_v1(jsonb_build_object(''step_id'', %L)) IS NOT NULL THEN ''done'' END')) AS c(n, what, call) ORDER BY p.who, c.n;
SELECT is(pg_temp.as_person(id, call), CASE WHEN who = 'an operator' THEN 'done' ELSE '42501 Capability denied: system.write to change the steps of an active workflow' END, format('%s: %s a step of an active workflow', who, what)) FROM changes WHERE who <> 'an operator';
SELECT is(pg_temp.as_person(id, call), 'done', format('%s: %s a step of an active workflow', who, what)) FROM changes WHERE who = 'an operator';
SELECT is(pg_temp.start(client_user, client_active), 'completed', 'a client administrator can start an active workflow of the own client') FROM f, own;
SELECT is(pg_temp.records(), 'locked created', 'no settlement was approved and no shipment canceled');

-- Switching a workflow on or off needs system.write too, on every way.
CREATE TEMP TABLE switches AS SELECT p.id, p.who, w.workflow, w.target, w.what FROM f, own, LATERAL (VALUES (client_user, 'a client administrator', client_draft, client_active), (manager, 'an account manager', draft, active)) AS p(id, who, off, turned_on),
  LATERAL (VALUES (p.off, 'active', 'on'), (p.turned_on, 'draft', 'off')) AS w(workflow, target, what);
SELECT is(pg_temp.as_person(id, format('SELECT api.ui_set_workflow_template_status_v1(%L::jsonb)::text', jsonb_build_object('template_id', workflow, 'status', target, 'reason', 'x'))), '42501 Capability denied: system.write to switch a workflow on or off', format('%s cannot switch a workflow %s', who, what)) FROM switches;
SELECT is(left(pg_temp.as_person(id, format('SELECT api.ui_set_workflow_template_status_v1(%L, %L, ''x'')::text', workflow, target)), 39), '42501 Capability denied: system.write', format('%s: nor with the other function (%s)', who, what)) FROM switches;
SELECT is(pg_temp.as_owner(id, format('UPDATE workflow_templates SET status = %L WHERE id = %L', target, workflow)), 'Capability denied: system.write to switch a workflow on or off', format('%s: nor through a function that writes the table (%s)', who, what)) FROM switches;
SELECT is(pg_temp.as_owner(manager, format('INSERT INTO workflow_templates (name, version, status, scope_type, scope_id) VALUES (''step rights direct'', 1, ''active'', ''tenant'', %L)', org)), 'Capability denied: system.write to switch a workflow on or off', 'nor create one that is active from the start') FROM f;
SELECT is(pg_temp.as_person(ops, format('SELECT api.ui_set_workflow_template_status_v1(%L::jsonb)->>''next_status''', jsonb_build_object('template_id', active, 'status', s, 'reason', 'x'))), s, 'an operator can: ' || s) FROM f, own, unnest(ARRAY['draft', 'active']) s;
SELECT is((SELECT array_agg(status ORDER BY status) FROM workflow_templates, own WHERE id IN (client_draft, draft, client_active, active)), ARRAY['active', 'active', 'draft', 'draft'], 'all four are as before');

-- The engine checks each step, so it also stops what was set up before. The reason stands on the run.
SET LOCAL session_replication_role = replica;
INSERT INTO workflow_template_steps (workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, metadata, enabled) SELECT client_old, 1, 'x', 'always', 'settlement_batch', '{"action": "transition", "to_status": "approved"}', TRUE FROM own;
UPDATE workflow_templates SET status = 'active' WHERE id = (SELECT client_old FROM own);
SET LOCAL session_replication_role = origin;
SELECT is(pg_temp.start(ops, client_old, jsonb_build_object('settlement_batch_id', batch)), '42501 workflow_step_not_allowed: a client or sender cannot use the step settlement_batch', 'an operator learns at once that a client workflow has such a step') FROM f, own;
SELECT pg_temp.act(NULL);
SELECT is(pg_temp.outcome(start_workflow_run(client_old, jsonb_build_object('organization_id', org, 'client_id', client, 'settlement_batch_id', batch))), 'failed workflow_step_not_allowed: a workflow of a client cannot use the step settlement_batch', 'a run of an old client workflow ends with the reason') FROM f, own;
SELECT is(pg_temp.outcome(start_workflow_run(client_active, jsonb_build_object('organization_id', org, 'client_id', other_client))), 'failed workflow_input_not_allowed: a workflow of a client or sender works only for that client or sender', 'and does not run for another client') FROM f, own;

-- Schedules and follow-ups.
CREATE FUNCTION pg_temp.schedule(p_user UUID, p_workflow UUID, p_patch JSONB DEFAULT '{}') RETURNS TEXT LANGUAGE sql AS $$
  SELECT pg_temp.as_person(p_user, format('SELECT api.ui_create_workflow_schedule_trigger_v1(%L, ''{"type": "interval", "interval_seconds": 3600, "timezone": "UTC"}'', %L::jsonb, TRUE, ''x'')->>''workflow_schedule_trigger_id''', p_workflow, p_patch));
$$;
SELECT is(pg_temp.schedule(client_user, pg_temp.shipped('shipment_delete_v1'), jsonb_build_object('shipment_id', shipment)), '42501 workflow_schedule_triggers workflow_step_not_allowed: a client or sender cannot use the step context_extract_from_mapping', 'a client administrator cannot schedule it either') FROM f;
SELECT is(pg_temp.schedule(manager, pg_temp.shipped('cod_driver_shift_settlement_v1')), '42501 workflow_schedule_triggers Capability denied: settlements.write for the step settlement_batch', 'nor can an account manager schedule a settlement') FROM f;
SELECT is(pg_temp.as_person(client_user, format('WITH a AS (INSERT INTO api.workflow_schedule_triggers (organization_id, scope_type, scope_id, workflow_template_id, schedule, next_run_at) VALUES (%L, ''client'', %L, %L, ''{"type": "interval", "interval_seconds": 3600, "timezone": "UTC"}'', now()) RETURNING id) SELECT id::text FROM a', org, client, pg_temp.shipped('shipment_delete_v1'))),
  '42501 workflow_schedule_triggers workflow_step_not_allowed: a client or sender cannot use the step context_extract_from_mapping', 'also not by writing the table') FROM f;
SELECT is(pg_temp.as_person(p.id, format('SELECT api.ui_create_workflow_run_trigger_v1(%L, %L, ARRAY[''completed''], ''{}'', TRUE, ''x'')::text', p.source, pg_temp.shipped('shipment_delete_v1'))), p.reason, p.who || ' cannot let another workflow start it')
  FROM f, own, LATERAL (VALUES (client_user, client_active, 'a client administrator', '42501 workflow_run_triggers workflow_step_not_allowed: a client or sender cannot use the step context_extract_from_mapping'), (manager, active, 'an account manager', '42501 workflow_run_triggers Capability denied: mappings.read for the step context_extract_from_mapping')) AS p(id, source, who, reason);
SELECT matches(pg_temp.schedule(ops, pg_temp.shipped('shipment_delete_v1'), jsonb_build_object('shipment_id', shipment)), '^[0-9a-f-]{36}$', 'an operator can') FROM f;
-- A schedule of a client from before this rule.
CREATE TEMP TABLE old_schedule AS SELECT gen_random_uuid() AS id;
SET LOCAL session_replication_role = replica;
INSERT INTO workflow_schedule_triggers (id, organization_id, scope_type, scope_id, workflow_template_id, schedule, context_patch, next_run_at)
SELECT o.id, org, 'client', client, pg_temp.shipped('shipment_delete_v1'), '{"type": "interval", "interval_seconds": 3600, "timezone": "UTC"}', '{}', now() FROM f, old_schedule o;
SET LOCAL session_replication_role = origin;
SELECT pg_temp.act(NULL);
SELECT is(pg_temp.outcome(start_workflow_run(t.workflow_template_id, build_workflow_schedule_trigger_context_v1(t, 'worker', NULL, t.next_run_at, NULL))), 'failed workflow_step_not_allowed: a workflow of a client cannot use the step context_extract_from_mapping', 'its run ends with the reason')
  FROM workflow_schedule_triggers t JOIN old_schedule USING (id);
SELECT is(pg_temp.records(), 'locked created', 'and the shipment of the other client stays');

-- Recurring shipments of the own client keep working.
CREATE TEMP TABLE recurring AS SELECT pg_temp.schedule(client_user, pg_temp.shipped('recurring_shipment_create_v1'), jsonb_build_object('sender_id', sender, 'recipient', jsonb_build_object('name', 'Step rights', 'phone_number', '+966500000077'))) AS id FROM f;
SELECT is(pg_temp.as_person(client_user, format('SELECT api.ui_run_workflow_schedule_trigger_v1(%L)->>''status''', id)), 'workflow_started', 'a client administrator can schedule and run recurring shipments') FROM f, recurring;
SELECT is(pg_temp.outcome(t.last_run_id), 'completed', 'the run completes') FROM workflow_schedule_triggers t JOIN recurring r ON r.id = t.id::text;
SELECT is((SELECT count(*)::int FROM shipments s, f WHERE s.organization_id = org AND s.client_id = client AND s.sender_id IS NULL AND s.status = 'pending'), 1, 'with one new shipment for the own client');
SELECT is(pg_temp.schedule(client_user, pg_temp.shipped('recurring_shipment_create_v1'), patch), '42501 workflow_input_not_allowed: ' || reason, 'but cannot set ' || (SELECT string_agg(k, ', ') FROM jsonb_object_keys(patch) k)) FROM f, LATERAL (VALUES
  (jsonb_build_object('sender_id', other_sender), 'a workflow of a client or sender works only for that client or sender'), (jsonb_build_object('client_id', other_client), 'a workflow of a client or sender works only for that client or sender'),
  ('{"initial_status": "delivered"}', 'a workflow of a client or sender cannot set this field'), (jsonb_build_object('webhook_id', shipment), 'a workflow of a client or sender cannot set this field'), ('{"planned_tracking_number": "X"}', 'a workflow of a client or sender cannot set this field'),
  ('{"workflow": {"context_patch": {"initial_status": "delivered"}}}', 'a workflow of a client or sender cannot set this field'), ('{"binding": {}}', 'a workflow of a client or sender cannot set this field')) AS p(patch, reason);

-- A shared workflow that a client or sender starts by hand creates a new shipment for that client or sender. It changes none.
SET LOCAL session_replication_role = replica;
INSERT INTO recipients (id, organization_id, client_id, name, phone_number, owner_sender_id) SELECT gen_random_uuid(), org, client, 'Other sender', '+966500000088', NULL FROM f;
INSERT INTO senders (id, client_id, name, brand_name, status) SELECT branch, client, 'Second sender', 'Second sender', 'active' FROM f;
INSERT INTO shipments (id, organization_id, client_id, sender_id, tracking_number, client_reference_number, status, service_type) SELECT batch, org, client, branch, 'SR-REF-' || left(batch::text, 8), 'STEP-RIGHTS-REF', 'created', 'delivery' FROM f;
UPDATE users SET user_type = 'client_admin' WHERE id = (SELECT sender_user FROM f);
SET LOCAL session_replication_role = origin;
CREATE FUNCTION pg_temp.existing() RETURNS TEXT LANGUAGE sql AS $$ SELECT concat_ws(' ', status, cod_amount, recipient_id, metadata) FROM public.shipments WHERE id = (SELECT batch FROM pg_temp.f) $$;
CREATE TEMP TABLE unchanged AS SELECT pg_temp.existing() AS before;
SELECT ok(public.user_has_capability_v1('workflow_runs.write') AND public.user_has_capability_v1('shipments.create') AND public.current_user_scope_type() = 'sender', 'a sender account that may start workflows') FROM (SELECT pg_temp.act(sender_user) FROM f) a;
SELECT is(pg_temp.start(p.id, pg_temp.shipped('recurring_shipment_create_v1'), '{"shipment": {"client_reference_number": "STEP-RIGHTS-REF", "cod_amount": 7777}, "recipient": {"name": "X", "phone_number": "+966500000099"}}'), 'failed client_reference_in_use', p.who || ' does not change an existing shipment') FROM f, LATERAL (VALUES (client_user, 'a client administrator'), (sender_user, 'a sender')) AS p(id, who);
SELECT is(pg_temp.start(p.id, pg_temp.shipped('recurring_shipment_create_v1'), i.input), '42501 workflow_input_not_allowed: a workflow of a client or sender cannot set this field', format('%s cannot set %s', p.who, i.what)) FROM f, LATERAL (VALUES (client_user, 'a client administrator'), (sender_user, 'a sender')) AS p(id, who), (VALUES
  ('an existing recipient', '{"recipient": {"id": "a0000000-0000-4000-8000-000000000001"}}'::jsonb), ('a recipient id', '{"shipment": {"recipient_id": "a0000000-0000-4000-8000-000000000001"}}'), ('a carrier number', '{"resource": {"shipment": {"carrier_reference_number": "X"}}}'), ('a start status', '{"transformed_payload": {"initial_status": "delivered"}}')) AS i(what, input);
SELECT is(pg_temp.existing(), before, 'the shipment of the other sender is as it was') FROM unchanged;
SELECT is(pg_temp.start(p.id, pg_temp.shipped('recurring_shipment_create_v1'), jsonb_build_object('shipment', jsonb_build_object('client_reference_number', 'STEP-RIGHTS-' || p.level), 'recipient', jsonb_build_object('name', 'Other sender', 'phone_number', '+966500000088'))), 'completed', p.who || ' can create a new one') FROM f, LATERAL (VALUES (client_user, 'a client administrator', 'CLIENT'), (sender_user, 'a sender', 'SENDER')) AS p(id, who, level);
SELECT is((SELECT r.owner_sender_id FROM shipments s JOIN recipients r ON r.id = s.recipient_id WHERE s.client_reference_number = 'STEP-RIGHTS-SENDER'), sender, 'with a recipient of its own') FROM f;

-- A binding copied for one client keeps working as long as it is an unchanged copy.
SELECT pg_temp.act(client_user) FROM f;
CREATE TEMP TABLE copied AS SELECT (public.ui_workflow_binding_clone_override_v1('customer_shipment_change', 'post_apply', 'client', client)->>'workflow_template_id')::uuid AS id FROM f;
SELECT is((SELECT scope_type || ' ' || status FROM workflow_templates JOIN copied USING (id)), 'client active', 'a client administrator can copy a binding for the own client');
SELECT pg_temp.act(NULL);
SELECT is(left(pg_temp.as_person(p.id, format('SELECT api.ui_workflow_binding_clone_override_v1(''customer_shipment_change'', ''review_requested'', ''tenant'', %L)->>''ok''', org)), 60), p.answer, p.who || ' and a copy for the whole organization') FROM f, LATERAL (VALUES
  (manager, 'an account manager', '42501 Capability denied: tasks.write for the step task_enque'), (ops, 'an operator', 'true')) AS p(id, who, answer);
-- What counts as unchanged: every step with everything that decides what it does.
SELECT pg_temp.act(NULL);
CREATE TEMP TABLE variants AS SELECT v.*, gen_random_uuid() AS id FROM (VALUES ('an exact copy', TRUE, ''), ('one with a step switched off', FALSE, 'UPDATE workflow_template_steps SET enabled = FALSE WHERE workflow_template_id = %1$L AND handler_key = ''reserve_shipment_identifiers'''),
  ('one in another order', FALSE, 'UPDATE workflow_template_steps SET sequence_order = 9 WHERE workflow_template_id = %1$L AND handler_key = ''reserve_shipment_identifiers'''), ('one without a step', FALSE, 'DELETE FROM workflow_template_steps WHERE workflow_template_id = %1$L AND handler_key = ''reserve_shipment_identifiers'''),
  ('one with another condition', FALSE, 'UPDATE workflow_template_steps SET condition_jsonlogic = ''{"==": [1, 2]}'' WHERE workflow_template_id = %1$L AND handler_key = ''shipment_create'''), ('one without steps', FALSE, 'DELETE FROM workflow_template_steps WHERE workflow_template_id = %1$L')) AS v(what, unchanged, change);
INSERT INTO workflow_templates (id, name, version, status, scope_type, scope_id) SELECT v.id, 'step rights ' || v.id, 1, 'active', 'client', client FROM variants v, f;
INSERT INTO workflow_template_steps SELECT (jsonb_populate_record(NULL::workflow_template_steps, to_jsonb(s) || jsonb_build_object('id', gen_random_uuid(), 'workflow_template_id', v.id))).* FROM variants v, workflow_template_steps s WHERE s.workflow_template_id = pg_temp.shipped('recurring_shipment_create_v1');
SELECT is(CASE WHEN change = '' THEN 'done' ELSE pg_temp.as_owner(NULL, format(change, id)) END, 'done', 'made: ' || what) FROM variants;
SELECT is(workflow_unchanged_v1(id), unchanged, format('%s counts as %s', what, CASE WHEN unchanged THEN 'unchanged' ELSE 'changed' END)) FROM variants;
SELECT ok(workflow_unchanged_v1(pg_temp.shipped('recurring_shipment_create_v1')), 'and so does the platform workflow itself');

-- A result given by hand moves a run on in place of its step.
CREATE TEMP TABLE waiting AS SELECT start_workflow_run(pg_temp.shipped('settings_change_approval_v1'), jsonb_build_object('organization_id', org)) AS run FROM f;
SELECT is(pg_temp.outcome(run), 'in_progress', 'a run waits for an approval') FROM waiting;
SELECT is(pg_temp.as_person(p.id, format('SELECT api.progress_workflow_run_until_wait_v1(%L, %L::jsonb)->>''status''', run, p.result)) ~ p.answer, TRUE, format('%s gives %s', p.who, p.what)) FROM waiting, f, LATERAL (VALUES
  (manager, 'an account manager', 'no result', '{}'::jsonb, '^(pending|waiting)$'), (manager, 'an account manager', 'a result, which is refused', '{"manual_review_task_id": "a0000000-0000-4000-8000-000000000001"}', '^42501 .*Capability denied: manual_review.resolve')) AS p(id, who, what, result, answer);
SELECT is(pg_temp.outcome(run), 'in_progress', 'the run still waits') FROM waiting;

-- An Edge Function signs in with a name instead of a user id. It is no person, and its work goes on.
SELECT set_config('request.jwt.claim.sub', '', TRUE), set_config('request.jwt.claim.role', '', TRUE), set_config('request.jwt.claims', '{"sub": "edge-function", "role": "edge_api_gateway_role"}', TRUE);
SELECT is(signed_in_person_v1(), NULL, 'a name is no person');
SELECT lives_ok(format('UPDATE workflow_template_steps SET updated_at = now() WHERE workflow_template_id = %L', active), 'a service can write a step') FROM own;

SELECT pg_temp.act(NULL);
CREATE FUNCTION pg_temp.notify() RETURNS TEXT LANGUAGE sql AS $$
  SELECT pg_temp.outcome((public.run_workflow_binding_stage_v1(jsonb_build_object('binding_key', 'customer_shipment_change', 'stage_key', 'post_apply', 'organization_id', org, 'client_id', client,
    'context', jsonb_build_object('binding_payload', jsonb_build_object('notification', jsonb_build_object('stage', 'x')))))->>'workflow_run_id')::uuid) FROM pg_temp.f;
$$;
SELECT is(pg_temp.notify(), 'completed', 'and its run completes');
UPDATE workflow_template_steps SET metadata = metadata || '{"changed": true}' WHERE workflow_template_id = (SELECT id FROM copied);
SELECT is(pg_temp.notify(), 'failed workflow_step_not_allowed: a workflow of a client cannot use the step recipient_notification_dynamic', 'a changed copy does not run');
SELECT is(pg_temp.as_person(client_user, format('SELECT api.register_workflow_binding_v1(%L::jsonb)::text', jsonb_build_object('binding_key', 'customer_shipment_change', 'stage_key', 'post_apply', 'scope_type', 'client', 'scope_id', client, 'workflow_template_id', pg_temp.shipped('shipment_delete_v1')))),
  '42501 workflow_step_not_allowed: a client or sender cannot use the step context_extract_from_mapping', 'a client administrator cannot bind a workflow it could not start') FROM f;

SELECT ok(NOT has_function_privilege(r, fn, 'EXECUTE'), format('%s cannot call %s', r, fn)) FROM unnest(ARRAY['anon', 'authenticated']) r, unnest(ARRAY['public.workflow_step_rights_v1()', 'public.assert_workflow_start_right_v1(uuid,text)', 'public.workflow_step_refusal_v1(uuid,text)',
  'public.signed_in_person_v1()', 'public.workflow_steps_content_v1(uuid)', 'public.workflow_unchanged_v1(uuid)', 'public.workflow_step_edit_refusal_v1(text)', 'public.workflow_own_input_refusal_v1(jsonb,uuid,uuid)', 'public.workflow_run_own_level_v1(uuid)', 'public.workflow_step_context_v1(uuid,text,jsonb)', 'public.active_workflow_change_allowed_v1(uuid)', 'public.guard_workflow_activation_v1()', 'public.guard_active_workflow_steps_v1()', 'public.guard_workflow_start_rule_v1()']) fn;
SELECT * FROM finish();
ROLLBACK;
