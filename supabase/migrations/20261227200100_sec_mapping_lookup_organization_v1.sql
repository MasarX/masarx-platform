-- A webhook or a workflow step uses a mapping only when it is shared or belongs to its own organization.
--
-- Four readers took the id of a mapping from settings and did not ask whose it is. They now follow the rule that the API
-- gateway and the webhook rules already use. A mapping of another organization counts as not found:
--   * workflow_intake_webhook_core_v1 answers with the default acknowledgement;
--   * render_http_response_v1 answers with the default response;
--   * context_extract_from_mapping_v1 fails the step, as for an unknown id;
--   * execute_address_intake_v1 creates no address, as for an unknown id. It treats a webhook of another organization
--     the same way.
--
-- Bodies start from the live definitions. No signature, data or grant changes, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.workflow_intake_webhook_core_v1(p_token text, p_headers jsonb, p_raw_body text, p_payload jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_headers JSONB := normalize_headers(COALESCE(p_headers, '{}'::jsonb));
  v_persisted_headers JSONB := '{}'::jsonb;
  v_payload JSONB := COALESCE(p_payload, NULL);
  v_source RECORD;
  v_policy RECORD;
  v_policy_body JSONB;
  v_mapping JSONB;
  v_validation JSONB := '{}'::jsonb;
  v_hmac_config JSONB;
  v_idempotency_config JSONB;
  v_idempotency_required BOOLEAN := TRUE;
  v_idempotency_key TEXT;
  v_existing_ack RECORD;
  v_conflicting_inbox_id UUID;
  v_webhook_id UUID := gen_random_uuid();
  v_correlation_id UUID := gen_random_uuid();
  v_processing_status TEXT := 'in_progress';
  v_ack_mode TEXT := 'accepted_async';
  v_ack_status INT := 202;
  v_bad_status INT := 400;
  v_ack_headers JSONB := '{}'::jsonb;
  v_ack_body JSONB;
  v_ack_outcome TEXT := 'ack_sent';
  v_ack_reason TEXT := NULL;
  v_organization_id UUID;
  v_policy_scope_type TEXT;
  v_policy_scope_id UUID;
  v_policy_settings_id UUID;
  v_policy_version INT;
  v_context_patch JSONB := '{}'::jsonb;
  v_template_id UUID;
  v_entry_template_id UUID;
  v_followup_run_id UUID;
  v_workflow_run_id UUID;
  v_payload_for_db JSONB := '{}'::jsonb;
  v_raw_body_json JSONB;
  v_started TIMESTAMPTZ := clock_timestamp();
  v_processing_ms INT := 0;
  v_decision_point TEXT;
  v_planned_shipment_id UUID;
  v_planned_tracking TEXT;
  v_tracking_policy JSONB;
  v_tracking_scope_type TEXT;
  v_tracking_scope_id UUID;
  v_response_outcome TEXT;
  v_intake_settings JSONB;
  v_defaults JSONB;
  v_event_type TEXT;
  v_raw_intent TEXT;
  v_canonical_intent TEXT;
  v_should_plan BOOLEAN := FALSE;
  v_intent_resolution JSONB := '{}'::jsonb;
  v_auth_rejection_logging JSONB;
  v_rate_limited JSONB;
  v_signed_content_key TEXT;
  v_signed_content_expires_at TIMESTAMPTZ;
BEGIN
  IF v_payload IS NULL AND p_raw_body IS NOT NULL THEN
    BEGIN
      v_raw_body_json := p_raw_body::jsonb;
      v_payload := v_raw_body_json;
    EXCEPTION
      WHEN others THEN
        v_payload := NULL;
    END;
  END IF;

  IF v_payload IS NULL THEN
    v_payload := '{}'::jsonb;
  END IF;

  IF p_token IS NULL OR btrim(p_token) = '' THEN
    RETURN jsonb_build_object(
      'correlation_id', v_correlation_id,
      'status', 401,
      'headers', jsonb_build_object('content-type', 'application/json'),
      'body', jsonb_build_object('error', 'Missing Authorization bearer token'),
      'ack_outcome', 'ack_failed',
      'response_outcome', 'response_failed',
      'response_mode', 'accepted_async'
    );
  END IF;

  SELECT * INTO v_source
  FROM get_webhook_source_by_token(p_token)
  LIMIT 1;

  IF v_source.id IS NULL OR v_source.enabled IS NOT TRUE THEN
    v_auth_rejection_logging := public.record_webhook_token_rejection_bounded_v1(
      p_token, v_source.id, v_correlation_id
    );
    RETURN jsonb_build_object(
      'correlation_id', v_correlation_id,
      'auth_rejection_logging', jsonb_strip_nulls(jsonb_build_object(
        'status', v_auth_rejection_logging->>'status',
        'reason', v_auth_rejection_logging->>'reason'
      )),
      'status', 401,
      'headers', jsonb_build_object('content-type', 'application/json'),
      'body', jsonb_build_object('error', 'Unauthorized webhook source'),
      'ack_outcome', 'ack_failed',
      'response_outcome', 'response_failed',
      'response_mode', 'accepted_async'
    );
  END IF;

  v_organization_id := v_source.organization_id;

  v_rate_limited := public.consume_webhook_source_rate_limit_v1(
    v_source.id, 'workflow_intake_ack', 'workflow_intake_webhook', v_correlation_id
  );
  IF v_rate_limited IS NOT NULL THEN
    RETURN v_rate_limited || jsonb_build_object(
      'correlation_id', v_correlation_id,
      'ack_outcome', 'ack_failed',
      'response_outcome', 'response_failed',
      'response_mode', 'accepted_async',
      'response_reason', 'rate_limited'
    );
  END IF;

  SELECT * INTO v_policy
  FROM resolve_webhook_ingest_policy(p_webhook_source_id := v_source.id)
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'correlation_id', v_correlation_id,
      'status', 500,
      'headers', jsonb_build_object('content-type', 'application/json'),
      'body', jsonb_build_object('error', 'Webhook ingest policy not configured'),
      'ack_outcome', 'ack_failed',
      'response_outcome', 'response_failed',
      'response_mode', 'accepted_async'
    );
  END IF;

  v_policy_body := COALESCE(v_policy.policy, '{}'::jsonb);
  v_policy_scope_type := v_policy.scope_type;
  v_policy_scope_id := v_policy.scope_id;
  v_policy_settings_id := v_policy.settings_id;
  v_policy_version := v_policy.policy_version;
  v_decision_point := COALESCE(v_policy_body#>>'{logging,decision_point}', 'workflow_intake_ack');

  v_intake_settings := resolve_settings('webhook_intake', 'tenant', v_organization_id);
  IF v_intake_settings IS NULL THEN
    v_intake_settings := resolve_settings('webhook_intake', 'global', NULL);
  END IF;
  v_defaults := COALESCE(v_intake_settings->'defaults', '{}'::jsonb);
  v_entry_template_id := NULLIF(v_intake_settings->>'entry_template_id', '')::UUID;
  IF v_entry_template_id IS NULL
     OR NOT public.workflow_template_available_v1(
       v_entry_template_id, v_organization_id, v_source.client_id, v_source.sender_id) THEN
    -- Source token/enabled and policy admission have already passed.
    RETURN jsonb_build_object(
      'correlation_id', v_correlation_id,
      'status', COALESCE(NULLIF(v_defaults->>'error_status', '')::INT, 500),
      'headers', jsonb_build_object('content-type', 'application/json'),
      'body', jsonb_build_object('error', 'Webhook intake entry template is not configured'),
      'ack_outcome', 'ack_failed',
      'response_outcome', 'response_failed',
      'response_mode', 'accepted_async',
      'response_reason', 'missing_entry_template'
    );
  END IF;

  v_ack_mode := COALESCE(v_policy_body->'ack'->>'mode', 'accepted_async');
  v_ack_status := COALESCE(
    (CASE WHEN v_ack_mode = 'accepted_async' THEN v_defaults->>'accepted_async_status' ELSE v_defaults->>'synchronous_success_status' END)::INT,
    CASE WHEN v_ack_mode = 'accepted_async' THEN 202 ELSE 200 END
  );
  v_bad_status := COALESCE((v_defaults->>'bad_request_status')::INT, 400);

  v_hmac_config := v_policy_body->'validation'->'hmac';
  IF v_hmac_config ? 'enabled' AND v_hmac_config->>'enabled' = 'true' THEN
    DECLARE
      v_algorithm TEXT := upper(COALESCE(v_hmac_config->>'algorithm', 'HMAC-SHA256'));
      v_signature_header TEXT := lower(COALESCE(v_hmac_config->>'header', 'x-signature'));
      v_signature_encoding TEXT := lower(COALESCE(v_hmac_config->>'signature_encoding', 'hex'));
      v_provided_signature TEXT := v_headers->>v_signature_header;
      v_auth_config_id UUID := NULLIF(v_hmac_config->>'auth_config_id', '')::UUID;
      v_timestamp_header TEXT := lower(NULLIF(btrim(v_hmac_config->>'timestamp_header'), ''));
      v_timestamp TEXT := v_headers->>v_timestamp_header;
      v_tolerance_seconds INTEGER := COALESCE((v_hmac_config->>'tolerance_seconds')::INTEGER, 300);
      v_signed_at TIMESTAMPTZ;
      v_signed_content TEXT := COALESCE(p_raw_body, '');
      v_secret TEXT;
      v_computed BYTEA;
      v_expected TEXT;
    BEGIN
      IF v_provided_signature IS NULL THEN
        v_validation := v_validation || jsonb_build_object('hmac', jsonb_build_object('status', 'failed', 'message', format('Missing signature header %s', v_signature_header)));
        v_ack_outcome := 'ack_failed';
        v_ack_reason := format('Missing signature header %s', v_signature_header);
        v_ack_status := GREATEST(v_ack_status, v_bad_status);
      ELSIF v_auth_config_id IS NULL THEN
        v_validation := v_validation || jsonb_build_object('hmac', jsonb_build_object('status', 'failed', 'message', 'Missing auth_config reference for HMAC validation'));
        v_ack_outcome := 'ack_failed';
        v_ack_reason := 'Missing auth_config reference for HMAC validation';
        v_ack_status := GREATEST(v_ack_status, v_bad_status);
      ELSIF v_timestamp_header IS NOT NULL AND v_timestamp IS NULL THEN
        v_validation := v_validation || jsonb_build_object('hmac', jsonb_build_object('status', 'failed', 'message', format('Missing timestamp header %s', v_timestamp_header)));
        v_ack_outcome := 'ack_failed';
        v_ack_reason := format('Missing timestamp header %s', v_timestamp_header);
        v_ack_status := GREATEST(v_ack_status, v_bad_status);
      ELSIF v_timestamp_header IS NOT NULL AND v_timestamp !~ '^([0-9]{10}|[0-9]{13})$' THEN
        v_validation := v_validation || jsonb_build_object('hmac', jsonb_build_object('status', 'failed', 'message', format('Invalid timestamp header %s', v_timestamp_header)));
        v_ack_outcome := 'ack_failed';
        v_ack_reason := format('Invalid timestamp header %s', v_timestamp_header);
        v_ack_status := GREATEST(v_ack_status, v_bad_status);
      ELSE
        IF v_timestamp_header IS NOT NULL THEN
          -- Unix seconds or milliseconds. The sender signs "<timestamp>.<raw body>".
          v_signed_at := to_timestamp(v_timestamp::NUMERIC / CASE WHEN length(v_timestamp) = 13 THEN 1000 ELSE 1 END);
          v_signed_content := v_timestamp || '.' || v_signed_content;
        END IF;
        SELECT COALESCE(credentials->>'signing_secret', credentials->>'secret', credentials->>'api_key')
          INTO v_secret
          FROM public.get_provider_auth_credentials(v_auth_config_id) AS resolved(credentials);
        IF v_secret IS NULL THEN
          v_validation := v_validation || jsonb_build_object('hmac', jsonb_build_object('status', 'failed', 'message', 'Signing secret missing in provider_auth_configs.credentials'));
          v_ack_outcome := 'ack_failed';
          v_ack_reason := 'Signing secret missing';
          v_ack_status := GREATEST(v_ack_status, v_bad_status);
        ELSE
          v_computed := hmac(convert_to(v_signed_content, 'UTF8'), convert_to(v_secret, 'UTF8'), CASE WHEN v_algorithm = 'HMAC-SHA512' THEN 'sha512' ELSE 'sha256' END);
          IF v_signature_encoding = 'base64' THEN
            v_expected := replace(encode(v_computed, 'base64'), E'\n', '');
          ELSE
            v_expected := encode(v_computed, 'hex');
          END IF;
          IF v_expected <> v_provided_signature THEN
            v_validation := v_validation || jsonb_build_object('hmac', jsonb_build_object('status', 'failed', 'message', 'HMAC signature mismatch'));
            v_ack_outcome := 'ack_failed';
            v_ack_reason := 'HMAC signature mismatch';
            v_ack_status := GREATEST(v_ack_status, v_bad_status);
          ELSIF abs(extract(epoch FROM clock_timestamp() - v_signed_at)) > v_tolerance_seconds THEN
            v_validation := v_validation || jsonb_build_object('hmac', jsonb_build_object('status', 'failed', 'message', 'HMAC timestamp outside tolerance'));
            v_ack_outcome := 'ack_failed';
            v_ack_reason := 'HMAC timestamp outside tolerance';
            v_ack_status := GREATEST(v_ack_status, v_bad_status);
          ELSE
            v_validation := v_validation || jsonb_build_object('hmac', jsonb_build_object('status', 'passed'));
            IF v_signed_at IS NOT NULL THEN
              v_signed_content_key := 'hmac:' || encode(digest(convert_to(v_signed_content, 'UTF8'), 'sha256'), 'hex');
              v_signed_content_expires_at := v_signed_at + make_interval(secs => v_tolerance_seconds + 1);
            END IF;
          END IF;
        END IF;
      END IF;
    END;
  END IF;

  IF v_validation ? 'hmac' THEN
    v_validation := jsonb_set(v_validation, '{hmac,provided_signature_present}',
      to_jsonb(v_headers->>lower(COALESCE(v_hmac_config->>'header', 'x-signature')) IS NOT NULL));
  END IF;

  IF v_ack_outcome <> 'ack_failed' THEN
    v_event_type := COALESCE(
      NULLIF(v_payload#>>'{event,type}', ''),
      NULLIF(v_payload#>>'{event,kind}', ''),
      NULLIF(v_payload->>'type', '')
    );
    v_raw_intent := NULLIF(v_policy_body#>>'{workflow,intent}', '');
    v_intent_resolution := public.resolve_webhook_shipment_intent_v1(v_payload, v_raw_intent, v_event_type);

    v_validation := v_validation || jsonb_build_object(
      'intent', jsonb_strip_nulls(jsonb_build_object(
        'raw', v_raw_intent,
        'received_event_type', v_event_type,
        'canonical', NULLIF(v_intent_resolution->>'canonical_intent', ''),
        'resolution_status', NULLIF(v_intent_resolution->>'status', ''),
        'reason', NULLIF(v_intent_resolution->>'reason', ''),
        'matched_signals', COALESCE(v_intent_resolution->'matched_signals', '[]'::jsonb)
      ))
    );

    IF COALESCE(v_intent_resolution->>'status', '') = 'ambiguous' THEN
      RETURN jsonb_build_object(
        'correlation_id', v_correlation_id,
        'status', v_bad_status,
        'headers', jsonb_build_object('content-type', 'application/json'),
        'body', jsonb_strip_nulls(jsonb_build_object(
          'error', COALESCE(v_intent_resolution->>'error', 'shipment_update_payload_ambiguous'),
          'event_type', COALESCE(v_event_type, 'shipment.updated'),
          'matched_signals', COALESCE(v_intent_resolution->'matched_signals', '[]'::jsonb)
        )),
        'ack_outcome', 'ack_failed',
        'response_outcome', 'response_failed',
        'response_mode', v_ack_mode,
        'response_reason', COALESCE(v_intent_resolution->>'error', 'shipment_update_payload_ambiguous'),
        'canonical_intent', NULL
      );
    END IF;

    v_canonical_intent := NULLIF(v_intent_resolution->>'canonical_intent', '');
    IF v_canonical_intent IS NULL OR btrim(v_canonical_intent) = '' THEN
      v_canonical_intent := 'shipment.create';
    END IF;
    v_event_type := COALESCE(NULLIF(v_intent_resolution->>'event_type', ''), v_event_type, v_canonical_intent);
    v_payload_for_db := COALESCE(v_intent_resolution->'transformed_payload', v_payload, '{}'::jsonb);
    v_policy_body := jsonb_set(v_policy_body, '{workflow,intent}', to_jsonb(v_canonical_intent), TRUE);
    v_should_plan := public.should_reserve_identifiers_for_shipment_intent_v1(v_canonical_intent, v_policy_body);
  END IF;

  -- Shipment creation requires server-owned sender/client lineage before delivery admission.
  IF v_ack_outcome <> 'ack_failed' AND v_canonical_intent = 'shipment.create'
     AND NOT EXISTS (
       SELECT 1
       FROM public.senders s
       JOIN public.clients c ON c.id = s.client_id
       WHERE s.id = v_source.sender_id
         AND c.id = v_source.client_id
         AND c.organization_id = v_source.organization_id
         AND COALESCE(s.status, 'active') = 'active'
         AND COALESCE(c.status, 'active') = 'active'
     ) THEN
    v_ack_outcome := 'ack_failed';
    v_ack_reason := 'webhook_source_missing_sender_client';
    v_should_plan := FALSE;
    v_validation := v_validation || jsonb_build_object(
      'source_binding', jsonb_build_object('status', 'failed',
        'reason', v_ack_reason, 'canonical_intent', v_canonical_intent)
    );
  END IF;

  IF v_ack_outcome <> 'ack_failed' THEN
    v_idempotency_config := COALESCE(
      v_policy_body->'validation'->'idempotency',
      jsonb_build_object('header', 'Idempotency-Key', 'body_path', 'event.id', 'required', TRUE)
    );
    v_idempotency_required := COALESCE((v_idempotency_config->>'required')::BOOLEAN, TRUE);
    v_idempotency_key := NULLIF(v_headers->>lower(COALESCE(v_idempotency_config->>'header', 'Idempotency-Key')), '');
    IF v_idempotency_key IS NULL THEN
      v_idempotency_key := NULLIF((jsonb_resolve_path(v_payload, COALESCE(v_idempotency_config->>'body_path', 'event.id')))::TEXT, '');
    END IF;
    IF v_idempotency_key IS NOT NULL THEN
      v_idempotency_key := NULLIF(btrim(v_idempotency_key, '" '), '');
    END IF;

    v_validation := v_validation || jsonb_build_object(
      'idempotency', jsonb_build_object(
        'status', CASE
          WHEN v_idempotency_key IS NULL AND v_idempotency_required THEN 'failed'
          WHEN v_idempotency_key IS NULL THEN 'skipped'
          ELSE 'passed'
        END,
        'key', v_idempotency_key
      )
    );

    IF v_idempotency_key IS NULL AND v_idempotency_required THEN
      RETURN jsonb_build_object(
        'correlation_id', v_correlation_id,
        'status', v_bad_status,
        'headers', jsonb_build_object('content-type', 'application/json'),
        'body', jsonb_build_object('error', 'Missing required idempotency key'),
        'ack_outcome', 'ack_failed',
        'response_outcome', 'response_failed',
        'response_mode', v_ack_mode,
        'response_reason', 'missing_required_idempotency_key'
      );
    END IF;
  END IF;

  v_persisted_headers := public.redact_webhook_persisted_headers_v1(
    v_headers,
    v_policy_body
  );

  LOOP
    IF v_ack_outcome <> 'ack_failed' AND v_idempotency_key IS NOT NULL THEN
      SELECT ah.webhook_inbox_id,
             ah.ack_status_code AS status_code,
             ah.ack_headers,
             ah.ack_body,
             ah.ack_outcome,
             ah.ack_reason,
             ah.ack_sent_at,
             wi.correlation_id
      INTO v_existing_ack
      FROM public.webhook_ack_history ah
      JOIN public.webhook_inbox wi
        ON wi.id = ah.webhook_inbox_id
       AND wi.webhook_source_id = v_source.id
      WHERE ah.webhook_source_id = v_source.id
        AND CASE WHEN v_conflicting_inbox_id IS NULL THEN ah.idempotency_key = v_idempotency_key
                 ELSE wi.id = v_conflicting_inbox_id AND ah.organization_id = v_organization_id
            END
      ORDER BY CASE WHEN v_conflicting_inbox_id IS NOT NULL THEN ah.ack_sent_at END ASC,
               ah.ack_sent_at DESC
      LIMIT 1;

      IF v_existing_ack.ack_outcome IS NOT NULL THEN
        v_webhook_id := v_existing_ack.webhook_inbox_id;
        -- Replay belongs to the source-scoped inbox, never the new HTTP request.
        v_correlation_id := v_existing_ack.correlation_id;
        PERFORM set_config('request.correlation_id', v_correlation_id::TEXT, TRUE);
        v_response_outcome := CASE
          WHEN v_existing_ack.ack_outcome = 'ack_failed' THEN 'response_failed'
          ELSE 'response_replayed'
        END;

        PERFORM log_decision(
          p_organization_id := v_organization_id,
          p_decision_category := 'http_response_emitted',
          p_resource_type := 'webhook_inbox',
          p_resource_id := v_webhook_id,
          p_decision_point := v_decision_point,
          p_decision_outcome := v_response_outcome,
          p_performed_by_system := 'workflow_intake_webhook',
          p_correlation_id := v_correlation_id,
          p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
            'replayed', TRUE,
            'mode', v_ack_mode,
            'status', COALESCE(v_existing_ack.status_code, v_ack_status),
            'headers', COALESCE(v_existing_ack.ack_headers, '{}'::jsonb),
            'body', COALESCE(v_existing_ack.ack_body, jsonb_build_object()),
            'validation_results', COALESCE(v_validation, '{}'::jsonb),
            'idempotency_key', v_idempotency_key,
            'canonical_intent', v_canonical_intent
          )),
          p_decision_reason := v_existing_ack.ack_reason
        );

        RETURN jsonb_build_object(
          'correlation_id', v_correlation_id,
          'status', COALESCE(v_existing_ack.status_code, v_ack_status),
          -- Redacted history is a scalar. The receiver expects a header object.
          'headers', CASE
            WHEN jsonb_typeof(v_existing_ack.ack_headers) = 'object' THEN v_existing_ack.ack_headers
            ELSE jsonb_build_object('content-type', 'application/json')
          END,
          'body', COALESCE(v_existing_ack.ack_body, jsonb_build_object()),
          'ack_outcome', 'ack_replayed',
          'response_outcome', v_response_outcome,
          'response_mode', v_ack_mode,
          'response_reason', v_existing_ack.ack_reason,
          'webhook_id', v_webhook_id,
          'workflow_run_id', NULL,
          'followup_workflow_run_id', NULL,
          'canonical_intent', v_canonical_intent
        );
      END IF;
    END IF;

    IF v_conflicting_inbox_id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'correlation_id', v_correlation_id,
        'status', 409,
        'headers', jsonb_build_object('content-type', 'application/json'),
        'body', jsonb_build_object('error', 'Stored webhook acknowledgement is unavailable'),
        'ack_outcome', 'ack_failed',
        'response_outcome', 'response_failed',
        'response_mode', v_ack_mode,
        'response_reason', 'webhook_ack_unavailable'
      );
    END IF;

    DECLARE
      v_conflict_schema TEXT;
      v_conflict_table TEXT;
      v_conflict_constraint TEXT;
    BEGIN
      -- The idempotency key is not signed. While the timestamp is still valid, the
      -- same signed content under another key is a replay, not a new delivery.
      IF v_ack_outcome <> 'ack_failed' AND v_signed_content_key IS NOT NULL THEN
        INSERT INTO public.webhook_nonce_dedupe AS seen (webhook_source_id, dedupe_key, expires_at)
        VALUES (v_source.id, v_signed_content_key, v_signed_content_expires_at)
        ON CONFLICT (webhook_source_id, dedupe_key) DO UPDATE
          SET expires_at = EXCLUDED.expires_at
          WHERE seen.expires_at < now();
        IF NOT FOUND THEN
          SELECT wi.id INTO v_conflicting_inbox_id
          FROM public.webhook_inbox wi
          WHERE wi.webhook_source_id = v_source.id AND wi.idempotency_key = v_idempotency_key;
          IF v_conflicting_inbox_id IS NOT NULL THEN
            -- A concurrent retry with its own key. Return the stored ACK.
            CONTINUE;
          END IF;
          RETURN jsonb_build_object(
            'correlation_id', v_correlation_id,
            'status', 409,
            'headers', jsonb_build_object('content-type', 'application/json'),
            'body', jsonb_build_object('error', 'Signed webhook was already received with another idempotency key'),
            'ack_outcome', 'ack_failed',
            'response_outcome', 'response_failed',
            'response_mode', v_ack_mode,
            'response_reason', 'webhook_signature_replayed'
          );
        END IF;
      END IF;

      PERFORM insert_webhook_inbox_record(
        v_webhook_id,
        v_source.id,
        v_source.provider_type,
        -- A rejected attempt has its own correlation even when the submitted delivery already exists.
        CASE WHEN v_ack_outcome = 'ack_failed' THEN '{}'::jsonb ELSE v_payload END,
        v_persisted_headers,
        CASE WHEN v_ack_outcome = 'ack_failed' THEN 'failed' ELSE v_processing_status END,
        v_correlation_id,
        v_idempotency_key
      );
    EXCEPTION
      WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_conflict_schema = SCHEMA_NAME,
          v_conflict_table = TABLE_NAME, v_conflict_constraint = CONSTRAINT_NAME;
        IF v_idempotency_key IS NULL
           OR v_conflict_schema IS DISTINCT FROM 'public'
           OR v_conflict_table IS DISTINCT FROM 'webhook_inbox'
           OR COALESCE(v_conflict_constraint, '') NOT IN (
             'idx_webhook_inbox_source_idempotency', 'webhook_inbox_webhook_source_id_external_id_key'
           ) THEN
          RAISE;
        END IF;

        SELECT wi.id INTO v_conflicting_inbox_id
        FROM public.webhook_inbox wi
        WHERE wi.webhook_source_id = v_source.id AND wi.idempotency_key = v_idempotency_key;
        IF v_conflicting_inbox_id IS NULL THEN
          RAISE;
        END IF;

        -- The unique index waited for the winner. Read its committed ACK before any run can start.
        CONTINUE;
    END;
    EXIT;
  END LOOP;
  UPDATE webhook_inbox
     SET transformed_payload = CASE WHEN v_ack_outcome = 'ack_failed' THEN '{}'::jsonb ELSE v_payload_for_db END,
         event_type = v_event_type,
         processing_status = CASE WHEN v_ack_outcome = 'ack_failed' THEN 'failed' ELSE v_processing_status END
   WHERE id = v_webhook_id;

  IF v_policy_scope_type = 'source' THEN
    v_template_id := public.resolve_webhook_followup_template_id_v1(v_policy_body, v_canonical_intent);
    IF NOT public.workflow_template_available_v1(
      v_template_id, v_organization_id, v_source.client_id, v_source.sender_id) THEN
      v_template_id := NULL;
    END IF;
  END IF;

  -- A shipment-create receipt can offer a tracking number only if a follow-up will run.
  IF v_canonical_intent = 'shipment.create'
     AND (v_template_id IS NULL OR v_template_id = v_entry_template_id) THEN
    v_should_plan := FALSE;
  END IF;

  IF v_ack_outcome <> 'ack_failed' AND v_should_plan THEN
    v_tracking_scope_type := CASE WHEN v_source.client_id IS NOT NULL THEN 'client' ELSE 'tenant' END;
    v_tracking_scope_id := COALESCE(v_source.client_id, v_organization_id);
    v_tracking_policy := resolve_settings('tracking_policy', v_tracking_scope_type, v_tracking_scope_id);
    v_planned_shipment_id := gen_random_uuid();
    v_planned_tracking := generate_tracking_number(v_tracking_scope_type, v_tracking_scope_id, v_tracking_policy);
  ELSE
    v_planned_shipment_id := NULL;
    v_planned_tracking := NULL;
  END IF;

  IF v_ack_outcome <> 'ack_failed' AND v_policy_body->'ack' ? 'response_mapping_id' THEN
    SELECT mapping_config INTO v_mapping
      FROM mapping_configs
     WHERE id = NULLIF(v_policy_body->'ack'->>'response_mapping_id', '')::UUID
       AND (organization_id IS NULL OR organization_id = v_organization_id);
  ELSE
    v_mapping := NULL;
  END IF;

  IF v_mapping ? 'status_code' THEN
    v_ack_status := COALESCE((v_mapping->>'status_code')::INT, v_ack_status);
  END IF;

  IF v_mapping ? 'headers' THEN
    v_ack_headers := jsonb_strip_nulls(COALESCE(v_mapping->'headers', '{}'::jsonb));
  END IF;

  IF v_mapping ? 'body' THEN
    v_ack_body := render_template(
      v_mapping->'body',
      jsonb_build_object(
        'webhook', jsonb_build_object(
          'id', v_webhook_id,
          'correlation_id', v_correlation_id,
          'source_identifier', v_source.source_identifier
        ),
        'payload', v_payload,
        'transformed_payload', v_payload_for_db,
        'headers', v_persisted_headers,
        'policy', v_policy_body,
        'validation', v_validation,
        'resource', CASE
          WHEN v_should_plan THEN jsonb_build_object(
            'type', 'shipment',
            'id', v_planned_shipment_id,
            'tracking_number', v_planned_tracking
          )
          ELSE NULL
        END
      )
    );
  END IF;

  IF v_ack_body IS NULL OR v_ack_body::TEXT = 'null' THEN
    IF v_ack_mode = 'accepted_async' THEN
      v_ack_body := jsonb_strip_nulls(jsonb_build_object(
        'status', 'accepted_async',
        'correlation_id', v_correlation_id,
        'resource', CASE
          WHEN v_should_plan THEN jsonb_build_object('type', 'shipment', 'id', v_planned_shipment_id, 'tracking_number', v_planned_tracking)
          ELSE NULL
        END
      ));
    ELSE
      v_ack_body := jsonb_strip_nulls(jsonb_build_object(
        'status', 'accepted',
        'resource', CASE
          WHEN v_should_plan THEN jsonb_build_object('type', 'shipment', 'id', v_planned_shipment_id, 'tracking_number', v_planned_tracking)
          ELSE NULL
        END
      ));
    END IF;
  END IF;

  IF v_ack_outcome = 'ack_failed' THEN
    v_ack_status := GREATEST(v_ack_status, v_bad_status);
    v_ack_headers := jsonb_build_object('content-type', 'application/json');
    v_ack_body := jsonb_build_object('error', COALESCE(v_ack_reason, 'Webhook acknowledgement failed'));
  ELSE
    IF v_ack_headers IS NULL THEN
      v_ack_headers := '{}'::jsonb;
    END IF;
    IF NOT (v_ack_headers ? 'content-type') THEN
      v_ack_headers := v_ack_headers || jsonb_build_object('content-type', 'application/json');
    END IF;
  END IF;

  v_response_outcome := CASE
    WHEN v_ack_outcome = 'ack_failed' THEN 'response_failed'
    ELSE 'response_sent'
  END;

  UPDATE webhook_inbox
     SET processing_status = CASE WHEN v_ack_outcome = 'ack_failed' THEN 'failed' ELSE 'in_progress' END,
         organization_id = COALESCE(organization_id, v_organization_id),
         policy_scope_type = v_policy_scope_type,
         policy_scope_id = v_policy_scope_id,
         policy_settings_id = v_policy_settings_id,
         policy_version = v_policy_version,
         updated_at = now()
   WHERE id = v_webhook_id;

  IF v_ack_outcome <> 'ack_failed' AND v_entry_template_id IS NOT NULL THEN
    v_context_patch := COALESCE(v_policy_body->'workflow'->'context_patch', '{}'::jsonb) - 'organization_id';
    v_context_patch := jsonb_strip_nulls(
      COALESCE(v_context_patch, '{}'::jsonb)
      || jsonb_build_object(
        'canonical_intent', v_canonical_intent,
        'reserve_identifiers', v_should_plan,
        'reserve_new_tracking', CASE WHEN v_canonical_intent = 'shipment.swap' THEN v_should_plan ELSE NULL END,
        'planned_shipment_id', v_planned_shipment_id,
        'planned_tracking_number', v_planned_tracking,
        'client_id', v_source.client_id,
        'sender_id', v_source.sender_id,
        'source_identifier', v_source.source_identifier,
        'followup_template_id', v_template_id
      )
    );
    v_context_patch := jsonb_strip_nulls(
      jsonb_build_object(
        'workflow',
        jsonb_build_object('context_patch', v_context_patch)
      ) || v_context_patch
    );

    v_workflow_run_id := start_workflow_run(
      v_entry_template_id,
      jsonb_strip_nulls(
        jsonb_build_object(
          'webhook_id', v_webhook_id,
          'correlation_id', v_correlation_id,
          'organization_id', v_organization_id,
          'payload', v_payload,
          'transformed_payload', v_payload_for_db,
          'headers', v_persisted_headers,
          'policy', v_policy_body
        ) || v_context_patch
      )
    );

    UPDATE webhook_inbox
       SET workflow_run_id = v_workflow_run_id
     WHERE id = v_webhook_id;

    IF v_template_id IS NOT NULL AND v_template_id <> v_entry_template_id THEN
      v_followup_run_id := start_workflow_run(
        v_template_id,
        jsonb_strip_nulls(
          jsonb_build_object(
            'webhook_id', v_webhook_id,
            'correlation_id', v_correlation_id,
            'organization_id', v_organization_id,
            'started_by_run_id', v_workflow_run_id,
            'payload', v_payload,
            'transformed_payload', v_payload_for_db,
            'headers', v_persisted_headers,
            'policy', v_policy_body
          ) || v_context_patch
        )
      );

      UPDATE workflow_runs
         SET metadata = jsonb_strip_nulls(COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('started_by_run_id', v_workflow_run_id))
       WHERE id = v_followup_run_id;

      -- Publish the actual child before the entry can be progressed by another transaction.
      UPDATE public.workflow_runs
         SET context = COALESCE(context, '{}'::jsonb)
               || jsonb_build_object('followup_workflow_run_id', v_followup_run_id),
             updated_at = now()
       WHERE id = v_workflow_run_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Webhook entry lineage missing';
      END IF;
      PERFORM public.log_decision(
        p_organization_id := v_organization_id,
        p_decision_category := 'webhook_processing',
        p_resource_type := 'webhook_inbox',
        p_resource_id := v_webhook_id,
        p_decision_point := 'followup_link',
        p_decision_outcome := 'workflow_enqueued',
        p_performed_by_system := 'workflow_intake_webhook',
        p_correlation_id := v_correlation_id,
        p_decision_inputs := jsonb_build_object(
          'workflow_run_id', v_workflow_run_id,
          'workflow_template_id', v_entry_template_id,
          'followup_template_id', v_template_id,
          'followup_workflow_run_id', v_followup_run_id),
        p_decision_reason := NULL);
    END IF;
  END IF;

  v_ack_body := jsonb_strip_nulls(COALESCE(v_ack_body, '{}'::jsonb) || jsonb_build_object(
    'workflow_run_id', v_workflow_run_id,
    'followup_workflow_run_id', v_followup_run_id
  ));

  PERFORM log_decision(
    p_organization_id := v_organization_id,
    p_decision_category := 'http_response_emitted',
    p_resource_type := 'webhook_inbox',
    p_resource_id := v_webhook_id,
    p_decision_point := v_decision_point,
    p_decision_outcome := v_response_outcome,
    p_performed_by_system := 'workflow_intake_webhook',
    p_correlation_id := v_correlation_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'mode', v_ack_mode,
      'status', v_ack_status,
      'headers', v_ack_headers,
      'body', v_ack_body,
      'validation_results', v_validation,
      'idempotency_key', v_idempotency_key,
      'workflow_run_id', v_workflow_run_id,
      'followup_workflow_run_id', v_followup_run_id,
      'canonical_intent', v_canonical_intent
    )),
    p_decision_reason := v_ack_reason
  );

  v_processing_ms := GREATEST(0, (extract(epoch FROM clock_timestamp() - v_started) * 1000)::INT);

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'correlation_id', v_correlation_id,
    'status', v_ack_status,
    'headers', v_ack_headers,
    'body', v_ack_body,
    'ack_outcome', v_ack_outcome,
    'response_outcome', v_response_outcome,
    'response_mode', v_ack_mode,
    'response_reason', v_ack_reason,
    'processing_time_ms', v_processing_ms,
    'webhook_id', v_webhook_id,
    'workflow_run_id', v_workflow_run_id,
    'followup_workflow_run_id', v_followup_run_id,
    'canonical_intent', v_canonical_intent
  ));
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.render_http_response_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_context JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_policy JSONB := COALESCE(v_context->'policy', '{}'::jsonb);
    v_headers JSONB := COALESCE(v_context->'headers', '{}'::jsonb);
    v_payload JSONB := COALESCE(v_context->'payload', '{}'::jsonb);
    v_validation JSONB := COALESCE(v_context->'validation', '{}'::jsonb);
    v_response JSONB := COALESCE(v_context->'http_response', v_context->'response', '{}'::jsonb);
    v_response_mapping_id UUID := NULLIF(v_context->>'response_mapping_id', '')::UUID;
    v_mapping JSONB;
    v_org UUID := NULLIF(v_context->>'organization_id', '')::UUID;
    v_defaults JSONB := resolve_webhook_intake_defaults(v_org);
    v_status_async INT := (v_defaults->>'accepted_async_status')::INT;
    v_status_sync INT := (v_defaults->>'synchronous_success_status')::INT;
    v_status_bad INT := (v_defaults->>'bad_request_status')::INT;
    v_status_error INT := (v_defaults->>'error_status')::INT;
    v_mode TEXT := COALESCE(v_response->>'mode', COALESCE(v_policy->'ack'->>'mode', 'accepted_async'));
    v_status INT := COALESCE(
        NULLIF(v_response->>'status', '')::INT,
        COALESCE(
            (v_policy->'ack'->>'status_code')::INT,
            CASE WHEN v_mode = 'accepted_async' THEN v_status_async ELSE v_status_sync END
        )
    );
    v_outcome TEXT := COALESCE(NULLIF(v_response->>'outcome', ''), COALESCE(v_policy->'ack'->>'default_outcome', 'response_sent'));
    v_reason TEXT := NULLIF(v_response->>'reason', '');
    v_header_defaults JSONB := COALESCE(v_policy->'ack'->'default_headers', '{}'::jsonb);
    v_headers_final JSONB := jsonb_strip_nulls(COALESCE(v_response->'headers', v_header_defaults, '{}'::jsonb));
    v_body JSONB := v_response->'body';
    v_result workflow_handler_response;
    v_http_context JSONB;
