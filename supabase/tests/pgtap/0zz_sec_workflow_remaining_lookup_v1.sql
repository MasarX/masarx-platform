-- pgTAP: the remaining lookups of a workflow run and of its outbound calls stay in the organization that owns the run or the call,
-- and a reply that stops messages is stored in the organization that received it, also when the message source has no sender.
-- Steps that change a shipment change only the one that they checked.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(46);

CREATE TEMP TABLE wrl(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO wrl(key, id) VALUES
  ('client_b', '00000000-0000-4000-8000-000000000001'),
  ('client_a', 'ffffffff-ffff-4fff-8fff-ffffffffffff');
CREATE FUNCTION pg_temp.i(p_key text) RETURNS uuid LANGUAGE plpgsql STRICT AS $$
BEGIN
  INSERT INTO wrl(key) VALUES (p_key) ON CONFLICT DO NOTHING;
  RETURN (SELECT id FROM wrl WHERE key = p_key);
END;
$$;
SELECT ok(pg_temp.i('client_b') < pg_temp.i('client_a'), 'the duplicate shipment regression uses client_b before client_a');
SELECT set_config('request.jwt.claims', '{"role": "service_role"}', true), set_config('request.jwt.claim.role', 'service_role', true);

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations(id, name, slug) SELECT pg_temp.i('org_' || o), 'Lookup ' || o, 'wrl-' || pg_temp.i('org_' || o) FROM unnest(ARRAY['a', 'b']) o;
SELECT set_config('app.organization_onboarding_source', '', true);
-- Tenant A has two clients. All three clients of both tenants deliver to the same person.
INSERT INTO clients(id, organization_id, name, slug, status)
SELECT pg_temp.i('client_' || c), pg_temp.i('org_' || left(c, 1)), 'Client ' || c, 'wrl-' || pg_temp.i('client_' || c), 'active' FROM unnest(ARRAY['a', 'a2', 'b']) c;
INSERT INTO senders(id, client_id, name, status) SELECT pg_temp.i('sender_' || c), pg_temp.i('client_' || c), 'Sender ' || c, 'active' FROM unnest(ARRAY['a', 'a2', 'b']) c;
INSERT INTO recipients(id, organization_id, client_id, name, phone_number)
SELECT pg_temp.i('recipient_' || c), pg_temp.i('org_' || left(c, 1)), pg_temp.i('client_' || c), 'Recipient ' || c, '+966500000000' FROM unnest(ARRAY['a', 'a2', 'b']) c;
INSERT INTO recipients(id, organization_id, client_id, name, phone_number)
VALUES (pg_temp.i('recipient_other'), pg_temp.i('org_a'), pg_temp.i('client_a'), 'Other person', '+966500000001');
INSERT INTO addresses(id, organization_id, client_id, raw_input, city, province, validation_status)
SELECT pg_temp.i('address_' || c), pg_temp.i('org_' || c), pg_temp.i('client_' || c), 'Street', 'Riyadh', 'Riyadh', 'pending' FROM unnest(ARRAY['a', 'b']) c;
INSERT INTO shipments(id, organization_id, client_id, sender_id, recipient_id, destination_address_id, service_type, tracking_number, status)
SELECT pg_temp.i('shipment_' || n || c), pg_temp.i('org_' || c), pg_temp.i('client_' || c), pg_temp.i('sender_' || c), pg_temp.i('recipient_' || c), pg_temp.i('address_' || c), 'delivery',
       'WRL' || upper(c) || n || left(pg_temp.i('shipment_' || n || c)::text, 8), 'pending' FROM unnest(ARRAY['a', 'b']) c, generate_series(1, 2) n;

INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
VALUES (pg_temp.i('driver_a'), pg_temp.i('org_a'), 'driver-' || pg_temp.i('driver_a') || '@example.test', 'Driver', 'driver', 'active', 'tenant');

-- 1. A reply that stops messages.
INSERT INTO mapping_configs(id, mapping_type, mapping_key, mapping_config, mapping_version, notes) VALUES (pg_temp.i('mapping'), 'webhook_inbound', 'wrl::' || pg_temp.i('mapping'), '{"transforms": {}}', 1, 'pgTAP');
INSERT INTO webhook_sources(id, organization_id, source_identifier, name, provider_type, mapping_config_id, auth_token, rate_limit_per_hour, enabled, sender_id)
SELECT pg_temp.i(k || '_' || o), pg_temp.i('org_' || o), 'wrl-' || pg_temp.i(k || '_' || o), k, 'communications', pg_temp.i('mapping'), gen_random_uuid()::text, 100, true, CASE k WHEN 'sender_source' THEN pg_temp.i('sender_' || o) END
  FROM unnest(ARRAY['a', 'b']) o, unnest(ARRAY['org_source', 'sender_source']) k;
INSERT INTO webhook_sources(id, organization_id, source_identifier, name, provider_type, mapping_config_id, auth_token, rate_limit_per_hour, enabled)
VALUES (pg_temp.i('shared_source'), '00000000-0000-0000-0000-000000000000', 'wrl-' || pg_temp.i('shared_source'), 'shared', 'communications', pg_temp.i('mapping'), gen_random_uuid()::text, 100, true);
INSERT INTO settings_versions(id, category, scope_type, scope_id, version, value, approved_at)
SELECT pg_temp.i('policy_' || s), 'comms_reply_policy', 'source', pg_temp.i(s), 1, '{"enabled": true, "dry_run": true, "intents": {
  "stop": {"keywords": ["stop", "إيقاف"], "template": "Bye.", "opt_out": true}, "quiet": {"keywords": ["unsubscribe"], "opt_out": true},
  "status": {"keywords": ["status"], "template": "{status}", "not_found_template": "None.", "multiple_shipments": {"template": "Which?", "ttl_seconds": 600, "max_options": 5}},
  "fallback": {"template": "Thanks."}}}', now() FROM unnest(ARRAY['org_source_a', 'org_source_b', 'sender_source_a', 'shared_source']) s;
