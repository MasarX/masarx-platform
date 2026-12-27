-- A person may read times in a time zone of their own. Empty means the zone of the organization.
-- This changes how times are shown only. Days, cut-offs, periods and typed times stay in the organization's zone.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

ALTER TABLE public.user_account_preferences ADD COLUMN timezone TEXT;
COMMENT ON COLUMN public.user_account_preferences.timezone IS
  'IANA zone the person reads times in. Null means the zone of the organization. Set only by my_timezone_set_v1.';

CREATE FUNCTION public.my_timezone_v1()
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_result JSONB;
BEGIN
  SELECT jsonb_build_object('timezone', p.timezone, 'organization_timezone', COALESCE(o.timezone, 'UTC'))
    INTO v_result
    FROM public.users u
    JOIN public.organizations o ON o.id = u.organization_id
    LEFT JOIN public.user_account_preferences p ON p.user_id = u.id
   WHERE u.id = auth.uid() AND u.status = 'active';
  IF v_result IS NULL THEN
    RAISE EXCEPTION 'my_account:not_allowed' USING ERRCODE = '42501';
  END IF;
  RETURN v_result;
END;
$function$;

-- Null or an empty text goes back to the zone of the organization.
CREATE FUNCTION public.my_timezone_set_v1(p_timezone TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_before JSONB := public.my_timezone_v1();
  v_zone TEXT := NULLIF(btrim(p_timezone), '');
BEGIN
  -- posix/ and right/ are file variants of the same zones that browsers do not know.
  IF v_zone IS NOT NULL AND (v_zone ~ '^(posix|right)/' OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name = v_zone)) THEN
    RAISE EXCEPTION 'my_account:invalid_timezone' USING ERRCODE = '22023';
  END IF;
  IF v_zone IS DISTINCT FROM v_before->>'timezone' THEN
    INSERT INTO public.user_account_preferences (user_id, timezone) VALUES (auth.uid(), v_zone)
    ON CONFLICT (user_id) DO UPDATE SET timezone = EXCLUDED.timezone;
    INSERT INTO public.decision_log (organization_id, decision_category, resource_type, resource_id, decision_point,
      decision_outcome, decision_inputs, performed_by_system, correlation_id)
    SELECT u.organization_id, 'users.profile_update', 'user', u.id, 'my_timezone_set_v1', 'self_updated',
           jsonb_build_object('is_self', TRUE, 'fields', jsonb_build_array('timezone')), 'my_timezone_set_v1', gen_random_uuid()
      FROM public.users u WHERE u.id = auth.uid();
  END IF;
  RETURN public.my_timezone_v1();
END;
$function$;

