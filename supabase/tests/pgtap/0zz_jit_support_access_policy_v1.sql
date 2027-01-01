BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT no_plan();

SELECT ok(to_regclass('public.tenant_support_access_requests') IS NOT NULL, 'JIT request ledger exists');
SELECT ok(to_regclass('public.tenant_support_sessions') IS NOT NULL, 'support sessions remain available');
SELECT has_function('public', 'support_access_request_v1', ARRAY['jsonb'], 'request RPC exists');
SELECT has_function('public', 'support_access_approve_v1', ARRAY['uuid'], 'approval RPC exists');
SELECT has_function('public', 'support_access_start_approved_v1', ARRAY['uuid'], 'approved start RPC exists');
SELECT has_function('public', 'support_access_revoke_v1', ARRAY['uuid'], 'tenant revoke RPC exists');
SELECT has_function('public', 'ui_tenant_support_alert_v1', ARRAY[]::text[], 'tenant alert read exists');
SELECT has_function('request_guard', 'support_session_allows_v1', ARRAY['text','text'], 'support request guard exists');
SELECT col_type_is('public', 'tenant_support_sessions', 'requested_resource_scopes', 'jsonb', 'session scopes are JSONB');
SELECT ok(has_table_privilege('authenticated', 'public.tenant_support_access_requests', 'SELECT') IS FALSE, 'request ledger is not directly readable');

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true), set_config('request.jwt.claim.role', 'authenticated', true),
    set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated', 'aal', 'aal2')::text, true);
$$;

