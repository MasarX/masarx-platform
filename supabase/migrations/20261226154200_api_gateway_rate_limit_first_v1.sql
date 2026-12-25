-- Apply webhook_sources.rate_limit_per_hour once, first and the same way on the
-- API gateway and the webhook receiver. A rejected request answers 429 with
-- Retry-After and writes nothing; the first rejection in an hour writes the one
-- rate_limited decision for that source and window.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.api_gateway_rate_limits
  ADD COLUMN IF NOT EXISTS limited_at TIMESTAMPTZ;
COMMENT ON COLUMN public.api_gateway_rate_limits.limited_at IS
  'When this window first rejected a request. request_count stops one past the limit.';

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
BEGIN
  SELECT ws.organization_id, COALESCE(ws.rate_limit_per_hour, 0)
    INTO v_organization_id, v_limit
    FROM public.webhook_sources ws
   WHERE ws.id = p_source_id;

  IF COALESCE(v_limit, 0) <= 0 THEN
    RETURN NULL;
  END IF;

  -- Update first: an INSERT that ends in a conflict would still fire the audit
  -- trigger on every request.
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

  RETURN jsonb_build_object(
    'status', 429,
    'headers', jsonb_build_object(
      'content-type', 'application/json',
      'retry-after', GREATEST(1, ceil(extract(epoch FROM v_window + INTERVAL '1 hour' - v_now)))::INTEGER::TEXT
    ),
    'body', jsonb_build_object('error', 'rate_limited')
  );
END;
$function$;

