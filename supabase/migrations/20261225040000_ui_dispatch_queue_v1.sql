BEGIN;

CREATE FUNCTION api.ui_dispatch_queue_v1(
  p_queue text,
  p_as_of timestamptz,
  p_time_zone text DEFAULT NULL,
  p_limit integer DEFAULT 0,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
SET row_security TO on
AS $function$
DECLARE
  tenant_id uuid := public.current_user_org_id();
  local_day date;
  result jsonb;
BEGIN
  IF tenant_id IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'tenant' THEN
    RAISE EXCEPTION 'Tenant scope required' USING ERRCODE = '42501';
  END IF;
  IF p_as_of IS NULL OR NOT isfinite(p_as_of) OR p_limit IS NULL OR p_limit NOT BETWEEN 0 AND 100
     OR p_offset IS NULL OR p_offset < 0 THEN
    RAISE EXCEPTION 'Invalid dispatch cutoff or page' USING ERRCODE = '22023';
  END IF;

  CASE p_queue
    WHEN 'pickups_due_today' THEN
      PERFORM public.assert_capability_v1('shipments.read', 'tenant', tenant_id);
      IF nullif(btrim(p_time_zone), '') IS NULL THEN
        RAISE EXCEPTION 'Pickup time zone required' USING ERRCODE = '22023';
      END IF;
      local_day := (p_as_of AT TIME ZONE p_time_zone)::date;
    WHEN 'late_routes' THEN
      PERFORM public.assert_capability_v1('routes.read', 'tenant', tenant_id);
    ELSE
      RAISE EXCEPTION 'Unknown dispatch queue' USING ERRCODE = '22023';
  END CASE;

  -- Count before paging, including when the requested page is empty.
  WITH matches AS MATERIALIZED (
    SELECT p.shipment_id AS id, p.tracking_number, p.status, p.requested_window_start_at AS due_at
    FROM api.pickup_requests p
    WHERE p_queue = 'pickups_due_today' AND p.organization_id = tenant_id
      AND p.status IN ('pending', 'pickup_requested', 'scheduled', 'pickup_scheduled', 'assigned')
      AND p.requested_window_start_at >= (local_day::timestamp AT TIME ZONE p_time_zone)
      AND p.requested_window_start_at < ((local_day + 1)::timestamp AT TIME ZONE p_time_zone)
    UNION ALL
    SELECT r.id, NULL, r.status,
      CASE WHEN r.status = 'planned' THEN r.planned_start_at ELSE r.planned_end_at END
    FROM api.route_runs r
    WHERE p_queue = 'late_routes' AND r.organization_id = tenant_id AND r.ended_at IS NULL
      AND ((r.status = 'planned' AND r.started_at IS NULL AND r.planned_start_at < p_as_of)
        OR (r.status = 'in_progress' AND r.planned_end_at < p_as_of))
  ), page AS (
    SELECT * FROM matches ORDER BY due_at, id LIMIT p_limit OFFSET p_offset
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM matches),
    'items', COALESCE(jsonb_agg(page ORDER BY due_at, id), '[]'::jsonb)
  ) INTO result FROM page;
  RETURN result;
END;
$function$;

REVOKE ALL ON FUNCTION api.ui_dispatch_queue_v1(text, timestamptz, text, integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_dispatch_queue_v1(text, timestamptz, text, integer, integer)
  TO authenticated;

COMMIT;