CREATE FUNCTION api.my_timezone_v1() RETURNS JSONB LANGUAGE sql STABLE SET search_path TO public, pg_temp
AS $function$ SELECT public.my_timezone_v1() $function$;
CREATE FUNCTION api.my_timezone_set_v1(p_timezone TEXT) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.my_timezone_set_v1(p_timezone) $function$;
REVOKE ALL ON FUNCTION public.my_timezone_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.my_timezone_set_v1(TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.my_timezone_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.my_timezone_set_v1(TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.my_timezone_v1() TO authenticated;
GRANT EXECUTE ON FUNCTION public.my_timezone_set_v1(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION api.my_timezone_v1() TO authenticated;
GRANT EXECUTE ON FUNCTION api.my_timezone_set_v1(TEXT) TO authenticated;

-- The signed-in profile also carries the own zone, so the Portal draws every page in it without a second request.
-- Only the key personal_timezone is new; the rest is the live function.
CREATE OR REPLACE FUNCTION public.ui_me_v1()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_user_id UUID;
  v_user RECORD;
  v_org RECORD;
  v_session public.tenant_support_sessions;
  v_lifecycle TEXT;
  v_scope_type TEXT;
  v_policy_scope_id UUID;
  v_identity_scope_id UUID;
  v_scope_label TEXT;
  v_policy JSONB;
  v_resolution_id UUID;
  v_roles TEXT[];
  v_caps TEXT[];
BEGIN
  SELECT auth.uid() INTO v_user_id;
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_me_v1 requires authenticated user';
  END IF;

  SELECT * INTO v_user
    FROM public.users
   WHERE id = v_user_id;
  IF v_user.id IS NULL THEN
    RAISE EXCEPTION 'ui_me_v1 requires a Console user profile';
  END IF;

  SELECT l.status INTO v_lifecycle
    FROM public.organization_lifecycle l
   WHERE l.organization_id = v_user.organization_id;
  IF v_lifecycle IN ('closed', 'erased') THEN
    RAISE EXCEPTION 'organization_closed' USING ERRCODE = '42501';
  END IF;

  IF lower(COALESCE(v_user.status, '')) <> 'active' THEN
    RAISE EXCEPTION 'ui_me_v1 requires an active Console user profile';
  END IF;
  IF NOT public.organization_access_open_v1(v_user.organization_id) THEN
    RAISE EXCEPTION 'organization_suspended' USING ERRCODE = '42501';
  END IF;

  v_session := public.support_session_for_user_v1(v_user_id);
  SELECT * INTO v_org
    FROM public.organizations
   WHERE id = COALESCE(v_session.organization_id, v_user.organization_id);
  IF v_org.id IS NULL THEN
    RAISE EXCEPTION 'ui_me_v1 requires an organization profile';
  END IF;

  v_scope_type := public.current_user_scope_type();
  v_policy_scope_id := public.current_user_scope_id();
  v_identity_scope_id := CASE
    WHEN v_scope_type IN ('platform', 'tenant') THEN NULL
    ELSE v_user.access_scope_id
  END;

  SELECT policy, settings_resolution_id
    INTO v_policy, v_resolution_id
    FROM public.resolve_access_control_policy_v1(v_scope_type, v_policy_scope_id, TRUE)
    LIMIT 1;

  v_roles := public.resolve_role_keys_v1(v_policy, v_user_id, v_user.user_type);
  v_caps := public.resolve_capabilities_v1(v_policy, v_roles);

  IF v_scope_type = 'tenant' THEN
    v_scope_label := v_org.name;
  ELSIF v_scope_type = 'client' THEN
    SELECT name INTO v_scope_label
      FROM public.clients
     WHERE id = v_identity_scope_id;
  ELSIF v_scope_type = 'sender' THEN
    SELECT name INTO v_scope_label
      FROM public.senders
     WHERE id = v_identity_scope_id;
  ELSE
    v_scope_label := NULL;
  END IF;

  RETURN jsonb_build_object(
    'user', jsonb_build_object(
      'id', v_user.id,
      'email', v_user.email,
      'name', v_user.full_name,
      'user_type', v_user.user_type
    ),
    'org', jsonb_build_object(
      'id', v_org.id,
      'name', v_org.name
    ),
    'access_scope', jsonb_build_object(
      'scope_type', v_scope_type,
      'scope_id', v_identity_scope_id,
      'scope_label', v_scope_label
    ),
    'locale', COALESCE(v_org.locale, 'en-US'),
    'timezone', COALESCE(v_org.timezone, 'UTC'),
    'personal_timezone', (SELECT p.timezone FROM public.user_account_preferences p WHERE p.user_id = v_user_id),
    'capabilities', COALESCE(v_caps, ARRAY[]::text[]),
    'settings_resolution_id', v_resolution_id,
    'support_session', CASE WHEN v_session.id IS NOT NULL THEN jsonb_build_object(
      'id', v_session.id,
      'organization_id', v_session.organization_id,
      'organization_name', v_org.name,
      'allow_changes', v_session.allow_changes,
      'expires_at', v_session.expires_at
    ) END
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_me_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_me_v1() TO authenticated, service_role;

COMMIT;
