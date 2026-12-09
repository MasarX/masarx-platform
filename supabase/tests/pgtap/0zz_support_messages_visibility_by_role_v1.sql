-- pgTAP: support_messages read visibility per role and message type.
-- Client- and sender-scoped users read only inbound and outbound messages on
-- non-internal channels for cases they own. Operators of the owning tenant,
-- platform users and service_role read every message. Other tenants, other
-- clients, other senders, users without an app profile and anon read none.
-- A direction added to the lookup later stays operator-only.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(24);

-- Exercise the invoker views as the UI read RPC owner. Roll back this SET
-- membership with the fixtures. The browser role has no SELECT on users.
GRANT ui_rpc_executor TO postgres WITH INHERIT FALSE, SET TRUE;

CREATE FUNCTION pg_temp.test_support_messages_visibility_by_role_v1()
RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other_org uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_other_client uuid := gen_random_uuid();
  v_other_org_client uuid := gen_random_uuid();
  v_sender uuid := gen_random_uuid();
  v_sibling_sender uuid := gen_random_uuid();
  v_other_client_sender uuid := gen_random_uuid();
  v_case uuid := gen_random_uuid();
  v_sibling_case uuid := gen_random_uuid();
  u_sender uuid := gen_random_uuid();
  u_sibling_sender uuid := gen_random_uuid();
  u_client uuid := gen_random_uuid();
  u_other_client_sender uuid := gen_random_uuid();
  u_other_client uuid := gen_random_uuid();
  u_other_org_client uuid := gen_random_uuid();
  u_operator uuid := gen_random_uuid();
  u_other_org_operator uuid := gen_random_uuid();
  u_platform uuid := gen_random_uuid();
  u_customer uuid := gen_random_uuid();
  v_unlisted_direction text := 'pgtap_unlisted_direction';
  v_all text[] := ARRAY['case1-inbound', 'case1-internal', 'case1-internal-channel', 'case1-outbound',
                        'case1-unlisted-direction', 'case2-inbound', 'case2-internal'];
  v_case_ids uuid[];
  v_role record;
  v_seen text[];
  v_message_count int;
  v_last_message_at timestamptz;
