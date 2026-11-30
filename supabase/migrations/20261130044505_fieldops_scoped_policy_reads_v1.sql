BEGIN;
SET LOCAL lock_timeout = '30s';

-- Fixed-category API functions share one caller-bound settings read.
CREATE FUNCTION public.resolve_fieldops_policy_row_v1(p_category TEXT, p_context JSONB)
RETURNS TABLE (
  settings_id UUID, settings_version_id UUID, scope_type TEXT, scope_id UUID,
  value JSONB, version INTEGER, scope_path JSONB
)
LANGUAGE plpgsql
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_context JSONB := COALESCE(p_context, '{}'::jsonb);
  v_caller_org UUID := public.current_user_org_id();
BEGIN
  IF current_setting('role', TRUE) IS DISTINCT FROM 'authenticated' OR v_caller_org IS NULL THEN
    RAISE EXCEPTION 'FieldOps policy requires an active tenant caller' USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(v_context) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'FieldOps policy context must be a JSON object' USING ERRCODE = '22023';
  END IF;

  IF v_context ? 'organization_id'
     AND public.mapping_studio_try_uuid_v1(v_context ->> 'organization_id') IS DISTINCT FROM v_caller_org THEN
    RAISE EXCEPTION 'Policy context is outside the permitted organization scope' USING ERRCODE = '42501';
  END IF;

  v_context := v_context || jsonb_build_object('organization_id', v_caller_org);
  PERFORM public.settings_policy_assert_context_scope_v1(p_category, v_context, p_bound_org => v_caller_org);

  RETURN QUERY
  SELECT * FROM public.resolve_settings_row_from_bound_policy_context_v1(p_category, v_context);
END;
$function$;

REVOKE ALL ON FUNCTION public.resolve_fieldops_policy_row_v1(TEXT, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;

-- PostgREST serves the api schema. Preserve the existing pickup policy resolver.
CREATE FUNCTION api.resolve_pickup_policy(p_context JSONB)
RETURNS TABLE (
  settings_id UUID, settings_version_id UUID, scope_type TEXT, scope_id UUID,
  value JSONB, version INTEGER, scope_path JSONB
)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT * FROM public.resolve_pickup_policy(p_context);
$function$;

REVOKE ALL ON FUNCTION api.resolve_pickup_policy(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.resolve_pickup_policy(JSONB) TO authenticated, service_role;

CREATE FUNCTION api.resolve_delivery_slot_policy_v1(p_context JSONB)
RETURNS TABLE (
  settings_id UUID, settings_version_id UUID, scope_type TEXT, scope_id UUID,
  value JSONB, version INTEGER, scope_path JSONB
)
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT * FROM public.resolve_fieldops_policy_row_v1('delivery_slot_policy', p_context);
$function$;

REVOKE ALL ON FUNCTION api.resolve_delivery_slot_policy_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.resolve_delivery_slot_policy_v1(JSONB) TO authenticated;

CREATE FUNCTION api.resolve_mobile_damage_severity_policy_v1(p_context JSONB)
RETURNS TABLE (
  settings_id UUID, settings_version_id UUID, scope_type TEXT, scope_id UUID,
  value JSONB, version INTEGER, scope_path JSONB
)
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT * FROM public.resolve_fieldops_policy_row_v1('mobile_damage_severity_policy', p_context);
$function$;

REVOKE ALL ON FUNCTION api.resolve_mobile_damage_severity_policy_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.resolve_mobile_damage_severity_policy_v1(JSONB) TO authenticated;

CREATE FUNCTION api.resolve_mobile_incident_policy_v1(p_context JSONB)
RETURNS TABLE (
  settings_id UUID, settings_version_id UUID, scope_type TEXT, scope_id UUID,
  value JSONB, version INTEGER, scope_path JSONB
)
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT * FROM public.resolve_fieldops_policy_row_v1('mobile_incident_policy', p_context);
$function$;

REVOKE ALL ON FUNCTION api.resolve_mobile_incident_policy_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.resolve_mobile_incident_policy_v1(JSONB) TO authenticated;

CREATE FUNCTION api.resolve_mobile_loader_policy_v1(p_context JSONB)
RETURNS TABLE (
  settings_id UUID, settings_version_id UUID, scope_type TEXT, scope_id UUID,
  value JSONB, version INTEGER, scope_path JSONB
)
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT * FROM public.resolve_fieldops_policy_row_v1('mobile_loader_policy', p_context);
$function$;

REVOKE ALL ON FUNCTION api.resolve_mobile_loader_policy_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.resolve_mobile_loader_policy_v1(JSONB) TO authenticated;

CREATE FUNCTION api.resolve_mobile_pod_policy_v1(p_context JSONB)
RETURNS TABLE (
  settings_id UUID, settings_version_id UUID, scope_type TEXT, scope_id UUID,
  value JSONB, version INTEGER, scope_path JSONB
)
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT * FROM public.resolve_fieldops_policy_row_v1('mobile_pod_policy', p_context);
$function$;

REVOKE ALL ON FUNCTION api.resolve_mobile_pod_policy_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.resolve_mobile_pod_policy_v1(JSONB) TO authenticated;

COMMIT;
