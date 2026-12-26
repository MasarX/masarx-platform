-- The phone check on a tracking reference was limited per address only, so many addresses together could try all 1,000
-- three-digit endings. Failures now also count per reference across all addresses: 10 an hour, then every check of that
-- reference answers rate_limited, which the tracking page already explains. An address that opened the shipment in the last
-- day is exempt, so somebody who locks a reference on purpose does not lock out its returning customer. Both numbers come
-- from public_tracking_policy, rate_limit.verify_reference. Refused checks do not count, so the lock ends by itself.
--
-- The policy setting lookup.verification_phone_digits (3 to 6) was announced to the page and then ignored. It now decides
-- how many digits must match. The input keeps its name, phone_last3, for the pages already open.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS idx_public_tracking_access_events_verify_failures_v1
  ON public.public_tracking_access_events (reference_hash, created_at DESC)
  WHERE action_name = 'verify' AND outcome = 'verification_failed';

CREATE OR REPLACE FUNCTION public.public_tracking_resolve_candidate_v1(p_reference text, p_phone_last3 text, p_allowed_reference_types text[] DEFAULT ARRAY['tracking_number'::text, 'client_reference_number'::text, 'carrier_reference_number'::text])
 RETURNS TABLE(organization_id uuid, client_id uuid, sender_id uuid, shipment_id uuid, recipient_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  WITH normalized AS (
    SELECT
      public.public_tracking_normalize_reference_v1(p_reference) AS reference_upper,
      public.public_tracking_normalize_phone_last_v1(p_phone_last3, d.keep) AS phone_last,
      d.keep
    -- As many digits as the caller verified, 3 to 6.
    FROM (SELECT LEAST(GREATEST(length(regexp_replace(COALESCE(p_phone_last3, ''), '\D', '', 'g')), 3), 6) AS keep) d
  ),
  shipment_matches AS (
    SELECT
      s.organization_id,
      s.client_id,
      s.sender_id,
      s.id AS shipment_id,
      s.recipient_id
    FROM public.shipments s
    CROSS JOIN normalized n
    WHERE n.reference_upper IS NOT NULL
      AND 'tracking_number' = ANY(COALESCE(p_allowed_reference_types, ARRAY[]::TEXT[]))
      AND s.tracking_upper = n.reference_upper

    UNION ALL

    SELECT
      s.organization_id,
      s.client_id,
      s.sender_id,
      s.id AS shipment_id,
      s.recipient_id
    FROM public.shipment_reference_numbers sr
    JOIN public.shipments s
      ON s.id = sr.shipment_id
     AND s.client_id = sr.client_id
    CROSS JOIN normalized n
    WHERE n.reference_upper IS NOT NULL
      AND sr.reference_value_upper = n.reference_upper
      AND sr.reference_type = ANY(COALESCE(p_allowed_reference_types, ARRAY[]::TEXT[]))
  ),
  deduped AS (
    SELECT DISTINCT
      sm.organization_id,
      sm.client_id,
      sm.sender_id,
      sm.shipment_id,
      sm.recipient_id
    FROM shipment_matches sm
  ),
  verified AS (
    SELECT
      d.organization_id,
      d.client_id,
      d.sender_id,
      d.shipment_id,
      d.recipient_id,
      COUNT(*) OVER () AS match_count
    FROM deduped d
    JOIN public.recipients r
      ON r.id = d.recipient_id
    CROSS JOIN normalized n
    WHERE n.phone_last IS NOT NULL
      AND public.public_tracking_normalize_phone_last_v1(r.phone_number, n.keep) = n.phone_last
  )
  SELECT
    v.organization_id,
    v.client_id,
    v.sender_id,
    v.shipment_id,
    v.recipient_id
  FROM verified v
  WHERE v.match_count = 1
  LIMIT 1;
$function$;
REVOKE ALL ON FUNCTION public.public_tracking_resolve_candidate_v1(text, text, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_tracking_resolve_candidate_v1(text, text, text[]) TO service_role;

CREATE OR REPLACE FUNCTION public.public_tracking_verify_v1(p_input jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_input JSONB := COALESCE(p_input, '{}'::jsonb);
  v_global_policy JSONB := public.public_tracking_policy_v1('{}'::jsonb);
  v_reference TEXT := public.public_tracking_normalize_reference_v1(v_input->>'reference');
  v_phone_digits INT := public.public_tracking_int_v1(v_global_policy, ARRAY['lookup','verification_phone_digits'], 3, 3, 6);
  v_phone_last TEXT := public.public_tracking_normalize_phone_last_v1(v_input->>'phone_last3', v_phone_digits);
  v_ip_hash TEXT := NULLIF(btrim(COALESCE(v_input->>'ip_hash', '')), '');
  v_allowed_reference_types TEXT[] := public.public_tracking_text_array_v1(v_global_policy, ARRAY['lookup','allowed_reference_types']);
  v_candidate RECORD;
  v_policy JSONB;
  v_rate RECORD;
  v_session_id UUID;
  v_token TEXT;
  v_ttl_seconds INT;
  v_expires_at TIMESTAMPTZ;
  v_payload JSONB;
  v_ref_hash TEXT := NULL;
  v_failure_window INT;
  v_max_failures INT;
BEGIN
  IF v_ip_hash IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'ip_hash_required'));
  END IF;

  SELECT * INTO v_rate
  FROM public.public_tracking_rate_limit_state_v1(v_global_policy, 'verify', v_ip_hash)
  LIMIT 1;

  IF COALESCE(v_rate.recent_requests, 0) >= COALESCE(v_rate.max_requests, 1) THEN
    PERFORM public.public_tracking_log_event_v1('verify', v_ip_hash, NULL, 'rate_limited');
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'rate_limited'));
  END IF;

  IF v_reference IS NULL OR length(v_phone_last) IS DISTINCT FROM v_phone_digits THEN
    PERFORM public.public_tracking_log_event_v1('verify', v_ip_hash, NULL, 'verification_failed');
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'verification_failed'));
  END IF;

  v_ref_hash := encode(digest(v_reference, 'sha256'), 'hex');
  v_failure_window := public.public_tracking_int_v1(v_global_policy, ARRAY['rate_limit','verify_reference','window_seconds'], 3600, 1, 86400);
  v_max_failures := public.public_tracking_int_v1(v_global_policy, ARRAY['rate_limit','verify_reference','max_requests'], 10, 1, 1000);

  IF NOT public.public_request_lock_v1('tracking:verify_reference:' || v_ref_hash)
    OR ((
        SELECT count(*)
        FROM public.public_tracking_access_events e
        WHERE e.action_name = 'verify' AND e.outcome = 'verification_failed'
          AND e.reference_hash = v_ref_hash
          AND e.created_at >= workflow_now() - make_interval(secs => v_failure_window)
      ) >= v_max_failures
      AND NOT EXISTS (
        SELECT 1
        FROM public.public_tracking_access_events e
        WHERE e.action_name = 'verify' AND e.outcome = 'verified'
          AND e.ip_hash = v_ip_hash AND e.reference_hash = v_ref_hash
          AND e.created_at >= workflow_now() - interval '1 day'
      )) THEN
    PERFORM public.public_tracking_log_event_v1('verify', v_ip_hash, v_ref_hash, 'reference_locked');
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'rate_limited'));
  END IF;

  SELECT *
    INTO v_candidate
    FROM public.public_tracking_resolve_candidate_v1(v_reference, v_phone_last, v_allowed_reference_types)
   LIMIT 1;

  IF NOT FOUND THEN
    PERFORM public.public_tracking_log_event_v1('verify', v_ip_hash, v_ref_hash, 'verification_failed');
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'verification_failed'));
  END IF;

  v_policy := public.public_tracking_policy_v1(jsonb_build_object(
    'organization_id', v_candidate.organization_id,
    'client_id', v_candidate.client_id,
    'sender_id', v_candidate.sender_id
  ));

  IF NOT public.public_tracking_bool_v1(v_policy, ARRAY['enabled'], TRUE) THEN
    PERFORM public.public_tracking_log_event_v1(
      'verify',
      v_ip_hash,
      v_ref_hash,
      'disabled',
      v_candidate.organization_id,
      v_candidate.client_id,
      v_candidate.shipment_id
    );
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'disabled'));
  END IF;

  v_ttl_seconds := public.public_tracking_int_v1(v_policy, ARRAY['session','ttl_seconds'], 1800, 60, 86400);
  v_token := encode(gen_random_bytes(24), 'hex');
  v_expires_at := workflow_now() + make_interval(secs => v_ttl_seconds);

  INSERT INTO public.tracking_sessions (
    organization_id,
    client_id,
    sender_id,
    shipment_id,
    recipient_id,
    token,
    status,
    expires_at,
    metadata
  )
  VALUES (
    v_candidate.organization_id,
    v_candidate.client_id,
    v_candidate.sender_id,
    v_candidate.shipment_id,
    v_candidate.recipient_id,
    v_token,
    'active',
    v_expires_at,
    jsonb_build_object(
      'source', 'public_tracking',
      'reference_hash', v_ref_hash,
      'verified_phone_last3', right(v_phone_last, 3)
    )
  )
  RETURNING id INTO v_session_id;

  v_payload := public.public_tracking_build_payload_v1(v_session_id, v_policy);

  PERFORM public.public_tracking_log_event_v1(
    'verify',
    v_ip_hash,
    v_ref_hash,
    'verified',
    v_candidate.organization_id,
    v_candidate.client_id,
    v_candidate.shipment_id,
    v_session_id
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'session_token', v_token,
    'tracking', v_payload
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.public_tracking_verify_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_tracking_verify_v1(jsonb) TO service_role;

COMMIT;