BEGIN
    PERFORM set_config('search_path', 'public, pg_temp', true);

    IF v_response_mapping_id IS NOT NULL THEN
        SELECT mapping_config
          INTO v_mapping
          FROM mapping_configs
         WHERE id = v_response_mapping_id
           AND (organization_id IS NULL OR organization_id = public.resolve_workflow_context_org_id(p_run.context, p_run.workflow_template_id));
    END IF;

    IF v_mapping ? 'status_code' THEN
        v_status := COALESCE((v_mapping->>'status_code')::INT, v_status);
    END IF;

    IF v_mapping ? 'headers' THEN
        v_headers_final := jsonb_strip_nulls(COALESCE(v_mapping->'headers', '{}'::jsonb));
    END IF;

    IF v_mapping ? 'body' THEN
        v_body := render_template(
            v_mapping->'body',
            jsonb_build_object(
                'webhook', jsonb_strip_nulls(jsonb_build_object(
                    'id', v_context->>'webhook_id',
                    'correlation_id', v_context->>'correlation_id',
                    'source_identifier', v_context->>'source_identifier'
                )),
                'payload', v_payload,
                'headers', v_headers,
                'policy', v_policy,
                'validation', v_validation
            )
        );
    END IF;

    IF v_body IS NULL OR v_body::TEXT = 'null' THEN
        IF v_mode = 'accepted_async' THEN
            v_body := jsonb_strip_nulls(jsonb_build_object(
                'status', 'accepted_async',
                'correlation_id', v_context->>'correlation_id'
            ));
        ELSE
            v_body := jsonb_build_object('status', 'accepted');
        END IF;
    END IF;

    IF v_outcome = 'response_failed' THEN
        v_status := COALESCE(
            NULLIF(v_response->>'fail_status', '')::INT,
            COALESCE((v_policy->'ack'->>'fail_status')::INT, v_status_bad)
        );
        v_body := jsonb_build_object('error', COALESCE(v_reason, 'Webhook response failed'));
    END IF;

    IF v_headers_final IS NULL OR v_headers_final::TEXT = 'null' THEN
        v_headers_final := '{}'::jsonb;
    END IF;

    IF NOT (v_headers_final ? 'content-type') THEN
        v_headers_final := v_headers_final || jsonb_build_object('content-type', 'application/json');
    END IF;

    v_http_context := jsonb_strip_nulls(jsonb_build_object(
        'status', v_status,
        'headers', v_headers_final,
        'body', v_body,
        'mode', v_mode,
        'outcome', v_outcome,
        'reason', v_reason
    ));

    v_result.status := 'completed';
    v_result.operation_result := v_http_context;
    v_result.context_patch := jsonb_build_object('http_response', v_http_context);

    RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.context_extract_from_mapping_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_step_metadata JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
    v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_mapping_id UUID := COALESCE(
        NULLIF(v_step_metadata->>'context_mapping_id', '')::UUID,
        NULLIF(v_step_metadata->>'mapping_config_id', '')::UUID,
        NULLIF(v_ctx->>'context_mapping_id', '')::UUID,
        NULLIF(v_ctx->>'response_mapping_id', '')::UUID
    );
    v_mapping JSONB;
    v_context_template JSONB;
    v_render_context JSONB;
    v_patch JSONB := '{}'::jsonb;
    v_response public.workflow_handler_response;
