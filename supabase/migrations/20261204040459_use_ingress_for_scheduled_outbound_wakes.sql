BEGIN;

CREATE OR REPLACE FUNCTION public.run_outbound_wake_sweep_v1()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_code CONSTANT text := 'outbound_wake_relay_blocked';
  v_minute timestamptz := date_trunc('minute', statement_timestamp(), 'UTC');
BEGIN
  IF (SELECT blocked_with_pending_work FROM public.outbound_wake_relay_state_v1()) THEN
    -- The partition key and deterministic per-minute ID coalesce concurrent sweeps.
    INSERT INTO public.ops_alerts (organization_id, created_at, id, alert_type, severity, message)
    VALUES (public.marketplace_system_org_id_v1(), v_minute,
            md5(v_code || extract(epoch FROM v_minute)::text)::uuid, v_code, 'warning', v_code)
    ON CONFLICT (organization_id, created_at, id) DO NOTHING;
    IF FOUND THEN
      RAISE WARNING '%', v_code;
    END IF;
  END IF;
END;
$function$;

COMMIT;