-- Only the intake functions call it, as their owner.
REVOKE ALL ON FUNCTION public.consume_webhook_source_rate_limit_v1(uuid, text, text, uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.workflow_intake_api_gateway_base_v1(p_token text, p_method text, p_path text, p_query_string text DEFAULT NULL::text, p_headers jsonb DEFAULT '{}'::jsonb, p_body jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_method TEXT := upper(COALESCE(p_method, ''));
  v_path TEXT := public.normalize_api_path(p_path);
  v_query TEXT := COALESCE(p_query_string, '');
  v_query_projection TEXT;
  v_url_projection TEXT;
  v_headers JSONB := COALESCE(p_headers, '{}'::jsonb);
  v_body JSONB := COALESCE(p_body, '{}'::jsonb);

  v_source RECORD;
  v_org UUID;
  v_client UUID;
  v_sender UUID;

  v_corr UUID;
  v_corr_text TEXT;

  v_route JSONB;
  v_route_id UUID;
  v_settings_resolution_id UUID;
  v_path_params JSONB;
  v_route_row public.api_routes%ROWTYPE;

  v_provider_id UUID;
  v_base_url TEXT;
  v_upstream_path TEXT;
  v_upstream_method TEXT;
  v_url TEXT;

  v_policy JSONB;
  v_delivery JSONB;
  v_delivery_mode TEXT;
  v_timeout_seconds INT;

  v_auth JSONB;
  v_auth_mode TEXT;
  v_auth_type TEXT;
  v_auth_fields JSONB;
  v_safe_body JSONB;
  v_safe_headers JSONB;

  v_provider_account_policy JSONB;
  v_provider_account_category TEXT;
  v_provider_account_required BOOLEAN;
  v_provider_account_require_company_id BOOLEAN;
  v_provider_account_require_auth_config_id BOOLEAN;
  v_provider_account JSONB;
  v_provider_account_settings_id UUID;
  v_provider_account_settings_version_id UUID;
  v_provider_account_scope_type TEXT;
  v_provider_account_scope_id UUID;
  v_provider_account_version INT;
  v_provider_account_scope_path JSONB;
  v_provider_account_settings_resolution_id UUID;
  v_provider_account_company_id TEXT;
  v_path_company_id TEXT;
  v_provider_account_auth_config_id UUID;
  v_auth_config_count INT;

  v_outbound_headers JSONB;
  v_header_defaults JSONB;
  v_header_overrides JSONB;
  v_header_render_context JSONB;
  v_header_entry RECORD;
  v_header_name TEXT;
  v_header_value TEXT;

  v_request_id UUID;
  v_outbound_id UUID;

  -- Optional workflow mode (route.policy.workflow)
  v_workflow JSONB;
  v_workflow_enabled BOOLEAN;
  v_workflow_template_name TEXT;
  v_workflow_template_id UUID;
  v_workflow_run_id UUID;
  v_workflow_context JSONB;
BEGIN
  IF p_token IS NULL OR btrim(p_token) = '' THEN
    RETURN jsonb_build_object('action', 'error', 'status', 401, 'body', jsonb_build_object('error', 'missing_token'));
  END IF;

  SELECT * INTO v_source
  FROM public.get_webhook_source_by_token(p_token)
  LIMIT 1;

  IF v_source.id IS NULL OR COALESCE(v_source.enabled, FALSE) IS FALSE THEN
    RETURN jsonb_build_object('action', 'error', 'status', 401, 'body', jsonb_build_object('error', 'invalid_token'));
  END IF;

  v_org := v_source.organization_id;
  v_sender := v_source.sender_id;
  v_client := v_source.client_id;

  -- Correlation ID handling:
  -- - Prefer client-provided x-correlation-id (or x-request-id) when valid UUID.
  -- - Otherwise use existing request.correlation_id or generate a new one.
  v_corr_text := NULLIF(v_headers->>'x-correlation-id', '');
  IF v_corr_text IS NULL THEN
    v_corr_text := NULLIF(v_headers->>'x-request-id', '');
  END IF;

  IF v_corr_text IS NOT NULL
    AND v_corr_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  THEN
    v_corr := v_corr_text::UUID;
    PERFORM set_config('request.correlation_id', v_corr::text, true);
  ELSE
    v_corr := public.current_correlation_id();
    IF v_corr IS NULL THEN
      v_corr := gen_random_uuid();
      PERFORM set_config('request.correlation_id', v_corr::text, true);
    END IF;
  END IF;

  -- Normalize query string (accept '?a=b' or 'a=b').
  IF v_query IS NOT NULL AND left(v_query, 1) = '?' THEN
    v_query := substring(v_query FROM 2);
  END IF;

  -- workflow_intake_api_gateway_v1 has already applied the per-source limit.

  v_route := public.resolve_api_route_v1(v_method, v_path, v_org, v_client, v_sender, v_source.id);
  IF COALESCE((v_route->>'found')::BOOLEAN, FALSE) IS FALSE THEN
    RETURN jsonb_build_object(
      'action', 'error',
      'status', 404,
      'headers', jsonb_build_object('content-type', 'application/json'),
      'body', jsonb_build_object('error', 'route_not_found')
    );
  END IF;

  v_route_id := NULLIF(v_route->>'route_id', '')::UUID;
  v_settings_resolution_id := NULLIF(v_route->>'settings_resolution_id', '')::UUID;
  v_path_params := COALESCE(v_route->'path_params', '{}'::jsonb);

  SELECT * INTO v_route_row
  FROM public.api_routes
  WHERE id = v_route_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('action', 'error', 'status', 500, 'body', jsonb_build_object('error', 'route_missing'));
  END IF;

  v_policy := COALESCE(v_route_row.policy, '{}'::jsonb);
  v_query_projection := public.redact_sensitive_query_string_v1(
    v_query,
    public.ingress_header_policy_snapshot_v1(v_policy),
    FALSE
  );
  v_delivery := COALESCE(v_policy->'delivery', '{}'::jsonb);
  v_delivery_mode := COALESCE(NULLIF(v_delivery->>'mode', ''), 'proxy');
  v_timeout_seconds := COALESCE(NULLIF(v_delivery->>'timeout_seconds', '')::INT, 30);

  v_auth := COALESCE(v_policy->'auth', '{}'::jsonb);
  v_auth_mode := NULLIF(v_auth->>'mode', '');
  v_auth_type := NULLIF(v_auth->>'auth_type', '');
  v_auth_fields := COALESCE(v_auth->'fields', '{}'::jsonb);

  v_provider_account_policy := COALESCE(v_policy->'provider_account', '{}'::jsonb);
  v_provider_account_category := NULLIF(v_provider_account_policy->>'category', '');
  IF v_provider_account_category IS NULL THEN
    -- Back-compat: allow auth.binding_category for older policies.
    v_provider_account_category := NULLIF(v_auth->>'binding_category', '');
  END IF;

  BEGIN
    v_provider_account_required := COALESCE((v_provider_account_policy->>'required')::BOOLEAN, TRUE);
  EXCEPTION
    WHEN others THEN
      v_provider_account_required := TRUE;
  END;

  BEGIN
    v_provider_account_require_company_id := COALESCE((v_provider_account_policy->>'require_company_id')::BOOLEAN, FALSE);
  EXCEPTION
    WHEN others THEN
      v_provider_account_require_company_id := FALSE;
  END;

  BEGIN
    v_provider_account_require_auth_config_id := COALESCE(
      (v_provider_account_policy->>'require_auth_config_id')::BOOLEAN,
      (v_auth_mode IS NOT NULL)
    );
  EXCEPTION
    WHEN others THEN
      v_provider_account_require_auth_config_id := (v_auth_mode IS NOT NULL);
  END;

  -- Strip sensitive headers (defense-in-depth) + internal tokens.
  v_safe_headers := public.redact_api_gateway_persisted_headers_v1(
    v_headers,
    v_policy
  );

  -- Strip auth fields from stored body when using body_fields injection.
  v_safe_body := v_body;
  IF v_auth_mode = 'body_fields' AND jsonb_typeof(v_safe_body) = 'object' AND jsonb_typeof(v_auth_fields) = 'object' THEN
    SELECT COALESCE(
      jsonb_object_agg(kv.key, kv.value) FILTER (WHERE kv.key IS NOT NULL),
      '{}'::jsonb
    )
    INTO v_safe_body
    FROM (
      SELECT key, value
      FROM jsonb_each(v_safe_body)
      WHERE key NOT IN (SELECT key FROM jsonb_each_text(v_auth_fields))
    ) kv;
  END IF;

  v_safe_body := public.redact_sensitive_json(COALESCE(v_safe_body, '{}'::jsonb));

  -- Insert inbound request log (redacted).
  INSERT INTO public.api_gateway_requests (
    organization_id,
    client_id,
    sender_id,
    source_id,
    correlation_id,
    route_id,
    settings_resolution_id,
    method,
    path,
    query_string,
    request_headers,
    request_body,
    received_at,
    created_at,
    updated_at
  ) VALUES (
    v_org,
    v_client,
    v_sender,
    v_source.id,
    v_corr,
    v_route_id,
    v_settings_resolution_id,
    v_method,
    v_path,
    NULLIF(v_query_projection, ''),
    COALESCE(v_safe_headers, '{}'::jsonb),
    COALESCE(v_safe_body, '{}'::jsonb),
    v_now,
    v_now,
    v_now
  )
  RETURNING id INTO v_request_id;

  -- Build outbound call spec (provider proxy).
  v_provider_id := v_route_row.provider_id;
  IF v_provider_id IS NULL THEN
    RETURN jsonb_build_object('action', 'error', 'status', 500, 'body', jsonb_build_object('error', 'provider_missing'));
  END IF;

  SELECT COALESCE(metadata->>'base_url', '') INTO v_base_url
  FROM public.providers
  WHERE id = v_provider_id;

  IF v_base_url IS NULL OR btrim(v_base_url) = '' THEN
    RETURN jsonb_build_object('action', 'error', 'status', 500, 'body', jsonb_build_object('error', 'provider_base_url_missing'));
  END IF;

  v_upstream_method := upper(COALESCE(NULLIF(v_route_row.upstream_method, ''), v_method));
  v_upstream_path := public.api_render_path_template(
    COALESCE(NULLIF(v_route_row.upstream_path_template, ''), v_route_row.path_template),
    v_path_params
  );

  v_url := rtrim(v_base_url, '/') || v_upstream_path;
  IF v_query IS NOT NULL AND btrim(v_query) <> '' THEN
    v_url := v_url || '?' || v_query;
  END IF;

  v_url_projection := public.redact_sensitive_url(
    v_url,
    public.ingress_header_policy_snapshot_v1(v_policy),
    FALSE
  );

  -- Provider account (ladder-driven settings):
  v_provider_account := NULL;
  v_provider_account_settings_resolution_id := NULL;
  v_provider_account_company_id := NULL;
  v_provider_account_auth_config_id := NULL;

  IF v_provider_account_category IS NOT NULL AND btrim(v_provider_account_category) <> '' THEN
    SELECT settings_id, settings_version_id, scope_type, scope_id, value, version, scope_path
      INTO v_provider_account_settings_id,
           v_provider_account_settings_version_id,
           v_provider_account_scope_type,
           v_provider_account_scope_id,
           v_provider_account,
           v_provider_account_version,
           v_provider_account_scope_path
      FROM public.resolve_settings_row_from_context(
        v_provider_account_category,
        jsonb_strip_nulls(jsonb_build_object(
          'organization_id', v_org,
          'client_id', v_client,
          'sender_id', v_sender,
          'webhook_source_id', v_source.id
        ))
      )
      LIMIT 1;

    -- Merge dispatch inputs while retaining the winning row for resolution evidence.
    IF v_provider_account_settings_id IS NOT NULL THEN
      v_provider_account := COALESCE(
        NULLIF(
          public.resolve_settings_merged_from_context(
            v_provider_account_category,
            jsonb_strip_nulls(jsonb_build_object(
              'organization_id', v_org,
              'client_id', v_client,
              'sender_id', v_sender,
              'webhook_source_id', v_source.id
            ))
          ),
          '{}'::jsonb
        ),
        v_provider_account
      );
      v_provider_account_settings_resolution_id := public.log_settings_resolution(
        p_organization_id := v_org,
        p_category := v_provider_account_category,
        p_winning_scope_type := v_provider_account_scope_type,
        p_winning_scope_id := v_provider_account_scope_id,
        p_winning_settings_id := v_provider_account_settings_id,
        p_winning_settings_version_id := v_provider_account_settings_version_id,
        p_winning_version := v_provider_account_version,
        p_scope_path := v_provider_account_scope_path,
        p_inputs := jsonb_strip_nulls(jsonb_build_object(
          'provider_id', v_provider_id,
          'route_id', v_route_id,
          'route_name', v_route_row.route_name,
          'method', v_method,
          'path', v_path
        ))
      );
    END IF;

    IF v_provider_account_required AND v_provider_account_settings_id IS NULL THEN
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'settings_resolution',
        p_resource_type := 'api_gateway_request',
        p_resource_id := v_request_id,
        p_decision_point := 'api_gateway_provider_account_resolved',
        p_decision_outcome := 'missing',
        p_performed_by_system := 'api_gateway',
        p_correlation_id := v_corr,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'provider_id', v_provider_id,
          'route_id', v_route_id,
          'route_name', v_route_row.route_name,
          'category', v_provider_account_category
        )),
        p_decision_reason := 'Provider account settings category missing for this scope; cannot proceed safely.',
        p_settings_resolution_id := v_provider_account_settings_resolution_id
      );

      RETURN jsonb_build_object(
        'action', 'error',
        'status', 500,
        'headers', jsonb_build_object('content-type', 'application/json'),
        'body', jsonb_build_object('error', 'provider_account_missing')
      );
    END IF;

    v_provider_account_company_id := NULLIF(COALESCE(v_provider_account->>'company_id', ''), '');
    BEGIN
      v_provider_account_auth_config_id := NULLIF(COALESCE(v_provider_account->>'auth_config_id', ''), '')::uuid;
    EXCEPTION
      WHEN others THEN
        v_provider_account_auth_config_id := NULL;
    END;

    IF v_provider_account_require_company_id AND v_provider_account_company_id IS NULL THEN
      RETURN jsonb_build_object(
        'action', 'error',
        'status', 500,
        'headers', jsonb_build_object('content-type', 'application/json'),
        'body', jsonb_build_object('error', 'provider_company_id_missing')
      );
    END IF;

    IF v_provider_account_require_company_id THEN
      v_path_company_id := NULLIF(COALESCE(v_path_params->>'companyId', v_path_params->>'company_id', ''), '');
      IF v_path_company_id IS NOT NULL AND v_path_company_id <> v_provider_account_company_id THEN
        PERFORM public.log_decision(
          p_organization_id := v_org,
          p_decision_category := 'settings_resolution',
          p_resource_type := 'api_gateway_request',
          p_resource_id := v_request_id,
          p_decision_point := 'api_gateway_provider_account_company_id_checked',
          p_decision_outcome := 'mismatch',
          p_performed_by_system := 'api_gateway',
          p_correlation_id := v_corr,
          p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
            'provider_id', v_provider_id,
            'route_id', v_route_id,
            'route_name', v_route_row.route_name,
            'category', v_provider_account_category,
            'expected_company_id', v_provider_account_company_id,
            'path_company_id', v_path_company_id
          )),
          p_decision_reason := 'Inbound path companyId does not match ladder-resolved provider_account.company_id; refusing to dispatch upstream.',
          p_settings_resolution_id := v_provider_account_settings_resolution_id
        );

        RETURN jsonb_build_object(
          'action', 'error',
          'status', 400,
          'headers', jsonb_build_object('content-type', 'application/json'),
          'body', jsonb_build_object('error', 'provider_company_id_mismatch')
        );
      END IF;
    END IF;

    -- Auth config selection safety:
    -- - If a specific auth_config_id is configured for this scope, use it.
    -- - Otherwise only allow fallback when there is exactly ONE provider_auth_configs row for provider+auth_type.
    IF v_auth_mode IS NOT NULL THEN
      IF v_provider_account_auth_config_id IS NOT NULL THEN
        v_auth := jsonb_set(v_auth, '{auth_config_id}', to_jsonb(v_provider_account_auth_config_id), TRUE);
        IF v_provider_account_require_auth_config_id
           AND public.get_provider_auth_credentials(v_provider_account_auth_config_id) IS NULL THEN
          PERFORM public.log_decision(
            p_organization_id := v_org,
            p_decision_category := 'settings_resolution',
            p_resource_type := 'api_gateway_request',
            p_resource_id := v_request_id,
            p_decision_point := 'api_gateway_provider_account_credential_available',
            p_decision_outcome := 'rejected',
            p_performed_by_system := 'api_gateway',
            p_correlation_id := v_corr,
            p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
              'provider_id', v_provider_id,
              'route_id', v_route_id,
              'route_name', v_route_row.route_name,
              'category', v_provider_account_category,
              'auth_config_id', v_provider_account_auth_config_id
            )),
            p_decision_reason := 'Provider account auth_config_id is revoked, expired, or unavailable; refusing provider dispatch.',
            p_settings_resolution_id := v_provider_account_settings_resolution_id
          );

          INSERT INTO public.outbound_calls (
            call_type,
            target_type,
            target_id,
            method,
            url,
            headers,
            body,
            status,
            priority,
            max_retries,
            scheduled_at,
            response_status_code,
            error_message,
            correlation_id,
            context,
            created_at,
            completed_at
          ) VALUES (
            'provider_api',
            'provider',
            v_provider_id,
            v_upstream_method,
            v_url_projection,
            '{}'::jsonb,
            '{}'::jsonb,
            'permanently_failed',
            COALESCE(NULLIF(v_policy->>'priority', '')::INT, 100),
            0,
            v_now,
            424,
            format('provider_auth_config_unavailable (auth_config_id=%s)', v_provider_account_auth_config_id),
            v_corr,
            jsonb_strip_nulls(jsonb_build_object(
              'organization_id', v_org,
              'client_id', v_client,
              'sender_id', v_sender,
              'source_id', v_source.id,
              'api_gateway_request_id', v_request_id,
              'api_gateway_route_id', v_route_id,
              'persistence_policy_snapshot', public.ingress_header_policy_snapshot_v1(v_policy),
              'provider_account_category', v_provider_account_category,
              'provider_account_settings_resolution_id', v_provider_account_settings_resolution_id,
              'auth', jsonb_build_object('auth_config_id', v_provider_account_auth_config_id)
            )),
            v_now,
            v_now
          )
          RETURNING id INTO v_outbound_id;

          UPDATE public.api_gateway_requests
             SET outbound_call_id = v_outbound_id,
                 updated_at = v_now
           WHERE id = v_request_id;

          RETURN jsonb_strip_nulls(jsonb_build_object(
            'action', 'error',
            'status', 424,
            'headers', jsonb_build_object('content-type', 'application/json'),
            'body', jsonb_build_object(
              'error', 'provider_auth_config_unavailable',
              'api_gateway_request_id', v_request_id,
              'correlation_id', v_corr
            ),
            'api_gateway_request_id', v_request_id,
            'outbound_call_id', v_outbound_id,
            'correlation_id', v_corr
          ));
        END IF;
      ELSIF v_provider_account_require_auth_config_id THEN
        SELECT count(*) INTO v_auth_config_count
        FROM public.provider_auth_configs
        WHERE provider_id = v_provider_id
          AND auth_type = v_auth_type
          AND NOT marketplace_explicit_only
          AND (owner_organization_id IS NULL OR owner_organization_id = v_org);

        v_auth_config_count := COALESCE(v_auth_config_count, 0);
        IF v_auth_config_count = 0 THEN
          RETURN jsonb_build_object(
            'action', 'error',
            'status', 500,
            'headers', jsonb_build_object('content-type', 'application/json'),
            'body', jsonb_build_object('error', 'provider_auth_config_missing')
          );
        ELSIF v_auth_config_count > 1 THEN
          RETURN jsonb_build_object(
            'action', 'error',
            'status', 500,
            'headers', jsonb_build_object('content-type', 'application/json'),
            'body', jsonb_build_object('error', 'provider_auth_config_ambiguous')
          );
        END IF;
      END IF;
    END IF;

    PERFORM public.log_decision(
      p_organization_id := v_org,
      p_decision_category := 'settings_resolution',
      p_resource_type := 'api_gateway_request',
      p_resource_id := v_request_id,
      p_decision_point := 'api_gateway_provider_account_resolved',
      p_decision_outcome := 'resolved',
      p_performed_by_system := 'api_gateway',
      p_correlation_id := v_corr,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'provider_id', v_provider_id,
        'route_id', v_route_id,
        'route_name', v_route_row.route_name,
        'category', v_provider_account_category,
        'company_id', v_provider_account_company_id,
        'auth_config_id', v_provider_account_auth_config_id
      )),
      p_decision_reason := 'Provider account settings resolved via ladder.',
      p_settings_resolution_id := v_provider_account_settings_resolution_id
    );
  END IF;

  -- Optional workflow mode branch (route.policy.workflow.enabled):
  -- (moved below, after outbound URL/headers computation, so the workflow gets the same precomputed upstream spec)

  -- Outbound headers:
  -- - Strip internal/gateway auth headers (defense-in-depth).
  -- - Apply row-driven defaults/overrides rendered via render_template().
  v_outbound_headers := public.prepare_ingress_provider_headers_v1(
    COALESCE(v_headers, '{}'::jsonb),
    v_policy
  )
    - 'authorization'
    - 'proxy-authorization'
    - 'x-webhook-token'
    - 'x-internal-edge-token';

  v_header_render_context := jsonb_build_object(
    'path_params', COALESCE(v_path_params, '{}'::jsonb),
    'headers', COALESCE(v_safe_headers, '{}'::jsonb),
    'body', COALESCE(v_safe_body, '{}'::jsonb),
    'source', jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_org,
      'client_id', v_client,
      'sender_id', v_sender,
      'source_id', v_source.id
    )),
    'provider', jsonb_strip_nulls(jsonb_build_object(
      'id', v_provider_id
    )),
    'provider_account', COALESCE(v_provider_account, '{}'::jsonb)
  );

  -- Defaults: set only when missing.
  v_header_defaults := COALESCE(v_policy #> '{headers,defaults}', '{}'::jsonb);
  IF jsonb_typeof(v_header_defaults) = 'object' THEN
    v_header_defaults := public.render_template(v_header_defaults, v_header_render_context);
    IF jsonb_typeof(v_header_defaults) = 'object' THEN
      FOR v_header_entry IN SELECT key, value FROM jsonb_each(v_header_defaults) LOOP
        v_header_name := lower(btrim(v_header_entry.key));
        IF v_header_name IS NULL OR v_header_name = '' THEN
          CONTINUE;
        END IF;

        IF v_header_name IN ('authorization', 'proxy-authorization', 'x-webhook-token', 'x-internal-edge-token') THEN
          CONTINUE;
        END IF;

        v_header_value := btrim(trim(both '"' FROM v_header_entry.value::text));
        IF v_header_value IS NULL OR v_header_value = '' THEN
          CONTINUE;
        END IF;

        IF (v_outbound_headers ? v_header_name) IS FALSE OR btrim(COALESCE(v_outbound_headers->>v_header_name, '')) = '' THEN
          v_outbound_headers := jsonb_set(v_outbound_headers, ARRAY[v_header_name], to_jsonb(v_header_value), TRUE);
        END IF;
      END LOOP;
    END IF;
  END IF;

  -- Overrides: always set (when non-empty).
  v_header_overrides := COALESCE(v_policy #> '{headers,overrides}', '{}'::jsonb);
  IF jsonb_typeof(v_header_overrides) = 'object' THEN
    v_header_overrides := public.render_template(v_header_overrides, v_header_render_context);
    IF jsonb_typeof(v_header_overrides) = 'object' THEN
      FOR v_header_entry IN SELECT key, value FROM jsonb_each(v_header_overrides) LOOP
        v_header_name := lower(btrim(v_header_entry.key));
        IF v_header_name IS NULL OR v_header_name = '' THEN
          CONTINUE;
        END IF;

        IF v_header_name IN ('authorization', 'proxy-authorization', 'x-webhook-token', 'x-internal-edge-token') THEN
          CONTINUE;
        END IF;

        v_header_value := btrim(trim(both '"' FROM v_header_entry.value::text));
        IF v_header_value IS NULL OR v_header_value = '' THEN
          CONTINUE;
        END IF;

        v_outbound_headers := jsonb_set(v_outbound_headers, ARRAY[v_header_name], to_jsonb(v_header_value), TRUE);
      END LOOP;
    END IF;
  END IF;

  -- Optional workflow mode branch (route.policy.workflow.enabled):
  v_workflow := COALESCE(v_policy->'workflow', '{}'::jsonb);
  BEGIN
    v_workflow_enabled := COALESCE((v_workflow->>'enabled')::BOOLEAN, FALSE);
  EXCEPTION
    WHEN others THEN
      v_workflow_enabled := FALSE;
  END;

  v_workflow_template_name := NULLIF(v_workflow->>'template_name', '');

  IF v_workflow_enabled THEN
    IF v_workflow_template_name IS NULL THEN
      RAISE EXCEPTION 'api_gateway workflow enabled but template_name missing for route %', v_route_id;
    END IF;

    SELECT id
    INTO v_workflow_template_id
    FROM public.workflow_templates
    WHERE name = v_workflow_template_name
      AND status = 'active'
      AND public.workflow_template_available_v1(id, v_org, v_client, v_sender)
    ORDER BY updated_at DESC
    LIMIT 1;

    IF v_workflow_template_id IS NULL THEN
      RAISE EXCEPTION 'api_gateway workflow template not found for name=% (route %)', v_workflow_template_name, v_route_id;
    END IF;

    v_workflow_context := jsonb_strip_nulls(
      jsonb_build_object(
        'organization_id', v_org,
        'client_id', v_client,
        'sender_id', v_sender,
        'source_id', v_source.id,
        'correlation_id', v_corr,
        'api_gateway', jsonb_strip_nulls(jsonb_build_object(
          'api_gateway_request_id', v_request_id,
          'route_id', v_route_id,
          'route_name', v_route_row.route_name,
          'path_params', v_path_params,
          'method', v_method,
          'path', v_path,
          'query_string', NULLIF(v_query_projection, ''),
          'persistence_policy_snapshot', public.ingress_header_policy_snapshot_v1(v_policy),
      'request_headers', COALESCE(v_safe_headers, '{}'::jsonb),
          'request_body', COALESCE(v_safe_body, '{}'::jsonb),
          'provider_id', v_provider_id,
          'upstream_method', v_upstream_method,
          'upstream_url', v_url_projection,
          'outbound_headers', COALESCE(v_outbound_headers, '{}'::jsonb),
          'priority', COALESCE(NULLIF(v_policy->>'priority', '')::INT, 100),
          'max_retries', COALESCE(NULLIF(v_policy->>'max_retries', '')::INT, 3),
          'provider_account', COALESCE(v_provider_account, '{}'::jsonb),
          'provider_account_category', v_provider_account_category,
          'provider_account_settings_resolution_id', v_provider_account_settings_resolution_id,
          'auth', v_auth
        ))
      )
    );

    v_workflow_run_id := start_workflow_run(v_workflow_template_id, v_workflow_context);

    UPDATE public.api_gateway_requests
    SET workflow_run_id = v_workflow_run_id,
        updated_at = v_now
    WHERE id = v_request_id;

    PERFORM public.log_decision(
      p_organization_id := v_org,
      p_decision_category := 'settings_resolution',
      p_resource_type := 'api_gateway_request',
      p_resource_id := v_request_id,
      p_decision_point := 'api_gateway_workflow_enqueued',
      p_decision_outcome := 'enqueued',
      p_performed_by_system := 'api_gateway',
      p_correlation_id := v_corr,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'method', v_method,
        'path', v_path,
        'route_id', v_route_id,
        'route_name', v_route_row.route_name,
        'workflow_template_id', v_workflow_template_id,
        'workflow_template_name', v_workflow_template_name,
        'workflow_run_id', v_workflow_run_id
      )),
      p_decision_reason := 'API gateway route resolved and workflow started (workflow mode).',
      p_settings_resolution_id := v_settings_resolution_id
    );

    RETURN jsonb_strip_nulls(jsonb_build_object(
      'action', 'accepted_async',
      'status', COALESCE(NULLIF(v_delivery->>'status_code', '')::INT, 202),
      'headers', COALESCE(v_delivery->'headers', jsonb_build_object('content-type', 'application/json')),
      'body', COALESCE(
        v_delivery->'body',
        jsonb_build_object(
          'status', 'accepted_async',
          'correlation_id', v_corr,
          'workflow_run_id', v_workflow_run_id,
          'api_gateway_request_id', v_request_id
        )
      ),
      'api_gateway_request_id', v_request_id,
      'workflow_run_id', v_workflow_run_id,
      'correlation_id', v_corr
    ));
  END IF;

  INSERT INTO public.outbound_calls (
    call_type,
    target_type,
    target_id,
    method,
    url,
    headers,
    body,
    status,
    priority,
    max_retries,
    scheduled_at,
    correlation_id,
    context,
    created_at
  ) VALUES (
    'provider_api',
    'provider',
    v_provider_id,
    v_upstream_method,
    v_url,
    COALESCE(v_outbound_headers, '{}'::jsonb),
    COALESCE(v_safe_body, '{}'::jsonb),
    'pending_edge',
    COALESCE(NULLIF(v_policy->>'priority', '')::INT, 100),
    COALESCE(NULLIF(v_policy->>'max_retries', '')::INT, 3),
    v_now,
    v_corr,
    jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_org,
      'client_id', v_client,
      'sender_id', v_sender,
      'source_id', v_source.id,
      'api_gateway_request_id', v_request_id,
      'api_gateway_route_id', v_route_id,
      'persistence_policy_snapshot', public.ingress_header_policy_snapshot_v1(v_policy),
      'api_gateway_route_name', v_route_row.route_name,
      'api_gateway_path_params', v_path_params,
      'provider_account_category', v_provider_account_category,
      'provider_account_settings_resolution_id', v_provider_account_settings_resolution_id,
      'auth', v_auth
    )),
    v_now
  )
  RETURNING id INTO v_outbound_id;

  UPDATE public.api_gateway_requests
  SET outbound_call_id = v_outbound_id,
      updated_at = v_now
  WHERE id = v_request_id;

  PERFORM public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'settings_resolution',
    p_resource_type := 'api_gateway_request',
    p_resource_id := v_request_id,
    p_decision_point := 'api_gateway_route_resolved',
    p_decision_outcome := 'resolved',
    p_performed_by_system := 'api_gateway',
    p_correlation_id := v_corr,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'method', v_method,
      'path', v_path,
      'route_id', v_route_id,
      'route_name', v_route_row.route_name,
      'provider_id', v_provider_id,
      'outbound_call_id', v_outbound_id
    )),
    p_decision_reason := 'API gateway route resolved and outbound call enqueued.',
    p_settings_resolution_id := v_settings_resolution_id
  );

  IF v_delivery_mode = 'accepted_async' THEN
    RETURN jsonb_strip_nulls(jsonb_build_object(
      'action', 'accepted_async',
      'status', COALESCE(NULLIF(v_delivery->>'status_code', '')::INT, 202),
      'headers', COALESCE(v_delivery->'headers', jsonb_build_object('content-type', 'application/json')),
      'body', COALESCE(v_delivery->'body', jsonb_build_object('status', 'accepted_async', 'correlation_id', v_corr)),
      'api_gateway_request_id', v_request_id,
      'outbound_call_id', v_outbound_id,
      'correlation_id', v_corr
    ));
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'action', 'proxy',
    'status', 200,
    'api_gateway_request_id', v_request_id,
    'outbound_call_id', v_outbound_id,
    'timeout_seconds', v_timeout_seconds,
    'correlation_id', v_corr
  ));
