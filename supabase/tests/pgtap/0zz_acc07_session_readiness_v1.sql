-- pgTAP: ACC-07 session cursor, revoke-all, and Storage/Realtime parity contract.
SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(32);

SELECT has_function('public', 'revoke_all_sessions_v1', ARRAY['jsonb'], 'explicit revoke-all RPC exists');
SELECT has_function('api', 'revoke_all_sessions_v1', ARRAY['jsonb'], 'api revoke-all wrapper exists');
SELECT has_function('public', 'ui_list_user_sessions_v1', ARRAY['uuid', 'integer', 'text'], 'cursor session-list RPC exists');
SELECT has_function('api', 'ui_list_user_sessions_v1', ARRAY['uuid', 'integer', 'text'], 'cursor session-list API wrapper exists');
SELECT has_function('request_guard', 'session_access_allowed_v1', ARRAY[]::text[], 'shared session access predicate exists');

SELECT ok(
  has_function_privilege('authenticated', 'public.revoke_all_sessions_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.revoke_all_sessions_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.revoke_all_sessions_v1(jsonb)', 'EXECUTE'),
  'revoke-all is authenticated-only'
);
SELECT ok(
  has_function_privilege('authenticated', 'public.ui_list_user_sessions_v1(uuid, integer, text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.ui_list_user_sessions_v1(uuid, integer, text)', 'EXECUTE'),
  'cursor list is authenticated-only'
);
SELECT ok(
  has_function_privilege('authenticated', 'request_guard.session_access_allowed_v1()', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'request_guard.session_access_allowed_v1()', 'EXECUTE'),
  'parity predicate is closed to anonymous callers'
);
SELECT ok(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.revoke_all_sessions_v1(jsonb)'::regprocedure)
  AND NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'api.revoke_all_sessions_v1(jsonb)'::regprocedure),
  'revoke-all checks privileges in the public definer through an invoker API wrapper'
);
SELECT ok(
  has_function_privilege('authenticated', 'api.revoke_all_sessions_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'api.revoke_all_sessions_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'api.revoke_all_sessions_v1(jsonb)', 'EXECUTE'),
  'API revoke-all is authenticated-only'
);
SELECT ok(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.ui_list_user_sessions_v1(uuid,integer,text)'::regprocedure)
  AND NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'api.ui_list_user_sessions_v1(uuid,integer,text)'::regprocedure),
  'cursor session-list checks privileges in the public definer through an invoker API wrapper'
);

SELECT is(has_function_privilege('ui_rpc_executor', 'request_guard.session_access_allowed_v1()', 'EXECUTE'),
  EXISTS (SELECT FROM public.ui_rpc_executor_privilege_plan_v1()
    WHERE object_kind = 'function' AND privilege = 'EXECUTE'
      AND object_id = 'request_guard.session_access_allowed_v1()'::regprocedure),
  'executor predicate access exactly matches the dependency plan');

SELECT ok(EXISTS (
  SELECT FROM pg_policies p
  WHERE p.schemaname = expected.schema_name AND p.tablename = expected.table_name
    AND p.policyname = expected.policy_name AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'ALL'
    AND p.roles @> ARRAY['authenticated', 'ui_rpc_executor']::name[]
    AND p.qual LIKE '%session_access_allowed_v1()%' AND p.with_check LIKE '%session_access_allowed_v1()%'
), expected.schema_name || ' restricts reads and writes for both client roles')
FROM (VALUES ('storage', 'objects', 'session_revocation_parity_storage'),
             ('realtime', 'messages', 'session_revocation_parity_realtime'))
  AS expected(schema_name, table_name, policy_name);

INSERT INTO public.organizations (id, name, slug) VALUES
  ('00000000-0000-4000-8000-0000000070a1', 'Session test', 'acc07-test'),
  ('00000000-0000-4000-8000-0000000070a2', 'Other session test', 'acc07-other');

INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type) VALUES
  ('00000000-0000-4000-8000-0000000070b1', '00000000-0000-4000-8000-0000000070a1', 'admin@acc07.invalid', 'Admin', 'ops_admin', 'tenant'),
  ('00000000-0000-4000-8000-0000000070b2', '00000000-0000-4000-8000-0000000070a1', 'user@acc07.invalid', 'User', 'driver', 'tenant'),
  ('00000000-0000-4000-8000-0000000070b3', '00000000-0000-4000-8000-0000000070a2', 'other@acc07.invalid', 'Other', 'driver', 'tenant');