INSERT INTO settings(category, scope_type, scope_id, settings_version_id, cached_value)
SELECT v.category, v.scope_type, v.scope_id, v.id, v.value FROM settings_versions v JOIN wrl w ON w.id = v.id
ON CONFLICT (category, scope_type, scope_id) DO UPDATE SET settings_version_id = EXCLUDED.settings_version_id, cached_value = EXCLUDED.cached_value;
CREATE FUNCTION pg_temp.reply(p_source text, p_text text, p_org text DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE v_hook uuid; v_org uuid := COALESCE(pg_temp.i(p_org), (SELECT organization_id FROM webhook_sources WHERE id = pg_temp.i(p_source)));
BEGIN
  INSERT INTO webhook_inbox(webhook_source_id, organization_id, provider_type, correlation_id, raw_payload)
  VALUES (pg_temp.i(p_source), v_org, 'communications', gen_random_uuid(), '{}') RETURNING id INTO v_hook;
  RETURN public.send_comms_reply(v_hook, pg_temp.i(p_source), jsonb_build_object('recipient', '966500000000', 'reply_text', p_text), v_org);
END;
$$;
CREATE FUNCTION pg_temp.stopped() RETURNS text LANGUAGE sql AS $$
  SELECT COALESCE(string_agg(w.key, ', ' ORDER BY w.key), 'none') FROM wrl w JOIN recipient_preferences p ON p.recipient_id = w.id WHERE p.channel = 'whatsapp' AND p.opted_out;
$$;
SELECT is(pg_temp.reply('org_source_a', 'hello')->>'message', 'Thanks.', 'a source without a sender answers a message');
SELECT is(pg_temp.stopped(), 'none', 'and another word stops nothing');
SELECT is(pg_temp.reply('org_source_a', 'STOP')->>'message', 'Bye.', 'the wish to stop is confirmed');
SELECT is(pg_temp.stopped(), 'recipient_a, recipient_a2', 'and holds for the number at every client of the organization, and for nobody else');
SELECT is(pg_temp.reply('org_source_a', 'hello')->>'error', 'recipient_opted_out', 'after that the source sends no other answer');
SELECT is(pg_temp.reply('org_source_b', 'hello')->>'error', NULL, 'another organization still answers the same person');
SELECT is(public.should_skip_outbound_call_for_opt_out('comms_whatsapp', NULL, jsonb_build_object('recipient_id', pg_temp.i('recipient_a2')))->>'skip', 'true', 'no message goes to the person for the second client');
SELECT is(public.should_skip_outbound_call_for_opt_out('comms_whatsapp', NULL, jsonb_build_object('recipient_id', pg_temp.i('recipient_b')))->>'skip', 'false', 'messages of the other organization go on');
SELECT pg_temp.reply('org_source_b', 'إيقاف');
SELECT is(pg_temp.stopped(), 'recipient_a, recipient_a2, recipient_b', 'the Arabic word counts as well');
DELETE FROM recipient_preferences WHERE recipient_id IN (SELECT id FROM wrl);
SELECT pg_temp.reply('sender_source_a', 'stop');
SELECT is(pg_temp.stopped(), 'recipient_a', 'at a source with a sender it holds for the client of that sender');
DELETE FROM recipient_preferences WHERE recipient_id IN (SELECT id FROM wrl);
SELECT is(pg_temp.reply('sender_source_a', 'status')->>'message', 'Which?', 'a question about two shipments opens a list');
SELECT is(pg_temp.reply('sender_source_a', 'stop')->>'message', 'Bye.', 'a wish to stop is not a choice from that list');
SELECT is(pg_temp.stopped(), 'recipient_a', 'and it is stored');
SELECT ok(pg_temp.reply('sender_source_a', '1')->>'shipment_id' IS NOT NULL, 'the list still takes a choice');
DELETE FROM recipient_preferences WHERE recipient_id IN (SELECT id FROM wrl);
SELECT is(pg_temp.reply('org_source_a', 'unsubscribe')->>'reason', 'template_missing', 'a wish to stop without an answer text gets no answer');
SELECT is(pg_temp.stopped(), 'recipient_a, recipient_a2', 'but it is stored');
DELETE FROM recipient_preferences WHERE recipient_id IN (SELECT id FROM wrl);
SELECT is(pg_temp.reply('shared_source', 'stop', 'org_a')->>'message', 'Bye.', 'a platform-owned source without a sender confirms the wish to stop');
SELECT is(pg_temp.stopped(), 'recipient_a, recipient_a2', 'and stores it for the organization of the call');

-- 2. Whether a failed webhook can be tried again depends only on records of its own organization.
INSERT INTO webhook_inbox(id, webhook_source_id, organization_id, provider_type, correlation_id, raw_payload, event_type, processing_status, error_message)
SELECT pg_temp.i(k || '_' || o), pg_temp.i('org_source_' || o), pg_temp.i('org_' || o), 'communications', gen_random_uuid(), '{}', 'shipment.create', 'failed', CASE k WHEN 'final' THEN 'missing required context' ELSE 'timeout' END
  FROM unnest(ARRAY['a', 'b']) o, unnest(ARRAY['final', 'open']) k;
INSERT INTO workflow_templates(id, name, version, status, scope_type, scope_id) VALUES (pg_temp.i('tpl_a'), 'wrl steps', 1, 'active', 'tenant', pg_temp.i('org_a'));
INSERT INTO workflow_template_steps(id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled, metadata) VALUES
  (pg_temp.i('tstep'), pg_temp.i('tpl_a'), 1, 'move', 'success', 'warehouse_transfer', 'v1', true, '{"action": "transition", "to_status": "received", "set_received_at": true, "capture_phase": "receive", "task_context_key": "receive_task"}');
CREATE FUNCTION pg_temp.run(p_context jsonb) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  v_run uuid := gen_random_uuid();
  v_template_version integer;
BEGIN
  PERFORM set_config('app.workflow_run_id', v_run::text, true);
  SELECT version INTO v_template_version FROM workflow_templates WHERE id = pg_temp.i('tpl_a');
  INSERT INTO workflow_runs(id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
  VALUES (v_run, pg_temp.i('tpl_a'), v_template_version, 'manual', 'in_progress', jsonb_build_object('organization_id', pg_temp.i('org_a')) || p_context);
  RETURN v_run;
END;
$$;
CREATE FUNCTION pg_temp.step(p_run uuid, p_handler text, p_status text, p_result jsonb) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_step uuid := gen_random_uuid();
BEGIN
  PERFORM set_config('app.workflow_run_step_id', v_step::text, true);
  INSERT INTO workflow_run_steps(id, workflow_run_id, workflow_template_step_id, sequence_order, operation_name, max_retries, handler_key, step_status, operation_result, metadata)
  SELECT v_step, p_run, t.id, 1, 'move', 0, p_handler, p_status, p_result, t.metadata FROM workflow_template_steps t WHERE t.id = pg_temp.i('tstep');
  RETURN v_step;
END;
$$;
SELECT is(webhook_inbox_is_terminal_shipment_create_failure_v1(pg_temp.i('final_b')), true, 'a webhook without its required data is not tried again');
UPDATE shipments SET metadata = jsonb_build_object('webhook', jsonb_build_object('id', pg_temp.i('final_b'))) WHERE id = pg_temp.i('shipment_1a');
SELECT is(webhook_inbox_is_terminal_shipment_create_failure_v1(pg_temp.i('final_b')), true, 'a shipment of another organization that names it changes nothing');
UPDATE shipments SET metadata = jsonb_build_object('webhook', jsonb_build_object('id', pg_temp.i('final_b'))) WHERE id = pg_temp.i('shipment_1b');
SELECT is(webhook_inbox_is_terminal_shipment_create_failure_v1(pg_temp.i('final_b')), false, 'the own shipment still counts');
SELECT pg_temp.step(pg_temp.run('{}'), 'shipment_create', 'failed', jsonb_build_object('webhook_id', pg_temp.i('open_b')));
SELECT is(webhook_inbox_is_terminal_shipment_create_failure_v1(pg_temp.i('open_b')), false, 'a failed step of another organization that names it does not stop the retry');
SELECT pg_temp.step(pg_temp.run('{}'), 'shipment_create', 'failed', jsonb_build_object('webhook_id', pg_temp.i('open_a')));
SELECT is(webhook_inbox_is_terminal_shipment_create_failure_v1(pg_temp.i('open_a')), true, 'a failed step of the own organization still does');
UPDATE webhook_sources SET organization_id = '00000000-0000-0000-0000-000000000000' WHERE id = pg_temp.i('org_source_b');
SELECT is(webhook_inbox_is_terminal_shipment_create_failure_v1(pg_temp.i('open_b')), true, 'for a source of the platform a failed step of any organization counts');
SELECT is(webhook_inbox_is_terminal_shipment_create_failure_v1(pg_temp.i('final_b')), false, 'and so does a shipment');
UPDATE webhook_sources SET organization_id = pg_temp.i('org_b') WHERE id = pg_temp.i('org_source_b');

-- 3. The choice of another provider follows the rules of the organization that makes the call.
INSERT INTO providers(id, organization_id, name, provider_type, priority_rank)
SELECT pg_temp.i(k), CASE k WHEN 'shared' THEN '00000000-0000-0000-0000-000000000000' ELSE pg_temp.i('org_a') END, 'wrl ' || pg_temp.i(k), '3pl', 1 FROM unnest(ARRAY['first', 'second', 'shared']) k;
INSERT INTO operation_templates(provider_id, operation_name, method, url_template, mapping_config_id, handler_key, call_type)
SELECT pg_temp.i(k), 'wrl_send', 'POST', 'https://example.com/x', pg_temp.i('mapping'), 'outbound_http', 'provider_api' FROM unnest(ARRAY['first', 'second', 'shared']) k;
INSERT INTO api_gateway_requests(id, organization_id, client_id, sender_id, source_id, route_id, method, path, request_headers, request_body, received_at)
SELECT pg_temp.i('request_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), pg_temp.i('sender_' || o), pg_temp.i('org_source_' || o), (SELECT id FROM api_routes ORDER BY id LIMIT 1), 'POST', '/x', '{}', '{}', now() FROM unnest(ARRAY['a', 'b']) o;
CREATE FUNCTION pg_temp.failover_rule(p_scope text, p_id text, p_enabled boolean) RETURNS void LANGUAGE sql AS $$
  WITH v AS (INSERT INTO settings_versions(category, scope_type, scope_id, version, value, approved_at)
    VALUES ('provider_failover_policy', p_scope, pg_temp.i(p_id), 1, jsonb_build_object('enabled', p_enabled), now()) RETURNING *)
  INSERT INTO settings(category, scope_type, scope_id, settings_version_id, cached_value) SELECT v.category, v.scope_type, v.scope_id, v.id, v.value FROM v;
$$;
CREATE FUNCTION pg_temp.next_provider(p_provider text, p_request text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_job uuid; v_result jsonb;
BEGIN
  INSERT INTO outbound_calls(workflow_run_step_id, call_type, target_type, target_id, method, url, status, context)
  VALUES (pg_temp.step(pg_temp.run('{}'), 'outbound_http', 'in_progress', '{}'), 'provider_api', 'provider', pg_temp.i(p_provider), 'POST', 'https://example.com/x', 'failed',
          jsonb_strip_nulls(jsonb_build_object('operation_name', 'wrl_send', 'organization_id', pg_temp.i('org_a'), 'api_gateway_request_id', pg_temp.i(p_request)))) RETURNING id INTO v_job;
  v_result := public.resolve_outbound_failover_candidate_v1(v_job, 'timeout', 503, 'http_failure');
  RETURN COALESCE((SELECT key FROM wrl WHERE id::text = v_result->>'to_provider_id'), v_result->>'reason');
END;
$$;
SELECT pg_temp.failover_rule('tenant', 'org_b', false);
SELECT is(pg_temp.next_provider('first', 'request_a'), 'second', 'a failed call moves to the second provider');
SELECT is(pg_temp.next_provider('first', 'request_b'), 'second', 'a request of another organization does not bring its rules');
SELECT pg_temp.failover_rule('source', 'org_source_a', false);
SELECT is(pg_temp.next_provider('first', 'request_a'), 'policy_disabled', 'the rules for the source of the own request count');
SELECT pg_temp.failover_rule('tenant', 'org_a', false);
SELECT is(pg_temp.next_provider('shared', NULL), 'policy_disabled', 'and at a shared provider the rules of the organization that makes the call');

-- 4. Usage is counted for a client and a sender of the organization of the call.
CREATE FUNCTION pg_temp.usage(p_owner text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_job outbound_calls%ROWTYPE; v_template operation_templates%ROWTYPE;
BEGIN
  DELETE FROM provider_usage_tracking WHERE organization_id = pg_temp.i('org_a');
  INSERT INTO outbound_calls(workflow_run_step_id, call_type, target_type, target_id, method, url, status, context)
  VALUES (pg_temp.step(pg_temp.run('{}'), 'outbound_http', 'in_progress', '{}'), 'comms_whatsapp', 'provider', pg_temp.i('first'), 'POST', 'https://example.com/x', 'completed',
          jsonb_build_object('organization_id', pg_temp.i('org_a'), 'client_id', pg_temp.i('client_' || p_owner), 'sender_id', pg_temp.i('sender_' || p_owner))) RETURNING * INTO v_job;
  PERFORM workflow_handlers.process_comms_outbound_response_v1(v_job, v_template, '{}');
  RETURN (SELECT string_agg(concat_ws(' ', u.call_count, c.key, s.key), ', ') FROM provider_usage_tracking u LEFT JOIN wrl c ON c.id = u.client_id LEFT JOIN wrl s ON s.id = u.sender_id WHERE u.organization_id = pg_temp.i('org_a'));
END;
$$;
SELECT is(pg_temp.usage('a'), '1 client_a sender_a', 'a call is counted for its client and sender');
SELECT is(pg_temp.usage('b'), '1', 'and only for the organization when they belong to another one');

-- 5. A warehouse transfer.
INSERT INTO branches(id, organization_id, code, name) SELECT pg_temp.i(k || '_' || o), pg_temp.i('org_' || o), 'wrl-' || k || o || left(pg_temp.i(k || '_' || o)::text, 6), k FROM unnest(ARRAY['a', 'b']) o, unnest(ARRAY['from', 'to']) k;
INSERT INTO warehouse_transfers(id, organization_id, from_branch_id, to_branch_id, status)
SELECT pg_temp.i('transfer_' || o), pg_temp.i('org_' || o), pg_temp.i('from_' || o), pg_temp.i('to_' || o), 'in_transit' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO task_types(id, organization_id, key, name) SELECT pg_temp.i('type_' || o), pg_temp.i('org_' || o), 'wrl_receive', 'Receive' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO tasks(id, organization_id, task_type_id, task_type_key, status, priority)
SELECT pg_temp.i('task_' || o), pg_temp.i('org_' || o), pg_temp.i('type_' || o), 'wrl_receive', 'completed', 1 FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO task_events(task_id, organization_id, event_type, task_version, payload)
SELECT pg_temp.i('task_' || o), pg_temp.i('org_' || o), 'completed', 100, jsonb_build_object('received_shipment_count', 7, 'notes', 'note of ' || o) FROM unnest(ARRAY['a', 'b']) o;
CREATE FUNCTION pg_temp.receive(p_transfer text, p_task text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_run workflow_runs%ROWTYPE; v_step workflow_run_steps%ROWTYPE; v_id uuid; v_result jsonb;
BEGIN
  v_id := pg_temp.run(jsonb_build_object('warehouse_transfer_id', pg_temp.i(p_transfer), 'receive_task', jsonb_build_object('task_id', pg_temp.i(p_task))));
  SELECT * INTO v_run FROM workflow_runs WHERE id = v_id;
  v_id := pg_temp.step(v_run.id, 'warehouse_transfer', 'in_progress', '{}');
  SELECT * INTO v_step FROM workflow_run_steps WHERE id = v_id;
  v_result := to_jsonb(workflow_handlers.execute_warehouse_transfer_v1(v_step, v_run, '{}'))->'operation_result';
  RETURN concat_ws(' ', v_result->>'status', v_result #>> '{phase_summary,received_shipment_count}', v_result #>> '{phase_summary,notes}');
EXCEPTION WHEN raise_exception OR check_violation OR foreign_key_violation THEN RETURN regexp_replace(SQLERRM, '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}', 'id', 'g');
END;
$$;
SELECT is(pg_temp.receive('transfer_b', 'task_a'), pg_temp.receive('transfer_missing', 'task_a'), 'a transfer of another organization gets the answer of a missing one');
SELECT is((SELECT status FROM warehouse_transfers WHERE id = pg_temp.i('transfer_b')), 'in_transit', 'and stays as it was');
SELECT is(pg_temp.receive('transfer_a', 'task_b'), 'received 0', 'the report of a task of another organization is not read');
UPDATE warehouse_transfers SET status = 'in_transit', received_at = NULL WHERE id = pg_temp.i('transfer_a');
SELECT is(pg_temp.receive('transfer_a', 'task_a'), 'received 7 note of a', 'the own task reports what arrived');
SELECT is((SELECT received_shipment_count FROM warehouse_transfers WHERE id = pg_temp.i('transfer_a')), 7, 'and the transfer keeps it');

-- 6. Two shipments that share an id from before the rule about ids: a change reaches only the one that was checked.
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE shipments DISABLE TRIGGER trg_zz_shipments_keep_id_unique;
INSERT INTO shipments(id, organization_id, client_id, service_type, tracking_number, status)
SELECT pg_temp.i('pair'), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 'delivery', 'WRLPAIR' || o || left(pg_temp.i('pair')::text, 6), 'pending' FROM unnest(ARRAY['b', 'a']) o;
ALTER TABLE shipments ENABLE TRIGGER trg_zz_shipments_keep_id_unique;
CREATE FUNCTION pg_temp.pair(p_org text) RETURNS text LANGUAGE sql AS $$ SELECT md5(s::text) FROM shipments s WHERE s.id = pg_temp.i('pair') AND s.organization_id = pg_temp.i(p_org); $$;
CREATE FUNCTION pg_temp.change(p_handler text, p_context jsonb) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_run workflow_runs%ROWTYPE; v_step workflow_run_steps%ROWTYPE; v_id uuid; v_a text := pg_temp.pair('org_a'); v_b text := pg_temp.pair('org_b'); v_result jsonb;
BEGIN
  IF p_handler = 'import' THEN
    PERFORM public.tabular_import_write_shipment_v1(jsonb_build_object('organization_id', pg_temp.i('org_a'), 'client_id', pg_temp.i('client_a')) || p_context);
  ELSE
    v_id := pg_temp.run(jsonb_build_object('shipment_id', pg_temp.i('pair')) || p_context);
    SELECT * INTO v_run FROM workflow_runs WHERE id = v_id;
    v_id := pg_temp.step(v_run.id, p_handler, 'in_progress', '{}');
    SELECT * INTO v_step FROM workflow_run_steps WHERE id = v_id;
    EXECUTE format('SELECT to_jsonb(workflow_handlers.%I($1, $2, ''{}''))', 'execute_' || p_handler || '_v1') INTO v_result USING v_step, v_run;
  END IF;
  RETURN concat_ws(' ', v_result->>'last_error', CASE WHEN pg_temp.pair('org_a') <> v_a THEN 'own' END, CASE WHEN pg_temp.pair('org_b') <> v_b THEN 'foreign' END);
EXCEPTION WHEN foreign_key_violation THEN RETURN 'the key of the foreign shipment refused it';
END;
$$;
SELECT is(pg_temp.change(h, c), 'own', h || ' changes only the own shipment') FROM (VALUES
  ('shipment_modify', '{"changes": {"cod_amount": "5"}}'::jsonb),
  ('shipment_update_address', '{"address": {"line1": "New street", "city": "Riyadh", "province": "Riyadh", "country": "SA"}}'),
  ('shipment_update_driver', jsonb_build_object('driver_user_id', pg_temp.i('driver_a'))),
  ('shipment_created_notification', jsonb_build_object('recipient_id', pg_temp.i('recipient_other'))),
  ('import', jsonb_build_object('tracking_number', 'WRLPAIRa' || left(pg_temp.i('pair')::text, 6), 'special_instructions', 'Ring twice'))) t(h, c);

SELECT is((SELECT concat_ws('/', wo.key, wc.key)
             FROM shipment_actions a
             JOIN wrl wo ON wo.id = a.organization_id
             JOIN wrl wc ON wc.id = a.client_id
            WHERE a.shipment_id = pg_temp.i('pair') AND a.action_type = 'modify'
            ORDER BY a.created_at DESC LIMIT 1), 'org_a/client_a',
          'modify history stays with the checked organization and client when client_b sorts first');
SELECT is((SELECT concat_ws('/', wo.key, wc.key)
             FROM shipment_actions a
             JOIN wrl wo ON wo.id = a.organization_id
             JOIN wrl wc ON wc.id = a.client_id
            WHERE a.shipment_id = pg_temp.i('pair') AND a.action_type = 'address_update'
            ORDER BY a.created_at DESC LIMIT 1), 'org_a/client_a',
          'address history stays with the checked organization and client when client_b sorts first');
SELECT is((SELECT concat_ws('/', wo.key, wc.key)
             FROM shipment_actions a
             JOIN wrl wo ON wo.id = a.organization_id
             JOIN wrl wc ON wc.id = a.client_id
            WHERE a.shipment_id = pg_temp.i('pair') AND a.action_type = 'driver_update'
            ORDER BY a.created_at DESC LIMIT 1), 'org_a/client_a',
          'driver history stays with the checked organization and client when client_b sorts first');
CREATE FUNCTION pg_temp.import_result() RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_result jsonb;
BEGIN
  v_result := public.tabular_import_write_shipment_v1(jsonb_build_object(
    'organization_id', pg_temp.i('org_a'), 'client_id', pg_temp.i('client_a'),
    'tracking_number', 'WRLPAIRa' || left(pg_temp.i('pair')::text, 6), 'special_instructions', 'Ring twice'));
  RETURN concat_ws(' ', v_result->>'organization_id', v_result->>'tracking_number');
END;
$$;
SELECT is(pg_temp.import_result(), concat_ws(' ', pg_temp.i('org_a'), 'WRLPAIRa' || left(pg_temp.i('pair')::text, 6)),
          'tabular import returns the checked organization and tracking number when client_b sorts first');

SELECT * FROM finish();
ROLLBACK;
