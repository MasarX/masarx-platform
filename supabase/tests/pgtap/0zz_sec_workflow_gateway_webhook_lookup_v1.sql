-- pgTAP: the gateway and webhook steps of a workflow, and the handling of a provider answer, act only on records of the organization of the run.
-- The administrator of tenant A sets up the steps. A record of tenant B gets the answer of a record that does not exist, and tenant B
-- stays as it was. The own records of a tenant keep working.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(77);

CREATE TEMP TABLE wrg(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO wrg(key) SELECT unnest(ARRAY['free', 'plain', 'org_a', 'org_b', 'ops_a', 'ops_b', 'tpl_a', 'set', 'use', 'client_a', 'client_b', 'sender_a', 'sender_b', 'recipient_a', 'recipient_b', 'address_a', 'address_b', 'shipment_a', 'shipment_b', 'staff', 'provider_a', 'provider_b', 'source_a', 'source_b', 'reply_a', 'reply_b', 'policy_a', 'policy_b', 'event_a', 'event_b', 'hook_a', 'hook_b', 'message_a', 'message_b', 'cancel_a', 'cancel_b', 'update_a', 'update_b', 'create_a', 'create_b', 'log_b', 'tpl_next', 'tpl_create', 'mapping', 'provider_shared', 'wait_a', 'wait_b', 'wait_c', 'wait_d', 'wait_e', 'old_run', 'old_step', 'missing']);
GRANT SELECT ON wrg TO authenticated;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM wrg WHERE key = $1 $$;
CREATE FUNCTION pg_temp.act(p_key text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', pg_temp.i(p_key),
           'role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END))::text, true),
         set_config('request.jwt.claim.sub', COALESCE(pg_temp.i(p_key)::text, ''), true),
         set_config('request.jwt.claim.role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END, true);
$$;

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations(id, name, slug) SELECT id, 'Step ' || key, 'wrg-' || id FROM wrg WHERE key LIKE 'org\__';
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
INSERT INTO workflow_templates(id, name, version, status, scope_type, scope_id) VALUES (pg_temp.i('tpl_a'), 'wrg steps', 1, 'active', 'tenant', pg_temp.i('org_a'));
INSERT INTO workflow_template_steps(id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled, metadata) VALUES
  (pg_temp.i('set'), pg_temp.i('tpl_a'), 1, 'set', 'success', 'context_set_defaults', 'v1', true, '{}'), (pg_temp.i('use'), pg_temp.i('tpl_a'), 2, 'use', 'success', 'context_set_defaults', 'v1', true, '{}');
INSERT INTO clients(id, organization_id, name, slug, status) SELECT pg_temp.i('client_' || o), pg_temp.i('org_' || o), 'Client ' || o, 'wrg-' || pg_temp.i('client_' || o), 'active' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO senders(id, client_id, name, status) SELECT pg_temp.i('sender_' || o), pg_temp.i('client_' || o), 'Sender ' || o, 'active' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO recipients(id, organization_id, client_id, name, phone_number, email)
SELECT pg_temp.i('recipient_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 'Recipient ' || o, '+966500000000', 'recipient-' || o || '@example.test' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO addresses(id, organization_id, client_id, raw_input, city, province, validation_status)
SELECT pg_temp.i('address_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 'Street of ' || o, 'Riyadh', 'Riyadh', 'pending' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO shipments(id, organization_id, client_id, sender_id, recipient_id, destination_address_id, service_type, tracking_number, status)
SELECT pg_temp.i('shipment_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), pg_temp.i('sender_' || o), pg_temp.i('recipient_' || o), pg_temp.i('address_' || o), 'delivery', 'WRG' || upper(o) || left(pg_temp.i('shipment_' || o)::text, 8), 'pending' FROM unnest(ARRAY['a', 'b']) o;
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

UPDATE shipments SET status = 'out_for_delivery' WHERE id IN (pg_temp.i('shipment_a'), pg_temp.i('shipment_b'));
SELECT pg_temp.act(NULL);
INSERT INTO workflow_templates(id, name, version, status, scope_type, scope_id) VALUES (pg_temp.i('tpl_next'), 'wrg next', 1, 'active', 'tenant', pg_temp.i('org_a'));
INSERT INTO workflow_template_steps(workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled) VALUES (pg_temp.i('tpl_next'), 1, 'next', 'success', 'context_set_defaults', 'v1', true);
-- Each tenant has a provider, a carrier source and a message source with one received webhook each, and one gateway request per shipped route.
INSERT INTO providers(id, organization_id, name, provider_type) SELECT pg_temp.i('provider_' || o), pg_temp.i('org_' || o), 'Provider ' || o, '3pl' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO providers(id, organization_id, name, provider_type) VALUES (pg_temp.i('provider_shared'), '00000000-0000-0000-0000-000000000000', 'Shared provider ' || pg_temp.i('provider_shared'), '3pl');
INSERT INTO workflow_templates(id, name, version, status, scope_type, scope_id) VALUES (pg_temp.i('tpl_create'), 'wrg create', 1, 'active', 'tenant', pg_temp.i('org_a'));
INSERT INTO workflow_template_steps(workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled) VALUES (pg_temp.i('tpl_create'), 1, 'create', 'success', 'shipment_create', 'v1', true);
-- The mapping of the messages belongs to this test: a shared one can differ between databases.
INSERT INTO mapping_configs(id, mapping_type, mapping_key, mapping_config, mapping_version, notes) VALUES (pg_temp.i('mapping'), 'webhook_inbound', 'wrg::' || pg_temp.i('mapping'),
  '{"transforms": {"communication": {"recipient": ["contacts.0.wa_id", "messages.0.from"], "message_id": ["messages.0.id"], "reply_text": ["messages.0.text.body", "messages.0.button.text"], "correlation_id": ["messages.0.context.id"]}}}', 1, 'pgTAP');
INSERT INTO webhook_sources(id, organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id, rate_limit_per_hour, enabled, sender_id)
SELECT pg_temp.i(k.kind || '_' || o), pg_temp.i('org_' || o), CASE k.kind WHEN 'reply' THEN 'dialog360_reply' ELSE 'wrg-source' || pg_temp.i('source_' || o) END, k.kind, k.provider_type, gen_random_uuid()::text,
       pg_temp.i('mapping'), 100, true, pg_temp.i('sender_' || o)
  FROM unnest(ARRAY['a', 'b']) o, (VALUES ('source', 'logestechs_3pl'), ('reply', 'communications')) k(kind, provider_type);
INSERT INTO webhook_inbox(id, webhook_source_id, organization_id, provider_type, correlation_id, raw_payload, transformed_payload)
SELECT pg_temp.i('hook_' || o), pg_temp.i('source_' || o), CASE o WHEN 'b' THEN pg_temp.i('org_b') END, 'logestechs_3pl', gen_random_uuid(), '{}',
       jsonb_build_object('shipment', jsonb_build_object('tracking_number', s.tracking_number, 'provider_status', 'IN_HUB'))
  FROM unnest(ARRAY['a', 'b']) o JOIN shipments s ON s.id = pg_temp.i('shipment_' || o);
INSERT INTO webhook_inbox(id, webhook_source_id, organization_id, provider_type, correlation_id, raw_payload)
SELECT pg_temp.i('message_' || o), pg_temp.i('reply_' || o), pg_temp.i('org_' || o), 'communications', gen_random_uuid(),
       jsonb_build_object('contacts', jsonb_build_array(jsonb_build_object('wa_id', '966500000000')),
                          'messages', jsonb_build_array(jsonb_build_object('id', 'm-' || o, 'from', '966500000000', 'text', jsonb_build_object('body', 'stop'))))
  FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO settings_versions(id, category, scope_type, scope_id, version, value, approved_at)
SELECT pg_temp.i('policy_' || o), 'comms_reply_policy', 'source', pg_temp.i('reply_' || o), 1,
       '{"enabled": true, "dry_run": true, "intents": {"stop": {"keywords": ["stop"], "template": "Bye.", "opt_out": true}, "fallback": {"template": "Thanks."}}}', now() FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO settings(category, scope_type, scope_id, settings_version_id, cached_value)
SELECT v.category, v.scope_type, v.scope_id, v.id, v.value FROM settings_versions v WHERE v.id IN (pg_temp.i('policy_a'), pg_temp.i('policy_b'))
ON CONFLICT (category, scope_type, scope_id) DO UPDATE SET settings_version_id = EXCLUDED.settings_version_id, cached_value = EXCLUDED.cached_value;
INSERT INTO api_gateway_requests(id, organization_id, client_id, sender_id, source_id, route_id, method, path, request_headers, request_body, received_at)
SELECT pg_temp.i(m || '_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), pg_temp.i('sender_' || o), pg_temp.i('source_' || o),
       (SELECT r.id FROM api_routes r WHERE r.scope_type = 'global' AND r.policy #>> '{postprocess,mode}' = 'shipment_' || m || '_v1' LIMIT 1), 'POST', '/x', '{}', '{}', now()
  FROM unnest(ARRAY['a', 'b']) o, unnest(ARRAY['cancel', 'update', 'create']) m;

-- What the provider is told, and what it answers.
CREATE FUNCTION pg_temp.parcel(p_request text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('pkg', jsonb_build_object('receiverName', 'New person', 'receiverPhone', '+966500000050', 'quantity', 1),
                            'destinationAddress', jsonb_build_object('addressLine1', 'New street', 'city', 'Jeddah', 'region', 'Makkah', 'country', 'SA'));
$$;
CREATE FUNCTION pg_temp.gateway(p_request text, p_shipment text, p_more jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('api_gateway', jsonb_build_object('api_gateway_request_id', pg_temp.i(p_request), 'provider_id', pg_temp.i('provider_a'), 'upstream_url', 'https://example.com/ok', 'request_body', pg_temp.parcel(p_request),
    'route_id', (SELECT r.id FROM api_routes r WHERE r.scope_type = 'global' AND r.policy #>> '{postprocess,mode}' = 'shipment_' || replace(split_part(p_request, '_', 1), 'missing', 'cancel') || '_v1' LIMIT 1),
    'path_params', jsonb_build_object('shipmentId', (SELECT s.tracking_number FROM shipments s WHERE s.id = pg_temp.i(p_shipment)))) || p_more);
$$;
CREATE FUNCTION pg_temp.send(p_request text, p_shipment text, p_more jsonb DEFAULT '{}', p_context jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
  SELECT pg_temp.use('api_gateway_dispatch_outbound', '{"address_line_overrides": {"line1_path": ["street"], "city_path": ["town"]}}', pg_temp.gateway(p_request, p_shipment, p_more) || p_context);
$$;
-- The provider answers a call of a run of tenant A, or a call that the platform made for tenant B on its own.
CREATE FUNCTION pg_temp.answer(p_request text, p_shipment text, p_customer boolean DEFAULT false) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE v_call uuid; v_gateway jsonb := pg_temp.gateway(p_request, p_shipment)->'api_gateway'; v_step workflow_run_steps%ROWTYPE; v_result jsonb;
BEGIN
  IF NOT p_customer THEN
    SELECT s.* INTO v_step FROM workflow_run_steps s JOIN workflow_runs r ON r.id = s.workflow_run_id WHERE r.workflow_template_id = pg_temp.i('tpl_a') LIMIT 1;
  END IF;
  PERFORM set_config('app.workflow_run_id', COALESCE(v_step.workflow_run_id::text, ''), true), set_config('app.workflow_run_step_id', COALESCE(v_step.id::text, ''), true);
  INSERT INTO outbound_calls(workflow_run_step_id, call_type, target_type, target_id, method, url, body, status, response_status_code, response_body, context)
  VALUES (v_step.id,
    'provider_api', 'provider', pg_temp.i(CASE WHEN p_customer THEN 'provider_b' ELSE 'provider_a' END),
    'POST', 'https://example.com/ok', v_gateway->'request_body', 'completed', 200, jsonb_build_object('id', 'N' || p_request, 'barcode', 'N' || p_request),
    jsonb_build_object('organization_id', pg_temp.i(CASE WHEN p_customer THEN 'org_b' ELSE 'org_a' END), 'api_gateway_request_id', v_gateway->'api_gateway_request_id', 'api_gateway_route_id', v_gateway->'route_id', 'api_gateway_path_params', v_gateway->'path_params'))
  RETURNING id INTO v_call;
  v_result := public.orchestrate_api_response_processing(v_call)->'processed_metadata';
  RETURN v_result #- '{postprocess,shipment_action_id}';
END;
$$;
CREATE FUNCTION pg_temp.parcel_of(p_tracking text) RETURNS text LANGUAGE sql AS $$
  SELECT concat_ws(' ', o.name, s.status, r.name, a.city) FROM shipments s JOIN organizations o ON o.id = s.organization_id JOIN recipients r ON r.id = s.recipient_id JOIN addresses a ON a.id = s.destination_address_id WHERE s.tracking_number = p_tracking;
$$;
CREATE FUNCTION pg_temp.webhook_step(p_handler text, p_webhook text) RETURNS jsonb LANGUAGE sql AS $$ SELECT pg_temp.use(p_handler, '{}', jsonb_build_object('webhook_id', pg_temp.i(p_webhook))); $$;
CREATE FUNCTION pg_temp.state_of(p_org uuid) RETURNS text LANGUAGE sql AS $$
  SELECT concat_ws(' ', (SELECT string_agg(md5(s::text), ',' ORDER BY s.id) FROM shipments s WHERE s.organization_id = p_org), (SELECT string_agg(md5(a::text), ',' ORDER BY a.id) FROM shipment_actions a WHERE a.organization_id = p_org),
    (SELECT string_agg(md5(r::text), ',' ORDER BY r.id) FROM recipients r WHERE r.organization_id = p_org), (SELECT string_agg(md5(a::text), ',' ORDER BY a.id) FROM addresses a WHERE a.organization_id = p_org),
    (SELECT string_agg(md5(p::text), ',' ORDER BY p.id) FROM recipient_preferences p JOIN recipients r ON r.id = p.recipient_id WHERE r.organization_id = p_org), (SELECT string_agg(md5(g::text), ',' ORDER BY g.id) FROM api_gateway_requests g WHERE g.organization_id = p_org),
    (SELECT string_agg(md5(w::text), ',' ORDER BY w.id) FROM webhook_inbox w WHERE w.organization_id = p_org), (SELECT string_agg(md5(d::text), ',' ORDER BY d.id) FROM decision_log d WHERE d.organization_id = p_org));
$$;
CREATE TEMP TABLE wrg_state(state text);
CREATE FUNCTION pg_temp.b_unchanged(p_name text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_line text := is(pg_temp.state_of(pg_temp.i('org_b')), (SELECT state FROM wrg_state), p_name);
BEGIN
  UPDATE wrg_state SET state = pg_temp.state_of(pg_temp.i('org_b'));
  RETURN v_line;
END;
$$;
INSERT INTO decision_log(id, organization_id, decision_category, resource_type, resource_id, decision_point, decision_outcome, performed_by_system, decision_inputs)
VALUES (pg_temp.i('log_b'), pg_temp.i('org_b'), 'http_response_emitted', 'webhook_inbox', pg_temp.i('hook_b'), 'x', 'response_sent', 'test', '{}');
INSERT INTO wrg_state SELECT pg_temp.state_of(pg_temp.i('org_b'));

-- 1. The step that calls the provider.
SELECT is(pg_temp.send('cancel_b', 'shipment_b'), pg_temp.send('missing', 'shipment_b'), 'a gateway request of another organization gets the answer of a missing one');
SELECT is((SELECT count(*)::int FROM outbound_calls c WHERE c.context->>'api_gateway_request_id' = pg_temp.i('cancel_b')::text), 0, 'and no call is made for it');
SELECT pg_temp.b_unchanged('and the other organization stays as it was');
SELECT is(pg_temp.send('cancel_a', 'shipment_a')->>'step', 'completed', 'a gateway request of the own organization is sent');
SELECT isnt((SELECT outbound_call_id FROM api_gateway_requests WHERE id = pg_temp.i('cancel_a')), NULL, 'and knows its call');

-- 2. The answer of the provider, for a call that names a request of another organization, however it was made.
SELECT is(pg_temp.answer(m || '_b', 'shipment_b'), pg_temp.answer('missing', 'shipment_b'), 'the answer to a ' || m || ' call counts as one for a missing request if the request belongs to another organization') FROM unnest(ARRAY['cancel', 'update', 'create']) m;
SELECT pg_temp.b_unchanged('no such answer cancels, changes or creates a shipment of the other organization');
SELECT is(pg_temp.answer('cancel_a', 'shipment_a') #>> '{postprocess,status}', 'cancelled', 'the answer to an own cancel call cancels the shipment');
SELECT is(pg_temp.answer('update_a', 'shipment_a') #>> '{postprocess,status}', 'updated', 'the answer to an own update call is handled');
SELECT is(pg_temp.parcel_of((SELECT tracking_number FROM shipments WHERE id = pg_temp.i('shipment_a'))), 'Step org_a cancelled Recipient a Jeddah', 'and both changes are on the shipment');
SELECT is(pg_temp.answer('create_a', 'shipment_a') #>> '{postprocess,operation}', 'inserted', 'the answer to an own create call is handled');
SELECT is(pg_temp.parcel_of('Ncreate_a'), 'Step org_a pending New person Jeddah', 'and creates the shipment in the own organization');

-- 3. A call without a workflow, as the customer interface and public tracking make it, gets its run from the platform.
SELECT is(pg_temp.answer('create_b', 'shipment_b', true) #>> '{postprocess,operation}', 'inserted', 'a create call of a customer without a workflow is handled');
SELECT is(pg_temp.parcel_of('Ncreate_b'), 'Step org_b pending New person Jeddah', 'and creates the shipment in the organization of the customer');
SELECT is(pg_temp.answer('update_b', 'shipment_b', true) #>> '{postprocess,status}', 'updated', 'so is an update call');
SELECT is(pg_temp.answer('cancel_b', 'shipment_b', true) #>> '{postprocess,status}', 'cancelled', 'and a cancel call');
UPDATE shipments SET status = 'out_for_delivery' WHERE id = pg_temp.i('shipment_b');
UPDATE wrg_state SET state = pg_temp.state_of(pg_temp.i('org_b'));

-- 4. Addresses that the run prepared for the new shipment.
CREATE FUNCTION pg_temp.create_with(p_address text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_call uuid;
BEGIN
  PERFORM pg_temp.send('create_a', 'shipment_a', jsonb_build_object('materialized', jsonb_build_object('destination_address_id', pg_temp.i(p_address))));
  UPDATE outbound_calls SET status = 'completed', response_status_code = 200, response_body = jsonb_build_object('id', 'P' || p_address, 'barcode', 'P' || p_address)
   WHERE id = (SELECT outbound_call_id FROM api_gateway_requests WHERE id = pg_temp.i('create_a')) RETURNING id INTO v_call;
  PERFORM public.orchestrate_api_response_processing(v_call);
  RETURN (SELECT CASE s.destination_address_id WHEN pg_temp.i(p_address) THEN 'prepared' ELSE a.organization_id::text END FROM shipments s JOIN addresses a ON a.id = s.destination_address_id WHERE s.tracking_number = 'P' || p_address);
END;
$$;
SELECT is(pg_temp.create_with('address_a'), 'prepared', 'a new shipment gets the address that the run prepared');
SELECT is(pg_temp.create_with('address_b'), pg_temp.i('org_a')::text, 'but not one of another organization: then the address comes from the request');

-- 5. Received webhooks.
SELECT is(pg_temp.webhook_step(h, b), pg_temp.webhook_step(h, 'missing'), h || ' answers a webhook of another organization like a missing one')
  FROM (VALUES ('shipment_status_update', 'hook_b'), ('comms_reply', 'message_b'), ('shipment_create', 'hook_b')) t(h, b);
SELECT pg_temp.b_unchanged('no such step changes a shipment, a recipient or a webhook of the other organization');
SELECT is(pg_temp.webhook_step('shipment_create', 'hook_a')->>'step', 'failed', 'shipment_create without a parcel fails');
SELECT is((SELECT processing_status FROM webhook_inbox WHERE id = pg_temp.i('hook_a')), 'failed', 'and says so on the own webhook, also if only its source names the organization');
SELECT is(pg_temp.webhook_step('shipment_status_update', 'hook_a')->>'step', 'completed', 'shipment_status_update handles the own webhook');
SELECT is((SELECT status FROM shipments WHERE id = pg_temp.i('shipment_a')), 'in_transit', 'and sets the status that the carrier reported');
SELECT is(pg_temp.webhook_step('comms_reply', 'message_a')->>'step', 'completed', 'comms_reply handles the own message');
SELECT is((SELECT p.opted_out FROM recipient_preferences p WHERE p.recipient_id = pg_temp.i('recipient_a') AND p.channel = 'whatsapp'), true, 'and follows the wish of the recipient');
CREATE FUNCTION pg_temp.wait_for(p_request text) RETURNS jsonb LANGUAGE sql AS $$ SELECT pg_temp.use('wait_for_shipment', '{}', jsonb_build_object('api_gateway_request_id', pg_temp.i(p_request))); $$;
SELECT is(pg_temp.wait_for('create_b'), pg_temp.wait_for('missing'), 'wait_for_shipment goes on waiting if only another organization has a shipment for the request');
SELECT is(pg_temp.wait_for('create_a')->>'step', 'completed', 'and finds the own shipment');
SELECT is(pg_temp.use('dispatch_followup_workflow', '{}', jsonb_build_object('webhook_id', pg_temp.i('hook_b'), 'workflow', jsonb_build_object('template_id', pg_temp.i('tpl_next'))))->>'step', 'completed', 'a follow-up is handled');
SELECT is((SELECT count(*)::int FROM workflow_runs r WHERE r.workflow_template_id = pg_temp.i('tpl_next')), 1, 'and starts');
SELECT is((SELECT decision_inputs FROM decision_log WHERE id = pg_temp.i('log_b')), '{}', 'and leaves the response record of another organization alone');

-- 6. Ids that a step finds deeper in the context, or that the run hands on to the next one.
UPDATE wrg_state SET state = pg_temp.state_of(pg_temp.i('org_b'));
-- The first run plans the shipment and starts a second one, which creates it.
CREATE FUNCTION pg_temp.create_next(p_client text, p_more jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE v_run uuid; v_step jsonb;
BEGIN
  v_step := pg_temp.use('dispatch_followup_workflow', '{}', jsonb_build_object('followup_template_id', pg_temp.i('tpl_create'), 'workflow', jsonb_build_object('context_patch', jsonb_build_object('client_id', pg_temp.i(p_client),
    'planned_tracking_number', (SELECT s.tracking_number FROM shipments s WHERE s.id = pg_temp.i('shipment_b') LIMIT 1), 'metadata', '{"note": "of a"}'::jsonb, 'shipment', '{"cod_amount": "9999"}'::jsonb,
    'recipient', '{"name": "Next person", "phone": "+966500000061"}'::jsonb, 'address', '{"line1": "Next street", "city": "Jeddah"}'::jsonb) || p_more)));
  SELECT r.id INTO v_run FROM workflow_runs r WHERE r.workflow_template_id = pg_temp.i('tpl_create') AND r.workflow_status = 'pending';
  PERFORM progress_workflow_run(v_run);
  RETURN (SELECT jsonb_build_object('first', v_step->>'step', 'step', s.step_status, 'answer', regexp_replace(concat(s.last_error, s.operation_result), '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}', 'id', 'g')) FROM workflow_run_steps s WHERE s.workflow_run_id = v_run);
END;
$$;
SELECT is(pg_temp.create_next('client_b'), pg_temp.create_next('missing'), 'shipment_create answers a client of another organization like a missing one, also if an earlier run handed it on');
SELECT pg_temp.b_unchanged('and changes no shipment of the other organization');
SELECT is(pg_temp.create_next('client_a', jsonb_build_object('sender_id', pg_temp.i('sender_b'), 'planned_tracking_number', 'WRGNEW'))->>'step', 'completed', 'with the own client the shipment is created');
SELECT is((SELECT concat_ws(' ', o.name, s.cod_amount::int, COALESCE(s.sender_id::text, 'no sender')) FROM shipments s JOIN organizations o ON o.id = s.organization_id WHERE s.tracking_number = 'WRGNEW'), 'Step org_a 9999 no sender', 'in the own organization and without a sender of another one');
SELECT is(pg_temp.create_next('client_a', jsonb_build_object('sender_id', pg_temp.i('sender_a'), 'planned_tracking_number', 'WRGNEW', 'client_reference_number', 'REF-A'))->>'step', 'completed', 'the same number again is handled');
SELECT is((SELECT client_reference_number FROM shipments WHERE tracking_number = 'WRGNEW'), 'REF-A', 'and fills in what the own shipment did not have yet');

-- 7. The provider and the route of a gateway call.
CREATE FUNCTION pg_temp.send_with(p_more jsonb) RETURNS jsonb LANGUAGE sql AS $$ SELECT pg_temp.send('update_a', 'shipment_a', p_more); $$;
CREATE FUNCTION pg_temp.calls_to(p_provider text) RETURNS int LANGUAGE sql AS $$ SELECT count(*)::int FROM outbound_calls c WHERE c.target_id = pg_temp.i(p_provider) AND c.context->>'api_gateway_request_id' = pg_temp.i('update_a')::text AND c.status <> 'completed'; $$;
SELECT is(pg_temp.send_with(jsonb_build_object('provider_id', pg_temp.i('provider_b'))), pg_temp.send_with(jsonb_build_object('provider_id', pg_temp.i('missing'))), 'a provider of another organization gets the answer of a missing one');
SELECT is(pg_temp.calls_to('provider_b'), 0, 'and is not called');
SELECT is(pg_temp.send_with(jsonb_build_object('route_id', (SELECT r.id FROM api_routes r WHERE r.id NOT IN (SELECT route_id FROM api_gateway_requests WHERE id = pg_temp.i('update_a')) LIMIT 1)))->>'step', 'failed', 'a route that is not the one of the request is not used');
SELECT is(pg_temp.send_with(jsonb_build_object('provider_id', pg_temp.i('provider_shared')))->>'step', 'completed', 'a shared provider of the platform is called');
SELECT is(pg_temp.calls_to('provider_shared'), 1, 'for the own request');
CREATE FUNCTION pg_temp.names_of(p_org text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.send('update_a', 'shipment_a', '{}', jsonb_build_object('sender_id', pg_temp.i('sender_' || p_org), 'source_id', pg_temp.i('source_' || p_org), 'address_id', pg_temp.i('address_' || p_org)));
  RETURN (SELECT concat_ws(' ', (SELECT string_agg(w.key, ' ' ORDER BY w.key) FROM wrg w WHERE w.id::text IN (c.context->>'sender_id', c.context->>'source_id', c.context->>'address_id')))
    FROM api_gateway_requests g JOIN outbound_calls c ON c.id = g.outbound_call_id WHERE g.id = pg_temp.i('update_a'));
END;
$$;
SELECT is(pg_temp.names_of('a'), 'address_a sender_a source_a', 'the call names the sender, the source and the address of the run');
SELECT is(pg_temp.names_of('b'), '', 'but not those of another organization');

-- 8. A direct call from before 20261226160000: its run names the organization only inside the call.
SELECT set_config('app.workflow_run_id', pg_temp.i('old_run')::text, true), set_config('app.workflow_run_step_id', pg_temp.i('old_step')::text, true);
INSERT INTO workflow_runs(id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context, metadata)
VALUES (pg_temp.i('old_run'), '99990000-0000-0000-0000-000000350000', (SELECT version FROM workflow_templates WHERE id = '99990000-0000-0000-0000-000000350000'), 'legacy_bridge', 'in_progress', jsonb_build_object('legacy_auto_attach', true, 'job_context', jsonb_build_object('organization_id', pg_temp.i('org_a'))), '{"legacy_auto_attach": true}');
INSERT INTO workflow_run_steps(id, workflow_run_id, workflow_template_step_id, sequence_order, step_status, operation_name, handler_key, handler_version, max_retries)
VALUES (pg_temp.i('old_step'), pg_temp.i('old_run'), '99990000-0000-0000-0000-000000350101', 1, 'in_progress', 'legacy_outbound_job', 'outbound_http', 'v1', 3);
CREATE FUNCTION pg_temp.old_answer(p_request text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_call uuid; v_gateway jsonb := pg_temp.gateway(p_request, 'shipment_a')->'api_gateway'; v_result jsonb;
BEGIN
  PERFORM set_config('app.workflow_run_id', pg_temp.i('old_run')::text, true), set_config('app.workflow_run_step_id', pg_temp.i('old_step')::text, true);
  INSERT INTO outbound_calls(workflow_run_step_id, call_type, target_type, target_id, method, url, body, status, response_status_code, response_body, context)
  VALUES (pg_temp.i('old_step'), 'provider_api', 'provider', pg_temp.i('provider_a'), 'POST', 'https://example.com/ok', v_gateway->'request_body', 'completed', 200, '{}',
    jsonb_build_object('organization_id', pg_temp.i('org_a'), 'api_gateway_request_id', v_gateway->'api_gateway_request_id', 'api_gateway_route_id', v_gateway->'route_id', 'api_gateway_path_params', v_gateway->'path_params'))
  RETURNING id INTO v_call;
  v_result := public.orchestrate_api_response_processing(v_call)->'processed_metadata';
  RETURN COALESCE(v_result #>> '{postprocess,status}', v_result->>'reason');
END;
$$;
SELECT is((SELECT context->>'organization_id' FROM workflow_runs WHERE id = pg_temp.i('old_run')), NULL, 'an old run of a direct call names no organization itself');
SELECT is(pg_temp.old_answer('cancel_a'), 'cancelled', 'and the answer to its call is still handled');
SELECT is(pg_temp.old_answer('cancel_b'), 'request_not_found', 'but only for a request of the organization that the call names');

-- 9. Two organizations deliver to the same person. Each has a run that waits for the reply.
UPDATE webhook_inbox SET raw_payload = jsonb_set(raw_payload, '{messages,0,text,body}', '"for a"'), transformed_payload = NULL WHERE id = pg_temp.i('message_a');
UPDATE webhook_inbox SET raw_payload = jsonb_set(raw_payload, '{messages,0,text,body}', '"for b"'), transformed_payload = '{"communication": {"recipient": "966500000000", "message_id": "m-b", "correlation_id": "c-b", "reply_text": "for b"}}' WHERE id = pg_temp.i('message_b');
CREATE FUNCTION pg_temp.replies() RETURNS text LANGUAGE sql AS $$
  SELECT string_agg(w.key || ': ' || COALESCE(r.context #>> '{communication,last_reply,payload,communication,reply_text}', 'none'), ', ' ORDER BY w.key) FROM wrg w JOIN workflow_runs r ON r.id = w.id WHERE w.key LIKE 'wait\__';
$$;
CREATE FUNCTION pg_temp.wait_run(p_key text, p_org text, p_communication jsonb) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_template_version integer;
BEGIN
  PERFORM set_config('app.workflow_run_id', pg_temp.i(p_key)::text, true);
  SELECT version INTO v_template_version FROM workflow_templates WHERE id = '99990000-0000-0000-0000-000000350000';
  INSERT INTO workflow_runs(id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context, metadata, created_at)
  VALUES (pg_temp.i(p_key), '99990000-0000-0000-0000-000000350000', v_template_version, 'enqueue_outbound_call', 'in_progress', jsonb_build_object('organization_id', pg_temp.i('org_' || p_org), 'client_id', pg_temp.i('client_' || p_org), 'communication', p_communication), '{}', clock_timestamp());
  RETURN pg_temp.replies();
END;
$$;
SELECT is(pg_temp.wait_run('wait_a', 'a', '{"recipient": "966500000000"}'), 'wait_a: none', 'a run does not get the reply that another organization received from the same person');
SELECT is(pg_temp.wait_run('wait_b', 'b', '{"recipient": "966500000000"}'), 'wait_a: none, wait_b: for b', 'the run of that organization gets it');
SELECT is(pg_temp.wait_run('wait_c', 'a', '{"correlation_id": "c-b"}'), 'wait_a: none, wait_b: for b, wait_c: none', 'the number of the conversation does not help either');
SELECT is(pg_temp.wait_run('wait_d', 'a', '{"message_id": "m-b"}'), 'wait_a: none, wait_b: for b, wait_c: none, wait_d: none', 'nor does the number of the message');
SELECT is(pg_temp.webhook_step('comms_reply', 'message_a')->>'step', 'completed', 'a reply to the own organization is handled');
SELECT is(pg_temp.replies(), 'wait_a: for a, wait_b: for b, wait_c: none, wait_d: none', 'and reaches the own waiting run, so no reply is lost');
-- The run of the other organization is the newest one with this number.
UPDATE workflow_runs SET created_at = now() + interval '1 day' WHERE id = pg_temp.i('wait_b');
SELECT is(pg_temp.wait_run('wait_e', 'a', '{"recipient": "966500000000"}'), 'wait_a: for a, wait_b: for b, wait_c: none, wait_d: none, wait_e: for a', 'a later run gets the last reply to its own organization');

-- 10. The id of a shipment and of an address belongs to one organization.
CREATE FUNCTION pg_temp.try(p_sql text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.act('ops_a');
  SET LOCAL ROLE authenticated;
  EXECUTE p_sql;
  RESET ROLE;
  PERFORM pg_temp.act(NULL);
  RETURN 'done';
EXCEPTION WHEN OTHERS THEN RETURN SQLSTATE || ' ' || SQLERRM;
END;
$$;
CREATE FUNCTION pg_temp.owners(p_key text) RETURNS text LANGUAGE sql AS $$ SELECT string_agg(o.name, ', ' ORDER BY o.name) FROM shipments s JOIN organizations o ON o.id = s.organization_id WHERE s.id = pg_temp.i(p_key); $$;
UPDATE wrg_state SET state = pg_temp.state_of(pg_temp.i('org_b'));
SELECT is(pg_temp.use('shipment_create', '{}', v.c)->>'step', 'completed', 'shipment_create with a planned id that is in use still creates a shipment: ' || v.n)
  FROM (VALUES ('planned_shipment_id', jsonb_build_object('planned_shipment_id', pg_temp.i('shipment_b'))), ('planned_resource_id', jsonb_build_object('planned_resource_id', pg_temp.i('shipment_b'))),
    ('shipment.id', jsonb_build_object('shipment', jsonb_build_object('id', pg_temp.i('shipment_b'))))) k(n, c),
  LATERAL (SELECT k.n, k.c || jsonb_build_object('client_id', pg_temp.i('client_a'), 'planned_tracking_number', 'WRGP' || k.n)) v(n, c);
SELECT is(pg_temp.create_next('client_a', jsonb_build_object('planned_shipment_id', pg_temp.i('shipment_b'), 'planned_tracking_number', 'WRGPnext'))->>'step', 'completed', 'also when a follow-up run gets that id');
SELECT is((SELECT count(DISTINCT s.id)::int FROM shipments s WHERE s.tracking_number LIKE 'WRGP%' AND s.organization_id = pg_temp.i('org_a') AND s.id <> pg_temp.i('shipment_b')), 4, 'and each of these shipments has an id of its own');
SELECT is(pg_temp.use('shipment_create', '{}', jsonb_build_object('client_id', pg_temp.i('client_a'), 'planned_tracking_number', 'WRGPfree', 'planned_shipment_id', pg_temp.i('free')))->>'step', 'completed', 'a free planned id');
SELECT is(pg_temp.owners('free'), 'Step org_a', 'is kept');
SELECT is(pg_temp.use('shipment_delete', '{}', jsonb_build_object('shipment_id', pg_temp.i('shipment_b')))->>'step', pg_temp.use('shipment_delete', '{}', jsonb_build_object('shipment_id', pg_temp.i('missing')))->>'step', 'after that shipment_delete still does not find the shipment of the other organization');
SELECT is(pg_temp.try(format('UPDATE api.shipments SET id = %L WHERE id = %L', pg_temp.i('shipment_b'), pg_temp.i('shipment_a'))), '23514 record_id_cannot_change', 'the id of an own shipment cannot change');
SELECT is(pg_temp.try(format('UPDATE api.shipments SET id = id, priority_score = 3 WHERE id = %L', pg_temp.i('shipment_a'))), 'done', 'its other values can');
INSERT INTO addresses(id, organization_id, client_id, raw_input, city, province, validation_status) VALUES (pg_temp.i('plain'), pg_temp.i('org_a'), pg_temp.i('client_a'), 'Another street', 'Riyadh', 'Riyadh', 'pending');
SELECT is(pg_temp.try(format('UPDATE api.addresses SET id = %L WHERE id = %L', pg_temp.i('address_b'), pg_temp.i('plain'))), '23514 record_id_cannot_change', 'nor can the id of an own address');
SELECT throws_ok(format('INSERT INTO shipments(id, organization_id, client_id, service_type, tracking_number, status) VALUES (%L, %L, %L, ''delivery'', ''WRGDOUBLE'', ''pending'')', pg_temp.i('shipment_b'), pg_temp.i('org_a'), pg_temp.i('client_a')),
  '23505', 'record_id_in_use', 'a new shipment cannot take the id of a shipment of another organization');
SELECT throws_ok(format('INSERT INTO addresses(id, organization_id, client_id, raw_input, city, province, validation_status) VALUES (%L, %L, %L, ''x'', ''x'', ''x'', ''pending'')', pg_temp.i('address_b'), pg_temp.i('org_a'), pg_temp.i('client_a')), '23505', 'record_id_in_use', 'nor can a new address');
SELECT pg_temp.b_unchanged('and the other organization stays as it was');
-- An insert that repeats an own row reaches its conflict rule.
INSERT INTO shipments(id, organization_id, client_id, service_type, tracking_number, status, priority_score) SELECT s.id, s.organization_id, s.client_id, s.service_type, s.tracking_number, s.status, 7 FROM shipments s WHERE s.id = pg_temp.i('shipment_a')
ON CONFLICT (id, client_id) DO UPDATE SET priority_score = EXCLUDED.priority_score;
SELECT is((SELECT priority_score::int FROM shipments WHERE id = pg_temp.i('shipment_a')), 7, 'an insert that repeats an own shipment still updates it');
INSERT INTO addresses(id, organization_id, client_id, raw_input, city, province, validation_status) VALUES (pg_temp.i('address_a'), pg_temp.i('org_a'), pg_temp.i('client_a'), 'again', 'Riyadh', 'Riyadh', 'pending') ON CONFLICT DO NOTHING;
SELECT is((SELECT raw_input FROM addresses WHERE id = pg_temp.i('address_a')), 'Street of a', 'and one that repeats an own address changes nothing');
-- A pair that is older than this rule: a run works on the shipment of its own organization only.
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE shipments DISABLE TRIGGER trg_zz_shipments_keep_id_unique;
INSERT INTO shipments(id, organization_id, client_id, service_type, tracking_number, status) VALUES (pg_temp.i('shipment_b'), pg_temp.i('org_a'), pg_temp.i('client_a'), 'delivery', 'WRGOLDPAIR', 'pending');
ALTER TABLE shipments ENABLE TRIGGER trg_zz_shipments_keep_id_unique;
SELECT is((SELECT array_agg(public.workflow_run_record_id_v1(r, 'public.shipments', pg_temp.i('shipment_b')::text) = pg_temp.i('shipment_b')) FROM (VALUES ('org_a'), ('org_b')) o(k),
  LATERAL jsonb_populate_record(NULL::workflow_runs, jsonb_build_object('context', jsonb_build_object('organization_id', pg_temp.i(o.k)))) r), ARRAY[true, true], 'each organization still finds its own shipment of an old pair');
SELECT is(pg_temp.use('shipment_delete', '{}', jsonb_build_object('shipment_id', pg_temp.i('shipment_b')))->>'step', 'completed', 'shipment_delete cancels');
SELECT is((SELECT string_agg(s.tracking_number || ' ' || s.status, ', ') FROM shipments s WHERE s.id = pg_temp.i('shipment_b') AND s.status = 'cancelled'), 'WRGOLDPAIR cancelled', 'only the own shipment of that pair');

SELECT * FROM finish();
ROLLBACK;
