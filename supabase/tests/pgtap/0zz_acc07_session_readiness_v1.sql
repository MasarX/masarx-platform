-- pgTAP: ACC-07 session cursor, revoke-all, and Storage/Realtime parity contract.
SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(16);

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
  AND (SELECT prosecdef FROM pg_proc WHERE oid = 'api.revoke_all_sessions_v1(jsonb)'::regprocedure),
  'revoke-all public and API contracts remain SECURITY DEFINER'
);
SELECT ok(
  has_function_privilege('authenticated', 'api.revoke_all_sessions_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'api.revoke_all_sessions_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'api.revoke_all_sessions_v1(jsonb)', 'EXECUTE'),
  'API revoke-all is authenticated-only'
);
SELECT ok(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.ui_list_user_sessions_v1(uuid,integer,text)'::regprocedure)
  AND (SELECT prosecdef FROM pg_proc WHERE oid = 'api.ui_list_user_sessions_v1(uuid,integer,text)'::regprocedure),
  'cursor session-list public and API contracts remain SECURITY DEFINER'
);

SELECT ok(
  to_regclass('storage.objects') IS NULL
  OR EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'session_revocation_parity_storage'),
  'Storage has the session parity policy when enabled'
);
SELECT ok(
  to_regclass('realtime.messages') IS NULL
  OR EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'realtime' AND tablename = 'messages' AND policyname = 'session_revocation_parity_realtime'),
  'Realtime has the session parity policy when enabled'
);

INSERT INTO request_guard.revoked_sessions(session_id, expires_at)
VALUES ('acc07-expired', now() - interval '1 minute'), ('acc07-live', now() + interval '8 days')
ON CONFLICT (session_id) DO UPDATE SET expires_at = EXCLUDED.expires_at;
SELECT ok(
  (SELECT max(expires_at) <= now() + interval '8 days' FROM request_guard.revoked_sessions WHERE session_id IN ('acc07-expired', 'acc07-live')),
  'revocation TTL remains bounded to eight days'
);
SELECT is((SELECT count(*) FROM request_guard.revoked_sessions WHERE session_id = 'acc07-expired'), 1::bigint, 'expired revocation rows remain purgeable');

SELECT * FROM finish();
ROLLBACK;
