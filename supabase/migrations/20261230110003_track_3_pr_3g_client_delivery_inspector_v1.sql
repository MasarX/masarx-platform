-- Track 3 PR 3G — client delivery inspector + bounded bulk replay jobs.
-- DEV-06 / DEV-09 part 2, Refs #3002.
-- Raw outbound and inbox tables remain closed. These RPCs are the only client-facing boundary.

BEGIN;
SELECT pg_advisory_xact_lock(hashtext('20261230110003_track_3_pr_3g_client_delivery_inspector_v1'));
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.client_delivery_redact_json_v1(p_value jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE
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
      '(?i)(token|secret|api[_-]?key|signature|password|authorization|pwd|passwd|idempotency[_-]?key)([[:space:]]*[:=][[:space:]]*)(?:(?:bearer|basic)[[:space:]]+)?[^,;&[:space:]]+', '\1\2[redacted]', 'g'
    ));
  END IF;
  IF jsonb_typeof(p_value) <> 'object' THEN RETURN p_value; END IF;
  FOR v_key, v_value IN SELECT key, value FROM jsonb_each(p_value) LOOP
    IF lower(v_key) ~ '(token|secret|signature|hmac|password|passwd|pwd|credential|api[_-]?key|private[_-]?key|authorization|cookie|idempotency[_-]?key)' THEN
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
  requested_by uuid NOT NULL REFERENCES public.users(id),
  correlation_id uuid NOT NULL DEFAULT gen_random_uuid(),
  status text NOT NULL DEFAULT 'queued',
  total_items integer NOT NULL CHECK (total_items BETWEEN 1 AND 100),
  processed_items integer NOT NULL DEFAULT 0 CHECK (processed_items BETWEEN 0 AND total_items),
  success_count integer NOT NULL DEFAULT 0,
  conflict_count integer NOT NULL DEFAULT 0,
  skipped_count integer NOT NULL DEFAULT 0,
  failed_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz, completed_at timestamptz,
  UNIQUE (organization_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS public.client_delivery_replay_job_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.client_delivery_replay_jobs(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  client_id uuid NOT NULL REFERENCES public.clients(id),
  direction text NOT NULL,
  delivery_id uuid NOT NULL,
  outcome text, outcome_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (job_id, direction, delivery_id)
);

INSERT INTO public.lookup_definitions (category, description, owner_role, approval_policy, is_mutable) VALUES
  ('delivery_replay_status', 'Delivery replay job progress', 'engineering', 'tier_1', false),
  ('delivery_replay_direction', 'Source of a delivery replay item', 'engineering', 'tier_1', false),
  ('delivery_replay_outcome', 'Result of a delivery replay attempt', 'engineering', 'tier_1', false)
ON CONFLICT (category) DO NOTHING;
INSERT INTO public.lookup_values (lookup_definition_id, value, label, sort_order, status)
SELECT d.id, v.value, initcap(replace(v.value, '_', ' ')), v.ordinality, 'active'
FROM (VALUES
  ('delivery_replay_status', ARRAY['queued','running','completed','failed','cancelled']),
  ('delivery_replay_direction', ARRAY['inbound','outbound']),
  ('delivery_replay_outcome', ARRAY['success','conflict','skipped','failed']),
  ('decision_category', ARRAY['client_delivery_replay'])
) c(category, codes) JOIN public.lookup_definitions d USING (category)
CROSS JOIN LATERAL unnest(c.codes) WITH ORDINALITY v(value, ordinality)
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.lookup_column_contracts (table_schema, table_name, column_name, lookup_category) VALUES
  ('public', 'client_delivery_replay_jobs', 'status', 'delivery_replay_status'),
  ('public', 'client_delivery_replay_job_items', 'direction', 'delivery_replay_direction'),
  ('public', 'client_delivery_replay_job_items', 'outcome', 'delivery_replay_outcome')
ON CONFLICT ON CONSTRAINT lookup_column_contracts_unique DO NOTHING;
CREATE TRIGGER trg_lookup_contract_c1f952b1e95d BEFORE INSERT OR UPDATE OF status ON public.client_delivery_replay_jobs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();
CREATE TRIGGER trg_lookup_contract_972b8d814b07 BEFORE INSERT OR UPDATE OF direction, outcome ON public.client_delivery_replay_job_items
  FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();

CREATE INDEX client_delivery_replay_jobs_client_idx ON public.client_delivery_replay_jobs(client_id);
CREATE INDEX client_delivery_replay_jobs_actor_idx ON public.client_delivery_replay_jobs(requested_by);
CREATE INDEX client_delivery_replay_items_org_idx ON public.client_delivery_replay_job_items(organization_id);
CREATE INDEX client_delivery_replay_items_client_idx ON public.client_delivery_replay_job_items(client_id);
CREATE INDEX client_delivery_replay_ready_idx ON public.client_delivery_replay_jobs(created_at, id)
  WHERE status IN ('queued','running');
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
      regexp_replace(split_part(oc.url, '#', 1), '^([^:/]+://)[^/?]*@', '\1'),
      '{"query":{"protected":[
        {"name":"api-key","case_sensitive":false},
        {"name":"access-token","case_sensitive":false},
        {"name":"auth","case_sensitive":false},
        {"name":"authorization","case_sensitive":false},
        {"name":"passwd","case_sensitive":false},
        {"name":"pwd","case_sensitive":false},
        {"name":"client_secret","case_sensitive":false},
        {"name":"client-secret","case_sensitive":false},
        {"name":"x_api_key","case_sensitive":false},
        {"name":"x-api-key","case_sensitive":false}
      ]}}'::jsonb,
      FALSE
    ) AS request_url,
    (SELECT COALESCE(jsonb_object_agg(k, public.client_delivery_redact_json_v1(v)), '{}'::jsonb)
       FROM jsonb_each(COALESCE(oc.headers, '{}'::jsonb)) h(k,v)
      WHERE lower(k) IN ('accept','content-type','user-agent','x-request-id','x-correlation-id')) AS request_headers,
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
  JOIN public.clients c ON c.id = o.client_id AND c.organization_id = o.organization_id
  WHERE oc.call_type = 'client_webhook' AND (oc.target_type <> 'client' OR oc.target_id = o.client_id)
), inbound AS (
  SELECT wi.id AS delivery_id, 'inbound'::text AS direction, ws.organization_id, s.client_id,
    NULL::text AS request_method, NULL::text AS request_url,
    (SELECT COALESCE(jsonb_object_agg(k, public.client_delivery_redact_json_v1(v)), '{}'::jsonb)
       FROM jsonb_each(COALESCE(wi.headers, '{}'::jsonb)) h(k,v)
      WHERE lower(k) IN ('accept','content-type','user-agent','x-request-id','x-correlation-id')) AS request_headers,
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
  JOIN public.senders s ON s.id = ws.sender_id
  JOIN public.clients c ON c.id = s.client_id AND c.organization_id = ws.organization_id
  WHERE wi.organization_id = ws.organization_id
)
SELECT * FROM outbound UNION ALL SELECT * FROM inbound;

