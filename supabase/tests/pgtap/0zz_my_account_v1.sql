-- pgTAP: people edit only the own profile, and the outbound sender follows their notice choices.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT ok(has_function_privilege('authenticated', f, 'EXECUTE') AND NOT has_function_privilege('anon', f, 'EXECUTE')
  AND NOT has_function_privilege('service_role', f, 'EXECUTE'), f || ' is for signed-in people only')
  FROM unnest(ARRAY['api.my_account_v1()', 'api.my_account_update_v1(jsonb)', 'public.my_account_v1()',
    'public.my_account_update_v1(jsonb)']) f;
SELECT ok(NOT has_function_privilege('authenticated', f, 'EXECUTE') AND NOT has_function_privilege('anon', f, 'EXECUTE')
  AND NOT has_function_privilege('service_role', f, 'EXECUTE'), f || ' is owner-only')
  FROM unnest(ARRAY['public.user_notice_route_v1(uuid,text)', 'public.enqueue_detached_outbound_call_v1(jsonb)',
    'public.user_notice_send_v1(text,uuid,uuid,uuid,uuid,jsonb)', 'public.user_notice_on_change_v1()']) f;
SELECT ok(NOT has_table_privilege(r, 'public.user_account_preferences', p), r || ' has no ' || p || ' on the stored choices')
  FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r, unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p;

CREATE FUNCTION pg_temp.act_as(p_user UUID) RETURNS VOID LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', COALESCE(p_user::TEXT, ''), TRUE),
         set_config('request.jwt.claim.role', CASE WHEN p_user IS NULL THEN 'service_role' ELSE 'authenticated' END, TRUE),
         set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', p_user,
           'role', CASE WHEN p_user IS NULL THEN 'service_role' ELSE 'authenticated' END))::TEXT, TRUE);
$$;
CREATE FUNCTION pg_temp.notices(p_user UUID) RETURNS JSONB LANGUAGE sql AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_array(context->>'notice_event', context->>'channel') ORDER BY context->>'notice_event', context->>'channel'), '[]')
    FROM public.outbound_calls WHERE context->>'notice_user_id' = p_user::text;
$$;