END;
$function$;

REVOKE ALL ON FUNCTION public.workflow_intake_api_gateway_base_v1(text, text, text, text, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.workflow_intake_api_gateway_v1(p_token text, p_method text, p_path text, p_query_string text DEFAULT NULL::text, p_headers jsonb DEFAULT '{}'::jsonb, p_body jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_source RECORD;
  v_route_resolution JSONB;
  v_route public.api_routes%ROWTYPE;
  v_route_intent TEXT;
  v_source_binding_ok BOOLEAN;
  v_mapping JSONB;
  v_mapped_body JSONB;
  v_original_safe_body JSONB;
  v_result JSONB;
  v_request_id UUID;
  v_outbound_id UUID;
  v_workflow_run_id UUID;
  v_mapping_lineage JSONB;
  v_settings_resolution_id UUID;
  v_auth_fields JSONB;
  v_correlation_id UUID;
  v_rate_limited JSONB;
BEGIN
  IF p_token IS NULL OR btrim(p_token) = '' THEN
    RETURN jsonb_build_object('action', 'error', 'status', 401, 'body', jsonb_build_object('error', 'missing_token'));
  END IF;

  SELECT token_source.*
  INTO v_source
  FROM public.get_webhook_source_by_token(p_token) token_source
  LIMIT 1;

  IF v_source.id IS NULL OR COALESCE(v_source.enabled, FALSE) IS FALSE THEN
    RETURN jsonb_build_object('action', 'error', 'status', 401, 'body', jsonb_build_object('error', 'invalid_token'));
  END IF;

  -- Limit before any other write, so a rejected request leaves no log rows.
  v_correlation_id := COALESCE(
    public.mapping_studio_try_uuid_v1(
      COALESCE(NULLIF(p_headers->>'x-correlation-id', ''), NULLIF(p_headers->>'x-request-id', ''))
    ),
    public.current_correlation_id(),
    gen_random_uuid()
  );
  v_rate_limited := public.consume_webhook_source_rate_limit_v1(
    v_source.id,
    'api_gateway_intake',
    'api_gateway',
    v_correlation_id,
    jsonb_build_object('method', upper(COALESCE(p_method, '')), 'path', public.normalize_api_path(p_path))
  );
  IF v_rate_limited IS NOT NULL THEN
    RETURN v_rate_limited || jsonb_build_object('action', 'error', 'correlation_id', v_correlation_id);
  END IF;

  v_route_resolution := public.resolve_api_route_v1(
    upper(COALESCE(p_method, '')),
    public.normalize_api_path(p_path),
    v_source.organization_id,
    v_source.client_id,
    v_source.sender_id,
    v_source.id
  );
  IF COALESCE((v_route_resolution->>'found')::BOOLEAN, FALSE) IS FALSE THEN
    RETURN public.workflow_intake_api_gateway_base_v1(
      p_token, p_method, p_path, p_query_string, p_headers, p_body
    );
  END IF;

  v_settings_resolution_id := public.mapping_studio_try_uuid_v1(
    v_route_resolution->>'settings_resolution_id'
  );
  SELECT * INTO v_route
  FROM public.api_routes
  WHERE id = public.mapping_studio_try_uuid_v1(v_route_resolution->>'route_id');

  IF v_route.id IS NULL THEN
    RETURN public.workflow_intake_api_gateway_base_v1(
      p_token, p_method, p_path, p_query_string, p_headers, p_body
    );
  END IF;

  v_route_intent := public.api_gateway_route_canonical_intent_v1(COALESCE(v_route.policy, '{}'::jsonb));
  IF v_route_intent IN ('shipment.create', 'shipment.update', 'shipment.delete', 'shipment.reschedule')
     OR v_route_intent LIKE 'update.%' THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.senders s
      JOIN public.clients c ON c.id = s.client_id
      WHERE s.id = v_source.sender_id
        AND c.id = v_source.client_id
        AND c.organization_id = v_source.organization_id
        AND COALESCE(s.status, 'active') = 'active'
        AND COALESCE(c.status, 'active') = 'active'
    ) INTO v_source_binding_ok;

    IF COALESCE(v_source_binding_ok, FALSE) IS FALSE THEN
      RETURN public.api_gateway_reject_before_dispatch_v1(
        v_source.organization_id,
        v_source.client_id,
        v_source.sender_id,
        v_source.id,
        0, -- already counted above
        v_route,
        v_settings_resolution_id,
        p_method,
        public.normalize_api_path(p_path),
        p_query_string,
        p_headers,
        p_body,
        400,
        'api_gateway_source_missing_sender_client',
        'api_gateway_source_sender_client_checked',
        jsonb_strip_nulls(jsonb_build_object(
          'method', upper(COALESCE(p_method, '')),
          'path', public.normalize_api_path(p_path),
          'route_id', v_route.id,
          'route_name', v_route.route_name,
          'canonical_intent', v_route_intent,
          'source_id', v_source.id,
          'sender_id', v_source.sender_id,
          'client_id', v_source.client_id
        )),
        'API Gateway shipment mutation source must be bound to an active sender/client before dispatch.'
      );
    END IF;
  END IF;

  v_mapping := public.api_gateway_apply_request_mapping_v1(
    v_route,
    v_source.organization_id,
    v_source.client_id,
    v_source.sender_id,
    v_source.id,
    p_body
  );
  IF COALESCE((v_mapping->>'ok')::BOOLEAN, FALSE) IS FALSE THEN
    RETURN public.api_gateway_reject_before_dispatch_v1(
      v_source.organization_id,
      v_source.client_id,
      v_source.sender_id,
      v_source.id,
      0, -- already counted above
      v_route,
      v_settings_resolution_id,
      p_method,
      public.normalize_api_path(p_path),
      p_query_string,
      p_headers,
      p_body,
      422,
      COALESCE(v_mapping->>'error', 'api_gateway_request_mapping_failed'),
      'api_gateway_request_mapping',
      jsonb_strip_nulls(jsonb_build_object(
        'route_id', v_route.id,
        'route_name', v_route.route_name,
        'mapping', COALESCE(v_mapping->'mapping', '{}'::jsonb),
        'error', v_mapping->>'error'
      )),
      'API Gateway request mapping failed closed before provider dispatch.'
    );
  END IF;

  IF COALESCE((v_mapping->>'mapped')::BOOLEAN, FALSE) IS FALSE THEN
    RETURN public.workflow_intake_api_gateway_base_v1(
      p_token, p_method, p_path, p_query_string, p_headers, p_body
    );
  END IF;

  v_mapped_body := COALESCE(v_mapping->'payload', '{}'::jsonb);
  v_result := public.workflow_intake_api_gateway_base_v1(
    p_token, p_method, p_path, p_query_string, p_headers, v_mapped_body
  );

  v_request_id := public.mapping_studio_try_uuid_v1(v_result->>'api_gateway_request_id');
  IF v_request_id IS NULL THEN
    RETURN v_result;
  END IF;

  v_original_safe_body := COALESCE(p_body, '{}'::jsonb);
  v_auth_fields := COALESCE(v_route.policy #> '{auth,fields}', '{}'::jsonb);
  IF COALESCE(v_route.policy #>> '{auth,mode}', '') = 'body_fields'
     AND jsonb_typeof(v_original_safe_body) = 'object'
     AND jsonb_typeof(v_auth_fields) = 'object' THEN
    SELECT COALESCE(jsonb_object_agg(entry.key, entry.value), '{}'::jsonb)
    INTO v_original_safe_body
    FROM jsonb_each(v_original_safe_body) entry
    WHERE entry.key NOT IN (SELECT key FROM jsonb_each_text(v_auth_fields));
  END IF;
  v_original_safe_body := public.redact_sensitive_json(v_original_safe_body);
  v_mapping_lineage := COALESCE(v_mapping->'mapping', '{}'::jsonb);
  UPDATE public.api_gateway_requests
  SET request_body = v_original_safe_body,
      updated_at = now()
  WHERE id = v_request_id;

  PERFORM public.log_decision(
    p_organization_id := v_source.organization_id,
    p_decision_category := 'transformation',
    p_resource_type := 'api_gateway_request',
    p_resource_id := v_request_id,
    p_decision_point := 'api_gateway_request_mapping',
    p_decision_outcome := 'applied',
    p_performed_by_system := 'api_gateway',
    p_correlation_id := public.mapping_studio_try_uuid_v1(v_result->>'correlation_id'),
    p_decision_inputs := jsonb_build_object(
      'route_id', v_route.id,
      'route_name', v_route.route_name,
      'mapping', v_mapping_lineage
    ),
    p_decision_reason := 'API Gateway request mapping applied before workflow/provider dispatch.',
    p_settings_resolution_id := v_settings_resolution_id
  );

  v_outbound_id := public.mapping_studio_try_uuid_v1(v_result->>'outbound_call_id');
  IF v_outbound_id IS NOT NULL THEN
    UPDATE public.outbound_calls
    SET context = public.deep_merge_jsonb(
          COALESCE(context, '{}'::jsonb),
          jsonb_build_object(
            'api_gateway_request_mapping', v_mapping_lineage,
            'api_gateway_request_mapping_applied', TRUE
          )
        )
    WHERE id = v_outbound_id;
  END IF;

  v_workflow_run_id := public.mapping_studio_try_uuid_v1(v_result->>'workflow_run_id');
  IF v_workflow_run_id IS NOT NULL THEN
    UPDATE public.workflow_runs
    SET context = public.deep_merge_jsonb(
          COALESCE(context, '{}'::jsonb),
          jsonb_build_object(
            'payload', public.redact_sensitive_json(v_mapped_body),
            'transformed_payload', public.redact_sensitive_json(v_mapped_body),
            'api_gateway', jsonb_build_object(
              'api_gateway_request_mapping', v_mapping_lineage,
              'api_gateway_request_mapping_applied', TRUE
            )
          )
        ),
        updated_at = now()
    WHERE id = v_workflow_run_id;
  END IF;

  RETURN v_result;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.workflow_intake_api_gateway_v1(text, text, text, text, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_intake_api_gateway_v1(text, text, text, text, jsonb, jsonb)
  TO edge_api_gateway_role, service_role;

COMMIT;
