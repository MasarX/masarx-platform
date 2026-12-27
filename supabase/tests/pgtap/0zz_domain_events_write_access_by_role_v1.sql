-- pgTAP: domain_events write access and support read paths per role.
-- domain_events: no client role (anon, client_admin, sender_user, a customer
-- without an app profile, or a tenant operator) writes rows or calls
-- enqueue_domain_event directly; definer RPCs and service_role still enqueue.
-- Support message domain events stay readable by the owning operator only.
-- Direct directory reads are denied. Under the same claims, the UI executor
-- sees the caller's cases and aggregates only messages the caller can read.
-- Generic UI reads must enforce support.read and return the exact visible IDs.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(91);

-- Allow only the test login to switch roles inside this rolled-back transaction.
GRANT ui_rpc_executor TO postgres WITH INHERIT FALSE, SET TRUE;

CREATE FUNCTION pg_temp.dew_claims(p_sub uuid, p_role text)
RETURNS void LANGUAGE plpgsql AS $claims$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_sub::text, ''), true);
  PERFORM set_config('request.jwt.claim.role', p_role, true);
  PERFORM set_config('request.jwt.claims',
    jsonb_strip_nulls(jsonb_build_object('sub', p_sub, 'role', p_role))::text, true);
END;
$claims$;

CREATE FUNCTION pg_temp.test_domain_events_write_access_by_role_v1()
RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other_org uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_other_client uuid := gen_random_uuid();
  v_other_org_client uuid := gen_random_uuid();
  v_sender uuid := gen_random_uuid();
  v_sibling_sender uuid := gen_random_uuid();
  v_case uuid := gen_random_uuid();
  v_sibling_case uuid := gen_random_uuid();
  u_sender uuid := gen_random_uuid();
  u_sibling_sender uuid := gen_random_uuid();
  u_client uuid := gen_random_uuid();
  u_other_client uuid := gen_random_uuid();
  u_other_org_client uuid := gen_random_uuid();
  u_operator uuid := gen_random_uuid();
  u_other_org_operator uuid := gen_random_uuid();
  u_platform uuid := gen_random_uuid();
  u_customer uuid := gen_random_uuid();
  v_case_ids uuid[];
  v_service_event uuid;
  v_api_view boolean;
  v_role record;
  v_resource record;
  v_stmt record;
  v_seen text[];
  v_count bigint;
  v_messages jsonb;
  v_directory jsonb;
  v_direct uuid[];
  v_generic uuid[];
  v_items jsonb;
  v_state text;
  v_rows_before jsonb;
  v_rows_after jsonb;
