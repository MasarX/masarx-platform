-- Finding a customer's tracking session compared the token with bcrypt against every active session, so each page call got
-- slower with every open session. Sessions now carry an indexed SHA-256 digest of the token (192 random bits, so a plain
-- digest is enough) and every reader asks tracking_session_id_v1 for the session.
--
-- The per-address limits counted first and wrote later, so a burst of parallel calls passed. The limit check now holds a
-- lock per action and address until the call ends. A caller that waits more than two seconds counts as over the limit.
--
-- Sessions opened before this release have no digest. They stay valid: they are found through token_hint and bcrypt until
-- they expire. No signature or existing grant changes, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.tracking_sessions ADD COLUMN IF NOT EXISTS token_digest text;
COMMENT ON COLUMN public.tracking_sessions.token_digest IS
  'SHA-256 (hex) of the random session token, for indexed lookup. NULL on sessions created before the column.';

CREATE INDEX IF NOT EXISTS idx_tracking_sessions_token_digest_v1
  ON public.tracking_sessions (token_digest) WHERE token_digest IS NOT NULL;
-- Only sessions from before the column. It gets no new rows; drop it with the bcrypt branch below.
CREATE INDEX IF NOT EXISTS idx_tracking_sessions_undigested_hint_v1
  ON public.tracking_sessions (token_hint) WHERE token_digest IS NULL;

CREATE OR REPLACE FUNCTION public.tracking_sessions_hash_token_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  IF NEW.token IS NOT NULL THEN
    NEW.token_hash := crypt(NEW.token, gen_salt('bf'));
    NEW.token_digest := encode(digest(NEW.token, 'sha256'), 'hex');
    NEW.token_hint := COALESCE(NEW.token_hint, left(NEW.token, 6));
    NEW.token := NULL;
  ELSIF NEW.token_hash IS NULL AND TG_OP = 'UPDATE' THEN
    NEW.token_hash := OLD.token_hash;
    NEW.token_hint := COALESCE(NEW.token_hint, OLD.token_hint);
  END IF;

  IF NEW.token_hash IS NULL THEN
    RAISE EXCEPTION 'tracking_sessions: token_hash must be set (provide token to hash)'
      USING ERRCODE = '23502';
  END IF;

  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.tracking_sessions_hash_token_v1() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tracking_sessions_hash_token_v1() TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tracking_session_id_v1(p_token text)
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT COALESCE(
    (
      SELECT ts.id
      FROM public.tracking_sessions ts
      WHERE ts.token_digest = encode(digest(p_token, 'sha256'), 'hex')
        AND ts.status = 'active'
        AND (ts.expires_at IS NULL OR ts.expires_at > workflow_now())
      ORDER BY ts.created_at DESC
      LIMIT 1
    ),
    -- Sessions from before token_digest. CASE keeps bcrypt to rows whose hint already matches.
    (
      SELECT ts.id
      FROM public.tracking_sessions ts
      WHERE ts.token_digest IS NULL
        AND ts.token_hint = left(p_token, 6)
        AND ts.status = 'active'
        AND (ts.expires_at IS NULL OR ts.expires_at > workflow_now())
        AND CASE WHEN ts.token_hint = left(p_token, 6) THEN ts.token_hash = crypt(p_token, ts.token_hash) ELSE false END
      ORDER BY ts.created_at DESC
      LIMIT 1
    )
  );
