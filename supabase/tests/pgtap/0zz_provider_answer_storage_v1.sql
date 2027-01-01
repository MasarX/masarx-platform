-- pgTAP: the api-caller stores what a provider answers, with its own role and sign-in, and a call without a stored answer
-- counts as an attempt.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

CREATE TEMP TABLE f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS client, gen_random_uuid() AS sender, gen_random_uuid() AS source, gen_random_uuid() AS address, gen_random_uuid() AS shipment, 'PA-' || left(gen_random_uuid()::text, 8) AS tracking;
INSERT INTO organizations (id, name, slug) SELECT org, 'Provider answer', 'provider-answer-' || org FROM f;
INSERT INTO clients (id, organization_id, name, slug, status) SELECT client, org, 'Client', 'provider-answer-' || client, 'active' FROM f;
INSERT INTO senders (id, client_id, name, brand_name, status) SELECT sender, client, 'Sender', 'Sender', 'active' FROM f;
INSERT INTO mapping_configs (id, organization_id, mapping_type, mapping_key, mapping_config) SELECT source, org, 'webhook_inbound', 'provider-answer-' || source, '{}' FROM f;
INSERT INTO webhook_sources (id, organization_id, source_identifier, name, provider_type, mapping_config_id, auth_token_hash) SELECT source, org, 'provider-answer-' || source, 'Source', 'api_gateway', source, md5(random()::text) FROM f;
INSERT INTO addresses (id, organization_id, client_id, line1, city, raw_input, validation_status) SELECT address, org, client, 'Line', 'Riyadh', '{}', 'pending' FROM f;
SET LOCAL session_replication_role = replica;
INSERT INTO shipments (id, organization_id, client_id, tracking_number, status, service_type) SELECT shipment, org, client, tracking, 'created', 'delivery' FROM f;
SET LOCAL session_replication_role = origin;

-- A call to a provider in the place where its workflow makes it. A test database can hold more routes and templates than the
-- shipped ones, so each kind takes one.
CREATE TEMP TABLE kinds AS SELECT DISTINCT ON (kind) * FROM (
SELECT 'cancellation' AS kind, r.id AS route, r.provider_id AS provider, '{}'::jsonb AS body, '{}'::jsonb AS answer, jsonb_build_object('api_gateway_path_params', jsonb_build_object('shipmentId', tracking)) AS context, 'api_gateway_shipment_cancel_default_v1' AS workflow, 'api_gateway_dispatch_outbound' AS step
  FROM f, api_routes r WHERE r.scope_type = 'global' AND r.enabled AND r.policy#>>'{postprocess,mode}' = 'shipment_cancel_v1'
UNION ALL
SELECT 'new shipment', r.id, r.provider_id, '{"pkg": {"receiverName": "Receiver", "receiverPhone": "+12025550123", "invoiceNumber": "PA-1", "shipmentType": "COD", "serviceType": "STANDARD", "cod": "50", "quantity": 1}, "originAddress": {"addressLine1": "A", "city": "Riyadh", "region": "Riyadh", "country": "SA"}, "destinationAddress": {"addressLine1": "B", "city": "Riyadh", "region": "Riyadh", "country": "SA"}}',
       jsonb_build_object('id', 12345652, 'barcode', tracking || '-NEW'), '{}', 'api_gateway_shipment_create_default_v1', 'api_gateway_dispatch_outbound'
  FROM f, api_routes r WHERE r.scope_type = 'global' AND r.enabled AND r.policy#>>'{postprocess,mode}' = 'shipment_create_v1'
UNION ALL
SELECT 'geocoding', NULL, t.provider_id, '{}', '{"items": [{"title": "X", "resultType": "houseNumber", "address": {"label": "X", "countryCode": "SAU", "city": "Riyadh"}, "position": {"lat": 24.7, "lng": 46.7}, "scoring": {"queryScore": 0.98, "fieldScore": {"city": 1}}}]}',
       jsonb_build_object('operation_template_id', t.id, 'operation_name', t.operation_name, 'address_id', address), 'workflow_geocoding_standard', 'provider_dispatch'
  FROM f, operation_templates t JOIN providers p ON p.id = t.provider_id WHERE t.operation_name = 'geocoding_here_forward_v1' AND p.name = 'here_geocoding'
) shipped ORDER BY kind, route, provider;
SELECT set_eq('SELECT kind FROM kinds', ARRAY['cancellation', 'new shipment', 'geocoding'], 'the shipped configuration has all three kinds of calls');

