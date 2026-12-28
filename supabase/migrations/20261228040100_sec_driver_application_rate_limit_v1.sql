-- Per-address rate limiting for unauthenticated driver application status and document return endpoints.
-- Reuses public.public_request_lock_v1 and public.public_tracking_access_events (already purged by retention).
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION api.driver_application_rate_limit_v1(
  p_action text,
  p_ip_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_action TEXT := lower(btrim(COALESCE(p_action, '')));
  v_ip_hash TEXT := NULLIF(btrim(COALESCE(p_ip_hash, '')), '');
  v_policy JSONB;
  v_window_seconds INT;
  v_max_requests INT;
  v_recent_count INT := 0;
BEGIN
  IF v_action NOT IN ('driver_application_status', 'driver_application_documents') OR v_ip_hash IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
  END IF;

  v_policy := public.marketplace_compliance_policy_v1('{}'::jsonb);
  v_window_seconds := public.tenant_signup_policy_int_v1(
    v_policy,
    ARRAY['rate_limit', v_action, 'window_seconds'],
    300,
    1,
    86400
  );
  v_max_requests := public.tenant_signup_policy_int_v1(
    v_policy,
    ARRAY['rate_limit', v_action, 'max_requests'],
    CASE v_action WHEN 'driver_application_documents' THEN 30 ELSE 60 END,
    1,
    100000
  );

  IF NOT public.public_request_lock_v1(v_action || ':' || v_ip_hash) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'rate_limited'));
  END IF;

  SELECT count(*)::INT
    INTO v_recent_count
    FROM public.public_tracking_access_events e
   WHERE e.action_name = v_action
     AND e.ip_hash = v_ip_hash
     AND e.created_at >= workflow_now() - make_interval(secs => v_window_seconds);

  IF v_recent_count >= v_max_requests THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'rate_limited'));
  END IF;

  PERFORM public.public_tracking_log_event_v1(v_action, v_ip_hash, NULL, 'allowed');
  RETURN jsonb_build_object('ok', TRUE);
END;
$function$;

REVOKE ALL ON FUNCTION api.driver_application_rate_limit_v1(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.driver_application_rate_limit_v1(text, text) TO service_role;

COMMIT;
