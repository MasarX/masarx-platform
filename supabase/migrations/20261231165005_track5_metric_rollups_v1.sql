-- Track 5 PR 5D: continuous infrastructure and tenant metric rollups.
-- Raw observations are redacted, append-only inputs. Rollup and alert behavior
-- is controlled by rows so a tenant can tune thresholds without code changes.
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('20261231165005_track5_metric_rollups_v1'));
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.ops_metric_rollup_config (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES public.organizations(id) ON DELETE CASCADE,
  metric_key text NOT NULL CHECK (metric_key ~ '^[a-z][a-z0-9_]{2,80}$'),
  window_seconds integer NOT NULL DEFAULT 300 CHECK (window_seconds BETWEEN 60 AND 86400),
  min_samples integer NOT NULL DEFAULT 1 CHECK (min_samples > 0),
  warn_threshold numeric CHECK (warn_threshold IS NULL OR warn_threshold >= 0),
  critical_threshold numeric CHECK (critical_threshold IS NULL OR critical_threshold >= 0),
  threshold_field text NOT NULL DEFAULT 'p95' CHECK (threshold_field IN ('p95','error_rate','max_value','avg_value')),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (organization_id, metric_key)
);

CREATE TABLE IF NOT EXISTS public.ops_metric_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES public.organizations(id) ON DELETE CASCADE,
  metric_key text NOT NULL CHECK (metric_key ~ '^[a-z][a-z0-9_]{2,80}$'),
  observed_at timestamptz NOT NULL DEFAULT now(),
  value numeric NOT NULL CHECK (value >= 0),
  outcome text NOT NULL DEFAULT 'ok' CHECK (outcome IN ('ok','error')),
  dimensions jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    dimensions = '{}' OR (dimensions = jsonb_build_object('resource_key', dimensions->>'resource_key')
      AND coalesce(dimensions->>'resource_key' ~ '^[a-zA-Z0-9_.:-]{1,128}$', false))),
  source text NOT NULL CHECK (source ~ '^[a-z][a-z0-9_.-]{1,80}$'),
  dedupe_key text CHECK (octet_length(dedupe_key) <= 512),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ops_metric_observations_dedupe_idx
  ON public.ops_metric_observations (dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ops_metric_observations_metric_time_idx
  ON public.ops_metric_observations (metric_key, observed_at DESC, organization_id);

CREATE INDEX IF NOT EXISTS ops_metric_webhook_completion_idx ON public.webhook_inbox
  (processed_at)
  WHERE processing_status IN ('succeeded','processed','failed','dead_letter');

CREATE TABLE IF NOT EXISTS public.ops_metric_rollups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES public.organizations(id) ON DELETE CASCADE,
  metric_key text NOT NULL,
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL,
  dimensions jsonb NOT NULL DEFAULT '{}'::jsonb,
  sample_count integer NOT NULL CHECK (sample_count >= 0),
  p50 numeric,
  p95 numeric,
  p99 numeric,
  avg_value numeric,
  max_value numeric,
  error_rate numeric NOT NULL DEFAULT 0 CHECK (error_rate BETWEEN 0 AND 1),
  generated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (organization_id, metric_key, window_start, dimensions)
);
CREATE INDEX IF NOT EXISTS ops_metric_rollups_lookup_idx
  ON public.ops_metric_rollups (organization_id, metric_key, window_end DESC);

CREATE TABLE IF NOT EXISTS public.ops_metric_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES public.organizations(id) ON DELETE CASCADE,
  metric_key text NOT NULL,
  rollup_id uuid NOT NULL UNIQUE REFERENCES public.ops_metric_rollups(id) ON DELETE CASCADE,
  severity text NOT NULL CHECK (severity IN ('warning','critical')),
  observed_value numeric NOT NULL,
  threshold numeric NOT NULL,
  window_end timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  dedupe_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE INDEX IF NOT EXISTS ops_metric_alerts_owner_idx
  ON public.ops_metric_alerts (organization_id, status, created_at DESC);

