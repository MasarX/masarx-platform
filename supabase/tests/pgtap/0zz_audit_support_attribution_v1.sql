-- AUD-02: exercise the request hook, approval trigger and actual tenant projections together.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(53);

SELECT has_column('public', 'audit_events', 'on_behalf_of_user_id', 'audit events retain the represented tenant identity');
SELECT has_column('public', 'audit_events', 'support_session_id', 'audit events retain the support visit');
SELECT has_column('public', 'audit_events', 'authorization_mode', 'audit events retain the authorization mode');
SELECT has_column('public', 'audit_events', 'allow_changes', 'audit events retain write permission');
SELECT has_column('public', 'tenant_support_sessions', 'on_behalf_of_user_id', 'support sessions retain the represented tenant identity');
SELECT has_index('public', 'audit_events', 'audit_events_org_support_session_idx', 'support-session history is indexed by tenant and time');
SELECT has_function('public', 'audit_append_attributed_v1', ARRAY['uuid','text','text','text','text','text','jsonb','jsonb','text','uuid','uuid'], 'attributed append boundary exists');
SELECT has_function('public', 'audit_support_read_v1', ARRAY['uuid','text','uuid'], 'governed read audit helper exists');
SELECT has_function('public', 'audit_support_denied_v1', ARRAY['uuid','text','uuid','text','text'], 'denied audit helper exists');
SELECT is((SELECT count(*) FROM pg_proc WHERE oid IN ('public.ui_tenant_account_v1()'::regprocedure,
  'api.ui_tenant_account_v1()'::regprocedure) AND provolatile = 'v'), 2::bigint, 'both account RPCs can record reads');

SELECT ok(bool_and(NOT has_function_privilege('authenticated', fn, 'EXECUTE')), 'private implementations cannot bypass audit')
FROM unnest(ARRAY['public.support_access_revoke_core_v1(uuid)', 'public.support_access_end_core_v1(uuid)', 'public.tenant_lifecycle_change_core_v1(jsonb)',
  'public.ui_tenant_account_core_v1()', 'public.ui_platform_tenant_detail_core_v1(uuid)']) fn;

CREATE TEMP TABLE support_fx AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS home, gen_random_uuid() AS staff,
  gen_random_uuid() AS approver, gen_random_uuid() AS represented, gen_random_uuid() AS other, NULL::uuid AS request_id, NULL::uuid AS session;
GRANT SELECT, UPDATE ON support_fx TO authenticated;
SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'Support audit fixture', 'support-audit-' || id FROM support_fx, unnest(ARRAY[home, org]) id;
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO auth.users (id, email) SELECT id, id || '@example.test' FROM support_fx, unnest(ARRAY[staff, approver, represented, other]) id;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT u.id, u.org, u.id || '@example.test', u.name, 'ops_admin', 'active', u.scope
  FROM support_fx f, LATERAL (VALUES (staff, home, 'Support Agent', 'platform'),
    (approver, home, 'Approver', 'platform'), (other, org, 'Other Member', 'tenant'), (represented, org, 'Tenant User', 'tenant')) u(id, org, name, scope)
  ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, full_name = EXCLUDED.full_name,
    user_type = EXCLUDED.user_type, status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;

