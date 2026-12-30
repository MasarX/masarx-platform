-- AUD-01: normalize Supabase Auth audit records at the audit_events boundary.
--
-- GoTrue writes auth.audit_log_entries, while application-owned invite, recovery and
-- assurance flows may emit the same envelope through record_auth_audit_event_v1.
-- Both paths use this function so action names, tenant attribution and redaction stay
-- consistent across Console, Portal, FieldOps and Edge code.
BEGIN;
SELECT pg_advisory_lock(hashtext('20261230100414_auth_audit_ingestion_v1'));
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE OR REPLACE FUNCTION public.audit_auth_append_v1(
  p_organization_id UUID,
  p_action TEXT,
  p_outcome TEXT,
  p_actor_user_id UUID,
  p_resource_id TEXT,
  p_metadata JSONB,
  p_created_at TIMESTAMPTZ
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_id UUID;
  v_actor_type TEXT := 'system';
BEGIN
  IF p_action IS NULL OR p_action !~ '^auth\.[a-z][a-z0-9_]*$' THEN
    RAISE EXCEPTION 'Auth audit action is invalid' USING ERRCODE = '22023';
  END IF;
  IF p_outcome IS NULL OR p_outcome NOT IN ('success', 'failure', 'denied') THEN
    RAISE EXCEPTION 'Auth audit outcome is invalid' USING ERRCODE = '22023';
  END IF;

  IF p_actor_user_id IS NOT NULL THEN
    SELECT CASE WHEN u.access_scope_type = 'platform' THEN 'platform' ELSE 'user' END
      INTO v_actor_type
      FROM public.users u
     WHERE u.id = p_actor_user_id;
    v_actor_type := COALESCE(v_actor_type, 'user');
  END IF;

  INSERT INTO public.audit_events (
    organization_id, created_at, category, action, outcome, actor_type, actor_user_id,
    source_app, resource_type, resource_id, changes, metadata, correlation_id
  ) VALUES (
    COALESCE(p_organization_id, '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE(p_created_at, clock_timestamp()), 'auth', p_action, p_outcome, v_actor_type,
    p_actor_user_id, 'supabase_auth', 'auth_user', p_resource_id,
    NULL, public.audit_scrub_v1(COALESCE(p_metadata, '{}'::jsonb)), public.current_correlation_id()
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_auth_append_v1(UUID, TEXT, TEXT, UUID, TEXT, JSONB, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.record_auth_audit_event_v1(
  p_event JSONB,
  p_organization_id UUID DEFAULT NULL,
  p_actor_user_id UUID DEFAULT NULL,
  p_created_at TIMESTAMPTZ DEFAULT NULL,
  p_ip INET DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_action TEXT := lower(COALESCE(p_event->>'action', p_event->>'event', p_event->>'type', ''));
  v_event_actor UUID := CASE WHEN COALESCE(p_event->>'actor_id', p_event->>'user_id', p_event#>>'{traits,user_id}') ~
    '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (COALESCE(p_event->>'actor_id', p_event->>'user_id', p_event#>>'{traits,user_id}'))::uuid END;
  v_actor UUID := COALESCE(
    p_actor_user_id,
    CASE WHEN COALESCE(p_event->>'actor_id', p_event->>'user_id', p_event#>>'{traits,user_id}') ~
      '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN (COALESCE(p_event->>'actor_id', p_event->>'user_id', p_event#>>'{traits,user_id}'))::uuid END
  );
  v_email TEXT := lower(NULLIF(COALESCE(p_event->>'email', p_event->>'actor_username', p_event#>>'{traits,email}'), ''));
  v_org UUID := p_organization_id;
  v_outcome TEXT := 'success';
  v_normalized TEXT;
  v_resource_id TEXT;
  v_provider TEXT := NULLIF(COALESCE(p_event->>'provider', p_event#>>'{traits,provider}', p_event->>'actor_via'), '');
  v_aal TEXT := NULLIF(COALESCE(p_event->>'aal', p_event#>>'{traits,aal}'), '');
  v_aal_from TEXT := NULLIF(COALESCE(p_event->>'aal_from', p_event#>>'{traits,aal_from}'), '');
  v_aal_to TEXT := NULLIF(COALESCE(p_event->>'aal_to', p_event#>>'{traits,aal_to}'), '');
  v_session_id TEXT := NULLIF(COALESCE(p_event->>'session_id', p_event#>>'{traits,session_id}'), '');
  v_session_hash TEXT;
  v_attempt_key TEXT;
  v_ip_hash TEXT;
  v_failure_count INTEGER := 0;
  v_id UUID;
  v_created_at TIMESTAMPTZ := COALESCE(p_created_at, clock_timestamp());
  v_metadata JSONB;
  v_actor_org UUID;
  v_auth_audit_id TEXT := NULLIF(COALESCE(p_event->>'auth_audit_id', p_event->>'id'), '');
BEGIN
  IF p_event IS NULL OR jsonb_typeof(p_event) <> 'object' THEN
    RETURN NULL;
  END IF;
  IF p_actor_user_id IS NOT NULL AND v_event_actor IS NOT NULL
     AND p_actor_user_id IS DISTINCT FROM v_event_actor THEN
    RAISE EXCEPTION 'Auth audit event actor does not match the caller actor' USING ERRCODE = '42501';
  END IF;
  IF v_action IN ('login', 'signin', 'sign_in') AND (
    p_event ? 'error' OR lower(COALESCE(p_event->>'outcome', p_event->>'status', '')) IN ('failure', 'failed', 'denied')
  ) THEN
    v_action := 'login_failed';
  ELSIF v_action = 'user_updated' AND (p_event ? 'password' OR p_event->>'field' = 'password') THEN
    v_action := 'password_changed';
  END IF;

  IF v_actor IS NULL AND v_email IS NOT NULL THEN
    SELECT u.id INTO v_actor
      FROM public.users u
     WHERE lower(u.email) = v_email
     ORDER BY u.updated_at DESC NULLS LAST, u.id
     LIMIT 1;
  END IF;

  IF v_actor IS NOT NULL THEN
    SELECT u.organization_id INTO v_actor_org FROM public.users u WHERE u.id = v_actor;
    IF v_actor_org IS NULL THEN
      RAISE EXCEPTION 'Auth audit actor is not a known organization member' USING ERRCODE = '42501';
    END IF;
    IF v_org IS NOT NULL AND v_org IS DISTINCT FROM v_actor_org THEN
      RAISE EXCEPTION 'Auth audit actor and organization do not match' USING ERRCODE = '42501';
    END IF;
    v_org := v_actor_org;
  ELSIF v_org IS NULL THEN
    -- GoTrue can emit a failed login without a matching application user. There is
    -- no tenant-safe attribution in that case, so refuse the event instead of
    -- writing it to a shared or synthetic organization.
    RETURN NULL;
  END IF;

  v_attempt_key := encode(extensions.digest(COALESCE(v_actor::text, v_email, 'unknown-auth-actor'), 'sha256'), 'hex');
  v_ip_hash := CASE WHEN p_ip IS NULL THEN NULL
    ELSE encode(extensions.digest(p_ip::text, 'sha256'), 'hex') END;
  v_session_hash := CASE WHEN v_session_id IS NULL THEN NULL
    ELSE encode(extensions.digest(v_session_id, 'sha256'), 'hex') END;
  v_resource_id := COALESCE(v_actor::text, v_session_hash);
  v_metadata := public.audit_scrub_v1(jsonb_strip_nulls(jsonb_build_object(
    'auth_action', v_action,
    'auth_audit_id', v_auth_audit_id,
    'provider', v_provider,
    'aal', v_aal,
    'aal_from', v_aal_from,
    'aal_to', v_aal_to,
    'session_id_hash', v_session_hash,
    'attempt_key', v_attempt_key,
    'ip_hash', v_ip_hash
  )));

  v_normalized := CASE
    WHEN v_action IN ('login', 'login_success', 'signed_in', 'signin', 'sign_in', 'user_signedin') THEN 'auth.login_success'
    WHEN v_action IN ('login_failed', 'login_failure', 'signin_failed', 'sign_in_failed', 'invalid_credentials', 'password_login_failed') THEN 'auth.login_failure'
    WHEN v_action IN ('password_changed', 'password_change', 'password_updated', 'update_password', 'user_password_updated', 'user_updated_password') THEN 'auth.password_changed'
    WHEN v_action IN ('factor_added', 'factor_enrolled', 'factor_in_progress', 'factor_updated', 'mfa_enrolled', 'mfa_factor_added', 'totp_enrolled') THEN 'auth.mfa_enrolled'
    WHEN v_action IN ('factor_removed', 'factor_deleted', 'factor_unenrolled', 'mfa_removed', 'mfa_factor_removed', 'totp_removed') THEN 'auth.mfa_removed'
    WHEN v_action IN ('challenge_created', 'verification_attempted', 'mfa_challenge', 'mfa_challenge_failed') THEN 'auth.mfa_challenge'
    WHEN v_action IN ('factor_verified', 'aal_changed', 'aal_transition', 'aal2', 'aal3')
      OR v_aal_from IS NOT NULL OR v_aal_to IS NOT NULL THEN 'auth.aal_transition'
    WHEN v_action IN ('session_created', 'session_started', 'session_start') THEN 'auth.session_created'
    WHEN v_action IN ('logout', 'token_revoked', 'session_revoked', 'session_revoke', 'session_ended', 'signed_out') THEN 'auth.session_revoked'
    WHEN v_action IN ('invite_accepted', 'invitation_accepted', 'user_invite_accepted', 'user_signedup') THEN 'auth.invite_accepted'
    WHEN v_action IN ('recovery_completed', 'recovery_complete', 'password_recovery_completed', 'recovery', 'recovery_verified', 'user_recovery_completed') THEN 'auth.recovery_completed'
    ELSE NULL
  END;
  IF v_normalized IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_auth_audit_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.audit_events e
     WHERE e.category = 'auth'
       AND e.metadata->>'auth_audit_id' = v_auth_audit_id
       AND e.organization_id = v_org
       AND e.action = v_normalized
  ) THEN
    RETURN NULL;
  END IF;
  v_outcome := CASE
    WHEN v_normalized IN ('auth.login_failure', 'auth.mfa_challenge')
      AND (v_action IN ('login_failed', 'login_failure', 'signin_failed', 'sign_in_failed',
                        'invalid_credentials', 'password_login_failed', 'mfa_challenge_failed')
           OR lower(COALESCE(p_event->>'outcome', p_event->>'status', '')) IN ('failure', 'failed', 'denied'))
      THEN 'failure'
    ELSE 'success'
  END;

  IF v_normalized = 'auth.login_failure' THEN
    SELECT count(*)::integer INTO v_failure_count
      FROM public.audit_events e
     WHERE e.action = 'auth.login_failure'
       AND e.created_at >= v_created_at - INTERVAL '15 minutes'
       AND e.created_at <= v_created_at
       AND (e.actor_user_id = v_actor OR e.metadata->>'attempt_key' = v_attempt_key);
    v_metadata := v_metadata || jsonb_build_object('failure_count', v_failure_count + 1,
      'repeated_failure', (v_failure_count + 1) >= 5);
  END IF;

  v_id := public.audit_auth_append_v1(v_org, v_normalized, v_outcome, v_actor, v_resource_id, v_metadata, v_created_at);

  IF v_normalized = 'auth.login_failure' AND v_failure_count + 1 >= 5 THEN
    PERFORM public.audit_auth_append_v1(v_org, 'auth.login_repeated_failure', 'failure', v_actor, v_resource_id,
      v_metadata || jsonb_build_object('threshold', 5), v_created_at);
  ELSIF v_action = 'login' THEN
    PERFORM public.audit_auth_append_v1(v_org, 'auth.session_created', 'success', v_actor, v_session_hash,
      v_metadata, v_created_at);
  END IF;
  RETURN v_id;
END;
$function$;
COMMENT ON FUNCTION public.record_auth_audit_event_v1(JSONB, UUID, UUID, TIMESTAMPTZ, INET) IS
  'Canonical Auth audit boundary. Normalizes login, password, MFA, AAL, session, invite and recovery events into audit_events; emails and IPs are never persisted.';
REVOKE ALL ON FUNCTION public.record_auth_audit_event_v1(JSONB, UUID, UUID, TIMESTAMPTZ, INET)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_auth_audit_event_v1(JSONB, UUID, UUID, TIMESTAMPTZ, INET) TO service_role;

CREATE OR REPLACE FUNCTION api.record_auth_audit_event_v1(
  p_event JSONB,
  p_organization_id UUID DEFAULT NULL,
  p_actor_user_id UUID DEFAULT NULL,
  p_created_at TIMESTAMPTZ DEFAULT NULL,
  p_ip INET DEFAULT NULL
)
RETURNS UUID
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.record_auth_audit_event_v1(p_event, p_organization_id, p_actor_user_id, p_created_at, p_ip);
$function$;
REVOKE ALL ON FUNCTION api.record_auth_audit_event_v1(JSONB, UUID, UUID, TIMESTAMPTZ, INET)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.record_auth_audit_event_v1(JSONB, UUID, UUID, TIMESTAMPTZ, INET) TO service_role;

-- Supabase Auth owns auth.audit_log_entries, but its insert is the supported
-- managed-Auth handoff available in every GoTrue deployment. The trigger keeps
-- the row payload at the service-only boundary. The Edge auth-audit-ingest
-- function below is the equivalent webhook caller for hosted database-webhook
-- delivery and for replay/backfill tooling.
CREATE OR REPLACE FUNCTION public.audit_auth_user_transition_capture_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF OLD.status IS DISTINCT FROM NEW.status AND OLD.status = 'invited' AND NEW.status = 'active' THEN
    PERFORM public.record_auth_audit_event_v1(
      jsonb_build_object('action', 'invite_accepted', 'user_id', NEW.id), NEW.organization_id, NEW.id);
  END IF;
  IF OLD.last_login_at IS DISTINCT FROM NEW.last_login_at AND NEW.last_login_at IS NOT NULL THEN
    PERFORM public.record_auth_audit_event_v1(
      jsonb_build_object('action', 'login', 'user_id', NEW.id), NEW.organization_id, NEW.id, NEW.last_login_at);
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_auth_user_transition_capture_v1() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS audit_auth_user_transition_capture ON public.users;
CREATE TRIGGER audit_auth_user_transition_capture
  AFTER UPDATE OF status, last_login_at ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.audit_auth_user_transition_capture_v1();

CREATE OR REPLACE FUNCTION public.audit_auth_log_entry_capture_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_row JSONB := to_jsonb(NEW);
  v_payload JSONB := COALESCE(v_row->'payload', v_row);
BEGIN
  PERFORM public.record_auth_audit_event_v1(
    jsonb_strip_nulls(v_payload || jsonb_build_object('auth_audit_id', v_row->>'id')),
    NULL,
    NULL,
    NULLIF(v_row->>'created_at', '')::timestamptz,
    NULLIF(v_row->>'ip_address', '')::inet
  );
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_auth_log_entry_capture_v1() FROM PUBLIC, anon, authenticated, service_role;

DO $do$
BEGIN
  IF to_regclass('auth.audit_log_entries') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS audit_auth_log_entry_capture ON auth.audit_log_entries;
    CREATE TRIGGER audit_auth_log_entry_capture
      AFTER INSERT ON auth.audit_log_entries
      FOR EACH ROW EXECUTE FUNCTION public.audit_auth_log_entry_capture_v1();
  END IF;
END;
$do$;

SELECT pg_advisory_unlock(hashtext('20261230100414_auth_audit_ingestion_v1'));
COMMIT;