CREATE TRIGGER trg_ops_metric_rollup_config_set_updated_at BEFORE UPDATE ON public.ops_metric_rollup_config
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'ops_metric_rollup_config', true, true, false, 'Metric windows and tenant thresholds.'),
       ('public', 'ops_metric_observations', true, false, false, 'Redacted service observations.'),
       ('public', 'ops_metric_rollups', false, false, false, 'Derived windows timestamped by generated_at.'),
       ('public', 'ops_metric_alerts', true, false, false, 'Per-resource threshold crossings.');

INSERT INTO public.ops_metric_rollup_config
  (organization_id, metric_key, window_seconds, min_samples, warn_threshold, critical_threshold, threshold_field)
VALUES
  (NULL, 'request_latency', 300, 5, 500, 1000, 'p95'),
  (NULL, 'db_query_latency', 300, 5, 250, 500, 'p95'),
  (NULL, 'db_pool_utilization', 300, 1, 0.75, 0.90, 'max_value'),
  (NULL, 'db_wal_bytes', 300, 1, 50000000, 100000000, 'max_value'),
  (NULL, 'db_partition_health', 300, 1, 1, 1, 'error_rate'),
  (NULL, 'edge_invocation', 300, 5, 500, 1000, 'p95'),
  (NULL, 'queue_dwell', 300, 5, 30000, 60000, 'p95'),
  (NULL, 'queue_lag', 300, 1, 30000, 120000, 'max_value'),
  (NULL, 'webhook_failure_rate', 300, 5, 0.02, 0.05, 'error_rate'),
  (NULL, 'tenant_resource_usage', 300, 1, 0.80, 0.95, 'max_value')
ON CONFLICT (organization_id, metric_key) DO NOTHING;

-- Only the worker owns these high-water marks. No statement text or identifiers are stored.
CREATE TABLE public.ops_metric_counter_state (
  metric_key text PRIMARY KEY, sampled_at timestamptz NOT NULL, reset_at timestamptz,
  total numeric NOT NULL, calls numeric, evictions bigint
);
ALTER TABLE public.ops_metric_counter_state ENABLE ROW LEVEL SECURITY;
CREATE POLICY ops_metric_counter_service ON public.ops_metric_counter_state FOR ALL TO service_role USING (true) WITH CHECK (true);
REVOKE ALL ON public.ops_metric_counter_state FROM PUBLIC, anon, authenticated, ui_rpc_executor, service_role;
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public','ops_metric_counter_state',false,false,false,'Latest aggregate counters timestamped by sampled_at.');

-- Serialized by the worker lock. A first sample, reset or statement eviction establishes a new baseline.
CREATE FUNCTION public.ops_metric_interval_v1(p_key text, p_at timestamptz, p_reset timestamptz,
  p_total numeric, p_calls numeric DEFAULT NULL, p_evictions bigint DEFAULT NULL)
RETURNS numeric LANGUAGE plpgsql VOLATILE SET search_path TO pg_catalog, pg_temp AS $$
DECLARE prior public.ops_metric_counter_state%ROWTYPE;
BEGIN
  SELECT * INTO prior FROM public.ops_metric_counter_state WHERE metric_key = p_key;
  IF prior.sampled_at >= p_at THEN RETURN NULL; END IF;
  INSERT INTO public.ops_metric_counter_state(metric_key,sampled_at,reset_at,total,calls,evictions)
  VALUES (p_key,p_at,p_reset,p_total,p_calls,p_evictions)
  ON CONFLICT (metric_key) DO UPDATE SET sampled_at=p_at, reset_at=p_reset, total=p_total, calls=p_calls, evictions=p_evictions;
  IF prior.sampled_at IS NULL OR prior.reset_at IS DISTINCT FROM p_reset
     OR prior.evictions IS DISTINCT FROM p_evictions OR p_total < prior.total THEN RETURN NULL; END IF;
  IF p_calls IS NULL THEN RETURN p_total - prior.total; END IF;
  IF p_calls > prior.calls THEN RETURN (p_total - prior.total) / (p_calls - prior.calls); END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.ops_metric_interval_v1(text,timestamptz,timestamptz,numeric,numeric,bigint)
  FROM PUBLIC, anon, authenticated, ui_rpc_executor, service_role;

