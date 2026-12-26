BEGIN;
SELECT plan(9);

SELECT has_index('public', 'tracking_sessions', 'idx_tracking_sessions_active_expires_created_v1', 'active expiring session index exists');
SELECT has_index('public', 'tracking_sessions', 'idx_tracking_sessions_active_null_expiry_created_v1', 'active permanent session index exists');

SELECT is(
  (SELECT regexp_replace(split_part(indexdef, ' WHERE ', 2), '::text|[()[:space:]]', '', 'g')
     FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'tracking_sessions'
      AND indexname = 'idx_tracking_sessions_active_expires_created_v1'),
  $predicate$status='active'$predicate$,
  'active expiring session index filters to active sessions'
);

SELECT is(
  (SELECT regexp_replace(split_part(indexdef, ' WHERE ', 2), '::text|[()[:space:]]', '', 'g')
     FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'tracking_sessions'
      AND indexname = 'idx_tracking_sessions_active_null_expiry_created_v1'),
  $predicate$status='active'ANDexpires_atISNULL$predicate$,
  'active permanent session index filters to active sessions with no expiry'
);

SELECT has_index('public', 'tracking_sessions', 'idx_tracking_sessions_token_digest_v1', ARRAY['token_digest'], 'session tokens are found by digest');
SELECT has_index('public', 'tracking_sessions', 'idx_tracking_sessions_undigested_hint_v1', ARRAY['token_hint'], 'older sessions are narrowed by hint');
SELECT has_index('public', 'public_tracking_access_events', 'idx_public_tracking_access_events_verify_failures_v1',
  ARRAY['reference_hash', 'created_at'], 'failed phone checks are counted by reference');

SELECT is(
  (SELECT string_agg(p.oid::regprocedure::text, ', ')
     FROM pg_proc p
    WHERE p.prosrc ~ 'tracking_sessions' AND p.prosrc ~ 'token_hash\s*=\s*crypt'),
  'tracking_session_id_v1(text)',
  'only the session lookup compares tokens with bcrypt'
);
SELECT ok(
  NOT has_function_privilege('anon', 'public.tracking_session_id_v1(text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.tracking_session_id_v1(text)', 'EXECUTE'),
  'browser roles cannot resolve a session token'
);

SELECT * FROM finish();
ROLLBACK;
