BEGIN;

CREATE OR REPLACE FUNCTION public.post_outbound_wake_v1(p_endpoint text, p_inline boolean)
RETURNS void
LANGUAGE plpgsql
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_wake_header CONSTANT jsonb := '[{"x-masarx-inline-outbound-wake":"1"}]'::jsonb;
  v_response_headers jsonb;
BEGIN
  IF p_inline THEN
    -- The reservation commits with the handoff. Only the caller can signal after commit.
    UPDATE public.cron_config c
    SET inline_wake_not_before = clock_timestamp() + interval '2 seconds', inline_wake_pending = true
    WHERE c.worker_name = (
      SELECT gate.worker_name FROM public.cron_config gate
      WHERE gate.worker_name = 'outbound_wake_relay' AND gate.enabled
        AND (gate.inline_wake_not_before IS NULL OR gate.inline_wake_not_before <= clock_timestamp())
      FOR UPDATE SKIP LOCKED
    );
    IF NOT FOUND THEN RETURN; END IF;

    -- PostgREST emits this fixed hint on the RPC response. Keep any other response headers.
    v_response_headers := COALESCE(NULLIF(current_setting('response.headers', true), '')::jsonb, '[]'::jsonb);
    IF NOT v_response_headers @> v_wake_header THEN
      PERFORM set_config('response.headers', (v_response_headers || v_wake_header)::text, true);
    END IF;
    RETURN;
  END IF;

  -- Compatibility for the SQL minute sweep until its scheduled ingress replacement.
  PERFORM net.http_post(
    url := regexp_replace(p_endpoint, '/api-caller/?$', '/outbound-wake'),
    body := '{}'::jsonb,
    headers := '{}'::jsonb,
    timeout_milliseconds := 10000
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.post_outbound_wake_v1(text, boolean)
  FROM PUBLIC, anon, authenticated, service_role, edge_api_caller_role, ui_rpc_executor;

COMMIT;
