-- Figures for the Console home over the period the user picks.
--
-- The home strip read kpi_rollups_daily. Nothing writes that table after the migration that seeded it, so
-- its numbers never moved and the time range had nothing to act on. These figures are counted from the
-- records themselves.
--
-- A period figure comes with the same count for the period just before. A figure of now has no previous.
-- A group the caller cannot read is left out: shipments.read, tasks.read, and the route run list rule.
-- Delivered counts shipments whose status is delivered now, by the time that status was set.
--
-- Tenant scope only; a platform user may name an organization or read all. No table or index changes.
-- Effective grants: authenticated and service_role on public and api ui_dashboard_period_figures_v1; none
-- for PUBLIC or anon.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE OR REPLACE FUNCTION public.ui_dashboard_period_figures_v1(
  p_window_minutes INTEGER,
  p_organization_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_platform BOOLEAN := COALESCE(public.is_platform_user(), FALSE);
  v_org UUID := COALESCE(p_organization_id, public.current_user_org_id());
  v_to TIMESTAMPTZ := now();
  v_from TIMESTAMPTZ;
  v_before TIMESTAMPTZ;
  v_figures JSONB := '[]'::jsonb;
  v_runs JSONB;
  v_row RECORD;
BEGIN
  IF auth.uid() IS NULL OR NOT (v_platform OR COALESCE(
    public.current_user_scope_type() = 'tenant' AND v_org = public.current_user_org_id(), FALSE
  )) THEN
    RAISE EXCEPTION 'ui_dashboard_period_figures_v1 requires a user of the organization' USING ERRCODE = '42501';
  END IF;
  IF p_window_minutes IS NULL OR p_window_minutes NOT BETWEEN 1 AND 44640 THEN
    RAISE EXCEPTION 'ui_dashboard_period_figures_v1 window must be 1 minute to 31 days' USING ERRCODE = '22023';
  END IF;
  v_from := v_to - make_interval(mins => p_window_minutes);
  v_before := v_from - make_interval(mins => p_window_minutes);

  IF public.user_has_resource_capability_v1('shipments', 'read') THEN
    SELECT count(*) FILTER (WHERE s.created_at >= v_from) AS created,
           count(*) FILTER (WHERE s.created_at >= v_before AND s.created_at < v_from) AS created_before,
           count(*) FILTER (WHERE s.status = 'delivered' AND s.status_updated_at >= v_from) AS delivered,
           count(*) FILTER (WHERE s.status = 'delivered' AND s.status_updated_at >= v_before
                              AND s.status_updated_at < v_from) AS delivered_before,
           count(*) FILTER (WHERE s.status = 'out_for_delivery') AS on_the_way
      INTO v_row
      FROM public.shipments s
     WHERE (v_org IS NULL OR s.organization_id = v_org)
       AND s.service_type IS DISTINCT FROM 'pickup'
       AND (s.created_at >= v_before OR s.status_updated_at >= v_before OR s.status = 'out_for_delivery');
    v_figures := v_figures || jsonb_build_array(
      jsonb_build_object('key', 'shipments_created', 'value', v_row.created, 'previous', v_row.created_before),
      jsonb_build_object('key', 'shipments_delivered', 'value', v_row.delivered, 'previous', v_row.delivered_before),
      jsonb_build_object('key', 'out_for_delivery_now', 'value', v_row.on_the_way)
    );
  END IF;

  IF public.user_has_resource_capability_v1('tasks', 'read') THEN
    SELECT count(*) FILTER (WHERE t.created_at >= v_from) AS raised,
           count(*) FILTER (WHERE t.created_at < v_from) AS raised_before
      INTO v_row
      FROM public.tasks t
     WHERE (v_org IS NULL OR t.organization_id = v_org)
       AND t.task_type_key = 'dispatch_exception_review'
       AND t.created_at >= v_before;
    v_figures := v_figures || jsonb_build_array(
      jsonb_build_object('key', 'delivery_problems', 'value', v_row.raised, 'previous', v_row.raised_before)
    );
  END IF;

  -- The rule of the route run list for someone who is not a driver on the run.
  IF public.route_run_actor_can_read_v1(v_org, NULL, NULL) THEN
    SELECT count(*) FILTER (WHERE r.status = 'completed' AND r.finished_at >= v_from) AS completed,
           count(*) FILTER (WHERE r.status = 'completed' AND r.finished_at >= v_before
                              AND r.finished_at < v_from) AS completed_before,
           count(*) FILTER (WHERE r.status = 'in_progress') AS on_the_road
      INTO v_row
      FROM (SELECT rr.status, COALESCE(rr.ended_at, rr.updated_at) AS finished_at
              FROM public.route_runs rr
             WHERE v_org IS NULL OR rr.organization_id = v_org) r;
    v_figures := v_figures || jsonb_build_array(
      jsonb_build_object('key', 'runs_completed', 'value', v_row.completed, 'previous', v_row.completed_before),
      jsonb_build_object('key', 'runs_on_the_road_now', 'value', v_row.on_the_road)
    );

    -- Open runs, and the runs that finished in the period.
    SELECT COALESCE(jsonb_object_agg(c.status, c.total), '{}'::jsonb)
      INTO v_runs
      FROM (SELECT rr.status, count(*) AS total
              FROM public.route_runs rr
             WHERE (v_org IS NULL OR rr.organization_id = v_org)
               AND (rr.status NOT IN ('completed', 'canceled', 'cancelled')
                    OR COALESCE(rr.ended_at, rr.updated_at) >= v_from)
             GROUP BY rr.status) c;
  END IF;

  RETURN jsonb_build_object('from', v_from, 'to', v_to, 'figures', v_figures, 'route_runs', v_runs);
END;
$function$;

COMMENT ON FUNCTION public.ui_dashboard_period_figures_v1(INTEGER, UUID)
  IS 'Console home figures over the last p_window_minutes with the period before, and route runs by status. Tenant scope; each group needs its read capability.';

REVOKE ALL ON FUNCTION public.ui_dashboard_period_figures_v1(INTEGER, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_dashboard_period_figures_v1(INTEGER, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.ui_dashboard_period_figures_v1(
  p_window_minutes INTEGER,
  p_organization_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.ui_dashboard_period_figures_v1(p_window_minutes, p_organization_id);
$function$;

COMMENT ON FUNCTION api.ui_dashboard_period_figures_v1(INTEGER, UUID)
  IS 'api-schema wrapper exposing public.ui_dashboard_period_figures_v1 to browser clients.';

REVOKE ALL ON FUNCTION api.ui_dashboard_period_figures_v1(INTEGER, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.ui_dashboard_period_figures_v1(INTEGER, UUID) TO authenticated, service_role;

COMMIT;