INSERT INTO auth.users (id, email) SELECT id, email FROM public.users WHERE email LIKE '%@acc07.invalid';
INSERT INTO auth.sessions (id, user_id, created_at, updated_at) VALUES
  ('00000000-0000-4000-8000-0000000070c1', '00000000-0000-4000-8000-0000000070b2', now(), now()),
  ('00000000-0000-4000-8000-0000000070c2', '00000000-0000-4000-8000-0000000070b2', now(), now()),
  ('00000000-0000-4000-8000-0000000070c3', '00000000-0000-4000-8000-0000000070b3', now(), now());

CREATE FUNCTION pg_temp.sign_in(account text, session_key text, lifetime integer) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000' || account, true),
         set_config('request.jwt.claims', jsonb_build_object(
           'sub', '00000000-0000-4000-8000-00000000' || account, 'role', 'authenticated',
           'session_id', '00000000-0000-4000-8000-00000000' || session_key,
           'exp', floor(extract(epoch FROM now())) + lifetime)::text, true);
$$;

SET LOCAL ROLE authenticated;
SELECT pg_temp.sign_in('70b2', '70c1', 3600);
SELECT ok(request_guard.session_access_allowed_v1(), 'a live session passes the policy');
SELECT throws_ok($$SELECT api.revoke_all_sessions_v1('{"target_user_id":"00000000-0000-4000-8000-0000000070b2","reason":"self"}')$$,
  '42501', NULL, 'a regular user cannot use the admin contract even on self');
SELECT pg_temp.sign_in('70b2', '70c1', -1);
SELECT ok(NOT request_guard.session_access_allowed_v1(), 'expired token is refused');
SELECT pg_temp.sign_in('70b2', NULL, 3600);
SELECT ok(NOT request_guard.session_access_allowed_v1(), 'missing session is refused');

SELECT pg_temp.sign_in('70b1', '70c4', 3600);
SELECT throws_ok($$SELECT api.revoke_all_sessions_v1('{"target_user_id":"00000000-0000-4000-8000-0000000070b3","reason":"test"}')$$,
  '42501', NULL, 'admin cannot revoke another tenant');
SELECT throws_ok($$SELECT api.revoke_all_sessions_v1('{"target_user_id":"00000000-0000-4000-8000-0000000070b2","reason":" "}')$$,
  '23502', NULL, 'revocation needs a reason');
SELECT throws_ok($$SELECT api.ui_list_user_sessions_v1('00000000-0000-4000-8000-0000000070b3', 1, NULL)$$,
  '42501', NULL, 'cursor list rejects another tenant');
SELECT throws_ok($$SELECT api.ui_list_user_sessions_v1(NULL, 1, 'invalid!')$$,
  '22023', NULL, 'invalid cursor fails closed');

WITH first_page AS MATERIALIZED (SELECT api.ui_list_user_sessions_v1(NULL, 1, NULL) AS result),
second_page AS (SELECT result AS first, api.ui_list_user_sessions_v1(NULL, 1, result->>'next_cursor') AS second FROM first_page)
SELECT ok(first @> '{"total":2,"has_more":true}' AND first#>>'{rows,0,id}' = '00000000-0000-4000-8000-0000000070c2'
  AND second @> '{"total":2,"has_more":false,"next_cursor":null}' AND second#>>'{rows,0,id}' = '00000000-0000-4000-8000-0000000070c1'
  AND jsonb_array_length(first->'rows') = 1 AND jsonb_array_length(second->'rows') = 1,
  'tied timestamps paginate by id, with stable scoped totals and no overlap') FROM second_page;

SELECT ok(api.revoke_all_sessions_v1('{"target_user_id":"00000000-0000-4000-8000-0000000070b2","reason":"rotation"}')
  @> '{"status":"completed","sessions_ended":2,"action":"revoke_all_sessions_v1"}', 'admin ends both sessions');
