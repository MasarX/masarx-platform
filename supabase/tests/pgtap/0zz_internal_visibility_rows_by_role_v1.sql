-- pgTAP: internal-visibility rows per role.
-- support_case_events: client- and sender-scoped users read events for cases
-- they own, except events that record an operator-only support message
-- (direction not inbound/outbound, an internal channel, or no direction).
-- Operators of the owning tenant, platform users and service_role read every
-- event. Other tenants, other clients, other senders, users without an app
-- profile and anon read none, and no authenticated user writes events.
-- domain_events: the support message event shape is not readable by client-
-- or sender-scoped users.
-- Public tracking: the customer payload builders do not read support
-- messages.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(21);

CREATE FUNCTION pg_temp.test_internal_visibility_rows_by_role_v1()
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
  v_all text[] := ARRAY['case1-created', 'case1-inbound', 'case1-internal', 'case1-internal-channel',
                        'case1-no-direction', 'case1-outbound', 'case1-status',
                        'case2-created', 'case2-internal'];
  v_case_ids uuid[];
  v_role record;
  v_seen text[];
BEGIN
  v_case_ids := ARRAY[v_case, v_sibling_case];

  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'Visibility rows tenant', 'ivr-' || v_org),
    (v_other_org, 'Visibility rows other tenant', 'ivr-' || v_other_org);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Visibility rows client', 'ivr-' || v_client, 'active'),
    (v_other_client, v_org, 'Visibility rows other client', 'ivr-' || v_other_client, 'active'),
    (v_other_org_client, v_other_org, 'Visibility rows other tenant client', 'ivr-' || v_other_org_client, 'active');
  INSERT INTO public.senders (id, client_id, name, status) VALUES
    (v_sender, v_client, 'Visibility rows sender', 'active'),
    (v_sibling_sender, v_client, 'Visibility rows sibling sender', 'active'),
    (v_other_client_sender, v_other_client, 'Visibility rows other client sender', 'active');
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

  -- Payload shapes follow create_support_case_v1 and send_support_message_v1.
  INSERT INTO public.support_case_events (support_case_id, organization_id, event_type, from_status, to_status, actor_user_id, payload, case_version) VALUES
    (v_case, v_org, 'support_case.created', NULL, 'open', u_sender,
      jsonb_build_object('fixture', 'case1-created', 'priority', 'medium', 'channel', 'in_app'), 1),
    (v_case, v_org, 'support_case.message_sent', 'open', 'open', u_sender,
      jsonb_build_object('fixture', 'case1-inbound', 'support_message_id', gen_random_uuid(), 'direction', 'inbound', 'channel', 'in_app', 'has_body', true), 1),
    (v_case, v_org, 'support_case.message_sent', 'open', 'open', u_operator,
      jsonb_build_object('fixture', 'case1-outbound', 'support_message_id', gen_random_uuid(), 'direction', 'outbound', 'channel', 'email', 'has_body', true), 1),
    (v_case, v_org, 'support_case.message_sent', 'open', 'open', u_operator,
      jsonb_build_object('fixture', 'case1-internal', 'support_message_id', gen_random_uuid(), 'direction', 'internal', 'channel', 'internal', 'has_body', true), 1),
    (v_case, v_org, 'support_case.message_sent', 'open', 'open', u_operator,
      jsonb_build_object('fixture', 'case1-internal-channel', 'support_message_id', gen_random_uuid(), 'direction', 'outbound', 'channel', 'internal', 'has_body', true), 1),
    (v_case, v_org, 'support_case.message_sent', 'open', 'open', u_operator,
      jsonb_build_object('fixture', 'case1-no-direction', 'support_message_id', gen_random_uuid(), 'has_body', true), 1),
    (v_case, v_org, 'support_case.updated', 'open', 'pending', u_operator,
      jsonb_build_object('fixture', 'case1-status'), 2),
    (v_sibling_case, v_org, 'support_case.created', NULL, 'open', u_sibling_sender,
      jsonb_build_object('fixture', 'case2-created', 'priority', 'medium', 'channel', 'in_app'), 1),
    (v_sibling_case, v_org, 'support_case.message_sent', 'open', 'open', u_operator,
      jsonb_build_object('fixture', 'case2-internal', 'support_message_id', gen_random_uuid(), 'direction', 'internal', 'channel', 'internal', 'has_body', true), 1);

  INSERT INTO public.domain_events (organization_id, event_type, resource_type, resource_id, payload) VALUES
    (v_org, 'support_case.message_sent', 'support_case', v_case,
      jsonb_build_object('support_case_id', v_case, 'support_message_id', gen_random_uuid(), 'direction', 'internal', 'channel', 'internal'));

  RETURN NEXT ok(
    EXISTS (
      SELECT 1 FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'support_case_events'
         AND policyname = 'support_case_events_select' AND cmd = 'SELECT'
         AND 'authenticated' = ANY (roles)
    ),
    'support_case_events_select still applies to authenticated SELECT'
  );

  FOR v_role IN
    SELECT * FROM (VALUES
      ('sender owning the case', u_sender, ARRAY['case1-created', 'case1-inbound', 'case1-outbound', 'case1-status']),
      ('sibling sender of the same client', u_sibling_sender, ARRAY['case2-created']),
      ('client owning the cases', u_client, ARRAY['case1-created', 'case1-inbound', 'case1-outbound', 'case1-status', 'case2-created']),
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
    SELECT COALESCE(array_agg(e.payload->>'fixture' ORDER BY e.payload->>'fixture'), ARRAY[]::text[]) INTO v_seen
      FROM public.support_case_events e WHERE e.support_case_id = ANY (v_case_ids);
    SET LOCAL ROLE postgres;
    RETURN NEXT is(v_seen, v_role.expected, 'support_case_events visible to ' || v_role.label);
  END LOOP;

  FOR v_role IN
    SELECT * FROM (VALUES
      ('sender owning the case', u_sender),
      ('client owning the case', u_client)
    ) AS roles(label, user_id)
  LOOP
    PERFORM set_config('request.jwt.claim.sub', v_role.user_id::text, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_role.user_id, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    RETURN NEXT is(
      CASE WHEN has_table_privilege('authenticated', 'public.domain_events', 'SELECT')
        THEN (SELECT count(*) FROM public.domain_events d
               WHERE d.resource_id = v_case AND d.event_type = 'support_case.message_sent')
        ELSE 0::bigint
      END,
      0::bigint,
      'support message domain events are hidden from the ' || v_role.label);
    RETURN NEXT throws_ok(
      format($sql$INSERT INTO public.support_case_events (support_case_id, organization_id, event_type, payload, case_version)
                 VALUES (%L, %L, 'support_case.message_sent', '{"direction":"inbound","channel":"in_app"}'::jsonb, 1)$sql$,
             v_case, v_org),
      '42501', NULL,
      'the ' || v_role.label || ' cannot write support_case_events');
    SET LOCAL ROLE postgres;
  END LOOP;

  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  SET LOCAL ROLE service_role;
  SELECT COALESCE(array_agg(e.payload->>'fixture' ORDER BY e.payload->>'fixture'), ARRAY[]::text[]) INTO v_seen
    FROM public.support_case_events e WHERE e.support_case_id = ANY (v_case_ids);
  SET LOCAL ROLE postgres;
  RETURN NEXT is(v_seen, v_all, 'support_case_events visible to service_role');

  RETURN NEXT ok(NOT has_table_privilege('anon', 'public.support_case_events', 'SELECT'),
    'anon has no SELECT on support_case_events');
  PERFORM set_config('request.jwt.claim.role', 'anon', true);
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  SET LOCAL ROLE anon;
  RETURN NEXT throws_ok('SELECT count(*) FROM public.support_case_events', '42501', NULL,
    'anon cannot read support_case_events');
  SET LOCAL ROLE postgres;

  RETURN NEXT ok(
    EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
             WHERE ns.nspname = 'public' AND p.proname = 'public_tracking_build_payload_v1')
    AND NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
                     WHERE ns.nspname = 'public' AND p.proname = 'public_tracking_build_payload_v1'
                       AND pg_get_functiondef(p.oid) ~ '\msupport_messages\M'),
    'public tracking payload does not read support messages');
  RETURN NEXT ok(
    EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
             WHERE ns.nspname = 'public' AND p.proname = 'public_tracking_session_v1')
    AND NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
                     WHERE ns.nspname = 'public' AND p.proname = 'public_tracking_session_v1'
                       AND pg_get_functiondef(p.oid) ~ '\msupport_messages\M'),
    'public tracking session does not read support messages');
  RETURN NEXT ok(
    EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
             WHERE ns.nspname = 'public' AND p.proname = 'public_tracking_lookup_v1')
    AND NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
                     WHERE ns.nspname = 'public' AND p.proname = 'public_tracking_lookup_v1'
                       AND pg_get_functiondef(p.oid) ~ '\msupport_messages\M'),
    'public tracking lookup does not read support messages');
END;
$test$;

SELECT * FROM pg_temp.test_internal_visibility_rows_by_role_v1();
SELECT * FROM finish();
ROLLBACK;
