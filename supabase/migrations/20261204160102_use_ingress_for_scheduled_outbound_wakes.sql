BEGIN;

CREATE OR REPLACE FUNCTION public.run_outbound_wake_sweep_v1()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_code text;
  v_stale_minutes text;
  v_minute timestamptz := date_trunc('minute', statement_timestamp(), 'UTC');
BEGIN
  IF (SELECT blocked_with_pending_work FROM public.outbound_wake_relay_state_v1()) THEN
    v_code := 'outbound_wake_relay_blocked';
  ELSIF EXISTS (
    -- Match the due-work predicate in the admission and lease RPCs.
    SELECT FROM public.outbound_calls
    WHERE status IN ('pending_edge', 'failed') AND scheduled_at <= now()
      AND (lease_expires_at IS NULL OR lease_expires_at < now())
      AND (status <> 'failed' OR retry_count < max_retries)
  ) THEN
    v_stale_minutes := public.resolve_settings('ops_queue_health_policy', 'global', NULL)
      #>> '{worker_health,max_staleness_minutes}';
    IF EXISTS (
      SELECT FROM public.cron_config
      WHERE worker_name = 'outbound_wake_relay' AND enabled
        AND last_run_at >= now() - make_interval(mins => CASE
          WHEN pg_input_is_valid(v_stale_minutes, 'integer') THEN GREATEST(v_stale_minutes::integer, 1)
          ELSE 10
        END)
    ) THEN RETURN; END IF;
    v_code := 'outbound_wake_scheduler_stale';
  ELSE
    RETURN;
  END IF;

  -- The partition key and deterministic per-minute ID coalesce concurrent sweeps.
  INSERT INTO public.ops_alerts (organization_id, created_at, id, alert_type, severity, message)
  VALUES (public.marketplace_system_org_id_v1(), v_minute,
          md5(v_code || extract(epoch FROM v_minute)::text)::uuid, v_code, 'warning', v_code)
  ON CONFLICT (organization_id, created_at, id) DO NOTHING;
  IF FOUND THEN
    RAISE WARNING '%', v_code;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.run_outbound_wake_sweep_v1()
  FROM PUBLIC, anon, authenticated, service_role, edge_api_caller_role, ui_rpc_executor;

COMMIT;
