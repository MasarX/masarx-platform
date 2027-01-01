-- pgTAP: a client's own API key reaches that client's shipments and nothing else, and stops when it should.
-- Every secret here is made by the function under test.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT ok(has_function_privilege('authenticated', f, 'EXECUTE') AND NOT has_function_privilege('anon', f, 'EXECUTE')
  AND NOT has_function_privilege('service_role', f, 'EXECUTE'), f || ' is for signed-in people only')
  FROM unnest(ARRAY['list', 'create', 'replace', 'stop', 'switch']) n,
       LATERAL (VALUES ('api.client_api_keys_' || n || '_v1(jsonb)'), ('public.client_api_keys_' || n || '_v1(jsonb)')) x(f);
SELECT ok(NOT has_function_privilege(r, f::regprocedure, 'EXECUTE'), r || ' cannot run ' || f::regprocedure)
  FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'edge_api_gateway_role', 'edge_webhook_role']) r,
       (SELECT oid AS f FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('client_api_gateway_intake_v1',
         'client_api_keys_client_v1', 'client_api_keys_end_date_v1', 'client_api_keys_end_v1', 'client_api_keys_json_v1', 'client_api_keys_log_v1',
         'client_api_keys_make_v1', 'client_api_keys_person_may_v1', 'client_api_keys_policy_v1', 'client_api_keys_problem_v1')) p;
SELECT ok(NOT has_table_privilege(r, 'public.client_api_keys', 'SELECT,INSERT,UPDATE,DELETE'), r || ' cannot reach the key table')
  FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'edge_api_gateway_role', 'ui_rpc_executor']) r;
SELECT is((SELECT array_agg(DISTINCT r->>'key') FROM public.settings s, jsonb_array_elements(s.cached_value->'roles') r
   WHERE s.category = 'access_control_policy' AND jsonb_typeof(s.cached_value->'roles') = 'array' AND r->'capability_keys' ? 'client_api_keys.manage'),
  ARRAY['client_admin'], 'only client administrators hold client_api_keys.manage');
SELECT is((SELECT cached_value->'enabled' FROM public.settings WHERE category = 'client_api_keys_policy' AND scope_type = 'global'), 'false'::jsonb, 'the feature starts off');

CREATE FUNCTION pg_temp.act_as(p_user UUID) RETURNS VOID LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', COALESCE(p_user::TEXT, ''), TRUE), set_config('request.jwt.claim.role', 'authenticated', TRUE),
         set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', p_user, 'role', 'authenticated'))::TEXT, TRUE);
$$;
-- One request as the Edge Function sends it: no person, the gateway's own role.
CREATE FUNCTION pg_temp.call(p_key TEXT, p_method TEXT, p_path TEXT, p_body JSONB DEFAULT '{}', p_headers JSONB DEFAULT '{}', p_role TEXT DEFAULT 'edge_api_gateway_role')
RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  v_result JSONB;
  v_claims TEXT := current_setting('request.jwt.claims', TRUE);
BEGIN
  PERFORM set_config('request.jwt.claim.sub', '', TRUE), set_config('request.jwt.claim.role', p_role, TRUE),
    set_config('request.jwt.claims', jsonb_build_object('role', p_role)::text, TRUE);
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  v_result := api.workflow_intake_api_gateway_v1(p_key, p_method, p_path, NULL, p_headers, p_body);
  RESET ROLE;
  IF current_setting('request.jwt.claims', TRUE)::jsonb ? 'sub' THEN
    RAISE EXCEPTION 'the owner identity outlived the request';
  END IF;
  PERFORM pg_temp.act_as((NULLIF(v_claims, '')::jsonb->>'sub')::uuid);
  RETURN v_result;
