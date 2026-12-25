-- pgTAP: support case create and write scope per role.
-- create_support_case_v1 links a shipment or recipient only when it is in the
-- case's organization and, for client and sender callers, readable by the
-- caller. An idempotency key used by a case outside the caller's scope is
-- denied instead of returning that case. Sender callers cannot write on
-- another sender's case of the same client, or on a case with no sender.
-- Linking also needs the shipments or recipients read capability. An empty
-- resource id means no link. The same idempotency key in another organization
-- creates a separate case. Operators of another tenant and users without an
-- app profile are denied; platform users are allowed. A client's own message
-- is inbound: an outbound one reads as a staff reply and is denied.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(50);

CREATE FUNCTION pg_temp.scc_act(p_user uuid)
RETURNS void LANGUAGE plpgsql AS $act$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
END;
$act$;

CREATE FUNCTION pg_temp.scc_call(p_fn text, p_args jsonb)
RETURNS text LANGUAGE sql AS $call$
  SELECT format('SELECT public.%I(%L::jsonb)', p_fn, p_args);
$call$;

CREATE FUNCTION pg_temp.test_support_case_create_scope_by_role_v1()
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
  v_no_sender_case uuid := gen_random_uuid();
  v_other_client_case uuid := gen_random_uuid();
  v_rec_own uuid := gen_random_uuid();
  v_rec_sibling uuid := gen_random_uuid();
  v_rec_other_client uuid := gen_random_uuid();
  v_rec_other_org uuid := gen_random_uuid();
  v_ship_own uuid := gen_random_uuid();
  v_ship_sibling uuid := gen_random_uuid();
  v_ship_other_client uuid := gen_random_uuid();
  v_ship_other_org uuid := gen_random_uuid();
  u_operator uuid := gen_random_uuid();
  u_client uuid := gen_random_uuid();
  u_sender uuid := gen_random_uuid();
  u_other_org_operator uuid := gen_random_uuid();
  u_platform uuid := gen_random_uuid();
  u_customer uuid := gen_random_uuid();
  u_billing uuid := gen_random_uuid();
  v_key_other_client text := 'scc-other-client-' || gen_random_uuid();
  v_key_no_sender text := 'scc-no-sender-' || gen_random_uuid();
  v_key_client text := 'scc-client-' || gen_random_uuid();
  v_key_sender text := 'scc-sender-' || gen_random_uuid();
  v_key_sibling text := 'scc-sibling-' || gen_random_uuid();
  v_role text := 'pgtap_scc_' || replace(gen_random_uuid()::text, '-', '');
  v_policy jsonb;
  v_schema int;
  v_first jsonb;
  v_retry jsonb;
  v_other_org_case jsonb;
  v_result jsonb;
  v_seen text[];
