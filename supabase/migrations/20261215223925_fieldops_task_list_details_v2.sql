BEGIN;
SET LOCAL lock_timeout = '30s';

CREATE FUNCTION public.resolve_fieldops_tasks_v2(
  p_active_role TEXT DEFAULT 'driver',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (
  task_id TEXT, type TEXT, title TEXT, sub TEXT,
  urgency TEXT, cta TEXT, route TEXT, eta_iso TIMESTAMPTZ,
  priority INT, area TEXT, code TEXT, action TEXT, tone TEXT, meta JSONB
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
  -- Start with the authorized v1 rows so both versions share role, assignment
  -- and visibility checks. Enrich only the driver and rider stop rows.
  SELECT t.task_id, t.type, t.title, t.sub, t.urgency, t.cta, t.route, t.eta_iso,
    t.priority, t.area, t.code, t.action, t.tone,
    t.meta || jsonb_strip_nulls(jsonb_build_object(
      'window_end_at', rs.planned_window_end_at,
      'district', NULLIF(btrim(a.district), ''),
      'street', NULLIF(btrim(a.normalized_line1), ''),
      'customer_name', NULLIF(btrim(r.name), '')
    ))
  FROM public.resolve_fieldops_tasks_v1(p_active_role, p_context) WITH ORDINALITY t
  LEFT JOIN public.route_stops rs
    ON rs.id = CASE
      WHEN lower(btrim(COALESCE(p_active_role, 'driver'))) IN ('driver', 'rider')
        AND t.task_id LIKE 'stop:%'
      THEN substr(t.task_id, 6)::uuid
    END
    AND rs.organization_id = public.current_user_org_id()
  LEFT JOIN public.shipments s
    ON s.id = rs.shipment_id
    AND s.client_id = rs.client_id
    AND s.organization_id = rs.organization_id
  -- Match the stop detail's address selection and recipient display source.
  LEFT JOIN public.addresses a
    ON a.id = CASE WHEN rs.stop_kind = 'pickup' THEN s.origin_address_id ELSE s.destination_address_id END
    AND a.client_id = s.client_id
    AND a.organization_id = s.organization_id
  LEFT JOIN public.recipients r
    ON r.id = s.recipient_id
    AND r.client_id = s.client_id
    AND r.organization_id = s.organization_id
  ORDER BY t.ordinality;
$function$;

REVOKE ALL ON FUNCTION public.resolve_fieldops_tasks_v2(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_tasks_v2(TEXT, JSONB) TO authenticated, service_role;

CREATE FUNCTION api.resolve_fieldops_tasks_v2(
  p_active_role TEXT DEFAULT 'driver',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (
  task_id TEXT, type TEXT, title TEXT, sub TEXT,
  urgency TEXT, cta TEXT, route TEXT, eta_iso TIMESTAMPTZ,
  priority INT, area TEXT, code TEXT, action TEXT, tone TEXT, meta JSONB
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT * FROM public.resolve_fieldops_tasks_v2(p_active_role, p_context);
$function$;

REVOKE ALL ON FUNCTION api.resolve_fieldops_tasks_v2(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.resolve_fieldops_tasks_v2(TEXT, JSONB) TO authenticated, service_role;

COMMIT;
