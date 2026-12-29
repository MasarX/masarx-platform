-- Track 5 OBS-06/OBS-09: read projections and escalation contract.
BEGIN;
CREATE OR REPLACE VIEW public.v_alert_delivery_slo WITH (security_invoker = true) AS
SELECT organization_id, channel, count(*)::integer AS delivery_count,
  count(*) FILTER (WHERE status = 'delivered')::integer AS delivered_count,
  count(*) FILTER (WHERE status IN ('failed','dead_letter'))::integer AS failed_count,
  count(*) FILTER (WHERE status = 'dead_letter')::integer AS dead_letter_count,
  round((100.0 * count(*) FILTER (WHERE status IN ('failed','dead_letter')) / NULLIF(count(*),0))::numeric, 2) AS failure_rate_pct,
  round(percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM (delivered_at - queued_at)) * 1000) FILTER (WHERE delivered_at IS NOT NULL)::numeric, 2) AS p95_latency_ms
FROM public.alert_delivery_events WHERE queued_at >= now() - interval '24 hours' GROUP BY organization_id, channel;

CREATE OR REPLACE VIEW public.v_alert_delivery_dead_letter WITH (security_invoker = true) AS
SELECT id, organization_id, alert_trigger_id, channel, status, attempt_count, error_code, error_message, queued_at, created_at
FROM public.alert_delivery_events WHERE status = 'dead_letter';

CREATE OR REPLACE VIEW public.v_incident_aggregate WITH (security_invoker = true) AS
SELECT i.*, count(DISTINCT l.id)::integer AS linked_alert_count, count(DISTINCT t.id)::integer AS timeline_event_count,
  p.status AS postmortem_status, p.due_at AS postmortem_due_at
FROM public.incidents i
LEFT JOIN public.alert_incident_links l ON l.incident_id = i.id
LEFT JOIN public.incident_timeline t ON t.incident_id = i.id
LEFT JOIN public.postmortems p ON p.incident_id = i.id
GROUP BY i.id, p.status, p.due_at;

CREATE OR REPLACE FUNCTION public.escalation_due_at_v1(p_policy_id uuid, p_started_at timestamptz)
RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT p_started_at + make_interval(secs => COALESCE(MAX(after_seconds), 0)) FROM public.alert_escalation_steps WHERE policy_id = p_policy_id;
$$;

REVOKE ALL ON FUNCTION public.escalation_due_at_v1(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.escalation_due_at_v1(uuid, timestamptz) TO service_role;

COMMENT ON VIEW public.v_alert_delivery_slo IS '24-hour per-channel delivery latency and failure SLO projection.';
COMMENT ON VIEW public.v_alert_delivery_dead_letter IS 'Tenant-scoped delivery failures requiring operator action.';
COMMENT ON VIEW public.v_incident_aggregate IS 'First-class incident aggregate with linked alert and timeline counts.';
REVOKE ALL ON public.v_alert_delivery_slo, public.v_alert_delivery_dead_letter, public.v_incident_aggregate FROM PUBLIC, anon;
GRANT SELECT ON public.v_alert_delivery_slo, public.v_alert_delivery_dead_letter, public.v_incident_aggregate TO authenticated, service_role;
COMMIT;
