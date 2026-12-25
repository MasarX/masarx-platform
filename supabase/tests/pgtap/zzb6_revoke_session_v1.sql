-- pgTAP: public.revoke_session_v1 ends the session at once and stays inside the caller's organization.
SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(32);

INSERT INTO public.organizations (id, name, slug) VALUES
  ('00000000-0000-4000-8000-00000000b60c', 'B6 Revoke Org', 'b6-rev-org-a'),
  ('00000000-0000-4000-8000-00000000b60d', 'B6 Other Org', 'b6-rev-org-b');

INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type) VALUES
  ('00000000-0000-4000-8000-00000000b6c1', '00000000-0000-4000-8000-00000000b60c', 'b6-rev-ops@example.test', 'B6 Ops', 'ops_admin', 'tenant'),
  ('00000000-0000-4000-8000-00000000b6c2', '00000000-0000-4000-8000-00000000b60c', 'b6-rev-driver@example.test', 'B6 Driver', 'driver', 'tenant'),
  ('00000000-0000-4000-8000-00000000b6c3', '00000000-0000-4000-8000-00000000b60c', 'b6-rev-target@example.test', 'B6 Target', 'driver', 'tenant'),
  ('00000000-0000-4000-8000-00000000b6c4', '00000000-0000-4000-8000-00000000b60c', 'b6-rev-platform@example.test', 'B6 Platform', 'super_admin', 'platform'),
  ('00000000-0000-4000-8000-00000000b6c5', '00000000-0000-4000-8000-00000000b60d', 'b6-rev-other@example.test', 'B6 Other', 'ops_admin', 'tenant');

INSERT INTO auth.users (id, email)
SELECT id, email FROM public.users WHERE id::text LIKE '00000000-0000-4000-8000-00000000b6c%';

INSERT INTO auth.sessions (id, user_id, created_at, updated_at) VALUES
  ('00000000-0000-4000-9000-00000000b6a1', '00000000-0000-4000-8000-00000000b6c3', now() - interval '3 hours', now()),
  ('00000000-0000-4000-9000-00000000b6a2', '00000000-0000-4000-8000-00000000b6c3', now() - interval '2 hours', now()),
  ('00000000-0000-4000-9000-00000000b6a3', '00000000-0000-4000-8000-00000000b6c3', now() - interval '1 hour', now()),
  ('00000000-0000-4000-9000-00000000b6a4', '00000000-0000-4000-8000-00000000b6c4', now(), now()),
  ('00000000-0000-4000-9000-00000000b6a5', '00000000-0000-4000-8000-00000000b6c5', now(), now()),
  ('00000000-0000-4000-9000-00000000b6a6', '00000000-0000-4000-8000-00000000b6c2', now(), now());

INSERT INTO auth.refresh_tokens (token, user_id, revoked, session_id) VALUES
  ('b6-rev-a1', '00000000-0000-4000-8000-00000000b6c3', false, '00000000-0000-4000-9000-00000000b6a1'),
  ('b6-rev-a2', '00000000-0000-4000-8000-00000000b6c3', false, '00000000-0000-4000-9000-00000000b6a2');

CREATE FUNCTION pg_temp.act_as(p_user text, p_session text DEFAULT NULL) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000' || p_user, true),
         set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object(
           'sub', '00000000-0000-4000-8000-00000000' || p_user, 'role', 'authenticated',
           'session_id', '00000000-0000-4000-9000-00000000' || p_session))::text, true);
