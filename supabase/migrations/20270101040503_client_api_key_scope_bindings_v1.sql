-- DEV-08. Scope names are grants, not executable handlers. Requires the DEV-04
-- ledger and its guarded DEV-08 composition (in that order). No data rewrite.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- Do not accidentally install the ledger wrapper as a new, unguarded entry point.
DO $prerequisites$
BEGIN
  IF to_regprocedure('public.client_api_gateway_idempotent_v1(text,text,text,jsonb,jsonb)') IS NULL
     OR to_regclass('public.client_api_idempotency_ledger') IS NULL THEN
    RAISE EXCEPTION 'client_api_keys:missing_guarded_ledger';
  END IF;
END;
$prerequisites$;

-- Only reviewed code defines operations. Each immutable scope binding must match
-- a whole tuple. Neither a configured regexp nor a routine name is executed.
CREATE FUNCTION public.client_api_keys_operations_v1()
RETURNS TABLE(operation TEXT, required_capability TEXT, http_method TEXT, path_pattern TEXT)
LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, pg_temp AS $function$
  VALUES ('create_shipment', 'shipments.create', 'POST', '^/api/v1/shipments$'),
         ('read_shipment', 'shipments.read', 'GET', '^/api/v1/shipments/[^/]+$')
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_operations_v1() FROM PUBLIC, anon, authenticated, service_role;

-- An alias has its own labels, enable switch, assignment and usage. Preserve
-- the meaning of both pre-existing grants even for a misconfigured upgrade.
CREATE FUNCTION public.client_api_keys_bindings_v1()
RETURNS TABLE(scope_key TEXT, operation TEXT, required_capability TEXT, http_method TEXT, path_pattern TEXT)
LANGUAGE sql STABLE SET search_path TO public, pg_temp AS $function$
  SELECT s.scope_key, o.operation, o.required_capability, o.http_method, o.path_pattern
    FROM public.client_api_key_scopes s
    JOIN public.client_api_keys_operations_v1() o USING (required_capability, http_method, path_pattern)
   WHERE s.enabled AND NOT EXISTS (
     SELECT 1 FROM public.client_api_keys_operations_v1() reserved
      WHERE reserved.required_capability = s.scope_key AND reserved.operation <> o.operation)
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_bindings_v1() FROM PUBLIC, anon, authenticated, service_role;

-- Disable a grant to retire it. Deletion/rebinding could turn an old credential
-- into a new permission without the key owner's consent.
CREATE FUNCTION public.client_api_keys_guard_binding_v1()
RETURNS trigger LANGUAGE plpgsql SET search_path TO public, pg_temp AS $function$
BEGIN
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND
      (OLD.scope_key, OLD.required_capability, OLD.http_method, OLD.path_pattern) IS DISTINCT FROM
      (NEW.scope_key, NEW.required_capability, NEW.http_method, NEW.path_pattern)) THEN
    RAISE EXCEPTION 'client_api_keys:immutable_binding' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.client_api_keys_operations_v1() o
      WHERE (o.required_capability, o.http_method, o.path_pattern) =
            (NEW.required_capability, NEW.http_method, NEW.path_pattern))
    OR EXISTS (SELECT 1 FROM public.client_api_keys_operations_v1() o
      WHERE o.required_capability = NEW.scope_key AND NEW.required_capability <> o.required_capability) THEN
    RAISE EXCEPTION 'client_api_keys:unsupported_binding' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_guard_binding_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_client_api_keys_guard_binding BEFORE INSERT OR UPDATE OR DELETE ON public.client_api_key_scopes
  FOR EACH ROW EXECUTE FUNCTION public.client_api_keys_guard_binding_v1();

-- Uniqueness is per credential and operation, not global across credentials.
ALTER TABLE public.client_api_key_scopes DROP CONSTRAINT client_api_key_scopes_http_method_path_pattern_key;
ALTER TABLE public.client_api_keys
  DROP CONSTRAINT client_api_keys_rights_check,
  ADD CONSTRAINT client_api_keys_rights_check CHECK (
    cardinality(rights) > 0 AND array_ndims(rights) = 1 AND array_position(rights, NULL) IS NULL);

