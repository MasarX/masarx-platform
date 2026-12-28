-- pgTAP: the route stop, dispatch exception and route plan steps of a workflow act only on records of the organization of the run.
-- The administrator of tenant A sets up the steps. A record of tenant B gets the answer of a record that does not exist, and tenant B
-- stays as it was.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(29);

CREATE TEMP TABLE wrs(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO wrs(key) SELECT unnest(ARRAY['org_a', 'org_b', 'ops_a', 'ops_b', 'tpl_a', 'set', 'use', 'client_a', 'client_b', 'sender_a', 'sender_b', 'recipient_a', 'recipient_b', 'address_a', 'address_b', 'shipment_a', 'shipment_b', 'stop_a', 'stop_b', 'plan_a', 'plan_b', 'review_a', 'review_b', 'review_mixed', 'file_b', 'box_b', 'staff', 'event_b', 'missing']);
GRANT SELECT ON wrs TO authenticated;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM wrs WHERE key = $1 $$;
CREATE FUNCTION pg_temp.act(p_key text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', pg_temp.i(p_key),
           'role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END))::text, true),
         set_config('request.jwt.claim.sub', COALESCE(pg_temp.i(p_key)::text, ''), true),
         set_config('request.jwt.claim.role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END, true);
$$;

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations(id, name, slug) SELECT id, 'Step ' || key, 'wrs-' || id FROM wrs WHERE key LIKE 'org\__';
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT pg_temp.i('ops_' || o), pg_temp.i('org_' || o), 'ops-' || pg_temp.i('ops_' || o) || '@example.test', 'Ops', 'ops_admin', 'active', 'tenant'
  FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
VALUES (pg_temp.i('staff'), '00000000-0000-0000-0000-000000000000', 'staff-' || pg_temp.i('staff') || '@example.test', 'Staff', 'super_admin', 'active', 'platform');
SELECT provision_rbac_roles_from_templates_v1(pg_temp.i('org_' || o), ARRAY['ops_admin'], pg_temp.i('ops_' || o)) FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO rbac_user_role_assignments(organization_id, user_id, role_id, assigned_by_user_id)
SELECT r.organization_id, u.id, r.id, u.id
  FROM users u JOIN rbac_roles r ON r.organization_id = u.organization_id AND r.key = 'ops_admin'
 WHERE u.id IN (pg_temp.i('ops_a'), pg_temp.i('ops_b'))
ON CONFLICT DO NOTHING;
INSERT INTO workflow_templates(id, name, version, status, scope_type, scope_id) VALUES (pg_temp.i('tpl_a'), 'wrs steps', 1, 'active', 'tenant', pg_temp.i('org_a'));
INSERT INTO workflow_template_steps(id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled, metadata) VALUES
  (pg_temp.i('set'), pg_temp.i('tpl_a'), 1, 'set', 'success', 'context_set_defaults', 'v1', true, '{}'), (pg_temp.i('use'), pg_temp.i('tpl_a'), 2, 'use', 'success', 'context_set_defaults', 'v1', true, '{}');
INSERT INTO clients(id, organization_id, name, slug, status) SELECT pg_temp.i('client_' || o), pg_temp.i('org_' || o), 'Client ' || o, 'wrs-' || pg_temp.i('client_' || o), 'active' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO senders(id, client_id, name, status) SELECT pg_temp.i('sender_' || o), pg_temp.i('client_' || o), 'Sender ' || o, 'active' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO recipients(id, organization_id, client_id, name, phone_number, email)
SELECT pg_temp.i('recipient_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 'Recipient ' || o, '+966500000000', 'recipient-' || o || '@example.test' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO addresses(id, organization_id, client_id, raw_input, city, province, validation_status)
SELECT pg_temp.i('address_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 'Street of ' || o, 'Riyadh', 'Riyadh', 'pending' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO shipments(id, organization_id, client_id, sender_id, recipient_id, destination_address_id, service_type, tracking_number, status)
SELECT pg_temp.i('shipment_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), pg_temp.i('sender_' || o), pg_temp.i('recipient_' || o), pg_temp.i('address_' || o), 'delivery', 'WRS' || upper(o) || left(pg_temp.i('shipment_' || o)::text, 8), 'pending' FROM unnest(ARRAY['a', 'b']) o;
CREATE FUNCTION pg_temp.use(p_handler text, p_metadata jsonb, p_values jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE v_run uuid;
BEGIN
  UPDATE public.workflow_template_steps SET metadata = '{}' WHERE id = pg_temp.i('use');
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
  RETURN (SELECT jsonb_build_object('step', s.step_status, 'answer', regexp_replace(concat(s.last_error, s.operation_result - 'settings_resolution_id'), '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}', 'id', 'g'))
    FROM public.workflow_run_steps s WHERE s.workflow_run_id = v_run AND s.sequence_order = 2);
END;
$$;

UPDATE shipments SET status = 'out_for_delivery', box_count = 2 WHERE id IN (pg_temp.i('shipment_a'), pg_temp.i('shipment_b'));
SELECT pg_temp.act(NULL);
-- Each tenant has a route with one stop, a frozen route plan for the same shipment and a review task for it.
CREATE TEMP TABLE wrs_review(o text, task_id uuid);
CREATE TEMP TABLE wrs_route AS SELECT o, r.route_run_id, r.stop_ids[1] AS stop_id FROM unnest(ARRAY['a', 'b']) o, LATERAL create_route_run_v1(jsonb_build_object('organization_id', pg_temp.i('org_' || o), 'status', 'in_progress', 'driver_user_id', pg_temp.i('ops_' || o),
  'stops', jsonb_build_array(jsonb_build_object('client_id', pg_temp.i('client_' || o), 'shipment_id', pg_temp.i('shipment_' || o))))) r;
UPDATE wrs SET id = r.stop_id FROM wrs_route r WHERE wrs.key = 'stop_' || r.o;
CREATE TEMP TABLE wrs_plan AS SELECT o, p.route_plan_id FROM unnest(ARRAY['a', 'b']) o, LATERAL create_route_plan_v1(jsonb_build_object('organization_id', pg_temp.i('org_' || o), 'requested_by_user_id', pg_temp.i('ops_' || o), 'planned_date', '2026-04-03', 'idempotency_key', 'wrs-' || o,
  'solution', jsonb_build_object('stops', jsonb_build_array(jsonb_build_object('client_id', pg_temp.i('client_' || o), 'shipment_id', pg_temp.i('shipment_' || o), 'stop_kind', 'delivery', 'sequence_order', 1))))) p;
UPDATE wrs SET id = p.route_plan_id FROM wrs_plan p WHERE wrs.key = 'plan_' || p.o;
SELECT f.status FROM wrs_plan p, LATERAL freeze_route_plan_v1(jsonb_build_object('route_plan_id', p.route_plan_id, 'idempotency_key', 'wrs-freeze-' || p.o)) f;
INSERT INTO wrs_review SELECT o, t.task_id FROM unnest(ARRAY['a', 'b']) o, LATERAL create_task_system_v1(jsonb_build_object('task_type_key', 'dispatch_exception_review', 'idempotency_key', 'wrs-review-' || o, 'actor_system', 'test', 'resource_type', 'shipment', 'resource_id', pg_temp.i('shipment_' || o),
  'context', jsonb_build_object('organization_id', pg_temp.i('org_' || o), 'client_id', pg_temp.i('client_' || o), 'sender_id', pg_temp.i('sender_' || o)))) t;
-- A review task of tenant A can name a shipment of tenant B.
INSERT INTO wrs_review SELECT 'mixed', t.task_id FROM create_task_system_v1(jsonb_build_object('task_type_key', 'dispatch_exception_review', 'idempotency_key', 'wrs-review-mixed', 'actor_system', 'test', 'resource_type', 'shipment', 'resource_id', pg_temp.i('shipment_b'),
  'context', jsonb_build_object('organization_id', pg_temp.i('org_a')))) t;
UPDATE wrs SET id = r.task_id FROM wrs_review r WHERE wrs.key = 'review_' || r.o;
INSERT INTO shipment_boxes(id, shipment_id, organization_id, client_id, box_number, barcode) VALUES (pg_temp.i('box_b'), pg_temp.i('shipment_b'), pg_temp.i('org_b'), pg_temp.i('client_b'), 1, 'WRS-' || pg_temp.i('box_b') || ':1');
INSERT INTO artifacts(id, organization_id, storage_bucket, storage_key) VALUES (pg_temp.i('file_b'), pg_temp.i('org_b'), 'artifacts', 'wrs/' || pg_temp.i('file_b'));
INSERT INTO shipment_actions(shipment_id, organization_id, client_id, action_type, action_category, canonical_status, "timestamp", action_data)
VALUES (pg_temp.i('shipment_b'), pg_temp.i('org_b'), pg_temp.i('client_b'), 'status_update', 'operational', 'out_for_delivery', now(), jsonb_build_object('task_event_id', pg_temp.i('event_b')));

CREATE FUNCTION pg_temp.finish_stop(p_stop text, p_payload jsonb) RETURNS jsonb LANGUAGE sql AS $$
  SELECT pg_temp.use('route_stop_finalize', '{}', jsonb_build_object('resource_type', 'route_stop', 'resource_id', pg_temp.i(p_stop), 'payload', jsonb_build_object('task_event_payload', '{"status_reason":"customer_refused"}'::jsonb) || p_payload));
$$;
CREATE FUNCTION pg_temp.finish_with(p_event jsonb) RETURNS jsonb LANGUAGE sql AS $$ SELECT pg_temp.finish_stop('stop_a', jsonb_build_object('task_event_payload', p_event)); $$;
CREATE FUNCTION pg_temp.settle_review(p_task text, p_action text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT pg_temp.use('dispatch_exception_resolution_apply', '{}', jsonb_build_object('dispatch_exception_review_task_id', pg_temp.i(p_task), 'resolution_action', p_action));
$$;
CREATE FUNCTION pg_temp.apply_plan(p_plan text) RETURNS jsonb LANGUAGE sql AS $$ SELECT pg_temp.use('route_plan_apply', '{}', jsonb_build_object('route_plan_id', pg_temp.i(p_plan))); $$;
-- What the task for a stop says, apart from the ids of the run and the task.
CREATE FUNCTION pg_temp.stop_task(p_handler text, p_stop text) RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.use(p_handler, jsonb_build_object('items_jsonpath', '$.items', 'task_type_key', 'route_stop_execute', 'resource_type', 'route_stop', 'resource_id_path', '$.context.resource_id'),
    jsonb_build_object('items', jsonb_build_array(pg_temp.i(p_stop)), 'resource_type', 'route_stop', 'resource_id', pg_temp.i(p_stop)));
  RETURN (SELECT t.metadata - ARRAY['parent_workflow_run_id', 'parent_workflow_step_id'] FROM workflow_run_steps s JOIN tasks t ON t.id::text = COALESCE(s.operation_result->>'task_id', s.operation_result #>> '{task_ids,0}')
    WHERE s.handler_key = p_handler AND t.organization_id = pg_temp.i('org_a') AND t.resource_id = pg_temp.i(p_stop));
END;
$$;
CREATE FUNCTION pg_temp.state_of(p_org uuid) RETURNS text LANGUAGE sql AS $$
  SELECT concat_ws(' ', (SELECT string_agg(md5(s::text), ',' ORDER BY s.id) FROM shipments s WHERE s.organization_id = p_org), (SELECT string_agg(md5(a::text), ',' ORDER BY a.id) FROM shipment_actions a WHERE a.organization_id = p_org),
    (SELECT string_agg(md5(r::text), ',' ORDER BY r.id) FROM route_runs r WHERE r.organization_id = p_org), (SELECT string_agg(md5(r::text), ',' ORDER BY r.id) FROM route_stops r WHERE r.organization_id = p_org),
    (SELECT string_agg(md5(p::text), ',' ORDER BY p.id) FROM route_plans p WHERE p.organization_id = p_org), (SELECT string_agg(md5(t::text), ',' ORDER BY t.id) FROM tasks t WHERE t.organization_id = p_org));
$$;
CREATE TEMP TABLE wrs_state(state text);
CREATE FUNCTION pg_temp.b_unchanged(p_name text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_line text := is(pg_temp.state_of(pg_temp.i('org_b')), (SELECT state FROM wrs_state), p_name);
BEGIN
  UPDATE wrs_state SET state = pg_temp.state_of(pg_temp.i('org_b'));
  RETURN v_line;
END;
$$;
INSERT INTO wrs_state SELECT pg_temp.state_of(pg_temp.i('org_b'));

-- Records of another organization.
SELECT is(pg_temp.finish_stop('stop_b', '{}'), pg_temp.finish_stop('missing', '{}'), 'a stop of another organization gets the answer of a missing one');
SELECT pg_temp.b_unchanged('its shipment, history, route and tasks stay as they were');
SELECT is(pg_temp.settle_review('review_b', 'cancel'), pg_temp.settle_review('missing', 'cancel'), 'a review task of another organization gets the answer of a missing one');
SELECT pg_temp.b_unchanged('its shipment history and task stay as they were');
SELECT is(pg_temp.settle_review('review_b', 'reattempt'), pg_temp.settle_review('missing', 'reattempt'), 'also for an action that creates a task');
SELECT pg_temp.b_unchanged('and no task is created');
SELECT is(pg_temp.settle_review('review_mixed', 'return_to_sender'), pg_temp.settle_review('missing', 'return_to_sender'), 'an own review task for a shipment of another organization too');
SELECT is(pg_temp.apply_plan('plan_b'), pg_temp.apply_plan('missing'), 'a route plan of another organization gets the answer of a missing one');
SELECT pg_temp.b_unchanged('its plan stays frozen and no route is created');
SELECT is(pg_temp.stop_task(handler, 'stop_b'), pg_temp.stop_task(handler, 'missing'), handler || ' gives a task for a stop of another organization no more than one for a missing stop')
  FROM unnest(ARRAY['task_enqueue_many', 'task_enqueue']) handler;
INSERT INTO wrs_review SELECT 'direct', t.task_id FROM create_task_system_v1(jsonb_build_object('task_type_key', 'route_stop_execute', 'idempotency_key', 'wrs-direct', 'actor_system', 'test', 'resource_type', 'route_stop', 'resource_id', pg_temp.i('stop_b'),
  'context', jsonb_build_object('organization_id', pg_temp.i('org_a')))) t;
SELECT is((SELECT metadata - 'actor_system' FROM tasks WHERE id = (SELECT task_id FROM wrs_review WHERE o = 'direct')), '{}'::jsonb, 'and so does a task that no workflow creates');

-- Own records. The route goes to a partner fleet: the route, the stop and the shipment stay with the operator.
SELECT is(a.assignment_mode, 'partner_fleet', 'the own route is handed to a partner fleet') FROM assign_route_run_v1(jsonb_build_object('route_run_id', (SELECT route_run_id FROM wrs_route WHERE o = 'a'), 'partner_id', 'partner-1', 'partner_name', 'Partner', 'actor_user_id', pg_temp.i('ops_a'))) a;
SELECT throws_like(format('SELECT assign_route_run_v1(%L)', jsonb_build_object('route_run_id', (SELECT route_run_id FROM wrs_route WHERE o = 'a'), 'driver_user_id', pg_temp.i('ops_b'))), '%is not active inside organization%', 'a driver of another organization cannot get the route');
SELECT is(pg_temp.apply_plan('plan_a')->>'step', 'completed', 'an own route plan is applied');
SELECT is(pg_temp.settle_review('review_a', 'cancel')->>'step', 'completed', 'an own review task is resolved');
SELECT is((SELECT count(*)::int FROM shipment_actions WHERE shipment_id = pg_temp.i('shipment_a') AND action_type = 'cancel_requested'), 1, 'and the history of its shipment says so');
SELECT is(pg_temp.finish_with(jsonb_build_object('status_reason', 'partial_delivery', 'delivered_box_ids', jsonb_build_array(pg_temp.i('box_b')))), pg_temp.finish_with(jsonb_build_object('status_reason', 'partial_delivery', 'delivered_box_ids', jsonb_build_array(pg_temp.i('missing')))), 'a box of another organization gets the answer of a missing one');
SELECT is(pg_temp.finish_with(jsonb_build_object('status_reason', 'customer_refused', 'artifact_ids', jsonb_build_array(pg_temp.i('file_b')))), pg_temp.finish_with(jsonb_build_object('status_reason', 'customer_refused', 'artifact_ids', jsonb_build_array(pg_temp.i('missing')))), 'and so does a proof file');
SELECT is(pg_temp.finish_stop('stop_a', '{}')->>'step', 'completed', 'an own stop on the route of the partner fleet is finished');
SELECT is((SELECT status FROM shipments WHERE id = pg_temp.i('shipment_a')), 'return_to_origin', 'and its shipment has the new status');
SELECT is(pg_temp.stop_task(handler, 'stop_a') #>> '{customer,name}', 'Recipient a', handler || ' gives the task for a stop on the route of the partner fleet its contact details') FROM unnest(ARRAY['task_enqueue_many', 'task_enqueue']) handler;

-- What a run says about its own stop.
SELECT is(pg_temp.finish_with(jsonb_build_object('status_reason', 'customer_refused', 'otp_confirmed', true, 'otp_last4', '1234', 'task_event_id', pg_temp.i('event_b')))->>'step', 'completed', 'an own stop with the task event of another organization is finished');
SELECT pg_temp.b_unchanged('but the proof does not go to the shipment of the other organization');
SELECT is((SELECT metadata #>> '{delivery_completion,otp_last4}' FROM shipments WHERE id = pg_temp.i('shipment_a')), '1234', 'it goes to the own shipment');
SELECT pg_temp.finish_stop('stop_a', jsonb_build_object('actor_user_id', pg_temp.i(who))) FROM unnest(ARRAY['ops_a', 'ops_b', 'staff']) who;
SELECT is(EXISTS (SELECT 1 FROM shipment_actions WHERE shipment_id = pg_temp.i('shipment_a') AND performed_by_user_id = pg_temp.i(who)), named, 'the history ' || CASE WHEN named THEN 'names ' ELSE 'does not name ' END || label)
  FROM (VALUES ('ops_a', true, 'an own person'), ('ops_b', false, 'a person of another organization'), ('staff', true, 'staff of the platform')) v(who, named, label);

SELECT * FROM finish();
ROLLBACK;