END;
$$;
CREATE FUNCTION pg_temp.answer(p_result JSONB) RETURNS TEXT LANGUAGE sql AS $$
  SELECT concat_ws(' ', p_result->>'status', COALESCE(p_result#>>'{body,error}', p_result#>>'{body,shipment,client_reference_number}'));
$$;
CREATE FUNCTION pg_temp.order_body(p_reference TEXT, p_more JSONB DEFAULT '{}') RETURNS JSONB LANGUAGE sql AS $$
  SELECT jsonb_build_object('client_reference_number', p_reference, 'recipient', '{"name":"Test Person","phone":"+966500000001"}'::jsonb,
    'destination_address', '{"line1":"Building 7","city":"Riyadh"}'::jsonb) || p_more;
$$;

CREATE FUNCTION pg_temp.client_api_keys_checks() RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  v_org UUID := gen_random_uuid(); v_far_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid(); v_peer_client UUID := gen_random_uuid(); v_far_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid(); v_sender_b UUID := gen_random_uuid(); v_peer_sender UUID := gen_random_uuid();
  v_admin UUID := gen_random_uuid(); v_second UUID := gen_random_uuid(); v_peer UUID := gen_random_uuid(); v_far UUID := gen_random_uuid();
  v_member UUID := gen_random_uuid(); v_staff UUID := gen_random_uuid(); v_far_staff UUID := gen_random_uuid(); v_reader UUID := gen_random_uuid();
  v_all JSONB := '["shipments.create","shipments.read"]';
  v_result JSONB; v_key TEXT; v_id UUID; v_bound TEXT; v_bound_id UUID; v_read_only TEXT; v_new TEXT; v_new_id UUID; v_third TEXT; v_peer_key TEXT;
  v_case RECORD; v_ship public.shipments; v_count INT; v_policy JSONB; v_before TEXT;
BEGIN
  INSERT INTO public.organizations (id, name, slug) SELECT id, 'Keys fixture', 'client-keys-' || id FROM unnest(ARRAY[v_org, v_far_org]) o(id);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES (v_client, v_org, 'Client', 'k-' || v_client, 'active'),
    (v_peer_client, v_org, 'Peer', 'k-' || v_peer_client, 'active'), (v_far_client, v_far_org, 'Far', 'k-' || v_far_client, 'active');
  INSERT INTO public.senders (id, client_id, name, status) VALUES (v_sender, v_client, 'Sender A', 'active'), (v_sender_b, v_client, 'Sender B', 'active'),
    (v_peer_sender, v_peer_client, 'Peer sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (v_admin, v_org, v_admin || '@example.test', 'Admin', 'client_admin', 'active', 'client', v_client),
    (v_second, v_org, v_second || '@example.test', 'Second admin', 'client_admin', 'active', 'client', v_client),
    (v_peer, v_org, v_peer || '@example.test', 'Peer', 'client_admin', 'active', 'client', v_peer_client),
    (v_far, v_far_org, v_far || '@example.test', 'Far', 'client_admin', 'active', 'client', v_far_client),
    (v_member, v_org, v_member || '@example.test', 'Member', 'sender_user', 'active', 'sender', v_sender),
    (v_staff, v_org, v_staff || '@example.test', 'Operator', 'ops_admin', 'active', 'tenant', NULL),
    (v_reader, v_org, v_reader || '@example.test', 'Account manager', 'account_manager', 'active', 'tenant', NULL),
    (v_far_staff, v_far_org, v_far_staff || '@example.test', 'Far operator', 'ops_admin', 'active', 'tenant', NULL);

  -- Off until the operator turns it on.
  PERFORM pg_temp.act_as(v_admin);
  RETURN NEXT is(public.client_api_keys_list_v1()->'enabled', 'false'::jsonb, 'a client sees that the feature is off');
  RETURN NEXT throws_ok(format('SELECT public.client_api_keys_create_v1(%L)', jsonb_build_object('name', 'Shop', 'rights', v_all)), '42501', 'client_api_keys:off', 'no key can be made while it is off');
  FOR v_case IN SELECT * FROM (VALUES (v_admin, 'a client administrator'), (v_member, 'a sender user'), (v_reader, 'staff without api_gateway.write'),
    (v_far_staff, 'an operator of another tenant'), (NULL, 'nobody')) c(who, label) LOOP
    PERFORM pg_temp.act_as(v_case.who);
    RETURN NEXT throws_ok(format('SELECT public.client_api_keys_switch_v1(%L)', jsonb_build_object('client_id', v_client, 'enabled', TRUE)), '42501', 'client_api_keys:not_allowed', 'the switch refuses ' || v_case.label);
  END LOOP;
  PERFORM pg_temp.act_as(v_admin);
  RETURN NEXT throws_ok(format('SELECT public.ui_apply_settings_value_v1(%L, %L, %L, %L)', 'client_api_keys_policy', 'client', v_client, '{"version":1,"enabled":true,"max_active_keys":50}'),
    '42501', NULL, 'a client cannot switch it on through the settings form');
  RETURN NEXT throws_ok(format('SELECT public.client_api_keys_switch_v1(%L)', jsonb_build_object('enabled', TRUE)), '42501', 'client_api_keys:not_allowed', 'nor for the organization');
  PERFORM pg_temp.act_as(v_staff);
  RETURN NEXT throws_ok('SELECT public.client_api_keys_switch_v1(''{"enabled":"yes"}'')', '22023', 'client_api_keys:switch_invalid', 'the switch takes on or off');
  SET LOCAL ROLE authenticated;
  v_result := api.client_api_keys_switch_v1('{"enabled":true}');
  RESET ROLE;
  RETURN NEXT is(v_result->'enabled', 'true'::jsonb, 'an operator turns it on for the organization');

  -- Who may open whose keys.
  FOR v_case IN SELECT * FROM (VALUES (v_admin, v_peer_client, 'a peer client'), (v_admin, v_far_client, 'a client of another tenant'), (v_member, v_client, 'a sender user'),
    (v_member, NULL, 'a sender user without a client'), (v_reader, v_client, 'staff without api_gateway.read'), (v_far_staff, v_client, 'an operator of another tenant'), (NULL, v_client, 'nobody')) c(who, client, label) LOOP
    PERFORM pg_temp.act_as(v_case.who);
    RETURN QUERY SELECT throws_ok(format('SELECT public.client_api_keys_%s_v1(%L)', n, jsonb_strip_nulls(jsonb_build_object('client_id', v_case.client, 'name', 'Shop', 'rights', v_all))),
      '42501', 'client_api_keys:not_allowed', n || ' refuses ' || v_case.label) FROM unnest(ARRAY['list', 'create', 'replace']) n;
  END LOOP;
  PERFORM pg_temp.act_as(v_staff);
  RETURN NEXT throws_ok(format('SELECT public.client_api_keys_create_v1(%L)', jsonb_build_object('client_id', v_client, 'name', 'Shop', 'rights', v_all)), '42501', 'client_api_keys:not_allowed', 'staff cannot make a key for a client');

  -- What a key may be.
  PERFORM pg_temp.act_as(v_admin);
  FOR v_case IN SELECT * FROM (VALUES
    ('{"name":" ","rights":["shipments.read"]}'::jsonb, '22023', 'name_invalid'), ('{"name":"Shop"}', '22023', 'rights_invalid'), ('{"name":"Shop","rights":[]}', '22023', 'rights_invalid'),
    ('{"name":"Shop","rights":["shipments.write"]}', '22023', 'rights_invalid'), ('{"name":"Shop","rights":[null]}', '22023', 'rights_invalid'),
    ('{"name":"Shop","rights":["shipments.read"],"end_date":"2001-01-01"}', '22023', 'end_date_invalid'), ('{"name":"Shop","rights":["shipments.read"],"end_date":"2027-02-31"}', '22023', 'end_date_invalid'),
    ('{"name":"Shop","rights":["shipments.read"],"end_date":"infinity"}', '22023', 'end_date_invalid'),
    (jsonb_build_object('name', 'Shop', 'rights', v_all, 'sender_id', v_peer_sender), '42501', 'sender_not_found')) c(args, state, code) LOOP
    RETURN NEXT throws_ok(format('SELECT public.client_api_keys_create_v1(%L)', v_case.args), v_case.state, 'client_api_keys:' || v_case.code, v_case.code || ': ' || v_case.args::text);
  END LOOP;

  SET LOCAL ROLE authenticated;
  v_result := api.client_api_keys_create_v1(jsonb_build_object('name', ' Shop ', 'rights', v_all, 'end_date', to_char(now() + interval '30 days', 'YYYY-MM-DD')));
  RESET ROLE;
  v_key := v_result->>'secret'; v_id := (v_result#>>'{key,id}')::uuid;
  RETURN NEXT ok(v_key ~ '^mxk_[0-9a-f]{64}$' AND v_result#>>'{key,prefix}' = left(v_key, 12) AND v_result#>>'{key,name}' = 'Shop' AND v_result#>'{key,problem}' = 'null'::jsonb, 'a new key works and its secret is shown');
  RETURN NEXT ok((SELECT auth_token IS NULL AND auth_token_hash = extensions.crypt(v_key, auth_token_hash) AND auth_token_digest = encode(extensions.digest(v_key, 'sha256'), 'hex')
    AND organization_id = v_org AND rate_limit_per_hour > 0 FROM public.webhook_sources WHERE id = v_id), 'the token row keeps a hash and an hourly limit');
  RETURN NEXT ok((SELECT to_jsonb(ws)::text || to_jsonb(k)::text FROM public.webhook_sources ws JOIN public.client_api_keys k ON k.source_id = ws.id WHERE ws.id = v_id) !~ substr(v_key, 13)
    AND public.client_api_keys_list_v1()::text !~ substr(v_key, 13)
    AND NOT EXISTS (SELECT 1 FROM public.decision_log d WHERE d.organization_id = v_org AND to_jsonb(d)::text ~ substr(v_key, 13))
    AND NOT EXISTS (SELECT 1 FROM public.audit_table_changes a WHERE a.organization_id = v_org AND to_jsonb(a)::text ~ substr(v_key, 13)), 'no table, list or record holds the secret');
  RETURN NEXT throws_ok('SELECT public.client_api_keys_create_v1(''{"name":"SHOP","rights":["shipments.read"]}'')', '23505', 'client_api_keys:name_taken', 'a name is used once');
  v_result := public.client_api_keys_create_v1(jsonb_build_object('name', 'Sender A only', 'rights', v_all, 'sender_id', v_sender));
  v_bound := v_result->>'secret'; v_bound_id := (v_result#>>'{key,id}')::uuid;
  v_read_only := public.client_api_keys_create_v1('{"name":"Reader","rights":["shipments.read"]}')->>'secret';
  PERFORM pg_temp.act_as(v_peer);
  v_peer_key := public.client_api_keys_create_v1(jsonb_build_object('name', 'Shop', 'rights', v_all))->>'secret';

  -- Creating a shipment.
  PERFORM pg_temp.act_as(NULL);
  v_result := pg_temp.call(v_key, 'POST', '/api/v1/shipments', pg_temp.order_body('KEY-1', '{"cod":{"amount":"25.50"}}'));
  RETURN NEXT is(pg_temp.answer(v_result), '201 KEY-1', 'a key creates a shipment');
  SELECT * INTO v_ship FROM public.shipments WHERE client_reference_number = 'KEY-1' AND client_id = v_client;
  RETURN NEXT ok(v_ship.organization_id = v_org AND v_ship.sender_id IS NULL AND v_ship.cod_amount = 25.5 AND v_ship.recipient_id IS NOT NULL, 'in its own client, with the recipient and the cash');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.decision_log WHERE decision_category = 'client_api_keys' AND resource_id = v_ship.id AND decision_inputs->>'client_api_key_id' = v_id::text), 'and the record names the key');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_key, 'POST', '/api/v1/shipments', pg_temp.order_body('key-1'))), '200 KEY-1', 'the same reference answers with the first shipment');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_key, 'POST', '/api/v1/shipments', pg_temp.order_body('KEY-S', jsonb_build_object('sender_id', v_sender_b)), '{}', 'service_role')), '201 KEY-S',
    'the older service sign-in of the gateway works the same');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_key, 'POST', '/api/v1/shipments', pg_temp.order_body('KEY-S', jsonb_build_object('sender_id', v_sender)), '{}', 'service_role')), '409 client_reference_in_use',
    'and cannot touch a shipment of another sender by its reference');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_bound, 'POST', '/api/v1/shipments', pg_temp.order_body('KEY-A'))), '201 KEY-A', 'a key of one sender creates for that sender');
  RETURN NEXT is((SELECT sender_id FROM public.shipments WHERE client_reference_number = 'KEY-A'), v_sender, 'without naming it');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_bound, 'POST', '/api/v1/shipments', pg_temp.order_body('KEY-X', jsonb_build_object('sender_id', v_sender_b)))), '403 sender_not_allowed', 'and for no other sender');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_key, 'POST', '/api/v1/shipments', pg_temp.order_body('KEY-X', jsonb_build_object('sender_id', v_peer_sender)))), '403 sender_not_allowed', 'a sender of another client is refused');
  FOR v_case IN SELECT * FROM (VALUES
    (pg_temp.order_body('KEY-X', '{"tracking_number":"MINE"}'), 'field_not_supported'), (pg_temp.order_body('KEY-X', jsonb_build_object('client_id', v_peer_client)), 'field_not_supported'),
    (pg_temp.order_body('KEY-X', '{"status":"delivered"}'), 'field_not_supported'), (pg_temp.order_body('KEY-X') - 'client_reference_number', 'client_reference_number_required'),
    (pg_temp.order_body('KEY-X') - 'recipient', 'recipient_required'), (pg_temp.order_body('KEY-X') - 'destination_address', 'destination_address_required'),
    (pg_temp.order_body('KEY-X', '{"recipient":{"name":"Test Person","phone":"abc"}}'), 'recipient_phone_invalid'), (pg_temp.order_body('KEY-X', '{"cod":{"amount":"NaN"}}'), 'cod_amount_invalid'),
    (pg_temp.order_body('KEY-X', '{"service_offering_id":"nonsense"}'), 'shipment_refused'), (pg_temp.order_body('KEY-X', '{"sender_id":"nonsense"}'), 'sender_not_found'),
    ('[]'::jsonb, 'body_invalid')) c(body, code) LOOP
    RETURN NEXT is(pg_temp.answer(pg_temp.call(v_key, 'POST', '/api/v1/shipments', v_case.body)), '422 ' || v_case.code, 'a bad request is told ' || v_case.code);
  END LOOP;
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.shipments WHERE client_reference_number = 'KEY-X'), 'and none of them left a shipment');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_read_only, 'POST', '/api/v1/shipments', pg_temp.order_body('KEY-X'))), '403 right_not_held', 'a reading key cannot create');

  -- Reading.
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_read_only, 'GET', '/api/v1/shipments/KEY-1')), '200 KEY-1', 'a key reads by reference');
  v_result := pg_temp.call(v_read_only, 'GET', '/api/v1/shipments/' || lower(v_ship.tracking_number));
  RETURN NEXT ok(v_result#>>'{body,shipment,id}' = v_ship.id::text AND v_result#>>'{body,shipment,status}' = v_ship.status, 'and by tracking number');
  RETURN NEXT ok(v_result::text !~ '500000001|Test Person|Building', 'the answer names no recipient');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_peer_key, 'GET', '/api/v1/shipments/KEY-1')), '404 shipment_not_found', 'a peer client cannot read it by reference');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_peer_key, 'GET', '/api/v1/shipments/' || v_ship.tracking_number)), '404 shipment_not_found', 'nor by tracking number');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_bound, 'GET', '/api/v1/shipments/KEY-S')), '404 shipment_not_found', 'a key of one sender cannot read another sender');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_bound, 'GET', '/api/v1/shipments/KEY-A')), '200 KEY-A', 'but reads its own');
  UPDATE public.shipments SET client_reference_number = 'طلب / 1' WHERE client_reference_number = 'KEY-A';
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_bound, 'GET', '/api/v1/shipments/%D8%B7%D9%84%D8%A8%20%2F%201')), '200 طلب / 1', 'an escaped reference is read');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_bound, 'GET', '/api/v1/shipments/%FF')), '404 shipment_not_found', 'a broken one is not found');
  INSERT INTO public.shipments (organization_id, client_id, service_type, box_count, tracking_number, status) VALUES (v_far_org, v_far_client, 'delivery', 1, 'FAR-' || v_far_org, 'pending');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_key, 'GET', '/api/v1/shipments/FAR-' || v_far_org)), '404 shipment_not_found', 'another tenant is out of reach');

  -- Nothing else opens: not the provider mirror, not events, not an address that carries the key.
  FOR v_case IN SELECT * FROM (VALUES ('GET', '/api/guests/packages/status'), ('POST', '/api/ship/request/by-email'), ('PUT', '/api/guests/1/packages/' || v_ship.id || '/cancel'),
    ('GET', '/api/v1/shipments'), ('DELETE', '/api/v1/shipments/KEY-1'), ('GET', '/api/v1/shipments/KEY-1/label')) c(method, path) LOOP
    RETURN NEXT is(pg_temp.answer(pg_temp.call(v_key, v_case.method, v_case.path)), '404 route_not_found', v_case.method || ' ' || v_case.path || ' is closed');
  END LOOP;
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.api_gateway_requests WHERE organization_id = v_org) AND NOT EXISTS (SELECT 1 FROM public.outbound_calls WHERE context->>'source_id' = v_id::text), 'no provider was called');
  RETURN NEXT ok((SELECT NOT enabled FROM public.get_webhook_source_by_token(v_key)), 'the webhook address does not take a client key');
  RETURN NEXT is((public.workflow_intake_webhook(v_key, '{}', '{"event":"shipment.create"}', '{"event":"shipment.create"}'))->>'status', '401', 'an event with one is refused');
  RETURN NEXT is(pg_temp.answer(public.workflow_intake_api_gateway_base_v1(v_key, 'GET', '/api/guests/packages/status')), '401 invalid_token', 'the inner gateway refuses it too');
  RETURN QUERY SELECT is(pg_temp.answer(pg_temp.call(v_key, 'GET', '/api/v1/shipments/KEY-1', '{}', jsonb_build_object('x-masarx-auth-source', s))), '401 invalid_token', 'a key from the ' || s || ' is refused')
    FROM unnest(ARRAY['path', 'query']) s;
  RETURN NEXT is(pg_temp.answer(pg_temp.call('mxk_' || encode(extensions.gen_random_bytes(32), 'hex'), 'GET', '/api/v1/shipments/KEY-1')), '401 invalid_token', 'an unknown key is refused');

  -- Lists.
  PERFORM pg_temp.act_as(v_admin);
  v_result := public.client_api_keys_list_v1();
  RETURN NEXT is(jsonb_build_array(v_result->'total', v_result->'rights', jsonb_path_query_array(v_result, '$.senders[*].name')), jsonb_build_array(3, v_all, '["Default Sender","Sender A","Sender B"]'::jsonb), 'a client sees its own three keys, rights and senders');
  RETURN NEXT ok((SELECT i->>'last_used_at' IS NOT NULL FROM jsonb_array_elements(v_result->'items') i WHERE i->>'id' = v_id::text), 'and when a key was last used');
  PERFORM pg_temp.act_as(v_staff);
  RETURN NEXT is(public.client_api_keys_list_v1()->>'total', '4', 'an operator sees the keys of every client');
  RETURN NEXT is(public.client_api_keys_list_v1(jsonb_build_object('client_id', v_peer_client))->>'total', '1', 'or of one');
  SET LOCAL ROLE authenticated;
  SELECT count(*) INTO v_count FROM public.v_webhook_source_directory;
  RESET ROLE;
  RETURN NEXT is(v_count, 0, 'the list of webhook sources leaves them out');
  PERFORM pg_temp.act_as(v_far_staff);
  RETURN NEXT is(public.client_api_keys_list_v1()->>'total', '0', 'another tenant sees none');

  -- Staff tools for tokens cannot take a key over.
  PERFORM pg_temp.act_as(v_staff);
  RETURN NEXT throws_ok(format('SELECT public.ui_rotate_webhook_source_token_v1(%L)', jsonb_build_object('source_id', v_id)), '42501', 'client_api_keys:managed_by_client', 'staff cannot mint a new secret for it');
  RETURN NEXT throws_ok(format('UPDATE public.webhook_sources SET sender_id = %L WHERE id = %L', v_peer_sender, v_id), '42501', 'client_api_keys:managed_by_client', 'nor point it at another client');

  -- Rate limit.
  UPDATE public.webhook_sources SET rate_limit_per_hour = 1 WHERE id = v_bound_id;
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_bound, 'GET', '/api/v1/shipments/KEY-A')), '429 rate_limited', 'the hourly limit applies');
  UPDATE public.webhook_sources SET rate_limit_per_hour = 1000 WHERE id = v_bound_id;

  -- Suspension of each party, and back.
  FOR v_case IN SELECT * FROM (VALUES
    ('UPDATE public.clients SET status = %L WHERE id = ' || quote_literal(v_client), 'suspended', 'active', 'client'),
    ('UPDATE public.organizations SET billing_status = %L WHERE id = ' || quote_literal(v_org), 'suspended', 'active', 'organization'),
    ('UPDATE public.users SET status = %L WHERE id = ' || quote_literal(v_admin), 'suspended', 'active', 'owner'),
    ('UPDATE public.users SET access_scope_id = %L WHERE id = ' || quote_literal(v_admin), v_peer_client::text, v_client::text, 'owner'),
    ('UPDATE public.users SET user_type = %L WHERE id = ' || quote_literal(v_admin), 'driver', 'client_admin', 'owner')) c(change, off, back, problem) LOOP
    EXECUTE format(v_case.change, v_case.off);
    RETURN NEXT is(pg_temp.answer(pg_temp.call(v_key, 'GET', '/api/v1/shipments/KEY-1')), '401 invalid_token', format('the key stops: %s set to %s', v_case.problem, v_case.off));
    RETURN NEXT is((SELECT public.client_api_keys_problem_v1(k) FROM public.client_api_keys k WHERE k.source_id = v_id), v_case.problem, 'and the list says why');
    EXECUTE format(v_case.change, v_case.back);
  END LOOP;
  UPDATE public.senders SET status = 'suspended' WHERE id = v_sender;
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_bound, 'GET', '/api/v1/shipments/KEY-A')), '401 invalid_token', 'a key of a suspended sender stops');
  UPDATE public.senders SET status = 'active' WHERE id = v_sender;
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_key, 'GET', '/api/v1/shipments/KEY-1')), '200 KEY-1', 'and everything works again afterwards');

  -- The owner loses one right.
  SELECT cached_value INTO v_policy FROM public.settings WHERE category = 'access_control_policy' AND scope_type = 'global';
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'client', v_client, jsonb_build_object('denies', jsonb_build_array(jsonb_build_object('capability_key', 'shipments.create'))) || (v_policy - 'denies'), 'test', 1, 'fixture');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_key, 'POST', '/api/v1/shipments', pg_temp.order_body('KEY-X'))), '403 right_not_held', 'a key loses a right with its owner');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_key, 'GET', '/api/v1/shipments/KEY-1')), '200 KEY-1', 'and keeps the others');
  PERFORM pg_temp.act_as(v_admin);
  RETURN NEXT is(public.client_api_keys_list_v1()->'rights', '["shipments.read"]'::jsonb, 'the form offers only held rights');
  RETURN NEXT throws_ok(format('SELECT public.client_api_keys_create_v1(%L)', jsonb_build_object('name', 'More', 'rights', v_all)), '42501', 'client_api_keys:right_not_held', 'a key cannot hold more than its maker');
  RETURN NEXT throws_ok(format('SELECT public.client_api_keys_replace_v1(%L)', jsonb_build_object('key_id', v_id, 'overlap_hours', 1)), '42501', 'client_api_keys:right_not_held', 'nor get it by a replacement');
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'client', v_client, v_policy, 'test', 1, 'fixture');

  -- Replace.
  FOR v_case IN SELECT * FROM (VALUES (v_peer, 1, '42501', 'not_found'), (v_admin, 169, '22023', 'overlap_invalid'), (v_admin, -1, '22023', 'overlap_invalid')) c(who, hours, state, code) LOOP
    PERFORM pg_temp.act_as(v_case.who);
    RETURN NEXT throws_ok(format('SELECT public.client_api_keys_replace_v1(%L)', jsonb_build_object('key_id', v_id, 'overlap_hours', v_case.hours)), v_case.state, 'client_api_keys:' || v_case.code, 'replacing says ' || v_case.code);
  END LOOP;
  PERFORM pg_temp.act_as(v_second);
  v_result := public.client_api_keys_replace_v1(jsonb_build_object('key_id', v_id, 'overlap_hours', 24));
  v_new := v_result->>'secret'; v_new_id := (v_result#>>'{key,id}')::uuid;
  RETURN NEXT ok(v_result#>'{key,rights}' = v_all AND v_result#>>'{key,name}' = 'Shop' AND v_result#>>'{key,owner_name}' = 'Second admin'
    AND (v_result#>>'{key,expires_at}')::timestamptz > now() + interval '29 days', 'the new key keeps name, rights and end date and belongs to who made it');
  RETURN QUERY SELECT is(pg_temp.answer(pg_temp.call(k, 'GET', '/api/v1/shipments/KEY-1')), '200 KEY-1', 'during the overlap both work') FROM unnest(ARRAY[v_key, v_new]) k;
  RETURN NEXT throws_ok(format('SELECT public.client_api_keys_replace_v1(%L)', jsonb_build_object('key_id', v_id, 'overlap_hours', 24)), '55000', 'client_api_keys:not_replaceable', 'a key is replaced once');
  UPDATE public.client_api_keys SET expires_at = now() - interval '1 second' WHERE source_id = v_id;
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_key, 'GET', '/api/v1/shipments/KEY-1')), '401 invalid_token', 'after it the old key has ended');
  UPDATE public.client_api_keys SET expires_at = now() + interval '1 hour' WHERE source_id = v_id;
  v_third := public.client_api_keys_replace_v1(jsonb_build_object('key_id', v_new_id, 'overlap_hours', 0))->>'secret';
  RETURN QUERY SELECT is(array_agg(pg_temp.answer(pg_temp.call(k, 'GET', '/api/v1/shipments/KEY-1')) ORDER BY ord), ARRAY['401 invalid_token', '401 invalid_token', '200 KEY-1'],
    'without an overlap only the newest works, and an earlier one ends too') FROM unnest(ARRAY[v_key, v_new, v_third]) WITH ORDINALITY t(k, ord);

  -- Stop.
  FOR v_case IN SELECT * FROM (VALUES (v_peer, 'a peer client'), (v_member, 'a sender user'), (v_reader, 'staff without api_gateway.write'), (v_far_staff, 'another tenant'), (NULL, 'nobody')) c(who, label) LOOP
    PERFORM pg_temp.act_as(v_case.who);
    RETURN NEXT throws_ok(format('SELECT public.client_api_keys_stop_v1(%L)', jsonb_build_object('key_id', v_bound_id)), '42501', 'client_api_keys:not_allowed', 'stopping refuses ' || v_case.label);
  END LOOP;
  PERFORM pg_temp.act_as(v_staff);
  v_result := public.client_api_keys_stop_v1(jsonb_build_object('key_id', v_bound_id, 'reason', 'Seen in a public place'));
  RETURN NEXT ok(v_result#>>'{key,problem}' = 'stopped' AND v_result->'idempotent_no_op' = 'false'::jsonb, 'an operator stops a key');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_bound, 'GET', '/api/v1/shipments/KEY-A')), '401 invalid_token', 'at once');
  PERFORM pg_temp.act_as(v_admin);
  RETURN NEXT is(public.client_api_keys_stop_v1(jsonb_build_object('key_id', v_bound_id))->'idempotent_no_op', 'true'::jsonb, 'a second stop changes nothing');
  RETURN NEXT throws_ok(format('UPDATE public.webhook_sources SET enabled = TRUE WHERE id = %L', v_bound_id), '42501', 'client_api_keys:managed_by_client', 'a stopped key stays stopped');
  RETURN NEXT is((SELECT array_agg(decision_outcome ORDER BY decision_outcome) FROM public.decision_log WHERE decision_category = 'client_api_keys' AND organization_id = v_org AND resource_type = 'client_api_key'),
    ARRAY['created', 'created', 'created', 'created', 'replaced', 'replaced', 'stopped'], 'every change is on record once');
  PERFORM pg_temp.act_as(v_staff);
  PERFORM public.block_api_gateway_source_v1(jsonb_build_object('source_id', (SELECT source_id FROM public.client_api_keys WHERE key_prefix = left(v_third, 12) AND client_id = v_client), 'reason', 'Test'));
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_third, 'GET', '/api/v1/shipments/KEY-1')), '401 invalid_token', 'the block on the API gateway page stops a key too');

  RETURN QUERY SELECT * FROM pg_temp.client_api_binding_checks(v_peer,v_peer_client,v_peer_sender,
    v_peer_key,v_staff,v_client,v_far_staff,v_reader);

  -- Number of keys.
  PERFORM pg_temp.act_as(v_admin);
  FOR i IN 1..4 LOOP PERFORM public.client_api_keys_create_v1(jsonb_build_object('name', 'Extra ' || i, 'rights', v_all)); END LOOP;
  RETURN NEXT throws_ok('SELECT public.client_api_keys_create_v1(''{"name":"Extra 5","rights":["shipments.read"]}'')', '54000', 'client_api_keys:too_many', 'five keys can work at once');
  UPDATE public.client_api_keys SET stopped_at = now() WHERE client_id = v_client;
  FOR i IN 1..20 LOOP
    BEGIN PERFORM public.client_api_keys_create_v1(jsonb_build_object('name', 'Churn ' || i, 'rights', v_all));
    EXCEPTION WHEN program_limit_exceeded THEN v_before := SQLERRM; END;
    UPDATE public.client_api_keys SET stopped_at = now() WHERE client_id = v_client;
  END LOOP;
  RETURN NEXT is(v_before, 'client_api_keys:too_many_today', 'making keys again and again does not restart the hourly limit for ever');

  -- The switch.
  PERFORM pg_temp.act_as(v_staff);
  PERFORM public.client_api_keys_switch_v1(jsonb_build_object('client_id', v_peer_client, 'enabled', FALSE));
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_peer_key, 'GET', '/api/v1/shipments/KEY-1')), '401 invalid_token', 'turning it off for a client stops its keys');
  v_result := public.client_api_keys_list_v1(jsonb_build_object('client_id', v_peer_client));
  RETURN NEXT ok(v_result->'own_setting' = 'true'::jsonb AND v_result#>>'{items,0,problem}' = 'off', 'and the list says so');
  PERFORM public.client_api_keys_switch_v1(jsonb_build_object('client_id', v_peer_client, 'enabled', NULL));
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_peer_key, 'GET', '/api/v1/shipments/KEY-1')), '404 shipment_not_found', 'following the organization turns them on again');
  PERFORM public.client_api_keys_switch_v1('{"enabled":false}');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_peer_key, 'GET', '/api/v1/shipments/KEY-1')), '401 invalid_token', 'turning it off for the organization stops every client that follows it');
  RETURN NEXT lives_ok(format($$SELECT public.tenant_user_invite_assert_role_subset_v1(u, %L, 'client_admin', 'client_admin', NULL, NULL, 'client', %L, NULL)
    FROM public.users u WHERE u.id = %L$$, v_org, v_client, v_staff), 'an operator without the new right can still invite a client administrator');