$$;
CREATE FUNCTION pg_temp.revoke(p_target text, p_session text DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS $$
  SELECT api.revoke_session_v1(jsonb_strip_nulls(jsonb_build_object(
    'target_user_id', '00000000-0000-4000-8000-00000000' || p_target,
    'session_id', '00000000-0000-4000-9000-00000000' || p_session,
    'reason', 'pgtap-revoke')));
$$;
CREATE FUNCTION pg_temp.has_session(p_session text) RETURNS boolean LANGUAGE sql AS $$
  SELECT EXISTS (SELECT 1 FROM auth.sessions WHERE id = ('00000000-0000-4000-9000-00000000' || p_session)::uuid);
$$;

-- Who may not revoke. A refusal leaves the session alone.
SELECT pg_temp.act_as('b6c2');
SET LOCAL ROLE authenticated;
SELECT throws_ok($$ SELECT pg_temp.revoke('b6c3', 'b6a1') $$, '42501', NULL, 'a user without users.manage cannot revoke a colleague');
RESET ROLE;

SELECT pg_temp.act_as('b6c1');
SET LOCAL ROLE authenticated;
SELECT throws_ok($$ SELECT public.revoke_session_v1('{"target_user_id":"00000000-0000-4000-8000-00000000b6c3"}') $$,
  '23502', 'revoke_session_v1 requires reason', 'a reason is required');
SELECT throws_ok($$ SELECT pg_temp.revoke('b6c5', 'b6a5') $$, '42501', NULL, 'a tenant admin cannot revoke another tenant''s user');
SELECT throws_ok($$ SELECT pg_temp.revoke('b6c4', 'b6a4') $$, '42501', NULL, 'a tenant admin cannot revoke a platform user of the same organization');
RESET ROLE;
SELECT ok(pg_temp.has_session('b6a1') AND pg_temp.has_session('b6a4') AND pg_temp.has_session('b6a5'), 'refused calls end no session');

-- A session id only counts together with its own user.
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.revoke('b6c3', 'b6a5')->>'sessions_ended', '0', 'another user''s session id ends nothing');
RESET ROLE;
SELECT ok(pg_temp.has_session('b6a5'), 'the other tenant''s session is still there');

-- One session ends in the same transaction.
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.revoke('b6c3', 'b6a1') - 'correlation_id' - 'revocation_audit_id' - 'settings_resolution_id',
  '{"ok":true,"status":"completed","sessions_ended":1,"target_user_id":"00000000-0000-4000-8000-00000000b6c3"}'::jsonb,
  'revoke reports a finished revocation');
RESET ROLE;
SELECT ok(NOT pg_temp.has_session('b6a1'), 'the session is gone');
SELECT is_empty($$ SELECT 1 FROM auth.refresh_tokens WHERE token = 'b6-rev-a1' $$, 'its refresh token is gone');
SELECT ok(pg_temp.has_session('b6a2'), 'other sessions of the user stay');
SELECT results_eq(
  $$ SELECT status, processed_at IS NOT NULL FROM public.revocation_audit WHERE session_id = '00000000-0000-4000-9000-00000000b6a1' $$,
  $$ VALUES ('completed'::text, true) $$, 'the audit row is completed');
SELECT ok(EXISTS (SELECT 1 FROM public.domain_events WHERE event_type = 'session.revocation_requested'
  AND resource_id = '00000000-0000-4000-8000-00000000b6c3' AND payload->>'session_id' = '00000000-0000-4000-9000-00000000b6a1'),
  'the domain event is kept');

-- The access token of the ended session stops working at the Data API.
SELECT pg_temp.act_as('b6c3', 'b6a1');
SET LOCAL ROLE authenticated;
SELECT throws_ok('SELECT request_guard.enforce_privileged_session_v1()', 'PT401', 'Auth session revoked',
  'a token of the ended session is refused with 401');
SELECT set_config('request.path', '/rpc/tenant_user_invite_accept_v1', true), set_config('request.method', 'POST', true);
SELECT throws_ok('SELECT request_guard.enforce_privileged_session_v1()', 'PT401', 'Auth session revoked',
  'the invitation exception does not let an ended session in');
SELECT set_config('request.path', '', true), set_config('request.method', '', true);
SELECT pg_temp.act_as('b6c3', 'b6a2');
SELECT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'the user''s other session works');
SELECT pg_temp.act_as('b6c3');
SELECT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'a token without a session id works');
SET LOCAL ROLE service_role;
SELECT set_config('request.jwt.claims', '{"role":"service_role","session_id":"00000000-0000-4000-9000-00000000b6a1"}', true);
SELECT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'service requests skip the check');
RESET ROLE;

-- The roster shows the ended session for an hour, so the operator sees the result.
SELECT pg_temp.act_as('b6c1');
SET LOCAL ROLE authenticated;
SELECT results_eq(
  $$ SELECT value->>'revocation_status', value->>'revocation_reason'
       FROM jsonb_array_elements(api.ui_list_user_sessions_v1('00000000-0000-4000-8000-00000000b6c3', 50)->'rows')
      WHERE value->>'id' = '00000000-0000-4000-9000-00000000b6a1' $$,
  $$ VALUES ('completed'::text, 'pgtap-revoke'::text) $$, 'the roster shows the ended session as revoked');