ALTER TABLE public.ops_metric_rollup_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_metric_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_metric_rollups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_metric_alerts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ops_metric_rollup_config, public.ops_metric_observations,
  public.ops_metric_rollups, public.ops_metric_alerts FROM PUBLIC, anon, authenticated, ui_rpc_executor;
REVOKE ALL ON TABLE public.ops_metric_observations FROM service_role;
GRANT SELECT, INSERT ON TABLE public.ops_metric_observations TO service_role;
GRANT ALL ON TABLE public.ops_metric_rollup_config,
  public.ops_metric_rollups, public.ops_metric_alerts TO service_role;

CREATE POLICY ops_metric_config_tenant_read ON public.ops_metric_rollup_config FOR SELECT TO authenticated, ui_rpc_executor
  USING (public.user_has_capability_v1('observability.read') AND (organization_id IS NULL OR organization_id = public.current_user_org_id() OR public.is_platform_user()));
CREATE POLICY ops_metric_rollups_tenant_read ON public.ops_metric_rollups FOR SELECT TO authenticated, ui_rpc_executor
  USING (public.user_has_capability_v1('observability.read') AND (organization_id = public.current_user_org_id() OR public.is_platform_user()));
CREATE POLICY ops_metric_alerts_tenant_read ON public.ops_metric_alerts FOR SELECT TO authenticated, ui_rpc_executor
  USING (public.user_has_capability_v1('observability.read') AND (organization_id = public.current_user_org_id() OR public.is_platform_user()));
CREATE POLICY ops_metric_config_service ON public.ops_metric_rollup_config FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY ops_metric_observations_service ON public.ops_metric_observations FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY ops_metric_rollups_service ON public.ops_metric_rollups FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY ops_metric_alerts_service ON public.ops_metric_alerts FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.record_ops_metric_observation_v1(
  p_metric_key text, p_value numeric, p_organization_id uuid DEFAULT NULL,
  p_outcome text DEFAULT 'ok', p_dimensions jsonb DEFAULT '{}'::jsonb,
  p_observed_at timestamptz DEFAULT now(), p_dedupe_key text DEFAULT NULL
)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER VOLATILE
SET search_path TO public, extensions, pg_temp SET row_security = on AS $$
DECLARE v_id uuid; v_metric text := lower(trim(p_metric_key));
BEGIN
  IF NOT COALESCE((SELECT c.enabled FROM public.ops_metric_rollup_config c
    WHERE c.metric_key = v_metric AND (c.organization_id IS NULL OR c.organization_id = p_organization_id)
    ORDER BY c.organization_id NULLS LAST LIMIT 1), false) THEN
    RAISE EXCEPTION 'metric_not_configured' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.ops_metric_observations(organization_id, metric_key, value, outcome, dimensions, source, dedupe_key, observed_at)
  VALUES (p_organization_id, v_metric, p_value, lower(trim(p_outcome)), COALESCE(p_dimensions, '{}'::jsonb), 'runtime',
    CASE WHEN p_dedupe_key IS NOT NULL THEN 'runtime:' || jsonb_build_array(p_organization_id, v_metric,
      p_dimensions->>'resource_key', p_dedupe_key)::text END, COALESCE(p_observed_at, now()))
  ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.record_ops_metric_observation_v1(text,numeric,uuid,text,jsonb,timestamptz,text) FROM PUBLIC, anon, authenticated, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.record_ops_metric_observation_v1(text,numeric,uuid,text,jsonb,timestamptz,text) TO service_role;

