-- Track 3 PR 3G — client delivery inspector + bounded bulk replay jobs.
-- DEV-06 / DEV-09 part 2, Refs #3002.
-- Raw outbound and inbox tables remain closed. These RPCs are the only client-facing boundary.

BEGIN;
SELECT pg_advisory_xact_lock(hashtext('20261230110003_track_3_pr_3g_client_delivery_inspector_v1'));
SET search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.client_delivery_redact_json_v1(p_value jsonb)
RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_key text;
  v_value jsonb;
  v_result jsonb := '{}'::jsonb;
BEGIN
  IF p_value IS NULL OR p_value = 'null'::jsonb THEN RETURN p_value; END IF;
  IF jsonb_typeof(p_value) = 'array' THEN
    SELECT COALESCE(jsonb_agg(public.client_delivery_redact_json_v1(value)), '[]'::jsonb)
      INTO v_result FROM jsonb_array_elements(p_value);
    RETURN v_result;
  END IF;
  IF jsonb_typeof(p_value) = 'string' THEN
    RETURN to_jsonb(regexp_replace(
      regexp_replace(p_value #>> '{}', '(?i)(bearer|basic)[[:space:]]+[^[:space:]]+', '\1 [redacted]', 'g'),
      '(?i)(token|secret|api[_-]?key|signature|password|authorization)[[:space:]]*[:=][[:space:]]*[^,;&[:space:]]+', '\1=[redacted]', 'g'
    ));
  END IF;
  IF jsonb_typeof(p_value) <> 'object' THEN RETURN p_value; END IF;
  FOR v_key, v_value IN SELECT key, value FROM jsonb_each(p_value) LOOP
    IF lower(v_key) ~ '(token|secret|signature|hmac|password|credential|api[_-]?key|private[_-]?key|authorization|cookie|idempotency[_-]?key)' THEN
      v_result := v_result || jsonb_build_object(v_key, '[redacted]');
    ELSE
      v_result := v_result || jsonb_build_object(v_key, public.client_delivery_redact_json_v1(v_value));
    END IF;
  END LOOP;
  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.client_delivery_redact_json_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.client_delivery_redact_json_v1(jsonb) TO service_role;

CREATE TABLE IF NOT EXISTS public.client_delivery_replay_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  client_id uuid NOT NULL REFERENCES public.clients(id),
  idempotency_key text NOT NULL,
  requested_by uuid REFERENCES public.users(id),
  correlation_id uuid NOT NULL DEFAULT gen_random_uuid(),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','cancelled')),
  total_items integer NOT NULL CHECK (total_items BETWEEN 1 AND 100),
  processed_items integer NOT NULL DEFAULT 0 CHECK (processed_items BETWEEN 0 AND total_items),
  success_count integer NOT NULL DEFAULT 0,
  conflict_count integer NOT NULL DEFAULT 0,
  skipped_count integer NOT NULL DEFAULT 0,
  failed_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz,
  UNIQUE (organization_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS public.client_delivery_replay_job_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.client_delivery_replay_jobs(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  client_id uuid NOT NULL REFERENCES public.clients(id),
  direction text NOT NULL CHECK (direction IN ('inbound','outbound')),
  delivery_id uuid NOT NULL,
  outcome text CHECK (outcome IN ('success','conflict','skipped','failed')),
  outcome_code text,
  processed_at timestamptz,
  UNIQUE (job_id, direction, delivery_id)
);

CREATE INDEX IF NOT EXISTS client_delivery_replay_items_job_idx
  ON public.client_delivery_replay_job_items(job_id, outcome, processed_at);
ALTER TABLE public.client_delivery_replay_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client_delivery_replay_job_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.client_delivery_replay_jobs, public.client_delivery_replay_job_items FROM PUBLIC, anon, authenticated;
CREATE POLICY client_delivery_replay_jobs_service ON public.client_delivery_replay_jobs
  FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY client_delivery_replay_items_service ON public.client_delivery_replay_job_items
  FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE OR REPLACE VIEW public.v_client_delivery_detail_v1
WITH (security_invoker = true)
AS
WITH outbound AS (
  SELECT oc.id AS delivery_id, 'outbound'::text AS direction, o.organization_id, o.client_id,
    oc.method AS request_method,
    public.redact_sensitive_url(
      COALESCE(oc.url, ''),
      '{"query":{"protected":[
        {"name":"api-key","case_sensitive":false},
        {"name":"api_key","case_sensitive":false},
        {"name":"access-token","case_sensitive":false},
        {"name":"access_token","case_sensitive":false},
        {"name":"auth","case_sensitive":false},
        {"name":"authorization","case_sensitive":false},
        {"name":"credential","case_sensitive":false},
        {"name":"key","case_sensitive":false},
        {"name":"password","case_sensitive":false},
        {"name":"passwd","case_sensitive":false},
        {"name":"pwd","case_sensitive":false},
        {"name":"secret","case_sensitive":false},
        {"name":"signature","case_sensitive":false},
        {"name":"token","case_sensitive":false},
        {"name":"client_secret","case_sensitive":false},
        {"name":"x-api-key","case_sensitive":false}
      ]}}'::jsonb,
      FALSE
    ) AS request_url,
    (SELECT COALESCE(jsonb_object_agg(k, public.client_delivery_redact_json_v1(v)), '{}'::jsonb)
       FROM jsonb_each(COALESCE(oc.headers, '{}'::jsonb)) h(k,v)
      WHERE lower(k) IN ('accept','content-type','user-agent','x-request-id','x-correlation-id','idempotency-key')) AS request_headers,
    public.client_delivery_redact_json_v1(oc.body) AS request_body,
    oc.response_status_code AS response_status,
    (SELECT COALESCE(jsonb_object_agg(k, public.client_delivery_redact_json_v1(v)), '{}'::jsonb)
       FROM jsonb_each(COALESCE(oc.response_headers, '{}'::jsonb)) h(k,v)
      WHERE lower(k) IN ('content-type','content-length','retry-after','x-request-id','x-correlation-id')) AS response_headers,
    public.client_delivery_redact_json_v1(oc.response_body) AS response_body,
    oc.latency_ms, oc.retry_count, oc.max_retries, oc.scheduled_at, oc.lease_expires_at,
    CASE WHEN oc.status IN ('permanently_failed','dead_letter') OR (oc.status = 'failed' AND oc.retry_count >= oc.max_retries)
      THEN public.outbound_failure_reason_v1(oc.response_status_code, oc.error_message) END AS dlq_reason,
    oc.correlation_id,
    jsonb_strip_nulls(jsonb_build_object('correlation_id', oc.correlation_id,
      'request_id', oc.context->>'request_id', 'trace_id', oc.context->>'trace_id')) AS correlation_ids,
    oc.status, oc.created_at, oc.completed_at,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('attempt', ca.attempt_number, 'status', ca.status,
      'code', ca.error_code, 'at', ca.timestamp) ORDER BY ca.attempt_number)
      FROM public.comms_attempts ca WHERE ca.outbound_call_id = oc.id), '[]'::jsonb) AS attempt_timeline
  FROM public.outbound_calls oc
  JOIN public.outbound_call_owner_v1 o ON o.id = oc.id
  WHERE oc.call_type = 'client_webhook' AND o.client_id IS NOT NULL
), inbound AS (
  SELECT wi.id AS delivery_id, 'inbound'::text AS direction, ws.organization_id, s.client_id,
    NULL::text AS request_method, NULL::text AS request_url,
    (SELECT COALESCE(jsonb_object_agg(k, public.client_delivery_redact_json_v1(v)), '{}'::jsonb)
       FROM jsonb_each(COALESCE(wi.headers, '{}'::jsonb)) h(k,v)
      WHERE lower(k) IN ('accept','content-type','user-agent','x-request-id','x-correlation-id','idempotency-key')) AS request_headers,
    public.client_delivery_redact_json_v1(wi.raw_payload) AS request_body,
    wi.ack_status_code AS response_status, '{}'::jsonb AS response_headers, NULL::jsonb AS response_body,
    NULL::integer AS latency_ms, wi.retry_count, NULL::integer AS max_retries, NULL::timestamptz AS scheduled_at,
    wi.lease_expires_at,
    CASE WHEN wi.processing_status IN ('failed','dead_letter') THEN 'inbound_failed' END AS dlq_reason,
    wi.correlation_id, jsonb_build_object('correlation_id', wi.correlation_id) AS correlation_ids,
    wi.processing_status AS status, wi.created_at, wi.processed_at AS completed_at,
    jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('attempt', wi.retry_count + 1,
      'status', wi.processing_status, 'at', wi.processed_at))) AS attempt_timeline
  FROM public.webhook_inbox wi
  JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
  LEFT JOIN public.senders s ON s.id = ws.sender_id
  WHERE s.client_id IS NOT NULL
)
SELECT * FROM outbound UNION ALL SELECT * FROM inbound;

