-- Check and count an invitation before Console V2's invite function creates a login or sends an email.
--
-- The function calls this with the verified inviter and organization. It refuses to skip the invitation email
-- for anyone but a platform operator, because a login created without an email claims an address nobody proved.
-- It also stops an inviter after 30 invitation emails in an hour and an organization after 100. Attempts are
-- counted even when a later step fails, so the function cannot be used to try addresses one by one.
-- An answer never depends on whether the address belongs to another organization.
--
-- Grants: EXECUTE to service_role only, in public and api. Nothing for PUBLIC, anon or authenticated.
-- The previous release does not call it.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.tenant_user_invite_reserve_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  c_actor_hourly_limit CONSTANT INTEGER := 30;
  c_organization_hourly_limit CONSTANT INTEGER := 100;
  v_actor public.users%ROWTYPE;
  v_org_id UUID := NULLIF(p_args->>'organization_id', '')::uuid;
  v_email TEXT := lower(btrim(COALESCE(p_args->>'email', '')));
  v_send BOOLEAN := COALESCE((p_args->>'send_invite_email')::boolean, TRUE);
  v_actor_count INTEGER;
  v_org_count INTEGER;
BEGIN
  IF NOT public.request_role_is_service_v1() THEN
    RAISE EXCEPTION 'tenant_user_invite:service_required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_actor FROM public.users WHERE id = NULLIF(p_args->>'actor_user_id', '')::uuid;
  IF v_actor.id IS NULL OR v_actor.status IS DISTINCT FROM 'active' OR v_org_id IS NULL OR v_email = ''
     OR (v_actor.access_scope_type IS DISTINCT FROM 'platform' AND v_actor.organization_id IS DISTINCT FROM v_org_id) THEN
    RAISE EXCEPTION 'tenant_user_invite:inviter_not_authorized' USING ERRCODE = '42501';
  END IF;

  IF NOT v_send THEN
    -- Giving a role to someone who is already a member creates no login, so it needs no email.
    IF v_actor.access_scope_type = 'platform' OR EXISTS (
      SELECT 1 FROM public.users WHERE lower(email) = v_email AND organization_id = v_org_id) THEN
      RETURN jsonb_build_object('ok', TRUE);
    END IF;
    RETURN jsonb_build_object('ok', FALSE, 'code', 'invite_email_required');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('tenant_user_invite_reserve:' || v_org_id::text, 0));
  SELECT count(*) FILTER (WHERE decision_inputs->>'actor_user_id' = v_actor.id::text), count(*)
    INTO v_actor_count, v_org_count
    FROM public.decision_log
   WHERE organization_id = v_org_id AND "timestamp" > clock_timestamp() - interval '1 hour'
     AND decision_category = 'users.invite' AND decision_point = 'tenant_user_invite_reserve_v1';
  IF v_actor_count >= c_actor_hourly_limit OR v_org_count >= c_organization_hourly_limit THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'rate_limited');
  END IF;

  INSERT INTO public.decision_log(
    organization_id, decision_category, resource_type, resource_id, decision_point, decision_outcome,
    decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_org_id, 'users.invite', 'organization', v_org_id, 'tenant_user_invite_reserve_v1', 'reserved',
    jsonb_build_object('actor_user_id', v_actor.id), 'tenant_user_invite_reserve_v1', gen_random_uuid());
  RETURN jsonb_build_object('ok', TRUE);
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_user_invite_reserve_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_reserve_v1(jsonb) TO service_role;

CREATE OR REPLACE FUNCTION api.tenant_user_invite_reserve_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE sql
 SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT public.tenant_user_invite_reserve_v1(p_args) $function$;
REVOKE ALL ON FUNCTION api.tenant_user_invite_reserve_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.tenant_user_invite_reserve_v1(jsonb) TO service_role;

COMMENT ON FUNCTION public.tenant_user_invite_reserve_v1(jsonb) IS
  'Service only. Checks that an inviter may send (or skip) an invitation email and counts it against the hourly limits.';

-- The invited email may already have a login whose password a stranger chose. The invite function replaces that
-- password before it sends the email, because Auth cancels an emailed link when a password changes afterwards.
-- Returns the login only if it was never confirmed and never used, so nobody's working password is replaced.
CREATE OR REPLACE FUNCTION public.tenant_user_invite_unproven_login_v1(p_email text)
 RETURNS uuid
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF NOT public.request_role_is_service_v1() THEN
    RAISE EXCEPTION 'tenant_user_invite:service_required' USING ERRCODE = '42501';
  END IF;
  RETURN (SELECT u.id FROM auth.users u
           WHERE lower(u.email) = lower(btrim(p_email)) AND u.is_sso_user IS FALSE
             AND u.email_confirmed_at IS NULL AND u.last_sign_in_at IS NULL
           LIMIT 1);
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_user_invite_unproven_login_v1(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_unproven_login_v1(text) TO service_role;

CREATE OR REPLACE FUNCTION api.tenant_user_invite_unproven_login_v1(p_email text)
 RETURNS uuid
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT public.tenant_user_invite_unproven_login_v1(p_email) $function$;
REVOKE ALL ON FUNCTION api.tenant_user_invite_unproven_login_v1(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.tenant_user_invite_unproven_login_v1(text) TO service_role;

COMMIT;
