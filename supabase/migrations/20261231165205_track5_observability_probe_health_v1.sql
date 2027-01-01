-- Track 5 PR 5A: OBS-01, OBS-02, OPS-08
-- Probe samples are append-only. The worker reads config/ops/service-slos.json via
-- scripts/ops/service-slo-probe-worker.js and uses this schema for durable state.
BEGIN;

CREATE TABLE public.ops_probe_samples (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id TEXT NOT NULL,
  sampled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  success BOOLEAN NOT NULL,
  status_code INTEGER,
  latency_ms INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
  failure_code TEXT CHECK (failure_code IS NULL OR failure_code ~ '^[a-z0-9_]+$'),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT ops_probe_samples_status_check CHECK (status_code IS NULL OR status_code BETWEEN 100 AND 599)
);
CREATE UNIQUE INDEX idx_ops_probe_samples_service_time
  ON public.ops_probe_samples (service_id, sampled_at DESC) INCLUDE (success);
COMMENT ON TABLE public.ops_probe_samples IS 'Append-only service probe observations. Failure details are redacted reason codes.';

CREATE TABLE public.ops_slo_alert_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id TEXT NOT NULL,
  alert_kind TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('fire', 'recovery')),
  state TEXT NOT NULL CHECK (state IN ('firing', 'ok')),
  burn_rate NUMERIC NOT NULL,
  short_burn_rate NUMERIC NOT NULL,
  long_samples INTEGER NOT NULL CHECK (long_samples >= 0),
  short_samples INTEGER NOT NULL CHECK (short_samples >= 0),
  dedupe_key TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX idx_ops_slo_alert_events_lookup
  ON public.ops_slo_alert_events (service_id, alert_kind, occurred_at DESC);
COMMENT ON TABLE public.ops_slo_alert_events IS 'Append-only fire and recovery transitions for service SLO burn alerts.';

CREATE FUNCTION public.reject_ops_probe_mutation()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'ops probe records are append-only';
END;
$$;
REVOKE ALL ON FUNCTION public.reject_ops_probe_mutation() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER ops_probe_samples_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON public.ops_probe_samples
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_ops_probe_mutation();
CREATE TRIGGER ops_slo_alert_events_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON public.ops_slo_alert_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_ops_probe_mutation();

ALTER TABLE public.ops_probe_samples ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_slo_alert_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ops_probe_samples, public.ops_slo_alert_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.ops_probe_samples, public.ops_slo_alert_events TO service_role;
CREATE POLICY ops_probe_samples_service_policy ON public.ops_probe_samples TO service_role USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY ops_slo_alert_events_service_policy ON public.ops_slo_alert_events TO service_role USING (TRUE) WITH CHECK (TRUE);

-- Called in the same transaction as the new samples, under the scheduler lock.
-- Count aligned slots in (start, end]. Never infer a recovery from telemetry gaps.
CREATE FUNCTION public.evaluate_service_slo_burn_rate(p_services jsonb, p_tick timestamptz)
RETURNS void LANGUAGE sql SET search_path = pg_catalog AS $$
  WITH rules AS (
    SELECT s.id, s.uptime_check_interval_s AS step, 1 - s.availability_slo_pct / 100 AS budget,
           a.key AS kind, r.burn_rate AS threshold,
           r.long_window_minutes * 60 AS lo, r.short_window_minutes * 60 AS sh
    FROM jsonb_to_recordset(p_services) AS s(id text, availability_slo_pct numeric,
      uptime_check_interval_s integer, burn_rate_alerts jsonb)
    CROSS JOIN LATERAL jsonb_each(s.burn_rate_alerts) a
    CROSS JOIN LATERAL jsonb_to_record(a.value) AS r(burn_rate numeric,
      long_window_minutes integer, short_window_minutes integer)
  ), rates AS (
    SELECT r.*, stats.*,
      failures / (n * budget) AS long_rate, short_failures / (sn * budget) AS short_rate
    FROM rules r
    CROSS JOIN LATERAL (
      SELECT count(*) AS n, count(*) FILTER (WHERE NOT success) AS failures,
             count(*) FILTER (WHERE recent) AS sn, count(*) FILTER (WHERE recent AND NOT success) AS short_failures
      FROM (
        SELECT success, sampled_at > p_tick - make_interval(secs => r.sh) AS recent
        FROM public.ops_probe_samples
        WHERE service_id = r.id AND sampled_at > p_tick - make_interval(secs => r.lo)
          AND sampled_at <= p_tick AND mod(extract(epoch FROM sampled_at), r.step) = 0
      ) samples
    ) stats
    WHERE n * step = lo AND sn * step = sh
  ), decisions AS (
    SELECT rates.*, CASE WHEN long_rate >= threshold AND short_rate >= threshold
      THEN 'firing' ELSE 'ok' END AS next_state FROM rates
  )
  INSERT INTO public.ops_slo_alert_events(service_id, alert_kind, event_type, state, burn_rate,
    short_burn_rate, long_samples, short_samples, dedupe_key, occurred_at)
  SELECT d.id, kind, CASE WHEN next_state = 'firing' THEN 'fire' ELSE 'recovery' END,
    next_state, long_rate, short_rate, n, sn, concat_ws(':', d.id, kind, next_state, extract(epoch FROM p_tick)), p_tick
  FROM decisions d
  LEFT JOIN LATERAL (
    SELECT state, occurred_at FROM public.ops_slo_alert_events
    WHERE service_id = d.id AND alert_kind = d.kind ORDER BY occurred_at DESC LIMIT 1
  ) previous ON TRUE
  WHERE next_state <> coalesce(previous.state, 'ok') AND (occurred_at IS NULL OR occurred_at < p_tick)
  ON CONFLICT DO NOTHING;
$$;
REVOKE ALL ON FUNCTION public.evaluate_service_slo_burn_rate(jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.evaluate_service_slo_burn_rate(jsonb, timestamptz) TO service_role;
COMMIT;