$function$;
REVOKE ALL ON FUNCTION public.tracking_session_id_v1(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tracking_session_id_v1(text) TO service_role;

CREATE OR REPLACE FUNCTION public.public_request_lock_v1(p_key text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SET search_path TO 'pg_catalog', 'pg_temp'
SET lock_timeout TO '2s'
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('public_request:' || p_key, 0));
  RETURN true;
EXCEPTION
  -- Bounded wait: a flood from one address must not hold database connections.
  WHEN lock_not_available THEN RETURN false;
END;
$function$;
REVOKE ALL ON FUNCTION public.public_request_lock_v1(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_request_lock_v1(text) TO service_role;

CREATE OR REPLACE FUNCTION public.public_tracking_rate_limit_state_v1(p_policy jsonb, p_action text, p_ip_hash text)
 RETURNS TABLE(window_seconds integer, max_requests integer, recent_requests integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_action TEXT := lower(COALESCE(NULLIF(p_action, ''), 'lookup'));
BEGIN
  window_seconds := public.public_tracking_int_v1(
    p_policy,
    ARRAY['rate_limit', v_action, 'window_seconds'],
    CASE v_action WHEN 'request' THEN 1800 ELSE 300 END,
    1,
    86400
  );
  max_requests := public.public_tracking_int_v1(
    p_policy,
    ARRAY['rate_limit', v_action, 'max_requests'],
    CASE v_action WHEN 'request' THEN 10 WHEN 'verify' THEN 10 ELSE 20 END,
    1,
    100000
  );

  -- The function is volatile so that this count sees the calls that held the lock before.
  IF NOT public.public_request_lock_v1('tracking:' || v_action || ':' || p_ip_hash) THEN
    recent_requests := max_requests;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT COUNT(*)::INT
    INTO recent_requests
    FROM public.public_tracking_access_events e
   WHERE e.action_name = v_action
     AND e.ip_hash = p_ip_hash
     AND e.created_at >= workflow_now() - make_interval(secs => window_seconds);

  RETURN NEXT;
END;
$function$;
REVOKE ALL ON FUNCTION public.public_tracking_rate_limit_state_v1(jsonb, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_tracking_rate_limit_state_v1(jsonb, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.public_tracking_session_v1(p_input jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_input JSONB := COALESCE(p_input, '{}'::jsonb);
  v_token TEXT := NULLIF(btrim(COALESCE(v_input->>'session_token', '')), '');
  v_ip_hash TEXT := NULLIF(btrim(COALESCE(v_input->>'ip_hash', '')), '');
  v_global_policy JSONB := public.public_tracking_policy_v1('{}'::jsonb);
  v_rate RECORD;
  v_session RECORD;
  v_policy JSONB;
  v_payload JSONB;
  v_latest_request JSONB;
BEGIN
  IF v_token IS NULL OR v_ip_hash IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_session'));
  END IF;

  SELECT * INTO v_rate
  FROM public.public_tracking_rate_limit_state_v1(v_global_policy, 'session', v_ip_hash)
  LIMIT 1;

  IF COALESCE(v_rate.recent_requests, 0) >= COALESCE(v_rate.max_requests, 1) THEN
    PERFORM public.public_tracking_log_event_v1('session', v_ip_hash, NULL, 'rate_limited');
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'rate_limited'));
  END IF;

  SELECT ts.id, ts.organization_id, ts.client_id, ts.sender_id, ts.shipment_id, ts.expires_at
    INTO v_session
    FROM public.tracking_sessions ts
   WHERE ts.id = public.tracking_session_id_v1(v_token);

  IF NOT FOUND THEN
    PERFORM public.public_tracking_log_event_v1('session', v_ip_hash, NULL, 'invalid_session');
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_session'));
  END IF;

  UPDATE public.tracking_sessions
  SET last_viewed_at = workflow_now(),
      view_count = view_count + 1
  WHERE id = v_session.id;

  v_policy := public.public_tracking_policy_v1(jsonb_build_object(
    'organization_id', v_session.organization_id,
    'client_id', v_session.client_id,
    'sender_id', v_session.sender_id
  ));

  v_payload := public.public_tracking_build_payload_v1(v_session.id, v_policy);

  SELECT jsonb_strip_nulls(
           jsonb_build_object(
             'support_case_id', sc.id,
             'request_type', sc.request_type_key,
             'outcome',
               COALESCE(
                 NULLIF(btrim(sc.request_outcome), ''),
                 CASE
                   WHEN NULLIF(btrim(sc.status_reason), '') = 'applied' THEN 'applied'
                   WHEN NULLIF(btrim(sc.status_reason), '') = 'rejected' THEN 'rejected'
                   WHEN NULLIF(btrim(sc.status), '') = 'open' THEN 'pending_review'
                   ELSE NULL
                 END
               )
           )
         )
    INTO v_latest_request
    FROM public.support_cases sc
    JOIN public.shipments s
      ON s.id = v_session.shipment_id
     AND s.client_id = v_session.client_id
    LEFT JOIN LATERAL (
      SELECT max(sce.created_at) AS last_event_at
      FROM public.support_case_events sce
      WHERE sce.support_case_id = sc.id
        AND sce.event_type IN ('requested', 'applied', 'rejected')
    ) latest_event ON true
    LEFT JOIN LATERAL (
      SELECT CASE
               WHEN sc.metadata #>> ARRAY['public_tracking_request_order'] ~ '^[0-9]+$'
                 THEN (sc.metadata #>> ARRAY['public_tracking_request_order'])::BIGINT
               ELSE 0
             END AS request_order
    ) request_sequence ON true
   WHERE sc.organization_id = v_session.organization_id
     AND sc.client_id = v_session.client_id
     AND sc.request_source = 'public_tracking'
     AND sc.tracking_number = s.tracking_number
     AND COALESCE(
           NULLIF(btrim(sc.request_outcome), ''),
           CASE
             WHEN NULLIF(btrim(sc.status_reason), '') = 'applied' THEN 'applied'
             WHEN NULLIF(btrim(sc.status_reason), '') = 'rejected' THEN 'rejected'
             WHEN NULLIF(btrim(sc.status), '') = 'open' THEN 'pending_review'
             ELSE NULL
           END
         ) IS NOT NULL
   ORDER BY request_sequence.request_order DESC,
            COALESCE(latest_event.last_event_at, sc.created_at) DESC,
            sc.created_at DESC,
            sc.id DESC
   LIMIT 1;

  IF v_latest_request IS NOT NULL AND v_latest_request <> '{}'::jsonb THEN
    v_payload := public.deep_merge_jsonb(
      v_payload,
      jsonb_build_object('request', v_latest_request)
    );
  END IF;

  PERFORM public.public_tracking_log_event_v1(
    'session',
    v_ip_hash,
    NULL,
    'rehydrated',
    v_session.organization_id,
    v_session.client_id,
    v_session.shipment_id,
    v_session.id
  );


  -- Use tenant policy because onboarding copies defaults into client and sender rows.
  v_payload := jsonb_set(v_payload, '{live_delivery}', COALESCE(
    public.public_tracking_live_payload_v1(
      v_session.id,
      public.public_tracking_policy_v1(jsonb_build_object('organization_id', v_session.organization_id))
    ), 'null'::jsonb
  ));
  RETURN jsonb_build_object('ok', TRUE, 'tracking', v_payload);

END;
$function$;
REVOKE ALL ON FUNCTION public.public_tracking_session_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_tracking_session_v1(jsonb) TO service_role;

CREATE OR REPLACE FUNCTION api.public_tracking_delivery_options_v1(p_input jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_body jsonb := public.public_tracking_session_v1(p_input);
  v_shipment public.shipments%ROWTYPE;
  v_options jsonb;
  v_branches jsonb;
  v_district geography;
BEGIN
  IF v_body->'ok' IS DISTINCT FROM 'true'::jsonb THEN
    RETURN v_body;
  END IF;

  SELECT s.* INTO v_shipment
  FROM public.tracking_sessions ts
  JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) =
    (ts.shipment_id, ts.client_id, ts.organization_id)
  WHERE ts.id = public.tracking_session_id_v1(btrim(p_input->>'session_token'))
    AND s.tracking_number = v_body #>> '{tracking,shipment,tracking_number}';

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_session'));
  END IF;

  v_options := public.public_tracking_delivery_option_choices_v1(v_shipment,
    public.public_tracking_policy_v1(jsonb_build_object(
      'organization_id', v_shipment.organization_id,
      'client_id', v_shipment.client_id,
      'sender_id', v_shipment.sender_id
    ))
  );

  IF v_options->'choices' ? 'branch_pickup' THEN
    SELECT cd.centroid INTO v_district
    FROM public.addresses a
    JOIN public.canonical_districts cd ON cd.organization_id = v_shipment.organization_id
      AND cd.is_active AND lower(btrim(a.district)) IN (lower(cd.name_canonical), lower(cd.name_arabic))
    JOIN public.canonical_cities cc ON cc.id = cd.city_id AND cc.organization_id = cd.organization_id
      AND cc.is_active AND lower(btrim(a.city)) IN (lower(cc.name_canonical), lower(cc.name_arabic))
    WHERE a.id = v_shipment.destination_address_id AND a.client_id = v_shipment.client_id
    ORDER BY cd.centroid IS NULL, cd.id
    LIMIT 1;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', b.id, 'name', b.name,
      'address', jsonb_strip_nulls(jsonb_build_object(
        'formatted', b.address->>'formatted', 'line1', b.address->>'line1', 'street', b.address->>'street',
        'district', b.address->>'district', 'city', b.address->>'city', 'postal_code', b.address->>'postal_code'
      )),
      'opening_hours', jsonb_strip_nulls(jsonb_build_object(
        'timezone', b.timezone,
        'opens_at', b.operating_hours->>'opens_at',
        'closes_at', b.operating_hours->>'closes_at'
      )),
      'distance_km', round((distance.metres / 1000)::numeric, 1)
    ) ORDER BY distance.metres NULLS LAST, b.name, b.id), '[]'::jsonb)
    INTO v_branches
    FROM public.branches b
    CROSS JOIN LATERAL (SELECT ST_Distance(b.coordinates, v_district) AS metres) distance
    WHERE b.organization_id = v_shipment.organization_id
      AND b.is_active AND b.metadata->'pickup_enabled' = 'true'::jsonb;

    v_options := jsonb_set(v_options, '{branches}', v_branches);
  END IF;

  RETURN jsonb_build_object('ok', true, 'delivery_options', v_options);
END;
$function$;
REVOKE ALL ON FUNCTION api.public_tracking_delivery_options_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.public_tracking_delivery_options_v1(jsonb) TO service_role;

CREATE OR REPLACE FUNCTION api.public_tracking_proof_v1(p_input jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_body jsonb := public.public_tracking_session_v1(p_input);
  v_session record;
  v_delivery record;
  v_policy jsonb;
  v_until timestamptz;
  v_artifacts jsonb := '[]'::jsonb;
  v_state text := 'unavailable';
  v_now timestamptz := workflow_now();
BEGIN
  IF v_body->'ok' IS DISTINCT FROM 'true'::jsonb THEN
    RETURN v_body;
  END IF;

  SELECT ts.*, s.status AS shipment_status
  INTO v_session
  FROM public.tracking_sessions ts
  JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) =
    (ts.shipment_id, ts.client_id, ts.organization_id)
  WHERE ts.id = public.tracking_session_id_v1(btrim(p_input->>'session_token'))
    AND s.tracking_number = v_body #>> '{tracking,shipment,tracking_number}';

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_session'));
  END IF;

  v_policy := public.public_tracking_policy_v1(jsonb_build_object(
    'organization_id', v_session.organization_id,
    'client_id', v_session.client_id,
    'sender_id', v_session.sender_id
  ));

  SELECT sa.id, sa.timestamp, sa.pod_captured_at, sa.action_data,
    COALESCE(
      sa.action_data #>> '{delivery_completion,signature_artifact_id}',
      sa.action_data #>> '{task_event_payload,pod,signature_artifact_id}',
      sa.action_data #>> '{task_event_payload,signature_artifact_id}',
      sa.action_data #>> '{pod,signature_artifact_id}',
      sa.action_data->>'signature_artifact_id'
    ) AS signature_artifact_id
  INTO v_delivery
  FROM public.shipment_actions sa
  WHERE (sa.shipment_id, sa.client_id, sa.organization_id) =
    (v_session.shipment_id, v_session.client_id, v_session.organization_id)
    AND sa.timestamp <= v_now
    AND (
      (v_session.shipment_status = 'delivered' AND sa.canonical_status = 'delivered')
      OR (sa.delivery_completion_kind = 'partial' AND sa.delivered_box_count > 0)
    )
  ORDER BY sa.timestamp DESC, sa.created_at DESC, sa.id DESC
  LIMIT 1;

  IF FOUND AND public.public_tracking_bool_v1(v_policy, '{proof,enabled}', true) THEN
    v_until := v_delivery.timestamp + make_interval(hours =>
      public.public_tracking_int_v1(v_policy, '{proof,window_hours}', 24, 1, 168)
    );

    IF v_until <= v_now THEN
      v_state := 'expired';
    ELSE
      WITH eligible AS (
        SELECT a.id, a.storage_bucket, a.storage_key, a.mime_type, a.created_at,
          CASE
            WHEN a.id::text = v_delivery.signature_artifact_id
              OR a.metadata->>'artifact_kind' = 'signature' THEN 'signature'
            WHEN a.metadata->>'artifact_kind' IN ('photo', 'pod_photo')
              OR v_delivery.signature_artifact_id IS DISTINCT FROM a.id::text
                AND a.metadata->>'artifact_kind' IS NULL THEN 'photo'
          END AS kind
        FROM public.artifact_links al
        JOIN public.artifacts a ON a.id = al.artifact_id AND a.organization_id = al.organization_id
        WHERE al.organization_id = v_session.organization_id
          AND al.resource_type = 'shipment_action' AND al.resource_id = v_delivery.id
          AND al.relation_type = 'pod'
          AND a.storage_bucket = 'fieldops-evidence'
          AND a.storage_key COLLATE "C" ~
            ('^' || v_session.organization_id::text || '/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$')
          AND a.storage_key !~ '(^|/)\.{1,2}(/|$)'
          AND a.mime_type IN ('image/png', 'image/jpeg', 'image/jpg')
          AND a.size_bytes BETWEEN 1 AND 5 * 1024 * 1024
          AND a.metadata->'hide_from_public_tracking' IS DISTINCT FROM 'true'::jsonb
          AND al.metadata->'hide_from_public_tracking' IS DISTINCT FROM 'true'::jsonb
      ),
      selected AS (
        SELECT DISTINCT ON (kind) *
        FROM eligible
        WHERE kind IS NOT NULL
          AND public.public_tracking_bool_v1(v_policy, ARRAY['proof', kind || '_enabled'], true)
        ORDER BY kind, created_at DESC, id DESC
      )
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', id, 'kind', kind, 'captured_at', COALESCE(public.parse_external_timestamp_v1(v_delivery.pod_captured_at), v_delivery.timestamp),
        'storage_bucket', storage_bucket, 'storage_key', storage_key, 'mime_type', mime_type
      ) ORDER BY kind), '[]'::jsonb)
      INTO v_artifacts
      FROM selected;

      IF jsonb_array_length(v_artifacts) > 0 THEN
        v_state := 'available';
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true, 'session_id', v_session.id, 'session_expires_at', v_session.expires_at,
    'organization_id', v_session.organization_id,
    'proof', jsonb_build_object(
      'state', v_state,
      'available_until', CASE WHEN v_state <> 'unavailable' THEN v_until END,
      'recipient_name', CASE WHEN v_state = 'available' THEN
        COALESCE(public.public_tracking_mask_name_v1(COALESCE(
          v_delivery.action_data #>> '{delivery_completion,recipient_name}',
          v_delivery.action_data #>> '{task_event_payload,pod,recipient_name}',
          v_delivery.action_data #>> '{pod,recipient_name}'
        ), 1), v_body #>> '{tracking,recipient,name}')
      END,
      'artifacts', v_artifacts
    )
  );
