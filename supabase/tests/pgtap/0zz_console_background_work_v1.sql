-- pgTAP: who sees messages, events, stopped labels, refused driver actions and queue counts, and who can try them again.
-- Every read and write takes its scope from the signed-in user. Each write is safe to repeat and stops after three tries.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(161);

CREATE TEMP TABLE bw_id (key text PRIMARY KEY, id uuid NOT NULL DEFAULT gen_random_uuid()) ON COMMIT DROP;
INSERT INTO bw_id (key) SELECT unnest(ARRAY['org', 'other_org', 'platform_org', 'client', 'other_client', 'far_client',
  'sender', 'other_sender', 'recipient', 'shipment', 'other_shipment', 'far_shipment', 'provider', 'far_provider',
  'mapping', 'far_mapping', 'source', 'far_source', 'template', 'route_run', 'owner', 'ops', 'driver', 'client_admin',
  'sender_user', 'far_owner', 'platform', 'msg_failed', 'msg_sent', 'msg_other_client', 'msg_far', 'msg_alert',
  'msg_bounced', 'hook_failed', 'hook_far', 'hook_again', 'hook_third', 'msg_code', 'msg_marker', 'evt_wait', 'evt_failed', 'evt_far', 'evt_run', 'evt_same', 'evt_resource', 'evt_settings', 'lbl_failed', 'lbl_live',
  'lbl_stuck', 'inbox', 'far_inbox']);
GRANT SELECT ON bw_id TO authenticated;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT id FROM bw_id WHERE key = $1 $$;