BEGIN
    IF v_mapping_id IS NULL THEN
        v_response.status := 'completed';
        v_response.workflow_status := NULL;
        v_response.next_run_at := NULL;
        v_response.retry_attempt := 1;
        v_response.max_retries := 1;
        v_response.last_error := NULL;
        v_response.context_patch := '{}'::jsonb;
        v_response.operation_result := jsonb_build_object(
            'mapping_config_id', NULL,
            'applied_context_patch', '{}'::jsonb
        );
        RETURN v_response;
    END IF;

    SELECT mapping_config
      INTO v_mapping
      FROM public.mapping_configs
     WHERE id = v_mapping_id
       AND (organization_id IS NULL OR organization_id = public.resolve_workflow_context_org_id(p_run.context, p_run.workflow_template_id));

    IF v_mapping IS NULL THEN
        RAISE EXCEPTION 'context_extract_from_mapping_v1: mapping_config % not found', v_mapping_id;
    END IF;

    v_context_template := COALESCE(v_mapping->'context_patch', '{}'::jsonb);
    IF jsonb_typeof(v_context_template) IS DISTINCT FROM 'object' AND jsonb_typeof(v_context_template) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'context_extract_from_mapping_v1: mapping_config % context_patch must be object or array', v_mapping_id;
    END IF;

    v_render_context := jsonb_build_object(
        'context', v_ctx,
        'step_metadata', v_step_metadata,
        'operation_result', COALESCE(p_operation_result, '{}'::jsonb)
    );

    v_patch := jsonb_strip_nulls(COALESCE(render_template(v_context_template, v_render_context), '{}'::jsonb));

    v_response.context_patch := v_patch;
    v_response.operation_result := jsonb_build_object(
        'mapping_config_id', v_mapping_id,
        'applied_context_patch', v_patch
    );
    v_response.status := 'completed';
    v_response.workflow_status := NULL;
    v_response.next_run_at := NULL;
    v_response.retry_attempt := 1;
    v_response.max_retries := 1;
    v_response.last_error := NULL;

    RETURN v_response;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_address_intake_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_step_metadata JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
    v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_response public.workflow_handler_response;
    v_webhook_id UUID := NULLIF(v_ctx->>'webhook_id', '')::UUID;
    v_address_id UUID := NULLIF(v_ctx->>'address_id', '')::UUID;
    v_mapping_id UUID := COALESCE(
        NULLIF(v_step_metadata->>'mapping_config_id', '')::UUID,
        NULLIF(v_ctx->>'mapping_config_id', '')::UUID
    );
    v_webhook RECORD;
    v_source RECORD;
    v_payload JSONB := '{}'::jsonb;
    v_raw_payload JSONB := '{}'::jsonb;
    v_transformed_payload JSONB := '{}'::jsonb;
    v_mapping JSONB;
    v_address_map JSONB;
    v_line1 TEXT;
    v_line2 TEXT;
    v_city TEXT;
    v_city_raw TEXT;
    v_district TEXT;
    v_province TEXT;
    v_province_raw TEXT;
    v_country TEXT;
    v_postal TEXT;
    v_lat NUMERIC;
    v_lng NUMERIC;
    v_short_code TEXT;
    v_code_regex TEXT;
    v_policy JSONB;
    v_short_plugin JSONB;
    v_raw JSONB;
    v_inserted_id UUID;
    v_org UUID;
    v_client UUID;
    v_sender UUID;
    v_provided_coords JSONB;
