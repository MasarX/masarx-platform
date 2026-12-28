-- pgTAP: a workflow step finds a record by its id only in the organization of its run. The administrator of tenant A sets up
-- two steps: one writes an id into the run, the other uses it. An id of tenant B gets the answer of an id that names nothing,
-- and tenant B stays as it was. The same id of tenant A works.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(112);

CREATE TEMP TABLE wrl(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO wrl(key) SELECT unnest(ARRAY['org_a', 'org_b', 'ops_a', 'ops_b', 'staff', 'tpl_a', 'set', 'use', 'tpl_b', 'tpl_child', 'tpl_open', 'client_a', 'client_b', 'sender_a', 'sender_b', 'recipient_a', 'recipient_b', 'address_a', 'address_b', 'shipment_a', 'shipment_b', 'review_a', 'review_b', 'zone_a', 'zone_b', 'branch_a', 'branch_b', 'source_a', 'source_b', 'provider_a', 'provider_b', 'map_a', 'map_b', 'review_open', 'review_new', 'address_new', 'missing']);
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
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
VALUES (pg_temp.i('staff'), '00000000-0000-0000-0000-000000000000', 'staff-' || pg_temp.i('staff') || '@example.test', 'Staff', 'super_admin', 'active', 'platform');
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
SELECT is(pg_temp.use('shipment_created_notification', '{}', jsonb_build_object('shipment', jsonb_build_object('id', id), 'shipment_id', pg_temp.i('shipment_a')))->>'answer' LIKE '%"queued": true%', true, 'the message goes to the own shipment when the document says ' || label)
  FROM (VALUES ('ERP-12', 'ERP-12'), (pg_temp.i('shipment_b')::text, 'an id of the partner')) v(id, label);
SELECT alike(pg_temp.use('label_job', '{"action":"enqueue"}', jsonb_build_object('transformed_payload', pg_temp.document('b')))->>'answer', 'execute_label_job_v1: shipment_id not available%', 'a label job says that it has no shipment');
SELECT is(pg_temp.use('basket_assign', '{}', jsonb_build_object('transformed_payload', pg_temp.document('b') || jsonb_build_object('shipment_id', pg_temp.i('shipment_b')), 'shipment_id', pg_temp.i('shipment_a')))->>'answer' LIKE '%"assigned": true%', true, 'the own shipment of the run counts, not that of the document');
SELECT is(pg_temp.use('shipment_created_notification', '{}', jsonb_build_object('shipment_id', pg_temp.i('shipment_a'), 'payload', '{"resource":{"metadata":{"recipient_id":"ERP-12"}}}'::jsonb))->>'step', 'completed', 'an id of another system is no error');
SELECT is(pg_temp.state_of('b'), state, 'and the partner stays as it was') FROM wrl_before;

-- 4. Child, scheduled and platform runs -------------------------------------------------------------------------------------
SELECT pg_temp.use('start_workflow', jsonb_build_object('child_workflow_template_id', pg_temp.i('tpl_child')), jsonb_build_object('shipment_id', pg_temp.i('shipment_' || o))) FROM unnest(ARRAY['a', 'b']) o;
CREATE TEMP TABLE wrl_child AS SELECT r.id, w.key FROM workflow_runs r JOIN wrl w ON w.id::text = r.context->>'shipment_id' WHERE r.workflow_template_id = pg_temp.i('tpl_child');
SELECT public.progress_workflow_run(id) FROM wrl_child;
SELECT is(s.operation_result->>'reason', CASE key WHEN 'shipment_b' THEN 'shipment_missing' END, 'a child run looks for ' || key) FROM wrl_child c JOIN workflow_run_steps s ON s.workflow_run_id = c.id ORDER BY key;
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
SELECT is(pg_temp.scheduled(o), CASE o WHEN 'b' THEN 'shipment_missing' END, 'a scheduled run looks for the shipment of ' || o) FROM unnest(ARRAY['a', 'b']) o;
CREATE FUNCTION pg_temp.found_by(p_org text, p_table regclass, p_key text) RETURNS boolean LANGUAGE sql AS $$
  SELECT public.workflow_run_record_id_v1(jsonb_populate_record(NULL::public.workflow_runs, jsonb_build_object('workflow_template_id', pg_temp.i('tpl_open'), 'context', jsonb_strip_nulls(jsonb_build_object('organization_id', COALESCE(pg_temp.i(p_org)::text, p_org))))), p_table, pg_temp.i(p_key)::text) IS NOT NULL;
$$;
SELECT is(pg_temp.found_by(org, tab, key), result, concat_ws(' ', COALESCE(org, 'a run without an organization'), 'and', key, 'in', COALESCE(tab::text, 'no table'))) FROM (VALUES ('org_a', 'public.shipments'::regclass, 'shipment_a', true), ('org_a', 'public.shipments', 'shipment_b', false),
  ('org_a', 'public.workflow_runs', 'run_a', true), ('org_a', 'public.workflow_runs', 'run_b', false), ('00000000-0000-0000-0000-000000000000', 'public.shipments', 'shipment_b', true),
  ('00000000-0000-0000-0000-000000000000', 'public.shipments', 'missing', false), (NULL, 'public.shipments', 'shipment_b', false), ('org_a', NULL, 'shipment_a', false), ('org_a', 'public.senders', 'sender_a', true), ('org_a', 'public.senders', 'sender_b', false),
  ('org_a', 'public.users', 'ops_a', true), ('org_a', 'public.users', 'ops_b', false), ('org_a', 'public.users', 'staff', true)) v(org, tab, key, result);
SELECT ok(NOT has_function_privilege(role, fn, 'EXECUTE'), role || ' cannot ask whose record it is') FROM unnest(ARRAY['anon', 'authenticated']) role, unnest(ARRAY['public.workflow_run_record_id_v1(public.workflow_runs, regclass, text)', 'public.settings_scope_id_in_organization_v1(text, uuid, uuid)']) fn;

-- 5. Settings, zones and people of another organization ---------------------------------------------------------------------
INSERT INTO zones(id, organization_id, name, slug, is_active) SELECT pg_temp.i('zone_' || o), pg_temp.i('org_' || o), 'Zone ' || o, 'wrl-' || pg_temp.i('zone_' || o), true FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO branches(id, organization_id, code, name, is_active) SELECT pg_temp.i('branch_' || o), pg_temp.i('org_' || o), 'wrl-' || o, 'Branch ' || o, true FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO branch_zones(branch_id, zone_id) SELECT pg_temp.i('branch_' || o), pg_temp.i('zone_' || o) FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO providers(id, organization_id, name, provider_type) SELECT pg_temp.i('provider_' || o), pg_temp.i('org_' || o), 'wrl ' || o, 'geocoding' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO mapping_configs(id, organization_id, mapping_type, mapping_key, mapping_config) SELECT pg_temp.i('map_' || o), pg_temp.i('org_' || o), 'webhook_inbound', 'wrl-' || o, '{}' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO webhook_sources(id, organization_id, source_identifier, name, provider_type, auth_token_hash, sender_id, mapping_config_id, enabled)
SELECT pg_temp.i('source_' || o), pg_temp.i('org_' || o), 'wrl-' || pg_temp.i('source_' || o), 'Source ' || o, 'generic', md5(random()::text), pg_temp.i('sender_' || o), pg_temp.i('map_' || o), true FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO addresses(id, organization_id, client_id, raw_input, city, province, validation_status)
VALUES (pg_temp.i('address_new'), pg_temp.i('org_a'), pg_temp.i('client_a'), 'Street without a shipment', 'Riyadh', 'Riyadh', 'pending');
INSERT INTO manual_review_tasks(id, organization_id, client_id, address_id, task_type, reason, status, queue_assignment)
SELECT pg_temp.i(k), pg_temp.i('org_a'), pg_temp.i('client_a'), pg_temp.i('address_a'), 'geocoding', 'check', 'pending', 'address_ops' FROM unnest(ARRAY['review_open', 'review_new']) k;
INSERT INTO wrl(key, id) VALUES ('job_a', request_label_generation(pg_temp.i('shipment_a'), 'shipping', NULL, 'workflow', NULL, 'primary'));
CREATE FUNCTION pg_temp.setting(p_category text, p_type text, p_scope text, p_value jsonb) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_version uuid := gen_random_uuid(); v_value jsonb := (SELECT cached_value FROM public.settings WHERE category = p_category AND scope_type = 'global') || p_value;
BEGIN
  INSERT INTO public.settings_versions(id, category, scope_type, scope_id, version, value, schema_version, change_reason, approved_at, effective_from)
  VALUES (v_version, p_category, p_type, pg_temp.i(p_scope), 1, v_value, 1, 'pgTAP', now(), now());
  INSERT INTO public.settings(category, scope_type, scope_id, settings_version_id, cached_value) VALUES (p_category, p_type, pg_temp.i(p_scope), v_version, v_value);
END;
$$;
SELECT pg_temp.setting('workflow_defaults', split_part(key, '_', 1), key, jsonb_build_object('poll_seconds', n, 'poll_seconds_min', n, 'poll_seconds_max', n))
  FROM (VALUES ('client_b', 175), ('sender_b', 177), ('source_b', 178), ('sender_a', 163), ('source_a', 164)) v(key, n);
SELECT pg_temp.setting('workflow_defaults', 'resource', 'provider_' || o, jsonb_build_object('poll_seconds', n, 'poll_seconds_min', n, 'poll_seconds_max', n)) FROM (VALUES ('a', 165), ('b', 179)) v(o, n);
SELECT pg_temp.setting('geocoding_policy', 'sender', 'sender_b', '{"provider_priority":["provider_of_b"]}');
SELECT pg_temp.setting('basket_policy', 'tenant', 'org_a', '{"enabled":true,"require_zone":true,"create_if_missing":false,"group_by_branch":true}');

CREATE TEMP TABLE wrl_scope(name text, handler text, metadata text, field_values text, kind text);
INSERT INTO wrl_scope SELECT step || ' and the settings of a ' || kind, step, metadata, format('{%s"%s":"?"}', own, field), kind
  FROM (VALUES ('label_job', jsonb_build_object('action', 'wait', 'label_job_id', pg_temp.i('job_a'))::text, ''), ('manual_review_assign', '{}', format('"manual_review_task_id":"%s",', pg_temp.i('review_new'))),
    ('manual_review_resolve', '{}', format('"manual_review_task_id":"%s",', pg_temp.i('review_new'))), ('wait_workflow', '{}', format('"latest_child_workflow_run_id":"%s",', pg_temp.i('run_a')))) s(step, metadata, own)
  CROSS JOIN (VALUES ('sender', 'sender_id'), ('source', 'webhook_source_id'), ('provider', 'provider_id')) k(kind, field)
 WHERE NOT (step = 'label_job' AND kind = 'provider');
INSERT INTO wrl_scope VALUES ('geocoding by a provider', 'provider_dispatch', '{}', format('{"address_id":"%s","sender_id":"?"}', pg_temp.i('address_new')), 'sender'),
  ('address review', 'geocode_manual_review_enqueue', '{}', format('{"address_id":"%s","client_id":"%s","sender_id":"?","geocoding":{"manual_review_required":true}}', pg_temp.i('address_new'), pg_temp.i('client_a')), 'sender'),
  ('basket with the zone of the route', 'basket_assign', '{}', format('{"shipment_id":"%s","routing":{"zone_id":"?"}}', pg_temp.i('shipment_a')), 'zone'),
  ('basket with the zone of the shipment', 'basket_assign', '{}', format('{"shipment_id":"%s","shipment":{"zone_id":"?"}}', pg_temp.i('shipment_a')), 'zone'),
  ('reviewer', 'manual_review_assign', '{"assigned_to":"?"}', format('{"manual_review_task_id":"%s"}', pg_temp.i('review_open')), 'ops');
CREATE TEMP TABLE wrl_scope_result AS SELECT c.name, c.handler, k.whose, pg_temp.use(c.handler, replace(c.metadata, '?', x.id::text)::jsonb, replace(c.field_values, '?', x.id::text)::jsonb) AS r
  FROM wrl_scope c CROSS JOIN (VALUES ('nobody'), ('b'), ('a')) k(whose) CROSS JOIN LATERAL (SELECT pg_temp.i(CASE k.whose WHEN 'nobody' THEN 'missing' ELSE c.kind || '_' || k.whose END) AS id) x;
SELECT is(b.r, n.r, b.name || ': another organization is like nobody') FROM wrl_scope_result b JOIN wrl_scope_result n USING (name) WHERE b.whose = 'b' AND n.whose = 'nobody' ORDER BY b.name;
SELECT isnt(a.r, n.r, a.name || ': the own one counts') FROM wrl_scope_result a JOIN wrl_scope_result n USING (name) WHERE a.whose = 'a' AND n.whose = 'nobody' AND name NOT IN ('geocoding by a provider', 'address review') ORDER BY a.name;
SELECT is((SELECT assigned_to FROM manual_review_tasks WHERE id = pg_temp.i('review_open')), pg_temp.i('ops_a'), 'the review is with a person of its organization');
SELECT pg_temp.use('manual_review_assign', jsonb_build_object('assigned_to', pg_temp.i('staff')), jsonb_build_object('manual_review_task_id', pg_temp.i('review_open')));
SELECT is((SELECT assigned_to FROM manual_review_tasks WHERE id = pg_temp.i('review_open')), pg_temp.i('staff'), 'and staff of the platform can take it');

CREATE FUNCTION pg_temp.poll(p_fn text, p_org text, p_field text, p_key text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_poll text;
BEGIN
  EXECUTE format('SELECT value->>''poll_seconds'' FROM public.%I(''workflow_defaults'', $1)', p_fn) INTO v_poll
    USING jsonb_strip_nulls(jsonb_build_object('organization_id', COALESCE(pg_temp.i(p_org)::text, p_org), p_field, pg_temp.i(p_key)));
  RETURN v_poll;
EXCEPTION WHEN insufficient_privilege THEN
  RETURN 'refused';
END;
$$;
SELECT pg_temp.act(NULL);
SELECT is(pg_temp.poll(fn, org, field, key), COALESCE(want, (SELECT cached_value->>'poll_seconds' FROM settings WHERE category = 'workflow_defaults' AND scope_type = 'global')), concat_ws(' ', fn, 'with', COALESCE(org, 'no organization'), 'and', key))
  FROM unnest(ARRAY['resolve_settings_row_from_context', 'resolve_settings_row_from_policy_context_v1']) fn
  CROSS JOIN (VALUES ('org_a', 'client_id', 'client_b', NULL), ('org_a', 'sender_id', 'sender_b', NULL), ('org_a', 'webhook_source_id', 'source_b', NULL), ('org_a', 'resource_id', 'provider_b', NULL), ('org_a', 'sender_id', 'missing', NULL),
    ('org_a', 'sender_id', 'sender_a', '163'), ('org_a', 'webhook_source_id', 'source_a', '164'), ('org_a', 'resource_id', 'provider_a', '165'),
    ('00000000-0000-0000-0000-000000000000', 'sender_id', 'sender_b', '177'), (NULL, 'sender_id', 'sender_b', '177')) v(org, field, key, want);
SELECT pg_temp.act('ops_a');
SELECT is(pg_temp.poll('resolve_settings_row_from_context', 'org_a', 'sender_id', key), want, 'a signed-in user and ' || key) FROM (VALUES ('sender_b', 'refused'), ('missing', 'refused'), ('sender_a', '163')) v(key, want);

SELECT * FROM finish();
ROLLBACK;
