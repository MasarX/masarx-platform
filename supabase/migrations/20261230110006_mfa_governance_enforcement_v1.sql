-- Enforce tenant and role MFA governance at the PostgREST request boundary.
-- This is deliberately append-only so the previously approved MFA contracts
-- remain intact while every later request observes the effective policy.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION request_guard.mfa_policy_allows_v1()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_claims jsonb;
  v_policy jsonb;
  v_aal integer;
  v_methods text[];
BEGIN
  v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  v_policy := public.mfa_policy_for_user_v1();
  v_aal := CASE v_claims->>'aal' WHEN 'aal3' THEN 3 WHEN 'aal2' THEN 2 ELSE 1 END;
  SELECT coalesce(array_agg(lower(coalesce(m->>'method', m #>> '{}'))), '{}')
    INTO v_methods FROM jsonb_array_elements(coalesce(v_claims->'amr', '[]')) AS m;
  RETURN coalesce(v_aal >= (v_policy->>'required_aal')::int
    AND ((v_policy->>'recovery_codes_enabled')::boolean OR NOT (v_methods && ARRAY['mfa/recovery_code', 'recovery_code']))
    AND (NOT (v_policy->>'require_phishing_resistant')::boolean
      OR v_aal = 3 OR (v_aal >= 2 AND v_methods && ARRAY['mfa/webauthn', 'webauthn', 'passkey', 'fido2', 'security_key', 'hardware_key'])), false);
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$function$;

REVOKE ALL ON FUNCTION request_guard.mfa_policy_allows_v1() FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;

CREATE OR REPLACE FUNCTION request_guard.privileged_session_allowed_v1()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH request AS (
    SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb AS claims
  ), flag AS (
    SELECT count(*) AS row_count, coalesce(bool_or(enabled), false) AS enabled
    FROM public.feature_flags
    WHERE name = 'privileged_session_assurance'
      AND scope_type = 'global'
      AND scope_id IS NULL
  ), privileged AS (
    SELECT coalesce(public.is_platform_user(), false)
      OR coalesce(public.user_has_permission_v1('finance.read'), false)
      OR coalesce(public.user_has_permission_v1('finance.write'), false)
      OR coalesce(public.user_has_capability_v1('finance.read'), false)
      OR coalesce(public.user_has_capability_v1('finance.write'), false)
      OR coalesce(public.user_has_capability_v1('integration_plugins.write'), false)
      AS is_privileged
  )
  SELECT CASE
    WHEN request.claims->>'role' = 'service_role' THEN true
    WHEN request.claims->>'sub' IS NULL THEN false
    WHEN NOT request_guard.mfa_policy_allows_v1() THEN false
    WHEN request.claims->>'aal' IN ('aal2', 'aal3') THEN true
    WHEN flag.row_count <> 1 THEN false
    WHEN NOT flag.enabled THEN true
    ELSE NOT privileged.is_privileged
  END
  FROM request CROSS JOIN flag CROSS JOIN privileged;
$$;

CREATE OR REPLACE FUNCTION request_guard.enforce_privileged_session_v1()
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v_session_id text;
  v_path text := current_setting('request.path', true);
  v_method text := current_setting('request.method', true);
BEGIN
  IF current_user <> 'authenticated' THEN
    RETURN;
  END IF;
  v_session_id := nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'session_id';
  IF v_session_id IS NOT NULL AND request_guard.session_revoked_v1(v_session_id) THEN
    RAISE EXCEPTION 'Auth session revoked' USING ERRCODE = 'PT401';
  END IF;
  -- These self-service RPCs are the only database calls made while the
  -- session is still at aal1 during the MFA ceremony.
  IF v_method = 'POST' AND v_path = '/rpc/tenant_user_invite_accept_v1' THEN RETURN; END IF;
  IF (v_method = 'POST' AND v_path IN (
    '/rpc/mfa_policy_for_user_v1',
    '/rpc/mfa_webauthn_readiness_v1',
    '/rpc/mfa_consume_recovery_code_v1'
  )) IS NOT TRUE AND NOT request_guard.privileged_session_allowed_v1() THEN
    RAISE EXCEPTION 'mfa_required' USING ERRCODE = 'PT403';
  END IF;
  IF NOT request_guard.support_session_allows_v1(
       COALESCE(v_method, ''), COALESCE(v_path, '')) THEN
    RAISE EXCEPTION 'support_access_view_only' USING ERRCODE = 'PT403';
  END IF;
END;
$function$;

NOTIFY pgrst, 'reload schema';
COMMIT;