BEGIN
  v_case_ids := ARRAY[v_case, v_sibling_case];
  v_api_view := to_regclass('api.domain_events') IS NOT NULL;

  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'Domain events access tenant', 'dew-' || v_org),
    (v_other_org, 'Domain events access other tenant', 'dew-' || v_other_org);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Domain events access client', 'dew-' || v_client, 'active'),
    (v_other_client, v_org, 'Domain events access other client', 'dew-' || v_other_client, 'active'),
    (v_other_org_client, v_other_org, 'Domain events access other tenant client', 'dew-' || v_other_org_client, 'active');
  INSERT INTO public.senders (id, client_id, name, status) VALUES
    (v_sender, v_client, 'Domain events access sender', 'active'),
    (v_sibling_sender, v_client, 'Domain events access sibling sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (u_sender, v_org, u_sender || '@example.test', 'Owning sender', 'sender_user', 'active', 'sender', v_sender),
    (u_sibling_sender, v_org, u_sibling_sender || '@example.test', 'Sibling sender', 'sender_user', 'active', 'sender', v_sibling_sender),
    (u_client, v_org, u_client || '@example.test', 'Owning client', 'client_admin', 'active', 'client', v_client),
    (u_other_client, v_org, u_other_client || '@example.test', 'Other client', 'client_admin', 'active', 'client', v_other_client),
    (u_other_org_client, v_other_org, u_other_org_client || '@example.test', 'Other tenant client', 'client_admin', 'active', 'client', v_other_org_client),
    (u_operator, v_org, u_operator || '@example.test', 'Operator', 'ops_admin', 'active', 'tenant', NULL),
    (u_other_org_operator, v_other_org, u_other_org_operator || '@example.test', 'Other tenant operator', 'ops_admin', 'active', 'tenant', NULL),
    (u_platform, v_other_org, u_platform || '@example.test', 'Platform user', 'super_admin', 'active', 'platform', NULL);

  INSERT INTO public.support_cases (id, organization_id, client_id, sender_id, status, priority, subject) VALUES
    (v_case, v_org, v_client, v_sender, 'open', 'medium', 'case1'),
    (v_sibling_case, v_org, v_client, v_sibling_sender, 'open', 'medium', 'case2');
  -- A later internal message makes a leaked last_message_at distinguishable.
  INSERT INTO public.support_messages (support_case_id, organization_id, direction, channel, actor_user_id, body, created_at) VALUES
    (v_case, v_org, 'inbound', 'in_app', u_sender, 'case1-inbound', now() - interval '1 hour'),
    (v_case, v_org, 'internal', 'internal', u_operator, 'case1-internal', now() + interval '1 minute'),
    (v_sibling_case, v_org, 'inbound', 'in_app', u_sibling_sender, 'case2-inbound', now() - interval '2 hours');

  -- Privileges and policies.
  RETURN NEXT ok(NOT has_table_privilege('anon', 'public.domain_events', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
    'anon holds no write privilege on domain_events');
  RETURN NEXT ok(NOT has_table_privilege('authenticated', 'public.domain_events', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
    'authenticated holds no write privilege on domain_events');
  RETURN NEXT ok(has_table_privilege('authenticated', 'public.domain_events', 'SELECT'),
    'authenticated keeps SELECT on domain_events for request history');
  RETURN NEXT is(
    (SELECT with_check FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'domain_events'
        AND policyname = 'domain_events_authenticated_insert'),
    'false',
    'domain_events_authenticated_insert admits no row');
  RETURN NEXT ok(
    NOT EXISTS (
      SELECT 1 FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'domain_events'
         AND cmd <> 'SELECT' AND policyname <> 'domain_events_authenticated_insert'
         AND ('authenticated' = ANY (roles) OR 'anon' = ANY (roles) OR 'public' = ANY (roles))
    ),
    'no other domain_events write policy applies to client roles');
  RETURN NEXT ok(NOT has_function_privilege('anon', 'public.enqueue_domain_event(uuid,text,text,uuid,jsonb,uuid)', 'EXECUTE'),
    'anon cannot execute enqueue_domain_event');
  RETURN NEXT ok(NOT has_function_privilege('authenticated', 'public.enqueue_domain_event(uuid,text,text,uuid,jsonb,uuid)', 'EXECUTE'),
    'authenticated cannot execute enqueue_domain_event');
  RETURN NEXT ok(has_function_privilege('service_role', 'public.enqueue_domain_event(uuid,text,text,uuid,jsonb,uuid)', 'EXECUTE'),
    'service_role can execute enqueue_domain_event');
  RETURN NEXT ok(
    COALESCE(NOT has_table_privilege('authenticated', to_regclass('api.domain_events')::oid, 'INSERT, UPDATE, DELETE'), true),
    'authenticated holds no write privilege on the api.domain_events contract view');
  RETURN NEXT ok(NOT has_table_privilege('authenticated', 'public.support_case_events', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
    'authenticated holds only SELECT on support_case_events');
  RETURN NEXT ok(NOT has_table_privilege('authenticated', 'public.support_messages', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
    'authenticated holds only SELECT on support_messages');
  RETURN NEXT ok(NOT has_table_privilege('authenticated', 'public.support_cases', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
    'authenticated holds only SELECT on support_cases');
  RETURN NEXT ok(
    (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname IN ('v_support_case_directory', 'v_support_case_summary')
        AND c.reloptions @> ARRAY['security_invoker=true']) = 2,
    'v_support_case_directory and v_support_case_summary run with the caller''s row access');
  RETURN NEXT ok(NOT has_table_privilege('anon', 'public.v_support_case_directory', 'SELECT'),
    'anon has no SELECT on v_support_case_directory');

  -- Positive controls: service_role and definer RPCs still enqueue.
  PERFORM pg_temp.dew_claims(NULL, 'service_role');
  SET LOCAL ROLE service_role;
  v_service_event := public.enqueue_domain_event(v_org, 'pgtap.domain_events_service_enqueue', 'support_case', gen_random_uuid(), '{}'::jsonb, NULL);
  SET LOCAL ROLE postgres;
  RETURN NEXT ok(
    EXISTS (SELECT 1 FROM public.domain_events WHERE id = v_service_event AND organization_id = v_org AND status = 'pending'),
    'service_role enqueues a pending domain event');

  PERFORM pg_temp.dew_claims(u_operator, 'authenticated');
  SET LOCAL ROLE authenticated;
  PERFORM public.send_support_message_v1(jsonb_build_object(
    'support_case_id', v_case, 'direction', 'outbound', 'channel', 'email', 'body', 'case1-outbound'));
  PERFORM public.send_support_message_v1(jsonb_build_object(
    'support_case_id', v_case, 'direction', 'internal', 'channel', 'internal', 'body', 'case1-internal-sent'));
  SET LOCAL ROLE postgres;
  RETURN NEXT is(
    (SELECT count(*) FROM public.domain_events
      WHERE resource_id = v_case AND event_type = 'support_case.message_sent'),
    2::bigint,
    'send_support_message_v1 called by a tenant operator still enqueues its domain events');
  RETURN NEXT ok(
    (SELECT count(*) FILTER (WHERE payload ? 'direction' AND NOT (payload ?| ARRAY['client_id', 'sender_id']))
       FROM public.domain_events
      WHERE resource_id = v_case AND event_type = 'support_case.message_sent') = 2,
    'support message domain events carry the direction and no client or sender key');

  FOR v_role IN
    SELECT * FROM (VALUES
      ('operator of the owning tenant', u_operator, 2::bigint),
      ('client owning the case', u_client, 0::bigint),
      ('sender owning the case', u_sender, 0::bigint),
      ('customer without an app profile', u_customer, 0::bigint),
      ('operator of another tenant', u_other_org_operator, 0::bigint)
    ) AS roles(label, user_id, expected)
  LOOP
    PERFORM pg_temp.dew_claims(v_role.user_id, 'authenticated');
    SET LOCAL ROLE authenticated;
    SELECT count(*) INTO v_count FROM public.domain_events
     WHERE resource_id = v_case AND event_type = 'support_case.message_sent';
    SET LOCAL ROLE postgres;
    RETURN NEXT is(v_count, v_role.expected, 'support message domain events visible to the ' || v_role.label);
  END LOOP;

  -- Writes are refused for every client role.
  SELECT COALESCE(jsonb_agg(to_jsonb(d) ORDER BY d.id), '[]'::jsonb) INTO v_rows_before
    FROM public.domain_events d WHERE d.organization_id = v_org;
  FOR v_role IN
    SELECT * FROM (VALUES
      ('anon', NULL::uuid, 'anon'),
      ('client_admin', u_client, 'authenticated'),
      ('sender_user', u_sender, 'authenticated'),
      ('customer without an app profile', u_customer, 'authenticated'),
      ('tenant operator', u_operator, 'authenticated')
    ) AS roles(label, user_id, db_role)
  LOOP
    PERFORM pg_temp.dew_claims(v_role.user_id, v_role.db_role);
    EXECUTE format('SET LOCAL ROLE %I', v_role.db_role);
    FOR v_stmt IN
      SELECT * FROM (VALUES
        ('insert into', format($sql$INSERT INTO public.domain_events (organization_id, event_type, payload)
                                   VALUES (%L, 'pgtap.denied', '{}'::jsonb)$sql$, v_org)),
        ('update', format($sql$UPDATE public.domain_events SET status = 'skipped' WHERE organization_id = %L$sql$, v_org)),
        ('delete from', format($sql$DELETE FROM public.domain_events WHERE organization_id = %L$sql$, v_org)),
        ('enqueue through', format($sql$SELECT public.enqueue_domain_event(%L, 'pgtap.denied', NULL, NULL, '{}'::jsonb, NULL)$sql$, v_org))
      ) AS stmts(label, sql)
    LOOP
      RETURN NEXT throws_ok(v_stmt.sql, '42501', NULL,
        v_role.label || ' cannot ' || v_stmt.label || ' domain_events');
    END LOOP;
    BEGIN
      EXECUTE format($sql$INSERT INTO api.domain_events (organization_id, event_type, payload)
                          VALUES (%L, 'pgtap.denied', '{}'::jsonb)$sql$, v_org);
      v_state := '00000';
    EXCEPTION WHEN OTHERS THEN
      v_state := SQLSTATE;
    END;
    SET LOCAL ROLE postgres;
    RETURN NEXT ok(CASE WHEN v_api_view THEN v_state = '42501' ELSE true END,
      v_role.label || ' cannot insert through the api.domain_events contract view');
  END LOOP;
  SELECT COALESCE(jsonb_agg(to_jsonb(d) ORDER BY d.id), '[]'::jsonb) INTO v_rows_after
    FROM public.domain_events d WHERE d.organization_id = v_org;
  RETURN NEXT is(v_rows_after, v_rows_before, 'refused writes left the tenant''s domain events unchanged');

  -- v_support_case_directory per role.
  FOR v_role IN
    SELECT * FROM (VALUES
      ('sender owning the case', u_sender, ARRAY['case1']),
      ('sibling sender of the same client', u_sibling_sender, ARRAY['case2']),
      ('client owning the cases', u_client, ARRAY['case1', 'case2']),
      ('client of another client', u_other_client, ARRAY[]::text[]),
      ('client of another tenant', u_other_org_client, ARRAY[]::text[]),
      ('customer without an app profile', u_customer, ARRAY[]::text[]),
      ('operator of another tenant', u_other_org_operator, ARRAY[]::text[]),
      ('operator of the owning tenant', u_operator, ARRAY['case1', 'case2']),
      ('platform user', u_platform, ARRAY['case1', 'case2'])
    ) AS roles(label, user_id, expected)
  LOOP
    PERFORM pg_temp.dew_claims(v_role.user_id, 'authenticated');
    SET LOCAL ROLE authenticated;
    -- The invoker view joins users, which authenticated cannot read.
    RETURN NEXT throws_ok('SELECT count(*) FROM public.v_support_case_directory', '42501', NULL,
      'direct directory read denied for the ' || v_role.label);
    SELECT COALESCE(jsonb_object_agg(m.support_case_id, jsonb_build_array(m.n, m.latest)), '{}')
      INTO v_messages
      FROM (
        SELECT support_case_id, count(*) AS n, max(created_at) AS latest
          FROM public.support_messages WHERE support_case_id = ANY (v_case_ids)
         GROUP BY support_case_id
      ) m;

    SET LOCAL ROLE ui_rpc_executor;
    SELECT COALESCE(array_agg(d.subject ORDER BY d.subject), ARRAY[]::text[]),
           COALESCE(jsonb_object_agg(d.id, jsonb_build_array(d.message_count, d.last_message_at)), '{}')
      INTO v_seen, v_directory
      FROM public.v_support_case_directory d WHERE d.id = ANY (v_case_ids);
    SET LOCAL ROLE postgres;
    RETURN NEXT is(v_seen, v_role.expected, 'UI executor directory cases visible to the ' || v_role.label);
    RETURN NEXT is(v_directory, v_messages, 'UI executor directory counts and latest times match direct messages for the '
      || v_role.label);
  END LOOP;

  -- Call the real RPC as authenticated. Clients and senders read their own cases, without internal messages.
  FOR v_role IN
    SELECT * FROM (VALUES
      ('customer without an app profile', u_customer, false, 0, 0),
      ('sender owning the case', u_sender, true, 1, 1),
      ('sibling sender of the same client', u_sibling_sender, true, 1, 0),
      ('client owning the cases', u_client, true, 2, 1),
      ('client of another client', u_other_client, true, 0, 0),
      ('client of another tenant', u_other_org_client, true, 0, 0),
      ('operator of another tenant', u_other_org_operator, true, 0, 0),
      ('operator of the owning tenant', u_operator, true, 2, 2)
    ) AS roles(label, user_id, can_list, cases, events)
  LOOP
    FOR v_resource IN
      SELECT * FROM (VALUES
        ('support_case_directory', '{}'::jsonb),
        ('support_case_events', jsonb_build_object('support_case_id', v_case))
      ) AS resources(resource_key, filters)
    LOOP
      PERFORM pg_temp.dew_claims(v_role.user_id, 'authenticated');
      SET LOCAL ROLE authenticated;
      IF NOT v_role.can_list THEN
        RETURN NEXT throws_ok(format('SELECT public.ui_list_resource_v1(%L, %L::jsonb, 100, 0, NULL::jsonb)',
          v_resource.resource_key, v_resource.filters), '42501', NULL,
          v_resource.resource_key || ' generic read denied for the ' || v_role.label);
        SET LOCAL ROLE postgres;
        CONTINUE;
      END IF;

      IF v_resource.resource_key = 'support_case_directory' THEN
        SELECT ARRAY(SELECT id FROM public.support_cases ORDER BY id) INTO v_direct;
      ELSE
        SELECT ARRAY(SELECT id FROM public.support_case_events WHERE support_case_id = v_case ORDER BY id) INTO v_direct;
      END IF;
      v_items := public.ui_list_resource_v1(v_resource.resource_key, v_resource.filters, 100, 0, NULL::jsonb)->'items';
      SELECT ARRAY(SELECT (item->>'id')::uuid FROM jsonb_array_elements(v_items) item ORDER BY 1) INTO v_generic;
      SET LOCAL ROLE postgres;
      RETURN NEXT ok(v_items IS NOT NULL AND v_generic = v_direct
        AND cardinality(v_generic) = CASE v_resource.resource_key WHEN 'support_case_directory' THEN v_role.cases ELSE v_role.events END,
        v_resource.resource_key || ' generic read returns exactly the visible IDs for the ' || v_role.label);
    END LOOP;
  END LOOP;
END;
$test$;

SELECT * FROM pg_temp.test_domain_events_write_access_by_role_v1();
SELECT * FROM finish();
ROLLBACK;
