-- pgTAP: support write RPCs enforce the caller's scope.
-- support.write is granted to a client-scoped and a sender-scoped user through
-- access-control configuration. Operators keep internal notes and case
-- management. Client and sender callers write only customer-facing messages
-- (inbound or outbound on a non-internal channel) on cases they own, and create
-- cases only for themselves. Direction and channel must be lookup values.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(29);

CREATE FUNCTION pg_temp.sws_act(p_user uuid)
RETURNS void LANGUAGE plpgsql AS $act$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
END;
$act$;

CREATE FUNCTION pg_temp.sws_effective_policy(p_org uuid, p_row_copies integer DEFAULT 1)
RETURNS jsonb LANGUAGE plpgsql AS $policy$
DECLARE
  v_policy jsonb;
BEGIN
  -- The negative case repeats the resolver row through this same lookup.
  SELECT resolved.policy INTO STRICT v_policy
    FROM public.resolve_access_control_policy_v1('tenant', p_org, FALSE) resolved
    CROSS JOIN generate_series(1, p_row_copies);
  RETURN v_policy;
END;
$policy$;

CREATE FUNCTION pg_temp.test_support_write_scope_by_role_v1()
RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_other_client uuid := gen_random_uuid();
  v_sender uuid := gen_random_uuid();
  v_other_sender uuid := gen_random_uuid();
  v_case uuid := gen_random_uuid();
  v_other_case uuid := gen_random_uuid();
  u_operator uuid := gen_random_uuid();
  u_client uuid := gen_random_uuid();
  u_sender uuid := gen_random_uuid();
  v_role text := 'pgtap_sws_' || replace(gen_random_uuid()::text, '-', '');
  v_policy jsonb;
  v_schema int;
  v_fn text;
  v_seen text[];
