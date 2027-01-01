-- DEV-04: durable request idempotency for client-key API Gateway mutations.
-- The ledger stores the complete RPC response so retries do not re-run a mutation.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE TABLE public.client_api_idempotency_ledger (
  organization_id UUID NOT NULL,
  api_key_id UUID NOT NULL REFERENCES public.client_api_keys(source_id) ON DELETE CASCADE,
  method TEXT NOT NULL CHECK (method = upper(method) AND char_length(method) BETWEEN 1 AND 16),
  path TEXT NOT NULL CHECK (path LIKE '/%' AND char_length(path) <= 2048),
  idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 255),
  request_fingerprint TEXT NOT NULL CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  response_status INTEGER NOT NULL CHECK (response_status BETWEEN 100 AND 599),
  response_headers JSONB NOT NULL DEFAULT '{}'::jsonb,
  response_body JSONB NOT NULL,
  response_payload JSONB NOT NULL,
  completed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, api_key_id, method, path, idempotency_key)
);

CREATE INDEX idx_client_api_idempotency_ledger_key
  ON public.client_api_idempotency_ledger (api_key_id, created_at DESC);
CREATE INDEX idx_client_api_idempotency_ledger_retention
  ON public.client_api_idempotency_ledger (completed_at);
CREATE TRIGGER trg_client_api_idempotency_ledger_set_updated_at
  BEFORE UPDATE ON public.client_api_idempotency_ledger
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'client_api_idempotency_ledger', TRUE, TRUE, FALSE,
  'Response ledger for client API-key mutations. Rows are replayed by the gateway and are scoped by organization and key.');

-- Additive extension for the closed durable-persistence registry. The API route
-- is a control-plane projection, so it is registered separately from the
-- ingress-owned surfaces in the landed redaction migration.
CREATE FUNCTION public.client_api_idempotency_persistence_registry_v1()
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT jsonb_build_array(jsonb_build_object(
    'surface_id', 'client_api.idempotency_ledger.path',
    'schema', 'public',
    'table', 'client_api_idempotency_ledger',
    'column', 'path',
    'nested_path', ARRAY[]::TEXT[],
    'representation', 'text_url_path',
    'classification', 'route',
    'sanitizer', 'normalize_api_path',
    'policy_source', 'client_api_gateway_intake_v1',
    'writer', 'client_api_gateway_intake_v1',
    'backfill', 'none',
    'malformed_semantics', 'reject',
    'null_semantics', 'not_null',
    'mode', 'client_api_path',
    'version', 1
  ));
$function$;
COMMENT ON FUNCTION public.client_api_idempotency_persistence_registry_v1()
  IS 'Additive persistence-registry extension for the client API idempotency route projection.';
REVOKE EXECUTE ON FUNCTION public.client_api_idempotency_persistence_registry_v1() FROM PUBLIC;

ALTER TABLE public.client_api_idempotency_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.client_api_idempotency_ledger FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY client_api_idempotency_ledger_internal ON public.client_api_idempotency_ledger
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