BEGIN
  v_case_ids := ARRAY[v_case, v_sibling_case];

  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'Support visibility tenant', 'smv-' || v_org),
    (v_other_org, 'Support visibility other tenant', 'smv-' || v_other_org);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Support visibility client', 'smv-' || v_client, 'active'),
    (v_other_client, v_org, 'Support visibility other client', 'smv-' || v_other_client, 'active'),
    (v_other_org_client, v_other_org, 'Support visibility other tenant client', 'smv-' || v_other_org_client, 'active');
  INSERT INTO public.senders (id, client_id, name, status) VALUES
    (v_sender, v_client, 'Support visibility sender', 'active'),
    (v_sibling_sender, v_client, 'Support visibility sibling sender', 'active'),
    (v_other_client_sender, v_other_client, 'Support visibility other client sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (u_sender, v_org, u_sender || '@example.test', 'Owning sender', 'sender_user', 'active', 'sender', v_sender),
    (u_sibling_sender, v_org, u_sibling_sender || '@example.test', 'Sibling sender', 'sender_user', 'active', 'sender', v_sibling_sender),
    (u_client, v_org, u_client || '@example.test', 'Owning client', 'client_admin', 'active', 'client', v_client),
    (u_other_client_sender, v_org, u_other_client_sender || '@example.test', 'Other client sender', 'sender_user', 'active', 'sender', v_other_client_sender),
    (u_other_client, v_org, u_other_client || '@example.test', 'Other client', 'client_admin', 'active', 'client', v_other_client),
    (u_other_org_client, v_other_org, u_other_org_client || '@example.test', 'Other tenant client', 'client_admin', 'active', 'client', v_other_org_client),
    (u_operator, v_org, u_operator || '@example.test', 'Operator', 'ops_admin', 'active', 'tenant', NULL),
    (u_other_org_operator, v_other_org, u_other_org_operator || '@example.test', 'Other tenant operator', 'ops_admin', 'active', 'tenant', NULL),
    (u_platform, v_other_org, u_platform || '@example.test', 'Platform user', 'super_admin', 'active', 'platform', NULL);

  INSERT INTO public.support_cases (id, organization_id, client_id, sender_id, status, priority) VALUES
    (v_case, v_org, v_client, v_sender, 'open', 'medium'),
    (v_sibling_case, v_org, v_client, v_sibling_sender, 'open', 'medium');
  INSERT INTO public.lookup_values (lookup_definition_id, value, label, status)
  SELECT ld.id, v_unlisted_direction, 'Unlisted direction fixture', 'active'
    FROM public.lookup_definitions ld
   WHERE ld.category = 'support_message_direction';
  -- Operator-only messages are newer, so last_message_at shows whether they leak.
  INSERT INTO public.support_messages (support_case_id, organization_id, direction, channel, actor_user_id, body, created_at) VALUES
    (v_case, v_org, 'inbound', 'in_app', u_sender, 'case1-inbound', now() - interval '4 hours'),
    (v_case, v_org, 'outbound', 'email', u_operator, 'case1-outbound', now() - interval '3 hours'),
    (v_case, v_org, 'internal', 'internal', u_operator, 'case1-internal', now() - interval '2 hours'),
    (v_case, v_org, 'outbound', 'internal', u_operator, 'case1-internal-channel', now() - interval '1 hour'),
    (v_case, v_org, v_unlisted_direction, 'in_app', u_operator, 'case1-unlisted-direction', now() - interval '30 minutes'),
    (v_sibling_case, v_org, 'inbound', 'in_app', u_sibling_sender, 'case2-inbound', now() - interval '4 hours'),
    (v_sibling_case, v_org, 'internal', 'internal', u_operator, 'case2-internal', now() - interval '2 hours');

  RETURN NEXT ok(
    EXISTS (
      SELECT 1 FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'support_messages'
         AND policyname = 'support_messages_select' AND cmd = 'SELECT'
         AND 'authenticated' = ANY (roles)
         AND 'ui_rpc_executor' = ANY (roles)
    ),
    'support_messages_select still applies to authenticated and ui_rpc_executor SELECT'
  );

  FOR v_role IN
    SELECT * FROM (VALUES
      ('sender owning the case', u_sender, ARRAY['case1-inbound', 'case1-outbound']),
      ('sibling sender of the same client', u_sibling_sender, ARRAY['case2-inbound']),
      ('client owning the cases', u_client, ARRAY['case1-inbound', 'case1-outbound', 'case2-inbound']),
      ('sender of another client', u_other_client_sender, ARRAY[]::text[]),
      ('client of another client', u_other_client, ARRAY[]::text[]),
      ('client of another tenant', u_other_org_client, ARRAY[]::text[]),
      ('customer without an app profile', u_customer, ARRAY[]::text[]),
      ('operator of another tenant', u_other_org_operator, ARRAY[]::text[]),
      ('operator of the owning tenant', u_operator, v_all),
      ('platform user', u_platform, v_all)
    ) AS roles(label, user_id, expected)
  LOOP
    PERFORM set_config('request.jwt.claim.sub', v_role.user_id::text, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_role.user_id, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    SELECT COALESCE(array_agg(sm.body ORDER BY sm.body), ARRAY[]::text[]) INTO v_seen
      FROM public.support_messages sm WHERE sm.support_case_id = ANY (v_case_ids);
    SET LOCAL ROLE postgres;
    RETURN NEXT is(v_seen, v_role.expected, 'support_messages visible to ' || v_role.label);
  END LOOP;

  PERFORM set_config('request.jwt.claim.sub', u_client::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', u_client, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok('SELECT count(*) FROM public.v_support_message_directory', '42501', NULL,
    'authenticated cannot directly query the support message directory');
  RETURN NEXT throws_ok('SELECT count(*) FROM public.v_support_case_directory', '42501', NULL,
    'authenticated cannot directly query the support case directory');
  RETURN NEXT is(
    (SELECT s.message_count FROM public.v_support_case_summary s WHERE s.id = v_case), 2,
    'v_support_case_summary counts only customer-facing messages for the owning client');
  RETURN NEXT is(
    (SELECT s.last_message_at FROM public.v_support_case_summary s WHERE s.id = v_case), now() - interval '3 hours',
    'v_support_case_summary last_message_at ignores operator-only messages for the owning client');
  SET LOCAL ROLE ui_rpc_executor;
  SELECT COALESCE(array_agg(d.body ORDER BY d.body), ARRAY[]::text[]) INTO v_seen
    FROM public.v_support_message_directory d WHERE d.support_case_id = ANY (v_case_ids);
  SELECT d.message_count, d.last_message_at INTO STRICT v_message_count, v_last_message_at
    FROM public.v_support_case_directory d WHERE d.id = v_case;
  SET LOCAL ROLE postgres;
  RETURN NEXT is(v_seen, ARRAY['case1-inbound', 'case1-outbound', 'case2-inbound'],
    'v_support_message_directory under UI executor hides operator-only messages from the owning client');
  RETURN NEXT is(v_message_count, 2,
    'v_support_case_directory under UI executor counts only customer-facing messages for the owning client');
  RETURN NEXT is(v_last_message_at, now() - interval '3 hours',
    'v_support_case_directory under UI executor last_message_at ignores operator-only messages for the owning client');

  PERFORM set_config('request.jwt.claim.sub', u_sender::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', u_sender, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE ui_rpc_executor;
  SELECT COALESCE(array_agg(d.body ORDER BY d.body), ARRAY[]::text[]) INTO v_seen
    FROM public.v_support_message_directory d WHERE d.support_case_id = ANY (v_case_ids);
  SET LOCAL ROLE postgres;
  RETURN NEXT is(v_seen, ARRAY['case1-inbound', 'case1-outbound'],
    'v_support_message_directory under UI executor hides operator-only messages from the owning sender');

  PERFORM set_config('request.jwt.claim.sub', u_operator::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', u_operator, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(
    (SELECT s.message_count FROM public.v_support_case_summary s WHERE s.id = v_case), 5,
    'v_support_case_summary counts every message for the owning operator');
  SET LOCAL ROLE postgres;

  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  SET LOCAL ROLE service_role;
  SELECT COALESCE(array_agg(sm.body ORDER BY sm.body), ARRAY[]::text[]) INTO v_seen
    FROM public.support_messages sm WHERE sm.support_case_id = ANY (v_case_ids);
  SET LOCAL ROLE postgres;
  RETURN NEXT is(v_seen, v_all, 'support_messages visible to service_role');

  RETURN NEXT ok(NOT has_table_privilege('anon', 'public.support_messages', 'SELECT'),
    'anon has no SELECT on support_messages');
  RETURN NEXT ok(NOT has_table_privilege('anon', 'public.v_support_message_directory', 'SELECT'),
    'anon has no SELECT on v_support_message_directory');
  PERFORM set_config('request.jwt.claim.role', 'anon', true);
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  SET LOCAL ROLE anon;
  RETURN NEXT throws_ok('SELECT count(*) FROM public.support_messages', '42501', NULL,
    'anon cannot read support_messages');
  SET LOCAL ROLE postgres;
END;
$test$;

SELECT * FROM pg_temp.test_support_messages_visibility_by_role_v1();
SELECT * FROM finish();
ROLLBACK;