CREATE OR REPLACE FUNCTION public.run_ops_metric_rollup_worker_v1()
RETURNS json LANGUAGE plpgsql SECURITY DEFINER VOLATILE
SET search_path TO public, extensions, pg_temp AS $$
DECLARE c record; r record; v_rollup uuid; v_start timestamptz; v_end timestamptz := now(); v_value numeric; v_threshold numeric; v_severity text; v_rollups integer := 0; v_alerts integer := 0;
  v_throttle record; v_stats_schema name; v_worker constant text := 'ops_metric_rollup_worker';
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('ops_metric_rollup_worker_v1', 0)) THEN RETURN json_build_object('status','locked'); END IF;
  SELECT * INTO v_throttle FROM public.check_throttle(v_worker);
  IF v_throttle.should_run IS NOT TRUE THEN
    RETURN json_build_object('status','skipped','reason',v_throttle.reason);
  END IF;
  IF NOT EXISTS (SELECT FROM public.worker_registry WHERE worker_name = v_worker AND is_active) THEN
    RETURN json_build_object('status','skipped','reason','Worker inactive');
  END IF;
  -- Canonical ledgers are converted to observations with stable dedupe keys.
  INSERT INTO public.ops_metric_observations(organization_id, metric_key, observed_at, value, outcome, source, dedupe_key)
  SELECT organization_id, 'request_latency', timestamp, duration_ms, CASE WHEN response_status >= 500 OR error_message IS NOT NULL THEN 'error' ELSE 'ok' END, 'api_call_log', 'api_call_log:' || id::text
    FROM public.api_call_log WHERE duration_ms IS NOT NULL AND timestamp >= v_end - interval '24 hours'
  ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING;
  INSERT INTO public.ops_metric_observations(organization_id, metric_key, observed_at, value, outcome, source, dedupe_key)
  SELECT ws.organization_id, 'webhook_failure_rate', wi.processed_at, 1,
    CASE WHEN wi.processing_status IN ('failed','dead_letter') THEN 'error' ELSE 'ok' END,
    'webhook_inbox', 'webhook_inbox:' || wi.id::text
  FROM public.webhook_inbox wi JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
  WHERE wi.processing_status IN ('succeeded','processed','failed','dead_letter')
    AND wi.processed_at BETWEEN v_end - interval '24 hours' AND v_end
  UNION ALL
  -- The intake worker records rejected acknowledgements in the decision ledger without starting processing.
  SELECT ws.organization_id, 'webhook_failure_rate', min(ack.ack_sent_at), 1, 'error',
    'webhook_inbox', 'webhook_inbox:' || wi.id::text
  FROM public.webhook_ack_history ack JOIN public.webhook_inbox wi ON wi.id = ack.webhook_inbox_id
    JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id AND ws.organization_id = ack.organization_id
  WHERE wi.processed_at IS NULL AND wi.processing_status IN ('failed','dead_letter')
    AND ack.ack_outcome = 'ack_failed' AND ack.ack_sent_at BETWEEN v_end - interval '24 hours' AND v_end
  GROUP BY ws.organization_id, wi.id
  ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING;

  -- The Console ownership view reconciles shipment and target and returns NULL on conflict.
  WITH jobs AS (
    SELECT id, 'queue_dwell' AS metric, completed_at AS at_time, created_at AS started,
      CASE WHEN status = 'completed' THEN 'ok' ELSE 'error' END AS result, 'outbound_dwell:' || id AS dedupe
    FROM public.outbound_calls
    WHERE completed_at BETWEEN v_end - interval '24 hours' AND v_end
      AND (status IN ('completed','permanently_failed') OR (status = 'failed' AND retry_count >= max_retries))
    UNION ALL
    SELECT id, 'queue_lag', v_end, scheduled_at, 'ok', 'outbound_lag:' || id || ':' || to_char(v_end, 'YYYYMMDDHH24MI')
    FROM public.outbound_calls
    WHERE completed_at IS NULL AND scheduled_at <= v_end AND (status IN ('pending','pending_edge','in_progress','in_progress_edge')
      OR (status = 'failed' AND retry_count < max_retries))
  )
  INSERT INTO public.ops_metric_observations(organization_id, metric_key, observed_at, value, outcome, source, dedupe_key)
  SELECT owner.organization_id, j.metric, j.at_time, GREATEST(0, extract(epoch FROM (j.at_time - j.started)) * 1000),
    j.result, 'outbound_calls', j.dedupe
  FROM jobs j JOIN public.outbound_call_owner_v1 owner ON owner.id = j.id
  WHERE NOT EXISTS (SELECT FROM public.ops_metric_observations seen WHERE seen.dedupe_key = j.dedupe)
  ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING;
  EXECUTE $db_pool$
    INSERT INTO public.ops_metric_observations(organization_id, metric_key, observed_at, value, source, dedupe_key)
    SELECT NULL, 'db_pool_utilization', now(), LEAST(1, COALESCE((count(*) FILTER (WHERE state = 'active'))::numeric / NULLIF((SELECT setting::numeric FROM pg_settings WHERE name = 'max_connections'), 0), 0)), 'pg_stat_activity', 'db_pool:' || to_char(now(), 'YYYYMMDDHH24MI')
    FROM pg_catalog.pg_stat_activity
    ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
  $db_pool$;
  SELECT public.ops_metric_interval_v1('db_wal_bytes', v_end, stats_reset, wal_bytes)
    INTO v_value FROM pg_catalog.pg_stat_wal;
  IF v_value IS NOT NULL THEN
    INSERT INTO public.ops_metric_observations(metric_key, observed_at, value, source)
    VALUES ('db_wal_bytes', v_end, v_value, 'pg_stat_wal');
  END IF;
  SELECT n.nspname INTO v_stats_schema FROM pg_catalog.pg_extension e
    JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_stat_statements';
  IF v_stats_schema IS NOT NULL AND current_setting('pg_stat_statements.track', true) IS NOT NULL THEN
    EXECUTE format($db_query$
      SELECT public.ops_metric_interval_v1('db_query_latency', $1, i.stats_reset,
        totals.elapsed, totals.calls, i.dealloc)
      FROM %1$I.pg_stat_statements_info i CROSS JOIN (
        SELECT COALESCE(sum(total_exec_time::numeric),0) AS elapsed, COALESCE(sum(calls),0) AS calls
        FROM %1$I.pg_stat_statements(false) WHERE toplevel
      ) totals
    $db_query$, v_stats_schema) INTO v_value USING v_end;
    IF v_value IS NOT NULL THEN
      INSERT INTO public.ops_metric_observations(metric_key, observed_at, value, source)
      VALUES ('db_query_latency', v_end, v_value, 'pg_stat_statements');
    END IF;
  END IF;
  IF to_regclass('public.partitioning_config') IS NOT NULL THEN
    EXECUTE $db_partition$
      INSERT INTO public.ops_metric_observations(organization_id, metric_key, observed_at, value, outcome, source, dedupe_key)
      SELECT NULL, 'db_partition_health', now(), CASE WHEN count(*) FILTER (WHERE to_regclass(table_name) IS NULL) > 0 THEN 1 ELSE 0 END,
        CASE WHEN count(*) FILTER (WHERE to_regclass(table_name) IS NULL) > 0 THEN 'error' ELSE 'ok' END, 'partitioning_config', 'db_partition:' || to_char(now(), 'YYYYMMDDHH24MI')
      FROM public.partitioning_config WHERE partition_strategy <> 'NONE'
      ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    $db_partition$;
  END IF;
  -- Edge metrics are optional until PR 5C is applied on a target database.
  IF to_regclass('public.edge_invocation_metrics') IS NOT NULL THEN
    EXECUTE $edge$INSERT INTO public.ops_metric_observations(organization_id, metric_key, observed_at, value, outcome, source, dedupe_key)
      SELECT organization_id, 'edge_invocation', created_at, duration_ms, outcome, 'edge_invocation_metrics', 'edge_invocation:' || id::text
      FROM public.edge_invocation_metrics WHERE created_at >= now() - interval '24 hours'
      ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    $edge$;
  END IF;
  -- Resolve each active key once, including agreed limits absent from the base plan.
  WITH checks AS MATERIALIZED (
    SELECT s.organization_id, e.key, public.check_plan_entitlement_v1(s.organization_id, e.key, 0) AS entitlement
    FROM public.saas_subscriptions s CROSS JOIN public.saas_entitlements e
    WHERE s.status NOT IN ('canceled','suspended') AND e.is_active AND e.kind IN ('meter','gauge')
      AND e.key ~ '^[a-zA-Z0-9_.:-]{1,128}$'
  ), usage AS (
    SELECT organization_id, key, (entitlement->>'limit')::numeric AS cap, (entitlement->>'used')::numeric AS used
    FROM checks
  )
  INSERT INTO public.ops_metric_observations(organization_id, metric_key, observed_at, value, outcome, dimensions, source, dedupe_key)
  SELECT organization_id, 'tenant_resource_usage', v_end,
    CASE WHEN cap = 0 THEN (used > 0)::integer ELSE LEAST(1, GREATEST(0, used / cap)) END,
    CASE WHEN used > cap THEN 'error' ELSE 'ok' END,
    jsonb_build_object('resource_key', item.key), 'saas_entitlement',
    'tenant_resource:' || organization_id || ':' || item.key || ':' || to_char(v_end, 'YYYYMMDDHH24MI')
  FROM usage item WHERE cap IS NOT NULL AND used IS NOT NULL
  ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING;
  FOR c IN SELECT * FROM public.ops_metric_rollup_config WHERE enabled LOOP
    v_start := v_end - make_interval(secs => c.window_seconds);
    FOR r IN
      SELECT organization_id, metric_key, dimensions,
        count(*)::integer sample_count,
        percentile_cont(0.50) WITHIN GROUP (ORDER BY value) p50,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY value) p95,
        percentile_cont(0.99) WITHIN GROUP (ORDER BY value) p99,
        avg(value) avg_value, max(value) max_value,
        coalesce(avg((outcome = 'error')::integer), 0) error_rate
      FROM public.ops_metric_observations o
      WHERE metric_key = c.metric_key AND observed_at >= v_start AND observed_at <= v_end
        AND (organization_id = c.organization_id OR (c.organization_id IS NULL AND NOT EXISTS (
          SELECT 1 FROM public.ops_metric_rollup_config t
          WHERE t.metric_key = o.metric_key AND t.organization_id = o.organization_id)))
      GROUP BY organization_id, metric_key, dimensions
    LOOP
      INSERT INTO public.ops_metric_rollups(organization_id, metric_key, window_start, window_end, dimensions, sample_count, p50, p95, p99, avg_value, max_value, error_rate)
      VALUES (r.organization_id, r.metric_key, v_start, v_end, r.dimensions, r.sample_count, r.p50, r.p95, r.p99, r.avg_value, r.max_value, r.error_rate)
      ON CONFLICT (organization_id, metric_key, window_start, dimensions) DO UPDATE SET sample_count=EXCLUDED.sample_count,p50=EXCLUDED.p50,p95=EXCLUDED.p95,p99=EXCLUDED.p99,avg_value=EXCLUDED.avg_value,max_value=EXCLUDED.max_value,error_rate=EXCLUDED.error_rate,generated_at=now() RETURNING id INTO v_rollup;
      v_rollups := v_rollups + 1;
      v_value := CASE c.threshold_field WHEN 'p95' THEN r.p95 WHEN 'error_rate' THEN r.error_rate WHEN 'max_value' THEN r.max_value ELSE r.avg_value END;
      v_severity := CASE WHEN v_value >= c.critical_threshold THEN 'critical' WHEN v_value >= c.warn_threshold THEN 'warning' END;
      IF r.sample_count >= c.min_samples AND v_severity IS NOT NULL THEN
        v_threshold := CASE WHEN v_severity = 'critical' THEN c.critical_threshold ELSE c.warn_threshold END;
        INSERT INTO public.ops_metric_alerts(rollup_id, organization_id, metric_key, severity, observed_value, threshold, window_end, dedupe_key)
        VALUES (v_rollup, r.organization_id, r.metric_key, v_severity, v_value, v_threshold, v_end,
          format('%s:%s:%s:%s', coalesce(r.organization_id::text, 'global'), r.metric_key,
            to_char(v_end AT TIME ZONE 'UTC', 'YYYYMMDDHH24MI'), r.dimensions::text))
        ON CONFLICT (dedupe_key) DO UPDATE SET rollup_id=EXCLUDED.rollup_id, window_end=EXCLUDED.window_end,
          observed_value=EXCLUDED.observed_value, threshold=EXCLUDED.threshold, severity=EXCLUDED.severity, status='open', resolved_at=NULL;
        v_alerts := v_alerts + 1;
      END IF;
    END LOOP;
  END LOOP;
  UPDATE public.cron_config SET last_run_at = v_end WHERE worker_name = v_worker;
  RETURN json_build_object('status','ok','rollups',v_rollups,'alerts',v_alerts);
