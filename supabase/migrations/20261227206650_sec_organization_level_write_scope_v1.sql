-- An account that is limited to a client or sender changes nothing at the level of its whole organization.
--
-- Roles are given to a person, not to a level, so a client account can hold a permission such as settings.write. Until
-- now that permission also counted when a function asked for it at organization level. The three functions that answer
-- "may this person do this here" now ask capability_level_in_reach_v1() too: for a client or sender account only
-- permissions to read count at organization level. That covers every function that asks for a permission there.
-- Reads stay as they are, because clients and senders inherit the settings of their organization.
--
-- Some settings functions also accept system.write at the caller's own level. The trigger on settings_versions, where
-- every change of a setting is stored, therefore checks the level of the setting itself.
--
-- A client account that imports a file now needs the permission at its own level, where it already holds it.
--
-- Organization accounts, platform staff, the service role and jobs without a user are not affected. Signatures and
-- grants of the replaced functions do not change, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.capability_level_in_reach_v1(p_capability_key TEXT, p_scope_type TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  -- Nearly every call ends here, before the account is looked up.
  IF p_scope_type IS DISTINCT FROM 'tenant' OR p_capability_key LIKE '%.read' THEN
    RETURN TRUE;
  END IF;
  RETURN public.request_role_is_service_v1() OR COALESCE(public.current_user_scope_type() NOT IN ('client', 'sender'), TRUE);
END;
$function$;

REVOKE ALL ON FUNCTION public.capability_level_in_reach_v1(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.capability_level_in_reach_v1(TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.user_has_capability_v1(p_capability_key text, p_scope_type text DEFAULT NULL::text, p_scope_id uuid DEFAULT NULL::uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID;
  v_user_type TEXT;
  v_scope_type TEXT := lower(COALESCE(NULLIF(p_scope_type, ''), public.current_user_scope_type(), 'global'));
  v_scope_id UUID := COALESCE(p_scope_id, public.current_user_scope_id());
  v_policy JSONB;
  v_allowed BOOLEAN := FALSE;
BEGIN
  SELECT auth.uid() INTO v_user_id;
  IF v_user_id IS NULL THEN
    RETURN FALSE;
  END IF;

  IF v_scope_type = 'platform' THEN
    v_scope_type := 'global';
    v_scope_id := NULL;
  ELSIF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  IF NOT public.capability_level_in_reach_v1(p_capability_key, v_scope_type) THEN
    RETURN FALSE;
  END IF;

  SELECT user_type INTO v_user_type
    FROM public.users
   WHERE id = v_user_id;

  v_policy := public.access_decision_policy_v1(v_scope_type, v_scope_id);

  IF v_policy IS NULL THEN
    RETURN FALSE;
  END IF;

  SELECT allowed INTO v_allowed
    FROM public.access_eval_capability_v1(
      v_policy,
      p_capability_key,
      v_scope_type,
      v_scope_id,
      v_user_id,
      v_user_type
    );

  RETURN COALESCE(v_allowed, FALSE);
END;
$function$;

CREATE OR REPLACE FUNCTION public.user_has_resource_capability_v1(p_resource text, p_action text, p_scope_type text DEFAULT NULL::text, p_scope_id uuid DEFAULT NULL::uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID;
  v_user_type TEXT;
  v_scope_type TEXT := lower(COALESCE(NULLIF(p_scope_type, ''), public.current_user_scope_type(), 'global'));
  v_scope_id UUID := COALESCE(p_scope_id, public.current_user_scope_id());
  v_policy JSONB;
  v_capability TEXT;
  v_allowed BOOLEAN := FALSE;
BEGIN
  SELECT auth.uid() INTO v_user_id;
  IF v_user_id IS NULL THEN
    RETURN FALSE;
  END IF;

  IF v_scope_type = 'platform' THEN
    v_scope_type := 'global';
    v_scope_id := NULL;
  ELSIF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  SELECT user_type INTO v_user_type
    FROM public.users
   WHERE id = v_user_id;

  v_policy := public.access_decision_policy_v1(v_scope_type, v_scope_id);

  IF v_policy IS NULL THEN
    RETURN FALSE;
  END IF;

  v_capability := COALESCE(
    v_policy #>> ARRAY['resource_map', p_resource, p_action],
    p_resource || '.' || p_action
  );

  IF NOT public.capability_level_in_reach_v1(v_capability, v_scope_type) THEN
    RETURN FALSE;
  END IF;

  SELECT allowed INTO v_allowed
    FROM public.access_eval_capability_v1(
      v_policy,
      v_capability,
      v_scope_type,
      v_scope_id,
      v_user_id,
      v_user_type
    );

  RETURN COALESCE(v_allowed, FALSE);
END;
$function$;

CREATE OR REPLACE FUNCTION public.user_capability_eval_v1(p_capability_key text, p_scope_type text DEFAULT NULL::text, p_scope_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID;
  v_user_type TEXT;
  v_scope_type TEXT := lower(COALESCE(NULLIF(p_scope_type, ''), public.current_user_scope_type(), 'global'));
  v_scope_id UUID := COALESCE(p_scope_id, public.current_user_scope_id());
  v_policy JSONB;
  v_row RECORD;
  v_allowed BOOLEAN := FALSE;
  v_reason TEXT := 'no_policy';
  v_roles TEXT[] := ARRAY[]::text[];
  v_caps TEXT[] := ARRAY[]::text[];
BEGIN
  SELECT auth.uid() INTO v_user_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'unauthenticated');
  END IF;

  IF v_scope_type = 'platform' THEN
    v_scope_type := 'global';
    v_scope_id := NULL;
  ELSIF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  SELECT user_type INTO v_user_type
    FROM public.users
   WHERE id = v_user_id;

  SELECT * INTO v_row
    FROM public.resolve_access_control_policy_v1(v_scope_type, v_scope_id, FALSE)
    LIMIT 1;

  v_policy := v_row.policy;

  IF v_policy IS NOT NULL THEN
    SELECT allowed, reason, role_keys, capability_keys
      INTO v_allowed, v_reason, v_roles, v_caps
      FROM public.access_eval_capability_v1(
        v_policy,
        p_capability_key,
        v_scope_type,
        v_scope_id,
        v_user_id,
        v_user_type
      );
  END IF;

  IF v_allowed AND NOT public.capability_level_in_reach_v1(p_capability_key, v_scope_type) THEN
    v_allowed := FALSE;
    v_reason := 'level_out_of_reach';
  END IF;

  RETURN jsonb_build_object(
    'allowed', COALESCE(v_allowed, FALSE),
    'reason', COALESCE(v_reason, 'unknown'),
    'capability_key', p_capability_key,
    'scope_type', v_scope_type,
    'scope_id', v_scope_id,
    'role_keys', COALESCE(v_roles, ARRAY[]::text[]),
    'granted_capabilities', COALESCE(v_caps, ARRAY[]::text[]),
    'policy_source', jsonb_strip_nulls(jsonb_build_object(
      'settings_id', v_row.settings_id,
      'settings_version_id', v_row.settings_version_id,
      'policy_scope_type', v_row.scope_type,
      'policy_scope_id', v_row.scope_id,
      'scope_path', v_row.scope_path
    ))
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.tabular_import_permission_v1(p_resource_key text, p_capability text, p_organization_id uuid)
 RETURNS TABLE(capability text, scope_type text, scope_id uuid)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_create_only BOOLEAN := public.shipment_import_create_only_v1(p_resource_key);
  -- A client or sender account needs the permission at its own level.
  v_own_level BOOLEAN := NOT public.request_role_is_service_v1() AND COALESCE(public.current_user_scope_type() IN ('client', 'sender'), FALSE);
BEGIN
  IF p_capability LIKE 'support.%'
     AND NOT public.request_role_is_service_v1()
     AND public.current_user_scope_type() IN ('client', 'sender') THEN
    RAISE EXCEPTION 'tabular import: support imports are for staff' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT
    CASE WHEN v_create_only AND p_capability = 'shipments.write' THEN 'shipments.create' ELSE p_capability END,
    CASE WHEN v_own_level THEN public.current_user_scope_type() ELSE 'tenant' END,
    CASE WHEN v_own_level THEN public.current_user_scope_id() ELSE p_organization_id END;
END;
$function$;

CREATE FUNCTION public.settings_versions_level_guard_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  IF auth.uid() IS NOT NULL
     AND NOT public.request_role_is_service_v1()
     AND public.current_user_scope_type() IN ('client', 'sender')
     AND (NEW.scope_type NOT IN ('client', 'sender', 'source')
          OR NOT public.access_policy_scope_is_visible_to_current_user_v1(NEW.scope_type, NEW.scope_id)) THEN
    RAISE EXCEPTION 'settings of this level can only be changed by the organization' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.settings_versions_level_guard_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settings_versions_level_guard_v1() TO service_role;

CREATE TRIGGER settings_versions_level_guard_v1
  BEFORE INSERT ON public.settings_versions
  FOR EACH ROW EXECUTE FUNCTION public.settings_versions_level_guard_v1();

COMMIT;