BEGIN
  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'Support create scope tenant', 'scc-' || v_org),
    (v_other_org, 'Support create scope other tenant', 'scc-' || v_other_org);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Support create scope client', 'scc-' || v_client, 'active'),
    (v_other_client, v_org, 'Support create scope other client', 'scc-' || v_other_client, 'active'),
    (v_other_org_client, v_other_org, 'Support create scope other tenant client', 'scc-' || v_other_org_client, 'active');
  INSERT INTO public.senders (id, client_id, name, status) VALUES
    (v_sender, v_client, 'Support create scope sender', 'active'),
    (v_sibling_sender, v_client, 'Support create scope sibling sender', 'active'),
    (v_other_client_sender, v_other_client, 'Support create scope other client sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (u_operator, v_org, u_operator || '@example.test', 'Operator', 'ops_admin', 'active', 'tenant', NULL),
    (u_client, v_org, u_client || '@example.test', 'Client writer', 'client_admin', 'active', 'client', v_client),
    (u_sender, v_org, u_sender || '@example.test', 'Sender writer', 'sender_user', 'active', 'sender', v_sender),
    (u_other_org_operator, v_other_org, u_other_org_operator || '@example.test', 'Other tenant operator', 'ops_admin', 'active', 'tenant', NULL),
    (u_platform, v_other_org, u_platform || '@example.test', 'Platform user', 'super_admin', 'active', 'platform', NULL),
    (u_billing, v_org, u_billing || '@example.test', 'Billing viewer with support write', 'billing_viewer', 'active', 'tenant', NULL);

  INSERT INTO public.recipients (id, organization_id, client_id, name, phone_number) VALUES
    (v_rec_own, v_org, v_client, 'Own recipient', '+966500000101'),
    (v_rec_sibling, v_org, v_client, 'Sibling recipient', '+966500000102'),
    (v_rec_other_client, v_org, v_other_client, 'Other client recipient', '+966500000103'),
    (v_rec_other_org, v_other_org, v_other_org_client, 'Other tenant recipient', '+966500000104');
  INSERT INTO public.shipments (id, organization_id, client_id, sender_id, recipient_id, service_type, tracking_number, status) VALUES
    (v_ship_own, v_org, v_client, v_sender, v_rec_own, 'delivery', 'SCC' || upper(left(v_ship_own::text, 8)), 'pending'),
    (v_ship_sibling, v_org, v_client, v_sibling_sender, v_rec_sibling, 'delivery', 'SCC' || upper(left(v_ship_sibling::text, 8)), 'pending'),
    (v_ship_other_client, v_org, v_other_client, v_other_client_sender, v_rec_other_client, 'delivery', 'SCC' || upper(left(v_ship_other_client::text, 8)), 'pending'),
    (v_ship_other_org, v_other_org, v_other_org_client, NULL, NULL, 'delivery', 'SCC' || upper(left(v_ship_other_org::text, 8)), 'pending');

  INSERT INTO public.support_cases (id, organization_id, client_id, sender_id, status, priority, idempotency_key) VALUES
    (v_case, v_org, v_client, v_sender, 'open', 'medium', NULL),
    (v_sibling_case, v_org, v_client, v_sibling_sender, 'open', 'medium', v_key_sibling),
    (v_no_sender_case, v_org, v_client, NULL, 'open', 'medium', v_key_no_sender),
    (v_other_client_case, v_org, v_other_client, v_other_client_sender, 'open', 'medium', v_key_other_client);

  -- Configuration grants support.write to the client and sender users.
  SELECT policy INTO STRICT v_policy FROM public.resolve_access_control_policy_v1('tenant', v_org, FALSE);
  SELECT version INTO STRICT v_schema FROM public.schema_registry
   WHERE category = 'access_control_policy' AND is_active ORDER BY version DESC LIMIT 1;
  v_policy := jsonb_set(v_policy, '{roles}', COALESCE(v_policy->'roles', '[]'::jsonb) || jsonb_build_array(
    jsonb_build_object('key', v_role, 'capability_keys', jsonb_build_array('support.write'))));
  -- A user assignment replaces default roles. Preserve the resource reads under test.
  v_policy := jsonb_set(v_policy, '{assignments}', COALESCE(v_policy->'assignments', '{}'::jsonb) || jsonb_build_object(
    'user_id', COALESCE(v_policy#>'{assignments,user_id}', '{}'::jsonb) || jsonb_build_object(
      u_client::text, public.resolve_role_keys_v1(v_policy, u_client, 'client_admin') || ARRAY[v_role],
      u_sender::text, public.resolve_role_keys_v1(v_policy, u_sender, 'sender_user') || ARRAY[v_role],
      u_billing::text, jsonb_build_array(v_role))));
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'tenant', v_org, v_policy, v_schema, 'Rollback-only support write grant');
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'client', v_client, v_policy, v_schema, 'Rollback-only support write grant');
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'sender', v_sender, v_policy, v_schema, 'Rollback-only support write grant');
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'access_control_policy:%';
  SET CONSTRAINTS ALL IMMEDIATE;

  -- Client caller.
  PERFORM pg_temp.scc_act(u_client);
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(public.user_has_capability_v1('support.write', 'client', v_client),
    'configuration grants support.write to the client user');
  RETURN NEXT lives_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'resource_type', 'shipment', 'resource_id', v_ship_own)),
    'client links a case to its own shipment');
  RETURN NEXT lives_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'resource_type', 'shipment', 'resource_id', v_ship_sibling)),
    'client links a case to a shipment of another of its senders');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'resource_type', 'shipment', 'resource_id', v_ship_other_client)),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'client cannot link a case to another client''s shipment');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'resource_type', 'shipment', 'resource_id', v_ship_other_org)),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'client cannot link a case to another tenant''s shipment');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'resource_type', 'shipment', 'resource_id', gen_random_uuid())),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'client cannot link a case to a shipment that does not exist');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'sender_id', v_sender, 'resource_type', 'shipment', 'resource_id', v_ship_sibling)),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'client cannot link a sender''s case to another sender''s shipment');
  RETURN NEXT lives_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'resource_type', 'recipient', 'resource_id', v_rec_own)),
    'client links a case to its own recipient');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'resource_type', '  ', 'resource_id', v_rec_own)),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'client cannot link a readable recipient with a blank resource type');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'resource_type', 'recipient', 'resource_id', v_rec_other_client)),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'client cannot link a case to another client''s recipient');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'resource_type', 'recipient', 'resource_id', v_rec_other_org)),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'client cannot link a case to another tenant''s recipient');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'resource_type', 'route', 'resource_id', gen_random_uuid())),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'client cannot link a case to another resource kind');
  v_first := public.create_support_case_v1(jsonb_build_object(
    'client_id', v_client, 'subject', 'client-idempotent', 'idempotency_key', v_key_client));
  v_retry := public.create_support_case_v1(jsonb_build_object(
    'client_id', v_client, 'subject', 'client-idempotent', 'idempotency_key', v_key_client));
  RETURN NEXT is(v_retry->>'support_case_id', v_first->>'support_case_id',
    'client retry with its own idempotency key returns its case');
  RETURN NEXT ok(COALESCE((v_retry->>'already_processed')::boolean, false),
    'client retry with its own idempotency key is marked already processed');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'idempotency_key', v_key_other_client)),
    '42501', 'create_support_case_v1: support_case_scope_denied',
    'client cannot reuse another client''s idempotency key');
  RETURN NEXT throws_ok(pg_temp.scc_call('send_support_message_v1', jsonb_build_object(
      'support_case_id', v_case, 'direction', 'outbound', 'channel', 'email', 'body', 'client-outbound')),
    '42501', 'send_support_message_v1: support_message_type_denied',
    'client cannot write a message that reads as a staff reply on its own case');
  SET LOCAL ROLE postgres;

  -- Sender caller.
  PERFORM pg_temp.scc_act(u_sender);
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(public.user_has_capability_v1('support.write', 'sender', v_sender),
    'configuration grants support.write to the sender user');
  RETURN NEXT lives_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'sender_id', v_sender, 'resource_type', 'shipment', 'resource_id', v_ship_own)),
    'sender links a case to its own shipment');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'sender_id', v_sender, 'resource_type', 'shipment', 'resource_id', v_ship_sibling)),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'sender cannot link a case to another sender''s shipment');
  RETURN NEXT lives_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'sender_id', v_sender, 'resource_type', 'recipient', 'resource_id', v_rec_own)),
    'sender links a case to a recipient of its own shipment');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'sender_id', v_sender, 'resource_type', 'recipient', 'resource_id', v_rec_sibling)),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'sender cannot link a case to a recipient of another sender');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'sender_id', v_sender, 'idempotency_key', v_key_no_sender)),
    '42501', 'create_support_case_v1: support_case_scope_denied',
    'sender cannot reuse the idempotency key of its client''s case');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'sender_id', v_sender, 'idempotency_key', v_key_sibling)),
    '42501', 'create_support_case_v1: support_case_scope_denied',
    'sender cannot reuse a sibling sender''s idempotency key');
  v_result := public.create_support_case_v1(jsonb_build_object(
    'client_id', v_client, 'sender_id', v_sender, 'subject', 'sender-idempotent', 'idempotency_key', v_key_sender));
  RETURN NEXT is(
    public.create_support_case_v1(jsonb_build_object(
      'client_id', v_client, 'sender_id', v_sender, 'subject', 'sender-idempotent', 'idempotency_key', v_key_sender))->>'support_case_id',
    v_result->>'support_case_id',
    'sender retry with its own idempotency key returns its case');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'sender_id', v_sender, 'resource_type', 'route', 'resource_id', gen_random_uuid())),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'sender cannot link a case to another resource kind');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'sender_id', v_sender, 'resource_id', v_ship_own)),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'sender cannot link a resource id with no type');
  RETURN NEXT throws_ok(pg_temp.scc_call('send_support_message_v1', jsonb_build_object(
      'support_case_id', v_sibling_case, 'direction', 'inbound', 'channel', 'in_app', 'body', 'sender-sibling-case')),
    '42501', 'send_support_message_v1: support_case_scope_denied',
    'sender cannot write on another sender''s case of the same client');
  RETURN NEXT throws_ok(pg_temp.scc_call('send_support_message_v1', jsonb_build_object(
      'support_case_id', v_no_sender_case, 'direction', 'inbound', 'channel', 'in_app', 'body', 'sender-no-sender-case')),
    '42501', 'send_support_message_v1: support_case_scope_denied',
    'sender cannot write on its client''s case with no sender');
  SET LOCAL ROLE postgres;

  -- Operator of the owning tenant.
  PERFORM pg_temp.scc_act(u_operator);
  SET LOCAL ROLE authenticated;
  RETURN NEXT lives_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_other_client, 'resource_type', 'shipment', 'resource_id', v_ship_other_client)),
    'operator links a case to any shipment of its tenant');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'resource_type', 'shipment', 'resource_id', v_ship_other_org)),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'operator cannot link a case to another tenant''s shipment');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'resource_type', 'recipient', 'resource_id', gen_random_uuid())),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'operator cannot link a case to a recipient that does not exist');
  RETURN NEXT lives_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'resource_type', 'route', 'resource_id', gen_random_uuid())),
    'operator still links a case to another resource kind');
  RETURN NEXT is(
    public.create_support_case_v1(jsonb_build_object(
      'client_id', v_other_client, 'idempotency_key', v_key_other_client))->>'support_case_id',
    v_other_client_case::text,
    'operator retry with a tenant idempotency key returns that case');
  v_result := public.create_support_case_v1(jsonb_build_object(
    'client_id', v_client, 'subject', 'console-new-case', 'priority', 'medium', 'channel', 'email', 'sla_minutes', 60));
  RETURN NEXT ok(
    EXISTS (SELECT 1 FROM public.support_cases sc
             WHERE sc.id = (v_result->>'support_case_id')::uuid
               AND sc.resource_type IS NULL AND sc.resource_id IS NULL),
    'operator creates a case with the Console V2 payload and no resource link');
  v_result := public.create_support_case_v1(jsonb_build_object(
    'client_id', v_client, 'resource_type', 'shipment', 'resource_id', ''));
  RETURN NEXT ok(
    EXISTS (SELECT 1 FROM public.support_cases sc
             WHERE sc.id = (v_result->>'support_case_id')::uuid
               AND sc.resource_type IS NULL AND sc.resource_id IS NULL),
    'operator with an empty resource id creates a case with no link');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'resource_type', 'shipment', 'resource_id', 'not-a-uuid')),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'operator cannot link a malformed resource id');
  SET LOCAL ROLE postgres;

  -- Tenant user with support.write but no shipments or recipients read.
  PERFORM pg_temp.scc_act(u_billing);
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(
    public.user_has_capability_v1('support.write')
    AND NOT public.user_has_resource_capability_v1('shipments', 'read')
    AND NOT public.user_has_resource_capability_v1('recipients', 'read'),
    'billing viewer holds support.write but not shipments or recipients read');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'resource_type', 'shipment', 'resource_id', v_ship_own)),
    '42501', 'create_support_case_v1: support_case_resource_denied',
    'user without shipments read cannot link a shipment');
  RETURN NEXT lives_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'subject', 'billing-no-link')),
    'user without shipments read still creates a case with no link');
  SET LOCAL ROLE postgres;

  -- Operator of another tenant.
  PERFORM pg_temp.scc_act(u_other_org_operator);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(pg_temp.scc_call('send_support_message_v1', jsonb_build_object(
      'support_case_id', v_case, 'direction', 'outbound', 'channel', 'email', 'body', 'other-tenant-outbound')),
    '42501', NULL,
    'operator of another tenant cannot write on the case');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'organization_id', v_org, 'client_id', v_client, 'subject', 'other-tenant-create')),
    '42501', NULL,
    'operator of another tenant cannot create a case in the tenant');
  v_other_org_case := public.create_support_case_v1(jsonb_build_object(
    'client_id', v_other_org_client, 'subject', 'other-tenant-same-key', 'idempotency_key', v_key_client));
  RETURN NEXT ok(
    v_other_org_case->>'support_case_id' IS DISTINCT FROM v_first->>'support_case_id'
    AND NOT COALESCE((v_other_org_case->>'already_processed')::boolean, false)
    AND EXISTS (SELECT 1 FROM public.support_cases sc
                 WHERE sc.id = (v_other_org_case->>'support_case_id')::uuid AND sc.organization_id = v_other_org),
    'the same idempotency key in another tenant creates a separate case');
  SET LOCAL ROLE postgres;

  -- Platform user.
  PERFORM pg_temp.scc_act(u_platform);
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(public.user_has_capability_v1('support.write'),
    'platform user holds support.write');
  RETURN NEXT lives_ok(pg_temp.scc_call('send_support_message_v1', jsonb_build_object(
      'support_case_id', v_case, 'direction', 'outbound', 'channel', 'email', 'body', 'platform-outbound')),
    'platform user writes on a tenant case');
  v_result := public.create_support_case_v1(jsonb_build_object(
    'organization_id', v_org, 'client_id', v_client, 'resource_type', 'shipment', 'resource_id', v_ship_own));
  RETURN NEXT ok(
    EXISTS (SELECT 1 FROM public.support_cases sc
             WHERE sc.id = (v_result->>'support_case_id')::uuid
               AND sc.organization_id = v_org AND sc.resource_type = 'shipment' AND sc.resource_id = v_ship_own),
    'platform user creates a tenant case linked to a tenant shipment');
  SET LOCAL ROLE postgres;

  -- User without an app profile.
  PERFORM pg_temp.scc_act(u_customer);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(pg_temp.scc_call('send_support_message_v1', jsonb_build_object(
      'support_case_id', v_case, 'direction', 'inbound', 'channel', 'in_app', 'body', 'customer-inbound')),
    '42501', NULL,
    'user without an app profile cannot write a message');
  RETURN NEXT throws_ok(pg_temp.scc_call('create_support_case_v1', jsonb_build_object(
      'client_id', v_client, 'subject', 'customer-created')),
    '42501', NULL,
    'user without an app profile cannot create a case');
  SET LOCAL ROLE postgres;

  SELECT COALESCE(array_agg(sm.body ORDER BY sm.body), ARRAY[]::text[]) INTO v_seen
    FROM public.support_messages sm
   WHERE sm.support_case_id IN (v_case, v_sibling_case, v_no_sender_case, v_other_client_case);
  RETURN NEXT is(v_seen, ARRAY['platform-outbound'],
    'only the allowed messages were written');
  RETURN NEXT is(
    (SELECT count(*) FROM public.support_cases
      WHERE resource_id IN (v_ship_other_client, v_ship_other_org, v_rec_other_client)
        AND client_id IS DISTINCT FROM v_other_client),
    0::bigint,
    'no case outside the resource''s client links to it');
  RETURN NEXT is(
    (SELECT count(*) FROM public.support_cases WHERE organization_id = v_org AND idempotency_key = v_key_client),
    1::bigint,
    'the client idempotency key created exactly one case');
END;
$test$;

SELECT * FROM pg_temp.test_support_case_create_scope_by_role_v1();
SELECT * FROM finish();
ROLLBACK;
