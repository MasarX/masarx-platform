-- DEV-04: durable request idempotency for client-key API Gateway mutations.
-- The ledger stores the complete RPC response so retries do not re-run a mutation.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE TABLE public.api_gateway_idempotency_ledger (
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

CREATE INDEX idx_api_gateway_idempotency_ledger_key
  ON public.api_gateway_idempotency_ledger (api_key_id, created_at DESC);
CREATE INDEX idx_api_gateway_idempotency_ledger_retention
  ON public.api_gateway_idempotency_ledger (completed_at);
CREATE TRIGGER trg_api_gateway_idempotency_ledger_set_updated_at
  BEFORE UPDATE ON public.api_gateway_idempotency_ledger
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'api_gateway_idempotency_ledger', TRUE, TRUE, FALSE,
  'Response ledger for client API-key mutations. Rows are replayed by the gateway and are scoped by organization and key.');

ALTER TABLE public.api_gateway_idempotency_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.api_gateway_idempotency_ledger FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY api_gateway_idempotency_ledger_internal ON public.api_gateway_idempotency_ledger
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

ALTER FUNCTION public.client_api_gateway_intake_v1(TEXT, TEXT, TEXT, JSONB, JSONB)
  RENAME TO client_api_gateway_intake_without_idempotency_v1;

CREATE FUNCTION public.client_api_gateway_intake_v1(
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
  v_idempotency_key TEXT := NULLIF(btrim(COALESCE(p_headers->>'idempotency-key', p_headers->>'Idempotency-Key', '')), '');
  v_fingerprint TEXT;
  v_result JSONB;
  v_ledger public.api_gateway_idempotency_ledger;
BEGIN
  -- Provider tokens and read-only client-key calls keep their existing path.
  IF p_token IS NULL OR p_token !~ '^mxk_[0-9a-f]{64}$'
     OR v_method NOT IN ('POST', 'PUT', 'PATCH', 'DELETE') THEN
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

  -- The key remains optional for backwards compatibility. Once supplied, every
  -- retry is checked against this canonical method/path/query/body fingerprint.
  IF v_idempotency_key IS NULL THEN
    RETURN public.client_api_gateway_intake_without_idempotency_v1(p_token, p_method, p_path, p_headers, p_body);
  END IF;
  IF char_length(v_idempotency_key) > 255 THEN
    RETURN jsonb_build_object(
      'action', 'error', 'status', 400,
      'headers', jsonb_build_object('content-type', 'application/json'),
      'body', jsonb_build_object('error', 'idempotency_key_invalid'),
      'correlation_id', COALESCE(public.mapping_studio_try_uuid_v1(COALESCE(NULLIF(v_headers->>'x-correlation-id', ''), NULLIF(v_headers->>'x-request-id', ''))), gen_random_uuid())
    );
  END IF;

  v_fingerprint := encode(extensions.digest(convert_to(jsonb_build_object(
    'method', v_method,
    'path', v_path,
    'query_string', '',
    'body', COALESCE(p_body, '{}'::jsonb)
  )::text, 'UTF8'), 'sha256'), 'hex');

  INSERT INTO public.api_gateway_idempotency_ledger (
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
      FROM public.api_gateway_idempotency_ledger
     WHERE organization_id = v_key.organization_id
       AND api_key_id = v_key.source_id
       AND method = v_method
       AND path = v_path
       AND idempotency_key = v_idempotency_key
     FOR UPDATE;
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
  v_result := v_result || jsonb_build_object(
    'headers', COALESCE(v_result->'headers', jsonb_build_object('content-type', 'application/json'))
  );
  UPDATE public.api_gateway_idempotency_ledger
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

COMMENT ON TABLE public.api_gateway_idempotency_ledger IS
  'Atomic response ledger for client API-key mutations. The composite key includes tenant, API key, method, path, and Idempotency-Key.';
COMMENT ON FUNCTION public.client_api_gateway_intake_v1(TEXT, TEXT, TEXT, JSONB, JSONB) IS
  'Client API gateway intake with transactional request-fingerprint idempotency and exact response replay.';

COMMIT;
