-- pgTAP: canonical Auth audit ingestion and redacted tenant/actor context.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(20);

CREATE TEMP TABLE auth_audit_fx AS
SELECT gen_random_uuid() AS organization_id, gen_random_uuid() AS user_id;
INSERT INTO public.organizations (id, name, slug)
SELECT organization_id, 'Auth audit fixture', 'pgt-auth-audit-' || organization_id FROM auth_audit_fx;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT user_id, organization_id, 'auth-audit@example.test', 'Auth audit fixture', 'ops_admin', 'active', 'tenant'
FROM auth_audit_fx;

SELECT ok(to_regprocedure('public.record_auth_audit_event_v1(jsonb,uuid,uuid,timestamptz,inet)') IS NOT NULL,
  'canonical Auth audit function exists');
SELECT ok(to_regclass('auth.audit_log_entries') IS NULL OR EXISTS (
  SELECT 1 FROM pg_trigger WHERE tgrelid = 'auth.audit_log_entries'::regclass AND tgname = 'audit_auth_log_entry_capture'
), 'GoTrue audit rows have a managed-table capture caller');
SELECT ok(NOT has_function_privilege('anon', 'public.record_auth_audit_event_v1(jsonb,uuid,uuid,timestamptz,inet)', 'EXECUTE'),
  'anonymous callers cannot emit Auth audit events');
SELECT ok(NOT has_function_privilege('authenticated', 'public.record_auth_audit_event_v1(jsonb,uuid,uuid,timestamptz,inet)', 'EXECUTE'),
  'authenticated callers cannot emit Auth audit events directly');
SELECT ok(EXISTS (
  SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.users'::regclass AND tgname = 'audit_auth_user_transition_capture'
), 'user invite and login transitions have a database capture trigger');

SELECT public.record_auth_audit_event_v1('{"action":"login","provider":"password","session_id":"session-1"}'::jsonb,
  (SELECT organization_id FROM auth_audit_fx), (SELECT user_id FROM auth_audit_fx));
SELECT is((SELECT count(*)::integer FROM public.audit_events WHERE action IN ('auth.login_success', 'auth.session_created')
  AND actor_user_id = (SELECT user_id FROM auth_audit_fx)), 2, 'login creates success and session events');
SELECT is((SELECT organization_id FROM public.audit_events WHERE action = 'auth.login_success' LIMIT 1),
  (SELECT organization_id FROM auth_audit_fx), 'login carries tenant context');
SELECT is((SELECT actor_type FROM public.audit_events WHERE action = 'auth.login_success' LIMIT 1), 'user',
  'login carries actor context');
SELECT is((SELECT metadata->>'provider' FROM public.audit_events WHERE action = 'auth.login_success' LIMIT 1), 'password',
  'provider metadata is retained');
SELECT public.record_auth_audit_event_v1('{"action":"logout","session_id":"session-1"}'::jsonb,
  (SELECT organization_id FROM auth_audit_fx), (SELECT user_id FROM auth_audit_fx));
SELECT is((SELECT count(*)::integer FROM public.audit_events WHERE action = 'auth.session_revoked'
  AND actor_user_id = (SELECT user_id FROM auth_audit_fx)), 1, 'session revocation is normalized');

SELECT public.record_auth_audit_event_v1('{"action":"password_changed","password":"never-store"}'::jsonb,
  (SELECT organization_id FROM auth_audit_fx), (SELECT user_id FROM auth_audit_fx));
SELECT is((SELECT outcome FROM public.audit_events WHERE action = 'auth.password_changed' LIMIT 1), 'success',
  'password changes are successful Auth events');
SELECT is((SELECT metadata->>'password' FROM public.audit_events WHERE action = 'auth.password_changed' LIMIT 1), NULL,
  'password values are never persisted');

SELECT public.record_auth_audit_event_v1('{"action":"factor_added","aal":"aal2"}'::jsonb,
  (SELECT organization_id FROM auth_audit_fx), (SELECT user_id FROM auth_audit_fx));
SELECT public.record_auth_audit_event_v1('{"action":"factor_removed"}'::jsonb,
  (SELECT organization_id FROM auth_audit_fx), (SELECT user_id FROM auth_audit_fx));
SELECT public.record_auth_audit_event_v1('{"action":"aal_changed","aal":"aal2"}'::jsonb,
  (SELECT organization_id FROM auth_audit_fx), (SELECT user_id FROM auth_audit_fx));
SELECT public.record_auth_audit_event_v1('{"action":"challenge_created","aal":"aal2"}'::jsonb,
  (SELECT organization_id FROM auth_audit_fx), (SELECT user_id FROM auth_audit_fx));