CREATE FUNCTION public.client_api_gateway_intake_without_idempotency_v1(p_token TEXT, p_method TEXT, p_path TEXT, p_headers JSONB, p_body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_key public.client_api_keys;
  v_source public.webhook_sources;
  v_corr UUID := COALESCE(public.mapping_studio_try_uuid_v1(COALESCE(NULLIF(p_headers->>'x-correlation-id', ''), NULLIF(p_headers->>'x-request-id', ''))),
    public.current_correlation_id(), gen_random_uuid());
  v_method TEXT := upper(COALESCE(p_method, ''));
  v_path TEXT := public.normalize_api_path(p_path);
  v_right TEXT;
  v_reference TEXT;
  v_status INTEGER;
  v_error TEXT;
  v_answer JSONB;
  v_created JSONB;
  v_shipment public.shipments;
  v_body JSONB := COALESCE(p_body, '{}'::jsonb);
  v_sender TEXT;
  v_claims TEXT := COALESCE(current_setting('request.jwt.claims', TRUE), '');
  v_claim_sub TEXT := COALESCE(current_setting('request.jwt.claim.sub', TRUE), '');
  v_claim_role TEXT := COALESCE(current_setting('request.jwt.claim.role', TRUE), '');
BEGIN
  IF p_token IS NULL OR p_token !~ '^mxk_[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;
  SELECT ws.* INTO v_source FROM public.webhook_sources ws
   WHERE ws.auth_token_digest = encode(extensions.digest(p_token, 'sha256'), 'hex') AND ws.managed_by = 'client_api_key';
  SELECT k.* INTO v_key FROM public.client_api_keys k WHERE k.source_id = v_source.id;
  IF v_key.source_id IS NULL OR public.client_api_keys_problem_v1(v_key) IS NOT NULL
     -- An address ends up in logs and history, so a key is accepted only from a header.
     OR p_headers->>'x-masarx-auth-source' IN ('path', 'query') THEN
    RETURN jsonb_build_object('action', 'error', 'status', 401, 'body', jsonb_build_object('error', 'invalid_token'), 'correlation_id', v_corr);
  END IF;

  v_answer := public.consume_webhook_source_rate_limit_v1(v_source.id, 'api_gateway_intake', 'api_gateway', v_corr,
    jsonb_build_object('method', left(v_method, 10), 'client_api_key', TRUE));
  IF v_answer IS NOT NULL THEN
    RETURN v_answer || jsonb_build_object('action', 'error', 'correlation_id', v_corr);
  END IF;
  UPDATE public.client_api_keys k SET last_used_at = clock_timestamp()
   WHERE k.source_id = v_source.id AND (k.last_used_at IS NULL OR k.last_used_at < clock_timestamp() - interval '1 minute');

  IF v_path = '/api/v1/shipments' AND v_method = 'POST' THEN
    v_right := 'shipments.create';
  ELSIF v_path ~ '^/api/v1/shipments/[^/]+$' AND v_method = 'GET' THEN
    v_right := 'shipments.read';
  ELSE
    RETURN jsonb_build_object('action', 'error', 'status', 404, 'body', jsonb_build_object('error', 'route_not_found'), 'correlation_id', v_corr);
  END IF;
  IF NOT v_right = ANY (v_key.rights) OR NOT public.client_api_keys_person_may_v1(v_key.owner_user_id, v_key.client_id, v_right) THEN
    RETURN jsonb_build_object('action', 'error', 'status', 403, 'body', jsonb_build_object('error', 'right_not_held', 'right', v_right), 'correlation_id', v_corr);
  END IF;

  IF v_right = 'shipments.read' THEN
    BEGIN
      SELECT NULLIF(btrim(convert_from(decode(string_agg(COALESCE(m[1], encode(convert_to(m[2], 'UTF8'), 'hex')), '' ORDER BY ord), 'hex'), 'UTF8')), '')
        INTO v_reference
        FROM regexp_matches(split_part(v_path, '/', 5), '%([0-9A-Fa-f]{2})|(.)', 'gs') WITH ORDINALITY AS part(m, ord);
    EXCEPTION WHEN character_not_in_repertoire OR untranslatable_character THEN
      v_reference := NULL;
    END;
    SELECT s.* INTO v_shipment FROM public.shipments s
     WHERE s.organization_id = v_key.organization_id AND s.client_id = v_key.client_id
       AND (v_source.sender_id IS NULL OR s.sender_id = v_source.sender_id)
       AND (s.tracking_upper = upper(v_reference) OR s.client_reference_upper = upper(v_reference))
     ORDER BY (s.tracking_upper = upper(v_reference)) DESC, s.created_at DESC LIMIT 1;
    IF v_shipment.id IS NULL THEN
      RETURN jsonb_build_object('action', 'error', 'status', 404, 'body', jsonb_build_object('error', 'shipment_not_found'), 'correlation_id', v_corr);
    END IF;
    v_status := 200;
  ELSE
    -- Only the fields named here are read, so a caller learns about a misspelt or unsupported one.
    IF jsonb_typeof(v_body) <> 'object' THEN
      v_error := 'body_invalid';
    ELSE
      SELECT f INTO v_error FROM jsonb_object_keys(v_body) f
       WHERE f NOT IN ('client_reference_number', 'recipient', 'destination_address', 'cod', 'service_type', 'service_offering_id', 'sender_id') LIMIT 1;
      v_error := CASE WHEN v_error IS NOT NULL THEN 'field_not_supported'
        -- The reference makes a repeated request safe.
        WHEN jsonb_typeof(v_body->'client_reference_number') IS DISTINCT FROM 'string' OR btrim(v_body->>'client_reference_number') = '' THEN 'client_reference_number_required'
        WHEN length(v_body->>'client_reference_number') > 120 OR length(v_body::text) > 16384 THEN 'shipment_create_input_too_long'
        WHEN COALESCE(jsonb_typeof(v_body->'recipient'), 'null') = 'null' THEN 'recipient_required'
        WHEN COALESCE(jsonb_typeof(v_body->'destination_address'), 'null') = 'null' THEN 'destination_address_required'
        WHEN NULLIF(v_body->>'sender_id', '') IS NOT NULL AND public.mapping_studio_try_uuid_v1(v_body->>'sender_id') IS NULL THEN 'sender_not_found' END;
    END IF;
    IF v_error IS NOT NULL THEN
      RETURN jsonb_build_object('action', 'error', 'status', 422, 'body', jsonb_build_object('error', v_error), 'correlation_id', v_corr);
    END IF;
    v_reference := btrim(v_body->>'client_reference_number');
    v_sender := COALESCE(NULLIF(v_body->>'sender_id', ''), v_source.sender_id::text);
    IF (v_source.sender_id IS NOT NULL AND v_sender::uuid <> v_source.sender_id)
       OR (v_sender IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM public.senders s WHERE s.id = v_sender::uuid AND s.client_id = v_key.client_id AND s.status = 'active')) THEN
      RETURN jsonb_build_object('action', 'error', 'status', 403, 'body', jsonb_build_object('error', 'sender_not_allowed'), 'correlation_id', v_corr);
    END IF;

    -- The same lock and lookup as the create function. They are repeated because that function skips them for a caller
    -- it takes for a server job, which the gateway is on some deployments.
    PERFORM pg_advisory_xact_lock(hashtextextended('shipment_create_reference:' || v_key.client_id::text || ':' || upper(v_reference), 0));
    SELECT s.* INTO v_shipment FROM public.find_shipment_by_client_reference_v1(v_key.client_id, v_reference) f
      JOIN public.shipments s ON s.id = f.shipment_id AND s.client_id = v_key.client_id;
    IF v_shipment.id IS NOT NULL THEN
      IF v_shipment.sender_id IS DISTINCT FROM v_sender::uuid THEN
        RETURN jsonb_build_object('action', 'error', 'status', 409, 'body', jsonb_build_object('error', 'client_reference_in_use'), 'correlation_id', v_corr);
      END IF;
      v_status := 200;
    ELSE
      BEGIN
        -- Runs as the key's owner, so every check on that person applies here too.
        PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_key.owner_user_id, 'role', 'authenticated')::text, TRUE),
          set_config('request.jwt.claim.sub', v_key.owner_user_id::text, TRUE), set_config('request.jwt.claim.role', 'authenticated', TRUE);
        v_created := public.ui_create_shipment_v1(
          p_client_id := v_key.client_id, p_sender_id := v_sender::uuid, p_service_type := v_body->>'service_type',
          p_client_reference_number := v_reference,
          p_metadata := jsonb_strip_nulls(jsonb_build_object('recipient', v_body->'recipient', 'destination_address', v_body->'destination_address',
            'cod', v_body->'cod', 'service_offering_id', v_body->'service_offering_id')));
        SELECT s.* INTO v_shipment FROM public.shipments s
         WHERE s.id = (v_created->>'shipment_id')::uuid AND s.client_id = v_key.client_id AND s.organization_id = v_key.organization_id;
        IF v_shipment.id IS NULL THEN
          RAISE EXCEPTION 'shipment_not_created' USING ERRCODE = '22023';
        END IF;
        PERFORM public.client_api_keys_log_v1(v_key.organization_id, 'shipment', v_shipment.id, 'client_api_gateway_intake_v1', 'shipment_created',
          jsonb_build_object('client_id', v_key.client_id, 'client_api_key_id', v_source.id));
      EXCEPTION WHEN insufficient_privilege OR unique_violation OR data_exception OR integrity_constraint_violation OR raise_exception THEN
        -- Rolled back to before the attempt, the borrowed identity included. Only short codes leave the server.
        RETURN jsonb_build_object('action', 'error',
          'status', CASE WHEN SQLSTATE = '42501' THEN 403 WHEN SQLSTATE = '23505' THEN 409 ELSE 422 END,
          'body', jsonb_build_object('error', CASE WHEN SQLERRM ~ '^[a-z][a-z0-9_]{2,60}$' THEN SQLERRM ELSE 'shipment_refused' END), 'correlation_id', v_corr);
      END;
      PERFORM set_config('request.jwt.claims', v_claims, TRUE), set_config('request.jwt.claim.sub', v_claim_sub, TRUE),
        set_config('request.jwt.claim.role', v_claim_role, TRUE);
      v_status := 201;
    END IF;
  END IF;

  RETURN jsonb_build_object('action', 'respond', 'status', v_status, 'correlation_id', v_corr, 'body', jsonb_build_object('shipment', jsonb_build_object(
    'id', v_shipment.id, 'tracking_number', v_shipment.tracking_number, 'client_reference_number', v_shipment.client_reference_number,
    'status', v_shipment.status, 'status_updated_at', v_shipment.status_updated_at, 'created_at', v_shipment.created_at)));