REVOKE ALL ON public.v_client_delivery_detail_v1 FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON VIEW public.v_client_delivery_detail_v1 IS
  'Client-scoped redacted delivery inspector. Raw queue and inbox tables remain inaccessible.';

CREATE OR REPLACE FUNCTION public.ui_get_client_delivery_detail_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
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
  IF auth.uid() IS NULL OR public.user_has_capability_v1('webhooks.read') IS NOT TRUE THEN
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
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org uuid := public.current_user_org_id();
  v_user uuid := auth.uid();
  v_scope text := public.current_user_scope_type();
  v_scope_id uuid := public.current_user_scope_id();
  v_key text := NULLIF(btrim(p_args->>'idempotency_key'), '');
  v_items jsonb := p_args->'items';
  v_job public.client_delivery_replay_jobs%ROWTYPE;
  v_client uuid; v_count integer;
BEGIN
  IF v_user IS NULL OR public.user_has_capability_v1('webhooks.write') IS NOT TRUE THEN
    RAISE EXCEPTION 'Capability denied: webhooks.write' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR v_scope IS NULL OR v_scope NOT IN ('tenant','client')
     OR (v_scope = 'client' AND v_scope_id IS NULL) THEN
    RAISE EXCEPTION 'Replay requires tenant or client scope' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_args->'idempotency_key') IS DISTINCT FROM 'string' OR v_key IS NULL
     OR length(v_key) > 128 OR jsonb_typeof(v_items) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'items and an idempotency_key are required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(v_items) NOT BETWEEN 1 AND 100 OR EXISTS (
    SELECT FROM jsonb_array_elements(v_items) x WHERE x->>'delivery_id' IS NULL
      OR COALESCE(lower(x->>'direction'),'') NOT IN ('inbound','outbound')
  ) THEN RAISE EXCEPTION 'Expected 1..100 delivery items' USING ERRCODE = '22023'; END IF;

  -- Normalize UUIDs and direction before comparing sets, including retries in a different order.
  SELECT jsonb_agg(DISTINCT jsonb_build_object('delivery_id', delivery_id, 'direction', lower(direction)))
    INTO v_items FROM jsonb_to_recordset(v_items) AS x(delivery_id uuid, direction text);
  IF jsonb_array_length(v_items) <> jsonb_array_length(p_args->'items') THEN
    RAISE EXCEPTION 'Duplicate delivery item' USING ERRCODE = '22023';
  END IF;
  SELECT d.client_id, count(*) INTO v_client, v_count
    FROM jsonb_to_recordset(v_items) AS x(delivery_id uuid, direction text)
    JOIN public.v_client_delivery_detail_v1 d USING (direction, delivery_id)
   WHERE d.organization_id = v_org AND (v_scope = 'tenant' OR d.client_id = v_scope_id)
   GROUP BY d.client_id;
  IF v_count IS DISTINCT FROM jsonb_array_length(v_items) THEN
    RAISE EXCEPTION 'Delivery items outside one client scope' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.client_delivery_replay_jobs (organization_id, client_id, idempotency_key, requested_by, total_items)
  VALUES (v_org, v_client, v_key, v_user, v_count)
  ON CONFLICT (organization_id, idempotency_key) DO NOTHING RETURNING * INTO v_job;
  IF NOT FOUND THEN
    SELECT * INTO v_job FROM public.client_delivery_replay_jobs
     WHERE organization_id = v_org AND idempotency_key = v_key AND client_id = v_client;
    IF NOT FOUND OR v_job.total_items <> v_count OR EXISTS (
      SELECT direction, delivery_id FROM jsonb_to_recordset(v_items) AS x(delivery_id uuid, direction text)
      EXCEPT SELECT direction, delivery_id FROM public.client_delivery_replay_job_items WHERE job_id = v_job.id
    ) THEN RAISE EXCEPTION 'Replay key mismatch' USING ERRCODE = '22023'; END IF;
    RETURN jsonb_build_object('ok', true, 'job_id', v_job.id, 'status', v_job.status, 'idempotent', true);
  END IF;
  INSERT INTO public.client_delivery_replay_job_items(job_id, organization_id, client_id, direction, delivery_id)
    SELECT v_job.id, v_org, v_client, direction, delivery_id FROM jsonb_to_recordset(v_items) AS x(delivery_id uuid, direction text);
  PERFORM public.log_decision(v_org, 'client_delivery_replay', 'client_delivery_replay_job', v_job.id,
    'client_delivery_replay_enqueue_v1', 'queued', 'client_delivery_replay_enqueue_v1', v_job.correlation_id,
    jsonb_build_object('item_count', v_count, 'idempotency_key_sha256', encode(digest(v_key, 'sha256'), 'hex')));
  RETURN jsonb_build_object('ok', true, 'job_id', v_job.id, 'status', 'queued', 'correlation_id', v_job.correlation_id, 'idempotent', false);