END;
$$;
REVOKE ALL ON FUNCTION public.run_ops_metric_rollup_worker_v1() FROM PUBLIC, anon, authenticated, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.run_ops_metric_rollup_worker_v1() TO service_role;

CREATE OR REPLACE FUNCTION public.get_ops_metric_owner_rollups_v1(
  p_metric_key text DEFAULT NULL,
  p_organization_id uuid DEFAULT NULL,
  p_window_minutes integer DEFAULT 60
)
RETURNS TABLE (
  organization_id uuid, metric_key text, window_start timestamptz, window_end timestamptz,
  sample_count integer, p50 numeric, p95 numeric, p99 numeric, avg_value numeric,
  max_value numeric, error_rate numeric, alert_severity text, resource_key text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$
DECLARE
  v_platform boolean := COALESCE(public.is_platform_user(), false);
  v_org uuid := public.current_user_org_id();
BEGIN
  IF auth.uid() IS NULL OR public.user_has_capability_v1('observability.read') IS NOT TRUE
     OR NOT (v_platform OR COALESCE(v_org IS NOT NULL AND public.current_user_scope_type() = 'tenant', false)) THEN
    RAISE EXCEPTION 'Capability denied: observability.read' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT DISTINCT ON (r.organization_id, r.metric_key, r.dimensions)
    r.organization_id, r.metric_key, r.window_start, r.window_end, r.sample_count,
    r.p50, r.p95, r.p99, r.avg_value, r.max_value, r.error_rate, a.severity, r.dimensions->>'resource_key'
  FROM public.ops_metric_rollups r
  LEFT JOIN public.ops_metric_alerts a ON a.rollup_id = r.id AND a.status = 'open'
  WHERE r.window_end >= now() - make_interval(mins => GREATEST(1, LEAST(p_window_minutes, 1440)))
    AND (p_metric_key IS NULL OR r.metric_key = lower(trim(p_metric_key)))
    AND (p_organization_id IS NULL OR r.organization_id = p_organization_id)
    AND (v_platform OR r.organization_id = v_org)
  ORDER BY r.organization_id, r.metric_key, r.dimensions, r.window_end DESC, r.id;
END;
$$;
REVOKE ALL ON FUNCTION public.get_ops_metric_owner_rollups_v1(text,uuid,integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_ops_metric_owner_rollups_v1(text,uuid,integer) TO authenticated;

-- PostgREST exposes the api schema only. These thin invoker wrappers preserve
-- the public routines' argument names while keeping authorization in the SSOT.
CREATE OR REPLACE FUNCTION api.record_ops_metric_observation_v1(
  p_metric_key text, p_value numeric, p_organization_id uuid DEFAULT NULL,
  p_outcome text DEFAULT 'ok', p_dimensions jsonb DEFAULT '{}'::jsonb,
  p_observed_at timestamptz DEFAULT now(), p_dedupe_key text DEFAULT NULL
)
RETURNS uuid LANGUAGE sql VOLATILE SET search_path TO public, extensions, pg_temp AS $$
  SELECT public.record_ops_metric_observation_v1(p_metric_key, p_value, p_organization_id, p_outcome, p_dimensions, p_observed_at, p_dedupe_key);
$$;
REVOKE ALL ON FUNCTION api.record_ops_metric_observation_v1(text,numeric,uuid,text,jsonb,timestamptz,text) FROM PUBLIC, anon, authenticated, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION api.record_ops_metric_observation_v1(text,numeric,uuid,text,jsonb,timestamptz,text) TO service_role;

CREATE OR REPLACE FUNCTION api.get_ops_metric_owner_rollups_v1(
  p_metric_key text DEFAULT NULL,
  p_organization_id uuid DEFAULT NULL,
  p_window_minutes integer DEFAULT 60
)
RETURNS TABLE (
  organization_id uuid, metric_key text, window_start timestamptz, window_end timestamptz,
  sample_count integer, p50 numeric, p95 numeric, p99 numeric, avg_value numeric,
  max_value numeric, error_rate numeric, alert_severity text, resource_key text
)
LANGUAGE plpgsql STABLE SET search_path TO public, extensions, pg_temp AS $$
BEGIN
  IF auth.uid() IS NULL OR public.user_has_capability_v1('observability.read') IS NOT TRUE THEN
    RAISE EXCEPTION 'Capability denied: observability.read' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT * FROM public.get_ops_metric_owner_rollups_v1(p_metric_key, p_organization_id, p_window_minutes);
END;
$$;
REVOKE ALL ON FUNCTION api.get_ops_metric_owner_rollups_v1(text,uuid,integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.get_ops_metric_owner_rollups_v1(text,uuid,integer) TO authenticated;

INSERT INTO public.worker_registry(worker_name, worker_type, description, schedule, config, is_active)
VALUES ('ops_metric_rollup_worker','monitoring','Rolls up latency, health, queue, webhook, Edge and tenant resource observations.','*/1 * * * *',jsonb_build_object('contract_version','metric-rollups.v1'),true)
ON CONFLICT (worker_name) DO NOTHING;
INSERT INTO public.cron_config(worker_name, interval_seconds, batch_size, enabled, notes)
VALUES ('ops_metric_rollup_worker',60,100,true,'Continuous Track 5 metric rollups')
ON CONFLICT (worker_name) DO NOTHING;
DO $$ BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname='ops_metric_rollup_tick') THEN
      PERFORM cron.schedule('ops_metric_rollup_tick','* * * * *','SELECT public.run_ops_metric_rollup_worker_v1();');
    END IF;
  END IF;
END $$;

-- Keep the owner drilldown discoverable in every Console navigation scope.
DO $menu$
DECLARE v_row record; v_sections jsonb; v_value jsonb; v_item jsonb := jsonb_build_object(
  'id','metric-health','key','metric-health','href','/insights/metric-health','route','/insights/metric-health',
  'icon','gauge','label','Metric health','label_ar','صحّة المقاييس','capability','observability.read');
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.schema_version, sv.value
    FROM public.settings s JOIN public.settings_versions sv ON sv.id = s.settings_version_id
    WHERE s.category = 'ui_navigation'
  LOOP
    v_value := v_row.value;
    CONTINUE WHEN jsonb_typeof(v_value#>'{apps,console,sections}') IS DISTINCT FROM 'array';
    CONTINUE WHEN jsonb_path_exists(v_value#>'{apps,console,sections}', '$[*].items[*] ? (@.route == "/insights/metric-health")');
    v_sections := jsonb_set(v_value#>'{apps,console,sections}', '{0,items}',
      COALESCE(v_value#>'{apps,console,sections,0,items}', '[]'::jsonb) || jsonb_build_array(v_item));
    v_value := jsonb_set(v_value, '{apps,console,sections}', v_sections);
    PERFORM public.upsert_settings_value_v1('ui_navigation', v_row.scope_type, v_row.scope_id, v_value,
      'migration:20261231165005_track5_metric_rollups_v1.sql', v_row.schema_version, 'Expose Track 5 metric health owner drilldown');
  END LOOP;
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_navigation:%';
END $menu$;

COMMENT ON TABLE public.ops_metric_rollup_config IS 'Row-driven metric windows and noisy-neighbor thresholds.';
COMMENT ON TABLE public.ops_metric_observations IS 'Redacted append-only metric observations. Never store request bodies, URLs, names or contacts.';
COMMENT ON TABLE public.ops_metric_rollups IS 'Continuous tenant-safe metric projections for owner drilldowns.';
COMMIT;
