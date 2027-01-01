-- Track 5 OBS-06/OBS-09: read projections and escalation contract.
BEGIN;
CREATE OR REPLACE VIEW public.v_alert_delivery_slo WITH (security_invoker = true) AS
SELECT organization_id, channel, count(*)::integer AS delivery_count,
  count(*) FILTER (WHERE status = 'delivered')::integer AS delivered_count,
  count(*) FILTER (WHERE status IN ('failed','dead_letter'))::integer AS failed_count,
  count(*) FILTER (WHERE status = 'dead_letter')::integer AS dead_letter_count,
  round((100.0 * count(*) FILTER (WHERE status IN ('failed','dead_letter')) / NULLIF(count(*),0))::numeric, 2) AS failure_rate_pct,
  round(percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM (delivered_at - queued_at)) * 1000) FILTER (WHERE status = 'delivered')::numeric, 2) AS p95_latency_ms
FROM public.alert_delivery_events WHERE queued_at >= now() - interval '24 hours' AND queued_at <= now() GROUP BY organization_id, channel;

CREATE OR REPLACE VIEW public.v_alert_delivery_dead_letter WITH (security_invoker = true) AS
SELECT id, organization_id, alert_trigger_id, channel, status, attempt_count, error_code, queued_at, created_at
FROM public.alert_delivery_events WHERE status = 'dead_letter';

CREATE OR REPLACE VIEW public.v_incident_aggregate WITH (security_invoker = true) AS
SELECT i.*,
  (SELECT count(*)::integer FROM public.alert_incident_links l WHERE l.incident_id = i.id) AS linked_alert_count,
  (SELECT count(*)::integer FROM public.incident_timeline t WHERE t.incident_id = i.id) AS timeline_event_count,
  p.status AS postmortem_status, p.due_at AS postmortem_due_at
FROM public.incidents i LEFT JOIN public.postmortems p ON p.incident_id = i.id;

CREATE OR REPLACE FUNCTION public.escalation_due_at_v1(p_policy_id uuid, p_started_at timestamptz)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT p_started_at + make_interval(secs => MIN(s.after_seconds))
  FROM public.alert_escalation_steps s JOIN public.alert_escalation_policies p ON p.id = s.policy_id
  WHERE p.id = p_policy_id AND p.enabled;
$$;

REVOKE ALL ON FUNCTION public.escalation_due_at_v1(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.escalation_due_at_v1(uuid, timestamptz) TO service_role;

COMMENT ON VIEW public.v_alert_delivery_slo IS '24-hour per-channel delivery latency and failure SLO projection.';
COMMENT ON VIEW public.v_alert_delivery_dead_letter IS 'Tenant-scoped delivery failures requiring operator action.';
COMMENT ON VIEW public.v_incident_aggregate IS 'First-class incident aggregate with linked alert and timeline counts.';
REVOKE ALL ON public.v_alert_delivery_slo, public.v_alert_delivery_dead_letter, public.v_incident_aggregate FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.v_alert_delivery_slo, public.v_alert_delivery_dead_letter, public.v_incident_aggregate TO authenticated, service_role;
-- Only these projections are exposed to the Console. Invoker RLS applies to every branch.
CREATE FUNCTION api.list_alert_operations_v1(p_resource text, p_limit integer, p_offset integer, p_incident_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF public.alert_access_v1(false) IS NULL AND NOT coalesce(public.is_platform_user() AND public.user_has_capability_v1('alerts.read'), false) THEN
    RAISE EXCEPTION 'Alert read access required' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_offset IS NULL OR p_offset < 0 THEN
    RAISE EXCEPTION 'Invalid alert page' USING ERRCODE = '22023';
  END IF;
  RETURN (
    WITH records AS (
      SELECT to_jsonb(s) AS item FROM public.alert_silences s WHERE p_resource='alert_silences' AND revoked_at IS NULL
      UNION ALL SELECT to_jsonb(w) FROM public.alert_maintenance_windows w WHERE p_resource='alert_maintenance_windows' AND cancelled_at IS NULL
      UNION ALL SELECT to_jsonb(p) FROM public.alert_escalation_policies p WHERE p_resource='alert_escalation_policies' AND enabled
      UNION ALL SELECT to_jsonb(s) FROM (SELECT id,organization_id,policy_id,step_order,after_seconds,channel,created_at
        FROM public.alert_escalation_steps WHERE p_resource='alert_escalation_steps') s
      UNION ALL SELECT to_jsonb(d) FROM public.v_alert_delivery_slo d WHERE p_resource='alert_delivery_slo'
      UNION ALL SELECT to_jsonb(d) FROM public.v_alert_delivery_dead_letter d WHERE p_resource='alert_delivery_dead_letter'
      UNION ALL SELECT to_jsonb(i) FROM public.v_incident_aggregate i WHERE p_resource='incident_aggregate'
      UNION ALL SELECT to_jsonb(t) FROM (SELECT id,organization_id,incident_id,event_type,summary,occurred_at,created_at
        FROM public.incident_timeline WHERE p_resource='incident_timeline' AND incident_id=p_incident_id) t
      UNION ALL SELECT to_jsonb(l) FROM public.alert_incident_links l WHERE p_resource='alert_incident_links' AND l.incident_id=p_incident_id
      UNION ALL SELECT to_jsonb(p) FROM public.postmortems p WHERE p_resource='postmortems' AND p.incident_id=p_incident_id
    ), page AS (
      SELECT item FROM records ORDER BY item->>'created_at' DESC, item->>'organization_id', coalesce(item->>'id',item->>'channel')
      LIMIT p_limit OFFSET p_offset
    )
    SELECT jsonb_build_object('rows', coalesce((SELECT jsonb_agg(item) FROM page),'[]'::jsonb), 'total', (SELECT count(*) FROM records))
  );
END $$;
REVOKE ALL ON FUNCTION api.list_alert_operations_v1(text,integer,integer,uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.list_alert_operations_v1(text,integer,integer,uuid) TO authenticated;
COMMIT;
