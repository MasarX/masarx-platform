BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(33);

SELECT ok(NOT has_function_privilege('anon', 'api.public_tracking_submit_contact_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'api.public_tracking_submit_contact_v1(jsonb)', 'EXECUTE')
  AND has_function_privilege('service_role', 'api.public_tracking_submit_contact_v1(jsonb)', 'EXECUTE'),
  'only the tracking service can submit contact messages');
SELECT ok(NOT has_function_privilege('anon', 'public.public_tracking_active_courier_v1(uuid,uuid,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.public_tracking_active_courier_v1(uuid,uuid,uuid)', 'EXECUTE'),
  'browsers cannot resolve the active courier');
SELECT ok(NOT has_table_privilege('anon', 'public.support_messages', 'INSERT,UPDATE,DELETE')
  AND NOT has_table_privilege('anon', 'public.support_cases', 'INSERT,UPDATE,DELETE')
  AND NOT has_table_privilege('authenticated', 'public.support_messages', 'INSERT,UPDATE,DELETE')
  AND NOT has_table_privilege('authenticated', 'public.support_cases', 'INSERT,UPDATE,DELETE'),
  'customers and operators cannot write cases or messages directly');

CREATE FUNCTION pg_temp.check_tracking_contact()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other_org uuid := gen_random_uuid();
  v_reader uuid := gen_random_uuid();
  v_other_reader uuid := gen_random_uuid();
  v_driver uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_run uuid := gen_random_uuid();
  v_active uuid := gen_random_uuid();
  v_pending uuid := gen_random_uuid();
  v_delivered uuid := gen_random_uuid();
  v_token text := gen_random_uuid()::text;
  v_pending_token text := gen_random_uuid()::text;
  v_delivered_token text := gen_random_uuid()::text;
  v_driver_phone text := '05' || lpad(floor(random() * 100000000)::bigint::text, 8, '0');
  v_now timestamptz := statement_timestamp();
  v_policy jsonb;
  v_input jsonb;
  v_courier jsonb;
  v_support jsonb;
  v_result jsonb;
  v_case public.support_cases%ROWTYPE;
  v_message public.support_messages%ROWTYPE;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Contact tenant', 'contact-' || v_org), (v_other_org, 'Other contact tenant', 'contact-' || v_other_org);
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'Contact client', 'contact-client-' || v_client, 'active');
  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (v_reader, v_org, v_reader || '@example.test', 'Synthetic reader', 'ops_admin', 'active', 'tenant'),
         (v_other_reader, v_other_org, v_other_reader || '@example.test', 'Synthetic other reader', 'ops_admin', 'active', 'tenant'),
         (v_driver, v_org, v_driver || '@example.test', 'Synthetic driver', 'driver', 'active', 'tenant');
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['ops_admin'], v_reader);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_other_org, ARRAY['ops_admin'], v_other_reader);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT r.organization_id, u.id, r.id, u.id
  FROM public.rbac_roles r
  JOIN public.users u ON u.organization_id = r.organization_id AND u.id IN (v_reader, v_other_reader)
  WHERE r.key = 'ops_admin'
  ON CONFLICT DO NOTHING;
  INSERT INTO public.driver_profiles (organization_id, user_id, driver_code, status, metadata)
  VALUES (v_org, v_driver, v_driver::text, 'active', jsonb_build_object('phone', v_driver_phone));

  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status, box_count, delivered_at)
  VALUES (v_active, v_org, v_client, 'CT-' || left(v_active::text, 8), 'delivery', 'out_for_delivery', 1, NULL),
         (v_pending, v_org, v_client, 'CTP-' || left(v_pending::text, 8), 'delivery', 'pending', 1, NULL),
         (v_delivered, v_org, v_client, 'CTD-' || left(v_delivered::text, 8), 'delivery', 'delivered', 1, v_now);
  INSERT INTO public.route_runs (id, organization_id, driver_user_id, status, started_at)
  VALUES (v_run, v_org, v_driver, 'in_progress', v_now - interval '20 minutes');
  INSERT INTO public.route_stops (organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order)
  VALUES (v_org, v_run, v_client, v_active, 'delivery', 1),
         (v_org, v_run, v_client, v_delivered, 'delivery', 2);
  INSERT INTO public.tracking_sessions (organization_id, client_id, shipment_id, token, expires_at)
  VALUES (v_org, v_client, v_active, v_token, v_now + interval '2 days'),
         (v_org, v_client, v_pending, v_pending_token, v_now + interval '2 days'),
         (v_org, v_client, v_delivered, v_delivered_token, v_now + interval '2 days');

  -- Injected tenant, shipment, case and courier fields are ignored: the session decides them.
  v_input := jsonb_build_object('session_token', v_token, 'ip_hash', gen_random_uuid(),
    'organization_id', v_other_org, 'shipment_id', v_pending, 'support_case_id', gen_random_uuid(),
    'driver_user_id', v_reader, 'route_run_id', gen_random_uuid());
  SET LOCAL ROLE service_role;
  RETURN NEXT is(public.public_tracking_session_v1(v_input) #> '{tracking,contact}',
    '{"can_contact_support":true,"can_message_courier":true,"support_case_open":false}'::jsonb,
    'an out-for-delivery shipment with an active courier offers both contact paths');
  RETURN NEXT is(public.public_tracking_session_v1(v_input || jsonb_build_object('session_token', v_pending_token))
    #> '{tracking,contact,can_message_courier}', 'false'::jsonb, 'an unassigned shipment does not offer courier messaging');
  RETURN NEXT is(api.public_tracking_submit_contact_v1(v_input || jsonb_build_object(
      'session_token', gen_random_uuid(), 'target', 'support', 'message', 'Hello')) #>> '{error,code}',
    'invalid_session', 'an unverified session cannot contact anyone');
  RETURN NEXT is(api.public_tracking_submit_contact_v1(v_input || '{"target":"driver","message":"Hello"}') #>> '{error,code}',
    'invalid_request', 'an unknown target is rejected');
  RETURN NEXT is(api.public_tracking_submit_contact_v1(v_input || '{"target":"support","message":"   "}') #>> '{error,code}',
    'invalid_request', 'a blank message is rejected');
  RETURN NEXT is(api.public_tracking_submit_contact_v1(v_input || jsonb_build_object('target', 'support', 'message', repeat('x', 1001)))
    #>> '{error,code}', 'invalid_request', 'a message over 1,000 characters is rejected');
  RETURN NEXT is(api.public_tracking_submit_contact_v1(v_input || jsonb_build_object('target', 'support', 'message', 'Hi',
      'subject', repeat('s', 201))) #>> '{error,code}', 'invalid_request', 'a subject over 200 characters is rejected');
  RETURN NEXT is(api.public_tracking_submit_contact_v1(v_input || '{"target":"courier","message":"Hi","subject":"Gate"}')
    #>> '{error,code}', 'invalid_request', 'a courier message takes no subject');
  RETURN NEXT is(api.public_tracking_submit_contact_v1(v_input || jsonb_build_object(
      'session_token', v_pending_token, 'target', 'courier', 'message', 'Hello')) #>> '{error,code}',
    'no_active_courier', 'an unassigned shipment cannot message a courier');
  RETURN NEXT is(api.public_tracking_submit_contact_v1(v_input || jsonb_build_object(
      'session_token', v_delivered_token, 'target', 'courier', 'message', 'Hello')) #>> '{error,code}',
    'no_active_courier', 'a delivered shipment cannot message a courier');

  v_support := api.public_tracking_submit_contact_v1(v_input || '{"target":"support","subject":"  Late  ","message":"  Where is it?  "}');
  RETURN NEXT is((SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v_support) k),
    ARRAY['created_at', 'message_id', 'ok', 'support_case_id', 'target'], 'a support message returns only its receipt');
  v_result := api.public_tracking_submit_contact_v1(v_input || '{"target":"support","message":"Any update?"}');
  RETURN NEXT is(v_result->'support_case_id', v_support->'support_case_id', 'a second support message joins the open case');
  RETURN NEXT is(public.public_tracking_session_v1(v_input) #> '{tracking,contact,support_case_open}', 'true'::jsonb,
    'the tracking payload shows the open support case');

  v_courier := api.public_tracking_submit_contact_v1(v_input || '{"target":"courier","message":"  Gate code is at reception  "}');
  RETURN NEXT is(v_courier - 'message_id' - 'created_at', '{"ok":true,"target":"courier","masked_channel":"in_app"}'::jsonb,
    'a courier message returns a masked receipt');
  RETURN NEXT ok(position(v_driver_phone IN (v_courier::text || v_support::text || public.public_tracking_session_v1(v_input)::text)) = 0
    AND position(v_driver::text IN v_courier::text) = 0,
    'no receipt or payload carries the courier phone number or identity');
  RESET ROLE;

  SELECT * INTO v_case FROM public.support_cases WHERE id = (v_support->>'support_case_id')::uuid;
  RETURN NEXT is(jsonb_build_array(v_case.organization_id, v_case.client_id, v_case.resource_type, v_case.resource_id,
      v_case.request_source, v_case.request_type_key, v_case.status, v_case.subject, v_case.channel, v_case.tracking_number),
    jsonb_build_array(v_org, v_client, 'shipment', v_active, 'public_tracking_contact', 'contact_support', 'open', 'Late',
      'in_app', 'CT-' || left(v_active::text, 8)),
    'the session decides the tenant and shipment of the support case and the subject is trimmed');
  RETURN NEXT is((SELECT array_agg(body ORDER BY body) FROM public.support_messages WHERE support_case_id = v_case.id),
    ARRAY['Any update?', 'Where is it?'], 'support messages are stored trimmed on the case');
  RETURN NEXT is((SELECT array_agg(event_type || ':' || case_version ORDER BY case_version) FROM public.support_case_events
      WHERE support_case_id = v_case.id),
    ARRAY['support_case.created:1', 'support_case.message_sent:2', 'support_case.message_sent:3'],
    'each message advances the case version and appends a message event');
  RETURN NEXT is(v_case.version, 3, 'the case version matches its last event');

  SELECT * INTO v_message FROM public.support_messages WHERE id = (v_courier->>'message_id')::uuid;
  SELECT * INTO v_case FROM public.support_cases WHERE id = v_message.support_case_id;
  RETURN NEXT is(jsonb_build_array(v_message.direction, v_message.channel, v_message.actor_system, v_message.body,
      v_message.metadata->>'target', v_message.metadata->'masked', v_message.metadata->>'driver_user_id', v_message.metadata->>'route_run_id'),
    jsonb_build_array('inbound', 'in_app', 'public_tracking', 'Gate code is at reception', 'courier', true, v_driver, v_run),
    'the courier message is routed to the active courier and run chosen by the server');
  RETURN NEXT is(jsonb_build_array(v_case.request_type_key, v_case.metadata->>'driver_user_id', v_case.resource_id),
    jsonb_build_array('courier_message', v_driver, v_active), 'the courier conversation has its own shipment case');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.public_tracking_access_events e
      WHERE e.action_name = 'contact' AND e.shipment_id = v_active
        AND (e.metadata::text LIKE '%Gate code%' OR e.metadata::text LIKE '%Where is it%')),
    'the access log records contact attempts without message text');

  SET LOCAL ROLE service_role;
  v_input := v_input || jsonb_build_object('ip_hash', gen_random_uuid());
  PERFORM api.public_tracking_submit_contact_v1(v_input || '{"target":"courier","message":"Ring twice"}')
  FROM generate_series(1, 4);
  RETURN NEXT is(api.public_tracking_submit_contact_v1(v_input || '{"target":"courier","message":"Ring again"}')
    #>> '{error,code}', 'rate_limited', 'a conversation accepts five customer messages per hour by default');
  PERFORM public.public_tracking_log_event_v1('contact', 'fixture-busy-ip', NULL, 'accepted')
  FROM generate_series(1, 20);
  RETURN NEXT is(api.public_tracking_submit_contact_v1(v_input || '{"target":"support","message":"Hi","ip_hash":"fixture-busy-ip"}')
    #>> '{error,code}', 'rate_limited', 'contact shares the default tracking rate limit per IP hash');
  RESET ROLE;

  v_policy := public.public_tracking_policy_v1(jsonb_build_object('organization_id', v_org, 'client_id', v_client));
  PERFORM public.upsert_settings_value_v1('public_tracking_policy', 'tenant', v_org,
    v_policy || '{"contact":{"support_enabled":false,"courier_enabled":true}}'::jsonb, 1, 'pgtap disable support contact');
  SET LOCAL ROLE service_role;
  RETURN NEXT is(public.public_tracking_session_v1(v_input) #> '{tracking,contact,can_contact_support}', 'false'::jsonb,
    'a tenant can switch off support contact in its tracking policy');
  RETURN NEXT is(api.public_tracking_submit_contact_v1(v_input || '{"target":"support","message":"Hi"}') #>> '{error,code}',
    'disabled', 'switched-off support contact is refused');
  RESET ROLE;

  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_reader)::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_reader::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is((SELECT count(*) FROM public.support_cases WHERE resource_id = v_active), 2::bigint,
    'the tenant operator reads both contact cases');
  RETURN NEXT is((SELECT count(*) FROM public.support_messages m JOIN public.support_cases sc ON sc.id = m.support_case_id
      WHERE sc.resource_id = v_active), 7::bigint, 'the tenant operator reads every contact message');
  RESET ROLE;

  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_other_reader)::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_other_reader::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is((SELECT count(*) FROM public.support_cases WHERE resource_id = v_active), 0::bigint,
    'another tenant operator cannot read the contact cases');
  RETURN NEXT is((SELECT count(*) FROM public.support_messages WHERE organization_id = v_org), 0::bigint,
    'another tenant operator cannot read the contact messages');
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.check_tracking_contact();
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
