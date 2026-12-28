-- pgTAP: the finance and settings steps of a workflow use only records of the organization of their run, and a settings
-- change is applied only after a second person approved exactly that change. The administrator of tenant A sets up the steps.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(15);

CREATE TEMP TABLE wfs(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO wfs(key) SELECT unnest(ARRAY['org_a', 'org_b', 'ops_a', 'ops_b', 'staff', 'tpl_a', 'set', 'use', 'tpl_b', 'tpl_child', 'tpl_open', 'client_a', 'client_b', 'sender_a', 'sender_b', 'recipient_a', 'recipient_b', 'address_a', 'address_b', 'shipment_a', 'shipment_b', 'review_a', 'review_b', 'missing', 'batch_a', 'batch_b', 'version_a', 'version_b', 'reviewer', 'tpl_s', 's1', 's2', 's3', 's4']);
GRANT SELECT ON wfs TO authenticated;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM wfs WHERE key = $1 $$;
CREATE FUNCTION pg_temp.act(p_key text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', pg_temp.i(p_key),
           'role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END))::text, true),
         set_config('request.jwt.claim.sub', COALESCE(pg_temp.i(p_key)::text, ''), true),
         set_config('request.jwt.claim.role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END, true);
$$;

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations(id, name, slug) SELECT id, 'Step ' || key, 'wfs-' || id FROM wfs WHERE key LIKE 'org\__';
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
  (pg_temp.i('tpl_a'), 'wfs steps', 1, 'active', 'tenant', pg_temp.i('org_a')), (pg_temp.i('tpl_b'), 'wfs other', 1, 'active', 'tenant', pg_temp.i('org_b')),
  (pg_temp.i('tpl_child'), 'wfs child', 1, 'active', 'tenant', pg_temp.i('org_a')), (pg_temp.i('tpl_open'), 'wfs open', 1, 'active', 'global', NULL);
INSERT INTO workflow_template_steps(id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled, metadata) VALUES
  (pg_temp.i('set'), pg_temp.i('tpl_a'), 1, 'set', 'success', 'context_set_defaults', 'v1', true, '{}'), (pg_temp.i('use'), pg_temp.i('tpl_a'), 2, 'use', 'success', 'context_set_defaults', 'v1', true, '{}'),
  (gen_random_uuid(), pg_temp.i('tpl_b'), 1, 'set', 'success', 'context_set_defaults', 'v1', true, '{"defaults":{"note":"x"}}'),
  (gen_random_uuid(), pg_temp.i('tpl_child'), 1, 'use', 'success', 'shipment_created_notification', 'v1', true, '{}'), (gen_random_uuid(), pg_temp.i('tpl_open'), 1, 'use', 'success', 'basket_assign', 'v1', true, '{}');
INSERT INTO clients(id, organization_id, name, slug, status) SELECT pg_temp.i('client_' || o), pg_temp.i('org_' || o), 'Client ' || o, 'wfs-' || pg_temp.i('client_' || o), 'active' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO senders(id, client_id, name, status) SELECT pg_temp.i('sender_' || o), pg_temp.i('client_' || o), 'Sender ' || o, 'active' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO recipients(id, organization_id, client_id, name, phone_number, email)
SELECT pg_temp.i('recipient_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 'Recipient ' || o, '+966500000000', 'recipient-' || o || '@example.test' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO addresses(id, organization_id, client_id, raw_input, city, province, validation_status)
SELECT pg_temp.i('address_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 'Street of ' || o, 'Riyadh', 'Riyadh', 'pending' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO shipments(id, organization_id, client_id, sender_id, recipient_id, destination_address_id, service_type, tracking_number, status)
SELECT pg_temp.i('shipment_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), pg_temp.i('sender_' || o), pg_temp.i('recipient_' || o), pg_temp.i('address_' || o), 'delivery', 'WRL' || upper(o) || left(pg_temp.i('shipment_' || o)::text, 8), 'pending' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO manual_review_tasks(id, organization_id, client_id, address_id, task_type, reason, status, queue_assignment, assigned_to)
SELECT pg_temp.i('review_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), pg_temp.i('address_' || o), 'geocoding', 'check', 'pending', 'address_ops', pg_temp.i('ops_' || o) FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO wfs(key, id) SELECT 'run_' || o, public.start_workflow_run(pg_temp.i('tpl_' || o), jsonb_build_object('organization_id', pg_temp.i('org_' || o), 'idempotency_key', gen_random_uuid())) FROM unnest(ARRAY['a', 'b']) o;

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

-- 1. Settlement batches and transfers -----------------------------------------------------------------------------------
INSERT INTO settlement_batches(id, organization_id, kind, scope_type, subject_type, subject_id, status, idempotency_key)
SELECT pg_temp.i('batch_' || o), pg_temp.i('org_' || o), 'cod', 'tenant', 'driver', pg_temp.i('ops_' || o), 'open', 'wfs-' || o FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO task_types(organization_id, key, name) SELECT pg_temp.i('org_' || o), 'wfs_task', 'Count' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO wfs(key, id) SELECT 'task_' || o, t.task_id FROM unnest(ARRAY['a', 'b']) o, LATERAL public.create_task_system_v1(jsonb_build_object('task_type_key', 'wfs_task', 'context', jsonb_build_object('organization_id', pg_temp.i('org_' || o)), 'idempotency_key', 'wfs-' || o)) t;
CREATE TEMP TABLE wfs_case(name text, handler text, metadata jsonb, field text, kind text, rest jsonb);
INSERT INTO wfs_case VALUES
  ('finance transfer', 'finance_transfer', '{"amount_path":"$.context.amount","currency":"SAR","from_account_type":"driver","to_account_type":"company","event_type":"cod_handover"}', 'settlement_batch_id', 'batch', '{"amount":25}'),
  ('settlement status', 'settlement_batch', '{"action":"transition","to_status":"locked","payload_path":"$.context"}', 'settlement_batch_id', 'batch', '{}'),
  ('variance check', 'variance_gate', '{"expected_task_context_key":"e","actual_task_context_key":"a"}', 'settlement_batch_id', 'batch', '{}'),
  ('bank statement', 'bank_statement_match', '{}', 'settlement_batch_id', 'batch', '{}');
CREATE FUNCTION pg_temp.books(o text) RETURNS text LANGUAGE sql AS $$
  SELECT concat_ws(' ', (SELECT count(*) FROM finance_events WHERE organization_id = pg_temp.i('org_' || o)), (SELECT string_agg(status, ',' ORDER BY id) FROM settlement_batches WHERE organization_id = pg_temp.i('org_' || o)), (SELECT count(*) FROM settlement_events WHERE organization_id = pg_temp.i('org_' || o)));
$$;
CREATE TEMP TABLE wfs_before AS SELECT pg_temp.books('b') AS books;
CREATE TEMP TABLE wfs_result AS SELECT c.name, k.whose, pg_temp.use(c.handler, c.metadata, c.rest || jsonb_build_object(c.field, pg_temp.i(CASE k.whose WHEN 'nobody' THEN 'missing' ELSE c.kind || '_b' END))) AS r
  FROM wfs_case c CROSS JOIN (VALUES ('nobody'), ('b')) k(whose);
SELECT is(b.r, n.r, name || ': a batch of another organization gets the answer of a missing one') FROM wfs_result b JOIN wfs_result n USING (name) WHERE b.whose = 'b' AND n.whose = 'nobody' ORDER BY name;
SELECT pg_temp.use('settlement_batch', '{"action":"create","payload_path":"$.context.new"}', jsonb_build_object('new', jsonb_build_object('organization_id', pg_temp.i('org_b'), 'kind', 'cod', 'scope_type', 'driver_shift', 'subject_type', 'driver', 'subject_id', pg_temp.i('ops_a'), 'window_start_at', now() - interval '1 day', 'window_end_at', now())));
SELECT is(pg_temp.books('b'), books, 'and the books of the other organization stay as they were') FROM wfs_before;
SELECT is((SELECT count(*)::int FROM settlement_batches WHERE organization_id = pg_temp.i('org_a')), 2, 'a new batch belongs to the organization of the run');
SELECT is(pg_temp.use(handler, metadata, rest || jsonb_build_object(field, pg_temp.i('batch_a')))->>'step', 'completed', name || ': works on an own batch') FROM wfs_case WHERE name IN ('finance transfer', 'settlement status') ORDER BY name;
SELECT is(pg_temp.books('a') LIKE '2 %locked%', true, 'two lines are in the own books, and the own batch is locked');
SELECT is(pg_temp.use('finance_transfer', '{"amount_task_context_key":"count","currency":"SAR","from_account_type":"driver","to_account_type":"company","event_type":"cod_handover"}', jsonb_build_object('count', jsonb_build_object('task_id', pg_temp.i('task_b')))),
  pg_temp.use('finance_transfer', '{"amount_task_context_key":"count","currency":"SAR","from_account_type":"driver","to_account_type":"company","event_type":"cod_handover"}', jsonb_build_object('count', jsonb_build_object('task_id', pg_temp.i('missing')))), 'an amount is not taken from a task of another organization');

-- 2. Settings changes -----------------------------------------------------------------------------------------------------
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type) VALUES (pg_temp.i('reviewer'), pg_temp.i('org_a'), 'reviewer-' || pg_temp.i('reviewer') || '@example.test', 'Reviewer', 'ops_admin', 'active', 'tenant');
INSERT INTO rbac_user_role_assignments(organization_id, user_id, role_id, assigned_by_user_id) SELECT organization_id, pg_temp.i('reviewer'), id, pg_temp.i('ops_a') FROM rbac_roles WHERE organization_id = pg_temp.i('org_a') AND key = 'ops_admin';
INSERT INTO workflow_templates(id, name, version, status, scope_type, scope_id) VALUES (pg_temp.i('tpl_s'), 'wfs approve', 1, 'active', 'tenant', pg_temp.i('org_a'));
INSERT INTO workflow_template_steps(id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled, metadata) VALUES
  (pg_temp.i('s1'), pg_temp.i('tpl_s'), 1, 'before', 'success', 'context_set_defaults', 'v1', true, '{}'),
  (pg_temp.i('s2'), pg_temp.i('tpl_s'), 2, 'review', 'success', 'manual_review', 'v1', true, '{"task_type": "settings_approval", "reason": "check", "sla_minutes": 60}'),
  (pg_temp.i('s3'), pg_temp.i('tpl_s'), 3, 'after', 'success', 'context_set_defaults', 'v1', true, '{}'), (pg_temp.i('s4'), pg_temp.i('tpl_s'), 4, 'apply', 'success', 'settings_apply', 'v1', true, '{}');
-- p_when: whether the run names the change before the review, so that the review is about it, or only after it.
CREATE FUNCTION pg_temp.change(p_requester text, p_reviewer text, p_when text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_version uuid; v_run uuid; v_review uuid; v_names jsonb; v_result text;
BEGIN
  PERFORM pg_temp.act(p_requester);
  SET LOCAL ROLE authenticated;
  SELECT x.settings_version_id INTO v_version FROM api.request_settings_change_v1('basket_policy', 'tenant', pg_temp.i(CASE p_requester WHEN 'ops_b' THEN 'org_b' ELSE 'org_a' END), '{"capacity_count":5}', 'x') x;
  RESET ROLE;
  v_names := jsonb_build_object('mode', 'overwrite', 'defaults', jsonb_build_object('resource_type', 'settings_version', 'resource_id', v_version));
  PERFORM pg_temp.act('ops_a');
  SET LOCAL ROLE authenticated;
  PERFORM api.ui_update_workflow_template_step_v1(jsonb_build_object('step_id', pg_temp.i(step), 'patch', jsonb_build_object('metadata', CASE WHEN step = p_when THEN v_names ELSE '{"defaults":{"note":"x"}}'::jsonb END))) FROM unnest(ARRAY['s1', 's3']) step;
  v_run := (api.ui_start_workflow_run_v1(pg_temp.i('tpl_s'), jsonb_build_object('n', gen_random_uuid()))->>'workflow_run_id')::uuid;
  RESET ROLE;
  PERFORM pg_temp.act(NULL);
  PERFORM public.progress_workflow_run(v_run) FROM generate_series(1, 2);
  SELECT id INTO v_review FROM public.manual_review_tasks WHERE metadata->>'workflow_run_id' = v_run::text;
  PERFORM pg_temp.act(p_reviewer);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM api.resolve_manual_review_task_v1(v_review, 'approved', 'ok');
  EXCEPTION WHEN others THEN
    v_result := SQLERRM;
  END;
  RESET ROLE;
  PERFORM pg_temp.act(NULL);
  IF v_result IS NULL THEN
    PERFORM public.progress_workflow_run(v_run) FROM generate_series(1, 2);
    SELECT failure_reason INTO v_result FROM public.workflow_runs WHERE id = v_run;
  END IF;
  RETURN concat(CASE WHEN EXISTS (SELECT 1 FROM public.settings WHERE settings_version_id = v_version) THEN 'in use' ELSE 'not in use: ' END, regexp_replace(v_result, '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}', 'id', 'g'));
END;
$$;
SELECT is(pg_temp.change(requester, reviewer, moment), result, what) FROM (VALUES
  ('ops_a', 'reviewer', 's1', 'in use', 'a change that a second person approved is applied'),
  ('ops_a', 'ops_a', 's1', 'not in use: resolve_manual_review_task_v1 cannot resolve your own request', 'nobody approves their own change'),
  ('ops_a', 'ops_a', 's3', 'not in use: settings_apply: manual review is not about a settings version', 'also not with a review about something else'),
  ('ops_a', 'reviewer', 's3', 'not in use: settings_apply: manual review is not about a settings version', 'a second person does not approve it that way either'),
  ('ops_b', 'ops_a', 's1', 'not in use: settings_apply: settings_versions row not found for id=id', 'a change of another organization is a missing one')) v(requester, reviewer, moment, result, what);

SELECT * FROM finish();
ROLLBACK;