-- reconcile-function: 20261230110503_client_api_keys_track_3_pr_3e.sql
CREATE OR REPLACE FUNCTION public.client_api_keys_validate_scopes_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  -- Keep the validated assignment stable through issuance/rotation.
  PERFORM 1 FROM public.client_api_key_scopes WHERE scope_key = ANY(NEW.rights) FOR SHARE;
  IF COALESCE(cardinality(NEW.rights), 0) = 0 OR array_ndims(NEW.rights) <> 1 OR cardinality(NEW.rights) <> (
      SELECT count(DISTINCT b.operation) FROM public.client_api_keys_bindings_v1() b
       WHERE b.scope_key = ANY(NEW.rights)) THEN
    RAISE EXCEPTION 'client_api_keys:rights_invalid' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_validate_scopes_v1() FROM PUBLIC, anon, authenticated, service_role;

-- reconcile-function: 20261230110503_client_api_keys_track_3_pr_3e.sql
CREATE OR REPLACE FUNCTION public.client_api_keys_scope_capability_v1(p_scope TEXT)
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT b.required_capability FROM public.client_api_keys_bindings_v1() b WHERE b.scope_key = p_scope
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_scope_capability_v1(TEXT) FROM PUBLIC, anon, authenticated, service_role;

-- No row means unknown/ambiguous route. A known route without an assigned
-- grant still reports 403. A NULL rights argument is for the unscoped lookup.
CREATE FUNCTION public.client_api_keys_route_v1(p_method TEXT, p_path TEXT, p_rights TEXT[])
RETURNS TABLE(operation TEXT, required_capability TEXT, scope_key TEXT)
LANGUAGE sql STABLE SET search_path TO public, pg_temp AS $function$
  WITH matches AS (
    SELECT b.*, (p_rights IS NULL OR b.scope_key = ANY(p_rights)) AS assigned
      FROM public.client_api_keys_bindings_v1() b
     WHERE b.http_method = upper(p_method) AND public.normalize_api_path(p_path) ~ b.path_pattern
  )
  SELECT min(m.operation), min(m.required_capability), min(m.scope_key) FILTER (WHERE m.assigned)
    FROM matches m
  HAVING count(DISTINCT m.operation) = 1 AND count(*) FILTER (WHERE m.assigned) <= 1
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_route_v1(TEXT,TEXT,TEXT[]) FROM PUBLIC, anon, authenticated, service_role;

-- reconcile-function: 20261230110503_client_api_keys_track_3_pr_3e.sql
CREATE OR REPLACE FUNCTION public.client_api_keys_scope_v1(p_method TEXT, p_path TEXT)
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT r.scope_key FROM public.client_api_keys_route_v1(p_method, p_path, NULL) r
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_scope_v1(TEXT,TEXT) FROM PUBLIC, anon, authenticated, service_role;