END;
$function$;
CREATE OR REPLACE FUNCTION public.client_api_gateway_intake_v1(
  p_token TEXT,
  p_method TEXT,
  p_path TEXT,
  p_headers JSONB,
  p_body JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_source public.webhook_sources;
  v_key public.client_api_keys;
  v_method TEXT := upper(COALESCE(p_method, ''));
  v_path TEXT := public.normalize_api_path(p_path);
  v_headers JSONB := COALESCE(p_headers, '{}'::jsonb);
  v_corr UUID := COALESCE(public.mapping_studio_try_uuid_v1(COALESCE(NULLIF(v_headers->>'x-correlation-id', ''), NULLIF(v_headers->>'x-request-id', ''))), public.current_correlation_id(), gen_random_uuid());
  v_right TEXT;
  v_idempotency_key TEXT := NULLIF(btrim(COALESCE(p_headers->>'idempotency-key', p_headers->>'Idempotency-Key', '')), '');
  v_fingerprint TEXT;
  v_result JSONB;
  v_ledger public.client_api_idempotency_ledger;
BEGIN
  -- Provider tokens and read-only client-key calls keep their existing path.
  IF p_token IS NULL OR p_token !~ '^mxk_[0-9a-f]{64}$'
     OR v_idempotency_key IS NULL
     OR v_method <> 'POST' OR v_path IS DISTINCT FROM '/api/v1/shipments'
     OR v_headers->>'x-masarx-auth-source' IN ('path', 'query') THEN
    RETURN public.client_api_gateway_intake_without_idempotency_v1(p_token, p_method, p_path, p_headers, p_body);
  END IF;

  SELECT ws.* INTO v_source
    FROM public.webhook_sources ws
   WHERE ws.auth_token_digest = encode(extensions.digest(p_token, 'sha256'), 'hex')
     AND ws.managed_by = 'client_api_key'
   LIMIT 1;
  SELECT k.* INTO v_key FROM public.client_api_keys k WHERE k.source_id = v_source.id;

  -- Let the original function return its uniform 401/404/403 response for keys
  -- that are unknown, disabled, expired, or outside the supported mutation set.
  IF v_key.source_id IS NULL OR public.client_api_keys_problem_v1(v_key) IS NOT NULL THEN
    RETURN public.client_api_gateway_intake_without_idempotency_v1(p_token, p_method, p_path, p_headers, p_body);
  END IF;

  -- Re-evaluate the route capability before both the first write and every replay.
  -- A stored response never outlives a capability revocation on its mutation route.
  IF v_method = 'POST' AND v_path = '/api/v1/shipments' THEN
    v_right := 'shipments.create';
  END IF;
  IF v_right IS NOT NULL
     AND (NOT v_right = ANY (v_key.rights)
       OR NOT public.client_api_keys_person_may_v1(v_key.owner_user_id, v_key.client_id, v_right)) THEN
    RETURN jsonb_build_object(
      'action', 'error', 'status', 403,
      'body', jsonb_build_object('error', 'right_not_held', 'right', v_right),
      'correlation_id', v_corr
    );
  END IF;

  IF char_length(v_idempotency_key) > 255 THEN
    RETURN jsonb_build_object(
      'action', 'error', 'status', 400,
      'headers', jsonb_build_object('content-type', 'application/json'),
      'body', jsonb_build_object('error', 'idempotency_key_invalid'),
      'correlation_id', v_corr
    );
  END IF;

  v_fingerprint := encode(extensions.digest(convert_to(jsonb_build_object(
    'method', v_method,
    'path', v_path,
    'body', COALESCE(p_body, '{}'::jsonb)
  )::text, 'UTF8'), 'sha256'), 'hex');

  INSERT INTO public.client_api_idempotency_ledger (
    organization_id, api_key_id, method, path, idempotency_key, request_fingerprint,
    response_status, response_headers, response_body, response_payload
  )
  VALUES (
    v_key.organization_id, v_key.source_id, v_method, v_path, v_idempotency_key, v_fingerprint,
    102, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
  )
  ON CONFLICT (organization_id, api_key_id, method, path, idempotency_key) DO NOTHING
  RETURNING * INTO v_ledger;

  IF NOT FOUND THEN
    SELECT * INTO v_ledger
      FROM public.client_api_idempotency_ledger
     WHERE organization_id = v_key.organization_id
       AND api_key_id = v_key.source_id
       AND method = v_method
       AND path = v_path
       AND idempotency_key = v_idempotency_key
     FOR UPDATE;
    -- Authorization may have changed while the first request held the row.
    SELECT k.* INTO v_key FROM public.client_api_keys k WHERE k.source_id = v_source.id;
    IF v_key.source_id IS NULL OR public.client_api_keys_problem_v1(v_key) IS NOT NULL THEN
      RETURN jsonb_build_object('action', 'error', 'status', 401, 'body', jsonb_build_object('error', 'invalid_token'), 'correlation_id', v_corr);
    END IF;
    IF NOT v_right = ANY (v_key.rights) OR NOT public.client_api_keys_person_may_v1(v_key.owner_user_id, v_key.client_id, v_right) THEN
      RETURN jsonb_build_object('action', 'error', 'status', 403, 'body', jsonb_build_object('error', 'right_not_held', 'right', v_right), 'correlation_id', v_corr);
    END IF;
    IF v_ledger.request_fingerprint IS DISTINCT FROM v_fingerprint THEN
      RETURN jsonb_build_object(
        'action', 'error',
        'status', 409,
        'headers', jsonb_build_object('content-type', 'application/problem+json'),
        'body', jsonb_build_object(
          'type', 'https://masarx.dev/problems/idempotency-key-reused',
          'title', 'Idempotency key reused with a different request',
          'status', 409,
          'detail', 'The Idempotency-Key was already used with a different request fingerprint.',
          'code', 'idempotency_key_mismatch'
        )
      );
    END IF;
    IF v_ledger.response_payload <> '{}'::jsonb THEN
      RETURN v_ledger.response_payload;
    END IF;
  END IF;

  -- The unique insert and the mutation share this transaction. A concurrent
  -- retry waits on the unique row until this response is committed, then
  -- replays it without executing the mutation a second time.
  v_result := public.client_api_gateway_intake_without_idempotency_v1(p_token, p_method, p_path, p_headers, p_body);
  -- A transient rejection must not prevent a later, authorized attempt.
  IF (v_result->>'status')::integer IN (401, 403, 429) THEN
    DELETE FROM public.client_api_idempotency_ledger
     WHERE organization_id = v_key.organization_id AND api_key_id = v_key.source_id
       AND method = v_method AND path = v_path AND idempotency_key = v_idempotency_key;
    RETURN v_result;
  END IF;
  v_result := v_result || jsonb_build_object(
    'headers', COALESCE(v_result->'headers', jsonb_build_object('content-type', 'application/json'))
  );
  UPDATE public.client_api_idempotency_ledger
     SET response_status = COALESCE((v_result->>'status')::INTEGER, 500),
         response_headers = COALESCE(v_result->'headers', '{}'::jsonb),
         response_body = COALESCE(v_result->'body', '{}'::jsonb),
         response_payload = v_result,
         completed_at = clock_timestamp(),
         updated_at = clock_timestamp()
   WHERE organization_id = v_key.organization_id
     AND api_key_id = v_key.source_id
     AND method = v_method
     AND path = v_path
     AND idempotency_key = v_idempotency_key;
  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.client_api_gateway_intake_without_idempotency_v1(TEXT, TEXT, TEXT, JSONB, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.client_api_gateway_intake_v1(TEXT, TEXT, TEXT, JSONB, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.client_api_idempotency_ledger IS
  'Atomic response ledger for client API-key mutations. The composite key includes tenant, API key, method, path, and Idempotency-Key.';
COMMENT ON FUNCTION public.client_api_gateway_intake_v1(TEXT, TEXT, TEXT, JSONB, JSONB) IS
  'Client API gateway intake with transactional request-fingerprint idempotency and exact response replay.';

COMMIT;
