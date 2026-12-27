-- Dispatch shows the stops a driver asked to hand over. The request is a dispatch_exception_review task whose details
-- sit in tasks.metadata, which the task list does not return on purpose, so Dispatch never saw one.
--
-- ui_route_stop_handover_requests_v1 returns only what a dispatcher needs to answer: the stop, its tracking number,
-- who asks, who should take it, why and when. One run at a time, only requests still open and only while the stop is
-- still on that run, so a request leaves the list once the stop has moved.
--
-- Who may: staff of the run's organization who can move stops (routes.write), and platform staff. Drivers cannot read
-- each other's requests. A run of another organization answers like a run that does not exist.
--
-- Effective grants: EXECUTE on ui_route_stop_handover_requests_v1, in public and api, to authenticated and service_role.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.ui_route_stop_handover_requests_v1(p_route_run_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org uuid;
BEGIN
  SELECT rr.organization_id INTO v_org FROM public.route_runs rr WHERE rr.id = p_route_run_id;
  IF NOT public.request_role_is_service_v1() AND (auth.uid() IS NULL OR v_org IS NULL OR NOT (
       public.is_platform_user()
       OR (public.current_user_scope_type() = 'tenant' AND v_org = public.current_user_org_id()))) THEN
    RAISE EXCEPTION 'route_stop_handover_requests_forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('routes.write', 'tenant', v_org);

  RETURN (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', t.id,
      'route_stop_id', rs.id,
      'shipment_id', rs.shipment_id,
      'tracking_number', s.tracking_number,
      'requested_by_user_id', t.metadata->>'requested_by_user_id',
      'target_driver_user_id', target.id,
      'target_driver_name', COALESCE(NULLIF(btrim(target.full_name), ''), target.email),
      'reason', COALESCE(NULLIF(btrim(t.metadata->>'reason'), ''), NULLIF(btrim(t.metadata->>'exception_notes'), '')),
      'created_at', t.created_at
    ) ORDER BY t.created_at DESC, t.id DESC), '[]'::jsonb)
    FROM public.route_stops rs
    JOIN public.tasks t
      ON t.organization_id = v_org AND t.resource_type = 'route_stop' AND t.resource_id = rs.id
     AND t.status NOT IN ('completed', 'cancelled', 'canceled')
     AND (t.metadata->>'mobile_v2_reassign_request' = 'true' OR t.metadata ? 'fieldops_reassignment_request_id')
     AND COALESCE(t.metadata->>'source_route_run_id', t.metadata->>'route_run_id') = p_route_run_id::text
    JOIN public.task_types tt ON tt.id = t.task_type_id AND tt.key = 'dispatch_exception_review'
    LEFT JOIN public.shipments s ON s.id = rs.shipment_id AND s.organization_id = v_org
    LEFT JOIN public.users target
      ON target.id::text = t.metadata->>'target_driver_user_id' AND target.organization_id = v_org
    WHERE rs.route_run_id = p_route_run_id AND rs.organization_id = v_org
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_route_stop_handover_requests_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_route_stop_handover_requests_v1(uuid) TO authenticated, service_role;

CREATE FUNCTION api.ui_route_stop_handover_requests_v1(p_route_run_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_route_stop_handover_requests_v1($1); $function$;
REVOKE ALL ON FUNCTION api.ui_route_stop_handover_requests_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_route_stop_handover_requests_v1(uuid) TO authenticated, service_role;

COMMIT;