REVOKE ALL ON public.v_client_delivery_detail_v1 FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON VIEW public.v_client_delivery_detail_v1 IS
  'Client-scoped redacted delivery inspector. Raw queue and inbox tables remain inaccessible.';

CREATE OR REPLACE FUNCTION public.ui_get_client_delivery_detail_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_id uuid := NULLIF(p_args->>'delivery_id','')::uuid;
  v_direction text := lower(COALESCE(NULLIF(p_args->>'direction',''), 'outbound'));
  v_org uuid := public.current_user_org_id();
  v_scope text := public.current_user_scope_type();
  v_scope_id uuid := public.current_user_scope_id();
  v_platform boolean := COALESCE(public.is_platform_user(), false);
  v_row jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_has_capability_v1('webhooks.read') THEN
    RAISE EXCEPTION 'Capability denied: webhooks.read' USING ERRCODE = '42501';
  END IF;
  IF v_id IS NULL OR v_direction NOT IN ('inbound','outbound') THEN
    RAISE EXCEPTION 'delivery_id and direction are required' USING ERRCODE = '22023';
  END IF;
  SELECT to_jsonb(d) INTO v_row FROM public.v_client_delivery_detail_v1 d
   WHERE d.delivery_id = v_id AND d.direction = v_direction
     AND (v_platform OR (d.organization_id = v_org AND (v_scope = 'tenant' OR (v_scope = 'client' AND d.client_id = v_scope_id))));
  IF v_row IS NULL THEN RAISE EXCEPTION 'Delivery not found' USING ERRCODE = 'P0002'; END IF;
  RETURN jsonb_build_object('ok', true, 'delivery', v_row);
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_get_client_delivery_detail_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_get_client_delivery_detail_v1(jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.client_delivery_replay_enqueue_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org uuid := public.current_user_org_id();
  v_user uuid := auth.uid();
  v_scope text := public.current_user_scope_type();
  v_scope_id uuid := public.current_user_scope_id();
  v_key text := NULLIF(btrim(p_args->>'idempotency_key'), '');
  v_items jsonb := p_args->'items';
  v_job uuid := gen_random_uuid();
  v_correlation uuid := gen_random_uuid();
  v_count integer;
  v_item jsonb;
  v_id uuid;
  v_direction text;
  v_client uuid;
  v_item_org uuid;
  v_job_client uuid;
BEGIN
  IF v_user IS NULL OR NOT public.user_has_capability_v1('webhooks.write') THEN
    RAISE EXCEPTION 'Capability denied: webhooks.write' USING ERRCODE = '42501';
  END IF;
  IF (NOT public.is_platform_user() AND v_scope NOT IN ('tenant','client')) THEN
    RAISE EXCEPTION 'Replay requires tenant or client scope' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR v_key IS NULL OR length(v_key) > 128 OR jsonb_typeof(v_items) <> 'array'
     OR jsonb_array_length(v_items) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'items (1..100) and an idempotency_key are required' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext(v_org::text || ':' || v_key));
  SELECT id INTO v_job FROM public.client_delivery_replay_jobs WHERE organization_id = v_org AND idempotency_key = v_key;
  IF v_job IS NOT NULL THEN RETURN jsonb_build_object('ok', true, 'job_id', v_job, 'idempotent', true); END IF;
  SELECT count(*) INTO v_count FROM (SELECT DISTINCT (x->>'delivery_id'), lower(x->>'direction') FROM jsonb_array_elements(v_items) x) d;
  IF v_count <> jsonb_array_length(v_items) THEN RAISE EXCEPTION 'Duplicate delivery item' USING ERRCODE = '22023'; END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(v_items) LOOP
    v_id := NULLIF(v_item->>'delivery_id','')::uuid;
    v_direction := lower(COALESCE(v_item->>'direction',''));
    IF v_direction = 'outbound' THEN
      SELECT o.organization_id, o.client_id INTO v_item_org, v_client
        FROM public.outbound_call_owner_v1 o JOIN public.outbound_calls oc ON oc.id = o.id
       WHERE o.id = v_id AND oc.call_type = 'client_webhook';
    ELSIF v_direction = 'inbound' THEN
      SELECT ws.organization_id, s.client_id INTO v_item_org, v_client
        FROM public.webhook_inbox wi JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
        LEFT JOIN public.senders s ON s.id = ws.sender_id WHERE wi.id = v_id;
    ELSE
      RAISE EXCEPTION 'Unsupported delivery direction' USING ERRCODE = '22023';
    END IF;
    IF v_item_org IS NULL OR v_client IS NULL OR v_item_org <> v_org
       OR (v_scope = 'client' AND v_client <> v_scope_id) THEN
      RAISE EXCEPTION 'Delivery item outside client scope' USING ERRCODE = '42501';
    END IF;
    IF v_job_client IS NULL THEN v_job_client := v_client;
    ELSIF v_job_client <> v_client THEN
      RAISE EXCEPTION 'Replay items must belong to one client' USING ERRCODE = '42501';
    END IF;
  END LOOP;

  INSERT INTO public.client_delivery_replay_jobs (id, organization_id, client_id, idempotency_key, requested_by, correlation_id, total_items)
  VALUES (v_job, v_org, v_job_client, v_key, v_user, v_correlation, jsonb_array_length(v_items));
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_items) LOOP
    v_id := (v_item->>'delivery_id')::uuid; v_direction := lower(v_item->>'direction');
    SELECT CASE WHEN v_direction='outbound' THEN o.organization_id ELSE ws.organization_id END,
           CASE WHEN v_direction='outbound' THEN o.client_id ELSE s.client_id END
      INTO v_item_org, v_client FROM (SELECT 1) z
      LEFT JOIN public.outbound_call_owner_v1 o ON v_direction='outbound' AND o.id=v_id
      LEFT JOIN public.webhook_inbox wi ON v_direction='inbound' AND wi.id=v_id
      LEFT JOIN public.webhook_sources ws ON ws.id=wi.webhook_source_id
      LEFT JOIN public.senders s ON s.id=ws.sender_id;
    INSERT INTO public.client_delivery_replay_job_items(job_id, organization_id, client_id, direction, delivery_id)
    VALUES (v_job, v_item_org, v_client, v_direction, v_id);
  END LOOP;
  INSERT INTO public.decision_log (id, organization_id, decision_category, resource_type, resource_id, decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id)
  VALUES (gen_random_uuid(), v_org, 'client_delivery_replay', 'client_delivery_replay_job', v_job, 'client_delivery_replay_enqueue_v1', 'queued',
    jsonb_build_object(
      'item_count', jsonb_array_length(v_items),
      'idempotency_key_sha256', encode(digest(v_key, 'sha256'), 'hex')
    ), 'client_delivery_replay_enqueue_v1', v_correlation);
  RETURN jsonb_build_object('ok', true, 'job_id', v_job, 'status', 'queued', 'correlation_id', v_correlation, 'idempotent', false);