SELECT pg_temp.sign_in('70b2', '70c1', 3600);
SELECT ok(NOT request_guard.session_access_allowed_v1(), 'unexpired access token is refused after revocation');
RESET ROLE;
SELECT is((SELECT count(*) FROM request_guard.revoked_sessions WHERE session_id IN
  ('00000000-0000-4000-8000-0000000070c1', '00000000-0000-4000-8000-0000000070c2')
  AND expires_at = now() + interval '8 days'), 2::bigint, 'both revocations carry the canonical TTL');
SELECT is((SELECT count(*) FROM public.revocation_audit WHERE target_user_id = '00000000-0000-4000-8000-0000000070b2'
  AND status = 'completed' AND session_id IS NULL AND reason = 'rotation'), 1::bigint, 'one audited all-sessions action');
SELECT ok(EXISTS (SELECT FROM auth.sessions WHERE id = '00000000-0000-4000-8000-0000000070c3'), 'other tenant remains signed in');

-- A transfer ends existing sessions. A new sign-in can share the timestamp of
-- the former organization's revoke-all, which must never decorate the new row.
INSERT INTO public.revocation_audit (organization_id, target_user_id, session_id, status, reason, processed_at)
SELECT organization_id, id, session_id, 'completed', 'former tenant', now()
FROM public.users CROSS JOIN (VALUES (NULL::text), ('00000000-0000-4000-8000-0000000070c3')) AS old(session_id)
WHERE id = '00000000-0000-4000-8000-0000000070b3';
UPDATE public.users SET organization_id = '00000000-0000-4000-8000-0000000070a1'
 WHERE id = '00000000-0000-4000-8000-0000000070b3';
INSERT INTO auth.sessions (id, user_id, created_at, updated_at) VALUES
  ('00000000-0000-4000-8000-0000000070c5', '00000000-0000-4000-8000-0000000070b3', now(), now());

SET LOCAL ROLE authenticated;
SELECT pg_temp.sign_in('70b1', '70c4', 3600);
WITH listed AS (SELECT api.ui_list_user_sessions_v1('00000000-0000-4000-8000-0000000070b3', 1) AS result)
SELECT ok(result->'rows' @> '[{"id":"00000000-0000-4000-8000-0000000070c5","revocation_audit_id":null,
  "revocation_status":null,"revocation_reason":null,"revocation_correlation_id":null,
  "revocation_requested_at":null,"revocation_processed_at":null}]',
  'the legacy list never attaches the former tenant revoke-all to a live session') FROM listed;
SELECT ok(api.ui_list_user_sessions_v1(NULL, 1, NULL) @> '{"total":1,"has_more":false,"next_cursor":null}',
  'former tenant history contributes neither a count nor a cursor to the tenant list');
RESET ROLE;

-- A newer foreign audit must not mask the matching live evidence. Only the
-- current organization's completed session can appear on the second page.
INSERT INTO public.revocation_audit (organization_id, target_user_id, session_id, status, reason, created_at)
SELECT organization_id, id, session_id, status_code, 'current tenant', now() - interval '1 minute'
FROM public.users CROSS JOIN (VALUES
  ('00000000-0000-4000-8000-0000000070c5', 'pending'),
  ('00000000-0000-4000-8000-0000000070c6', 'completed')
) AS current_audit(session_id, status_code)
WHERE id = '00000000-0000-4000-8000-0000000070b3';
SET LOCAL ROLE authenticated;
SELECT pg_temp.sign_in('70b1', '70c4', 3600);
WITH listed AS (SELECT api.ui_list_user_sessions_v1('00000000-0000-4000-8000-0000000070b3', 1, NULL) AS result)
SELECT ok(result @> '{"total":2,"has_more":true,"rows":[{"id":"00000000-0000-4000-8000-0000000070c5",
    "revocation_status":"pending","revocation_reason":"current tenant"}]}',
  'the latest matching live audit wins before pagination') FROM listed;
WITH first_page AS (SELECT api.ui_list_user_sessions_v1(NULL, 1, NULL) AS result)
SELECT ok(api.ui_list_user_sessions_v1(NULL, 1, result->>'next_cursor') @>
  '{"total":2,"has_more":false,"next_cursor":null,"rows":[{"id":"00000000-0000-4000-8000-0000000070c6",
    "revocation_status":"completed","revocation_reason":"current tenant"}]}',
  'only the current tenant completed session remains in history on the final page') FROM first_page;
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