-- One authorization decision for initial dispatch, mutation and replay.
CREATE FUNCTION public.client_api_keys_authorize_v1(p_key public.client_api_keys, p_method TEXT, p_path TEXT)
RETURNS TABLE(operation TEXT, scope_key TEXT, allowed BOOLEAN)
LANGUAGE sql STABLE SET search_path TO public, pg_temp AS $function$
  SELECT r.operation, COALESCE(r.scope_key, r.required_capability),
         r.scope_key IS NOT NULL AND public.client_api_keys_person_may_v1(
           p_key.owner_user_id, p_key.client_id, r.required_capability) IS TRUE
    FROM public.client_api_keys_route_v1(p_method, p_path, p_key.rights) r
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_authorize_v1(public.client_api_keys,TEXT,TEXT) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.client_api_keys_replace_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients := public.client_api_keys_client_v1(NULLIF(p_args->>'client_id', '')::uuid, NULL);
  v_overlap TEXT := COALESCE(p_args->>'overlap_hours', '');
  v_key public.client_api_keys;
  v_source public.webhook_sources;
  v_earlier UUID;
  v_expires TIMESTAMPTZ;
  v_new RECORD;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('client_api_keys:' || v_client.id, 0));
  SELECT * INTO v_key FROM public.client_api_keys k
   WHERE k.source_id = NULLIF(p_args->>'key_id', '')::uuid AND k.client_id = v_client.id AND k.organization_id = v_client.organization_id FOR UPDATE;
  IF v_key.source_id IS NULL THEN
    RAISE EXCEPTION 'client_api_keys:not_found' USING ERRCODE = '42501';
  END IF;
  IF v_overlap !~ '^\d{1,3}$' OR v_overlap::int > 168 THEN
    RAISE EXCEPTION 'client_api_keys:overlap_invalid' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_source FROM public.webhook_sources ws WHERE ws.id = v_key.source_id FOR UPDATE;
  -- The owner may have left: that is a reason to replace the key, so 'owner' passes. The new key belongs to the caller.
  IF v_key.replaced_by IS NOT NULL OR COALESCE(public.client_api_keys_problem_v1(v_key), 'owner') <> 'owner' THEN
    RAISE EXCEPTION 'client_api_keys:not_replaceable' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_key.rights) r WHERE NOT EXISTS (
    SELECT 1 FROM public.client_api_keys_bindings_v1() b WHERE b.scope_key = r
      AND public.client_api_keys_person_may_v1(auth.uid(), v_client.id, b.required_capability))) THEN
    RAISE EXCEPTION 'client_api_keys:right_not_held' USING ERRCODE = '42501';
  END IF;
  v_expires := COALESCE(public.client_api_keys_end_date_v1(v_client.organization_id, p_args->>'end_date'), v_key.expires_at);

  -- At most one old key stays in use: the one before this ends now.
  FOR v_earlier IN SELECT k.source_id FROM public.client_api_keys k WHERE k.replaced_by = v_key.source_id AND k.stopped_at IS NULL LOOP
    PERFORM public.client_api_keys_end_v1(v_earlier);
  END LOOP;
  SELECT * INTO v_new FROM public.client_api_keys_make_v1(v_client, v_source.name, v_source.sender_id, v_key.rights, v_expires);
  UPDATE public.client_api_keys
     SET replaced_by = v_new.o_id, expires_at = LEAST(expires_at, clock_timestamp() + make_interval(hours => v_overlap::int))
   WHERE source_id = v_key.source_id;
  IF v_overlap::int = 0 THEN
    PERFORM public.client_api_keys_end_v1(v_key.source_id);
  END IF;
  PERFORM public.client_api_keys_log_v1(v_client.organization_id, 'client_api_key', v_new.o_id, 'client_api_keys_replace_v1', 'replaced',
    jsonb_build_object('client_id', v_client.id, 'old_key_id', v_key.source_id, 'overlap_hours', v_overlap::int, 'expires_at', v_expires));
  RETURN jsonb_build_object('ok', TRUE, 'secret', v_new.o_secret,
    'key', (SELECT public.client_api_keys_json_v1(k) FROM public.client_api_keys k WHERE k.source_id = v_new.o_id));
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_replace_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_api_keys_replace_v1(JSONB) TO authenticated;