CREATE FUNCTION pg_temp.test_support_access() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  home uuid := gen_random_uuid();
  acme uuid := gen_random_uuid();
  other uuid := gen_random_uuid();
  staff uuid := gen_random_uuid();
  staff2 uuid := gen_random_uuid();
  admin uuid := gen_random_uuid();
  driver uuid := gen_random_uuid();
  other_admin uuid := gen_random_uuid();
  args jsonb := jsonb_build_object('organization_id', acme, 'reason', 'Case 17', 'minutes', 15);
  request_id uuid;
  session jsonb;
  scope jsonb;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES (home, 'Lifecycle Home', 'lc-' || home),
    (acme, 'Lifecycle Acme', 'lc-' || acme), (other, 'Lifecycle Other', 'lc-' || other);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO auth.users (id, email) SELECT id, id || '@example.test' FROM unnest(ARRAY[staff, staff2, admin, driver, other_admin]) AS id;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (staff, home, staff || '@example.test', 'Staff One', 'ops_admin', 'active', 'platform'),
    (staff2, home, staff2 || '@example.test', 'Staff Two', 'ops_admin', 'active', 'platform'),
    (admin, acme, admin || '@example.test', 'Acme Admin', 'ops_admin', 'active', 'tenant'),
    (driver, acme, driver || '@example.test', 'Acme Driver', 'driver', 'active', 'tenant'),
    (other_admin, other, other_admin || '@example.test', 'Other Admin', 'ops_admin', 'active', 'tenant')
  ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, full_name = EXCLUDED.full_name,
    user_type = EXCLUDED.user_type, status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT throws_ok(format('SELECT api.support_access_start_v1(%L)', args), '42501', 'support_access_request_not_approved', 'direct start cannot bypass approval');
  RETURN NEXT throws_ok(format('SELECT api.support_access_request_v1(%L)', args), '22023', 'support_access_ticket_required', 'ticket required');
  args := args || '{"ticket_reference":"T-17"}';
  RETURN NEXT throws_ok(format('SELECT api.support_access_request_v1(%L)', args || jsonb_build_object('ticket_reference', E'\t')),
    '22023', 'support_access_ticket_required', 'a tab is not a ticket');
  RETURN NEXT throws_ok(format('SELECT api.support_access_request_v1(%L)', args || jsonb_build_object('reason', E' \r\n\u00a0')),
    '22023', 'support_access_request_invalid', 'a reason needs more than whitespace');
  FOREACH scope IN ARRAY ARRAY['[]'::jsonb, '["tenant.export"]', '["tenant.closure"]', '["cross_tenant"]', '["unknown"]', '["support.write"]', 'null'] LOOP
    RETURN NEXT throws_ok(format('SELECT api.support_access_request_v1(%L)', args || jsonb_build_object('resource_scopes', scope)),
      '42501', 'support_access_scope_denied', 'scope denied: ' || scope::text);
  END LOOP;
  RETURN NEXT throws_ok(format('SELECT api.support_access_request_v1(%L)', args || '{"allow_changes":true}'::jsonb),
    '42501', 'support_access_scope_denied', 'read scope does not authorize changes');
  request_id := (api.support_access_request_v1(args) ->> 'request_id')::uuid;
  RETURN NEXT throws_ok(format('SELECT api.support_access_approve_v1(%L)', request_id), '42501', 'support_access_request_not_pending', 'no self-approval');
  PERFORM pg_temp.act_as(staff2);
  RETURN NEXT is(api.ui_support_requests_v1(acme) #>> '{0,ticket_reference}', 'T-17', 'reviewer sees the linked ticket');
  PERFORM api.support_access_approve_v1(request_id);
  RETURN NEXT throws_ok(format('SELECT api.support_access_start_approved_v1(%L)', request_id), '42501', 'support_access_request_not_approved', 'approval is bound to requester');
  PERFORM pg_temp.act_as(staff);
  session := api.support_access_start_approved_v1(request_id) -> 'session';
  RETURN NEXT is(session -> 'requested_resource_scopes', '["support.read"]'::jsonb, 'returned session carries its actual scopes');
  RETURN NEXT ok(NOT request_guard.support_session_allows_v1('GET', '/rpc/tenant_export_page_v1'), 'GET cannot export');
  RETURN NEXT ok(NOT request_guard.support_session_allows_v1('PATCH', '/shipments'), 'read scope cannot write');
  RETURN NEXT is(api.ui_tenant_support_alert_v1(), '{"active":false}'::jsonb, 'visiting staff cannot impersonate tenant');
  PERFORM pg_temp.act_as(other_admin);
  RETURN NEXT is(api.ui_tenant_support_alert_v1(), '{"active":false}'::jsonb, 'no alert in a different tenant');
  RETURN NEXT throws_ok(format('SELECT api.support_access_revoke_v1(%L)', acme), '42501', 'support_access_revoke_denied', 'other tenant cannot revoke');
  PERFORM pg_temp.act_as(admin);
  RETURN NEXT is(api.ui_tenant_support_alert_v1() ->> 'staff_name', 'Staff One', 'own tenant sees the operator');
  RETURN NEXT is(api.support_access_revoke_v1(acme) ->> 'sessions_ended', '1', 'revoked immediately');
  RETURN NEXT is(api.ui_tenant_support_alert_v1(), '{"active":false}'::jsonb, 'alert disappears');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT is(public.current_user_org_id(), home, 'tenant access ends immediately');
  RETURN NEXT throws_ok(format('SELECT api.support_access_start_approved_v1(%L)', request_id), '42501', 'support_access_request_not_approved', 'cannot replay revoked approval');
  args := args || '{"allow_changes":true,"resource_scopes":["support.read","support.write"]}'::jsonb;
  request_id := (api.support_access_request_v1(args) ->> 'request_id')::uuid;
  PERFORM pg_temp.act_as(staff2);
  PERFORM api.support_access_approve_v1(request_id);
  PERFORM pg_temp.act_as(staff);
  session := api.support_access_start_v1(args) -> 'session';
  RETURN NEXT is(session -> 'requested_resource_scopes', args -> 'resource_scopes', 'legacy entry point consumes only a matching approval');
  RETURN NEXT ok(request_guard.support_session_allows_v1('PATCH', '/shipments'), 'approved writes work');
  RETURN NEXT ok(NOT request_guard.support_session_allows_v1('POST', '/rpc/tenant_lifecycle_change_v1'), 'write scope cannot close tenants');
  RETURN NEXT ok(NOT request_guard.support_session_allows_v1('GET', '/rpc/tenant_export_page_v1'), 'write scope cannot export');
  RETURN NEXT ok(NOT request_guard.support_session_allows_v1('POST', '/rpc/cross_tenant'), 'write scope cannot cross tenants');
  PERFORM api.support_access_end_v1((session ->> 'id')::uuid);
  RETURN NEXT throws_ok(format('SELECT api.support_access_start_v1(%L)', args), '42501', 'support_access_request_not_approved', 'ending a visit does not restore approval');
  RESET ROLE;
  RETURN NEXT throws_ok(format('UPDATE public.tenant_support_access_requests SET status = ''bogus'' WHERE id = %L', request_id),
    '23514', NULL, 'ledger enforces its status lookup');
  RETURN NEXT throws_ok(format('UPDATE public.tenant_support_access_requests SET ticket_reference = %L WHERE id = %L', E'\t', request_id),
    '23514', NULL, 'ledger rejects blank tickets');
  RETURN NEXT throws_ok(format('UPDATE public.tenant_support_access_requests SET reason = %L WHERE id = %L', E'\n ', request_id),
    '23514', NULL, 'ledger rejects blank reasons');
END;
$test$;
SELECT * FROM pg_temp.test_support_access();
SELECT * FROM finish();
ROLLBACK;
