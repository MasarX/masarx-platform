BEGIN;

SET LOCAL lock_timeout = '10s';

ALTER TABLE public.outbound_calls ADD COLUMN sql_request_id bigint;
CREATE UNIQUE INDEX outbound_calls_sql_request_id_idx
  ON public.outbound_calls (sql_request_id) WHERE sql_request_id IS NOT NULL;

COMMENT ON COLUMN public.outbound_calls.sql_request_id IS
  'Compatibility receipt for standalone SQL HTTP requests. Shares the project sequence with renderer receipts.';

INSERT INTO public.lookup_values (lookup_definition_id, value, label, sort_order, is_default, status)
SELECT id, 'organization', 'Organization', 40, false, 'active'
FROM public.lookup_definitions WHERE category = 'target_type'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

CREATE OR REPLACE FUNCTION public.resolve_organization_id_strict(
    p_resource_type TEXT,
    p_resource_id UUID
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
    v_org UUID;
BEGIN
    CASE p_resource_type
        WHEN 'provider' THEN
            SELECT organization_id INTO v_org FROM public.providers WHERE id = p_resource_id;
        WHEN 'client' THEN
            SELECT organization_id INTO v_org FROM public.clients WHERE id = p_resource_id;
        WHEN 'sender' THEN
            SELECT c.organization_id INTO v_org
            FROM public.senders s
            JOIN public.clients c ON c.id = s.client_id
            WHERE s.id = p_resource_id;
        WHEN 'shipment' THEN
            SELECT COALESCE(s.organization_id, c.organization_id) INTO v_org
            FROM public.shipments s
            JOIN public.clients c ON c.id = s.client_id
            WHERE s.id = p_resource_id;
        WHEN 'webhook_inbox' THEN
            SELECT ws.organization_id INTO v_org
            FROM public.webhook_inbox wi
            JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
            WHERE wi.id = p_resource_id;
        WHEN 'outbound_call' THEN
            SELECT o.id
            INTO v_org
            FROM public.outbound_calls oc
            JOIN public.organizations o ON o.id = oc.target_id
            WHERE oc.id = p_resource_id
              AND oc.target_type = 'organization'
              AND oc.sql_request_id IS NOT NULL;
            IF FOUND THEN
                RETURN v_org;
            END IF;

            SELECT p.organization_id
            INTO v_org
            FROM public.outbound_calls oc
            JOIN public.providers p ON p.id = oc.target_id
            WHERE oc.id = p_resource_id
              AND oc.target_type = 'provider';

            IF v_org IS NULL THEN
                SELECT c.organization_id
                INTO v_org
                FROM public.outbound_calls oc
                JOIN public.clients c ON c.id = oc.target_id
                WHERE oc.id = p_resource_id
                  AND oc.target_type = 'client';
            END IF;

            IF v_org IS NULL THEN
                SELECT r.organization_id
                INTO v_org
                FROM public.outbound_calls oc
                JOIN public.recipients r ON r.id = oc.target_id
                WHERE oc.id = p_resource_id
                  AND oc.target_type = 'recipient';
            END IF;

            IF v_org IS NULL THEN
                SELECT COALESCE(s.organization_id, c.organization_id)
                INTO v_org
                FROM public.outbound_calls oc
                JOIN public.shipments s ON s.id = oc.shipment_id
                JOIN public.clients c ON c.id = s.client_id
                WHERE oc.id = p_resource_id;
            END IF;
        WHEN 'alert_rule' THEN
            SELECT organization_id INTO v_org FROM public.alert_rules WHERE id = p_resource_id;
        WHEN 'circuit_breaker_state' THEN
            SELECT p.organization_id INTO v_org
            FROM public.circuit_breaker_state cbs
            JOIN public.providers p ON p.id = cbs.provider_id
            WHERE cbs.id = p_resource_id;
        ELSE
            RAISE EXCEPTION 'resolve_organization_id_strict: unsupported resource_type=%', p_resource_type;
    END CASE;

    IF v_org IS NULL THEN
        RAISE EXCEPTION 'Unable to resolve organization_id for resource_type=% resource_id=%', p_resource_type, p_resource_id;
    END IF;

    RETURN v_org;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.resolve_organization_id_strict(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_organization_id_strict(text, uuid) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.dispatch_api_request_v1(
  p_url text,
  p_method text DEFAULT 'POST',
  p_headers jsonb DEFAULT '{}'::jsonb,
  p_body jsonb DEFAULT '{}'::jsonb,
  p_timeout_seconds integer DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_headers jsonb := public.sql_transport_headers_v1(p_headers);
  v_method text := upper(COALESCE(NULLIF(p_method, ''), 'POST'));
  v_timeout integer := GREATEST(COALESCE(p_timeout_seconds, 30), 1);
  v_org_id uuid := public.marketplace_system_org_id_v1();
  v_job_id uuid := gen_random_uuid();
  v_request_id bigint;
  v_prior_run text := current_setting('app.workflow_run_id', true);
  v_prior_step text := current_setting('app.workflow_run_step_id', true);
BEGIN
  IF v_method NOT IN ('GET', 'POST', 'DELETE', 'PUT', 'PATCH') THEN
    RAISE EXCEPTION 'Unsupported HTTP method: %. Supported methods: GET, POST, PUT, PATCH, DELETE', p_method;
  END IF;
  IF NOT public.outbound_url_allowed_v1(p_url)
     OR public.redact_sensitive_url(p_url, '{}'::jsonb, false) IS DISTINCT FROM p_url THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'outbound_url_invalid';
  END IF;

  -- The bridge trigger supplies an independent workflow step. Restore the caller's context.
  PERFORM set_config('app.workflow_run_id', '', true);
  PERFORM set_config('app.workflow_run_step_id', '', true);
  v_request_id := nextval('public.outbound_request_id_seq'::regclass);
  INSERT INTO public.outbound_calls (
    id, call_type, target_type, target_id, url, method, headers, body, status, max_retries,
    context, sql_request_id
  ) VALUES (
    v_job_id, 'provider_api', 'organization', v_org_id, p_url, v_method, v_headers,
    COALESCE(p_body, '{}'::jsonb), 'pending_edge', 1,
    jsonb_build_object('organization_id', v_org_id, 'edge_dispatch', jsonb_build_object('timeout_seconds', v_timeout)),
    v_request_id
  );
  PERFORM set_config('app.workflow_run_id', COALESCE(v_prior_run, ''), true);
  PERFORM set_config('app.workflow_run_step_id', COALESCE(v_prior_step, ''), true);

  RETURN v_request_id;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.dispatch_api_request_v1(text, text, jsonb, jsonb, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dispatch_api_request_v1(text, text, jsonb, jsonb, integer)
  TO service_role, edge_label_renderer_role;

COMMENT ON FUNCTION public.dispatch_api_request_v1(text, text, jsonb, jsonb, integer) IS
  'Enqueue a credential-free standalone HTTP request for the leased Edge worker and return its polling ID.';

CREATE OR REPLACE FUNCTION public.check_async_response(p_request_id BIGINT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $$
DECLARE
    v_response_status  INT;
    v_response_headers JSONB;
    v_response_body    TEXT;
    v_error_msg        TEXT;
    v_timed_out        BOOLEAN;
    v_job        RECORD;
BEGIN
    SELECT status, response_status_code, response_headers, response_body, error_message
      INTO v_job
      FROM public.outbound_calls
     WHERE sql_request_id = p_request_id OR renderer_request_id = p_request_id;
    IF FOUND THEN
        IF v_job.status IN ('completed', 'permanently_failed', 'skipped', 'cancelled') THEN
            RETURN jsonb_build_object(
                'completed', TRUE,
                'status', COALESCE(v_job.response_status_code, 0),
                'headers', COALESCE(v_job.response_headers, '{}'::jsonb),
                'body', COALESCE(v_job.response_body, jsonb_build_object('error', v_job.error_message))
            );
        END IF;
        RETURN jsonb_build_object('completed', FALSE, 'status', NULL, 'headers', '{}'::jsonb, 'body', '{}'::jsonb);
    END IF;

    -- Only positive IDs can belong to the legacy transport. Renderer IDs are checked above first.
    IF p_request_id > 0 AND to_regclass('net._http_response') IS NOT NULL THEN
        SELECT status_code, headers, content::TEXT, error_msg, timed_out
          INTO v_response_status, v_response_headers, v_response_body, v_error_msg, v_timed_out
          FROM net._http_response
         WHERE id = p_request_id;
    END IF;
    -- If the HTTP worker wrote an error (or timed out), treat it as completed so callers can handle failure.
    IF v_error_msg IS NOT NULL OR COALESCE(v_timed_out, FALSE) THEN
        RETURN jsonb_build_object(
            'completed', TRUE,
            'status', COALESCE(v_response_status, 0),
            'headers', COALESCE(v_response_headers, '{}'::jsonb),
            'body', jsonb_build_object(
              'error', COALESCE(v_error_msg, 'timed_out'),
              'timed_out', COALESCE(v_timed_out, FALSE)
            )
        );
    END IF;

    IF v_response_status IS NULL THEN
        RETURN jsonb_build_object(
            'completed', FALSE,
            'status', NULL,
            'headers', '{}'::jsonb,
            'body', '{}'::jsonb
        );
    END IF;

    RETURN jsonb_build_object(
        'completed', TRUE,
        'status', v_response_status,
        'headers', COALESCE(v_response_headers, '{}'::jsonb),
        'body', CASE
            WHEN v_response_body IS NULL THEN '{}'::jsonb
            WHEN v_response_body ~ '^\s*[\[\{]' THEN v_response_body::JSONB
            ELSE to_jsonb(v_response_body)
        END
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.check_async_response(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_async_response(bigint) TO service_role;

COMMENT ON FUNCTION public.check_async_response(bigint) IS
  'Read a leased worker result by compatibility receipt. Positive legacy receipts can settle during the transport overlap.';

CREATE OR REPLACE FUNCTION public.call_api(
  p_url text,
  p_method text DEFAULT 'POST',
  p_headers jsonb DEFAULT '{}'::jsonb,
  p_body jsonb DEFAULT '{}'::jsonb,
  p_timeout_seconds integer DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_started_at timestamptz := clock_timestamp();
  v_headers jsonb := public.sql_transport_headers_v1(p_headers);
  v_method text := upper(COALESCE(NULLIF(p_method, ''), 'POST'));
  v_body jsonb := COALESCE(p_body, '{}'::jsonb);
  v_timeout integer := COALESCE(p_timeout_seconds,
    (public.resolve_settings('api_caller_policy', 'global', NULL)->>'default_timeout_seconds')::integer, 30);
  v_edge_settings jsonb;
  v_edge_enabled boolean;
  v_request_id bigint;
  v_response jsonb;
  v_receipt jsonb;
BEGIN
  IF v_timeout <= 0 THEN
    RAISE EXCEPTION 'Resolved timeout must be positive (resolved=%)', v_timeout;
  END IF;

  BEGIN
    v_edge_settings := public.resolve_settings('edge_dispatch_policy', 'global', NULL);
    v_edge_enabled := COALESCE(NULLIF(v_edge_settings->>'enabled', '')::boolean, false)
      AND NULLIF(v_edge_settings->>'endpoint_url', '') IS NOT NULL;
  EXCEPTION WHEN others THEN
    v_edge_enabled := false;
  END;

  -- Preserve the envelope for callers that already own a queued job.
  IF v_edge_enabled THEN
    RETURN jsonb_build_object(
      'status', 202, 'completed', false, 'latency_ms', 0,
      'edge_dispatch', jsonb_build_object(
        'url', p_url, 'method', v_method, 'headers', v_headers, 'body', v_body, 'timeout_seconds', v_timeout)
    );
  END IF;

  v_request_id := public.dispatch_api_request_v1(p_url, v_method, v_headers, v_body, v_timeout);
  -- Queued work is visible to Edge only after commit. Read once without holding up the commit.
  v_response := public.check_async_response(v_request_id);
  v_receipt := jsonb_build_object('request_id', v_request_id, 'poll_iterations', 1,
    'latency_ms', round(extract(epoch FROM (clock_timestamp() - v_started_at)) * 1000)::integer);
  IF COALESCE((v_response->>'completed')::boolean, false) THEN
    RETURN v_receipt || v_response;
  END IF;

  RETURN v_receipt || jsonb_build_object(
    'status', 202, 'headers', '{}'::jsonb, 'completed', false,
    'body', jsonb_build_object(
      'message', 'HTTP request accepted - response pending',
      'request_id', v_request_id,
      'poll_sql', format('SELECT * FROM check_async_response(%s);', v_request_id),
      'note', 'Call check_async_response(request_id) for completion'
    )
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.call_api(text, text, jsonb, jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.call_api(text, text, jsonb, jsonb, integer) TO service_role;

COMMENT ON FUNCTION public.call_api(text, text, jsonb, jsonb, integer) IS
  'Return the existing-job Edge dispatch envelope or a polling receipt for a standalone leased request.';

CREATE OR REPLACE FUNCTION public.call_api_wait(
  p_url text,
  p_method text DEFAULT 'POST',
  p_headers jsonb DEFAULT '{}'::jsonb,
  p_body jsonb DEFAULT '{}'::jsonb,
  p_timeout_seconds integer DEFAULT NULL,
  p_wait_seconds integer DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_headers jsonb := public.sql_transport_headers_v1(p_headers);
  v_timeout integer := COALESCE(p_timeout_seconds,
    (public.resolve_settings('api_caller_policy', 'global', NULL)->>'default_timeout_seconds')::integer, 30);
  v_wait integer := COALESCE(p_wait_seconds, v_timeout);
  v_response jsonb;
BEGIN
  IF v_timeout <= 0 THEN
    RAISE EXCEPTION 'Resolved timeout must be positive (resolved=%)', v_timeout;
  END IF;
  IF v_wait <= 0 THEN
    RAISE EXCEPTION 'call_api_wait: wait_seconds must be positive (got=%)', v_wait;
  END IF;

  v_response := public.call_api(p_url, p_method, v_headers, p_body, v_timeout);
  RETURN v_response || jsonb_build_object(
    'wait_seconds', v_wait, 'wait_poll_iterations', COALESCE((v_response->>'poll_iterations')::integer, 0)
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.call_api_wait(text, text, jsonb, jsonb, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.call_api_wait(text, text, jsonb, jsonb, integer, integer)
  TO service_role, edge_label_renderer_role;

COMMENT ON FUNCTION public.call_api_wait(text, text, jsonb, jsonb, integer, integer) IS
  'Return the call_api receipt with wait metadata. Leased requests execute after the caller commits.';

CREATE OR REPLACE FUNCTION public.purge_log_retention_v1(
  p_targets jsonb DEFAULT '[
    {"rel":"public.audit_table_changes","ts":"created_at","keep":"30 days"},
    {"rel":"cron.job_run_details","ts":"start_time","keep":"7 days"},
    {"rel":"net._http_response","ts":"created","keep":"1 day"},
    {"rel":"public.request_contexts","ts":"started_at","keep":"7 days"}
  ]'::jsonb,
  p_batch integer DEFAULT 50000
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
SET lock_timeout TO '5s'
AS $$
DECLARE
  t jsonb;
  row_tableoid oid;
  row_ctid tid;
  deleted_count bigint;
  row_deleted bigint;
  skipped_fk_count bigint;
  target_errors jsonb;
  out jsonb := '{}'::jsonb;
BEGIN
  IF p_batch IS NULL OR p_batch < 1 THEN
    RAISE EXCEPTION 'p_batch must be >= 1';
  END IF;
  FOR t IN SELECT * FROM jsonb_array_elements(p_targets) LOOP
    -- Keep draining legacy responses during the overlap. Other missing targets still report errors.
    IF t->>'rel' = 'net._http_response' AND to_regclass('net._http_response') IS NULL THEN
      CONTINUE;
    END IF;
    deleted_count := 0;
    skipped_fk_count := 0;
    target_errors := '[]'::jsonb;
    BEGIN
      EXECUTE format(
        'DELETE FROM %1$s WHERE (tableoid, ctid) IN (SELECT tableoid, ctid FROM %1$s WHERE %2$I < now() - $1::interval LIMIT $2)',
        (t->>'rel')::regclass, t->>'ts')
      USING t->>'keep', p_batch;
      GET DIAGNOSTICS deleted_count = ROW_COUNT;
    EXCEPTION
      WHEN foreign_key_violation THEN
        BEGIN
          FOR row_tableoid, row_ctid IN EXECUTE format(
            'SELECT tableoid, ctid FROM %1$s WHERE %2$I < now() - $1::interval LIMIT $2',
            (t->>'rel')::regclass, t->>'ts')
          USING t->>'keep', p_batch LOOP
            BEGIN
              EXECUTE format('DELETE FROM %1$s WHERE tableoid = $1 AND ctid = $2', (t->>'rel')::regclass)
              USING row_tableoid, row_ctid;
              GET DIAGNOSTICS row_deleted = ROW_COUNT;
              deleted_count := deleted_count + row_deleted;
            EXCEPTION
              WHEN foreign_key_violation THEN
                skipped_fk_count := skipped_fk_count + 1;
              WHEN OTHERS THEN
                target_errors := target_errors || jsonb_build_array(jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
                EXIT;
            END;
          END LOOP;
        EXCEPTION
          WHEN OTHERS THEN
            target_errors := target_errors || jsonb_build_array(jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
        END;
      WHEN OTHERS THEN
        target_errors := target_errors || jsonb_build_array(jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
    END;
    out := out || jsonb_build_object(
      t->>'rel',
      jsonb_build_object('deleted', deleted_count, 'skipped_fk', skipped_fk_count, 'errors', target_errors));
  END LOOP;
  RETURN out;
END;
$$;

REVOKE ALL ON FUNCTION public.purge_log_retention_v1(jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_log_retention_v1(jsonb, integer) TO service_role;

COMMENT ON FUNCTION public.purge_log_retention_v1(jsonb, integer) IS
  'Returns one object per target with deleted and skipped_fk counts plus an errors array of sqlstate/message objects; target failures do not abort other targets.';

COMMIT;