BEGIN
  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'Support write scope tenant', 'sws-' || v_org);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Support write scope client', 'sws-' || v_client, 'active'),
    (v_other_client, v_org, 'Support write scope other client', 'sws-' || v_other_client, 'active');
  INSERT INTO public.senders (id, client_id, name, status) VALUES
    (v_sender, v_client, 'Support write scope sender', 'active'),
    (v_other_sender, v_other_client, 'Support write scope other sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (u_operator, v_org, u_operator || '@example.test', 'Operator', 'ops_admin', 'active', 'tenant', NULL),
    (u_client, v_org, u_client || '@example.test', 'Client writer', 'client_admin', 'active', 'client', v_client),
    (u_sender, v_org, u_sender || '@example.test', 'Sender writer', 'sender_user', 'active', 'sender', v_sender);
  INSERT INTO public.support_cases (id, organization_id, client_id, sender_id, status, priority) VALUES
    (v_case, v_org, v_client, v_sender, 'open', 'medium'),
    (v_other_case, v_org, v_other_client, v_other_sender, 'open', 'medium');

  -- Configuration grants support.write to the client and sender users.
  v_policy := pg_temp.sws_effective_policy(v_org);
  RETURN NEXT throws_ok(format('SELECT pg_temp.sws_effective_policy(%L, 2)', v_org),
    'P0003', NULL, 'effective access-control policy lookup rejects duplicate rows');
  SELECT version INTO v_schema FROM public.schema_registry
   WHERE category = 'access_control_policy' AND is_active ORDER BY version DESC LIMIT 1;
  v_policy := jsonb_set(v_policy, '{roles}', COALESCE(v_policy->'roles', '[]'::jsonb) || jsonb_build_array(
    jsonb_build_object('key', v_role, 'capability_keys', jsonb_build_array('support.write'))));
  v_policy := jsonb_set(v_policy, '{assignments}', COALESCE(v_policy->'assignments', '{}'::jsonb) || jsonb_build_object(
    'user_id', COALESCE(v_policy#>'{assignments,user_id}', '{}'::jsonb) || jsonb_build_object(
      u_client::text, jsonb_build_array(v_role),
      u_sender::text, jsonb_build_array(v_role))));
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'tenant', v_org, v_policy, v_schema, 'Rollback-only support write grant');
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'client', v_client, v_policy, v_schema, 'Rollback-only support write grant');
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'sender', v_sender, v_policy, v_schema, 'Rollback-only support write grant');
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'access_control_policy:%';
  SET CONSTRAINTS ALL IMMEDIATE;

  -- Client caller.
  PERFORM pg_temp.sws_act(u_client);
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(public.user_has_capability_v1('support.write', 'client', v_client),
    'configuration grants support.write to the client user');
  RETURN NEXT lives_ok(format('SELECT public.%I(%L::jsonb)', 'send_support_message_v1', jsonb_build_object(
      'support_case_id', v_case, 'direction', 'inbound', 'channel', 'in_app', 'body', 'client-inbound')),
    'client writes a customer-facing message on its own case');
  RETURN NEXT throws_ok(format('SELECT public.%I(%L::jsonb)', 'send_support_message_v1', jsonb_build_object(
      'support_case_id', v_case, 'direction', 'internal', 'channel', 'internal', 'body', 'client-internal')),
    '42501', 'send_support_message_v1: support_message_type_denied',
    'client cannot write an internal note');
  RETURN NEXT throws_ok(format('SELECT public.%I(%L::jsonb)', 'send_support_message_v1', jsonb_build_object(
      'support_case_id', v_case, 'direction', 'outbound', 'channel', 'internal', 'body', 'client-internal-channel')),
    '42501', 'send_support_message_v1: support_message_type_denied',
    'client cannot write on the internal channel');
  RETURN NEXT throws_ok(format('SELECT public.%I(%L::jsonb)', 'send_support_message_v1', jsonb_build_object(
      'support_case_id', v_other_case, 'direction', 'inbound', 'channel', 'in_app', 'body', 'client-other-case')),
    '42501', 'send_support_message_v1: support_case_scope_denied',
    'client cannot write on another client''s case');
  RETURN NEXT throws_ok(format('SELECT public.%I(%L::jsonb)', 'send_support_message_v1', jsonb_build_object(
      'support_case_id', v_case, 'direction', 'inbound', 'channel', 'pgtap_no_such_channel', 'body', 'client-bad-channel')),
    '23514', 'send_support_message_v1: support_message_channel_invalid',
    'client cannot write on a channel outside the lookup');
  FOREACH v_fn IN ARRAY ARRAY['update_support_case_v1', 'escalate_support_case_v1',
                              'resolve_support_case_v1', 'reopen_support_case_v1'] LOOP
    RETURN NEXT throws_ok(format('SELECT public.%I(%L::jsonb)', v_fn, jsonb_build_object('support_case_id', v_case)),
      '42501', v_fn || ': support_case_operator_scope_required',
      'client cannot run ' || v_fn || ' on its own case');
  END LOOP;
  RETURN NEXT throws_ok(format('SELECT public.%I(%L::jsonb)', 'assign_support_case_v1', jsonb_build_object(
      'support_case_id', v_case, 'assigned_to', u_operator)),
    '42501', 'assign_support_case_v1: support_case_operator_scope_required',
    'client cannot run assign_support_case_v1 on its own case');
  RETURN NEXT throws_ok(format('SELECT public.%I(%L::jsonb)', 'add_support_tag_v1', jsonb_build_object(
      'support_case_id', v_case, 'tag', 'vip', 'action', 'add')),
    '42501', 'add_support_tag_v1: support_case_operator_scope_required',
    'client cannot run add_support_tag_v1 on its own case');
  RETURN NEXT lives_ok(format('SELECT public.%I(%L::jsonb)', 'create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'subject', 'client-created')),
    'client creates a case for its own client');
  RETURN NEXT throws_ok(format('SELECT public.%I(%L::jsonb)', 'create_support_case_v1', jsonb_build_object(
      'client_id', v_other_client, 'subject', 'client-other-client')),
    '42501', 'create_support_case_v1: support_case_scope_denied',
    'client cannot create a case for another client');
  RETURN NEXT throws_ok(format('SELECT public.%I(%L::jsonb)', 'create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'sender_id', v_other_sender, 'subject', 'client-foreign-sender')),
    '42501', 'create_support_case_v1: support_case_scope_denied',
    'client cannot create a case for another client''s sender');
  SET LOCAL ROLE postgres;

  -- Sender caller.
  PERFORM pg_temp.sws_act(u_sender);
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(public.user_has_capability_v1('support.write', 'sender', v_sender),
    'configuration grants support.write to the sender user');
  RETURN NEXT lives_ok(format('SELECT public.%I(%L::jsonb)', 'send_support_message_v1', jsonb_build_object(
      'support_case_id', v_case, 'direction', 'inbound', 'channel', 'in_app', 'body', 'sender-inbound')),
    'sender writes a customer-facing message on its own case');
  RETURN NEXT throws_ok(format('SELECT public.%I(%L::jsonb)', 'send_support_message_v1', jsonb_build_object(
      'support_case_id', v_case, 'direction', 'internal', 'channel', 'internal', 'body', 'sender-internal')),
    '42501', 'send_support_message_v1: support_message_type_denied',
    'sender cannot write an internal note');
  RETURN NEXT throws_ok(format('SELECT public.%I(%L::jsonb)', 'send_support_message_v1', jsonb_build_object(
      'support_case_id', v_other_case, 'direction', 'inbound', 'channel', 'in_app', 'body', 'sender-other-case')),
    '42501', 'send_support_message_v1: support_case_scope_denied',
    'sender cannot write on another client''s case');
  RETURN NEXT throws_ok(format('SELECT public.%I(%L::jsonb)', 'assign_support_case_v1', jsonb_build_object(
      'support_case_id', v_case, 'assigned_to', u_operator)),
    '42501', 'assign_support_case_v1: support_case_operator_scope_required',
    'sender cannot run assign_support_case_v1 on its own case');
  RETURN NEXT lives_ok(format('SELECT public.%I(%L::jsonb)', 'create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'sender_id', v_sender, 'subject', 'sender-created')),
    'sender creates a case as itself');
  RETURN NEXT throws_ok(format('SELECT public.%I(%L::jsonb)', 'create_support_case_v1', jsonb_build_object(
      'client_id', v_other_client, 'sender_id', v_other_sender, 'subject', 'sender-other-sender')),
    '42501', 'create_support_case_v1: support_case_scope_denied',
    'sender cannot create a case as another sender');
  SET LOCAL ROLE postgres;

  -- Operator caller.
  PERFORM pg_temp.sws_act(u_operator);
  SET LOCAL ROLE authenticated;
  RETURN NEXT lives_ok(format('SELECT public.%I(%L::jsonb)', 'send_support_message_v1', jsonb_build_object(
      'support_case_id', v_case, 'direction', 'internal', 'channel', 'internal', 'body', 'operator-internal-note')),
    'operator writes an internal note');
  RETURN NEXT throws_ok(format('SELECT public.%I(%L::jsonb)', 'send_support_message_v1', jsonb_build_object(
      'support_case_id', v_case, 'direction', 'outbound', 'channel', 'pgtap_no_such_channel', 'body', 'operator-bad-channel')),
    '23514', 'send_support_message_v1: support_message_channel_invalid',
    'operator cannot write on a channel outside the lookup');
  RETURN NEXT throws_ok(format('SELECT public.%I(%L::jsonb)', 'send_support_message_v1', jsonb_build_object(
      'support_case_id', v_case, 'direction', 'pgtap_no_such_direction', 'channel', 'email', 'body', 'operator-bad-direction')),
    '23514', 'send_support_message_v1: support_message_direction_invalid',
    'operator cannot write a direction outside the lookup');
  RETURN NEXT lives_ok(format('SELECT public.%I(%L::jsonb)', 'assign_support_case_v1', jsonb_build_object(
      'support_case_id', v_case, 'assigned_to', u_operator)),
    'operator still assigns a case');
  SET LOCAL ROLE postgres;

  SELECT COALESCE(array_agg(sm.body ORDER BY sm.body), ARRAY[]::text[]) INTO v_seen
    FROM public.support_messages sm WHERE sm.support_case_id IN (v_case, v_other_case);
  RETURN NEXT is(v_seen, ARRAY['client-inbound', 'operator-internal-note', 'sender-inbound'],
    'only the allowed messages were written');

  RETURN NEXT ok(
    NOT has_function_privilege('authenticated', 'public.support_case_write_scope_v1(uuid,uuid,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.support_case_write_scope_v1(uuid,uuid,uuid)', 'EXECUTE'),
    'support_case_write_scope_v1 is not callable by anon or authenticated');
END;
$test$;

SELECT * FROM pg_temp.test_support_write_scope_by_role_v1();
SELECT * FROM finish();
ROLLBACK;