END;
$function$;
REVOKE ALL ON FUNCTION public.client_delivery_replay_enqueue_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.client_delivery_replay_enqueue_v1(jsonb) TO authenticated, service_role;

-- Check the canonical RPC's writes before committing them. Dispatch resolves policy at tenant scope.
CREATE FUNCTION public.webhook_inbox_replay_claimable_v1(p_org uuid, p_inbox uuid, p_correlation uuid)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path TO public, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.domain_events e
    JOIN public.webhook_inbox w ON w.id = e.resource_id AND w.organization_id = e.organization_id
    CROSS JOIN LATERAL public.resolve_domain_event_policy(p_org, e.event_type) policy
    JOIN public.workflow_templates t ON t.id = NULLIF(policy->>'workflow_template_id', '')::uuid
    WHERE e.organization_id = p_org AND e.resource_type = 'webhook_inbox' AND e.resource_id = p_inbox
      AND e.event_type = 'webhook_inbox.replay_requested' AND e.correlation_id = p_correlation
      AND e.status = 'pending' AND w.processing_status = 'pending' AND t.status = 'active'
      AND public.workflow_template_available_v1(t.id, p_org, NULL, NULL)
    FOR SHARE OF t
  );
$$;
REVOKE ALL ON FUNCTION public.webhook_inbox_replay_claimable_v1(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.webhook_inbox_replay_claimable_v1(uuid,uuid,uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.client_delivery_replay_process_v1(p_job_id uuid, p_max_items integer DEFAULT 25)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
-- Restore the caller's claims automatically on function exit, including errors.
SET "request.jwt.claim.sub" = ''
SET "request.jwt.claim.role" = 'authenticated'
SET "request.jwt.claims" = '{}'
AS $function$
DECLARE
  v_item record;
  v_job public.client_delivery_replay_jobs%ROWTYPE;
  v_processed integer := 0;
  v_outcome text; v_code text; v_status text;
  v_result jsonb;
  v_allowed boolean;
BEGIN
  -- Only service_role and the scheduler owner have EXECUTE.
  IF p_max_items IS NULL OR p_max_items NOT BETWEEN 1 AND 25 THEN
    RAISE EXCEPTION 'max_items 1..25 required' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO STRICT v_job FROM public.client_delivery_replay_jobs WHERE id = p_job_id FOR UPDATE;
  IF v_job.status NOT IN ('queued','running') THEN
    RETURN jsonb_build_object('ok', true, 'job_id', p_job_id, 'processed', 0, 'status', v_job.status);
  END IF;
  PERFORM set_config('request.jwt.claim.sub', v_job.requested_by::text, true),
    set_config('request.jwt.claims', jsonb_build_object('sub', v_job.requested_by, 'role', 'authenticated')::text, true);
  v_allowed := public.current_user_org_id() = v_job.organization_id AND public.user_has_capability_v1('webhooks.write')
    AND (public.current_user_scope_type() = 'tenant' OR
         (public.current_user_scope_type() = 'client' AND public.current_user_scope_id() = v_job.client_id));

  FOR v_item IN SELECT * FROM public.client_delivery_replay_job_items
    WHERE job_id=p_job_id AND outcome IS NULL ORDER BY delivery_id, direction LIMIT p_max_items FOR UPDATE SKIP LOCKED LOOP
    BEGIN
      IF v_item.direction = 'outbound' THEN
        -- Match the single-delivery RPC's lock order across all attempts of the same event.
        PERFORM 1 FROM public.outbound_calls oc WHERE oc.id IN
          (SELECT d.id FROM public.outbound_call_deliveries_v1(v_item.delivery_id) d(id)) ORDER BY oc.id FOR UPDATE;
        SELECT oc.status INTO v_status FROM public.outbound_calls oc JOIN public.outbound_call_owner_v1 o USING (id)
         WHERE oc.id = v_item.delivery_id AND oc.call_type = 'client_webhook' AND o.organization_id = v_job.organization_id
           AND o.client_id = v_job.client_id AND (oc.target_type <> 'client' OR oc.target_id = o.client_id) FOR UPDATE OF oc;
      ELSE
        SELECT wi.processing_status INTO v_status FROM public.webhook_inbox wi
          JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id JOIN public.senders s ON s.id = ws.sender_id
         WHERE wi.id = v_item.delivery_id AND wi.organization_id = ws.organization_id
           AND ws.organization_id = v_job.organization_id AND s.client_id = v_job.client_id
         FOR UPDATE OF wi, ws, s;
      END IF;
      IF v_allowed IS NOT TRUE OR v_status IS NULL THEN
        v_outcome := 'failed'; v_code := 'unavailable';
      ELSIF v_status IN ('completed','succeeded','processed','skipped') THEN
        v_outcome := 'skipped'; v_code := 'already_terminal';
      ELSIF v_status NOT IN ('failed','permanently_failed','dead_letter') THEN
        v_outcome := 'conflict'; v_code := 'already_queued';
      ELSE
        -- Preserve the same retry limits, destination policy and terminal guards as individual retries.
        v_result := CASE WHEN v_item.direction = 'outbound'
          THEN public.ui_retry_webhook_delivery_v1(jsonb_build_object('delivery_id', v_item.delivery_id))
          ELSE public.webhook_inbox_replay_v1(jsonb_build_object('webhook_inbox_id', v_item.delivery_id)) END;
        IF v_result->>'status' = 'preserved_terminal_failure' OR
           (v_item.direction = 'outbound' AND v_result->>'status' IS DISTINCT FROM 'waiting') THEN
          v_outcome := 'skipped'; v_code := COALESCE(v_result#>>'{error,code}', 'retry_blocked');
        ELSIF v_item.direction = 'inbound' AND (v_result @> '{"ok":true,"status":"replay_queued","replay_queued":true}'
          AND public.webhook_inbox_replay_claimable_v1(v_job.organization_id, v_item.delivery_id,
            (v_result->>'correlation_id')::uuid)) IS NOT TRUE THEN
          RAISE EXCEPTION 'Replay is not claimable' USING ERRCODE = '55000';
        ELSE
          v_outcome := 'success'; v_code := 'requeued';
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- Roll back only this delivery. Never persist raw exception detail or request data.
      v_outcome := 'failed'; v_code := SQLSTATE;
    END;
    UPDATE public.client_delivery_replay_job_items SET outcome=v_outcome, outcome_code=v_code, processed_at=now() WHERE id=v_item.id;
    PERFORM public.log_decision(v_job.organization_id, 'client_delivery_replay', 'client_delivery', v_item.delivery_id,
      'client_delivery_replay_process_v1', v_outcome, 'client_delivery_replay_process_v1', v_job.correlation_id,
      jsonb_build_object('job_id', p_job_id, 'direction', v_item.direction, 'outcome_code', v_code));
    v_processed := v_processed + 1;
  END LOOP;
  UPDATE public.client_delivery_replay_jobs j
     SET started_at = COALESCE(started_at, now()),
         processed_items = x.processed,
         success_count = x.successes, conflict_count = x.conflicts,
         skipped_count = x.skipped, failed_count = x.failed,
         status = CASE WHEN x.processed >= j.total_items THEN 'completed' ELSE 'running' END,
         completed_at = CASE WHEN x.processed >= j.total_items THEN COALESCE(j.completed_at, now()) ELSE NULL END
    FROM (
      SELECT job_id, count(outcome)::integer AS processed,
        count(*) FILTER (WHERE outcome = 'success')::integer AS successes,
        count(*) FILTER (WHERE outcome = 'conflict')::integer AS conflicts,
        count(*) FILTER (WHERE outcome = 'skipped')::integer AS skipped,
        count(*) FILTER (WHERE outcome = 'failed')::integer AS failed
      FROM public.client_delivery_replay_job_items WHERE job_id = p_job_id GROUP BY job_id
    ) x
   WHERE j.id = p_job_id;
  RETURN jsonb_build_object('ok', true, 'job_id', p_job_id, 'processed', v_processed);
END;
$function$;
REVOKE ALL ON FUNCTION public.client_delivery_replay_process_v1(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.client_delivery_replay_process_v1(uuid, integer) TO service_role;

SELECT cron.schedule('client_delivery_replay_tick', '* * * * *', $tick$
  SELECT public.client_delivery_replay_process_v1(next_job.id)
  FROM (SELECT id FROM public.client_delivery_replay_jobs WHERE status IN ('queued','running')
        ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED) next_job;
$tick$);

CREATE OR REPLACE FUNCTION public.ui_get_client_delivery_replay_job_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE v_job_id uuid := NULLIF(p_args->>'job_id','')::uuid; v_job jsonb;
BEGIN
  IF auth.uid() IS NULL OR public.user_has_capability_v1('webhooks.read') IS NOT TRUE THEN RAISE EXCEPTION 'Capability denied: webhooks.read' USING ERRCODE='42501'; END IF;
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

CREATE OR REPLACE FUNCTION api.ui_get_client_delivery_detail_v1(p_args jsonb) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp AS $$ SELECT public.ui_get_client_delivery_detail_v1(COALESCE(p_args, '{}'::jsonb)); $$;
CREATE OR REPLACE FUNCTION api.client_delivery_replay_enqueue_v1(p_args jsonb) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp AS $$ SELECT public.client_delivery_replay_enqueue_v1(COALESCE(p_args, '{}'::jsonb)); $$;
CREATE OR REPLACE FUNCTION api.ui_get_client_delivery_replay_job_v1(p_args jsonb) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp AS $$ SELECT public.ui_get_client_delivery_replay_job_v1(COALESCE(p_args, '{}'::jsonb)); $$;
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
       ('public', 'client_delivery_replay_job_items', TRUE, FALSE, TRUE, 'Per-delivery replay outcomes.')
ON CONFLICT (table_schema, table_name) DO NOTHING;
-- An idempotent INSERT ... ON CONFLICT must not audit a job that was never created.
CREATE TRIGGER audit_row_change AFTER INSERT OR DELETE OR UPDATE ON public.client_delivery_replay_jobs
  FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
CREATE TRIGGER audit_truncate_change AFTER TRUNCATE ON public.client_delivery_replay_jobs
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_capture_row_change();
CREATE TRIGGER audit_row_change AFTER INSERT OR DELETE OR UPDATE ON public.client_delivery_replay_job_items
  FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
CREATE TRIGGER audit_truncate_change AFTER TRUNCATE ON public.client_delivery_replay_job_items
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_capture_row_change();

COMMIT;
