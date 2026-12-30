-- Track 3 public rate-limit contract. Keep this append-only so older deploys
-- can be rolled back without rewriting the migration history.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.consume_webhook_source_rate_limit_v1(
  p_source_id uuid,
  p_decision_point text,
  p_performed_by_system text,
  p_correlation_id uuid,
  p_decision_inputs jsonb DEFAULT '{}'::jsonb
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_window TIMESTAMPTZ := date_trunc('hour', v_now);
  v_organization_id UUID;
  v_limit INTEGER;
  v_count INTEGER;
  v_reset_seconds INTEGER;
BEGIN
  SELECT ws.organization_id, COALESCE(ws.rate_limit_per_hour, 0)
    INTO v_organization_id, v_limit
    FROM public.webhook_sources ws
   WHERE ws.id = p_source_id;

  IF COALESCE(v_limit, 0) <= 0 THEN
    RETURN NULL;
  END IF;

  UPDATE public.api_gateway_rate_limits rl
     SET request_count = rl.request_count + 1,
         updated_at = v_now
   WHERE rl.source_id = p_source_id
     AND rl.window_start = v_window
     AND rl.request_count <= v_limit
  RETURNING rl.request_count INTO v_count;

  IF v_count IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.api_gateway_rate_limits rl
     WHERE rl.source_id = p_source_id AND rl.window_start = v_window
  ) THEN
    INSERT INTO public.api_gateway_rate_limits AS rl (source_id, window_start, request_count, updated_at)
    VALUES (p_source_id, v_window, 1, v_now)
    ON CONFLICT (source_id, window_start) DO UPDATE
      SET request_count = rl.request_count + 1,
          updated_at = EXCLUDED.updated_at
    RETURNING rl.request_count INTO v_count;
  END IF;

  IF v_count <= v_limit THEN
    RETURN NULL;
  END IF;

  UPDATE public.api_gateway_rate_limits rl
     SET limited_at = v_now
   WHERE rl.source_id = p_source_id
     AND rl.window_start = v_window
     AND rl.limited_at IS NULL;

  IF FOUND THEN
    PERFORM public.log_decision(
      p_organization_id := v_organization_id,
      p_decision_category := 'rate_limiting',
      p_resource_type := 'webhook_source',
      p_resource_id := p_source_id,
      p_decision_point := p_decision_point,
      p_decision_outcome := 'rate_limited',
      p_performed_by_system := p_performed_by_system,
      p_correlation_id := p_correlation_id,
      p_decision_inputs := COALESCE(p_decision_inputs, '{}'::jsonb) || jsonb_build_object(
        'window_start', v_window,
        'limit', v_limit
      ),
      p_decision_reason := 'Requests rejected by the per-source hourly rate limit. Logged once per source and hour.'
    );
  END IF;

  v_reset_seconds := GREATEST(1, CEIL(EXTRACT(EPOCH FROM v_window + INTERVAL '1 hour' - v_now)))::INTEGER;
  RETURN jsonb_build_object(
    'status', 429,
    'headers', jsonb_build_object(
      'RateLimit-Limit', v_limit::TEXT,
      'RateLimit-Remaining', '0',
      'RateLimit-Reset', v_reset_seconds::TEXT,
      'Retry-After', v_reset_seconds::TEXT,
      'content-type', 'application/problem+json'
    ),
    'body', jsonb_build_object(
      'code', 'rate_limited',
      'message', 'Too many requests. Please wait and try again.',
      'detail_ar', 'طلبات كثيرة. انتظر قليلًا ثم حاول مرة أخرى.'
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.consume_webhook_source_rate_limit_v1(uuid, text, text, uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