END;
$function$;
REVOKE ALL ON FUNCTION api.public_tracking_proof_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.public_tracking_proof_v1(jsonb) TO service_role;

CREATE OR REPLACE FUNCTION api.public_tracking_submit_contact_v1(p_input jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_input jsonb := COALESCE(p_input, '{}'::jsonb);
  v_token text := NULLIF(btrim(COALESCE(v_input->>'session_token', '')), '');
  v_ip_hash text := NULLIF(btrim(COALESCE(v_input->>'ip_hash', '')), '');
  v_target text;
  v_subject text;
  v_message text;
  v_request_type text;
  v_rate record;
  v_session record;
  v_policy jsonb;
  v_route_run_id uuid;
  v_driver_user_id uuid;
  v_case public.support_cases%ROWTYPE;
  v_window_seconds int;
  v_max_messages int;
  v_message_id uuid;
  v_created_at timestamptz;
  v_error text;
BEGIN
  IF v_token IS NULL OR v_ip_hash IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_session'));
  END IF;

  SELECT * INTO v_rate
  FROM public.public_tracking_rate_limit_state_v1(public.public_tracking_policy_v1('{}'::jsonb), 'contact', v_ip_hash)
  LIMIT 1;
  IF COALESCE(v_rate.recent_requests, 0) >= COALESCE(v_rate.max_requests, 1) THEN
    PERFORM public.public_tracking_log_event_v1('contact', v_ip_hash, NULL, 'rate_limited');
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'rate_limited'));
  END IF;

  SELECT ts.id, ts.organization_id, ts.client_id, ts.sender_id, ts.recipient_id, ts.shipment_id, s.tracking_number
  INTO v_session
  FROM public.tracking_sessions ts
  JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) = (ts.shipment_id, ts.client_id, ts.organization_id)
  WHERE ts.id = public.tracking_session_id_v1(v_token);
  IF NOT FOUND THEN
    PERFORM public.public_tracking_log_event_v1('contact', v_ip_hash, NULL, 'invalid_session');
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_session'));
  END IF;

  -- Contact switches and limits use tenant policy because onboarding copies defaults into client and sender rows.
  v_policy := public.public_tracking_policy_v1(jsonb_build_object('organization_id', v_session.organization_id));
  IF jsonb_typeof(v_input->'target') = 'string' THEN
    v_target := v_input->>'target';
  END IF;
  IF jsonb_typeof(v_input->'subject') = 'string' THEN
    v_subject := NULLIF(btrim(v_input->>'subject'), '');
  END IF;
  IF jsonb_typeof(v_input->'message') = 'string' THEN
    v_message := NULLIF(btrim(v_input->>'message'), '');
  END IF;

  -- Messages are required trimmed text up to 1,000 characters; a subject is optional and only for support.
  IF v_target IS NULL OR v_target NOT IN ('support', 'courier')
    OR v_message IS NULL OR char_length(v_message) > 1000
    OR COALESCE(jsonb_typeof(v_input->'subject'), 'null') NOT IN ('string', 'null')
    OR char_length(v_subject) > 200
    OR (v_target = 'courier' AND v_subject IS NOT NULL) THEN
    v_error := 'invalid_request';
  ELSIF NOT public.public_tracking_bool_v1(v_policy, ARRAY['contact', v_target || '_enabled'], TRUE) THEN
    v_error := 'disabled';
  ELSIF v_target = 'courier' THEN
    SELECT c.route_run_id, c.driver_user_id INTO v_route_run_id, v_driver_user_id
    FROM public.public_tracking_active_courier_v1(v_session.organization_id, v_session.client_id, v_session.shipment_id) c;
    IF NOT FOUND THEN
      v_error := 'no_active_courier';
    END IF;
  END IF;

  IF v_error IS NULL THEN
    v_request_type := CASE v_target WHEN 'support' THEN 'contact_support' ELSE 'courier_message' END;
    -- One open case per shipment and target (and per courier run), so concurrent first messages share it.
    PERFORM pg_advisory_xact_lock(hashtext('public_tracking_contact:' || v_session.shipment_id || ':' || v_request_type));
    SELECT sc.* INTO v_case
    FROM public.support_cases sc
    WHERE (sc.organization_id, sc.client_id, sc.resource_type, sc.resource_id) =
        (v_session.organization_id, v_session.client_id, 'shipment', v_session.shipment_id)
      AND sc.request_source = 'public_tracking_contact'
      AND sc.request_type_key = v_request_type
      AND sc.status IN ('open', 'in_progress')
      AND (v_target = 'support' OR (
        sc.metadata->>'route_run_id' = v_route_run_id::text
        AND sc.metadata->>'driver_user_id' = v_driver_user_id::text))
    ORDER BY sc.created_at DESC, sc.id DESC
    LIMIT 1
    FOR UPDATE;

    IF v_case.id IS NOT NULL THEN
      v_window_seconds := public.public_tracking_int_v1(v_policy, ARRAY['rate_limit', 'contact_case', 'window_seconds'], 3600, 1, 86400);
      v_max_messages := public.public_tracking_int_v1(v_policy, ARRAY['rate_limit', 'contact_case', 'max_requests'], 5, 1, 1000);
      IF (SELECT count(*) FROM public.support_messages m
          WHERE m.support_case_id = v_case.id AND m.actor_system = 'public_tracking'
            AND m.created_at >= workflow_now() - make_interval(secs => v_window_seconds)) >= v_max_messages THEN
        v_error := 'rate_limited';
      END IF;
    ELSE
      INSERT INTO public.support_cases (
        organization_id, client_id, sender_id, resource_type, resource_id, status, priority, subject, channel,
        opened_at, metadata, created_at, updated_at
      )
      VALUES (
        v_session.organization_id, v_session.client_id, v_session.sender_id, 'shipment', v_session.shipment_id,
        'open', 'medium', v_subject, 'in_app', workflow_now(),
        jsonb_strip_nulls(jsonb_build_object(
          'source', 'public_tracking_contact', 'request_type', v_request_type,
          'tracking_number', v_session.tracking_number, 'session_id', v_session.id,
          'recipient_id', v_session.recipient_id,
          'route_run_id', v_route_run_id, 'driver_user_id', v_driver_user_id)),
        workflow_now(), workflow_now()
      )
      RETURNING * INTO v_case;

      INSERT INTO public.support_case_events (
        support_case_id, organization_id, event_type, from_status, to_status, actor_system, payload, case_version, created_at
      )
      VALUES (
        v_case.id, v_case.organization_id, 'support_case.created', NULL, 'open', 'public_tracking',
        jsonb_build_object('request_type', v_request_type, 'channel', 'in_app', 'priority', v_case.priority),
        v_case.version, workflow_now()
      );
    END IF;
  END IF;

  IF v_error IS NULL THEN
    v_message_id := public.public_tracking_emit_support_message_v1(
      v_case.id, v_case.organization_id, 'inbound', 'in_app', 'public_tracking', v_message,
      jsonb_strip_nulls(jsonb_build_object(
        'target', v_target, 'masked', true, 'tracking_session_id', v_session.id,
        'route_run_id', v_route_run_id, 'driver_user_id', v_driver_user_id)));
    SELECT m.created_at INTO v_created_at FROM public.support_messages m WHERE m.id = v_message_id;

    UPDATE public.support_cases SET version = version + 1, updated_at = workflow_now()
    WHERE id = v_case.id
    RETURNING * INTO v_case;
    -- The event repeats the message routing so client and sender readers see it as customer-facing.
    INSERT INTO public.support_case_events (
      support_case_id, organization_id, event_type, from_status, to_status, actor_system, payload, case_version, created_at
    )
    VALUES (
      v_case.id, v_case.organization_id, 'support_case.message_sent', v_case.status, v_case.status, 'public_tracking',
      jsonb_build_object('support_message_id', v_message_id, 'direction', 'inbound', 'channel', 'in_app',
        'has_body', true, 'target', v_target),
      v_case.version, workflow_now()
    );
  END IF;

  PERFORM public.public_tracking_log_event_v1('contact', v_ip_hash, NULL, COALESCE(v_error, 'accepted'),
    v_session.organization_id, v_session.client_id, v_session.shipment_id, v_session.id,
    jsonb_strip_nulls(jsonb_build_object('target', v_target, 'support_case_id', v_case.id, 'support_message_id', v_message_id)));
  IF v_error IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', v_error));
  END IF;

  IF v_target = 'courier' THEN
    RETURN jsonb_build_object('ok', true, 'target', v_target, 'message_id', v_message_id,
      'created_at', v_created_at, 'masked_channel', 'in_app');
  END IF;
  RETURN jsonb_build_object('ok', true, 'target', v_target, 'support_case_id', v_case.id,
    'message_id', v_message_id, 'created_at', v_created_at);