CREATE FUNCTION pg_temp.act_as(p_key text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', COALESCE(pg_temp.i(p_key)::text, ''), true);
  PERFORM set_config('request.jwt.claim.role', CASE WHEN p_key IS NULL THEN '' ELSE 'authenticated' END, true);
  PERFORM set_config('request.jwt.claims', CASE WHEN p_key IS NULL THEN ''
    ELSE jsonb_build_object('sub', pg_temp.i(p_key), 'role', 'authenticated')::text END, true);
END;
$f$;
-- Calls an api function the way the browser does.
CREATE FUNCTION pg_temp.call_as(p_key text, p_fn text, p_args jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE plpgsql AS $f$
DECLARE v_result jsonb;
BEGIN
  PERFORM pg_temp.act_as(p_key);
  SET LOCAL ROLE authenticated;
  EXECUTE format('SELECT api.%I(%L::jsonb)', p_fn, p_args) INTO v_result;
  SET LOCAL ROLE postgres;
  PERFORM pg_temp.act_as(NULL);
  RETURN v_result;
END;
$f$;
CREATE FUNCTION pg_temp.keys(p_result jsonb) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT COALESCE(string_agg(b.key, ',' ORDER BY b.key), '')
  FROM jsonb_array_elements(p_result->'rows') r JOIN bw_id b ON b.id = (r->>'id')::uuid
$$;
CREATE FUNCTION pg_temp.row_of(p_result jsonb, p_key text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT r FROM jsonb_array_elements(p_result->'rows') r WHERE r->>'id' = pg_temp.i(p_key)::text
$$;
CREATE FUNCTION pg_temp.queue_of(p_result jsonb, p_key text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT q FROM jsonb_array_elements(p_result->'queues') q WHERE q->>'key' = p_key
$$;

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations (id, name, slug)
SELECT id, 'Background ' || key, 'bw-' || id FROM bw_id WHERE key IN ('org', 'other_org', 'platform_org');
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
  (pg_temp.i('client'), pg_temp.i('org'), 'Background client', 'bw-' || pg_temp.i('client'), 'active'),
  (pg_temp.i('other_client'), pg_temp.i('org'), 'Background other client', 'bw-' || pg_temp.i('other_client'), 'active'),
  (pg_temp.i('far_client'), pg_temp.i('other_org'), 'Background far client', 'bw-' || pg_temp.i('far_client'), 'active');
INSERT INTO public.senders (id, client_id, name, status) VALUES
  (pg_temp.i('sender'), pg_temp.i('client'), 'Background sender', 'active'),
  (pg_temp.i('other_sender'), pg_temp.i('client'), 'Background other sender', 'active');
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT pg_temp.i(u.key), pg_temp.i(u.org), pg_temp.i(u.key) || '@example.test', 'Synthetic ' || u.key, u.type, 'active',
  u.scope, pg_temp.i(u.scope_key)
FROM (VALUES
  ('owner', 'org', 'super_admin', 'tenant', NULL), ('ops', 'org', 'ops_admin', 'tenant', NULL),
  ('driver', 'org', 'driver', 'tenant', NULL), ('client_admin', 'org', 'client_admin', 'client', 'client'),
  ('sender_user', 'org', 'sender_user', 'sender', 'sender'), ('far_owner', 'other_org', 'super_admin', 'tenant', NULL),
  ('platform', 'platform_org', 'super_admin', 'platform', NULL)
) AS u(key, org, type, scope, scope_key);
INSERT INTO public.recipients (id, organization_id, client_id, name, phone_number, preferred_comm_channel)
VALUES (pg_temp.i('recipient'), pg_temp.i('org'), pg_temp.i('client'), 'Synthetic recipient', '+12025550124', 'sms');
INSERT INTO public.shipments (id, organization_id, client_id, sender_id, recipient_id, tracking_number, service_type, status) VALUES
  (pg_temp.i('shipment'), pg_temp.i('org'), pg_temp.i('client'), pg_temp.i('sender'), pg_temp.i('recipient'), 'BW-ONE', 'delivery', 'pending'),
  (pg_temp.i('other_shipment'), pg_temp.i('org'), pg_temp.i('other_client'), NULL, NULL, 'BW-TWO', 'delivery', 'pending'),
  (pg_temp.i('far_shipment'), pg_temp.i('other_org'), pg_temp.i('far_client'), NULL, NULL, 'BW-FAR', 'delivery', 'pending');
INSERT INTO public.providers (id, organization_id, name, provider_type, enabled) VALUES
  (pg_temp.i('provider'), pg_temp.i('org'), 'Synthetic messages', 'comms', true),
  (pg_temp.i('far_provider'), pg_temp.i('other_org'), 'Synthetic far messages', 'comms', true);
INSERT INTO public.mapping_configs (id, mapping_type, mapping_key, mapping_config, mapping_version)
SELECT pg_temp.i(m), 'provider_response', 'bw_' || pg_temp.i(m), '{"success_path":"$.ok","field_mappings":{}}', 1
FROM unnest(ARRAY['mapping', 'far_mapping']) m;
INSERT INTO public.operation_templates (mapping_config_id, provider_id, handler_key, operation_name, call_type, method, url_template)
VALUES (pg_temp.i('mapping'), pg_temp.i('provider'), 'outbound_http', 'send_sms', 'comms_sms', 'POST', 'https://messages.example.com/send');
INSERT INTO public.message_templates (id, organization_id, template_name, event_type, channel, language, body_template, urgency_level)
VALUES (pg_temp.i('template'), pg_temp.i('org'), 'on_the_way', 'shipment_created', 'sms', 'en', 'Synthetic text', 'medium');

INSERT INTO public.outbound_calls (id, call_type, target_type, target_id, method, url, body, status, retry_count, max_retries,
  response_status_code, error_message, shipment_id, context)
SELECT pg_temp.i(m.key), m.type, m.target_type, pg_temp.i(m.target), 'POST', 'https://messages.example.com/send', m.body::jsonb,
  m.status, m.tries, 3, m.code, m.error, pg_temp.i(m.shipment), m.context
FROM (VALUES
  ('msg_failed', 'comms_sms', 'provider', 'provider', '{"message_text":"Private text","recipient":{"phone_number":"+12025550124"}}',
    'permanently_failed', 3, 503, 'secret detail +12025550124', 'shipment', jsonb_build_object('template_id', pg_temp.i('template'))),
  ('msg_sent', 'comms_sms', 'recipient', 'recipient', '{"message":"Private text","stage":"shipment_created"}',
    'completed', 0, 200, NULL, 'shipment', '{}'),
  ('msg_bounced', 'comms_sms', 'provider', 'provider', '{"message_text":"Private text"}', 'completed', 1, 200, NULL, 'shipment', '{}'),
  ('msg_other_client', 'comms_sms', 'provider', 'provider', '{}', 'permanently_failed', 3, 400, 'x', 'other_shipment', '{}'),
  ('msg_alert', 'comms_whatsapp', 'provider', 'provider', '{"message_text":"Alert"}', 'permanently_failed', 3, 401, 'x', NULL, '{}'),
  ('msg_far', 'comms_sms', 'provider', 'far_provider', '{"message_text":"Far"}', 'permanently_failed', 3, 500, 'x', 'far_shipment', '{}'),
  ('hook_failed', 'client_webhook', 'client', 'client', '{}', 'permanently_failed', 3, 500, 'x', 'shipment', '{"canonical_status":"delivered"}'),
  ('hook_far', 'client_webhook', 'client', 'far_client', '{}', 'permanently_failed', 3, 500, 'x', 'far_shipment', '{}')
) AS m(key, type, target_type, target, body, status, tries, code, error, shipment, context);
INSERT INTO public.comms_attempts (outbound_call_id, provider_id, attempt_number, status)
VALUES (pg_temp.i('msg_bounced'), pg_temp.i('provider'), 1, 'bounce');

-- Reading messages.
SELECT is(pg_temp.keys(pg_temp.call_as('ops', 'ui_list_messages_v1')),
  'msg_alert,msg_bounced,msg_failed,msg_other_client,msg_sent', 'an operator sees every message of the organization and no other');
SELECT is(pg_temp.keys(pg_temp.call_as('ops', 'ui_list_messages_v1', '{"view":"failed"}')),
  'msg_alert,msg_bounced,msg_failed,msg_other_client', 'the failed view also holds a message that bounced after it was sent');
SELECT is(pg_temp.keys(pg_temp.call_as('client_admin', 'ui_list_messages_v1')),
  'msg_bounced,msg_failed,msg_sent', 'a client sees messages about its own shipments only');
SELECT is(pg_temp.keys(pg_temp.call_as('sender_user', 'ui_list_messages_v1')),
  'msg_bounced,msg_failed,msg_sent', 'a sender sees messages about its own shipments only');
SELECT is(pg_temp.keys(pg_temp.call_as('far_owner', 'ui_list_messages_v1')), 'msg_far', 'another tenant sees only its own');
SELECT is(pg_temp.keys(pg_temp.call_as('platform', 'ui_list_messages_v1', '{"view":"failed"}')),
  'msg_alert,msg_bounced,msg_failed,msg_far,msg_other_client', 'the platform team sees every tenant');
SELECT is(pg_temp.keys(pg_temp.call_as('ops', 'ui_list_messages_v1',
  jsonb_build_object('shipment_id', pg_temp.i('far_shipment')))), '', 'naming another tenant''s shipment returns nothing');
SELECT throws_ok($$SELECT pg_temp.call_as('driver', 'ui_list_messages_v1')$$, '42501', NULL, 'a driver cannot read messages');
SELECT throws_ok($$SELECT pg_temp.call_as('ops', 'ui_list_messages_v1', '{"limit":5000}')$$, '22023', NULL, 'a page has a fixed upper size');
SELECT is(pg_temp.row_of(pg_temp.call_as('ops', 'ui_list_messages_v1'), 'msg_failed') - 'id' - 'created_at' - 'finished_at' - 'shipment_id',
  '{"organization_name":null,"channel":"sms","template":"on_the_way","recipient":"********124","tracking_number":"BW-ONE",
    "status":"failed","reason_code":"receiver_error","attempts":3,"sent_again":false,"can_send_again":true}'::jsonb,
  'a message shows a masked contact and a fixed reason, and no text or provider error');
SELECT is(jsonb_array_length(pg_temp.call_as('ops', 'ui_list_messages_v1', '{"limit":2,"offset":4}')->'rows'), 1, 'pages follow each other');

-- Sending a message again.
SELECT throws_ok(format($$SELECT pg_temp.call_as(%L, 'ui_send_message_again_v1', %L)$$, who,
  jsonb_build_object('message_id', pg_temp.i('msg_failed'))), '42501', NULL, who || ' cannot send it again')
FROM unnest(ARRAY['driver', 'client_admin', 'sender_user', 'far_owner']) who;
SELECT is(pg_temp.call_as('ops', 'ui_send_message_again_v1', jsonb_build_object('message_id', pg_temp.i('msg_failed')))
  #>> '{error,code}', 'comms_operator_initiated_disabled', 'the communication policy still decides');
SELECT is((SELECT count(*)::int FROM public.outbound_calls WHERE context ? 'resend_of'), 0, 'a refusal sends nothing');
SELECT public.upsert_settings_value_v1('communication_policy', 'sender', pg_temp.i('sender'),
  '{"version":1,"allow_operator_initiated_send":true,"allowed_channels":["sms"],"templates":["on_the_way"]}', 1, 'Synthetic policy');
SELECT is(pg_temp.call_as('owner', 'ui_send_message_again_v1', jsonb_build_object('message_id', pg_temp.i('msg_failed')))->>'status',
  'queued', 'an owner sends a failed message again');
SELECT is(pg_temp.call_as('owner', 'ui_send_message_again_v1', jsonb_build_object('message_id', pg_temp.i('msg_failed')))->>'status',
  'already_sent_again', 'a second press answers with the same message');
SELECT results_eq($$SELECT count(*)::int, min(body->>'message_text'), min(status), min(context->>'resend_count')
    FROM public.outbound_calls WHERE context->>'resend_of' = pg_temp.i('msg_failed')::text$$,
  $$VALUES (1, 'Synthetic text', 'pending', '1')$$, 'one new message waits, with the text of the template');
SELECT is((pg_temp.row_of(pg_temp.call_as('owner', 'ui_list_messages_v1'), 'msg_failed')->>'can_send_again')::boolean, false,
  'the list stops offering it');
SELECT is((SELECT decision_inputs->>'actor_user_id' FROM public.decision_log
    WHERE resource_id = pg_temp.i('msg_failed') AND decision_point = 'ui_send_message_again_v1'),
  pg_temp.i('owner')::text, 'the decision log names who sent it');
SELECT is(pg_temp.call_as('owner', 'ui_send_message_again_v1', jsonb_build_object('message_id', pg_temp.i('msg_sent')))
  #>> '{error,code}', 'message_not_failed', 'a delivered message is not sent again');
SELECT is(pg_temp.call_as('owner', 'ui_send_message_again_v1', jsonb_build_object('message_id', pg_temp.i('msg_other_client')))
  #>> '{error,code}', 'message_cannot_be_repeated', 'a message with no text or template is not guessed');
SELECT is(pg_temp.call_as('owner', 'ui_send_message_again_v1', jsonb_build_object('message_id', pg_temp.i('msg_alert')))
  #>> '{error,code}', 'message_has_no_shipment', 'an alert to staff is not sent again from here');
UPDATE public.outbound_calls SET context = context || '{"resend_count":3}' WHERE id = pg_temp.i('msg_bounced');
SELECT is(pg_temp.call_as('owner', 'ui_send_message_again_v1', jsonb_build_object('message_id', pg_temp.i('msg_bounced')))
  #>> '{error,code}', 'retry_limit_reached', 'the third repeat is the last');
-- The pickup code of a hub is filled in when the message leaves. What is stored holds a marker.
INSERT INTO public.outbound_calls (id, call_type, target_type, target_id, method, url, body, status, retry_count, shipment_id, context)
SELECT pg_temp.i(m.key), 'comms_sms', 'provider', pg_temp.i('provider'), 'POST', 'https://messages.example.com/send', m.body,
  'permanently_failed', 3, pg_temp.i('shipment'), m.context
FROM (VALUES ('msg_code', jsonb_build_object('message_text', 'Your pickup code'), '{"source":"fieldops_hub_pickup"}'::jsonb),
  ('msg_marker', jsonb_build_object('text', 'Code __FIELDOPS_' || 'HUB_PICKUP_CODE__'), jsonb_build_object('template_id', pg_temp.i('template')))
) m(key, body, context);
SELECT is(pg_temp.call_as('owner', 'ui_send_message_again_v1', jsonb_build_object('message_id', pg_temp.i(m)))
  #>> '{error,code}', 'message_cannot_be_repeated', m || ' is not sent again') FROM unnest(ARRAY['msg_code', 'msg_marker']) m;
SELECT is(pg_temp.row_of(pg_temp.call_as('owner', 'ui_list_messages_v1'), m)->'can_send_again', 'false'::jsonb, m || ' is not offered')
FROM unnest(ARRAY['msg_code', 'msg_marker']) m;
SELECT is((SELECT count(*)::int FROM public.outbound_calls WHERE context->>'resend_of' IN (pg_temp.i('msg_code')::text, pg_temp.i('msg_marker')::text)),
  0, 'no message leaves with a marker in it');
SELECT throws_ok(format($$SELECT pg_temp.call_as('owner', 'ui_send_message_again_v1', %L)$$,
  jsonb_build_object('message_id', pg_temp.i('hook_failed'))), '42501', NULL, 'an event is not a message');

-- Events received and sent.
INSERT INTO public.webhook_sources (id, organization_id, source_identifier, name, provider_type, mapping_config_id, auth_token_hash, sender_id) VALUES
  (pg_temp.i('source'), pg_temp.i('org'), 'bw-' || pg_temp.i('source'), 'Synthetic shop', 'shopify', pg_temp.i('mapping'), md5(random()::text), pg_temp.i('sender')),
  (pg_temp.i('far_source'), pg_temp.i('other_org'), 'bw-' || pg_temp.i('far_source'), 'Far shop', 'shopify', pg_temp.i('far_mapping'), md5(random()::text), NULL);
INSERT INTO public.webhook_inbox (id, webhook_source_id, provider_type, event_type, raw_payload, processing_status, correlation_id, organization_id, error_message, ack_status_code) VALUES
  (pg_temp.i('inbox'), pg_temp.i('source'), 'shopify', 'order.created', '{"secret":"x"}', 'failed', gen_random_uuid(), pg_temp.i('org'), 'x', 202),
  (pg_temp.i('far_inbox'), pg_temp.i('far_source'), 'shopify', 'order.created', '{}', 'pending', gen_random_uuid(), pg_temp.i('other_org'), NULL, 202);
SELECT is(pg_temp.keys(pg_temp.call_as(who, 'ui_list_webhook_deliveries_v1')), expected, who || ' sees received events in scope')
FROM (VALUES ('ops', 'inbox'), ('client_admin', 'inbox'), ('far_owner', 'far_inbox'), ('platform', 'far_inbox,inbox')) v(who, expected);
SELECT is(pg_temp.keys(pg_temp.call_as(who, 'ui_list_webhook_deliveries_v1', '{"direction":"sent","view":"failed"}')), expected,
  who || ' sees sent events in scope')
FROM (VALUES ('ops', 'hook_failed'), ('client_admin', 'hook_failed'), ('far_owner', 'hook_far'), ('platform', 'hook_failed,hook_far')) v(who, expected);
SELECT ok(NOT pg_temp.row_of(pg_temp.call_as('ops', 'ui_list_webhook_deliveries_v1'), 'inbox') ?| ARRAY['raw_payload', 'error_message', 'headers'],
  'an event row carries no content');
SELECT throws_ok(format($$SELECT pg_temp.call_as(%L, 'ui_list_webhook_deliveries_v1')$$, who), '42501', NULL, who || ' cannot read events')
FROM unnest(ARRAY['driver', 'sender_user']) who;

SELECT throws_ok(format($$SELECT pg_temp.call_as(%L, 'ui_retry_webhook_delivery_v1', %L)$$, who,
  jsonb_build_object('delivery_id', pg_temp.i('hook_failed'))), '42501', NULL, who || ' cannot retry the event')
FROM unnest(ARRAY['driver', 'client_admin', 'sender_user', 'far_owner']) who;
-- A retry follows the client's settings of today.
CREATE FUNCTION pg_temp.retry(p_key text) RETURNS text LANGUAGE sql AS $$
  SELECT COALESCE(r->>'status', r #>> '{error,code}')
  FROM pg_temp.call_as('ops', 'ui_retry_webhook_delivery_v1', jsonb_build_object('delivery_id', pg_temp.i(p_key))) r
$$;
CREATE FUNCTION pg_temp.updates(p_scope text, p_key text, p_policy jsonb) RETURNS void LANGUAGE sql AS $$
  SELECT public.upsert_settings_value_v1('client_webhook_policy', p_scope, pg_temp.i(p_key), '{"version":1}' || p_policy, 1, 'Synthetic')
$$;
SELECT is(pg_temp.retry('hook_failed'), 'client_updates_off', 'a client without updates gets no retry');
SELECT pg_temp.updates('client', 'client', '{"enabled":true,"url":"https://10.0.0.1/hook"}');
SELECT is(pg_temp.retry('hook_failed'), 'client_address_invalid', 'an address that cannot be used is named');
SELECT pg_temp.updates('client', 'client', '{"enabled":true,"url":"https://client.example.com/new","filter":{"mode":"allowlist","statuses":["pending"]}}');
SELECT is(pg_temp.retry('hook_failed'), 'client_updates_off', 'a status the client no longer wants is not sent');
SELECT is((SELECT status FROM public.outbound_calls WHERE id = pg_temp.i('hook_failed')), 'permanently_failed', 'a refused retry changes nothing');
SELECT pg_temp.updates('client', 'client', '{"enabled":true,"url":"https://client.example.com/new"}');

-- The client asked for the same event from the Portal, which made a new call.
INSERT INTO public.outbound_calls (id, call_type, target_type, target_id, method, url, body, status, retry_count, shipment_id, context)
VALUES (pg_temp.i('hook_again'), 'client_webhook', 'client', pg_temp.i('client'), 'POST', 'https://client.example.com/new', '{}', 'permanently_failed', 3,
  pg_temp.i('shipment'), jsonb_build_object('retry_of', pg_temp.i('hook_failed'))),
  (pg_temp.i('hook_third'), 'client_webhook', 'client', pg_temp.i('client'), 'POST', 'https://client.example.com/new', '{}', 'pending', 0,
  pg_temp.i('shipment'), jsonb_build_object('retry_of', pg_temp.i('hook_again')));
SELECT is(pg_temp.retry(h), 'delivery_sent_again', h || ' is not sent while a later delivery is waiting') FROM unnest(ARRAY['hook_failed', 'hook_again']) h;
UPDATE public.outbound_calls SET status = 'completed' WHERE id = pg_temp.i('hook_third');
SELECT is(pg_temp.retry(h), 'delivery_sent_again', h || ' is not sent after a later delivery arrived') FROM unnest(ARRAY['hook_failed', 'hook_again']) h;
SELECT is(pg_temp.row_of(pg_temp.call_as('ops', 'ui_list_webhook_deliveries_v1', '{"direction":"sent"}'), h)->'can_retry', 'false'::jsonb, h || ' is not offered')
FROM unnest(ARRAY['hook_failed', 'hook_again']) h;
UPDATE public.outbound_calls SET status = 'permanently_failed', retry_count = 3 WHERE id = pg_temp.i('hook_third');
SELECT is(pg_temp.row_of(pg_temp.call_as('ops', 'ui_list_webhook_deliveries_v1', '{"direction":"sent"}'), 'hook_failed')->'can_retry', 'true'::jsonb,
  'when every delivery failed it is offered again');

-- The most exact rule wins, as it did when the event was made: here the one of the sender.
SELECT pg_temp.updates('sender', 'sender', '{"enabled":true,"url":"https://sender.example.com/new","method":"PUT","headers":{"x-shop":"two"},"auth":{"mode":"bearer_token_header"}}');
UPDATE public.outbound_calls SET headers = '{"x-shop":"one"}', context = context || '{"auth":{"mode":"api_key_header"},"edge_dispatch":{"url":"https://messages.example.com/send"}}'
WHERE id = pg_temp.i('hook_failed');
SELECT is(pg_temp.call_as('ops', 'ui_retry_webhook_delivery_v1', jsonb_build_object('delivery_id', pg_temp.i('hook_failed')))->>'status',
  answer, answer || ' answers the press') FROM (VALUES (1, 'waiting'), (2, 'already_waiting')) v(n, answer) ORDER BY n;
SELECT results_eq($$SELECT status, retry_count, max_retries FROM public.outbound_calls WHERE id = pg_temp.i('hook_failed')$$,
  $$VALUES ('pending', 3, 4)$$, 'the event gets one more try');
SELECT is((SELECT jsonb_build_object('url', url, 'method', method, 'headers', headers, 'auth', context->'auth', 'old', context->'edge_dispatch')
    FROM public.outbound_calls WHERE id = pg_temp.i('hook_failed')),
  '{"url":"https://sender.example.com/new","method":"PUT","headers":{"content-type":"application/json","x-shop":"two"},
    "auth":{"mode":"bearer_token_header"},"old":null}'::jsonb, 'with the address, headers and sign-in of today');
SELECT is(pg_temp.retry('hook_again'), 'delivery_sent_again', 'and nothing else of the same event is sent beside it');
SELECT is((SELECT count(*)::int FROM public.decision_log WHERE decision_point = 'ui_retry_webhook_delivery_v1'), 1, 'one retry is recorded');
UPDATE public.outbound_calls SET status = 'permanently_failed', context = context || '{"manual_retry_count":3}' WHERE id = pg_temp.i('hook_failed');
SELECT is(pg_temp.call_as('ops', 'ui_retry_webhook_delivery_v1', jsonb_build_object('delivery_id', pg_temp.i('hook_failed')))
  #>> '{error,code}', 'retry_limit_reached', 'three tries by hand are the limit');

-- Requests.
INSERT INTO public.domain_events (id, organization_id, event_type, status, error_reason, retry_count, payload) VALUES
  (pg_temp.i('evt_wait'), pg_temp.i('org'), 'shipment.address_change_requested', 'pending', NULL, 0, '{}'),
  (pg_temp.i('evt_settings'), pg_temp.i('org'), 'settings_change.review_requested', 'pending', NULL, 0, '{}'),
  (pg_temp.i('evt_failed'), pg_temp.i('org'), 'shipment.synthetic', 'failed', 'x', 3, '{}'),
  (pg_temp.i('evt_far'), pg_temp.i('other_org'), 'shipment.synthetic', 'failed', 'x', 0, '{}');
SELECT public.enqueue_ops_quarantine(pg_temp.i('org'), 'domain_event', pg_temp.i('evt_failed'), 'max_retries_exhausted', 'investigate', '{}', NULL);
SELECT throws_ok(format($$SELECT pg_temp.call_as(%L, %L, %L)$$, who, fn, jsonb_build_object('request_id', pg_temp.i(evt))),
  '42501', NULL, format('%s cannot use %s', who, fn))
FROM unnest(ARRAY['ops', 'driver', 'client_admin', 'far_owner']) who
CROSS JOIN (VALUES ('ui_cancel_request_v1', 'evt_wait'), ('ui_retry_request_v1', 'evt_failed')) v(fn, evt);
SELECT is(pg_temp.call_as('owner', 'ui_cancel_request_v1', jsonb_build_object('request_id', pg_temp.i('evt_settings')))
  #>> '{error,code}', 'request_decided_elsewhere', 'a settings request keeps its own decision');
SELECT is(pg_temp.call_as('owner', 'ui_cancel_request_v1', jsonb_build_object('request_id', pg_temp.i('evt_failed')))
  #>> '{error,code}', 'request_not_waiting', 'a failed request is not cancelled');
SELECT is(pg_temp.call_as('owner', 'ui_cancel_request_v1', jsonb_build_object('request_id', pg_temp.i('evt_wait'), 'reason', 'Asked by mistake'))->>'status',
  answer, answer || ' answers the press') FROM (VALUES (1, 'cancelled'), (2, 'already_cancelled')) v(n, answer) ORDER BY n;
SELECT results_eq($$SELECT status, error_reason, (SELECT string_agg(decision_reason, '|') FROM public.decision_log
      WHERE resource_id = pg_temp.i('evt_wait') AND decision_point = 'ui_cancel_request_v1')
    FROM public.domain_events WHERE id = pg_temp.i('evt_wait')$$,
  $$VALUES ('skipped', 'cancelled_by_person', 'Asked by mistake')$$, 'a cancelled request is skipped once, with the reason');
SELECT is(pg_temp.call_as('owner', 'ui_retry_request_v1', jsonb_build_object('request_id', pg_temp.i('evt_failed')))->>'status',
  answer, answer || ' answers the press') FROM (VALUES (1, 'waiting'), (2, 'already_waiting')) v(n, answer) ORDER BY n;
SELECT results_eq($$SELECT status, retry_count, (SELECT string_agg(status, ',') FROM public.ops_quarantine WHERE resource_id = pg_temp.i('evt_failed'))
    FROM public.domain_events WHERE id = pg_temp.i('evt_failed')$$,
  $$VALUES ('pending', 3, 'replayed')$$, 'the request waits again and leaves the set-aside list');
DO $$ BEGIN FOR i IN 1..2 LOOP
  UPDATE public.domain_events SET status = 'failed' WHERE id = pg_temp.i('evt_failed');
  PERFORM pg_temp.call_as('owner', 'ui_retry_request_v1', jsonb_build_object('request_id', pg_temp.i('evt_failed')));
END LOOP; END $$;
UPDATE public.domain_events SET status = 'failed' WHERE id = pg_temp.i('evt_failed');
SELECT is(pg_temp.call_as('owner', 'ui_retry_request_v1', jsonb_build_object('request_id', pg_temp.i('evt_failed')))
  #>> '{error,code}', 'retry_limit_reached', 'three tries by hand are the limit');

-- Labels.
INSERT INTO public.label_template_specs (id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs)
VALUES (pg_temp.i('template'), pg_temp.i('org'), 'bw_label', 1, 'tenant', pg_temp.i('org'),
  '{"page":{"width_mm":100,"height_mm":150,"dpi":203},"barcode":{"type":"CODE128","value_path":"box.barcode"}}', '[]');
INSERT INTO public.label_jobs (id, organization_id, client_id, shipment_id, label_type, template_id, template_version, template_snapshot,
  status, attempts, max_attempts, job_purpose, idempotency_key, lease_expires_at)
SELECT pg_temp.i(l.key), pg_temp.i('org'), pg_temp.i('client'), pg_temp.i('shipment'), 'shipping', pg_temp.i('template'), 1, '{}',
  l.status, l.attempts, 3, 'primary', l.key, l.lease
FROM (VALUES ('lbl_failed', 'failed', 3, NULL), ('lbl_live', 'in_progress', 1, now() + interval '5 minutes'),
  ('lbl_stuck', 'in_progress', 1, now() - interval '1 hour')) l(key, status, attempts, lease);
SELECT is(pg_temp.keys(pg_temp.call_as(who, 'ui_list_stopped_labels_v1')), expected, who || ' sees stopped labels in scope')
FROM (VALUES ('ops', 'lbl_failed,lbl_stuck'), ('client_admin', 'lbl_failed,lbl_stuck'), ('sender_user', 'lbl_failed,lbl_stuck'),
  ('far_owner', '')) v(who, expected);
SELECT throws_ok($$SELECT pg_temp.call_as('driver', 'ui_list_stopped_labels_v1')$$, '42501', NULL, 'a driver cannot read stopped labels');
SELECT throws_ok(format($$SELECT pg_temp.call_as(%L, 'ui_requeue_label_job_v1', %L)$$, who,
  jsonb_build_object('label_job_id', pg_temp.i('lbl_failed'))), '42501', NULL, who || ' cannot retry the label')
FROM unnest(ARRAY['driver', 'client_admin', 'sender_user', 'far_owner']) who;
SELECT is(pg_temp.call_as('ops', 'ui_requeue_label_job_v1', jsonb_build_object('label_job_id', pg_temp.i('lbl_live')))
  #>> '{error,code}', 'label_not_stopped', 'a label that is being made is left alone');
SELECT is(pg_temp.call_as('ops', 'ui_requeue_label_job_v1', jsonb_build_object('label_job_id', pg_temp.i(job)))->>'status',
  answer, job || ' ' || answer)
FROM (VALUES (1, 'lbl_failed', 'waiting'), (2, 'lbl_failed', 'already_waiting'), (3, 'lbl_stuck', 'waiting')) v(n, job, answer) ORDER BY n;
SELECT results_eq($$SELECT status, attempts, max_attempts, retry_state->0->>'by' FROM public.label_jobs WHERE id = pg_temp.i('lbl_failed')$$,
  $$SELECT 'pending', 3, 4, pg_temp.i('ops')::text$$, 'the label gets one more try and keeps who asked');

-- Driver app actions the server refused.
INSERT INTO public.fieldops_outbox_rejections (organization_id, actor_id, device_id, session_id, entry_hash, action_kind, failure_reason,
  error_code, shipment_id, route_run_id, queued_at, failed_at, expires_at)
SELECT pg_temp.i(org), pg_temp.i('driver'), gen_random_uuid(), gen_random_uuid(), decode(md5(org), 'hex'), 'parcel_scan', 'conflict', '23505',
  pg_temp.i(shipment), pg_temp.i('route_run'), now() - interval '2 hours', now() - interval '1 hour', now() + interval '1 day'
FROM (VALUES ('org', 'shipment'), ('other_org', 'far_shipment')) v(org, shipment);
SELECT is(pg_temp.call_as('ops', 'ui_list_driver_app_refusals_v1')->'rows'->0->>'driver_name', 'Synthetic driver', 'an operator sees who was refused');
SELECT is((pg_temp.call_as(who, 'ui_list_driver_app_refusals_v1')->>'total')::int, n, who || ' sees refused actions in scope')
FROM (VALUES ('ops', 1), ('far_owner', 1), ('platform', 2)) v(who, n);
SELECT throws_ok(format($$SELECT pg_temp.call_as(%L, 'ui_list_driver_app_refusals_v1')$$, who), '42501', NULL, who || ' cannot read refused actions')
FROM unnest(ARRAY['driver', 'client_admin', 'sender_user']) who;

-- Queue counts.
CREATE FUNCTION pg_temp.background_as(p_key text) RETURNS jsonb LANGUAGE plpgsql AS $f$
DECLARE v_result jsonb;
BEGIN
  PERFORM pg_temp.act_as(p_key);
  SET LOCAL ROLE authenticated;
  v_result := api.ui_background_work_v1();
  SET LOCAL ROLE postgres;
  RETURN v_result;
END;
$f$;
SELECT is(pg_temp.queue_of(pg_temp.background_as('ops'), 'requests') - 'oldest_waiting_at',
  '{"key":"requests","waiting":1,"failed":1,"set_aside":0}'::jsonb, 'a tenant sees its own counts');
SELECT is(pg_temp.queue_of(pg_temp.background_as('far_owner'), 'requests')->>'failed', '1', 'another tenant sees its own counts');
SELECT is(pg_temp.queue_of(pg_temp.background_as('far_owner'), 'messages_and_calls')->>'failed', '2', 'calls count for their owner');
SELECT is(pg_temp.queue_of(pg_temp.background_as('far_owner'), 'labels')->>'waiting', '0', 'labels of another tenant are not counted');
SELECT is(pg_temp.background_as('ops')->'jobs', 'null'::jsonb, 'scheduled jobs stay with the platform team');
SELECT ok(jsonb_array_length(pg_temp.background_as('platform')->'jobs') > 20
  AND (pg_temp.queue_of(pg_temp.background_as('platform'), 'requests')->>'failed')::int >= 2, 'the platform team sees jobs and every tenant''s counts');
SELECT throws_ok(format($$SELECT pg_temp.background_as(%L)$$, who), '42501', NULL, who || ' cannot read the counts')
FROM unnest(ARRAY['driver', 'client_admin', 'sender_user']) who;

-- A run that ended is never started again, so a request whose work failed stays in the failed list.
SELECT set_config('x.template', (SELECT id::text FROM public.workflow_templates WHERE name = 'shipment_resort_v1'), true);
SELECT public.upsert_tenant_domain_event_policy(pg_temp.i('org'), jsonb_build_object('shipment.synthetic',
  jsonb_build_object('workflow_template_id', current_setting('x.template'))));
INSERT INTO public.domain_events (id, organization_id, event_type, resource_type, resource_id, status, payload) VALUES
  (pg_temp.i('evt_run'), pg_temp.i('org'), 'shipment.synthetic', 'shipment', pg_temp.i('evt_resource'), 'pending', '{}');
SELECT set_config('app.force_worker', 'domain_events_worker', true);
SELECT public.run_domain_events_worker();
SELECT set_config('app.force_worker', '', true);
SELECT is((SELECT status FROM public.domain_events WHERE id = pg_temp.i('evt_run')), 'processing', 'the worker starts the work');
UPDATE public.workflow_runs SET workflow_status = 'failed', failure_reason = 'x' WHERE id = (SELECT workflow_run_id FROM public.domain_events WHERE id = pg_temp.i('evt_run'));
INSERT INTO public.domain_events (id, organization_id, event_type, resource_type, resource_id, status, error_reason, payload) VALUES
  (pg_temp.i('evt_same'), pg_temp.i('org'), 'shipment.synthetic', 'shipment', pg_temp.i('evt_resource'), 'failed', 'x', '{}');
SELECT is(pg_temp.call_as('owner', 'ui_retry_request_v1', jsonb_build_object('request_id', pg_temp.i(e))) #>> '{error,code}',
  'request_work_ended', e || ' is refused: its run has ended') FROM unnest(ARRAY['evt_run', 'evt_same']) e;
SELECT is((SELECT string_agg(DISTINCT status, ',') FROM public.domain_events WHERE id IN (pg_temp.i('evt_run'), pg_temp.i('evt_same'))),
  'failed', 'and stays in the failed list');
-- SystemWork must make the same decisions on the same real queue rows.
CREATE FUNCTION pg_temp.work_retry(kind text, k text) RETURNS text LANGUAGE sql AS $$
  SELECT COALESCE(r->>'status', r #>> '{error,code}') FROM pg_temp.call_as('owner', 'ui_system_work_action_v1',
    jsonb_build_object('action','retry','reason','test','source_kind',kind,'source_id',pg_temp.i(k),'idempotency_key',k)) r
$$;
SELECT is(pg_temp.work_retry('domain_event', 'evt_run'), 'request_work_ended', 'no retry for an ended run');
SELECT is(pg_temp.work_retry('domain_event', 'evt_failed'), 'retry_limit_reached', 'cannot bypass the request budget');
SELECT is(pg_temp.work_retry('webhook_inbox', 'inbox'), 'unsupported_source', 'no inbox reset without a replay policy');
UPDATE public.webhook_inbox SET event_type = 'shipment.create', error_message = 'missing required context'
WHERE id = pg_temp.i('inbox');
SELECT is(pg_temp.work_retry('webhook_inbox', 'inbox'), 'terminal_failure', 'a terminal shipment failure is refused');
SELECT is((SELECT processing_status FROM public.webhook_inbox WHERE id = pg_temp.i('inbox')), 'failed', 'terminal state survives');
SELECT is(pg_temp.work_retry('outbound_call', 'msg_code'), 'message_cannot_be_repeated', 'pickup codes cannot be repeated');
INSERT INTO bw_id(key) VALUES ('booking');
INSERT INTO public.outbound_calls (id, call_type, target_type, target_id, method, url, body, status, shipment_id)
VALUES (pg_temp.i('booking'), 'provider_api', 'provider', pg_temp.i('provider'), 'POST', 'https://example.com/book',
  '{}', 'permanently_failed', pg_temp.i('shipment'));
SELECT is(pg_temp.work_retry('outbound_call', 'booking'), 'unsupported_source', 'no duplicate provider booking');
SELECT is(pg_temp.work_retry('outbound_call', 'hook_failed'), 'retry_limit_reached', 'delivery budget applies');
UPDATE public.outbound_calls SET context = context - 'manual_retry_count' WHERE id = pg_temp.i('hook_failed');
UPDATE public.outbound_calls SET status = 'completed' WHERE id = pg_temp.i('hook_third');
SELECT is(pg_temp.work_retry('outbound_call', 'hook_failed'), 'delivery_sent_again', 'delivered sibling blocks sending');
UPDATE public.outbound_calls SET status = 'permanently_failed' WHERE id = pg_temp.i('hook_third');
SELECT pg_temp.updates('sender', 'sender', '{"enabled":false,"url":"https://sender.example.com/off"}');
SELECT is(pg_temp.work_retry('outbound_call', 'hook_failed'), 'client_updates_off', 'disabled destination blocks sending');
SELECT is((SELECT count(*)::int FROM public.system_work_action_log WHERE actor_user_id = pg_temp.i('owner')), 0,
  'refused operations leave no success receipts');
SELECT pg_temp.updates('sender', 'sender', '{"enabled":true,"url":"https://sender.example.com/rotated"}');
SELECT is((SELECT r->'can_retry' FROM jsonb_array_elements(pg_temp.call_as('owner', 'ui_system_work_v1',
  '{"queue_key":"messages_and_calls"}')->'dlq') r WHERE r->>'source_id' = pg_temp.i(k)::text),
  eligible::jsonb, k || ' retry eligibility') FROM (VALUES ('booking','false'),('msg_code','false'),('hook_failed','true')) v(k,eligible);
SELECT is(pg_temp.work_retry('outbound_call', 'hook_failed'), 'retry_applied', 'the same intent can now run');
SELECT is((SELECT url FROM public.outbound_calls WHERE id = pg_temp.i('hook_failed')),
  'https://sender.example.com/rotated', 'the current destination wins');
UPDATE public.label_jobs SET attempts = max_attempts, status = 'failed' WHERE id = pg_temp.i('lbl_failed');
SELECT is(pg_temp.work_retry('label_job', 'lbl_failed'), 'retry_applied', 'an exhausted label gets a real retry');
SELECT is((SELECT count(*)::int FROM public.lease_label_jobs(pg_temp.i('org'), 60, 10) WHERE id = pg_temp.i('lbl_failed')),
  1, 'the renderer can claim the exhausted label');
SELECT public.upsert_tenant_domain_event_policy(pg_temp.i('org'), jsonb_build_object('webhook_inbox.replay_requested',
  jsonb_build_object('workflow_template_id', current_setting('x.template'))));
INSERT INTO bw_id(key) VALUES ('retryable_inbox'), ('ended_inbox');
INSERT INTO public.webhook_inbox (id, webhook_source_id, provider_type, event_type, raw_payload, processing_status, correlation_id, organization_id)
SELECT id, pg_temp.i('source'), 'shopify', 'order.created', '{}', 'failed', gen_random_uuid(), pg_temp.i('org')
FROM bw_id WHERE key IN ('retryable_inbox','ended_inbox');
INSERT INTO bw_id(key,id) SELECT 'prior_run', public.start_workflow_run(current_setting('x.template')::uuid,
  jsonb_build_object('organization_id', pg_temp.i('org'), 'resource_type','webhook_inbox','resource_id',pg_temp.i('ended_inbox')));
UPDATE public.workflow_runs SET workflow_status = 'failed', failure_reason = 'x' WHERE id = pg_temp.i('prior_run');
SELECT public.enqueue_ops_quarantine(pg_temp.i('org'), 'webhook_inbox', pg_temp.i('ended_inbox'), 'test');
SELECT is(pg_temp.work_retry('webhook_inbox','ended_inbox'), 'request_work_ended', 'a new event cannot restart the same resource');
SELECT is((SELECT w.processing_status || '/' || q.status FROM public.webhook_inbox w JOIN public.ops_quarantine q
  ON q.resource_id = w.id WHERE w.id = pg_temp.i('ended_inbox')), 'failed/open', 'refusal preserves inbox and quarantine');
SELECT ok(NOT EXISTS (SELECT FROM public.domain_events WHERE resource_id = pg_temp.i('ended_inbox'))
  AND NOT EXISTS (SELECT FROM public.webhook_inbox_replays WHERE webhook_inbox_id = pg_temp.i('ended_inbox'))
  AND NOT EXISTS (SELECT FROM public.system_work_action_log WHERE idempotency_key = digest('ended_inbox','sha256')),
  'no request, replay audit or successful intent survives');
SELECT is(pg_temp.work_retry('webhook_inbox', 'retryable_inbox'), 'retry_applied', 'mapped inbox uses replay');
SELECT is((SELECT count(*)::int FROM public.domain_events WHERE resource_id = pg_temp.i('retryable_inbox')
  AND organization_id = pg_temp.i('org') AND status = 'pending' AND event_type = 'webhook_inbox.replay_requested'),
  1, 'replay creates exactly one claimable request');
SET LOCAL app.force_worker = 'domain_events_worker';
SELECT public.run_domain_events_worker();
SELECT ok(EXISTS (SELECT FROM public.domain_events e JOIN public.workflow_runs r ON r.id = e.workflow_run_id
  WHERE e.resource_id = pg_temp.i('retryable_inbox') AND e.status = 'processing' AND r.id <> pg_temp.i('prior_run')
    AND r.context->>'domain_event_id' = e.id::text AND r.workflow_status = 'pending'), 'worker starts a fresh run for this replay');
DELETE FROM public.domain_events WHERE id IN (pg_temp.i('evt_run'), pg_temp.i('evt_same'));

SELECT ok(NOT has_function_privilege('anon', p.oid, 'EXECUTE') AND has_function_privilege('authenticated', p.oid, 'EXECUTE'),
  p.oid::regprocedure || ' is closed to anon')
FROM pg_proc p WHERE p.pronamespace IN ('api'::regnamespace, 'public'::regnamespace)
  AND p.proname IN ('ui_list_messages_v1', 'ui_list_webhook_deliveries_v1', 'ui_list_stopped_labels_v1', 'ui_list_driver_app_refusals_v1',
    'ui_background_work_v1', 'ui_send_message_again_v1', 'ui_retry_webhook_delivery_v1', 'ui_cancel_request_v1',
    'ui_retry_request_v1', 'ui_requeue_label_job_v1')
ORDER BY 1;
SELECT ok(NOT has_table_privilege('authenticated', 'public.outbound_call_owner_v1', 'SELECT')
  AND NOT has_function_privilege('authenticated', 'public.ui_lock_request_v1(uuid)', 'EXECUTE'), 'the helpers stay internal');

SELECT * FROM finish();
ROLLBACK;