END;
$test$;

-- Exercise independently revocable scope aliases on a sender-bound key. Reuse
-- the same synthetic tenants, Edge entry point and order fixture as above.
CREATE FUNCTION pg_temp.client_api_binding_checks(
  p_admin UUID, p_client UUID, p_sender UUID, p_standard TEXT,
  p_staff UUID, p_other_client UUID, p_far_staff UUID, p_reader UUID)
RETURNS SETOF TEXT LANGUAGE plpgsql AS $checks$
DECLARE
  v_rights JSONB := '["dispatch.create","dispatch.read"]';
  v_labels JSONB := '[{"key":"dispatch.create","label_en":"Dispatch orders","label_ar":"إرسال الطلبات"},
                      {"key":"dispatch.read","label_en":"Dispatch status","label_ar":"حالة الإرسال"}]';
  v_args JSONB := jsonb_build_object('name','Dispatch','sender_id',p_sender,'rights',v_rights,'client_id',p_client);
  v_headers JSONB := '{"idempotency-key":"dispatch-retry"}';
  v_body JSONB := pg_temp.order_body('DISPATCH-1');
  v_path TEXT := '/api/v1/shipments';
  v_case RECORD; v_result JSONB; v_first JSONB; v_policy JSONB; v_rotation JSONB;
  v_secret TEXT; v_old TEXT; v_id UUID; v_refusal JSONB; v_reset TEXT;
