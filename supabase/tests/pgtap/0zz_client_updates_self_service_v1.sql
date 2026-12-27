-- pgTAP: a client administrator runs status updates for the own client only, and no stored sign-in can leak.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT ok(has_function_privilege('authenticated', f, 'EXECUTE') AND NOT has_function_privilege('anon', f, 'EXECUTE')
  AND NOT has_function_privilege('service_role', f, 'EXECUTE'), f || ' is for signed-in people only')
  FROM unnest(ARRAY['read', 'save', 'deliveries', 'test', 'retry', 'rotate_key', 'remove_key']) n,
       LATERAL (VALUES ('api.client_updates_' || n || '_v1(jsonb)'), ('public.client_updates_' || n || '_v1(jsonb)')) x(f);
SELECT ok(NOT has_function_privilege(r, f, 'EXECUTE'), r || ' cannot run ' || f)
  FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'edge_api_caller_role']) r,
       unnest(ARRAY['public.client_updates_signing_secrets_v1(uuid)', 'public.client_updates_client_v1(uuid,boolean)',
         'public.client_updates_enqueue_v1(public.clients,jsonb,jsonb,uuid,jsonb)', 'public.client_updates_policy_v1(public.clients,uuid,uuid)',
         'public.client_updates_payload_v1(uuid,uuid,text,text,timestamptz)', 'public.client_updates_address_mark_v1(uuid,text)', 'public.client_updates_on_v1(jsonb)', 'public.client_updates_settings_view_v1(text,jsonb)',
         'public.client_updates_log_v1(public.clients,text,text,text,jsonb)', 'public.client_updates_on_status_v1()']) f;
SELECT ok(NOT has_table_privilege(r, 'public.client_update_signing_keys', 'SELECT'), r || ' cannot read the key table')
  FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'edge_api_caller_role']) r;
SELECT ok(NOT has_function_privilege('authenticated', 'public.get_claimed_edge_job_call_spec_v1(uuid,uuid)', 'EXECUTE'),
  'the call with its keys stays with the sender');

CREATE FUNCTION pg_temp.act_as(p_user UUID) RETURNS VOID LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', COALESCE(p_user::TEXT, ''), TRUE), set_config('request.jwt.claim.role', 'authenticated', TRUE),
         set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', p_user, 'role', 'authenticated'))::TEXT, TRUE);
$$;
CREATE FUNCTION pg_temp.sent(p_client UUID) RETURNS INT LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.outbound_calls WHERE target_id = p_client AND call_type = 'client_webhook';
$$;

