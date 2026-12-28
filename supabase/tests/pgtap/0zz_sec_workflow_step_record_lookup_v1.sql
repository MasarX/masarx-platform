-- pgTAP: a workflow step finds a record by its id only in the organization of its run. The administrator of tenant A sets up
-- two steps: one writes an id into the run, the other uses it. An id of tenant B gets the answer of an id that names nothing,
-- and tenant B stays as it was. The same id of tenant A works.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(47);

CREATE TEMP TABLE wrl(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO wrl(key) SELECT unnest(ARRAY['org_a', 'org_b', 'ops_a', 'ops_b', 'staff', 'tpl_a', 'set', 'use', 'tpl_b', 'tpl_child', 'tpl_open', 'client_a', 'client_b', 'sender_a', 'sender_b', 'recipient_a', 'recipient_b', 'address_a', 'address_b', 'shipment_a', 'shipment_b', 'review_a', 'review_b', 'job_a', 'job_b', 'missing']);
GRANT SELECT ON wrl TO authenticated;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM wrl WHERE key = $1 $$;
CREATE FUNCTION pg_temp.act(p_key text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', pg_temp.i(p_key),
           'role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END))::text, true),
         set_config('request.jwt.claim.sub', COALESCE(pg_temp.i(p_key)::text, ''), true),
         set_config('request.jwt.claim.role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END, true);
$$;

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations(id, name, slug) SELECT id, 'Step ' || key, 'wrl-' || id FROM wrl WHERE key LIKE 'org\__';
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
  (pg_temp.i('tpl_a'), 'wrl steps', 1, 'active', 'tenant', pg_temp.i('org_a')), (pg_temp.i('tpl_b'), 'wrl other', 1, 'active', 'tenant', pg_temp.i('org_b')),
  (pg_temp.i('tpl_child'), 'wrl child', 1, 'active', 'tenant', pg_temp.i('org_a')), (pg_temp.i('tpl_open'), 'wrl open', 1, 'active', 'global', NULL);
INSERT INTO workflow_template_steps(id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled, metadata) VALUES
  (pg_temp.i('set'), pg_temp.i('tpl_a'), 1, 'set', 'success', 'context_set_defaults', 'v1', true, '{}'), (pg_temp.i('use'), pg_temp.i('tpl_a'), 2, 'use', 'success', 'context_set_defaults', 'v1', true, '{}'),
  (gen_random_uuid(), pg_temp.i('tpl_b'), 1, 'set', 'success', 'context_set_defaults', 'v1', true, '{"defaults":{"note":"x"}}'),
  (gen_random_uuid(), pg_temp.i('tpl_child'), 1, 'use', 'success', 'shipment_created_notification', 'v1', true, '{}'), (gen_random_uuid(), pg_temp.i('tpl_open'), 1, 'use', 'success', 'basket_assign', 'v1', true, '{}');
INSERT INTO clients(id, organization_id, name, slug, status) SELECT pg_temp.i('client_' || o), pg_temp.i('org_' || o), 'Client ' || o, 'wrl-' || pg_temp.i('client_' || o), 'active' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO senders(id, client_id, name, status) SELECT pg_temp.i('sender_' || o), pg_temp.i('client_' || o), 'Sender ' || o, 'active' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO recipients(id, organization_id, client_id, name, phone_number, email)
SELECT pg_temp.i('recipient_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 'Recipient ' || o, '+966500000000', 'recipient-' || o || '@example.test' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO addresses(id, organization_id, client_id, raw_input, city, province, validation_status)
SELECT pg_temp.i('address_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 'Street of ' || o, 'Riyadh', 'Riyadh', 'pending' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO shipments(id, organization_id, client_id, sender_id, recipient_id, destination_address_id, service_type, tracking_number, status)
SELECT pg_temp.i('shipment_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), pg_temp.i('sender_' || o), pg_temp.i('recipient_' || o), pg_temp.i('address_' || o), 'delivery', 'WRL' || upper(o) || left(pg_temp.i('shipment_' || o)::text, 8), 'pending' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO manual_review_tasks(id, organization_id, client_id, address_id, task_type, reason, status, queue_assignment, assigned_to)
SELECT pg_temp.i('review_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), pg_temp.i('address_' || o), 'geocoding', 'check', 'pending', 'address_ops', pg_temp.i('ops_' || o) FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO wrl(key, id) SELECT 'run_' || o, public.start_workflow_run(pg_temp.i('tpl_' || o), jsonb_build_object('organization_id', pg_temp.i('org_' || o), 'idempotency_key', gen_random_uuid())) FROM unnest(ARRAY['a', 'b']) o;

CREATE FUNCTION pg_temp.use(p_handler text, p_metadata jsonb, p_values jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE v_run uuid;
BEGIN
  PERFORM pg_temp.act('ops_a');
  SET LOCAL ROLE authenticated;
  PERFORM api.ui_update_workflow_template_step_v1(jsonb_build_object('step_id', pg_temp.i('set'), 'patch', jsonb_build_object('metadata', jsonb_build_object('mode', 'overwrite', 'defaults', p_values))));
  PERFORM api.ui_update_workflow_template_step_v1(jsonb_build_object('step_id', pg_temp.i('use'), 'patch', jsonb_build_object('handler_key', p_handler, 'metadata', p_metadata)));
  v_run := (api.ui_start_workflow_run_v1(pg_temp.i('tpl_a'), jsonb_build_object('n', gen_random_uuid()))->>'workflow_run_id')::uuid;
  RESET ROLE;
  PERFORM pg_temp.act(NULL);
  PERFORM public.progress_workflow_run(v_run);
  PERFORM public.progress_workflow_run(v_run);
  -- Ids of this run and of the record say nothing about whether the record was found.
  RETURN (SELECT jsonb_build_object('step', s.step_status, 'answer', regexp_replace(concat(s.last_error, s.operation_result - ARRAY['next_poll_seconds', 'settings_resolution_id']), '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}', 'id', 'g'))
    FROM public.workflow_run_steps s WHERE s.workflow_run_id = v_run AND s.sequence_order = 2);
END;
$$;
CREATE TEMP TABLE wrl_case(name text, handler text, metadata jsonb, field text, kind text);
INSERT INTO wrl_case VALUES ('created message', 'shipment_created_notification', '{}', 'shipment_id', 'shipment'), ('label job', 'label_job', '{"action":"enqueue"}', 'shipment_id', 'shipment'),
  ('address check', 'geo_normalize', '{}', 'address_id', 'address'), ('address of a shipment', 'geo_normalize', '{}', 'shipment_id', 'shipment'), ('basket', 'basket_assign', '{}', 'shipment_id', 'shipment'),
  ('zone', 'zone_assign', '{}', 'shipment_id', 'shipment'), ('promise', 'promise_assign', '{}', 'shipment_id', 'shipment'), ('review assign', 'manual_review_assign', jsonb_build_object('assigned_to', pg_temp.i('ops_a')), 'manual_review_task_id', 'review'),
  ('review resolve', 'manual_review_resolve', '{}', 'manual_review_task_id', 'review'), ('review wait', 'manual_review_wait', '{}', 'manual_review_task_id', 'review'), ('wait for a run', 'wait_workflow', '{}', 'latest_child_workflow_run_id', 'run');
CREATE FUNCTION pg_temp.state_of(o text) RETURNS text LANGUAGE sql AS $$
  SELECT concat_ws(' ', (SELECT count(*) FROM outbound_calls WHERE target_id = pg_temp.i('recipient_' || o)), (SELECT count(*) FROM label_jobs WHERE organization_id = pg_temp.i('org_' || o)),
    (SELECT count(*) FROM basket_items WHERE shipment_id = pg_temp.i('shipment_' || o)), (SELECT string_agg(status || COALESCE(assigned_to::text, ''), ',' ORDER BY id) FROM manual_review_tasks WHERE organization_id = pg_temp.i('org_' || o)),
    (SELECT count(*) FROM geocoding_attempts WHERE address_id = pg_temp.i('address_' || o)), (SELECT md5(s::text) FROM shipments s WHERE id = pg_temp.i('shipment_' || o)), (SELECT md5(a::text) FROM addresses a WHERE id = pg_temp.i('address_' || o)));
$$;

-- 1. A record of another organization is a missing one ---------------------------------------------------------------------
CREATE TEMP TABLE wrl_before AS SELECT pg_temp.state_of('b') AS state;
CREATE TEMP TABLE wrl_result AS SELECT c.name, k.whose, pg_temp.use(c.handler, c.metadata, jsonb_build_object(c.field, pg_temp.i(CASE k.whose WHEN 'nobody' THEN 'missing' ELSE c.kind || '_b' END))) AS r
  FROM wrl_case c CROSS JOIN (VALUES ('nobody'), ('b')) k(whose);
SELECT is(b.r, n.r, name || ': an id of another organization gets the answer of a missing one') FROM wrl_result b JOIN wrl_result n USING (name) WHERE b.whose = 'b' AND n.whose = 'nobody' ORDER BY name;
SELECT is(pg_temp.state_of('b'), state, 'and the other organization stays as it was') FROM wrl_before;

-- 2. The same steps work on a record of their own organization -------------------------------------------------------------
INSERT INTO wrl_result SELECT c.name, 'a', pg_temp.use(c.handler, c.metadata, jsonb_build_object(c.field, pg_temp.i(c.kind || '_a'))) FROM wrl_case c;
SELECT isnt(a.r, n.r, name || ': an own record is found') FROM wrl_result a JOIN wrl_result n USING (name) WHERE a.whose = 'a' AND n.whose = 'nobody' AND name <> 'review assign' ORDER BY name;
SELECT is((SELECT status FROM manual_review_tasks WHERE id = pg_temp.i('review_a')), 'resolved', 'an own review is assigned and resolved');
SELECT is((SELECT count(*)::int FROM outbound_calls WHERE target_id = pg_temp.i('recipient_a') AND call_type = 'comms_sms'), 1, 'the customer of the own shipment gets the message');

-- 3. A document of a partner on the same platform carries its ids ------------------------------------------------------------
CREATE FUNCTION pg_temp.document(o text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('shipment_box_id', pg_temp.i('missing'), 'source_id', pg_temp.i('missing'), 'shipment', jsonb_build_object('id', pg_temp.i('shipment_' || o), 'address_id', pg_temp.i('address_' || o)));
$$;
SELECT is(pg_temp.use(step, '{}', jsonb_build_object('address_id', pg_temp.i('address_a'), 'transformed_payload', pg_temp.document('b')))->>'step', 'completed', 'the run goes on after the document of a partner: ' || step)
  FROM unnest(ARRAY['geo_normalize', 'basket_assign', 'zone_assign', 'promise_assign', 'shipment_created_notification', 'geocode_manual_review_enqueue']) step;
SELECT alike(pg_temp.use('label_job', '{"action":"enqueue"}', jsonb_build_object('transformed_payload', pg_temp.document('b')))->>'answer', 'execute_label_job_v1: shipment_id not available%', 'a label job says that it has no shipment');
SELECT is(pg_temp.use('basket_assign', '{}', jsonb_build_object('transformed_payload', pg_temp.document('b') || jsonb_build_object('shipment_id', pg_temp.i('shipment_b')), 'shipment_id', pg_temp.i('shipment_a')))->>'answer' LIKE '%"assigned": true%', true, 'the own shipment of the run counts, not that of the document');
SELECT is(pg_temp.use('shipment_created_notification', '{}', jsonb_build_object('shipment_id', pg_temp.i('shipment_a'), 'payload', '{"resource":{"metadata":{"recipient_id":"ERP-12"}}}'::jsonb))->>'step', 'completed', 'an id of another system is no error');
SELECT is(pg_temp.state_of('b'), state, 'and the partner stays as it was') FROM wrl_before;

-- 4. Child, scheduled and platform runs -------------------------------------------------------------------------------------
SELECT pg_temp.use('start_workflow', jsonb_build_object('child_workflow_template_id', pg_temp.i('tpl_child')), jsonb_build_object('shipment_id', pg_temp.i('shipment_' || o))) FROM unnest(ARRAY['a', 'b']) o;
CREATE TEMP TABLE wrl_child AS SELECT r.id, w.key FROM workflow_runs r JOIN wrl w ON w.id::text = r.context->>'shipment_id' WHERE r.workflow_template_id = pg_temp.i('tpl_child');
SELECT public.progress_workflow_run(id) FROM wrl_child;
SELECT is(s.operation_result->>'reason', CASE key WHEN 'shipment_b' THEN 'shipment_not_found' END, 'a child run looks for ' || key) FROM wrl_child c JOIN workflow_run_steps s ON s.workflow_run_id = c.id ORDER BY key;
CREATE FUNCTION pg_temp.scheduled(o text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_run uuid;
BEGIN
  PERFORM pg_temp.act('ops_a');
  SET LOCAL ROLE authenticated;
  v_run := (api.ui_run_workflow_schedule_trigger_v1((api.ui_create_workflow_schedule_trigger_v1(pg_temp.i('tpl_child'), '{"type":"interval","interval_seconds":3600}', jsonb_build_object('shipment_id', pg_temp.i('shipment_' || o)), false, NULL)->>'workflow_schedule_trigger_id')::uuid)->>'workflow_run_id')::uuid;
  RESET ROLE;
  PERFORM pg_temp.act(NULL);
  PERFORM public.progress_workflow_run(v_run);
  RETURN (SELECT operation_result->>'reason' FROM public.workflow_run_steps WHERE workflow_run_id = v_run);
END;
$$;
SELECT is(pg_temp.scheduled(o), CASE o WHEN 'b' THEN 'shipment_not_found' END, 'a scheduled run looks for the shipment of ' || o) FROM unnest(ARRAY['a', 'b']) o;
CREATE FUNCTION pg_temp.found_by(p_org text, p_table regclass, p_key text) RETURNS boolean LANGUAGE sql AS $$
  SELECT public.workflow_run_record_id_v1(jsonb_populate_record(NULL::public.workflow_runs, jsonb_build_object('workflow_template_id', pg_temp.i('tpl_open'), 'context', jsonb_strip_nulls(jsonb_build_object('organization_id', COALESCE(pg_temp.i(p_org)::text, p_org))))), p_table, pg_temp.i(p_key)::text) IS NOT NULL;
$$;
SELECT is(pg_temp.found_by(org, tab, key), result, COALESCE(org, 'a run without an organization') || ' and ' || key) FROM (VALUES ('org_a', 'public.shipments'::regclass, 'shipment_a', true), ('org_a', 'public.shipments', 'shipment_b', false),
  ('org_a', 'public.workflow_runs', 'run_a', true), ('org_a', 'public.workflow_runs', 'run_b', false), ('00000000-0000-0000-0000-000000000000', 'public.shipments', 'shipment_b', true),
  ('00000000-0000-0000-0000-000000000000', 'public.shipments', 'missing', false), (NULL, 'public.shipments', 'shipment_b', false)) v(org, tab, key, result);
SELECT ok(NOT has_function_privilege(role, 'public.workflow_run_record_id_v1(public.workflow_runs, regclass, text)', 'EXECUTE'), role || ' cannot ask whose record it is') FROM unnest(ARRAY['anon', 'authenticated']) role;

SELECT * FROM finish();
ROLLBACK;