CREATE FUNCTION pg_temp.act_as(id uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', id::text, true), set_config('request.jwt.claim.role', 'authenticated', true),
    set_config('request.jwt.claims', jsonb_build_object('sub', id, 'role', 'authenticated', 'aal', 'aal2')::text, true);
$$;
CREATE FUNCTION pg_temp.post_guard(path text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.method', 'POST', true), set_config('request.path', '/rpc/' || path, true);
  PERFORM request_guard.enforce_privileged_session_v1();
END;
$$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.method', '', true), set_config('request.path', '', true);
SELECT pg_temp.act_as(other) FROM support_fx;
SELECT throws_ok($$SELECT api.support_access_request_v1('{"organization_id":"bad"}')$$,
  '42501', 'platform_staff_required: organizations.write', 'staff check precedes UUID parsing');
SELECT throws_ok($$SELECT api.support_access_request_v1('{"minutes":"bad"}')$$,
  '42501', 'platform_staff_required: organizations.write', 'staff check precedes duration parsing');
SELECT pg_temp.act_as(staff) FROM support_fx;
SELECT throws_ok($$SELECT api.support_access_request_v1(jsonb_build_object('organization_id', gen_random_uuid(),
  'reason', 'Case 25', 'ticket_reference', 'T-25', 'resource_scopes', '["tenant.export"]'::jsonb))$$,
  '42501', 'support_access_scope_denied', 'scope denial precedes tenant lookup');
SELECT throws_ok($$SELECT api.support_access_start_v1(jsonb_build_object('organization_id', org,
  'reason', 'Case 27', 'minutes', 15)) FROM support_fx$$, '42501', 'support_access_request_not_approved',
  'direct SQL rejects an unapproved start');
SELECT pg_temp.post_guard('support_access_start_v1');
SELECT is(api.support_access_start_v1(jsonb_build_object('organization_id', org,
  'reason', 'Case 27', 'minutes', 15))->>'message', 'support_access_request_not_approved', 'HTTP gets the JIT denial') FROM support_fx;
SELECT is(current_setting('response.status', true), '403', 'denial remains an HTTP error');
RESET ROLE;
SELECT ok(EXISTS (SELECT FROM public.audit_events e JOIN support_fx f ON e.organization_id = f.org
  WHERE e.action = 'tenant_support_sessions.denied' AND e.outcome = 'denied' AND e.actor_user_id = f.staff
    AND e.reason = 'support_access_request_not_approved'), 'the denial persists after the failed insert rolls back');
SELECT is((SELECT count(*) FROM public.tenant_support_sessions s JOIN support_fx f ON s.staff_user_id = f.staff),
  0::bigint, 'denied request left no session');
SELECT set_config('response.status', '', true);

SET LOCAL ROLE authenticated;
SELECT pg_temp.post_guard('support_access_request_v1');
SELECT is(api.support_access_request_v1(jsonb_build_object('organization_id', org, 'reason', 'Case 26',
  'ticket_reference', 'T-26', 'on_behalf_of_user_id', approver))->>'message', 'on_behalf_of_user_not_in_tenant',
  'cannot request a platform user outside the tenant') FROM support_fx;
SELECT set_config('response.status', '', true);
UPDATE support_fx SET request_id = (api.support_access_request_v1(jsonb_build_object('organization_id', org,
  'reason', 'Case 27', 'ticket_reference', 'T-27', 'minutes', 15, 'resource_scopes', '["support.read"]'::jsonb))->>'request_id')::uuid;
SELECT pg_temp.act_as(approver) FROM support_fx;
SELECT pg_temp.post_guard('support_access_approve_v1');
SELECT is(api.support_access_approve_v1(request_id)->>'status', 'approved', 'a second operator approves') FROM support_fx;
SELECT pg_temp.act_as(staff) FROM support_fx;
SELECT pg_temp.post_guard('support_access_start_v1');
SELECT is(api.support_access_start_v1(jsonb_build_object('organization_id', org, 'reason', 'Case 27', 'minutes', 15,
  'on_behalf_of_user_id', represented))->>'message', 'support_identity_mismatch', 'cannot add a user to a plain approval') FROM support_fx;
SELECT is(current_setting('response.status', true), '403', 'unexpected identity is an HTTP denial');
SELECT set_config('response.status', '', true);
SELECT pg_temp.post_guard('support_access_start_approved_v1');
UPDATE support_fx SET session = (api.support_access_start_approved_v1(request_id) #>> '{session,id}')::uuid;
SELECT pg_temp.post_guard('support_access_end_v1');
SELECT ok(session IS NOT NULL AND api.support_access_end_v1(session) #> '{session,on_behalf_of_user_id}' = 'null'::jsonb,
  'denial preserved the plain approval and the authorized visit had no represented user') FROM support_fx;

SELECT pg_temp.post_guard('support_access_request_v1');
UPDATE support_fx SET request_id = (api.support_access_request_v1(jsonb_build_object('organization_id', org,
  'reason', 'Case 28', 'ticket_reference', 'T-28', 'minutes', 15, 'on_behalf_of_user_id', represented))->>'request_id')::uuid;
SELECT pg_temp.act_as(approver) FROM support_fx;
SELECT is(api.ui_support_requests_v1(org) #>> '{0,on_behalf_of_user_id}', represented::text, 'approver sees requested identity') FROM support_fx;
SELECT pg_temp.post_guard('support_access_approve_v1');
SELECT is(api.support_access_approve_v1(request_id)->>'message', 'support_identity_mismatch', 'no blind approval') FROM support_fx;
SELECT is(api.support_access_approve_v1(request_id, other)->>'message', 'support_identity_mismatch', 'approval cannot switch members') FROM support_fx;
SELECT set_config('response.status', '', true);
SELECT is(api.support_access_approve_v1(request_id, represented)->>'status', 'approved', 'reviewer confirms exact member') FROM support_fx;
SELECT pg_temp.act_as(staff) FROM support_fx;
SELECT pg_temp.post_guard('support_access_start_v1');
SELECT is(api.support_access_start_v1(jsonb_build_object('organization_id', org, 'reason', 'Case 28', 'minutes', 15,
  'on_behalf_of_user_id', other))->>'message', 'support_identity_mismatch', 'cannot switch to another active member') FROM support_fx;
SELECT is(api.support_access_start_v1(jsonb_build_object('organization_id', org, 'reason', 'Case 28', 'minutes', 15))->>'message',
  'support_identity_mismatch', 'legacy start cannot drop the approved identity') FROM support_fx;
RESET ROLE;
SELECT throws_ok($$UPDATE public.tenant_support_access_requests SET on_behalf_of_user_id = NULL
  WHERE id = (SELECT request_id FROM support_fx)$$, '42501', 'support_identity_mismatch', 'approved identity is immutable');
SELECT is((SELECT count(*) FROM public.audit_events e JOIN support_fx f ON f.org = e.organization_id
  WHERE e.reason = 'support_identity_mismatch' AND e.outcome = 'denied' AND e.support_session_id IS NULL
    AND e.actor_user_id = f.staff AND e.action = 'tenant_support_sessions.denied'), 3::bigint, 'all three denied starts survive rollback');
SELECT is((SELECT count(*) FROM public.audit_events e JOIN support_fx f ON f.org = e.organization_id
  WHERE e.reason = 'support_identity_mismatch' AND e.actor_user_id = f.approver AND e.resource_id = f.request_id::text
    AND e.action = 'tenant_support_access_requests.denied'), 2::bigint, 'both denied approvals persist');
SET LOCAL ROLE authenticated;
SELECT set_config('response.status', '', true);
SELECT pg_temp.post_guard('support_access_start_approved_v1');
UPDATE support_fx SET session = (api.support_access_start_approved_v1(request_id) #>> '{session,id}')::uuid;
SELECT lives_ok($$SELECT pg_temp.post_guard('ui_tenant_account_v1')$$, 'a view-only visit can POST the audited account read');
SELECT ok(api.ui_tenant_account_v1() @> jsonb_build_object('can_manage', false, 'tenant', jsonb_build_object('id', org),
  'sessions', jsonb_build_array(jsonb_build_object('id', session, 'staff_user_id', staff, 'staff_name', 'Support Agent',
    'on_behalf_of_user_id', represented, 'on_behalf_of_name', 'Tenant User', 'requested_resource_scopes', '["support.read"]'::jsonb,
    'can_end', false, 'allow_changes', false))), 'visited account returns both identities and exactly the approved read scope') FROM support_fx;
SELECT throws_ok($$SELECT pg_temp.post_guard('ui_execute_command_v1')$$, 'PT403', 'support_access_view_only', 'commands remain blocked');
SELECT throws_ok($$SELECT pg_temp.post_guard('tenant_export_page_v1')$$, 'PT403', 'support_access_view_only', 'exports remain blocked');
SELECT throws_ok($$SELECT pg_temp.post_guard('support_access_revoke_v1')$$, 'PT403', 'support_access_view_only', 'staff cannot revoke as tenant');
SELECT pg_temp.post_guard('support_access_end_v1');
SELECT is(api.support_access_end_v1(gen_random_uuid())->>'message', 'support_session_not_found', 'unknown session remains inaccessible');
SELECT is(current_setting('response.status', true), '403', 'end denial retains the expected status');
RESET ROLE;
SELECT ok(EXISTS (SELECT FROM public.tenant_support_access_requests r JOIN support_fx f ON f.request_id = r.id
  JOIN public.tenant_support_sessions s ON s.support_access_request_id = r.id
  WHERE s.id = f.session AND r.status = 'started' AND r.approved_by = f.approver AND r.on_behalf_of_user_id = f.represented AND s.on_behalf_of_user_id = f.represented), 'visit consumed exactly its approval');
SELECT ok(EXISTS (SELECT FROM public.audit_events e JOIN support_fx f ON e.support_session_id = f.session
  WHERE e.action = 'tenant_support_sessions.denied' AND e.outcome = 'denied' AND e.reason = 'support_session_not_found'
    AND e.on_behalf_of_user_id = f.represented AND e.actor_user_id = f.staff), 'a real denied POST retains both identities');
SELECT ok(EXISTS (SELECT FROM public.audit_events e JOIN support_fx f ON e.organization_id = f.org
  WHERE e.action = 'organization_lifecycle.read' AND e.actor_user_id = f.staff AND e.support_session_id = f.session
    AND e.on_behalf_of_user_id = f.represented AND NOT e.allow_changes), 'the account read inherits the active visit');
SELECT is((SELECT count(*) FROM public.audit_events_page_v1((SELECT org FROM support_fx), false,
  jsonb_build_object('correlation_id', gen_random_uuid()), 10, NULL, NULL)), 0::bigint, 'unrelated traces stay excluded');

SELECT throws_ok($$UPDATE public.tenant_support_sessions SET on_behalf_of_user_id = NULL
  WHERE id = (SELECT session FROM support_fx)$$, '42501', 'support_identity_mismatch', 'visit identity is immutable');
UPDATE public.tenant_support_sessions SET requested_resource_scopes = '[]' WHERE id = (SELECT session FROM support_fx);
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT pg_temp.post_guard('ui_tenant_account_v1')$$, 'PT403', 'support_access_view_only',
  'account exception cannot bypass a missing read scope');
RESET ROLE;
UPDATE public.tenant_support_sessions SET requested_resource_scopes = '["support.read"]' WHERE id = (SELECT session FROM support_fx);
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(represented) FROM support_fx;
SELECT pg_temp.post_guard('ui_tenant_account_v1');
SELECT ok(api.ui_tenant_account_v1()->'sessions' @> jsonb_build_array(jsonb_build_object('id', session, 'staff_user_id', staff,
  'on_behalf_of_user_id', represented, 'requested_resource_scopes', '["support.read"]'::jsonb)),
  'the tenant sees the staff member, represented user and scope') FROM support_fx;
SELECT pg_temp.post_guard('ui_list_audit_events_v1');
SELECT ok(api.ui_list_audit_events_v1('{"action":"organization_lifecycle.read"}')->'rows' @>
  jsonb_build_array(jsonb_build_object('actor_name', 'Support Agent', 'on_behalf_of_name', 'Tenant User',
    'support_session_id', session, 'authorization_mode', 'support_session', 'allow_changes', false)),
  'the tenant audit reader sees both identities and permissions') FROM support_fx;
RESET ROLE;
UPDATE public.tenant_support_sessions SET expires_at = statement_timestamp() - interval '1 minute' WHERE id = (SELECT session FROM support_fx);
UPDATE public.tenant_support_sessions SET ended_at = expires_at WHERE id = (SELECT session FROM support_fx);
SELECT ok(EXISTS (SELECT 1 FROM public.audit_events e JOIN support_fx f ON e.resource_id = f.session::text
  WHERE e.action = 'tenant_support_sessions.expired' AND e.support_session_id IS NULL AND e.on_behalf_of_user_id IS NULL
    AND e.actor_user_id = f.represented AND e.authorization_mode = 'direct' AND NOT e.allow_changes),
  'expiry links the affected visit without borrowing its authorization');
SELECT pg_temp.act_as(staff) FROM support_fx;
SELECT public.audit_support_read_v1(org, 'tenant_support_sessions', org) FROM support_fx;
SELECT ok(EXISTS (SELECT 1 FROM public.audit_events e JOIN support_fx f ON e.organization_id = f.org
  WHERE e.action = 'tenant_support_sessions.read' AND e.support_session_id IS NULL AND e.on_behalf_of_user_id IS NULL),
  'later reads do not inherit expired authorization');

-- Closing the tenant ends a different operator's represented, write-enabled visit.
SET LOCAL ROLE authenticated;
SELECT pg_temp.post_guard('support_access_request_v1');
UPDATE support_fx SET request_id = (api.support_access_request_v1(jsonb_build_object('organization_id', org,
  'reason', 'Case 29', 'ticket_reference', 'T-29', 'on_behalf_of_user_id', represented, 'allow_changes', true,
  'resource_scopes', '["support.read","support.write"]'::jsonb))->>'request_id')::uuid;
SELECT pg_temp.act_as(approver) FROM support_fx;
SELECT pg_temp.post_guard('support_access_approve_v1');
SELECT api.support_access_approve_v1(request_id, represented) FROM support_fx;
SELECT pg_temp.act_as(staff) FROM support_fx;
SELECT pg_temp.post_guard('support_access_start_approved_v1');
UPDATE support_fx SET session = (api.support_access_start_approved_v1(request_id) #>> '{session,id}')::uuid;
SELECT pg_temp.act_as(approver) FROM support_fx;
SELECT pg_temp.post_guard('tenant_lifecycle_change_v1');
SELECT api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', org, 'action', 'schedule_closure', 'reason', 'Test')) FROM support_fx;
RESET ROLE;
UPDATE public.organization_lifecycle SET closure_scheduled_for = statement_timestamp() WHERE organization_id = (SELECT org FROM support_fx);
SET LOCAL ROLE authenticated;
SELECT is(api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', org, 'action', 'close',
  'confirm_name', 'Support audit fixture', 'reason', 'Test'))->>'lifecycle_status', 'closed', 'closure completes') FROM support_fx;
RESET ROLE;
SELECT ok(EXISTS (SELECT FROM public.audit_events e JOIN support_fx f ON e.resource_id = f.session::text
  WHERE e.organization_id = f.org AND e.action = 'tenant_support_sessions.ended' AND e.actor_user_id = f.approver
    AND e.authorization_mode = 'direct' AND e.support_session_id IS NULL AND e.on_behalf_of_user_id IS NULL AND NOT e.allow_changes),
  'closure records the actual platform operator without the affected visit authority');

-- An old direct event has precisely the pre-upgrade seal. Attribution changes that seal.
WITH legacy AS (
  SELECT e, f.session, encode(sha256(convert_to('|1|' ||
    (extract(epoch FROM e.created_at) * 1000000)::bigint::text || '|' ||
    (to_jsonb(e) - ARRAY['seq','hash','created_at','on_behalf_of_user_id','support_session_id','authorization_mode','allow_changes'])::text,
    'UTF8')), 'hex') AS expected
  FROM public.audit_events e JOIN support_fx f ON e.organization_id = f.org
  WHERE e.action = 'tenant_support_sessions.read' AND e.support_session_id IS NULL LIMIT 1
)
SELECT ok((SELECT public.audit_event_hash_v1(e, 1, '') = expected AND
  public.audit_event_hash_v1(jsonb_populate_record(e, jsonb_build_object('support_session_id', session)), 1, '') <> expected
  FROM legacy), 'existing seals stay valid and new attribution is covered');

SELECT * FROM finish();
ROLLBACK;