-- reconcile-function: 20261230110503_client_api_keys_track_3_pr_3e.sql
CREATE OR REPLACE FUNCTION public.client_api_keys_list_v1(p_args JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients; v_org UUID := public.current_user_org_id(); v_own BOOLEAN := public.current_user_scope_type() = 'client';
  v_client_id UUID := NULLIF(p_args->>'client_id','')::uuid; v_state TEXT := NULLIF(p_args->>'state','');
  v_limit INTEGER := LEAST(GREATEST(COALESCE((p_args->>'limit')::int,50),1),200); v_offset INTEGER := GREATEST(COALESCE((p_args->>'offset')::int,0),0);
  v_policy JSONB; v_result JSONB;
BEGIN
  IF v_own OR v_client_id IS NOT NULL THEN v_client := public.client_api_keys_client_v1(v_client_id,'api_gateway.read'); v_org := v_client.organization_id;
  ELSE
    IF public.is_platform_user() THEN v_org := NULLIF(p_args->>'organization_id','')::uuid; END IF;
    IF v_org IS NULL OR COALESCE(public.current_user_scope_type(),'') NOT IN ('tenant','platform') OR NOT public.user_has_capability_v1('api_gateway.read','tenant',v_org)
      THEN RAISE EXCEPTION 'client_api_keys:not_allowed' USING ERRCODE='42501'; END IF;
  END IF;
  v_policy := public.client_api_keys_policy_v1(v_org,v_client.id);
  WITH found AS (SELECT k.created_at, public.client_api_keys_json_v1(k) item FROM public.client_api_keys k WHERE k.organization_id=v_org AND (v_client.id IS NULL OR k.client_id=v_client.id)),
  matching AS (SELECT * FROM found WHERE v_state IS NULL OR (v_state='working')=(item->>'problem' IS NULL)),
  page AS (SELECT * FROM matching ORDER BY created_at DESC,item->>'id' LIMIT v_limit OFFSET v_offset)
  SELECT jsonb_build_object('enabled',v_policy->'enabled' IS NOT DISTINCT FROM 'true'::jsonb,'max_active_keys',COALESCE((v_policy->>'max_active_keys')::int,0),
    'total',(SELECT count(*) FROM matching),'items',COALESCE((SELECT jsonb_agg(item ORDER BY created_at DESC,item->>'id') FROM page),'[]'::jsonb)) INTO v_result;
  -- For staff, derive labels (even for retired grants) from the authorized
  -- page only. The client form offers only currently eligible choices.
  WITH visible AS (
    SELECT b.scope_key FROM public.client_api_keys_bindings_v1() b
     WHERE v_own AND public.client_api_keys_person_may_v1(auth.uid(),v_client.id,b.required_capability)
    UNION
    SELECT r.scope_key FROM jsonb_array_elements(v_result->'items') i
      CROSS JOIN LATERAL jsonb_array_elements_text(i->'rights') r(scope_key)
     WHERE NOT v_own
  )
  SELECT v_result || jsonb_build_object('scopes', COALESCE(jsonb_agg(jsonb_build_object(
    'key', s.scope_key, 'label_en', s.label_en, 'label_ar', s.label_ar) ORDER BY s.scope_key), '[]'::jsonb))
    INTO v_result FROM visible JOIN public.client_api_key_scopes s USING (scope_key);
  IF v_own THEN
    RETURN v_result || jsonb_build_object(
      'rights', jsonb_path_query_array(v_result, '$.scopes[*].key'),
      'senders',(SELECT COALESCE(jsonb_agg(jsonb_build_object('id',s.id,'name',s.name) ORDER BY s.name,s.id),'[]'::jsonb) FROM public.senders s WHERE s.client_id=v_client.id AND s.status='active'));
  END IF;
  RETURN v_result || jsonb_build_object('own_setting',EXISTS(SELECT 1 FROM public.settings s WHERE s.category='client_api_keys_policy' AND ((v_client.id IS NOT NULL AND s.scope_type='client' AND s.scope_id=v_client.id) OR (v_client.id IS NULL AND s.scope_type='tenant' AND s.scope_id=v_org))),
    'clients_with_own_setting',(SELECT count(*) FROM public.settings s JOIN public.clients c ON c.id=s.scope_id WHERE s.category='client_api_keys_policy' AND s.scope_type='client' AND c.organization_id=v_org));
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_list_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_api_keys_list_v1(JSONB) TO authenticated;

-- reconcile-function: 20261230110503_client_api_keys_track_3_pr_3e.sql
CREATE OR REPLACE FUNCTION public.client_api_gateway_intake_v1(p_token TEXT, p_method TEXT, p_path TEXT, p_headers JSONB, p_body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_key public.client_api_keys; v_source public.webhook_sources;
  v_corr UUID := COALESCE(public.mapping_studio_try_uuid_v1(COALESCE(NULLIF(p_headers->>'x-correlation-id',''),NULLIF(p_headers->>'x-request-id',''))),public.current_correlation_id(),gen_random_uuid());
  v_method TEXT := upper(COALESCE(p_method,'')); v_path TEXT := public.normalize_api_path(p_path); v_route RECORD;
  v_environment TEXT := lower(COALESCE(NULLIF(btrim(p_headers->>'x-masarx-environment'),''),'live')); v_ip INET; v_quota TEXT; v_answer JSONB;
  v_reset_seconds INTEGER; v_limit INTEGER;
BEGIN
  IF p_token IS NULL OR p_token !~ '^mxk_[0-9a-f]{64}$' THEN RETURN NULL; END IF;
  SELECT ws.* INTO v_source FROM public.webhook_sources ws WHERE ws.auth_token_digest=encode(extensions.digest(p_token,'sha256'),'hex') AND ws.managed_by='client_api_key';
  -- Serialize before checking revocation or quotas. The lock covers the ledger,
  -- the mutation and usage accounting, including the first request in a bucket.
  SELECT k.* INTO v_key FROM public.client_api_keys k WHERE k.source_id=v_source.id FOR NO KEY UPDATE;
  IF v_key.source_id IS NULL OR public.client_api_keys_problem_v1(v_key) IS NOT NULL OR p_headers->>'x-masarx-auth-source' IN ('path','query') THEN
    RETURN jsonb_build_object('action','error','status',401,'body',jsonb_build_object('error','invalid_token'),'correlation_id',v_corr);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.client_api_environments e WHERE e.environment = v_environment) THEN RETURN jsonb_build_object('action','error','status',400,'body',jsonb_build_object('error','invalid_environment'),'correlation_id',v_corr); END IF;
  IF v_key.environment <> v_environment THEN RETURN jsonb_build_object('action','error','status',403,'body',jsonb_build_object('error','environment_not_allowed'),'correlation_id',v_corr); END IF;
  v_ip := public.client_api_keys_request_ip_v1(p_headers);
  IF cardinality(v_key.allowed_cidrs) > 0 AND (v_ip IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(v_key.allowed_cidrs) n WHERE v_ip <<= n)) THEN
    PERFORM public.client_api_keys_usage_record_v1(v_key,v_environment,'*',v_ip,FALSE,403);
    RETURN jsonb_build_object('action','error','status',403,'body',jsonb_build_object('error','ip_not_allowed'),'correlation_id',v_corr);
  END IF;
  v_quota := public.client_api_keys_quota_problem_v1(v_key);
  IF v_quota IS NOT NULL THEN
    PERFORM public.client_api_keys_usage_record_v1(v_key,v_environment,'*',v_ip,FALSE,429);
    -- An hourly refusal can itself spend the last request of the UTC day.
    IF v_quota = 'hour' AND v_key.quota_per_day IS NOT NULL THEN
      v_quota := public.client_api_keys_quota_problem_v1(v_key);
    END IF;
    v_limit := CASE WHEN v_quota='day' THEN v_key.quota_per_day ELSE v_key.quota_per_hour END;
    -- Use elapsed hours even across a session time zone's daylight-saving transition.
    v_reset_seconds := GREATEST(1, CEIL(EXTRACT(EPOCH FROM
      date_trunc(v_quota,statement_timestamp(),'UTC')
      + CASE WHEN v_quota='day' THEN INTERVAL '24 hours' ELSE INTERVAL '1 hour' END
      - statement_timestamp())))::INTEGER;
    RETURN jsonb_build_object('action','error','status',429,'correlation_id',v_corr,
      'headers',jsonb_build_object('RateLimit-Limit',v_limit::text,'RateLimit-Remaining','0',
        'RateLimit-Reset',v_reset_seconds::text,'retry-after',v_reset_seconds::text),
      'body',jsonb_build_object('error','quota_exceeded','code','quota_exceeded','quota',v_quota));
  END IF;
  -- Hold shared locks through replay/dispatch. A concurrent disable either
  -- wins before resolution or waits for this request to complete.
  PERFORM 1 FROM public.client_api_key_scopes WHERE scope_key = ANY(v_key.rights) FOR SHARE;
  SELECT * INTO v_route FROM public.client_api_keys_authorize_v1(v_key, v_method, v_path);
  IF NOT FOUND THEN
    PERFORM public.client_api_keys_usage_record_v1(v_key,v_environment,'*',v_ip,FALSE,404);
    RETURN jsonb_build_object('action','error','status',404,'body',jsonb_build_object('error','route_not_found'),'correlation_id',v_corr);
  END IF;
  IF v_route.allowed IS NOT TRUE THEN
    PERFORM public.client_api_keys_usage_record_v1(v_key,v_environment,v_route.scope_key,v_ip,FALSE,403);
    RETURN jsonb_build_object('action','error','status',403,'body',jsonb_build_object('error','right_not_held','right',v_route.scope_key),'correlation_id',v_corr);
  END IF;
  p_headers := COALESCE(p_headers, '{}'::jsonb) || jsonb_build_object('x-correlation-id', v_corr);
  IF v_method = 'POST' THEN
    v_answer := public.client_api_gateway_idempotent_v1(p_token, p_method, p_path, p_headers, p_body);
  ELSE
    v_answer := public.client_api_gateway_intake_without_idempotency_v1(p_token, p_method, p_path, p_headers, p_body);
  END IF;
  IF (v_answer->>'status')::int <> 429 THEN
    UPDATE public.client_api_keys SET last_used_at=clock_timestamp() WHERE source_id=v_source.id
      AND (last_used_at IS NULL OR last_used_at < clock_timestamp()-interval '1 minute');
  END IF;
  PERFORM public.client_api_keys_usage_record_v1(v_key,v_environment,v_route.scope_key,v_ip,
    (v_answer->>'status')::int NOT IN (401,403,429),(v_answer->>'status')::int);
  RETURN v_answer;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_gateway_intake_v1(TEXT,TEXT,TEXT,JSONB,JSONB) FROM PUBLIC, anon, authenticated, service_role;