CREATE FUNCTION pg_temp.client_updates_checks() RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  v_org UUID := gen_random_uuid(); v_other_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid(); v_peer_client UUID := gen_random_uuid(); v_far_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid(); v_admin UUID := gen_random_uuid(); v_peer UUID := gen_random_uuid();
  v_member UUID := gen_random_uuid(); v_staff UUID := gen_random_uuid(); v_far_staff UUID := gen_random_uuid(); v_viewer UUID := gen_random_uuid();
  v_shipment UUID := gen_random_uuid(); v_auth UUID := gen_random_uuid(); v_result JSONB; v_policy JSONB; v_id UUID; v_retry UUID;
  v_first TEXT; v_second TEXT; v_source UUID := gen_random_uuid(); v_partner UUID; v_total INT; v_case RECORD; v_call public.outbound_calls; v_lease UUID := gen_random_uuid();
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'Updates fixture', 'client-updates-' || id FROM unnest(ARRAY[v_org, v_other_org]) o(id);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Client', 'upd-' || v_client, 'active'), (v_peer_client, v_org, 'Peer', 'upd-' || v_peer_client, 'active'),
    (v_far_client, v_other_org, 'Far', 'upd-' || v_far_client, 'active');
  INSERT INTO public.senders (id, client_id, name, status) VALUES (v_sender, v_client, 'Sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (v_admin, v_org, v_admin || '@example.test', 'Admin', 'client_admin', 'active', 'client', v_client),
    (v_peer, v_org, v_peer || '@example.test', 'Peer', 'client_admin', 'active', 'client', v_peer_client),
    (v_member, v_org, v_member || '@example.test', 'Member', 'sender_user', 'active', 'sender', v_sender),
    (v_staff, v_org, v_staff || '@example.test', 'Operator', 'ops_admin', 'active', 'tenant', NULL),
    (v_viewer, v_org, v_viewer || '@example.test', 'Viewer', 'driver', 'active', 'tenant', NULL),
    (v_far_staff, v_other_org, v_far_staff || '@example.test', 'Far operator', 'ops_admin', 'active', 'tenant', NULL);

  -- Who may open whose page.
  FOR v_case IN SELECT * FROM (VALUES (v_admin, v_peer_client, 'a peer client'), (v_admin, v_far_client, 'a client of another tenant'),
    (v_member, v_client, 'a sender user'), (v_member, NULL, 'a sender user without a client'), (v_viewer, v_client, 'staff without client rights'),
    (v_far_staff, v_client, 'an operator of another tenant'), (v_staff, NULL, 'an operator who names no client'), (NULL, v_client, 'nobody')) c(who, client, label) LOOP
    PERFORM pg_temp.act_as(v_case.who);
    FOR v_result IN SELECT to_jsonb(n) FROM unnest(ARRAY['read', 'deliveries', 'test', 'retry', 'rotate_key', 'remove_key', 'save']) n LOOP
      RETURN NEXT throws_ok(format('SELECT public.client_updates_%s_v1(%L)', v_result #>> '{}', jsonb_strip_nulls(jsonb_build_object('client_id', v_case.client))),
        '42501', 'client_updates:not_allowed', (v_result #>> '{}') || ' refuses ' || v_case.label);
    END LOOP;
  END LOOP;

  -- Saving.
  PERFORM pg_temp.act_as(v_admin);
  FOR v_case IN SELECT * FROM (VALUES ('http://hooks.example.test/a', 'plain http'), ('https://127.0.0.1/a', 'this machine'),
    ('https://10.1.2.3/a', 'a private network'), ('https://169.254.169.254/latest', 'the metadata address'), ('https://localhost/a', 'a local name'),
    ('https://user:pass@hooks.example.test/a', 'an address with a password'), ('ftp://hooks.example.test', 'another protocol')) c(url, label) LOOP
    RETURN NEXT throws_ok(format('SELECT public.client_updates_save_v1(%L)', jsonb_build_object('enabled', TRUE, 'url', v_case.url)),
      '22023', 'client_updates:invalid_url', 'the address refuses ' || v_case.label);
  END LOOP;
  RETURN NEXT throws_ok('SELECT public.client_updates_save_v1(''{"enabled":true}'')', '22023', 'client_updates:invalid_url', 'turning updates on needs an address');
  RETURN NEXT throws_ok('SELECT public.client_updates_save_v1(''{"url":"https://hooks.example.test/a","status_mode":"allowlist","statuses":["nonsense"]}'')',
    '22023', 'client_updates:invalid_statuses', 'an unknown status is refused');

  -- The operator stored a sign-in for the first address.
  PERFORM public.upsert_settings_value_v1('client_webhook_policy', 'client', v_client, jsonb_build_object('version', 1, 'enabled', TRUE, 'method', 'POST',
    'url', 'https://Hooks.example.test/tenant-key-1?token=query-key-2', 'headers', '{"content-type":"application/json","x-api-key":"operator"}'::jsonb,
    'filter', '{"mode":"all","statuses":[]}'::jsonb, 'payload', '{"mode":"passthrough_raw"}'::jsonb,
    'auth', jsonb_build_object('mode', 'bearer_token_header', 'auth_config_id', v_auth)), 'test', 1, 'fixture');
  v_result := public.client_updates_read_v1();
  RETURN NEXT ok(v_result->>'operator_sign_in' = 'true' AND v_result::text !~ v_auth::text AND v_result::text !~ 'x-api-key', 'the page says a sign-in exists and nothing more');
  RETURN NEXT ok(v_result::text !~ 'key-[12]' AND v_result->'url' = 'null'::jsonb, 'an address the operator saved is not shown to the client');
  RETURN NEXT is(jsonb_build_array(v_result->'url_host', v_result->'url_hidden'), '["hooks.example.test", true]'::jsonb, 'only its server name');
  SET LOCAL ROLE authenticated;
  v_result := jsonb_build_array(api.ui_settings_preview_v1('client_webhook_policy', 'client', v_client),
    (SELECT to_jsonb(r) FROM api.resolve_console_settings_v1('client_webhook_policy', jsonb_build_object('client_id', v_client)) r));
  RESET ROLE;
  RETURN NEXT is(jsonb_build_array(v_result#>'{0,value,url}', v_result#>'{1,value,url}', v_result::text ~ 'key-[12]|x-api-key'),
    '["https://hooks.example.test", "https://hooks.example.test", false]'::jsonb, 'the settings reads show the client no more than that');
  PERFORM pg_temp.act_as(v_staff);
  RETURN NEXT ok(public.client_updates_read_v1(jsonb_build_object('client_id', v_client))->>'url' ~ 'query-key-2', 'the operator sees it in full');
  PERFORM pg_temp.act_as(v_admin);
  PERFORM public.client_updates_save_v1('{"enabled":true,"status_mode":"blocklist","statuses":["pending"],"internal_changes":true}');
  SELECT cached_value INTO v_policy FROM public.settings WHERE category = 'client_webhook_policy' AND scope_id = v_client;
  RETURN NEXT ok(v_policy->'auth' IS NOT NULL AND v_policy->'headers' ? 'x-api-key' AND v_policy#>>'{payload,mode}' = 'passthrough_raw'
    AND v_policy->>'url' = 'https://Hooks.example.test/tenant-key-1?token=query-key-2', 'saving without an address keeps the stored one, its sign-in and its format');
  RETURN NEXT ok(public.client_updates_read_v1()::text !~ 'key-[12]', 'and it stays hidden');
  PERFORM public.client_updates_save_v1('{"enabled":false}');
  PERFORM public.client_updates_save_v1('{"enabled":true}');
  RETURN NEXT is((SELECT cached_value#>>'{payload,mode}' FROM public.settings WHERE category = 'client_webhook_policy' AND scope_id = v_client),
    'passthrough_raw', 'a pause keeps the format the operator already sent');
  SET LOCAL ROLE authenticated;
  v_result := api.client_updates_save_v1('{"enabled":true,"url":"https://other.example.test/b","status_mode":"blocklist","statuses":["pending"],"internal_changes":true}');
  RESET ROLE;
  SELECT cached_value INTO v_policy FROM public.settings WHERE category = 'client_webhook_policy' AND scope_id = v_client;
  RETURN NEXT ok(v_policy->'auth' IS NULL AND NOT v_policy->'headers' ? 'x-api-key', 'a new address never receives the operator sign-in');
  RETURN NEXT is(v_policy->'payload', '{"mode":"shipment_fields"}'::jsonb, 'nor the raw messages of a partner');
  RETURN NEXT is(jsonb_build_array(v_result->'url', v_result->'url_hidden', v_result->'status_mode', v_result->'internal_changes', v_result->'operator_sign_in'),
    '["https://other.example.test/b", false, "blocklist", true, false]'::jsonb, 'the saved settings read back');
  RETURN NEXT ok(v_result->'status_options' ?& ARRAY['delivered', 'in_transit'], 'the statuses to choose from come with them');
  PERFORM pg_temp.act_as(v_staff);
  RETURN NEXT throws_ok(format('SELECT public.client_updates_save_v1(%L)', jsonb_build_object('client_id', v_client, 'enabled', FALSE)),
    '42501', 'client_updates:not_allowed', 'operators keep the settings form and its approval');
  RETURN NEXT is(public.client_updates_read_v1(jsonb_build_object('client_id', v_client))->>'url', 'https://other.example.test/b', 'an operator reads the same settings');

  -- Changes made inside MasarX.
  INSERT INTO public.shipments (id, organization_id, client_id, sender_id, service_type, box_count, tracking_number, status)
  VALUES (v_shipment, v_org, v_client, v_sender, 'delivery', 1, 'UPDATE-1', 'created');
  SET CONSTRAINTS ALL IMMEDIATE;
  UPDATE public.shipments SET status = 'in_transit' WHERE id = v_shipment;
  SELECT * INTO v_call FROM public.outbound_calls WHERE target_id = v_client AND call_type = 'client_webhook';
  RETURN NEXT is(jsonb_build_array(v_call.url, v_call.body->'event', v_call.body#>'{shipment,status}', v_call.body#>'{shipment,previous_status}', v_call.body#>'{shipment,tracking_number}'),
    '["https://other.example.test/b", "shipment.status_changed", "in_transit", "created", "UPDATE-1"]'::jsonb, 'a change in MasarX is sent');
  UPDATE public.shipments SET status = 'pending' WHERE id = v_shipment;
  UPDATE public.shipments SET status = 'pending' WHERE id = v_shipment;
  RETURN NEXT is(pg_temp.sent(v_client), 1, 'an excluded or unchanged status is not sent');
  -- The partner path queues its own call in the same transaction.
  PERFORM public.enqueue_detached_outbound_call_v1(jsonb_build_object('call_type', 'client_webhook', 'target_type', 'client', 'target_id', v_client, 'method', 'POST',
    'url', 'https://other.example.test/b', 'body', '{"partner":true}'::jsonb, 'shipment_id', v_shipment, 'context', jsonb_build_object('organization_id', v_org, 'client_id', v_client)));
  UPDATE public.shipments SET status = 'delivered' WHERE id = v_shipment;
  RETURN NEXT is(pg_temp.sent(v_client), 2, 'a partner update is not sent twice');
  RETURN NEXT is(pg_temp.sent(v_peer_client), 0, 'a peer client receives nothing');

  -- Deliveries and retry.
  UPDATE public.outbound_calls SET status = 'permanently_failed', response_status_code = 500, error_message = 'secret host 10.0.0.1', completed_at = now(),
    response_headers = '{"set-cookie":"private"}', response_body = '{"trace":"private"}' WHERE id = v_call.id;
  PERFORM pg_temp.act_as(v_admin);
  SET LOCAL ROLE authenticated;
  v_result := api.client_updates_deliveries_v1('{"state":"failed"}');
  RESET ROLE;
  RETURN NEXT is(jsonb_build_array(v_result->'total', v_result#>'{items,0,problem}', v_result#>'{items,0,response_code}', v_result#>'{items,0,tracking_number}', v_result#>'{items,0,kind}'),
    '[1, "refused", 500, "UPDATE-1", "internal"]'::jsonb, 'a failed delivery shows its status and code');
  RETURN NEXT ok(v_result::text !~ 'private|10\.0\.0\.1|example\.test|headers|body', 'no address, header, body or raw error is shown');
  RETURN NEXT is(public.client_updates_deliveries_v1('{"limit":1}')->'total', '2'::jsonb, 'paging keeps the full count');
  SELECT id INTO v_id FROM public.outbound_calls WHERE target_id = v_client AND id <> v_call.id AND call_type = 'client_webhook';
  RETURN NEXT throws_ok(format('SELECT public.client_updates_retry_v1(%L)', jsonb_build_object('delivery_id', v_id)), '23514', 'client_updates:not_failed', 'a delivery in progress is not retried');
  v_result := public.client_updates_retry_v1(jsonb_build_object('delivery_id', v_call.id));
  v_retry := (v_result->>'delivery_id')::uuid;
  RETURN NEXT ok((SELECT body = v_call.body AND context->>'retry_of' = v_call.id::text FROM public.outbound_calls WHERE id = v_retry), 'a retry sends the same content as a new delivery');
  FOR v_case IN SELECT * FROM (VALUES ('pending', 'on its way'), ('in_progress_edge', 'being sent'), ('completed', 'received')) c(status, label) LOOP
    UPDATE public.outbound_calls SET status = v_case.status WHERE id = v_retry;
    RETURN NEXT throws_ok(format('SELECT public.client_updates_retry_v1(%L)', jsonb_build_object('delivery_id', v_call.id)), '23514', 'client_updates:already_sent',
      'nothing is sent again while the copy is ' || v_case.label);
  END LOOP;
  UPDATE public.outbound_calls SET status = 'pending' WHERE id = v_call.id;
  RETURN NEXT throws_ok(format('SELECT public.client_updates_retry_v1(%L)', jsonb_build_object('delivery_id', v_call.id)), '23514', 'client_updates:not_failed',
    'nor after an operator put the same delivery back in the queue');
  UPDATE public.outbound_calls SET status = 'completed' WHERE id = v_call.id;
  UPDATE public.outbound_calls SET status = 'permanently_failed' WHERE id = v_retry;
  RETURN NEXT throws_ok(format('SELECT public.client_updates_retry_v1(%L)', jsonb_build_object('delivery_id', v_retry)), '23514', 'client_updates:already_sent',
    'a failed copy is not sent again once the first delivery arrived');
  UPDATE public.outbound_calls SET status = 'permanently_failed' WHERE id = v_call.id;
  PERFORM public.client_updates_save_v1('{"enabled":false,"status_mode":"blocklist","statuses":["pending"],"internal_changes":true}');
  RETURN NEXT throws_ok(format('SELECT public.client_updates_retry_v1(%L)', jsonb_build_object('delivery_id', v_call.id)), '23514', 'client_updates:turned_off',
    'nothing is sent again while updates are off');
  PERFORM public.client_updates_save_v1('{"enabled":true,"status_mode":"blocklist","statuses":["pending"],"internal_changes":true}');

  PERFORM pg_temp.act_as(v_peer);
  RETURN NEXT is(public.client_updates_deliveries_v1()->'total', '0'::jsonb, 'a peer client sees none of them');
  RETURN NEXT throws_ok(format('SELECT public.client_updates_retry_v1(%L)', jsonb_build_object('delivery_id', v_call.id)), '42501', 'client_updates:delivery_not_found', 'a peer client cannot retry them');
  RETURN NEXT throws_ok('SELECT public.client_updates_test_v1()', '22023', 'client_updates:invalid_url', 'a test needs an address');

  -- A partner update goes back to the address of its sender or source, not to the client-level one.
  SELECT id INTO v_id FROM public.mapping_configs LIMIT 1;
  INSERT INTO public.webhook_sources (id, organization_id, source_identifier, name, provider_type, mapping_config_id, sender_id, auth_token_hash)
  VALUES (v_source, v_org, 'upd-' || v_source, 'Partner', 'logestechs_3pl', v_id, v_sender, repeat('0', 64));
  PERFORM public.upsert_settings_value_v1('client_webhook_policy', 'sender', v_sender,
    '{"version":1,"enabled":true,"url":"https://sender.example.test/s","payload":{"mode":"passthrough_raw"}}', 'test', 1, 'fixture');
  v_partner := public.enqueue_detached_outbound_call_v1(jsonb_build_object('call_type', 'client_webhook', 'target_type', 'client', 'target_id', v_client, 'method', 'POST',
    'url', 'https://sender.example.test/s', 'body', '{"driver_phone":"+966500009901","webhook_url":"https://partner.example.test/?key=1"}'::jsonb, 'shipment_id', v_shipment,
    'context', jsonb_build_object('client_id', v_client, 'canonical_status', 'in_transit')));
  UPDATE public.outbound_calls SET status = 'permanently_failed' WHERE id = v_partner;
  PERFORM pg_temp.act_as(v_admin);
  v_retry := (public.client_updates_retry_v1(jsonb_build_object('delivery_id', v_partner))->>'delivery_id')::uuid;
  RETURN NEXT ok((SELECT url = 'https://sender.example.test/s' AND body ? 'driver_phone' FROM public.outbound_calls WHERE id = v_retry), 'a partner update without a sender in it uses the sender of the shipment');
  PERFORM pg_temp.act_as(v_staff);
  PERFORM public.upsert_settings_value_v1('client_webhook_policy', 'source', v_source, '{"version":1,"enabled":true,"url":"https://source.example.test/s"}', 'test', 1, 'fixture');
  UPDATE public.outbound_calls SET status = 'permanently_failed' WHERE id = v_retry;
  UPDATE public.outbound_calls SET context = context || jsonb_build_object('webhook_source_id', v_source) WHERE id = v_partner;
  PERFORM pg_temp.act_as(v_admin);
  v_retry := (public.client_updates_retry_v1(jsonb_build_object('delivery_id', v_partner))->>'delivery_id')::uuid;
  RETURN NEXT is((SELECT jsonb_build_array(url, context->>'webhook_source_id') FROM public.outbound_calls WHERE id = v_retry),
    jsonb_build_array('https://source.example.test/s', v_source), 'one that names its source uses the source');
  -- The client chose the address since: the partner's message stays behind.
  UPDATE public.outbound_calls SET status = 'permanently_failed' WHERE id = v_retry;
  PERFORM pg_temp.act_as(v_staff);
  PERFORM public.upsert_settings_value_v1('client_webhook_policy', 'source', v_source,
    (SELECT cached_value FROM public.settings WHERE category = 'client_webhook_policy' AND scope_id = v_client), 'test', 1, 'fixture');
  PERFORM pg_temp.act_as(v_admin);
  v_retry := (public.client_updates_retry_v1(jsonb_build_object('delivery_id', v_partner))->>'delivery_id')::uuid;
  RETURN NEXT is((SELECT jsonb_build_array(body->'event', body#>'{shipment,status}', body#>'{shipment,tracking_number}', body ? 'driver_phone', url) FROM public.outbound_calls WHERE id = v_retry),
    '["shipment.status_changed", "in_transit", "UPDATE-1", false, "https://other.example.test/b"]'::jsonb, 'an address the client chose gets named fields only');
  UPDATE public.outbound_calls SET status = 'completed' WHERE id = v_retry;

  -- A new partner message to the same address: only the named fields of the shipment leave.
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', TRUE), set_config('request.jwt.claim.role', 'service_role', TRUE), set_config('request.jwt.claim.sub', '', TRUE);
  FOR v_case IN SELECT * FROM (VALUES ('{}'::jsonb, 'shipment_fields'), ('{"payload":{"mode":"passthrough_raw"}}', 'passthrough_raw')) c(patch, mode) LOOP
    v_partner := gen_random_uuid();
    INSERT INTO public.webhook_inbox (id, webhook_source_id, organization_id, provider_type, raw_payload, transformed_payload, correlation_id)
    VALUES (v_partner, v_source, v_org, 'logestechs_3pl', '{"barcode":"UPDATE-1","newStatus":"DELIVERED_TO_RECIPIENT","driverPhone":"+966500009901","webhookUrl":"https://partner.example.test/?key=1"}',
      '{"shipment":{"tracking_number":"UPDATE-1","provider_status":"DELIVERED_TO_RECIPIENT","driver_phone":"+966500009901"}}', gen_random_uuid());
    PERFORM public.upsert_settings_value_v1('client_webhook_policy', 'source', v_source,
      (SELECT cached_value FROM public.settings WHERE category = 'client_webhook_policy' AND scope_id = v_client) || v_case.patch, 'test', 1, 'fixture');
    v_result := to_jsonb(workflow_handlers.execute_shipment_status_update_v1(NULL::public.workflow_run_steps,
      jsonb_populate_record(NULL::public.workflow_runs, jsonb_build_object('context', jsonb_build_object('webhook_id', v_partner, 'client_id', v_client)))));
    SELECT * INTO v_call FROM public.outbound_calls WHERE id = (v_result#>>'{operation_result,outbound_call_id}')::uuid;
    IF v_case.mode = 'shipment_fields' THEN
      RETURN NEXT ok(v_call.body::text !~ '9901|partner|DELIVERED_TO' AND v_call.body#>>'{shipment,status}' = 'delivered' AND v_call.body#>>'{shipment,tracking_number}' = 'UPDATE-1'
        AND v_call.context->'shipment_fields' = 'true'::jsonb, 'a client address receives the named fields of a partner update');
    ELSE
      RETURN NEXT ok(v_call.body->>'driverPhone' IS NOT NULL AND NOT v_call.context ? 'shipment_fields', 'an operator can still choose the partner message');
    END IF;
  END LOOP;

  -- Test and signing.
  PERFORM pg_temp.act_as(v_admin);
  v_total := pg_temp.sent(v_client);
  v_id := (public.client_updates_test_v1()->>'delivery_id')::uuid;
  RETURN NEXT is(public.client_updates_deliveries_v1('{"limit":200}')->>'total', (v_total + 1)::text, 'a test is listed');
  RETURN NEXT is(public.client_updates_signing_secrets_v1(v_id), '[]'::jsonb, 'without a key nothing is signed');
  v_first := public.client_updates_rotate_key_v1()->>'secret';
  RETURN NEXT ok(v_first ~ '^whsec_[0-9a-f]{64}$', 'a new key is shown');
  RETURN NEXT ok(public.client_updates_read_v1()::text !~ 'whsec_' AND public.client_updates_read_v1()->>'signing' = 'true', 'the page never shows it again');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.decision_log WHERE resource_id = v_client AND decision_inputs::text ~ 'whsec_'), 'and no record holds it');
  v_second := public.client_updates_rotate_key_v1()->>'secret';
  RETURN NEXT is(public.client_updates_signing_secrets_v1(v_id), jsonb_build_array(v_second, v_first), 'the replaced key signs too for a day');
  UPDATE public.client_update_signing_keys SET previous_expires_at = now() - interval '1 second' WHERE client_id = v_client;
  RETURN NEXT is(public.client_updates_signing_secrets_v1(v_id), jsonb_build_array(v_second), 'then only the new one');

  UPDATE public.outbound_calls SET status = 'in_progress_edge', edge_lease_token = v_lease, lease_expires_at = now() + interval '5 minutes' WHERE id = v_id;
  RETURN NEXT is(public.get_claimed_edge_job_call_spec_v1(v_id, v_lease), NULL, 'a worker that cannot sign gets nothing');
  RETURN NEXT is((SELECT status FROM public.outbound_calls WHERE id = v_id), 'pending_edge', 'and the call waits for one that can');
  UPDATE public.outbound_calls SET status = 'in_progress_edge', edge_lease_token = v_lease, lease_expires_at = now() + interval '5 minutes' WHERE id = v_id;
  PERFORM set_config('request.headers', '{"x-masarx-client-signing":"1"}', TRUE);
  RETURN NEXT is(public.get_claimed_edge_job_call_spec_v1(v_id, v_lease)->'signing_secrets', jsonb_build_array(v_second), 'a signing worker receives the key');
  PERFORM public.client_updates_remove_key_v1();
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name LIKE 'client_updates/' || v_client || '/%'), 'removing the key removes it from the vault');
  RETURN NEXT is(public.get_claimed_edge_job_call_spec_v1(v_id, v_lease)->'signing_secrets', NULL, 'and requests are no longer signed');

  FOR i IN 1..9 LOOP PERFORM public.client_updates_test_v1(); END LOOP;
  RETURN NEXT throws_ok('SELECT public.client_updates_test_v1()', '54000', 'client_updates:too_many_tests', 'tests are limited');

  -- Partner-only policies keep their behaviour.
  PERFORM public.client_updates_save_v1('{"enabled":true,"url":"https://other.example.test/b"}');
  v_result := to_jsonb(pg_temp.sent(v_client));
  UPDATE public.shipments SET status = 'out_for_delivery' WHERE id = v_shipment;
  RETURN NEXT is(to_jsonb(pg_temp.sent(v_client)), v_result, 'without the choice, changes in MasarX are not sent');
END;
$test$;
SELECT * FROM pg_temp.client_updates_checks();
SELECT * FROM finish();
ROLLBACK;