BEGIN
  RETURN QUERY SELECT ok(NOT has_function_privilege(r, f, 'EXECUTE'), r || ' cannot execute ' || f)
    FROM unnest(ARRAY['anon','authenticated','service_role','edge_api_gateway_role']) r,
         unnest(ARRAY['public.client_api_keys_operations_v1()', 'public.client_api_keys_bindings_v1()',
           'public.client_api_keys_guard_binding_v1()', 'public.client_api_keys_route_v1(text,text,text[])',
           'public.client_api_keys_authorize_v1(public.client_api_keys,text,text)',
           'public.client_api_gateway_idempotent_v1(text,text,text,jsonb,jsonb)']) f;
  RETURN QUERY SELECT ok(NOT has_table_privilege(r,'public.client_api_key_scopes','SELECT,INSERT,UPDATE,DELETE'),
    r || ' cannot alter or inspect scope assignments directly')
    FROM unnest(ARRAY['anon','authenticated','service_role','edge_api_gateway_role']) r;

  FOR v_case IN SELECT * FROM (VALUES
    ('POST','^/api/v1/shipments$','shipments.read','a weaker capability'),
    ('GET','^/api/v1/shipments$','shipments.create','a different method'),
    ('GET','^/api/.*$','shipments.read','an overbroad path'),
    ('GET','[','shipments.read','an invalid regex'),
    ('POST','^/api/v1/shipments$','client_api_keys.manage','an unrelated capability'),
    ('GET','^/api/v1/other$','other.read','an unsupported operation')
  ) c(method,pattern,capability,label) LOOP
    RETURN NEXT throws_ok(format($$INSERT INTO public.client_api_key_scopes
      (scope_key,label_en,label_ar,http_method,path_pattern,required_capability)
      VALUES ('dispatch.bad','Test','اختبار',%L,%L,%L)$$,v_case.method,v_case.pattern,v_case.capability),
      '23514','client_api_keys:unsupported_binding','the registry refuses ' || v_case.label);
  END LOOP;
  INSERT INTO public.client_api_key_scopes(scope_key,label_en,label_ar,http_method,path_pattern,required_capability)
    SELECT l->>'key', l->>'label_en', l->>'label_ar', s.http_method, s.path_pattern, s.required_capability
      FROM jsonb_array_elements(v_labels) l
      JOIN public.client_api_key_scopes s ON s.scope_key = replace(l->>'key','dispatch.','shipments.');
  RETURN NEXT throws_ok($$UPDATE public.client_api_key_scopes SET http_method='POST',path_pattern='^/api/v1/shipments$',
    required_capability='shipments.create' WHERE scope_key='dispatch.read'$$,
    '23514','client_api_keys:immutable_binding','an existing read grant cannot be rebound to creation');
  RETURN NEXT throws_ok($$DELETE FROM public.client_api_key_scopes WHERE scope_key='dispatch.read'$$,
    '23514','client_api_keys:immutable_binding','a grant cannot be recycled by delete and reinsert');
  RETURN NEXT is(public.client_api_keys_scope_v1('GET',v_path || '/DISPATCH-1'),NULL::text,
    'without key context an ambiguous route never selects an arbitrary grant');
  RETURN NEXT is_empty($$SELECT * FROM public.client_api_keys_route_v1('POST','/api/v1/shipments',
    ARRAY['dispatch.create','shipments.create'])$$,'multiple grants for one operation fail closed at dispatch');

  PERFORM pg_temp.act_as(p_admin);
  RETURN NEXT throws_ok(format('SELECT api.client_api_keys_list_v1(%L)',jsonb_build_object('client_id',p_other_client)),
    '42501','client_api_keys:not_allowed','a stale Portal client cannot list the current session’s keys');
  RETURN NEXT throws_ok(format('SELECT api.client_api_keys_create_v1(%L)',
    (v_args - 'sender_id') || jsonb_build_object('client_id',p_other_client)),
    '42501','client_api_keys:not_allowed','a stale Portal client cannot issue a key in the current session');
  v_result := api.client_api_keys_list_v1(jsonb_build_object('client_id',p_client));
  RETURN NEXT ok(v_result->'scopes' @> v_labels AND v_result->'rights' @> v_rights,
    'client choices include eligible aliases and both translations');
  RETURN NEXT throws_ok($$SELECT api.client_api_keys_create_v1(
    '{"name":"Ambiguous","rights":["shipments.create","dispatch.create"]}')$$,
    '22023','client_api_keys:rights_invalid','one key cannot have two grants for the same operation');
  SET LOCAL ROLE authenticated;
  v_result := api.client_api_keys_create_v1(v_args);
  v_old := v_result->>'secret';
  v_result := api.client_api_keys_replace_v1(jsonb_build_object('key_id',v_result#>>'{key,id}','overlap_hours',0));
  RESET ROLE;
  v_secret := v_result->>'secret';
  v_id := (v_result#>>'{key,id}')::uuid;
  v_rotation := jsonb_build_object('key_id',v_id,'overlap_hours',0);
  RETURN NEXT is(v_result#>'{key,rights}',v_rights,'rotation preserves the assigned names');
  RETURN NEXT throws_ok(format($$UPDATE public.client_api_keys SET rights=ARRAY['dispatch.create',NULL]
    WHERE source_id=%L$$,v_id),'22023','client_api_keys:rights_invalid','a null grant cannot poison membership tests');
  RETURN NEXT throws_ok(format($$UPDATE public.client_api_keys SET rights=ARRAY['dispatch.unknown']
    WHERE source_id=%L$$,v_id),'22023','client_api_keys:rights_invalid','the storage boundary rejects unknown names');
  RETURN NEXT is(v_result#>>'{key,sender_id}',p_sender::text,'rotation preserves sender scope');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_old,'POST',v_path,v_body,v_headers)),
    '401 invalid_token','zero-overlap rotation stops the previous key');

  v_first := pg_temp.call(v_secret,'POST',v_path,v_body,v_headers);
  RETURN NEXT is(pg_temp.answer(v_first),'201 DISPATCH-1','an alias reaches the existing create handler');
  -- A cached mutation is still subject to the key quota. The refusal is
  -- itself request two, so the daily window determines the retry time.
  UPDATE public.client_api_keys SET quota_per_hour=1, quota_per_day=2 WHERE source_id=v_id;
  v_refusal := pg_temp.call(v_secret,'POST',v_path,v_body,v_headers);
  v_reset := (86400 - mod(floor(extract(epoch FROM statement_timestamp()))::bigint,86400))::text;
  RETURN NEXT is(pg_temp.answer(v_refusal),'429 quota_exceeded','quota gates an exact alias replay');
  RETURN NEXT is(v_refusal#>>'{body,quota}','day','the refusal exhausts the daily window');
  RETURN NEXT is(v_refusal->'headers',jsonb_build_object('RateLimit-Limit','2','RateLimit-Remaining','0',
    'RateLimit-Reset',v_reset,'retry-after',v_reset),'an alias replay must wait for the UTC day to reset');
  RETURN NEXT is((SELECT ARRAY[sum(request_count),sum(allowed_count),sum(denied_count)]
    FROM public.client_api_key_usage_aggregates WHERE key_id=v_id),ARRAY[2,1,1]::bigint[],
    'the alias mutation and refused replay each spend one key request');
  RETURN NEXT is((SELECT sum(request_count)::int FROM public.api_gateway_rate_limits WHERE source_id=v_id),
    1,'the refused replay spends no source operation');
  UPDATE public.client_api_keys SET quota_per_hour=(v_result#>>'{key,quota_per_hour}')::int,
    quota_per_day=(v_result#>>'{key,quota_per_day}')::int WHERE source_id=v_id;
  RETURN NEXT is(pg_temp.call(v_secret,'POST',v_path,v_body,v_headers),v_first,'replay returns the exact original payload');
  RETURN NEXT is(pg_temp.call(v_secret,'POST',v_path,pg_temp.order_body('CHANGED'),v_headers)#>>'{body,code}',
    'idempotency_key_mismatch','reusing the key with a different fingerprint conflicts');
  RETURN NEXT is((SELECT sum(request_count)::int FROM public.api_gateway_rate_limits WHERE source_id=v_id),
    1,'neither replay nor conflict spends another source operation');
  RETURN NEXT is((SELECT sum(request_count)::int FROM public.client_api_key_usage_aggregates
    WHERE key_id=v_id AND scope_key='dispatch.create'),3,'key quota and usage are attributed to the actual grant');
  UPDATE public.client_api_key_scopes SET enabled=FALSE WHERE scope_key='shipments.create';
  RETURN NEXT is(pg_temp.call(v_secret,'POST',v_path,v_body,v_headers),v_first,
    'an enabled alias replays independently of the canonical scope switch');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(p_standard,'POST',v_path,v_body,v_headers)),
    '403 right_not_held','a disabled canonical grant cannot borrow an enabled alias');
  UPDATE public.client_api_key_scopes SET enabled=TRUE WHERE scope_key='shipments.create';
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_secret,'GET',v_path || '/DISPATCH-1')),
    '200 DISPATCH-1','a second alias reaches the existing read handler');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(p_standard,'POST',v_path,pg_temp.order_body('UNBOUND-1'))),
    '201 UNBOUND-1','canonical grants keep working in the presence of aliases');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_secret,'GET',v_path || '/UNBOUND-1')),
    '404 shipment_not_found','the alias cannot read outside the bound sender');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_secret,'GET',v_path || '/KEY-1')),
    '404 shipment_not_found','the alias cannot read another client');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_secret,'POST',v_path || '/DISPATCH-1',v_body)),
    '404 route_not_found','an alias never authorizes a different method and path');

  SELECT cached_value INTO v_policy FROM public.settings WHERE category='access_control_policy' AND scope_type='global';
  PERFORM public.upsert_settings_value_v1('access_control_policy','client',p_client,
    (v_policy - 'denies') || '{"denies":[{"capability_key":"shipments.create"}]}'::jsonb,'test',1,'fixture');
  RETURN NEXT is(api.client_api_keys_list_v1()->'rights','["dispatch.read","shipments.read"]'::jsonb,
    'the client loses all choices bound to a revoked capability');
  RETURN NEXT throws_ok(format('SELECT api.client_api_keys_create_v1(%L)',v_args || '{"name":"More"}'),
    '42501','client_api_keys:right_not_held','a revoked capability blocks alias creation');
  RETURN NEXT throws_ok(format('SELECT api.client_api_keys_replace_v1(%L)',v_rotation),
    '42501','client_api_keys:right_not_held','a revoked capability blocks rotation');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_secret,'POST',v_path,v_body,v_headers)),
    '403 right_not_held','a revoked capability blocks exact replay');
  PERFORM public.upsert_settings_value_v1('access_control_policy','client',p_client,v_policy,'test',1,'fixture');

  UPDATE public.client_api_key_scopes SET enabled=FALSE WHERE scope_key='dispatch.create';
  RETURN NEXT is(api.client_api_keys_list_v1()->'rights','["dispatch.read","shipments.create","shipments.read"]'::jsonb,
    'a disabled alias disappears without hiding its canonical operation');
  RETURN NEXT throws_ok(format('SELECT api.client_api_keys_create_v1(%L)',v_args || '{"name":"More"}'),
    '22023','client_api_keys:rights_invalid','a disabled grant cannot be issued');
  RETURN NEXT throws_ok(format('SELECT api.client_api_keys_replace_v1(%L)',v_rotation),
    '42501','client_api_keys:right_not_held','a disabled grant cannot be rotated');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_secret,'POST',v_path,v_body,v_headers)),
    '403 right_not_held','disabled assignment cannot replay via another enabled alias');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_secret,'POST',v_path,pg_temp.order_body('BLOCKED'))),
    '403 right_not_held','disabled assignment cannot create without a ledger key either');
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_secret,'GET',v_path || '/DISPATCH-1')),
    '200 DISPATCH-1','disabling one operation leaves a distinct assignment usable');

  PERFORM pg_temp.act_as(p_staff);
  SET LOCAL ROLE authenticated;
  v_result := api.client_api_keys_list_v1(jsonb_build_object('client_id',p_client));
  RESET ROLE;
  RETURN NEXT ok(v_result->'scopes' @> v_labels AND NOT v_result ? 'rights',
    'authorized staff receive assigned labels including disabled scopes, without issuance choices');
  RETURN NEXT ok(NOT (jsonb_path_query_array(api.client_api_keys_list_v1(
    jsonb_build_object('client_id',p_other_client)), '$.scopes[*].key') ?| ARRAY['dispatch.read','dispatch.create']),
    'client filters exclude labels assigned only to another client');
  PERFORM pg_temp.act_as(p_far_staff);
  RETURN NEXT ok(NOT (jsonb_path_query_array(api.client_api_keys_list_v1(), '$.scopes[*].key')
    ?| ARRAY['dispatch.read','dispatch.create']), 'another tenant cannot see the assignments');
  PERFORM pg_temp.act_as(p_reader);
  RETURN NEXT throws_ok(format('SELECT api.client_api_keys_list_v1(%L)',jsonb_build_object('client_id',p_client)),
    '42501','client_api_keys:not_allowed','staff without read access cannot list labels');
  UPDATE public.client_api_key_scopes SET enabled=FALSE WHERE scope_key='dispatch.read';
  RETURN NEXT is(pg_temp.answer(pg_temp.call(v_secret,'GET',v_path || '/DISPATCH-1')),
    '403 right_not_held','even a previously successful read cannot fall back to the original grant');
END;
$checks$;

SELECT * FROM pg_temp.client_api_keys_checks();
SELECT * FROM finish();
ROLLBACK;