END;
$function$;
REVOKE ALL ON FUNCTION public.client_delivery_replay_enqueue_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.client_delivery_replay_enqueue_v1(jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.client_delivery_replay_process_v1(p_job_id uuid, p_max_items integer DEFAULT 25)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_item record;
  v_processed integer := 0;
  v_outcome text;
  v_code text;
  v_status text;
  v_claimed_id uuid;
  v_job_status text;
BEGIN
  IF auth.role() <> 'service_role' OR p_max_items NOT BETWEEN 1 AND 25 THEN
    RAISE EXCEPTION 'service role and max_items 1..25 required' USING ERRCODE = '42501';
  END IF;

  SELECT status
    INTO v_job_status
    FROM public.client_delivery_replay_jobs
   WHERE id = p_job_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Replay job not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_job_status IN ('completed', 'failed', 'cancelled') THEN
    RETURN jsonb_build_object('ok', true, 'job_id', p_job_id, 'processed', 0, 'status', v_job_status);
  END IF;

  UPDATE public.client_delivery_replay_jobs
     SET status = 'running', started_at = COALESCE(started_at, now())
   WHERE id = p_job_id AND status IN ('queued', 'running');

  FOR v_item IN SELECT * FROM public.client_delivery_replay_job_items WHERE job_id=p_job_id AND outcome IS NULL ORDER BY id LIMIT p_max_items FOR UPDATE SKIP LOCKED LOOP
    v_outcome := NULL;
    v_code := NULL;
    v_status := NULL;
    v_claimed_id := NULL;
    IF v_item.direction = 'outbound' THEN
      -- Lock and inspect the raw queue row in the same transaction as the reset.
      -- A second worker therefore observes the first worker's reset as a conflict.
      SELECT oc.status
        INTO v_status
        FROM public.outbound_calls oc
       WHERE oc.id = v_item.delivery_id AND oc.call_type = 'client_webhook'
       FOR UPDATE;
      IF NOT FOUND THEN
        v_outcome := 'failed';
        v_code := 'not_found';
      ELSIF v_status IN ('pending', 'processing', 'pending_edge') THEN
        v_outcome := 'conflict';
        v_code := 'already_queued';
      ELSIF v_status IN ('completed', 'skipped') THEN
        v_outcome := 'skipped';
        v_code := 'already_terminal';
      ELSE
        UPDATE public.outbound_calls
           SET status = 'pending', scheduled_at = now(), lease_expires_at = NULL,
               completed_at = NULL, error_message = NULL
         WHERE id = v_item.delivery_id AND call_type = 'client_webhook' AND status = v_status
         RETURNING id INTO v_claimed_id;
        IF v_claimed_id IS NULL THEN
          v_outcome := 'conflict';
          v_code := 'state_changed';
        ELSE
          v_outcome := 'success';
          v_code := 'requeued';
        END IF;
      END IF;
    ELSE
      SELECT wi.processing_status
        INTO v_status
        FROM public.webhook_inbox wi
       WHERE wi.id = v_item.delivery_id
       FOR UPDATE;
      IF NOT FOUND THEN
        v_outcome := 'failed';
        v_code := 'not_found';
      ELSIF v_status IN ('pending', 'processing', 'in_progress') THEN
        v_outcome := 'conflict';
        v_code := 'already_queued';
      ELSIF v_status IN ('succeeded', 'processed', 'skipped') THEN
        v_outcome := 'skipped';
        v_code := 'already_terminal';
      ELSE
        UPDATE public.webhook_inbox
           SET processing_status = 'pending', lease_expires_at = NULL,
               processed_at = NULL, error_message = NULL
         WHERE id = v_item.delivery_id AND processing_status = v_status
         RETURNING id INTO v_claimed_id;
        IF v_claimed_id IS NULL THEN
          v_outcome := 'conflict';
          v_code := 'state_changed';
        ELSE
          v_outcome := 'success';
          v_code := 'requeued';
        END IF;
      END IF;
    END IF;
    UPDATE public.client_delivery_replay_job_items SET outcome=v_outcome, outcome_code=v_code, processed_at=now() WHERE id=v_item.id;
    INSERT INTO public.decision_log (id, organization_id, decision_category, resource_type, resource_id, decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id)
    SELECT gen_random_uuid(), j.organization_id, 'client_delivery_replay', 'client_delivery', v_item.delivery_id,
      'client_delivery_replay_process_v1', v_outcome, jsonb_build_object('job_id', p_job_id, 'direction', v_item.direction, 'outcome_code', v_code),
      'client_delivery_replay_process_v1', j.correlation_id FROM public.client_delivery_replay_jobs j WHERE j.id = p_job_id;
    v_processed := v_processed + 1;
  END LOOP;
  -- Serialize only the aggregate readback. Item claims remain concurrent, while
  -- the final counters and terminal status are derived from every committed item.
  PERFORM 1 FROM public.client_delivery_replay_jobs WHERE id = p_job_id FOR UPDATE;
  UPDATE public.client_delivery_replay_jobs j
     SET processed_items = x.processed,
         success_count = x.successes,
         conflict_count = x.conflicts,
         skipped_count = x.skipped,
         failed_count = x.failed,
         status = CASE WHEN x.processed >= j.total_items THEN 'completed' ELSE 'running' END,
         completed_at = CASE WHEN x.processed >= j.total_items THEN COALESCE(j.completed_at, now()) ELSE NULL END
    FROM (
      SELECT job_id,
        count(*) FILTER (WHERE outcome IS NOT NULL)::integer AS processed,
        count(*) FILTER (WHERE outcome = 'success')::integer AS successes,
        count(*) FILTER (WHERE outcome = 'conflict')::integer AS conflicts,
        count(*) FILTER (WHERE outcome = 'skipped')::integer AS skipped,
        count(*) FILTER (WHERE outcome = 'failed')::integer AS failed
      FROM public.client_delivery_replay_job_items
      WHERE job_id = p_job_id
      GROUP BY job_id
    ) x
   WHERE j.id = p_job_id;
  RETURN jsonb_build_object('ok', true, 'job_id', p_job_id, 'processed', v_processed);
END;
$function$;
REVOKE ALL ON FUNCTION public.client_delivery_replay_process_v1(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.client_delivery_replay_process_v1(uuid, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.ui_get_client_delivery_replay_job_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE v_job_id uuid := NULLIF(p_args->>'job_id','')::uuid; v_job jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_has_capability_v1('webhooks.read') THEN RAISE EXCEPTION 'Capability denied: webhooks.read' USING ERRCODE='42501'; END IF;
  SELECT jsonb_build_object('id', j.id, 'status', j.status, 'total_items', j.total_items, 'processed_items', j.processed_items,
    'success_count', j.success_count, 'conflict_count', j.conflict_count, 'skipped_count', j.skipped_count, 'failed_count', j.failed_count,
    'correlation_id', j.correlation_id, 'created_at', j.created_at, 'completed_at', j.completed_at,
    'items', COALESCE((SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM public.client_delivery_replay_job_items i WHERE i.job_id=j.id), '[]'::jsonb)) INTO v_job
  FROM public.client_delivery_replay_jobs j WHERE j.id=v_job_id AND j.organization_id=public.current_user_org_id()
    AND (public.is_platform_user() OR public.current_user_scope_type()='tenant' OR (public.current_user_scope_type()='client' AND j.client_id=public.current_user_scope_id()));
  IF v_job IS NULL THEN RAISE EXCEPTION 'Replay job not found' USING ERRCODE='P0002'; END IF;
  RETURN jsonb_build_object('ok', true, 'job', v_job);
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_get_client_delivery_replay_job_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_get_client_delivery_replay_job_v1(jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.ui_get_client_delivery_detail_v1(p_args jsonb) RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$ SELECT public.ui_get_client_delivery_detail_v1(COALESCE(p_args, '{}'::jsonb)); $$;
CREATE OR REPLACE FUNCTION api.client_delivery_replay_enqueue_v1(p_args jsonb) RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$ SELECT public.client_delivery_replay_enqueue_v1(COALESCE(p_args, '{}'::jsonb)); $$;
CREATE OR REPLACE FUNCTION api.ui_get_client_delivery_replay_job_v1(p_args jsonb) RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$ SELECT public.ui_get_client_delivery_replay_job_v1(COALESCE(p_args, '{}'::jsonb)); $$;
REVOKE ALL ON FUNCTION api.ui_get_client_delivery_detail_v1(jsonb), api.client_delivery_replay_enqueue_v1(jsonb), api.ui_get_client_delivery_replay_job_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.ui_get_client_delivery_detail_v1(jsonb), api.client_delivery_replay_enqueue_v1(jsonb), api.ui_get_client_delivery_replay_job_v1(jsonb) TO authenticated, service_role;

INSERT INTO public.audit_redaction_rules AS target (table_schema, table_name, mode, columns, redaction_token)
VALUES ('public', 'client_delivery_replay_jobs', 'denylist', ARRAY['idempotency_key']::text[], '[REDACTED]')
ON CONFLICT (table_schema, table_name) DO UPDATE
SET mode = 'denylist',
    columns = ARRAY(
      SELECT DISTINCT column_name
      FROM unnest(COALESCE(target.columns, '{}'::text[]) || ARRAY['idempotency_key']::text[]) AS columns_to_keep(column_name)
    ),
    redaction_token = '[REDACTED]';

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'client_delivery_replay_jobs', TRUE, FALSE, TRUE, 'Bounded client-scoped delivery replay job ledger.'),
       ('public', 'client_delivery_replay_job_items', TRUE, FALSE, TRUE, 'Append-only per-delivery replay outcomes.')
ON CONFLICT (table_schema, table_name) DO NOTHING;
SELECT * FROM public.apply_table_contracts('public');
SELECT * FROM public.ensure_audit_triggers();

COMMIT;