SELECT ok(EXISTS (SELECT 1
    FROM jsonb_array_elements(public.ui_list_user_security_actions_v1('00000000-0000-4000-8000-00000000b6c3', 5)->'rows') AS r(v)
   WHERE v->>'decision_point' = 'revoke_session_v1' AND v->>'decision_outcome' = 'completed' AND v->>'action_reason' = 'pgtap-revoke'),
  'the decision shows in the security action list');

-- Without a session id every session ends, and a later sign-in is not shown as revoked.
SELECT is(pg_temp.revoke('b6c3')->>'sessions_ended', '2', 'revoking without a session id ends all sessions of the user');
RESET ROLE;
SELECT is_empty($$ SELECT 1 FROM auth.sessions WHERE user_id = '00000000-0000-4000-8000-00000000b6c3' $$, 'no session of the user is left');
INSERT INTO auth.sessions (id, user_id, created_at, updated_at)
VALUES ('00000000-0000-4000-9000-00000000b6a7', '00000000-0000-4000-8000-00000000b6c3', now() + interval '1 second', now());
SET LOCAL ROLE authenticated;
SELECT is((SELECT value->>'revocation_status'
    FROM jsonb_array_elements(api.ui_list_user_sessions_v1('00000000-0000-4000-8000-00000000b6c3', 50)->'rows')
   WHERE value->>'id' = '00000000-0000-4000-9000-00000000b6a7'), NULL, 'a session started after the revocation is not marked');
RESET ROLE;

-- Own sessions need no permission.
SELECT pg_temp.act_as('b6c2');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.revoke('b6c2', 'b6a6')->>'sessions_ended', '1', 'a user can end an own session');
RESET ROLE;

-- Platform administration crosses organizations.
SELECT pg_temp.act_as('b6c4');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.revoke('b6c5', 'b6a5')->>'sessions_ended', '1', 'a platform admin can revoke in any organization');
RESET ROLE;

-- Suspending or moving a user ends the sessions, whichever code does it.
INSERT INTO auth.sessions (id, user_id, created_at) VALUES
  ('00000000-0000-4000-9000-00000000b6a8', '00000000-0000-4000-8000-00000000b6c5', now()),
  ('00000000-0000-4000-9000-00000000b6a9', '00000000-0000-4000-8000-00000000b6c2', now());
SELECT pg_temp.act_as('b6c1');
SET LOCAL ROLE authenticated;
SELECT throws_ok($$ SELECT api.suspend_user_v1('{"target_user_id":"00000000-0000-4000-8000-00000000b6c4","reason":"x"}') $$,
  '42501', NULL, 'a tenant admin cannot suspend a platform user');
SELECT is(api.suspend_user_v1('{"target_user_id":"00000000-0000-4000-8000-00000000b6c3","reason":"x"}')->>'status', 'suspended', 'suspend still works');
RESET ROLE;
SELECT ok(NOT pg_temp.has_session('b6a7'), 'suspending a user ends the sessions');
SELECT pg_temp.act_as('b6c3', 'b6a7');
SET LOCAL ROLE authenticated;
SELECT throws_ok('SELECT request_guard.enforce_privileged_session_v1()', 'PT401', NULL, 'the suspended user''s token is refused');
RESET ROLE;
UPDATE public.users SET organization_id = '00000000-0000-4000-8000-00000000b60c' WHERE id = '00000000-0000-4000-8000-00000000b6c5';
SELECT ok(NOT pg_temp.has_session('b6a8'), 'moving a user to another organization ends the sessions');
UPDATE public.users SET full_name = 'Renamed' WHERE id = '00000000-0000-4000-8000-00000000b6c2';
SELECT ok(pg_temp.has_session('b6a9'), 'an ordinary profile change keeps the session');

SELECT ok(
  NOT has_table_privilege('authenticated', 'public.revocation_audit', 'SELECT')
  AND NOT has_table_privilege('authenticated', 'request_guard.revoked_sessions', 'SELECT')
  AND NOT has_function_privilege('authenticated', 'request_guard.end_user_sessions_v1(uuid,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'request_guard.end_user_sessions_v1(uuid,uuid)', 'EXECUTE'),
  'the audit, the revoked list and the ending function are closed to callers');

SELECT * FROM finish();
ROLLBACK;