BEGIN
    PERFORM set_config('search_path', 'public, workflow_handlers, extensions, pg_temp', true);

    IF v_address_id IS NOT NULL THEN
        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object('skipped', TRUE, 'reason', 'address_present');
        RETURN v_response;
    END IF;

    IF v_webhook_id IS NULL THEN
        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object('created', FALSE, 'reason', 'webhook_missing');
        RETURN v_response;
    END IF;

    SELECT
        wi.raw_payload,
        wi.transformed_payload,
        wi.webhook_source_id
    INTO v_webhook
    FROM public.webhook_inbox wi
    WHERE wi.id = v_webhook_id;

    IF NOT FOUND THEN
        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object('created', FALSE, 'reason', 'webhook_not_found');
        RETURN v_response;
    END IF;

    v_raw_payload := COALESCE(v_webhook.raw_payload, '{}'::jsonb);
    v_transformed_payload := COALESCE(v_webhook.transformed_payload, '{}'::jsonb);
    v_payload := CASE
      WHEN v_raw_payload <> '{}'::jsonb THEN v_raw_payload
      ELSE v_transformed_payload
    END;

    SELECT
        ws.organization_id,
        ws.sender_id,
        ws.mapping_config_id,
        s.client_id
    INTO v_source
    FROM public.webhook_sources ws
    LEFT JOIN public.senders s ON s.id = ws.sender_id
    WHERE ws.id = v_webhook.webhook_source_id;

    v_org := COALESCE(
        v_source.organization_id,
        NULLIF(v_ctx->>'organization_id', '')::UUID
    );
    -- The id of the webhook comes from the run, so the webhook must belong to the organization of the run.
    IF v_org IS DISTINCT FROM public.resolve_workflow_context_org_id(p_run.context, p_run.workflow_template_id) THEN
        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object('created', FALSE, 'reason', 'webhook_not_found');
        RETURN v_response;
    END IF;
    v_client := COALESCE(
        v_source.client_id,
        NULLIF(v_ctx->>'client_id', '')::UUID
    );
    v_sender := COALESCE(
        v_source.sender_id,
        NULLIF(v_ctx->>'sender_id', '')::UUID
    );

    IF v_mapping_id IS NULL THEN
        v_mapping_id := v_source.mapping_config_id;
    END IF;

    IF v_mapping_id IS NULL THEN
        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object('created', FALSE, 'reason', 'mapping_missing');
        RETURN v_response;
    END IF;

    SELECT mapping_config
      INTO v_mapping
      FROM public.mapping_configs
     WHERE id = v_mapping_id
       AND mapping_type = 'webhook_inbound'
       AND (organization_id IS NULL OR organization_id = public.resolve_workflow_context_org_id(p_run.context, p_run.workflow_template_id));

    IF NOT FOUND THEN
        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object(
            'created', FALSE,
            'reason', 'mapping_not_found',
            'mapping_config_id', v_mapping_id
        );
        RETURN v_response;
    END IF;

    v_address_map := COALESCE(v_mapping->'transforms'->'address', '{}'::jsonb);

    v_line1 := COALESCE(
      workflow_handlers.resolve_path_text(v_payload, v_address_map->>'line1'),
      workflow_handlers.resolve_path_text(v_transformed_payload, v_address_map->>'line1')
    );
    v_line2 := COALESCE(
      workflow_handlers.resolve_path_text(v_payload, v_address_map->>'line2'),
      workflow_handlers.resolve_path_text(v_transformed_payload, v_address_map->>'line2')
    );
    v_city := COALESCE(
      workflow_handlers.resolve_path_text(v_payload, v_address_map->>'city'),
      workflow_handlers.resolve_path_text(v_transformed_payload, v_address_map->>'city')
    );
    v_district := COALESCE(
      workflow_handlers.resolve_path_text(v_payload, v_address_map->>'district'),
      workflow_handlers.resolve_path_text(v_transformed_payload, v_address_map->>'district')
    );
    v_province := COALESCE(
      workflow_handlers.resolve_path_text(v_payload, v_address_map->>'province'),
      workflow_handlers.resolve_path_text(v_transformed_payload, v_address_map->>'province')
    );
    v_country := COALESCE(
      workflow_handlers.resolve_path_text(v_payload, v_address_map->>'country'),
      workflow_handlers.resolve_path_text(v_transformed_payload, v_address_map->>'country')
    );
    v_postal := COALESCE(
      workflow_handlers.resolve_path_text(v_payload, v_address_map->>'postal_code'),
      workflow_handlers.resolve_path_text(v_transformed_payload, v_address_map->>'postal_code')
    );
    v_lat := NULLIF(COALESCE(
      workflow_handlers.resolve_path_text(v_payload, v_address_map->>'lat'),
      workflow_handlers.resolve_path_text(v_transformed_payload, v_address_map->>'lat')
    ), '')::NUMERIC;
    v_lng := NULLIF(COALESCE(
      workflow_handlers.resolve_path_text(v_payload, v_address_map->>'lng'),
      workflow_handlers.resolve_path_text(v_transformed_payload, v_address_map->>'lng')
    ), '')::NUMERIC;
    v_short_code := COALESCE(
      workflow_handlers.resolve_path_text(v_payload, v_address_map->>'sa_short_code'),
      workflow_handlers.resolve_path_text(v_transformed_payload, v_address_map->>'sa_short_code'),
      workflow_handlers.resolve_path_text(v_payload, v_address_map->>'short_code'),
      workflow_handlers.resolve_path_text(v_transformed_payload, v_address_map->>'short_code'),
      workflow_handlers.resolve_path_text(v_payload, v_address_map->>'short_national_address'),
      workflow_handlers.resolve_path_text(v_transformed_payload, v_address_map->>'short_national_address')
    );

    v_country := COALESCE(NULLIF(v_country, ''), 'SA');

    v_city_raw := NULLIF(v_city, '');
    v_province_raw := NULLIF(v_province, '');
    v_city := COALESCE(v_city_raw, '');
    v_province := COALESCE(v_province_raw, '');

    v_line1 := NULLIF(v_line1, '');
    v_line2 := NULLIF(v_line2, '');
    v_district := NULLIF(v_district, '');
    v_postal := NULLIF(v_postal, '');
    v_short_code := NULLIF(v_short_code, '');

    IF v_org IS NULL OR v_client IS NULL THEN
        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object(
            'created', FALSE,
            'reason', 'scope_missing',
            'organization_id', v_org,
            'client_id', v_client
        );
        RETURN v_response;
    END IF;

    IF v_short_code IS NOT NULL THEN
        v_policy := public.resolve_settings('geocoding_policy', 'client', v_client);
        v_short_plugin := workflow_handlers.geocoding_get_plugin(COALESCE(v_policy, '{}'::jsonb), 'short_code');
        v_code_regex := COALESCE(NULLIF(v_short_plugin->'params'->>'code_regex', ''), '^[A-Z]{4}[0-9]{4}$');
        v_short_code := public.geocoding_normalize_candidate_code(v_short_code, v_code_regex);
    END IF;

    v_raw := jsonb_strip_nulls(jsonb_build_object(
        'line1', v_line1,
        'line2', v_line2,
        'short_code', v_short_code,
        'sa_short_code', v_short_code,
        'district', v_district,
        'city', v_city_raw,
        'province', v_province_raw,
        'country', v_country,
        'postal_code', v_postal,
        'lat', v_lat,
        'lng', v_lng
    ));

    IF v_lat IS NOT NULL AND v_lng IS NOT NULL
       AND v_lat BETWEEN -90 AND 90
       AND v_lng BETWEEN -180 AND 180 THEN
        v_provided_coords := jsonb_build_object(
            'latitude', v_lat,
            'longitude', v_lng
        );
    END IF;

    INSERT INTO public.addresses (
        id,
        organization_id,
        client_id,
        raw_input,
        sa_short_code,
        normalized_line1,
        normalized_line2,
        district,
        city,
        province,
        postal_code,
        country,
        line1,
        line2,
        validation_status,
        created_at,
        updated_at
    )
    VALUES (
        gen_random_uuid(),
        v_org,
        v_client,
        COALESCE(v_raw, '{}'::jsonb)::TEXT,
        v_short_code,
        v_line1,
        v_line2,
        v_district,
        v_city,
        v_province,
        v_postal,
        v_country,
        v_line1,
        v_line2,
        'pending',
        now(),
        now()
    )
    RETURNING id INTO v_inserted_id;

    v_response.status := 'completed';
    v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
        'created', TRUE,
        'address_id', v_inserted_id,
        'mapping_config_id', v_mapping_id,
        'source_id', v_webhook.webhook_source_id
    ));
    v_response.context_patch := jsonb_strip_nulls(jsonb_build_object(
        'address_id', v_inserted_id,
        'organization_id', v_org,
        'client_id', v_client,
        'sender_id', v_sender,
        'address_input', v_raw,
        'geocoding', jsonb_strip_nulls(jsonb_build_object(
            'short_code', v_short_code,
            'provided_coordinates', v_provided_coords
        ))
    ));

    RETURN v_response;
END;
$function$;

COMMIT;