CREATE FUNCTION pg_temp.make_call(p_kind TEXT, p_limit INT) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE k RECORD; v_call UUID := gen_random_uuid(); v_request UUID; v_run UUID; v_step RECORD;
BEGIN
  PERFORM set_config('request.jwt.claims', '', TRUE);
  SELECT * INTO k FROM kinds, f WHERE kind = p_kind LIMIT 1;
  v_request := CASE WHEN k.route IS NOT NULL THEN gen_random_uuid() END;
  IF v_request IS NOT NULL THEN
    INSERT INTO public.api_gateway_requests (id, organization_id, client_id, sender_id, source_id, correlation_id, route_id, method, path, request_headers, request_body, received_at)
    VALUES (v_request, k.org, k.client, k.sender, k.source, gen_random_uuid(), k.route, 'POST', '/x', '{}', k.body, now());
  END IF;
  v_run := public.start_workflow_run((SELECT id FROM public.workflow_templates WHERE name = k.workflow AND scope_type = 'global'), jsonb_strip_nulls(jsonb_build_object('organization_id', k.org, 'client_id', k.client, 'sender_id', k.sender, 'address_id', CASE WHEN p_kind = 'geocoding' THEN k.address END, 'api_gateway_request_id', v_request, 'api_gateway_route_id', k.route)));
  SELECT * INTO v_step FROM public.workflow_run_steps s WHERE s.workflow_run_id = v_run AND s.handler_key = k.step ORDER BY s.sequence_order LIMIT 1;
  SET LOCAL session_replication_role = replica;
  UPDATE public.workflow_run_steps SET step_status = 'completed', operation_completed_at = now() WHERE workflow_run_id = v_run AND sequence_order < v_step.sequence_order;
  UPDATE public.workflow_run_steps SET step_status = 'in_progress', operation_started_at = now() WHERE id = v_step.id;
  UPDATE public.workflow_runs SET workflow_status = 'in_progress' WHERE id = v_run;
  INSERT INTO public.outbound_calls (id, organization_id, call_type, target_type, target_id, method, url, headers, body, status, priority, retry_count, max_retries, scheduled_at, correlation_id, workflow_run_step_id, context)
  VALUES (v_call, k.org, 'provider_api', 'provider', k.provider, 'POST', 'https://example.invalid/x', '{}', k.body, 'pending_edge', 100, 0, p_limit, now(), gen_random_uuid(), v_step.id,
    k.context || jsonb_strip_nulls(jsonb_build_object('organization_id', k.org, 'client_id', k.client, 'api_gateway_request_id', v_request, 'api_gateway_route_id', k.route)));
  SET LOCAL session_replication_role = origin;
  UPDATE public.api_gateway_requests SET outbound_call_id = v_call WHERE id = v_request;
  RETURN v_call;
