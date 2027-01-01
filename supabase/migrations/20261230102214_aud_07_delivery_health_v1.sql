BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE OR REPLACE FUNCTION public.ui_audit_delivery_health_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_org UUID; v_result JSONB;
BEGIN
  v_org := CASE WHEN public.request_role_is_service_v1() THEN p_organization_id
    ELSE public.audit_reader_org_v1(p_organization_id) END;
  IF NOT public.request_role_is_service_v1()
     AND NOT COALESCE(public.user_has_capability_v1('audit_log.read'), FALSE) THEN
    RAISE EXCEPTION 'Capability denied: audit_log.read' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_build_object(
    'organization_id', v_org,
    'counts', jsonb_build_object(
      'awaiting_signature', count(*) FILTER (WHERE status = 'awaiting_signature'),
      'pending', count(*) FILTER (WHERE status = 'pending'),
      'in_flight', count(*) FILTER (WHERE status = 'in_flight'),
      'succeeded', count(*) FILTER (WHERE status = 'succeeded'),
      'dead', count(*) FILTER (WHERE status = 'dead')),
    'copy', jsonb_build_object('en', 'Audit delivery health', 'ar', 'حالة تسليم سجل التدقيق'))
  INTO v_result FROM public.audit_delivery_outbox WHERE v_org IS NULL OR organization_id = v_org;
  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_audit_delivery_health_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_audit_delivery_health_v1(UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.ui_audit_delivery_health_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_audit_delivery_health_v1(p_organization_id); $function$;
REVOKE ALL ON FUNCTION api.ui_audit_delivery_health_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.ui_audit_delivery_health_v1(UUID) TO authenticated, service_role;

COMMIT;