SELECT is((SELECT count(*)::integer FROM public.audit_events WHERE action IN ('auth.mfa_enrolled', 'auth.mfa_removed', 'auth.aal_transition')
  AND actor_user_id = (SELECT user_id FROM auth_audit_fx)),
  3, 'MFA enrollment, removal and AAL transitions are normalized');
SELECT is((SELECT count(*)::integer FROM public.audit_events WHERE action = 'auth.mfa_challenge'
  AND actor_user_id = (SELECT user_id FROM auth_audit_fx)),
  1, 'MFA challenges are normalized');

SELECT public.record_auth_audit_event_v1('{"action":"invite_accepted"}'::jsonb,
  (SELECT organization_id FROM auth_audit_fx), (SELECT user_id FROM auth_audit_fx));
SELECT public.record_auth_audit_event_v1('{"action":"recovery_completed"}'::jsonb,
  (SELECT organization_id FROM auth_audit_fx), (SELECT user_id FROM auth_audit_fx));
SELECT is((SELECT count(*)::integer FROM public.audit_events WHERE action IN ('auth.invite_accepted', 'auth.recovery_completed')
  AND actor_user_id = (SELECT user_id FROM auth_audit_fx)),
  2, 'invite acceptance and recovery completion are normalized');

UPDATE public.users SET status = 'invited' WHERE id = (SELECT user_id FROM auth_audit_fx);
UPDATE public.users SET status = 'active', last_login_at = now() WHERE id = (SELECT user_id FROM auth_audit_fx);
SELECT is((SELECT count(*)::integer FROM public.audit_events WHERE action = 'auth.invite_accepted'), 2,
  'the user transition trigger captures hosted invite acceptance');

SELECT public.record_auth_audit_event_v1('{"action":"login_failed","email":"auth-audit@example.test","ip_address":"192.0.2.1"}'::jsonb,
  (SELECT organization_id FROM auth_audit_fx));
SELECT public.record_auth_audit_event_v1('{"action":"login_failed","email":"auth-audit@example.test"}'::jsonb,
  (SELECT organization_id FROM auth_audit_fx));
SELECT public.record_auth_audit_event_v1('{"action":"login_failed","email":"auth-audit@example.test"}'::jsonb,
  (SELECT organization_id FROM auth_audit_fx));
SELECT public.record_auth_audit_event_v1('{"action":"login_failed","email":"auth-audit@example.test"}'::jsonb,
  (SELECT organization_id FROM auth_audit_fx));
SELECT public.record_auth_audit_event_v1('{"action":"login_failed","email":"auth-audit@example.test"}'::jsonb,
  (SELECT organization_id FROM auth_audit_fx));
SELECT is((SELECT count(*)::integer FROM public.audit_events WHERE action = 'auth.login_repeated_failure'
  AND actor_user_id = (SELECT user_id FROM auth_audit_fx)), 1,
  'repeated login failures emit a threshold event');
SELECT is((SELECT metadata->>'ip_address' FROM public.audit_events WHERE action = 'auth.login_failure' LIMIT 1), NULL,
  'IP addresses are not persisted');

SELECT throws_ok(
  format($sql$SELECT public.record_auth_audit_event_v1(
    '{"action":"login","user_id":"%s"}'::jsonb,
    gen_random_uuid(), '%s'::uuid, now(), NULL);$sql$,
    (SELECT user_id FROM auth_audit_fx), (SELECT user_id FROM auth_audit_fx)),
  '42501', 'Auth audit actor and organization do not match',
  'cross-tenant actor attribution is rejected');

DO $do$
BEGIN
  IF to_regclass('auth.audit_log_entries') IS NOT NULL THEN
    INSERT INTO auth.audit_log_entries (id, payload, created_at, ip_address)
    VALUES (
      gen_random_uuid(),
      json_build_object(
        'action', 'login',
        'actor_id', (SELECT user_id FROM auth_audit_fx),
        'actor_username', 'auth-audit@example.test',
        'provider', 'password',
        'session_id', 'gotrue-session-fixture'
      ),
      clock_timestamp(), '192.0.2.10'
    );
  END IF;
END;
$do$;
SELECT ok(
  to_regclass('auth.audit_log_entries') IS NULL OR EXISTS (
    SELECT 1 FROM public.audit_events
    WHERE action = 'auth.login_success'
      AND actor_user_id = (SELECT user_id FROM auth_audit_fx)
      AND metadata->>'provider' = 'password'
      AND metadata->>'ip_hash' IS NOT NULL
  ),
  'a representative GoTrue audit row reaches the canonical audit RPC');

SELECT * FROM finish();
ROLLBACK;