END;
$$;
-- Runs a statement with the database role and the sign-in of the api-caller, as the API does. Returns 'done' or the error.
CREATE FUNCTION pg_temp.as_caller(p_statement TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_result TEXT := 'done';
BEGIN
  PERFORM set_config('request.jwt.claim.sub', '', TRUE), set_config('request.jwt.claim.role', '', TRUE), set_config('request.jwt.claims', '{"role": "edge_api_caller_role", "sub": "edge-function", "aud": "authenticated"}', TRUE);
  BEGIN
    SET LOCAL ROLE edge_api_caller_role;
    EXECUTE p_statement;
  EXCEPTION WHEN OTHERS THEN v_result := sqlstate || ' ' || sqlerrm;
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', TRUE);
  RETURN v_result;
END;
$$;
-- One round: the api-caller takes the call, the provider answers, and the answer is reported. Or nobody reports anything.
CREATE FUNCTION pg_temp.round(p_call UUID, p_answer JSONB) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_token UUID; v_result TEXT := 'nothing reported';
BEGIN
  UPDATE public.outbound_calls SET scheduled_at = now() WHERE id = p_call AND status = 'pending_edge';
  BEGIN
    SELECT lease_token INTO v_token FROM public.claim_edge_job_by_id_v1(p_call);
  EXCEPTION WHEN OTHERS THEN RETURN 'not sent';
  END;
  IF p_answer IS NOT NULL THEN
    v_result := pg_temp.as_caller(format('SELECT api.mark_claimed_edge_job_success_v1(%L, %L, 200, ''{}'', %L, 5)', p_call, v_token, p_answer));
  END IF;
  UPDATE public.outbound_calls SET lease_expires_at = now() - interval '1 second' WHERE id = p_call AND status = 'in_progress_edge';
  PERFORM public.requeue_expired_edge_jobs(500);
  RETURN v_result;
END;
$$;

-- The other kinds of calls: a change of a shipment, a message, an update to a client and a label.
CREATE TEMP TABLE simple AS SELECT s.*, gen_random_uuid() AS id, gen_random_uuid() AS token FROM (
  (SELECT 'change of a shipment' AS kind, 'provider_api' AS call_type, r.provider_id AS target, r.id AS route, '{}'::jsonb AS answer FROM api_routes r WHERE r.scope_type = 'global' AND r.enabled AND r.policy#>>'{postprocess,mode}' = 'shipment_update_v1' ORDER BY r.id LIMIT 1)
  UNION ALL SELECT m.kind, m.call_type, CASE WHEN m.call_type <> 'client_webhook' THEN (SELECT id FROM providers WHERE public.outbound_provider_in_organization_v1(id, (SELECT org FROM f)) ORDER BY id LIMIT 1) END, NULL, m.answer FROM (VALUES ('WhatsApp message', 'comms_whatsapp', '{"messages": [{"id": "wamid.1"}]}'::jsonb), ('SMS', 'comms_sms', '{"id": "1"}'), ('email', 'comms_email', '{"id": "1"}'), ('update to a client', 'client_webhook', '{}')) AS m(kind, call_type, answer)) s;
CREATE TEMP TABLE requests AS SELECT id AS call, gen_random_uuid() AS id FROM simple WHERE route IS NOT NULL;
INSERT INTO api_gateway_requests (id, organization_id, client_id, sender_id, source_id, correlation_id, route_id, method, path, request_headers, request_body, received_at) SELECT q.id, org, client, sender, source, gen_random_uuid(), s.route, 'PUT', '/x', '{}', '{}', now() FROM requests q JOIN simple s ON s.id = q.call, f;
CREATE TEMP TABLE simple_run AS SELECT start_workflow_run((SELECT id FROM workflow_templates WHERE name = 'api_gateway_shipment_update_default_v1' AND scope_type = 'global'), jsonb_build_object('organization_id', org, 'client_id', client)) AS id FROM f;
SET LOCAL session_replication_role = replica;
INSERT INTO outbound_calls (id, organization_id, call_type, target_type, target_id, method, url, headers, body, status, priority, retry_count, max_retries, scheduled_at, correlation_id, workflow_run_step_id, context, edge_lease_token, lease_expires_at)
SELECT s.id, org, s.call_type, CASE WHEN s.call_type = 'client_webhook' THEN 'client' ELSE 'provider' END, COALESCE(s.target, client), 'POST', 'https://example.invalid/x', '{}', '{}', 'in_progress_edge', 100, 0, 3, now(), gen_random_uuid(), (SELECT w.id FROM workflow_run_steps w JOIN simple_run r ON r.id = w.workflow_run_id ORDER BY w.sequence_order LIMIT 1),
  jsonb_strip_nulls(jsonb_build_object('organization_id', org, 'client_id', client, 'api_gateway_request_id', q.id, 'api_gateway_route_id', s.route, 'api_gateway_path_params', jsonb_build_object('shipmentId', tracking, 'packageId', tracking))), s.token, now() + interval '5 minutes' FROM simple s LEFT JOIN requests q ON q.call = s.id, f;
SET LOCAL session_replication_role = origin;
-- Use a real renderer bridge and lease for the label-specific settlement path.
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
SELECT public.upsert_label_provider_settings_v1('global', NULL, jsonb_build_object('version', 1, 'providers',
  jsonb_build_array(jsonb_build_object('name', 'answer-fixture', 'invoke_url',
    'https://renderer.example.test/functions/v1/label-renderer', 'invoke_secret', encode(gen_random_bytes(20), 'hex')))),
  'Synthetic renderer answer');
CREATE TEMP TABLE label_receipt AS SELECT public.invoke_label_renderer(1, jsonb_build_object('organization_id', org)) AS receipt FROM f;
INSERT INTO simple(kind, call_type, answer, id, token)
SELECT 'label', 'provider_api', '{"ok":true}', claim.job_id, claim.lease_token
FROM label_receipt r CROSS JOIN LATERAL public.claim_edge_job_by_id_v1((r.receipt->>'edge_job_id')::uuid) claim;
SELECT set_config('request.jwt.claims', '', true);
SELECT is((SELECT count(*)::int FROM simple), 6, 'six other kinds of calls');
SELECT is(pg_temp.as_caller(format('SELECT api.mark_claimed_edge_job_success_v1(%L, %L, 200, ''{}'', %L, 5)', id, token, answer)), 'done', kind || ': the answer is stored') FROM simple;
SELECT is(o.status || ' ' || o.response_status_code || ' ' || (o.context ? 'answer_not_processed')::text, 'completed 200 false', s.kind || ': and processed') FROM simple s JOIN outbound_calls o USING (id);

-- Every answer is stored at once, and the workflow goes on.
CREATE TEMP TABLE calls AS SELECT kind, answer, pg_temp.make_call(kind, 3) AS id FROM kinds;
SELECT is(pg_temp.round(id, answer), 'done', kind || ': the answer is stored') FROM calls;
SELECT is(concat_ws(' ', o.status, s.step_status, o.context->'answer_not_processed'), 'completed completed', c.kind || ': the call and its workflow step are done') FROM calls c JOIN outbound_calls o USING (id) JOIN workflow_run_steps s ON s.id = o.workflow_run_step_id;
SELECT is(pg_temp.round(id, answer), 'not sent', kind || ': the call does not go out again') FROM calls;
SELECT is((SELECT status FROM shipments JOIN f ON shipments.id = f.shipment), 'cancelled', 'the shipment is canceled here too');
SELECT is((SELECT count(*)::int FROM shipments s, f WHERE s.client_id = f.client AND s.tracking_number = f.tracking || '-NEW'), 1, 'the new shipment exists here once');
SELECT ok((SELECT coordinates IS NOT NULL AND validation_status = 'valid' FROM addresses JOIN f ON addresses.id = f.address), 'the address has its position');

-- The audit names the service, a person, and nobody for work of the database itself.
SELECT is((SELECT actor_type || ' ' || COALESCE(actor_user_id::text, '-') || ' ' || (metadata->>'service') FROM audit_events, f WHERE resource_id = shipment::text ORDER BY audit_events.created_at DESC, audit_events.id DESC LIMIT 1), 'service - edge_api_caller_role', 'the audit says which service canceled the shipment');
SELECT is(signed_in_service_v1(), x.answer, x.what) FROM (VALUES
  ('{"role": "edge_webhook_role", "sub": "edge-function"}', 'edge_webhook_role', 'a service is named by its role'), ('{"role": "service_role", "sub": "nightly-job"}', 'nightly-job', 'or by its name when it has the general role'), ('{"role": "service_role"}', NULL, 'without a name there is none'),
  ('{"role": "authenticated", "sub": "a0000000-0000-4000-8000-000000000001"}', NULL, 'a person is no service'), ('{"role": "authenticated", "sub": "somebody"}', NULL, 'nor is a user with a broken id'),
  ('{"role": "service_role", "sub": "   "}', NULL, 'blank service names are ignored'), ('{"sub": "spoofed-service"}', NULL, 'a service name without a role is ignored')) AS x(claims, answer, what), LATERAL (SELECT set_config('request.jwt.claims', x.claims, TRUE)) c;
SELECT set_config('request.jwt.claims', '', TRUE);

-- A second organization makes cross-organization scope checks observable.
CREATE TEMP TABLE other_f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS client, gen_random_uuid() AS sender;
INSERT INTO organizations (id, name, slug) SELECT org, 'Other provider answer', 'provider-answer-other-' || org FROM other_f;
INSERT INTO clients (id, organization_id, name, slug, status) SELECT client, org, 'Other Client', 'provider-answer-other-' || client, 'active' FROM other_f;
INSERT INTO senders (id, client_id, name, brand_name, status) SELECT sender, client, 'Other Sender', 'Other Sender', 'active' FROM other_f;

-- The api-caller reads three settings while it stores an answer, only for the organization of that call, and no other.
CREATE FUNCTION pg_temp.may_read(p_category TEXT, p_call UUID, p_organization UUID) RETURNS TEXT LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('app.answered_call_id', COALESCE(p_call::text, ''), TRUE), set_config('request.jwt.claims', '{"role": "edge_api_caller_role", "sub": "edge-function"}', TRUE), set_config('role', 'edge_api_caller_role', TRUE);
  PERFORM public.settings_policy_assert_context_scope_v1(p_category, jsonb_build_object('organization_id', p_organization));
  PERFORM set_config('role', 'none', TRUE), set_config('request.jwt.claims', '', TRUE);
  RETURN 'yes';
EXCEPTION WHEN insufficient_privilege THEN RETURN 'no';
END;
$$;
CREATE FUNCTION pg_temp.scope_result(p_category TEXT, p_call UUID, p_context JSONB, p_scope_path JSONB) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_result TEXT := 'allowed';
BEGIN
  PERFORM set_config('app.answered_call_id', p_call::text, TRUE), set_config('request.jwt.claims', '{"role": "edge_api_caller_role", "sub": "edge-function"}', TRUE), set_config('role', 'edge_api_caller_role', TRUE);
  BEGIN
    PERFORM public.settings_policy_assert_context_scope_v1(p_category, p_context, p_scope_path);
  EXCEPTION WHEN OTHERS THEN
    v_result := SQLSTATE;
  END;
  PERFORM set_config('role', 'none', TRUE), set_config('request.jwt.claims', '', TRUE);
  RETURN v_result;
END;
$$;
GRANT EXECUTE ON FUNCTION public.settings_policy_assert_context_scope_v1(TEXT, JSONB, JSONB, UUID) TO edge_api_caller_role;
SELECT is(pg_temp.may_read(c.category, id, org), c.answer, format('the api-caller reads %s: %s', c.category, c.answer)) FROM f, (SELECT id FROM calls WHERE kind = 'cancellation') k, (VALUES ('client_webhook_policy', 'yes'), ('label_design', 'yes'), ('geocoding_policy', 'yes'), ('access_control_policy', 'no'), ('cod_policy', 'no'), ('settlement_policy', 'no')) AS c(category, answer);
SELECT is(pg_temp.may_read(c, NULL, org), 'no', format('without an answer to store it does not read %s', c)) FROM f, unnest(ARRAY['client_webhook_policy', 'label_design', 'geocoding_policy']) c;
SELECT is(pg_temp.may_read(c, id, gen_random_uuid()), 'no', format('nor %s of another organization', c)) FROM calls, unnest(ARRAY['client_webhook_policy', 'label_design', 'geocoding_policy']) c WHERE kind = 'cancellation';
SELECT is(pg_temp.scope_result('client_webhook_policy', (SELECT id FROM calls WHERE kind = 'cancellation' LIMIT 1),
  jsonb_build_object('organization_id', f.org, 'sender_id', o.sender), NULL), '42501', 'a sender from another organization is rejected')
  FROM f, other_f o;
SELECT is(pg_temp.scope_result('label_design', (SELECT id FROM calls WHERE kind = 'cancellation' LIMIT 1),
  jsonb_build_object('organization_id', f.org),
  jsonb_build_array(jsonb_build_object('scope_type', 'tenant', 'scope_id', f.org), jsonb_build_object('scope_type', 'client', 'scope_id', o.client))),
  '42501', 'a mixed-organization scope path is rejected')
  FROM f, other_f o;
SELECT is(COALESCE(current_setting('app.answered_call_id', TRUE), ''), '', 'nothing stays open after an answer') FROM (SELECT set_config('app.answered_call_id', '', TRUE)) x, LATERAL (SELECT pg_temp.round(pg_temp.make_call('geocoding', 3), (SELECT answer FROM kinds WHERE kind = 'geocoding' LIMIT 1))) y;

-- A response already in flight is stored even after its organization is paused, and no next step starts.
CREATE TEMP TABLE paused_call AS SELECT pg_temp.make_call('geocoding', 3) AS id;
CREATE TEMP TABLE paused_lease AS SELECT lease_token FROM public.claim_edge_job_by_id_v1((SELECT id FROM paused_call));
UPDATE organizations SET billing_status = 'suspended' WHERE id = (SELECT org FROM f);
SELECT is(pg_temp.as_caller(format('SELECT api.mark_claimed_edge_job_success_v1(%L, %L, 200, ''{}'', %L, 5)',
  (SELECT id FROM paused_call), (SELECT lease_token FROM paused_lease), (SELECT answer FROM kinds WHERE kind = 'geocoding' LIMIT 1))), 'done',
  'an in-flight answer is accepted for a paused organization');
SELECT is((SELECT status FROM outbound_calls WHERE id = (SELECT id FROM paused_call)), 'completed', 'the paused call stores its answer');
SELECT ok((SELECT NOT context ? 'answer_not_processed' FROM outbound_calls WHERE id = (SELECT id FROM paused_call)), 'the paused answer is not parked for retry');
SELECT is((SELECT count(*) FROM workflow_run_steps s JOIN outbound_calls o ON o.workflow_run_step_id = s.id
  WHERE o.id = (SELECT id FROM paused_call) AND s.step_status = 'in_progress'), 0::bigint, 'the paused organization starts no next workflow step');
UPDATE organizations SET billing_status = 'active' WHERE id = (SELECT org FROM f);

-- A call without a stored answer counts as an attempt, waits like one, and ends when none is left.
CREATE TEMP TABLE lost AS SELECT pg_temp.make_call('geocoding', 3) AS id;
CREATE TEMP TABLE rounds AS SELECT n, NULL::text AS sent, NULL::text AS status, NULL::int AS attempts, NULL::int AS wait FROM generate_series(1, 4) n;
DO $$ DECLARE v_n INT; v_call UUID := (SELECT id FROM lost); v_sent TEXT;
BEGIN
  FOR v_n IN 1..4 LOOP
    v_sent := pg_temp.round(v_call, NULL);
    UPDATE rounds SET sent = v_sent, status = o.status, attempts = o.retry_count, wait = CASE WHEN o.status = 'pending_edge' THEN extract(epoch FROM o.scheduled_at - now())::int END FROM public.outbound_calls o WHERE o.id = v_call AND rounds.n = v_n;
  END LOOP;
END $$;
SELECT results_eq('SELECT n, sent, status, attempts, wait FROM rounds ORDER BY n', $$VALUES (1, 'nothing reported', 'pending_edge', 1, 30), (2, 'nothing reported', 'pending_edge', 2, 120), (3, 'nothing reported', 'permanently_failed', 3, NULL), (4, 'not sent', 'permanently_failed', 3, NULL)$$, 'three attempts with the usual waiting times, then the call has failed and is not sent again');
SELECT is(o.error_message, 'no_result_reported: no result was stored for this call after 3 attempts', 'the call says why') FROM outbound_calls o JOIN lost USING (id);
SELECT is(s.step_status, 'failed', 'and so its workflow step has failed') FROM outbound_calls o JOIN lost USING (id) JOIN workflow_run_steps s ON s.id = o.workflow_run_step_id;
SELECT is((SELECT array_agg(d.decision_outcome ORDER BY (d.decision_inputs->>'retry_count')::int) FROM decision_log d JOIN lost ON d.resource_id = lost.id WHERE d.decision_point = 'requeue_expired_edge_jobs'), ARRAY['requeued', 'requeued', 'permanently_failed'], 'the decision log has all three');
-- The provider can have created a new shipment, so that call never goes out a second time. The second one has repeated before.
CREATE TEMP TABLE unsure AS SELECT pg_temp.make_call('new shipment', 3) AS id, what FROM unnest(ARRAY['a new shipment', 'one that repeated before']) what;
INSERT INTO decision_log (organization_id, decision_category, resource_type, resource_id, decision_point, decision_outcome, performed_by_system) SELECT org, 'edge_dispatch', 'outbound_call', id, 'requeue_expired_edge_jobs', 'requeued', 'requeue_expired_edge_jobs' FROM f, unsure, generate_series(1, 5) WHERE what = 'one that repeated before';
SELECT is(pg_temp.round(id, NULL), 'nothing reported', what || ': nobody reports a result') FROM unsure;
SELECT is(concat_ws(' ', o.status, s.step_status, o.error_message), 'permanently_failed failed shipment_creation_unknown: the provider may have created this shipment; check with the provider before sending it again', what || ': the call and its workflow step have failed and say why') FROM unsure JOIN outbound_calls o USING (id) JOIN workflow_run_steps s ON s.id = o.workflow_run_step_id;
SELECT is(pg_temp.round(id, NULL), 'not sent', what || ': it does not go out again') FROM unsure;
SELECT is((SELECT count(*)::int FROM outbound_calls n JOIN workflow_run_steps w ON w.id = n.workflow_run_step_id WHERE w.workflow_run_id = s.workflow_run_id), 1, what || ': and its workflow makes no second call') FROM unsure JOIN outbound_calls o USING (id) JOIN workflow_run_steps s ON s.id = o.workflow_run_step_id;
-- The same after a reported failure. Only a proof that nothing was sent, or a refusal by the provider itself, sends it again.
CREATE FUNCTION pg_temp.failed(p_kind TEXT, p_code INT, p_body JSONB) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE v_call UUID := pg_temp.make_call(p_kind, 3); v_token UUID; v_result TEXT;
BEGIN
  SELECT lease_token INTO v_token FROM public.claim_edge_job_by_id_v1(v_call);
  v_result := pg_temp.as_caller(format('SELECT api.mark_claimed_edge_job_failure_v1(%L, %L, %L, ''{}'', %L, ''the first error'', 5)', v_call, v_token, p_code, p_body));
  IF v_result <> 'done' THEN RAISE EXCEPTION '%', v_result; END IF;
  RETURN v_call;
END;
$$;
CREATE TEMP TABLE failures AS SELECT x.*, pg_temp.failed(kind, code, body) AS id FROM (VALUES
  ('new shipment', 0, '{"code": "request_not_sent"}'::jsonb, TRUE), ('new shipment', 429, NULL, TRUE), ('new shipment', 500, NULL, TRUE), ('new shipment', 503, NULL, TRUE),
  ('new shipment', 0, '{"code": "request_outcome_unknown"}', FALSE), ('new shipment', 0, NULL, FALSE), ('new shipment', 502, NULL, FALSE), ('new shipment', 504, '{"code": "request_not_sent"}', FALSE), ('new shipment', 520, NULL, FALSE), ('new shipment', 524, NULL, FALSE),
  ('cancellation', 0, '{"code": "request_outcome_unknown"}', TRUE), ('cancellation', 504, NULL, TRUE), ('geocoding', 0, NULL, TRUE)) AS x(kind, code, body, again);
SELECT is(concat_ws(' ', o.status, o.retry_count, s.step_status, o.error_message), CASE WHEN x.again THEN 'failed 1 in_progress the first error' ELSE 'permanently_failed 1 failed shipment_creation_unknown: the provider may have created this shipment; check with the provider before sending it again' END,
  format('%s, status %s %s: %s', x.kind, x.code, x.body->>'code', CASE WHEN x.again THEN 'goes out again later' ELSE 'has failed and does not go out again' END)) FROM failures x JOIN outbound_calls o USING (id) JOIN workflow_run_steps s ON s.id = o.workflow_run_step_id;
SELECT is((SELECT d.decision_inputs->>'retry_reason' || ', ' || (d.decision_inputs->>'error') FROM decision_log d WHERE d.resource_id = x.id AND d.decision_point = 'http_execution'), 'shipment_creation_unknown, the first error', 'the decision log keeps the first error') FROM failures x WHERE NOT x.again AND x.code = 502;
-- After the check with the provider the order can be sent as a new request.
INSERT INTO kinds SELECT 'order sent again', route, provider, jsonb_set(body, '{pkg,invoiceNumber}', '"PA-2"'), answer || jsonb_build_object('id', 12345653, 'barcode', (SELECT tracking FROM f) || '-AGAIN'), context, workflow, step FROM kinds WHERE kind = 'new shipment';
CREATE TEMP TABLE again AS SELECT pg_temp.failed('order sent again', 0, NULL) AS first;
INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type) SELECT person, org, person || '@example.invalid', 'Operator', 'ops_admin', 'active', 'tenant' FROM f, (SELECT gen_random_uuid() AS person) p;
CREATE FUNCTION pg_temp.seen(p_call UUID) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_run UUID := (SELECT s.workflow_run_id FROM public.outbound_calls o JOIN public.workflow_run_steps s ON s.id = o.workflow_run_step_id WHERE o.id = p_call); v_seen TEXT;
BEGIN
  PERFORM set_config('request.jwt.claims', (SELECT jsonb_build_object('sub', id, 'role', 'authenticated', 'aal', 'aal2')::text FROM public.users JOIN pg_temp.f ON organization_id = org WHERE full_name = 'Operator' ORDER BY public.users.id LIMIT 1), TRUE), set_config('role', 'authenticated', TRUE);
  SELECT workflow_status || ' ' || split_part(failure_reason, ':', 1) INTO v_seen FROM api.workflow_runs WHERE id = v_run;
  PERFORM set_config('role', 'none', TRUE), set_config('request.jwt.claims', '', TRUE);
  RETURN v_seen;
END;
$$;
SELECT is(pg_temp.seen(first), 'failed shipment_creation_unknown', 'an operator sees the failed order and why in the workflow runs') FROM again;
SELECT is(pg_temp.round(pg_temp.make_call('order sent again', 3), answer), 'done', 'an order that ended as unknown can be sent as a new request') FROM kinds, again WHERE kind = 'order sent again';
SELECT is((SELECT count(*)::int FROM shipments s, f WHERE s.client_id = f.client AND s.tracking_number = f.tracking || '-AGAIN'), 1, 'and its shipment exists here once');
CREATE TEMP TABLE late AS SELECT pg_temp.make_call('geocoding', 1) AS id;
SELECT is(pg_temp.round(id, NULL), 'nothing reported', 'a worker stops before it reports') FROM late;
SELECT is(o.status || ' ' || o.retry_count, 'pending_edge 1', 'one lost round does not end a call, also with a limit of one') FROM outbound_calls o JOIN late USING (id);
SELECT is(pg_temp.round(id, (SELECT answer FROM kinds WHERE kind = 'geocoding' LIMIT 1)), 'done', 'the next worker finishes it') FROM late;
SELECT is(o.status, 'completed', 'and the call is done') FROM outbound_calls o JOIN late USING (id);

-- An answer that cannot be processed stays with its call. The processing is repeated, not the call.
CREATE FUNCTION pg_temp.broken() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'processing is broken'; END; $$;
SET LOCAL session_replication_role = replica;
UPDATE shipments SET status = 'created' WHERE id = (SELECT shipment FROM f);
SET LOCAL session_replication_role = origin;
CREATE TEMP TABLE kept AS SELECT pg_temp.make_call('cancellation', 3) AS id, pg_temp.make_call('cancellation', 3) AS hopeless;
CREATE TRIGGER provider_answer_broken BEFORE UPDATE ON shipments FOR EACH ROW EXECUTE FUNCTION pg_temp.broken();
-- What the every-minute job does after the waiting time.
CREATE FUNCTION pg_temp.later(p_call UUID) RETURNS TEXT LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.outbound_calls SET lease_expires_at = now() - interval '1 second' WHERE id = p_call AND status = 'in_progress_edge';
  PERFORM public.requeue_expired_edge_jobs(500);
  RETURN (SELECT concat_ws(' ', status, retry_count, response_status_code, response_body) FROM public.outbound_calls WHERE id = p_call);
END;
$$;
SELECT is(pg_temp.round(c, '{"confirmed": true}'), 'done', 'the api-caller hands over an answer that cannot be processed') FROM kept, unnest(ARRAY[id, hopeless]) c;
SELECT is(pg_temp.round(id, '{}'), 'not sent', 'the call does not go out again') FROM kept;
SELECT is(pg_temp.later(id), 'in_progress_edge 2 200 {"confirmed": true}', 'the answer stays while the processing is tried again') FROM kept;
SELECT is(pg_temp.later(hopeless), 'in_progress_edge 2 200 {"confirmed": true}', 'the same for one that never works') FROM kept;
SELECT is(pg_temp.later(hopeless), 'permanently_failed 3 200 {"confirmed": true}', 'after three attempts the call has failed and still has its answer') FROM kept;
SELECT is(error_message, 'answer_not_processed: the provider answered, but the answer could not be processed in 3 attempts', 'and says why') FROM outbound_calls JOIN kept ON outbound_calls.id = hopeless;
DROP TRIGGER provider_answer_broken ON shipments;
UPDATE outbound_calls SET retry_count = 1 WHERE id = (SELECT id FROM kept);
SELECT is(pg_temp.later(id), 'completed 1 200 {"confirmed": true}', 'when the processing works again, the stored answer is enough') FROM kept;
SELECT is((SELECT status FROM shipments JOIN f ON shipments.id = f.shipment), 'cancelled', 'and the shipment is canceled');
SELECT ok(NOT context ? 'answer_not_processed', 'nothing is left to do') FROM outbound_calls JOIN kept USING (id);

SELECT ok(NOT has_function_privilege(r, fn, 'EXECUTE'), r || ' cannot call ' || fn) FROM unnest(ARRAY['anon', 'authenticated']) r, unnest(ARRAY['public.signed_in_service_v1()', 'public.provider_answer_setting_organization_v1(text)', 'public.provider_answer_setting_allowed_v1(text, jsonb, jsonb)', 'public.outbound_call_creates_shipment_v1(uuid)', 'public.shipment_creation_unknown_v1()']) fn;
SELECT * FROM finish();
ROLLBACK;