CREATE FUNCTION pg_temp.my_account_checks() RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  v_org UUID := gen_random_uuid(); v_other_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid(); v_peer_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid(); v_sibling_sender UUID := gen_random_uuid();
  v_admin UUID := gen_random_uuid(); v_member UUID := gen_random_uuid(); v_sibling UUID := gen_random_uuid();
  v_peer UUID := gen_random_uuid(); v_staff UUID := gen_random_uuid(); v_gone UUID := gen_random_uuid();
  v_provider UUID := gen_random_uuid(); v_mapping UUID; v_shipment UUID := gen_random_uuid(); v_case UUID := gen_random_uuid();
  v_result JSONB; v_call public.outbound_calls; v_bad RECORD; v_context JSONB;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'Account fixture', 'my-account-' || id FROM unnest(ARRAY[v_org, v_other_org]) o(id);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Client', 'acc-' || v_client, 'active'), (v_peer_client, v_org, 'Peer', 'acc-' || v_peer_client, 'active');
  INSERT INTO public.senders (id, client_id, name, status) VALUES
    (v_sender, v_client, 'Sender', 'active'), (v_sibling_sender, v_client, 'Sibling', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (v_admin, v_org, v_admin || '@example.test', 'Admin', 'client_admin', 'active', 'client', v_client),
    (v_member, v_org, v_member || '@example.test', 'Member', 'sender_user', 'active', 'sender', v_sender),
    (v_sibling, v_org, v_sibling || '@example.test', 'Sibling', 'sender_user', 'active', 'sender', v_sibling_sender),
    (v_peer, v_org, v_peer || '@example.test', 'Peer', 'client_admin', 'active', 'client', v_peer_client),
    (v_staff, v_org, v_staff || '@example.test', 'Operator', 'ops_admin', 'active', 'tenant', NULL),
    (v_gone, v_org, v_gone || '@example.test', 'Gone', 'client_admin', 'suspended', 'client', v_client);

  -- Profile.
  PERFORM pg_temp.act_as(v_member);
  SET LOCAL ROLE authenticated;
  v_result := api.my_account_v1();
  RESET ROLE;
  RETURN NEXT is(jsonb_build_array(v_result->'full_name', v_result->'phone_number', v_result->'notices', v_result->'channels'),
    '["Member", null, {}, []]'::jsonb, 'a new person starts with no choices, and no channel without a provider');
  RETURN NEXT is(v_result->'events', '["shipment_delivered", "shipment_problem", "request_reply"]'::jsonb, 'a sender user sees own events');
  SET LOCAL ROLE authenticated;
  v_result := api.my_account_update_v1(jsonb_build_object('full_name', ' New name ', 'phone_number', '+966 50 000 4401',
    'language', 'ar', 'user_id', v_admin, 'email', 'taken@example.test', 'user_type', 'ops_admin'));
  RESET ROLE;
  RETURN NEXT is(jsonb_build_array(v_result->'full_name', v_result->'phone_number', v_result->'language'),
    '["New name", "+966500004401", "ar"]'::jsonb, 'name, phone and message language are saved');
  RETURN NEXT is((SELECT jsonb_build_array(full_name, user_type) FROM public.users WHERE id = v_admin), '["Admin", "client_admin"]'::jsonb,
    'a user id in the request is ignored');
  RETURN NEXT is((SELECT jsonb_build_array(user_type, email) FROM public.users WHERE id = v_member),
    jsonb_build_array('sender_user', v_member || '@example.test'), 'role and email cannot be changed here');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.decision_log WHERE resource_id = v_member AND decision_inputs::text ~ '4401'),
    'the change record leaves out the phone number');
  FOR v_bad IN SELECT * FROM (VALUES ('{"full_name":" "}', 'invalid_name'), ('{"phone_number":"0500004401"}', 'invalid_phone'),
    ('{"language":"xx"}', 'invalid_language'), ('{"notices":[]}', 'invalid_notices'),
    ('{"notices":{"task_assigned":[]}}', 'invalid_notices'), ('{"notices":{"shipment_delivered":["email"]}}', 'invalid_notices')) b(args, code) LOOP
    RETURN NEXT throws_ok(format('SELECT public.my_account_update_v1(%L)', v_bad.args), '22023', 'my_account:' || v_bad.code, v_bad.args || ' is refused');
  END LOOP;
  PERFORM pg_temp.act_as(v_gone);
  RETURN NEXT throws_ok('SELECT public.my_account_v1()', '42501', 'my_account:not_allowed', 'a suspended person has no account page');
  PERFORM pg_temp.act_as(NULL);
  RETURN NEXT throws_ok('SELECT public.my_account_update_v1(''{}'')', '42501', 'my_account:not_allowed', 'a service caller has no account page');

  -- A provider that can carry free text opens its channel; a fixed template does not.
  SELECT id INTO v_mapping FROM public.mapping_configs LIMIT 1;
  INSERT INTO public.providers (id, organization_id, name, provider_type, enabled) VALUES (v_provider, v_org, 'Messages', 'comms', TRUE);
  INSERT INTO public.operation_templates (provider_id, operation_name, method, url_template, body_template, mapping_config_id, call_type, handler_key, handler_version) VALUES
    (v_provider, 'send_email', 'POST', 'https://mail.example.test/send', '{"to":"{{recipient_email}}","text":"{{message_text}}"}', v_mapping, 'comms_email', 'outbound_http', 'v1'),
    (v_provider, 'send_sms', 'POST', 'https://sms.example.test/send', '{"to":"{{recipient_phone}}","text":"{{message_text}}"}', v_mapping, 'comms_sms', 'outbound_http', 'v1'),
    (v_provider, 'send_wa', 'POST', 'https://wa.example.test/send', '{"to":"{{recipient_phone}}","template":"fixed"}', v_mapping, 'comms_whatsapp', 'outbound_http', 'v1');
  PERFORM pg_temp.act_as(v_admin);
  RETURN NEXT is(public.my_account_v1()->'channels', '["email", "sms"]'::jsonb, 'only channels that carry free text are offered');
  RETURN NEXT throws_ok('SELECT public.my_account_update_v1(''{"notices":{"shipment_delivered":["sms"]}}'')', '22023',
    'my_account:phone_required', 'a phone channel needs a phone number');
  PERFORM public.my_account_update_v1('{"notices":{"shipment_delivered":["email"],"request_reply":["email"]}}');
  PERFORM pg_temp.act_as(v_member);
  PERFORM public.my_account_update_v1('{"notices":{"shipment_delivered":["sms","email","sms"],"shipment_problem":["sms"]}}');
  PERFORM pg_temp.act_as(v_sibling);
  PERFORM public.my_account_update_v1('{"notices":{"shipment_delivered":["email"]}}');
  PERFORM pg_temp.act_as(v_peer);
  PERFORM public.my_account_update_v1('{"notices":{"shipment_delivered":["email"],"request_reply":["email"]}}');
  PERFORM pg_temp.act_as(v_staff);
  RETURN NEXT is(public.my_account_v1()->'events', '["task_assigned", "request_assigned"]'::jsonb, 'an operator sees operator events');
  PERFORM public.my_account_update_v1('{"notices":{"request_assigned":["email"]}}');

  -- A status change reaches the people of that client and sender who asked for it.
  INSERT INTO public.shipments (id, organization_id, client_id, sender_id, service_type, box_count, tracking_number, status)
  VALUES (v_shipment, v_org, v_client, v_sender, 'delivery', 1, 'NOTICE-1', 'out_for_delivery');
  PERFORM set_config('app.workflow_run_id', 'keep-run', TRUE), set_config('app.workflow_run_step_id', 'keep-step', TRUE);
  UPDATE public.shipments SET status = 'delivered' WHERE id = v_shipment;
  RETURN NEXT is(jsonb_build_array(current_setting('app.workflow_run_id', TRUE), current_setting('app.workflow_run_step_id', TRUE)),
    '["keep-run", "keep-step"]'::jsonb, 'a running workflow step stays the current step');
  PERFORM set_config('app.workflow_run_id', '', TRUE), set_config('app.workflow_run_step_id', '', TRUE);
  RETURN NEXT is(pg_temp.notices(v_member), '[["shipment_delivered", "email"], ["shipment_delivered", "sms"]]'::jsonb, 'the sender user is told on both chosen channels');
  RETURN NEXT is(pg_temp.notices(v_admin), '[["shipment_delivered", "email"]]'::jsonb, 'the client administrator is told once');
  RETURN NEXT is(pg_temp.notices(v_sibling) || pg_temp.notices(v_peer) || pg_temp.notices(v_staff), '[]'::jsonb, 'a sibling sender, a peer client and staff are not told');
  SELECT * INTO v_call FROM public.outbound_calls WHERE context->>'notice_user_id' = v_member::text AND call_type = 'comms_sms';
  RETURN NEXT is(v_call.body, '{"to":"+966500004401","text":"تم تسليم الشحنة NOTICE-1."}'::jsonb, 'the message uses the chosen language');
  RETURN NEXT ok(v_call.shipment_id IS NULL AND v_call.workflow_run_step_id IS NOT NULL, 'the call stands alone');
  UPDATE public.shipments SET status = 'delivered' WHERE id = v_shipment;
  UPDATE public.shipments SET status = 'delivery_failed' WHERE id = v_shipment;
  RETURN NEXT is(pg_temp.notices(v_member), '[["shipment_delivered", "email"], ["shipment_delivered", "sms"], ["shipment_problem", "sms"]]'::jsonb,
    'an unchanged status is silent and a problem is its own event');

  -- The sender asks again just before a message leaves.
  v_context := v_call.context;
  RETURN NEXT is(public.should_skip_outbound_call_for_opt_out('comms_sms', NULL, v_context)->'skip', 'false'::jsonb, 'a chosen message goes out');
  PERFORM pg_temp.act_as(v_member);
  PERFORM public.my_account_update_v1('{"notices":{"shipment_delivered":["email"]}}');
  RETURN NEXT is(public.should_skip_outbound_call_for_opt_out('comms_sms', NULL, v_context)->>'reason', 'user_turned_off', 'a queued message stops after the person turns it off');
  UPDATE public.users SET status = 'suspended' WHERE id = v_member;
  RETURN NEXT is(public.should_skip_outbound_call_for_opt_out('comms_email', NULL, v_context || '{"channel":"email"}')->'skip', 'true'::jsonb,
    'a person without access receives nothing');

  -- Replies and assignments.
  INSERT INTO public.support_cases (id, organization_id, client_id, status, priority) VALUES (v_case, v_org, v_client, 'open', 'medium');
  PERFORM pg_temp.act_as(v_staff);
  INSERT INTO public.support_messages (support_case_id, organization_id, direction, channel, body) VALUES
    (v_case, v_org, 'internal', 'internal', 'Staff note'), (v_case, v_org, 'inbound', 'in_app', 'Question');
  RETURN NEXT is(pg_temp.notices(v_admin), '[["shipment_delivered", "email"]]'::jsonb, 'an internal note is not announced');
  INSERT INTO public.support_messages (support_case_id, organization_id, direction, channel, body) VALUES (v_case, v_org, 'outbound', 'in_app', 'Answer');
  RETURN NEXT is(pg_temp.notices(v_admin), '[["request_reply", "email"], ["shipment_delivered", "email"]]'::jsonb, 'a reply is announced to the client');
  RETURN NEXT is(pg_temp.notices(v_peer), '[]'::jsonb, 'and not to a peer client');
  UPDATE public.support_cases SET assigned_to = v_staff WHERE id = v_case;
  RETURN NEXT is(pg_temp.notices(v_staff), '[]'::jsonb, 'taking a request yourself is silent');
  PERFORM pg_temp.act_as(NULL);
  UPDATE public.support_cases SET assigned_to = NULL WHERE id = v_case;
  UPDATE public.support_cases SET assigned_to = v_staff WHERE id = v_case;
  RETURN NEXT is(pg_temp.notices(v_staff), '[["request_assigned", "email"]]'::jsonb, 'an assignment by someone else is announced');

  -- A broken provider never blocks the shipment.
  UPDATE public.shipments SET status = 'out_for_delivery' WHERE id = v_shipment;
  UPDATE public.operation_templates SET method = 'POST', url_template = 'https://mail.example.test/{{x}}' WHERE provider_id = v_provider AND call_type = 'comms_email';
  UPDATE public.shipments SET status = 'delivered' WHERE id = v_shipment;
  RETURN NEXT is((SELECT status FROM public.shipments WHERE id = v_shipment), 'delivered', 'the status change stands on its own');
END;
$test$;
SELECT * FROM pg_temp.my_account_checks();
SELECT * FROM finish();
ROLLBACK;