-- DEV-04's wrapper was renamed by DEV-08. Preserve its fingerprint, exact
-- response replay, conflict payload and transient rejection handling.
CREATE OR REPLACE FUNCTION public.client_api_gateway_idempotent_v1(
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
  v_right TEXT; v_allowed BOOLEAN;
  v_idempotency_key TEXT := NULLIF(btrim(COALESCE(p_headers->>'idempotency-key', p_headers->>'Idempotency-Key', '')), '');
  v_fingerprint TEXT;
  v_result JSONB;
  v_ledger public.client_api_idempotency_ledger;
BEGIN
  -- Only the guarded intake calls this mutation wrapper.
  IF v_idempotency_key IS NULL THEN
    RETURN public.client_api_gateway_intake_without_idempotency_v1(p_token, p_method, p_path, p_headers, p_body);
  END IF;

  SELECT ws.* INTO v_source
    FROM public.webhook_sources ws
   WHERE ws.auth_token_digest = encode(extensions.digest(p_token, 'sha256'), 'hex')
     AND ws.managed_by = 'client_api_key'
   LIMIT 1;
  SELECT k.* INTO v_key FROM public.client_api_keys k WHERE k.source_id = v_source.id;

  IF v_key.source_id IS NULL OR public.client_api_keys_problem_v1(v_key) IS NOT NULL THEN
    RETURN jsonb_build_object('action', 'error', 'status', 401, 'body', jsonb_build_object('error', 'invalid_token'), 'correlation_id', v_corr);
  END IF;
  SELECT a.scope_key, a.allowed INTO v_right, v_allowed
    FROM public.client_api_keys_authorize_v1(v_key, v_method, v_path) a
   WHERE a.operation = 'create_shipment';
  IF v_allowed IS NOT TRUE THEN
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
    SELECT a.scope_key, a.allowed INTO v_right, v_allowed
      FROM public.client_api_keys_authorize_v1(v_key, v_method, v_path) a
     WHERE a.operation = 'create_shipment';
    IF v_allowed IS NOT TRUE THEN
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
REVOKE ALL ON FUNCTION public.client_api_gateway_idempotent_v1(TEXT,TEXT,TEXT,JSONB,JSONB) FROM PUBLIC, anon, authenticated, service_role;

-- reconcile-function: 20261230110503_client_api_keys_track_3_pr_3e.sql
CREATE OR REPLACE FUNCTION public.client_api_gateway_intake_without_idempotency_v1(
  p_token TEXT, p_method TEXT, p_path TEXT, p_headers JSONB, p_body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_key public.client_api_keys; v_source public.webhook_sources;
  v_path TEXT := public.normalize_api_path(p_path);
  v_operation TEXT;
  v_corr UUID := (p_headers->>'x-correlation-id')::uuid;
  v_limited JSONB;
  v_reference TEXT; v_status INTEGER; v_error TEXT; v_created JSONB; v_shipment public.shipments; v_body JSONB := COALESCE(p_body,'{}'::jsonb); v_sender TEXT;
  v_previous_environment TEXT := COALESCE(current_setting('request.client_api_key_environment',TRUE),'');
  v_claims TEXT := COALESCE(current_setting('request.jwt.claims',TRUE),''); v_claim_sub TEXT := COALESCE(current_setting('request.jwt.claim.sub',TRUE),''); v_claim_role TEXT := COALESCE(current_setting('request.jwt.claim.role',TRUE),'');
BEGIN
  SELECT ws.* INTO STRICT v_source FROM public.webhook_sources ws
    WHERE ws.auth_token_digest=encode(extensions.digest(p_token,'sha256'),'hex') AND ws.managed_by='client_api_key';
  SELECT k.* INTO STRICT v_key FROM public.client_api_keys k WHERE k.source_id=v_source.id;
  IF public.client_api_keys_problem_v1(v_key) IS NOT NULL THEN
    RETURN jsonb_build_object('action','error','status',401,'body',jsonb_build_object('error','invalid_token'),'correlation_id',v_corr);
  END IF;
  SELECT a.operation INTO v_operation FROM public.client_api_keys_authorize_v1(v_key, p_method, v_path) a
   WHERE a.allowed;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('action','error','status',403,'body',jsonb_build_object('error','right_not_held'),'correlation_id',v_corr);
  END IF;
  -- Every request spends key quota, but an exact ledger replay never executes
  -- this handler and must not charge the source for another operation.
  v_limited := public.consume_webhook_source_rate_limit_v1(v_source.id,'api_gateway_intake','api_gateway',v_corr,
    jsonb_build_object('method',left(upper(p_method),10),'client_api_key',TRUE));
  IF v_limited IS NOT NULL THEN
    RETURN v_limited || jsonb_build_object('action','error','correlation_id',v_corr);
  END IF;
  IF v_operation = 'read_shipment' THEN
    BEGIN SELECT NULLIF(btrim(convert_from(decode(string_agg(COALESCE(m[1],encode(convert_to(m[2],'UTF8'),'hex')),'' ORDER BY ord),'hex'),'UTF8')),'') INTO v_reference
      FROM regexp_matches(split_part(v_path,'/',5),'%([0-9A-Fa-f]{2})|(.)','gs') WITH ORDINALITY AS part(m,ord);
    EXCEPTION WHEN character_not_in_repertoire OR untranslatable_character THEN v_reference := NULL; END;
    SELECT s.* INTO v_shipment FROM public.shipments s WHERE s.organization_id=v_key.organization_id AND s.client_id=v_key.client_id
      AND s.environment=v_key.environment AND (v_source.sender_id IS NULL OR s.sender_id=v_source.sender_id)
      AND (s.tracking_upper=upper(v_reference) OR s.client_reference_upper=upper(v_reference))
      ORDER BY (s.tracking_upper=upper(v_reference)) DESC,s.created_at DESC LIMIT 1;
    IF v_shipment.id IS NULL THEN RETURN jsonb_build_object('action','error','status',404,'body',jsonb_build_object('error','shipment_not_found'),'correlation_id',v_corr); END IF;
    v_status := 200;
  ELSIF v_operation = 'create_shipment' THEN
    IF jsonb_typeof(v_body) <> 'object' THEN v_error := 'body_invalid'; ELSE
      SELECT f INTO v_error FROM jsonb_object_keys(v_body) f WHERE f NOT IN ('client_reference_number','recipient','destination_address','cod','service_type','service_offering_id','sender_id') LIMIT 1;
      v_error := CASE WHEN v_error IS NOT NULL THEN 'field_not_supported' WHEN jsonb_typeof(v_body->'client_reference_number') IS DISTINCT FROM 'string' OR btrim(v_body->>'client_reference_number')='' THEN 'client_reference_number_required' WHEN length(v_body->>'client_reference_number')>120 OR length(v_body::text)>16384 THEN 'shipment_create_input_too_long' WHEN COALESCE(jsonb_typeof(v_body->'recipient'),'null')='null' THEN 'recipient_required' WHEN COALESCE(jsonb_typeof(v_body->'destination_address'),'null')='null' THEN 'destination_address_required' WHEN NULLIF(v_body->>'sender_id','') IS NOT NULL AND public.mapping_studio_try_uuid_v1(v_body->>'sender_id') IS NULL THEN 'sender_not_found' END;
    END IF;
    IF v_error IS NOT NULL THEN RETURN jsonb_build_object('action','error','status',422,'body',jsonb_build_object('error',v_error),'correlation_id',v_corr); END IF;
    v_reference := btrim(v_body->>'client_reference_number'); v_sender := COALESCE(NULLIF(v_body->>'sender_id',''),v_source.sender_id::text);
    IF (v_source.sender_id IS NOT NULL AND v_sender::uuid <> v_source.sender_id) OR (v_sender IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.senders s WHERE s.id=v_sender::uuid AND s.client_id=v_key.client_id AND s.status='active')) THEN RETURN jsonb_build_object('action','error','status',403,'body',jsonb_build_object('error','sender_not_allowed'),'correlation_id',v_corr); END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('shipment_create_reference:'||v_key.client_id::text||':'||upper(v_reference),0));
    SELECT s.* INTO v_shipment FROM public.shipments s
      WHERE s.organization_id=v_key.organization_id AND s.client_id=v_key.client_id AND s.environment=v_key.environment
        AND s.client_reference_upper=upper(v_reference) ORDER BY s.created_at DESC LIMIT 1;
    IF v_shipment.id IS NOT NULL THEN IF v_shipment.sender_id IS DISTINCT FROM v_sender::uuid THEN RETURN jsonb_build_object('action','error','status',409,'body',jsonb_build_object('error','client_reference_in_use'),'correlation_id',v_corr); END IF; v_status:=200;
    ELSE BEGIN PERFORM set_config('request.client_api_key_environment',v_key.environment,TRUE),
      set_config('request.jwt.claims',jsonb_build_object('sub',v_key.owner_user_id,'role','authenticated')::text,TRUE),
      set_config('request.jwt.claim.sub',v_key.owner_user_id::text,TRUE),set_config('request.jwt.claim.role','authenticated',TRUE);
      v_created := public.ui_create_shipment_v1(p_client_id:=v_key.client_id,p_sender_id:=v_sender::uuid,p_service_type:=v_body->>'service_type',p_client_reference_number:=v_reference,p_metadata:=jsonb_strip_nulls(jsonb_build_object('recipient',v_body->'recipient','destination_address',v_body->'destination_address','cod',v_body->'cod','service_offering_id',v_body->'service_offering_id')));
      SELECT s.* INTO v_shipment FROM public.shipments s WHERE s.id=(v_created->>'shipment_id')::uuid AND s.client_id=v_key.client_id
        AND s.organization_id=v_key.organization_id AND s.environment=v_key.environment; IF v_shipment.id IS NULL THEN RAISE EXCEPTION 'shipment_not_created' USING ERRCODE='22023'; END IF;
      PERFORM public.client_api_keys_log_v1(v_key.organization_id,'shipment',v_shipment.id,'client_api_gateway_intake_v1','shipment_created',jsonb_build_object('client_id',v_key.client_id,'client_api_key_id',v_source.id));
    EXCEPTION WHEN insufficient_privilege OR unique_violation OR data_exception OR integrity_constraint_violation OR raise_exception THEN RETURN jsonb_build_object('action','error','status',CASE WHEN SQLSTATE='42501' THEN 403 WHEN SQLSTATE='23505' THEN 409 ELSE 422 END,'body',jsonb_build_object('error',CASE WHEN SQLERRM ~ '^[a-z][a-z0-9_]{2,60}$' THEN SQLERRM ELSE 'shipment_refused' END),'correlation_id',v_corr); END;
      PERFORM set_config('request.client_api_key_environment',v_previous_environment,TRUE),
        set_config('request.jwt.claims',v_claims,TRUE),set_config('request.jwt.claim.sub',v_claim_sub,TRUE),set_config('request.jwt.claim.role',v_claim_role,TRUE); v_status:=201;
    END IF;
  ELSE
    RAISE EXCEPTION 'client_api_keys:invalid_scope' USING ERRCODE='42501';
  END IF;
  RETURN jsonb_build_object('action','respond','status',v_status,'correlation_id',v_corr,'body',jsonb_build_object('shipment',jsonb_build_object('id',v_shipment.id,'tracking_number',v_shipment.tracking_number,'client_reference_number',v_shipment.client_reference_number,'status',v_shipment.status,'status_updated_at',v_shipment.status_updated_at,'created_at',v_shipment.created_at)));
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_gateway_intake_without_idempotency_v1(TEXT,TEXT,TEXT,JSONB,JSONB) FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