END;
$function$;
REVOKE ALL ON FUNCTION api.public_tracking_submit_contact_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.public_tracking_submit_contact_v1(jsonb) TO service_role;

CREATE OR REPLACE FUNCTION api.public_tracking_submit_feedback_v1(p_input jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_input jsonb := COALESCE(p_input, '{}'::jsonb);
  v_token text := NULLIF(btrim(COALESCE(v_input->>'session_token', '')), '');
  v_ip_hash text := NULLIF(btrim(COALESCE(v_input->>'ip_hash', '')), '');
  v_comment text;
  v_rate record;
  v_session record;
  v_shipment public.shipments%ROWTYPE;
  v_driver uuid;
  v_feedback public.feedback_events%ROWTYPE;
  v_error text;
BEGIN
  IF v_token IS NULL OR v_ip_hash IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_session'));
  END IF;

  SELECT * INTO v_rate
  FROM public.public_tracking_rate_limit_state_v1(public.public_tracking_policy_v1('{}'::jsonb), 'feedback', v_ip_hash)
  LIMIT 1;
  IF COALESCE(v_rate.recent_requests, 0) >= COALESCE(v_rate.max_requests, 1) THEN
    PERFORM public.public_tracking_log_event_v1('feedback', v_ip_hash, NULL, 'rate_limited');
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'rate_limited'));
  END IF;

  SELECT ts.id, ts.organization_id, ts.client_id, ts.sender_id, ts.recipient_id, ts.shipment_id
  INTO v_session
  FROM public.tracking_sessions ts
  WHERE ts.id = public.tracking_session_id_v1(v_token);
  IF NOT FOUND THEN
    PERFORM public.public_tracking_log_event_v1('feedback', v_ip_hash, NULL, 'invalid_session');
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_session'));
  END IF;

  IF jsonb_typeof(v_input->'comment') = 'string' THEN
    v_comment := NULLIF(btrim(v_input->>'comment'), '');
  END IF;
  -- Ratings are whole stars; comments are optional trimmed text.
  IF jsonb_typeof(v_input->'rating') IS DISTINCT FROM 'number' OR v_input->>'rating' !~ '^[1-5]$'
    OR COALESCE(jsonb_typeof(v_input->'comment'), 'null') NOT IN ('string', 'null')
    OR char_length(v_comment) > 1000 THEN
    v_error := 'invalid_request';
  ELSE
    SELECT s.* INTO v_shipment
    FROM public.shipments s
    WHERE (s.id, s.client_id, s.organization_id) = (v_session.shipment_id, v_session.client_id, v_session.organization_id)
    FOR UPDATE;
    IF v_shipment.status IS DISTINCT FROM 'delivered' THEN
      v_error := 'not_delivered';
    END IF;
  END IF;

  IF v_error IS NULL THEN
    -- Attribute the rating as v_driver_directory attributes the delivery.
    SELECT assignment.driver_user_id INTO v_driver
    FROM public.route_stops stop
    JOIN public.route_run_assignments assignment
      ON assignment.organization_id = stop.organization_id AND assignment.route_run_id = stop.route_run_id
      AND assignment.driver_user_id IS NOT NULL
      AND assignment.assigned_at <= COALESCE(v_shipment.delivered_at, workflow_now())
      AND assignment.assignment_status IN ('accepted', 'completed')
      AND assignment.accepted_at <= COALESCE(v_shipment.delivered_at, workflow_now())
    WHERE (stop.organization_id, stop.client_id, stop.shipment_id) =
        (v_shipment.organization_id, v_shipment.client_id, v_shipment.id)
      AND stop.stop_kind = 'delivery'
      AND stop.created_at <= COALESCE(v_shipment.delivered_at, workflow_now())
    ORDER BY stop.created_at DESC, assignment.assigned_at DESC, stop.id
    LIMIT 1;

    INSERT INTO public.feedback_events (
      organization_id, client_id, sender_id, recipient_id, shipment_id, driver_user_id,
      channel, rating, comment, metadata
    )
    VALUES (
      v_shipment.organization_id, v_shipment.client_id, v_session.sender_id, v_session.recipient_id,
      v_shipment.id, v_driver, 'web', (v_input->>'rating')::int, v_comment,
      jsonb_build_object('source', 'public_tracking', 'tracking_session_id', v_session.id)
    )
    ON CONFLICT DO NOTHING
    RETURNING * INTO v_feedback;
    IF v_feedback.id IS NULL THEN
      v_error := 'already_submitted';
    END IF;
  END IF;

  PERFORM public.public_tracking_log_event_v1('feedback', v_ip_hash, NULL, COALESCE(v_error, 'accepted'),
    v_session.organization_id, v_session.client_id, v_session.shipment_id, v_session.id,
    CASE WHEN v_feedback.id IS NOT NULL THEN jsonb_build_object('feedback_id', v_feedback.id) ELSE '{}'::jsonb END);
  IF v_error IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', v_error));
  END IF;

  RETURN jsonb_build_object(
    'ok', true, 'feedback_id', v_feedback.id, 'rating', v_feedback.rating, 'created_at', v_feedback.created_at
  );
END;
$function$;
REVOKE ALL ON FUNCTION api.public_tracking_submit_feedback_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.public_tracking_submit_feedback_v1(jsonb) TO service_role;

COMMIT;
