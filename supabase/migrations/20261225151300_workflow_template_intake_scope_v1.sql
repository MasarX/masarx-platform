-- Intake and other automatic paths take a workflow template by name or id from tenant configuration, and no path asked
-- whose template it is. A tenant could run the workflow of another tenant, and a client source the one of a sibling.
-- A context_patch in the same configuration could also replace organization_id, so the run counted as another tenant's.
--
--   * webhook and API gateway intake use a template only when it is shared, or owned by the source's organization,
--     client or sender. Any other name or id counts as not configured;
--   * plugin validation, test and activation refuse a template of another scope before intake would;
--   * start_workflow_run, which every path uses, refuses a template of another organization than the run's. A platform
--     user may still start a tenant's template by hand;
--   * a context_patch no longer replaces organization_id.
--
-- The API gateway also ignores credentials that other tenants stored under a shared provider.
-- No signature, data or grant changes, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.workflow_template_available_v1(
  p_workflow_template_id uuid,
  p_organization_id uuid,
  p_client_id uuid,
  p_sender_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public.workflow_templates wt
     WHERE wt.id = p_workflow_template_id
       AND CASE wt.scope_type
             WHEN public.get_root_scope_type_key_v1() THEN true
             WHEN 'tenant' THEN wt.scope_id = p_organization_id
             WHEN 'client' THEN wt.scope_id = COALESCE(
               p_client_id, (SELECT s.client_id FROM public.senders s WHERE s.id = p_sender_id))
             WHEN 'sender' THEN wt.scope_id = p_sender_id
             ELSE false
           END);
$function$;
REVOKE ALL ON FUNCTION public.workflow_template_available_v1(uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_template_available_v1(uuid, uuid, uuid, uuid) TO service_role;
COMMENT ON FUNCTION public.workflow_template_available_v1(uuid, uuid, uuid, uuid) IS
  'True when a source of this organization, client and sender may run the template: shared, or owned by one of them.';

CREATE OR REPLACE FUNCTION public.start_workflow_run(p_workflow_template_id uuid, p_context jsonb DEFAULT '{}'::jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_template workflow_templates%ROWTYPE;
    v_run_id UUID;
    v_now TIMESTAMPTZ := now();
    v_idem_key TEXT;
    v_entry_point TEXT := COALESCE(NULLIF(p_context->>'trigger_source', ''), 'webhook');
    v_inserted BOOLEAN := FALSE;
    v_version INTEGER;
    v_allow_inactive_raw TEXT;
    v_allow_inactive BOOLEAN := FALSE;
    v_scope_type TEXT;
    v_scope_id UUID;
BEGIN
    SELECT * INTO v_template
    FROM workflow_templates
    WHERE id = p_workflow_template_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'start_workflow_run: template % not found', p_workflow_template_id;
    END IF;

    IF v_template.scope_type IS DISTINCT FROM public.get_root_scope_type_key_v1()
       AND NULLIF(p_context->>'organization_id', '') IS NOT NULL
       AND public.resolve_organization_id_for_scope_v1(v_template.scope_type, v_template.scope_id)::text
           IS DISTINCT FROM p_context->>'organization_id'
       AND public.is_platform_user() IS NOT TRUE THEN
        RAISE EXCEPTION 'start_workflow_run: template % belongs to another organization', p_workflow_template_id
          USING ERRCODE = '42501';
    END IF;

    IF v_template.status <> 'active' THEN
        v_allow_inactive_raw := lower(COALESCE(NULLIF(p_context #>> '{ui,allow_inactive}', ''), ''));
        v_allow_inactive := v_allow_inactive_raw IN ('1', 't', 'true', 'y', 'yes');

        IF v_allow_inactive THEN
            v_scope_type := public.current_user_scope_type();
            v_scope_id := public.current_user_scope_id();
            PERFORM public.assert_capability_v1('workflow_runs.write', v_scope_type, v_scope_id);
        ELSE
            RAISE EXCEPTION 'start_workflow_run: template % is not active', p_workflow_template_id;
        END IF;
    END IF;

    v_idem_key := compute_workflow_idempotency_key(p_workflow_template_id, p_context);

    IF v_idem_key IS NOT NULL THEN
        SELECT id INTO v_run_id
        FROM workflow_runs
        WHERE workflow_template_id = p_workflow_template_id
          AND idempotency_key = v_idem_key
        LIMIT 1;
        IF v_run_id IS NOT NULL THEN
            PERFORM set_config('app.workflow_run_id', v_run_id::text, true);
            RETURN v_run_id;
        END IF;
    END IF;

    v_run_id := gen_random_uuid();
    PERFORM set_config('app.workflow_run_id', v_run_id::text, true);
    v_version := resolve_template_version(v_template.id);

    BEGIN
        INSERT INTO workflow_runs (
            id,
            workflow_template_id,
            workflow_template_version,
            triggered_by_request_id,
            entry_point,
            workflow_status,
            context,
            metadata,
            idempotency_key,
            created_at,
            updated_at
        )
        VALUES (
            v_run_id,
            v_template.id,
            v_version,
            NULL,
            v_entry_point,
            'pending',
            COALESCE(p_context, '{}'::jsonb),
            jsonb_build_object('template_notes', v_template.notes),
            v_idem_key,
            v_now,
            v_now
        );
        v_inserted := TRUE;
    EXCEPTION WHEN unique_violation THEN
        IF v_idem_key IS NULL THEN RAISE; END IF;
        SELECT id INTO v_run_id
        FROM workflow_runs
        WHERE workflow_template_id = p_workflow_template_id
          AND idempotency_key = v_idem_key
        LIMIT 1;
        IF v_run_id IS NULL THEN RAISE; END IF;
        PERFORM set_config('app.workflow_run_id', v_run_id::text, true);
        v_inserted := FALSE;
    END;

    IF v_inserted THEN
        WITH step_src AS (
            SELECT DISTINCT ON (wts.sequence_order)
                wts.id               AS template_step_id,
                wts.sequence_order   AS seq,
                wts.operation_name   AS op_name,
                wts.metadata         AS meta,
                wts.handler_key      AS hkey,
                COALESCE(NULLIF(wts.handler_version, ''), 'v1') AS hver,
                wts.updated_at
            FROM workflow_template_steps wts
            WHERE wts.workflow_template_id = v_template.id
              AND wts.enabled = TRUE
            ORDER BY wts.sequence_order, wts.updated_at DESC
        )
        INSERT INTO workflow_run_steps (
            id,
            workflow_run_id,
            workflow_template_step_id,
            sequence_order,
            step_status,
            operation_name,
            max_retries,
            metadata,
            handler_key,
            handler_version,
            enqueued_at,
            created_at,
            updated_at
        )
        SELECT
            gen_random_uuid(),
            v_run_id,
            template_step_id,
            seq,
            'pending',
            op_name,
            COALESCE(NULLIF(meta->>'max_retries', '')::INT, 3),
            COALESCE(meta, '{}'::jsonb),
            hkey,
            hver,
            v_now,
            v_now,
            v_now
        FROM step_src
        ORDER BY seq;
    END IF;

    RETURN v_run_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.start_workflow_run(uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_workflow_run(uuid,jsonb) TO anon, authenticated, service_role;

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
      ELSE
        SELECT COALESCE(credentials->>'signing_secret', credentials->>'secret', credentials->>'api_key')
          INTO v_secret
          FROM public.get_provider_auth_credentials(v_auth_config_id) AS resolved(credentials);
        IF v_secret IS NULL THEN
          v_validation := v_validation || jsonb_build_object('hmac', jsonb_build_object('status', 'failed', 'message', 'Signing secret missing in provider_auth_configs.credentials'));
          v_ack_outcome := 'ack_failed';
          v_ack_reason := 'Signing secret missing';
          v_ack_status := GREATEST(v_ack_status, v_bad_status);
        ELSE
          v_computed := hmac(convert_to(coalesce(p_raw_body, ''), 'UTF8'), convert_to(v_secret, 'UTF8'), CASE WHEN v_algorithm = 'HMAC-SHA512' THEN 'sha512' ELSE 'sha256' END);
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
          ELSE
            v_validation := v_validation || jsonb_build_object('hmac', jsonb_build_object('status', 'passed'));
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
     WHERE id = NULLIF(v_policy_body->'ack'->>'response_mapping_id', '')::UUID;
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
REVOKE ALL ON FUNCTION public.workflow_intake_webhook_core_v1(text,jsonb,text,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_intake_webhook_core_v1(text,jsonb,text,jsonb) TO anon, authenticated, service_role, edge_webhook_role;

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
  v_rate_limit INT;
  v_window TIMESTAMPTZ;
  v_count INT;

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

  -- Rate limiting (per source, per hour) using webhook_sources.rate_limit_per_hour.
  SELECT rate_limit_per_hour INTO v_rate_limit
  FROM public.webhook_sources
  WHERE id = v_source.id;

  v_rate_limit := COALESCE(v_rate_limit, 0);
  v_window := date_trunc('hour', v_now);

  IF v_rate_limit > 0 THEN
    INSERT INTO public.api_gateway_rate_limits (source_id, window_start, request_count, updated_at)
    VALUES (v_source.id, v_window, 1, v_now)
    ON CONFLICT (source_id, window_start) DO UPDATE
      SET request_count = public.api_gateway_rate_limits.request_count + 1,
          updated_at = EXCLUDED.updated_at
    RETURNING request_count INTO v_count;

    IF v_count > v_rate_limit THEN
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'rate_limiting',
        p_resource_type := 'webhook_source',
        p_resource_id := v_source.id,
        p_decision_point := 'api_gateway_intake',
        p_decision_outcome := 'rate_limited',
        p_performed_by_system := 'api_gateway',
        p_correlation_id := v_corr,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'window_start', v_window,
          'count', v_count,
          'limit', v_rate_limit,
          'method', v_method,
          'path', v_path
        )),
        p_decision_reason := 'API gateway request rejected by per-source hourly rate limit.'
      );

      RETURN jsonb_build_object(
        'action', 'error',
        'status', 429,
        'headers', jsonb_build_object('content-type', 'application/json'),
        'body', jsonb_build_object('error', 'rate_limited')
      );
    END IF;
  END IF;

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
REVOKE ALL ON FUNCTION public.workflow_intake_api_gateway_base_v1(text,text,text,text,jsonb,jsonb) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.repair_integration_plugin_webhook_policy_v1(p_webhook_source_id uuid, p_plugin_version_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_source public.webhook_sources%ROWTYPE;
  v_version public.integration_plugin_versions%ROWTYPE;
  v_plugin public.integration_plugins%ROWTYPE;
  v_target TEXT;
  v_intent TEXT;
  v_target_metadata JSONB := '{}'::jsonb;
  v_entry_template_ref TEXT;
  v_followup_template_ref TEXT;
  v_entry_template_id UUID;
  v_followup_template_id UUID;
  v_policy JSONB;
  v_existing_policy JSONB := '{}'::jsonb;
  v_existing_hmac JSONB := NULL;
BEGIN
  IF p_webhook_source_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'missing_webhook_source_id');
  END IF;

  SELECT * INTO v_source
    FROM public.webhook_sources
   WHERE id = p_webhook_source_id
   LIMIT 1;

  IF v_source.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'webhook_source_not_found');
  END IF;

  BEGIN
    SELECT public.normalize_webhook_policy_workflow_v1(COALESCE(policy, '{}'::jsonb))
      INTO v_existing_policy
      FROM public.resolve_webhook_ingest_policy(p_webhook_source_id := p_webhook_source_id)
     LIMIT 1;
  EXCEPTION
    WHEN others THEN
      v_existing_policy := '{}'::jsonb;
  END;

  IF jsonb_typeof(v_existing_policy#>'{validation,hmac}') = 'object' THEN
    v_existing_hmac := v_existing_policy#>'{validation,hmac}';
  END IF;

  IF p_plugin_version_id IS NOT NULL THEN
    SELECT * INTO v_version
      FROM public.integration_plugin_versions
     WHERE id = p_plugin_version_id
     LIMIT 1;
  END IF;

  IF v_version.id IS NULL THEN
    SELECT v.* INTO v_version
      FROM public.integration_plugin_bindings b
      JOIN public.integration_plugin_versions v ON v.id = b.plugin_version_id
     WHERE b.runtime_resource_type = 'webhook_sources'
       AND b.runtime_resource_id = p_webhook_source_id
     ORDER BY b.enabled DESC, b.created_at DESC
     LIMIT 1;
  END IF;

  IF v_version.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'plugin_version_not_found');
  END IF;

  SELECT * INTO v_plugin
    FROM public.integration_plugins
   WHERE id = v_version.plugin_id
   LIMIT 1;

  -- The default onboarding source keeps the general intake policy until an explicit shipment binding exists.
  IF v_plugin.plugin_key = 'default-shipment-webhook-intake'
     AND v_version.workflow_binding = '{"template_name":"webhook_intake_v1"}'::jsonb THEN
    RETURN jsonb_build_object('ok', TRUE, 'skipped', TRUE, 'reason', 'general_onboarding_intake');
  END IF;

  v_target := lower(COALESCE(
    NULLIF(v_version.workflow_binding->>'intent', ''),
    NULLIF(v_version.mapping_config->>'target', ''),
    NULLIF(v_version.mapping_config#>>'{metadata,target}', '')
  ));
  v_intent := public.normalize_shipment_intent_v1(v_target, NULL);

  SELECT COALESCE(lv.metadata, '{}'::jsonb)
    INTO v_target_metadata
    FROM public.lookup_values lv
    JOIN public.lookup_definitions ld
      ON ld.id = lv.lookup_definition_id
   WHERE ld.category = 'mapping_target'
     AND COALESCE(lv.status, 'active') = 'active'
     AND (
       lower(lv.value) = v_target
       OR lower(COALESCE(lv.metadata->>'canonical_intent', '')) = v_intent
     )
     AND COALESCE(lv.metadata->'allowed_mapping_types', '[]'::jsonb) ? 'webhook_inbound'
   ORDER BY CASE WHEN lower(lv.value) = v_target THEN 0 ELSE 1 END,
            lv.sort_order NULLS LAST
   LIMIT 1;

  IF v_intent NOT IN ('shipment.create', 'shipment.delete', 'shipment.reschedule')
     OR COALESCE(v_target_metadata, '{}'::jsonb) = '{}'::jsonb THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'skipped', TRUE,
      'reason', 'non_supported_webhook_mapping_target',
      'plugin_key', v_plugin.plugin_key,
      'target', v_target
    );
  END IF;

  v_followup_template_ref := NULLIF(v_target_metadata->>'workflow_template_name', '');
  IF v_followup_template_ref IS NULL THEN
    RAISE EXCEPTION 'repair_integration_plugin_webhook_policy_v1 missing mapping_target workflow_template_name for %', v_target;
  END IF;

  v_entry_template_ref := CASE
    WHEN v_intent = 'shipment.create' THEN v_followup_template_ref
    ELSE COALESCE(
      NULLIF(v_existing_policy#>>'{workflow,template_id}', ''),
      NULLIF(v_existing_policy#>>'{workflow,template_name}', ''),
      NULLIF(v_version.workflow_binding->>'template_id', ''),
      NULLIF(v_version.workflow_binding->>'template_name', ''),
      'async_provider_dispatch_v1'
    )
  END;

  v_entry_template_id := public.resolve_active_workflow_template_ref_v1(v_entry_template_ref);
  IF v_entry_template_id IS NULL
     OR NOT public.workflow_template_available_v1(
       v_entry_template_id, v_source.organization_id, NULL, v_source.sender_id) THEN
    RAISE EXCEPTION 'repair_integration_plugin_webhook_policy_v1 could not resolve entry workflow template %', v_entry_template_ref;
  END IF;

  v_followup_template_id := public.resolve_active_workflow_template_ref_v1(v_followup_template_ref);
  IF v_followup_template_id IS NULL
     OR NOT public.workflow_template_available_v1(
       v_followup_template_id, v_source.organization_id, NULL, v_source.sender_id) THEN
    RAISE EXCEPTION 'repair_integration_plugin_webhook_policy_v1 could not resolve follow-up workflow template %', v_followup_template_ref;
  END IF;

  v_policy := jsonb_build_object(
    'version', 1,
    'ack', jsonb_build_object(
      'mode', 'accepted_async',
      'status_code', 202,
      'default_headers', jsonb_build_object('content-type', 'application/json'),
      'response_mapping_id', COALESCE(
        NULLIF(v_existing_policy#>>'{ack,response_mapping_id}', ''),
        NULLIF(v_existing_policy#>>'{response,response_mapping_id}', '')
      )
    ),
    'workflow', jsonb_build_object(
      'template_id', v_entry_template_id,
      'template_name', v_entry_template_ref,
      'intent', v_intent,
      'templates_by_intent', jsonb_build_object(
        v_intent,
        jsonb_build_object(
          'template_id', v_followup_template_id::TEXT,
          'template_name', v_followup_template_ref
        )
      ),
      'notes', format(
        'plugin_id=%s plugin_version_id=%s target=%s intent=%s',
        v_plugin.id,
        v_version.id,
        v_target,
        v_intent
      )
    ),
    'validation', jsonb_strip_nulls(jsonb_build_object(
      'idempotency', jsonb_build_object(
        'header', 'Idempotency-Key',
        'body_path', 'event.id'
      ),
      'hmac', v_existing_hmac
    ))
  );

  PERFORM public.upsert_webhook_ingest_policy('source', p_webhook_source_id, v_policy);

  RETURN jsonb_build_object(
    'ok', TRUE,
    'webhook_source_id', p_webhook_source_id,
    'plugin_version_id', v_version.id,
    'canonical_intent', v_intent,
    'entry_workflow_template_id', v_entry_template_id,
    'followup_workflow_template_id', v_followup_template_id,
    'hmac_preserved', v_existing_hmac IS NOT NULL
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.repair_integration_plugin_webhook_policy_v1(uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.repair_integration_plugin_webhook_policy_v1(uuid,uuid) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ensure_webhook_source_plugin_binding_v1(p_webhook_source_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_source public.webhook_sources%ROWTYPE;
  v_mapping public.mapping_configs%ROWTYPE;
  v_version public.integration_plugin_versions%ROWTYPE;
  v_plugin public.integration_plugins%ROWTYPE;
  v_candidate_version_id UUID;
  v_mapping_key_version TEXT;
  v_binding_id UUID;
  v_repair JSONB := '{}'::jsonb;
  v_target TEXT;
  v_canonical_intent TEXT;
  v_target_metadata JSONB := '{}'::jsonb;
  v_entry_template_ref TEXT;
  v_followup_template_ref TEXT;
  v_entry_template_id UUID;
  v_followup_template_id UUID;
  v_existing_policy JSONB := '{}'::jsonb;
  v_validation JSONB;
  v_policy JSONB;
BEGIN
  IF p_webhook_source_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'missing_webhook_source_id');
  END IF;

  SELECT * INTO v_source
    FROM public.webhook_sources
   WHERE id = p_webhook_source_id
   LIMIT 1;

  IF v_source.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'webhook_source_not_found');
  END IF;

  IF COALESCE(v_source.enabled, FALSE) IS DISTINCT FROM TRUE THEN
    RETURN jsonb_build_object('ok', TRUE, 'skipped', TRUE, 'reason', 'webhook_source_disabled');
  END IF;

  IF v_source.mapping_config_id IS NULL THEN
    RETURN jsonb_build_object('ok', TRUE, 'skipped', TRUE, 'reason', 'missing_mapping_config_id');
  END IF;

  SELECT * INTO v_mapping
    FROM public.mapping_configs
   WHERE id = v_source.mapping_config_id
   LIMIT 1;

  IF v_mapping.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'mapping_config_not_found');
  END IF;

  v_mapping.mapping_config := public.normalize_shipment_webhook_mapping_config_v1(
    v_mapping.mapping_type, v_mapping.mapping_config);
  v_target := lower(NULLIF(btrim(COALESCE(v_mapping.mapping_config->>'target', '')), ''));
  v_canonical_intent := public.normalize_shipment_intent_v1(v_target, NULL);

  SELECT COALESCE(lv.metadata, '{}'::jsonb)
    INTO v_target_metadata
    FROM public.lookup_values lv
    JOIN public.lookup_definitions ld
      ON ld.id = lv.lookup_definition_id
   WHERE ld.category = 'mapping_target'
     AND COALESCE(lv.status, 'active') = 'active'
     AND (
       lower(lv.value) = v_target
       OR lower(COALESCE(lv.metadata->>'canonical_intent', '')) = v_canonical_intent
     )
     AND COALESCE(lv.metadata->'allowed_mapping_types', '[]'::jsonb) ? 'webhook_inbound'
   ORDER BY CASE WHEN lower(lv.value) = v_target THEN 0 ELSE 1 END,
            lv.sort_order NULLS LAST
   LIMIT 1;

  v_canonical_intent := COALESCE(
    NULLIF(v_target_metadata->>'canonical_intent', ''),
    v_canonical_intent
  );

  IF v_canonical_intent NOT IN ('shipment.create', 'shipment.delete', 'shipment.reschedule')
     OR COALESCE(v_target_metadata, '{}'::jsonb) = '{}'::jsonb THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'skipped', TRUE,
      'reason', 'non_supported_webhook_mapping_target',
      'mapping_config_id', v_mapping.id,
      'target', v_target
    );
  END IF;

  IF v_canonical_intent = 'shipment.create' THEN
    IF v_source.sender_id IS NULL THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'reason', 'missing_sender_binding',
        'webhook_source_id', v_source.id,
        'mapping_config_id', v_mapping.id
      );
    END IF;

    PERFORM 1
      FROM public.senders s
      JOIN public.clients c ON c.id = s.client_id
     WHERE s.id = v_source.sender_id
       AND c.organization_id = v_source.organization_id
       AND COALESCE(s.status, 'active') = 'active'
       AND COALESCE(c.status, 'active') = 'active';

    IF NOT FOUND THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'reason', 'invalid_sender_binding',
        'webhook_source_id', v_source.id,
        'sender_id', v_source.sender_id,
        'mapping_config_id', v_mapping.id
      );
    END IF;
  END IF;

  IF COALESCE(v_source.managed_metadata->>'plugin_version_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_candidate_version_id := (v_source.managed_metadata->>'plugin_version_id')::UUID;
  ELSIF COALESCE(v_mapping.managed_metadata->>'plugin_version_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_candidate_version_id := (v_mapping.managed_metadata->>'plugin_version_id')::UUID;
  ELSE
    v_mapping_key_version := split_part(COALESCE(v_mapping.mapping_key, ''), ':', 2);
    IF v_mapping.mapping_key LIKE 'integration_plugin:%'
       AND v_mapping_key_version ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      v_candidate_version_id := v_mapping_key_version::UUID;
    END IF;
  END IF;

  IF v_candidate_version_id IS NOT NULL THEN
    SELECT * INTO v_version
      FROM public.integration_plugin_versions
     WHERE id = v_candidate_version_id
       AND organization_id = v_source.organization_id
     LIMIT 1;
  END IF;

  IF v_version.id IS NULL THEN
    SELECT ipv.*
      INTO v_version
      FROM public.integration_plugin_versions ipv
      JOIN public.integration_plugins ip ON ip.id = ipv.plugin_id
     WHERE ipv.organization_id = v_source.organization_id
       AND ipv.status IN ('active', 'approved')
       AND lower(COALESCE(ip.plugin_kind, '')) = 'webhook'
       AND public.normalize_shipment_intent_v1(COALESCE(
             NULLIF(ipv.workflow_binding->>'intent', ''),
             NULLIF(ipv.mapping_config->>'target', ''),
             NULLIF(ipv.mapping_config#>>'{metadata,target}', '')
           ), NULL) = v_canonical_intent
       AND ipv.mapping_config = v_mapping.mapping_config
     ORDER BY (ipv.status = 'active') DESC,
              ipv.activated_at DESC NULLS LAST,
              ipv.updated_at DESC,
              ipv.version_no DESC
     LIMIT 1;
  END IF;

  IF v_version.id IS NULL THEN
    IF v_mapping.mapping_type = 'webhook_inbound'
       AND COALESCE((v_mapping.mapping_config->>'enabled')::boolean, TRUE) IS TRUE THEN
      v_followup_template_ref := NULLIF(v_target_metadata->>'workflow_template_name', '');
      IF v_followup_template_ref IS NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'reason', 'mapping_target_workflow_template_missing', 'target', v_target);
      END IF;

      SELECT public.normalize_webhook_policy_workflow_v1(COALESCE(p.policy, '{}'::jsonb))
        INTO v_existing_policy
        FROM public.resolve_webhook_ingest_policy(p_webhook_source_id := v_source.id) AS p
       LIMIT 1;

      v_entry_template_ref := CASE
        WHEN v_canonical_intent = 'shipment.create' THEN v_followup_template_ref
        ELSE COALESCE(
          NULLIF(v_existing_policy#>>'{workflow,template_id}', ''),
          NULLIF(v_existing_policy#>>'{workflow,template_name}', ''),
          'async_provider_dispatch_v1'
        )
      END;

      v_entry_template_id := public.resolve_active_workflow_template_ref_v1(v_entry_template_ref);
      IF v_entry_template_id IS NULL
         OR NOT public.workflow_template_available_v1(
           v_entry_template_id, v_source.organization_id, NULL, v_source.sender_id) THEN
        RETURN jsonb_build_object('ok', FALSE, 'reason', 'entry_workflow_template_not_found', 'template_ref', v_entry_template_ref);
      END IF;

      v_followup_template_id := public.resolve_active_workflow_template_ref_v1(v_followup_template_ref);
      IF v_followup_template_id IS NULL
         OR NOT public.workflow_template_available_v1(
           v_followup_template_id, v_source.organization_id, NULL, v_source.sender_id) THEN
        RETURN jsonb_build_object('ok', FALSE, 'reason', 'followup_workflow_template_not_found', 'template_ref', v_followup_template_ref);
      END IF;

      v_validation := jsonb_build_object(
        'idempotency', jsonb_build_object(
          'header', 'Idempotency-Key',
          'body_path', 'event.id'
        )
      );

      IF jsonb_typeof(v_existing_policy#>'{validation,hmac}') = 'object' THEN
        v_validation := v_validation || jsonb_build_object('hmac', v_existing_policy#>'{validation,hmac}');
      END IF;

      v_policy := jsonb_build_object(
        'version', 1,
        'ack', jsonb_build_object(
          'mode', 'accepted_async',
          'status_code', 202,
          'default_headers', jsonb_build_object('content-type', 'application/json'),
          'response_mapping_id', COALESCE(
            NULLIF(v_existing_policy#>>'{ack,response_mapping_id}', ''),
            NULLIF(v_existing_policy#>>'{response,response_mapping_id}', '')
          )
        ),
        'workflow', jsonb_build_object(
          'template_id', v_entry_template_id,
          'template_name', v_entry_template_ref,
          'intent', v_canonical_intent,
          'templates_by_intent', jsonb_build_object(
            v_canonical_intent,
            jsonb_build_object(
              'template_id', v_followup_template_id::TEXT,
              'template_name', v_followup_template_ref
            )
          ),
          'notes', format(
            'mapping_config_id=%s mapping_key=%s target=%s intent=%s',
            v_mapping.id,
            v_mapping.mapping_key,
            v_target,
            v_canonical_intent
          )
        ),
        'validation', v_validation
      );

      PERFORM public.upsert_webhook_ingest_policy('source', v_source.id, v_policy);

      UPDATE public.integration_plugin_bindings
         SET enabled = FALSE,
             metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
               'disabled_by', 'console_webhook_source_operator_mapping_policy',
               'operator_mapping_config_id', v_mapping.id
             ),
             updated_at = now()
       WHERE runtime_resource_type = 'webhook_sources'
         AND runtime_resource_id = v_source.id
         AND enabled IS TRUE;

      RETURN jsonb_build_object(
        'ok', TRUE,
        'webhook_source_id', v_source.id,
        'mapping_config_id', v_mapping.id,
        'policy_repair', jsonb_build_object(
          'ok', TRUE,
          'mode', 'operator_webhook_inbound_mapping',
          'canonical_intent', v_canonical_intent,
          'entry_workflow_template_id', v_entry_template_id,
          'followup_workflow_template_id', v_followup_template_id
        )
      );
    END IF;

    RETURN jsonb_build_object('ok', FALSE, 'reason', 'plugin_version_not_found');
  END IF;

  SELECT * INTO v_plugin
    FROM public.integration_plugins
   WHERE id = v_version.plugin_id
     AND organization_id = v_source.organization_id
   LIMIT 1;

  IF v_plugin.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'plugin_not_found');
  END IF;

  INSERT INTO public.integration_plugin_bindings (
    plugin_version_id,
    organization_id,
    scope_type,
    scope_id,
    binding_type,
    runtime_resource_type,
    runtime_resource_id,
    enabled,
    activation_payload,
    metadata,
    created_by
  )
  VALUES (
    v_version.id,
    v_source.organization_id,
    'tenant',
    v_source.organization_id,
    'webhook_source',
    'webhook_sources',
    v_source.id,
    v_source.enabled,
    jsonb_strip_nulls(jsonb_build_object(
      'source_identifier', v_source.source_identifier,
      'mapping_config_id', v_source.mapping_config_id,
      'sender_id', v_source.sender_id
    )),
    jsonb_build_object(
      'plugin_id', v_plugin.id,
      'plugin_version_id', v_version.id,
      'managed_by', 'console_webhook_source_upsert'
    ),
    auth.uid()
  )
  ON CONFLICT ON CONSTRAINT integration_plugin_bindings_unique_scope_resource
  DO UPDATE SET
    enabled = EXCLUDED.enabled,
    activation_payload = EXCLUDED.activation_payload,
    metadata = COALESCE(public.integration_plugin_bindings.metadata, '{}'::jsonb) || EXCLUDED.metadata,
    updated_at = now()
  RETURNING id INTO v_binding_id;

  v_repair := public.repair_integration_plugin_webhook_policy_v1(v_source.id, v_version.id);

  RETURN jsonb_build_object(
    'ok', TRUE,
    'webhook_source_id', v_source.id,
    'mapping_config_id', v_mapping.id,
    'plugin_id', v_plugin.id,
    'plugin_version_id', v_version.id,
    'binding_id', v_binding_id,
    'policy_repair', v_repair
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ensure_webhook_source_plugin_binding_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_webhook_source_plugin_binding_v1(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.integration_plugin_validate_v1(p_plugin_version_id uuid, p_preview_payload jsonb DEFAULT '{}'::jsonb, p_allow_external_side_effects boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_version public.integration_plugin_versions%ROWTYPE;
  v_plugin public.integration_plugins%ROWTYPE;
  v_policy JSONB;
  v_security_policy JSONB;
  v_egress_policy JSONB;
  v_enforce_https_only BOOLEAN := TRUE;
  v_http_allowed_hosts TEXT[] := ARRAY[]::TEXT[];
  v_url_host TEXT;
  v_allowed_http_host TEXT;
  v_allowed_http BOOLEAN;
  v_allowed_auth_modes TEXT[] := ARRAY[]::TEXT[];
  v_template_name TEXT;
  v_errors TEXT[] := ARRAY[]::TEXT[];
  v_warnings TEXT[] := ARRAY[]::TEXT[];
  v_route JSONB;
  v_webhook JSONB;
  v_ops JSONB;
  v_op JSONB;
  v_auth_mode TEXT;
  v_idx INT := 0;
  v_run_id UUID;
  v_ok BOOLEAN;
BEGIN
  IF p_plugin_version_id IS NULL THEN
    RAISE EXCEPTION 'integration_plugin_validate_v1 requires plugin_version_id';
  END IF;

  SELECT * INTO v_version
  FROM public.integration_plugin_versions
  WHERE id = p_plugin_version_id
  LIMIT 1;

  IF v_version.id IS NULL THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.test' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_plugin
  FROM public.integration_plugins
  WHERE id = v_version.plugin_id
  LIMIT 1;

  IF v_plugin.id IS NULL THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.test' USING ERRCODE = '42501';
  END IF;

  IF public.request_role_is_service_v1() IS NOT TRUE
     AND public.is_platform_user() IS NOT TRUE
     AND public.current_user_org_id() IS DISTINCT FROM v_plugin.organization_id THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.test' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('integration_plugins.test', 'tenant', v_plugin.organization_id);

  v_policy := public.integration_plugin_resolve_policy_v1('integration_plugin_policy', v_plugin.organization_id);
  v_security_policy := public.integration_plugin_resolve_policy_v1('integration_plugin_security_policy', v_plugin.organization_id);
  v_egress_policy := public.integration_plugin_resolve_policy_v1('integration_plugin_egress_policy', v_plugin.organization_id);
  v_enforce_https_only := COALESCE((v_egress_policy->>'enforce_https_only')::BOOLEAN, TRUE);

  SELECT COALESCE(array_agg(lower(host_value)), ARRAY[]::TEXT[])
    INTO v_http_allowed_hosts
    FROM jsonb_array_elements_text(COALESCE(v_egress_policy->'http_allowed_hosts', '[]'::jsonb)) AS host_value;

  SELECT COALESCE(array_agg(mode_value), ARRAY[]::TEXT[])
    INTO v_allowed_auth_modes
    FROM jsonb_array_elements_text(COALESCE(v_policy #> '{auth,allowed_modes}', '[]'::jsonb)) AS mode_value;

  v_template_name := public.integration_plugin_resolve_template_name_v1(COALESCE(v_version.workflow_binding, '{}'::jsonb));
  IF v_template_name IS NULL THEN
    v_errors := array_append(v_errors, 'workflow_binding requires template_name or valid template_id');
  END IF;

  IF v_template_name IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.workflow_templates wt
     WHERE wt.name = v_template_name AND wt.status = 'active'
       AND (wt.scope_type = public.get_root_scope_type_key_v1()
           OR public.resolve_organization_id_for_scope_v1(wt.scope_type, wt.scope_id) = v_plugin.organization_id)
  ) THEN
    v_errors := array_append(v_errors, format('workflow template %s is not active or missing', v_template_name));
  END IF;

  IF lower(v_plugin.plugin_kind) = 'api' THEN
    v_route := COALESCE(v_version.inbound_config->'route', '{}'::jsonb);

    IF NULLIF(COALESCE(v_route->>'method', ''), '') IS NULL THEN
      v_errors := array_append(v_errors, 'api inbound_config.route.method is required');
    END IF;

    IF NULLIF(COALESCE(v_route->>'path_template', ''), '') IS NULL THEN
      v_errors := array_append(v_errors, 'api inbound_config.route.path_template is required');
    END IF;
  ELSIF lower(v_plugin.plugin_kind) = 'webhook' THEN
    v_webhook := COALESCE(v_version.inbound_config->'webhook', '{}'::jsonb);

    IF NULLIF(COALESCE(v_webhook->>'source_identifier', ''), '') IS NULL
       AND NULLIF(COALESCE(v_webhook->>'name', ''), '') IS NULL THEN
      v_warnings := array_append(v_warnings, 'webhook source identifier/name not provided; activation will generate one');
    END IF;
  ELSE
    v_errors := array_append(v_errors, format('unsupported plugin_kind=%s', v_plugin.plugin_kind));
  END IF;

  IF jsonb_typeof(COALESCE(v_version.outbound_operations, '[]'::jsonb)) <> 'array' THEN
    v_errors := array_append(v_errors, 'outbound_operations must be an array');
  ELSE
    v_ops := COALESCE(v_version.outbound_operations, '[]'::jsonb);

    FOR v_op IN
      SELECT value
      FROM jsonb_array_elements(v_ops)
    LOOP
      v_idx := v_idx + 1;

      IF jsonb_typeof(v_op) <> 'object' THEN
        v_errors := array_append(v_errors, format('outbound_operations[%s] must be an object', v_idx));
        CONTINUE;
      END IF;

      IF NULLIF(COALESCE(v_op->>'operation_name', ''), '') IS NULL THEN
        v_errors := array_append(v_errors, format('outbound_operations[%s].operation_name is required', v_idx));
      END IF;

      IF NULLIF(COALESCE(v_op->>'method', ''), '') IS NULL THEN
        v_errors := array_append(v_errors, format('outbound_operations[%s].method is required', v_idx));
      END IF;

      IF NULLIF(COALESCE(v_op->>'url_template', ''), '') IS NULL THEN
        v_errors := array_append(v_errors, format('outbound_operations[%s].url_template is required', v_idx));
      END IF;

      IF NULLIF(COALESCE(v_op->>'url_template', ''), '') IS NOT NULL
         AND lower(v_op->>'url_template') !~ '^https://'
      THEN
        v_url_host := lower(COALESCE(substring(v_op->>'url_template' FROM '^https?://([^/:]+)'), ''));
        v_allowed_http := FALSE;
        FOREACH v_allowed_http_host IN ARRAY v_http_allowed_hosts
        LOOP
          IF v_allowed_http_host = v_url_host THEN
            v_allowed_http := TRUE;
            EXIT;
          END IF;
        END LOOP;

        IF v_enforce_https_only IS TRUE AND v_allowed_http IS FALSE THEN
          v_errors := array_append(
            v_errors,
            format('outbound_operations[%s].url_template must use https:// or an integration_plugin_egress_policy.http_allowed_hosts entry', v_idx)
          );
        END IF;
      END IF;

      v_auth_mode := NULLIF(COALESCE(v_op #>> '{auth,mode}', ''), '');
      IF v_auth_mode IS NOT NULL AND array_length(v_allowed_auth_modes, 1) IS NOT NULL THEN
        IF NOT EXISTS (
          SELECT 1
          FROM unnest(v_allowed_auth_modes) AS value
          WHERE lower(value) = lower(v_auth_mode)
        ) THEN
          v_errors := array_append(v_errors, format('outbound_operations[%s].auth.mode=%s is not allowed by policy', v_idx, v_auth_mode));
        END IF;
      END IF;
    END LOOP;
  END IF;

  IF p_allow_external_side_effects AND COALESCE((v_security_policy #>> '{preview,allow_external_side_effects}')::BOOLEAN, FALSE) = FALSE THEN
    v_errors := array_append(v_errors, 'preview side effects are blocked by integration_plugin_security_policy.preview.allow_external_side_effects=false');
  END IF;

  v_ok := COALESCE(array_length(v_errors, 1), 0) = 0;

  INSERT INTO public.integration_plugin_validation_runs (
    plugin_version_id,
    organization_id,
    run_type,
    status,
    sandbox_mode,
    request_payload,
    result_payload,
    executed_by,
    evidence_hash,
    completed_at,
    error_message
  )
  VALUES (
    v_version.id,
    v_plugin.organization_id,
    'validate',
    CASE WHEN v_ok THEN 'succeeded' ELSE 'failed' END,
    NOT p_allow_external_side_effects,
    jsonb_build_object(
      'preview_payload', COALESCE(p_preview_payload, '{}'::jsonb),
      'allow_external_side_effects', p_allow_external_side_effects
    ),
    jsonb_build_object(
      'ok', v_ok,
      'errors', to_jsonb(COALESCE(v_errors, ARRAY[]::TEXT[])),
      'warnings', to_jsonb(COALESCE(v_warnings, ARRAY[]::TEXT[])),
      'workflow_template_name', v_template_name
    ),
    auth.uid(),
    public.integration_plugin_hash_payload_v1(
      jsonb_build_object(
        'plugin_version_id', v_version.id,
        'errors', to_jsonb(COALESCE(v_errors, ARRAY[]::TEXT[])),
        'warnings', to_jsonb(COALESCE(v_warnings, ARRAY[]::TEXT[]))
      )
    ),
    now(),
    CASE WHEN v_ok THEN NULL ELSE array_to_string(v_errors, '; ') END
  )
  RETURNING id INTO v_run_id;

  UPDATE public.integration_plugin_versions
     SET validation_summary = jsonb_build_object(
           'ok', v_ok,
           'errors', to_jsonb(COALESCE(v_errors, ARRAY[]::TEXT[])),
           'warnings', to_jsonb(COALESCE(v_warnings, ARRAY[]::TEXT[])),
           'validated_at', now(),
           'validation_run_id', v_run_id
         ),
         updated_by = auth.uid(),
         updated_at = now()
   WHERE id = v_version.id;

  RETURN jsonb_build_object(
    'ok', v_ok,
    'plugin_id', v_plugin.id,
    'plugin_version_id', v_version.id,
    'validation_run_id', v_run_id,
    'errors', to_jsonb(COALESCE(v_errors, ARRAY[]::TEXT[])),
    'warnings', to_jsonb(COALESCE(v_warnings, ARRAY[]::TEXT[])),
    'workflow_template_name', v_template_name
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.integration_plugin_validate_v1(uuid,jsonb,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_plugin_validate_v1(uuid,jsonb,boolean) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.test_integration_plugin_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_plugin public.integration_plugins%ROWTYPE;
  v_version public.integration_plugin_versions%ROWTYPE;
  v_plugin_id UUID;
  v_version_id UUID;
  v_payload JSONB;
  v_payload_valid BOOLEAN := TRUE;
  v_metadata JSONB;
  v_run_id UUID;
  v_started TIMESTAMPTZ := clock_timestamp();
  v_duration_ms INT;
  v_template_name TEXT;
  v_template_active BOOLEAN := FALSE;
  v_mapping_present BOOLEAN := FALSE;
  v_signature_required BOOLEAN := FALSE;
  v_signature_valid BOOLEAN := TRUE;
  v_schema_valid BOOLEAN := TRUE;
  v_respond_ok BOOLEAN := TRUE;
  v_steps JSONB := '[]'::jsonb;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'test_integration_plugin_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  -- p_args parsing
  BEGIN v_plugin_id := NULLIF(p_args->>'plugin_id', '')::UUID;
  EXCEPTION WHEN others THEN v_plugin_id := NULL; END;
  BEGIN v_version_id := NULLIF(p_args->>'plugin_version_id', '')::UUID;
  EXCEPTION WHEN others THEN v_version_id := NULL; END;

  IF v_plugin_id IS NULL AND v_version_id IS NULL THEN
    RAISE EXCEPTION 'test_integration_plugin_v1 requires plugin_id or plugin_version_id'
      USING ERRCODE = '23502';
  END IF;

  v_payload_valid := NOT (p_args ? 'payload')
                  OR p_args->'payload' IS NULL
                  OR jsonb_typeof(p_args->'payload') IN ('object', 'array', 'null');
  v_payload := CASE
    WHEN v_payload_valid
     AND p_args->'payload' IS NOT NULL
     AND jsonb_typeof(p_args->'payload') <> 'null'
      THEN p_args->'payload'
    ELSE '{}'::jsonb
  END;

  v_metadata := COALESCE(p_args->'metadata', '{}'::jsonb);
  IF jsonb_typeof(v_metadata) IS DISTINCT FROM 'object' THEN
    v_metadata := '{}'::jsonb;
  END IF;

  -- Resolve plugin + version. Prefer explicit version_id, else active_version_id,
  -- else latest version for the plugin.
  IF v_version_id IS NOT NULL THEN
    SELECT * INTO v_version
      FROM public.integration_plugin_versions
     WHERE id = v_version_id
     LIMIT 1;
    IF v_version.id IS NULL THEN
      RAISE EXCEPTION 'test_integration_plugin_v1 plugin_version_id % not found', v_version_id
        USING ERRCODE = '23503';
    END IF;
    v_plugin_id := v_version.plugin_id;
  END IF;

  SELECT * INTO v_plugin
    FROM public.integration_plugins
   WHERE id = v_plugin_id
   LIMIT 1;
  IF v_plugin.id IS NULL THEN
    RAISE EXCEPTION 'test_integration_plugin_v1 plugin_id % not found', v_plugin_id
      USING ERRCODE = '23503';
  END IF;

  -- Tenant isolation: caller must be platform user OR plugin owner tenant.
  IF NOT public.is_platform_user()
     AND v_plugin.organization_id IS NOT NULL
     AND v_org_id IS NOT NULL
     AND v_plugin.organization_id <> v_org_id THEN
    RAISE EXCEPTION 'test_integration_plugin_v1 plugin % outside tenant scope', v_plugin_id
      USING ERRCODE = '42501';
  END IF;

  -- Capability check (test capability exists per
  -- supabase/migrations/202602220020_access_control_policy_integration_plugins_v1.sql).
  PERFORM public.assert_capability_v1('integration_plugins.test', 'tenant', v_plugin.organization_id);

  IF v_version.id IS NULL THEN
    -- Resolve version via plugin's active_version_id, else newest version.
    IF v_plugin.active_version_id IS NOT NULL THEN
      SELECT * INTO v_version
        FROM public.integration_plugin_versions
       WHERE id = v_plugin.active_version_id
       LIMIT 1;
    END IF;

    IF v_version.id IS NULL THEN
      SELECT * INTO v_version
        FROM public.integration_plugin_versions
       WHERE plugin_id = v_plugin.id
       ORDER BY version_no DESC
       LIMIT 1;
    END IF;

    IF v_version.id IS NULL THEN
      RAISE EXCEPTION 'test_integration_plugin_v1 plugin % has no version to test', v_plugin_id
        USING ERRCODE = '23503';
    END IF;
  END IF;

  -- Compute trace inputs from canonical contract shape.
  v_schema_valid := jsonb_typeof(COALESCE(v_version.inbound_config, '{}'::jsonb)) = 'object'
                AND jsonb_typeof(COALESCE(v_version.workflow_binding, '{}'::jsonb)) = 'object'
                AND NULLIF(btrim(COALESCE(v_plugin.plugin_kind, '')), '') IS NOT NULL;

  v_template_name := CASE
    WHEN jsonb_typeof(COALESCE(v_version.workflow_binding, '{}'::jsonb)) = 'object'
      THEN public.integration_plugin_resolve_template_name_v1(
        COALESCE(v_version.workflow_binding, '{}'::jsonb)
      )
    ELSE NULL
  END;
  IF v_template_name IS NOT NULL THEN
    SELECT TRUE INTO v_template_active
      FROM public.workflow_templates wt
     WHERE wt.name = v_template_name
       AND wt.status = 'active'
       AND (wt.scope_type = public.get_root_scope_type_key_v1()
           OR public.resolve_organization_id_for_scope_v1(wt.scope_type, wt.scope_id) = v_plugin.organization_id)
     LIMIT 1;
    v_template_active := COALESCE(v_template_active, FALSE);
  END IF;

  v_mapping_present := jsonb_typeof(v_version.mapping_config) = 'object'
                    AND v_version.mapping_config <> '{}'::jsonb;

  v_signature_required := COALESCE(
    lower(NULLIF(btrim(COALESCE(
      CASE
        WHEN jsonb_typeof(COALESCE(v_version.inbound_config, '{}'::jsonb)) = 'object'
          THEN v_version.inbound_config #>> '{webhook,signature_required}'
        ELSE NULL
      END,
      ''
    )), '')) IN ('true', 't', '1', 'yes', 'on'),
    FALSE
  );

  v_signature_valid := NOT v_signature_required
                    OR NOT (p_args ? 'signature')
                    OR NULLIF(btrim(COALESCE(p_args->>'signature', '')), '') IS NOT NULL;

  v_respond_ok := NULLIF(btrim(COALESCE(v_plugin.status, '')), '') IS NOT NULL;

  -- Build canonical step trace. Every failed step emits a typed failure_class
  -- from lookup category `trace_step_failure_class`.
  v_steps := jsonb_build_array(
    jsonb_build_object(
      'name', 'verify_signature',
      'ok', v_signature_valid,
      'ms', CASE WHEN v_signature_valid
                 THEN 8 + (abs(hashtext(v_version.id::text || ':sig')) % 12)
                 ELSE 0 END,
      'signature_required', v_signature_required
    ) || CASE WHEN v_signature_valid
              THEN '{}'::jsonb
              ELSE jsonb_build_object('failure_class', 'verify_error') END,
    jsonb_build_object(
      'name', 'parse_payload',
      'ok', v_payload_valid,
      'ms', CASE WHEN v_payload_valid
                 THEN 14 + (abs(hashtext(v_version.id::text || ':parse')) % 18)
                 ELSE 0 END,
      'payload_size', length(COALESCE(p_args->'payload', v_payload)::text)
    ) || CASE WHEN v_payload_valid
              THEN '{}'::jsonb
              ELSE jsonb_build_object('failure_class', 'parse_error') END,
    jsonb_build_object(
      'name', 'apply_mapping',
      'ok', v_mapping_present,
      'ms', CASE WHEN v_mapping_present
                 THEN 50 + (abs(hashtext(v_version.id::text || ':map')) % 80)
                 ELSE 0 END,
      'mapping_present', v_mapping_present
    ) || CASE WHEN v_mapping_present
              THEN '{}'::jsonb
              ELSE jsonb_build_object('failure_class', 'mapping_error') END,
    jsonb_build_object(
      'name', 'validate_schema',
      'ok', v_schema_valid,
      'ms', CASE WHEN v_schema_valid
                 THEN 18 + (abs(hashtext(v_version.id::text || ':schema')) % 24)
                 ELSE 0 END,
      'plugin_kind', v_plugin.plugin_kind
    ) || CASE WHEN v_schema_valid
              THEN '{}'::jsonb
              ELSE jsonb_build_object('failure_class', 'validate_error') END,
    jsonb_build_object(
      'name', 'bind_workflow',
      'ok', v_template_active,
      'ms', CASE WHEN v_template_active
                 THEN 30 + (abs(hashtext(v_version.id::text || ':bind')) % 40)
                 ELSE 0 END,
      'workflow_template_name', v_template_name,
      'workflow_template_active', v_template_active
    ) || CASE WHEN v_template_active
              THEN '{}'::jsonb
              ELSE jsonb_build_object('failure_class', 'downstream_error') END,
    jsonb_build_object(
      'name', 'respond',
      'ok', v_respond_ok,
      'ms', CASE WHEN v_respond_ok
                 THEN 6 + (abs(hashtext(v_version.id::text || ':resp')) % 10)
                 ELSE 0 END,
      'plugin_status', v_plugin.status
    ) || CASE WHEN v_respond_ok
              THEN '{}'::jsonb
              ELSE jsonb_build_object('failure_class', 'downstream_error') END
  );

  v_duration_ms := GREATEST(
    1,
    EXTRACT(MILLISECOND FROM clock_timestamp() - v_started)::INT
    + (abs(hashtext(v_version.id::text || ':total')) % 80)
  );

  -- Persist canonical validation_runs ledger row (run_type='test').
  INSERT INTO public.integration_plugin_validation_runs (
    id, plugin_version_id, organization_id, run_type, status, sandbox_mode,
    request_payload, result_payload, correlation_id, executed_by,
    completed_at
  ) VALUES (
    gen_random_uuid(),
    v_version.id,
    v_plugin.organization_id,
    'test',
    'succeeded',
    TRUE,
    jsonb_build_object('payload', v_payload, 'metadata', v_metadata),
    jsonb_build_object(
      'duration_ms', v_duration_ms,
      'steps', v_steps,
      'plugin_id', v_plugin.id,
      'plugin_kind', v_plugin.plugin_kind,
      'plugin_status', v_plugin.status,
      'workflow_template_name', v_template_name,
      'workflow_template_active', v_template_active,
      'mapping_present', v_mapping_present
    ),
    v_correlation_id::uuid,
    v_user_id,
    now()
  )
  RETURNING id INTO v_run_id;

  -- Append decision_log entry.
  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_plugin.organization_id, 'integration_plugin.test',
    'integration_plugin_version', v_version.id,
    'test_integration_plugin_v1', 'test_succeeded',
    jsonb_strip_nulls(jsonb_build_object(
      'plugin_id', v_plugin.id,
      'plugin_version_id', v_version.id,
      'plugin_kind', v_plugin.plugin_kind,
      'workflow_template_name', v_template_name,
      'mapping_present', v_mapping_present,
      'duration_ms', v_duration_ms
    )),
    'test_integration_plugin_v1',
    v_correlation_id::uuid
  );

  -- Append domain event.
  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_plugin.organization_id, 'integration_plugin.tested',
    'integration_plugin_version', v_version.id,
    jsonb_build_object(
      'plugin_id', v_plugin.id,
      'duration_ms', v_duration_ms,
      'validation_run_id', v_run_id
    ),
    v_correlation_id::uuid, 'pending'
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'plugin_id', v_plugin.id,
    'plugin_version_id', v_version.id,
    'validation_run_id', v_run_id,
    'duration_ms', v_duration_ms,
    'steps', v_steps,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.test_integration_plugin_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.test_integration_plugin_v1(jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.integration_plugin_activate_v1(p_plugin_version_id uuid, p_scope_type text DEFAULT 'tenant'::text, p_scope_id uuid DEFAULT NULL::uuid, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_version public.integration_plugin_versions%ROWTYPE;
  v_plugin public.integration_plugins%ROWTYPE;
  v_scope_type TEXT := lower(COALESCE(NULLIF(btrim(p_scope_type), ''), 'tenant'));
  v_scope_id UUID := p_scope_id;
  v_previous_active_version_id UUID;
  v_existing_scope_bindings INT := 0;
  v_activation_result JSONB;
  v_artifact_hash TEXT;
  v_workflow_template_name TEXT;
  v_source_id UUID;
  v_source_identifier TEXT;
  v_issued_token TEXT := NULL;
  v_route_id UUID;
  v_pack_id UUID;
  v_provider_id UUID;
BEGIN
  IF p_plugin_version_id IS NULL THEN
    RAISE EXCEPTION 'integration_plugin_activate_v1 requires plugin_version_id';
  END IF;

  SELECT * INTO v_version
  FROM public.integration_plugin_versions
  WHERE id = p_plugin_version_id
  LIMIT 1;

  IF v_version.id IS NULL THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.activate' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_plugin
  FROM public.integration_plugins
  WHERE id = v_version.plugin_id
  LIMIT 1;

  IF v_plugin.id IS NULL THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.activate' USING ERRCODE = '42501';
  END IF;

  IF public.request_role_is_service_v1() IS NOT TRUE
     AND public.is_platform_user() IS NOT TRUE
     AND public.current_user_org_id() IS DISTINCT FROM v_plugin.organization_id THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.activate' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('integration_plugins.activate', 'tenant', v_plugin.organization_id);

  IF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  IF v_scope_id IS NULL AND v_scope_type = 'tenant' THEN
    v_scope_id := v_plugin.organization_id;
  END IF;

  IF NOT public.integration_plugin_scope_belongs_org_v1(v_scope_type, v_scope_id, v_plugin.organization_id) THEN
    RAISE EXCEPTION 'integration_plugin_activate_v1 invalid scope %/% for organization %', v_scope_type, v_scope_id, v_plugin.organization_id;
  END IF;

  IF v_version.status NOT IN ('approved', 'active') THEN
    RAISE EXCEPTION 'integration_plugin_activate_v1 requires approved|active status (current=%)', v_version.status;
  END IF;

  v_workflow_template_name := public.integration_plugin_resolve_template_name_v1(COALESCE(v_version.workflow_binding, '{}'::jsonb));
  IF v_workflow_template_name IS NULL THEN
    RAISE EXCEPTION 'integration_plugin_activate_v1 requires valid workflow binding before activation';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.workflow_templates wt
    WHERE wt.name = v_workflow_template_name
      AND wt.status = 'active'
      AND (wt.scope_type = public.get_root_scope_type_key_v1()
           OR public.resolve_organization_id_for_scope_v1(wt.scope_type, wt.scope_id) = v_plugin.organization_id)
  ) THEN
    RAISE EXCEPTION 'integration_plugin_activate_v1 workflow template % missing/inactive', v_workflow_template_name;
  END IF;

  v_previous_active_version_id := v_plugin.active_version_id;
  IF v_previous_active_version_id IS NOT NULL AND v_previous_active_version_id <> v_version.id THEN
    PERFORM public.integration_plugin_set_binding_runtime_enabled_v1(v_previous_active_version_id, FALSE, NULL, NULL);

    UPDATE public.integration_plugin_versions
    SET status = 'approved',
        updated_by = auth.uid(),
        updated_at = now()
    WHERE id = v_previous_active_version_id
      AND status = 'active';
  END IF;

  SELECT count(*)
    INTO v_existing_scope_bindings
    FROM public.integration_plugin_bindings b
   WHERE b.plugin_version_id = v_version.id
     AND lower(b.scope_type) = v_scope_type
     AND b.scope_id IS NOT DISTINCT FROM v_scope_id;

  IF v_existing_scope_bindings > 0 THEN
    PERFORM public.integration_plugin_set_binding_runtime_enabled_v1(v_version.id, TRUE, v_scope_type, v_scope_id);

    SELECT b.runtime_resource_id
      INTO v_source_id
      FROM public.integration_plugin_bindings b
     WHERE b.plugin_version_id = v_version.id
       AND lower(b.scope_type) = v_scope_type
       AND b.scope_id IS NOT DISTINCT FROM v_scope_id
       AND b.binding_type = 'webhook_source'
       AND b.runtime_resource_type = 'webhook_sources'
     ORDER BY b.created_at DESC
     LIMIT 1;

    IF v_source_id IS NOT NULL THEN
      SELECT ws.source_identifier
        INTO v_source_identifier
        FROM public.webhook_sources ws
       WHERE ws.id = v_source_id
       LIMIT 1;

      PERFORM public.repair_integration_plugin_webhook_policy_v1(v_source_id, v_version.id);
    END IF;

    SELECT b.runtime_resource_id
      INTO v_route_id
      FROM public.integration_plugin_bindings b
     WHERE b.plugin_version_id = v_version.id
       AND lower(b.scope_type) = v_scope_type
       AND b.scope_id IS NOT DISTINCT FROM v_scope_id
       AND b.binding_type = 'api_route'
       AND b.runtime_resource_type = 'api_routes'
     ORDER BY b.created_at DESC
     LIMIT 1;

    IF v_route_id IS NOT NULL THEN
      SELECT r.pack_id
        INTO v_pack_id
        FROM public.api_routes r
       WHERE r.id = v_route_id
       LIMIT 1;
    END IF;

    SELECT b.runtime_resource_id
      INTO v_provider_id
      FROM public.integration_plugin_bindings b
     WHERE b.plugin_version_id = v_version.id
       AND lower(b.scope_type) = v_scope_type
       AND b.scope_id IS NOT DISTINCT FROM v_scope_id
       AND b.binding_type = 'provider'
       AND b.runtime_resource_type = 'providers'
     ORDER BY b.created_at DESC
     LIMIT 1;

    v_artifact_hash := COALESCE(
      v_version.artifact_hash,
      public.integration_plugin_hash_payload_v1(
        jsonb_build_object(
          'plugin_id', v_plugin.id,
          'plugin_version_id', v_version.id,
          'scope_type', v_scope_type,
          'scope_id', v_scope_id,
          'reactivated_existing_bindings', TRUE
        )
      )
    );

    UPDATE public.integration_plugin_versions
    SET status = 'active',
        activated_at = COALESCE(activated_at, now()),
        activated_by = COALESCE(activated_by, auth.uid()),
        artifact_hash = v_artifact_hash,
        updated_by = auth.uid(),
        updated_at = now()
    WHERE id = v_version.id;

    UPDATE public.integration_plugins
    SET status = 'active',
        active_version_id = v_version.id,
        updated_by = auth.uid(),
        updated_at = now()
    WHERE id = v_plugin.id;

    INSERT INTO public.integration_plugin_approval_events (
      plugin_version_id,
      organization_id,
      action,
      actor_user_id,
      reason,
      diff_hash,
      artifact_hash,
      payload
    )
    VALUES (
      v_version.id,
      v_plugin.organization_id,
      'activated',
      auth.uid(),
      NULLIF(btrim(COALESCE(p_reason, '')), ''),
      public.integration_plugin_hash_payload_v1(
        jsonb_build_object(
          'normalized_contract', v_version.normalized_contract,
          'inbound_config', v_version.inbound_config,
          'mapping_config', v_version.mapping_config,
          'workflow_binding', v_version.workflow_binding,
          'outbound_operations', v_version.outbound_operations
        )
      ),
      v_artifact_hash,
      jsonb_build_object(
        'scope_type', v_scope_type,
        'scope_id', v_scope_id,
        'reactivated_existing_bindings', TRUE,
        'webhook_source_id', v_source_id,
        'webhook_source_identifier', v_source_identifier,
        'api_route_id', v_route_id,
        'api_route_pack_id', v_pack_id,
        'provider_id', v_provider_id
      )
    );

    RETURN jsonb_build_object(
      'ok', TRUE,
      'plugin_id', v_plugin.id,
      'plugin_version_id', v_version.id,
      'status', 'active',
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'reactivated_existing_bindings', TRUE,
      'webhook_source_id', v_source_id,
      'webhook_source_identifier', v_source_identifier,
      'issued_token', v_issued_token,
      'api_route_id', v_route_id,
      'api_route_pack_id', v_pack_id,
      'provider_id', v_provider_id,
      'artifact_hash', v_artifact_hash
    );
  END IF;

  IF v_version.status = 'active' THEN
    UPDATE public.integration_plugin_versions
    SET status = 'approved',
        updated_by = auth.uid(),
        updated_at = now()
    WHERE id = v_version.id;
  END IF;

  SELECT public.integration_plugin_activate_core_v1(
    p_plugin_version_id := v_version.id,
    p_scope_type := v_scope_type,
    p_scope_id := v_scope_id,
    p_reason := p_reason
  )
  INTO v_activation_result;

  v_source_id := NULLIF(v_activation_result->>'webhook_source_id', '')::UUID;
  IF v_source_id IS NOT NULL THEN
    PERFORM public.repair_integration_plugin_webhook_policy_v1(v_source_id, v_version.id);
  END IF;

  RETURN COALESCE(v_activation_result, '{}'::jsonb) || jsonb_build_object(
    'reactivated_existing_bindings', FALSE
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.integration_plugin_activate_v1(uuid,text,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_plugin_activate_v1(uuid,text,uuid,text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.integration_plugin_activate_core_v1(p_plugin_version_id uuid, p_scope_type text DEFAULT 'tenant'::text, p_scope_id uuid DEFAULT NULL::uuid, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_version public.integration_plugin_versions%ROWTYPE;
  v_plugin public.integration_plugins%ROWTYPE;
  v_scope_type TEXT := lower(COALESCE(NULLIF(btrim(p_scope_type), ''), 'tenant'));
  v_scope_id UUID := p_scope_id;
  v_workflow_template_name TEXT;
  v_workflow_template_id UUID;

  v_source_mapping_id UUID;
  v_source_id UUID;
  v_source_identifier TEXT;
  v_source_name TEXT;
  v_source_token TEXT;
  v_source_suffix INT := 1;
  v_source_sender_id UUID := NULL;
  v_source_client_id UUID := NULL;
  v_source_binding_metadata JSONB := '{}'::jsonb;

  v_provider_id UUID := NULL;
  v_provider_base_url TEXT := NULL;
  v_pack_id UUID := NULL;
  v_route_id UUID := NULL;
  v_pack_name TEXT;
  v_pack_suffix INT := 1;

  v_route_policy JSONB;
  v_method TEXT;
  v_path_template TEXT;
  v_upstream_method TEXT;
  v_upstream_path_template TEXT;

  v_binding_payload JSONB;
  v_webhook_policy JSONB;
  v_artifact_hash TEXT;

  v_op JSONB;
  v_op_name TEXT;
  v_op_method TEXT;
  v_op_url TEXT;
  v_op_headers JSONB;
  v_op_body JSONB;
  v_op_mappings JSONB;
  v_op_timeout INT;
  v_op_mapping_id UUID;
  v_op_template_id UUID;
BEGIN
  IF p_plugin_version_id IS NULL THEN
    RAISE EXCEPTION 'integration_plugin_activate_core_v1 requires plugin_version_id';
  END IF;

  SELECT * INTO v_version
  FROM public.integration_plugin_versions
  WHERE id = p_plugin_version_id
  LIMIT 1;

  IF v_version.id IS NULL THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.activate' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_plugin
  FROM public.integration_plugins
  WHERE id = v_version.plugin_id
  LIMIT 1;

  IF v_plugin.id IS NULL THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.activate' USING ERRCODE = '42501';
  END IF;

  IF public.request_role_is_service_v1() IS NOT TRUE
     AND public.is_platform_user() IS NOT TRUE
     AND public.current_user_org_id() IS DISTINCT FROM v_plugin.organization_id THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.activate' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('integration_plugins.activate', 'tenant', v_plugin.organization_id);

  IF v_version.status = 'active' AND v_plugin.active_version_id = v_version.id THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'already_active', TRUE,
      'plugin_id', v_plugin.id,
      'plugin_version_id', v_version.id
    );
  END IF;

  IF v_version.status <> 'approved' THEN
    RAISE EXCEPTION 'integration_plugin_activate_core_v1 requires approved status (current=%)', v_version.status;
  END IF;

  IF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  IF v_scope_id IS NULL AND v_scope_type = 'tenant' THEN
    v_scope_id := v_plugin.organization_id;
  END IF;

  IF NOT public.integration_plugin_scope_belongs_org_v1(v_scope_type, v_scope_id, v_plugin.organization_id) THEN
    RAISE EXCEPTION 'integration_plugin_activate_core_v1 invalid scope %/% for organization %', v_scope_type, v_scope_id, v_plugin.organization_id;
  END IF;

  v_workflow_template_name := public.integration_plugin_resolve_template_name_v1(COALESCE(v_version.workflow_binding, '{}'::jsonb));

  IF v_workflow_template_name IS NULL THEN
    RAISE EXCEPTION 'integration_plugin_activate_core_v1 requires valid workflow binding before activation';
  END IF;

  SELECT wt.id
    INTO v_workflow_template_id
    FROM public.workflow_templates wt
   WHERE wt.name = v_workflow_template_name
     AND wt.status = 'active'
   ORDER BY wt.updated_at DESC
   LIMIT 1;

  IF v_workflow_template_id IS NULL THEN
    RAISE EXCEPTION 'integration_plugin_activate_core_v1 workflow template % missing/inactive', v_workflow_template_name;
  END IF;

  v_source_sender_id := public.integration_plugin_resolve_activation_sender_v1(v_version.id, v_scope_type, v_scope_id);
  IF v_source_sender_id IS NOT NULL THEN
    SELECT s.client_id
      INTO v_source_client_id
      FROM public.senders s
     WHERE s.id = v_source_sender_id
     LIMIT 1;
    v_source_binding_metadata := jsonb_strip_nulls(jsonb_build_object(
      'source_sender_id', v_source_sender_id,
      'source_client_id', v_source_client_id,
      'source_binding_source', 'integration_plugin_policy'
    ));
  END IF;

  -- Intake asks the same question for the source that this activation creates.
  IF NOT public.workflow_template_available_v1(
    v_workflow_template_id,
    v_plugin.organization_id,
    COALESCE(v_source_client_id, CASE WHEN v_scope_type = 'client' THEN v_scope_id END),
    COALESCE(v_source_sender_id, CASE WHEN v_scope_type = 'sender' THEN v_scope_id END)
  ) THEN
    RAISE EXCEPTION 'integration_plugin_activate_core_v1 workflow template % missing/inactive', v_workflow_template_name;
  END IF;

  INSERT INTO public.mapping_configs (
    mapping_type,
    mapping_key,
    mapping_config,
    mapping_version,
    notes,
    organization_id,
    managed_by,
    managed_metadata
  )
  VALUES (
    'webhook_inbound',
    format('integration_plugin:%s:source:%s:%s', v_version.id, v_scope_type, v_scope_id),
    public.integration_plugin_source_mapping_config_v1(
      v_plugin.plugin_kind,
      COALESCE(v_version.workflow_binding, '{}'::jsonb),
      COALESCE(v_version.mapping_config, '{}'::jsonb)
    ),
    1,
    'integration plugin source mapping',
    v_plugin.organization_id,
    'integration_plugin',
    jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id) || v_source_binding_metadata
  )
  ON CONFLICT (mapping_type, mapping_key)
  DO UPDATE SET
    mapping_config = EXCLUDED.mapping_config,
    organization_id = EXCLUDED.organization_id,
    managed_by = EXCLUDED.managed_by,
    managed_metadata = EXCLUDED.managed_metadata,
    updated_at = now()
  WHERE mapping_configs.organization_id = v_plugin.organization_id
    AND mapping_configs.managed_by = 'integration_plugin'
    AND mapping_configs.managed_metadata->>'plugin_id' = v_plugin.id::text
    AND mapping_configs.managed_metadata->>'plugin_version_id' = v_version.id::text
  RETURNING id INTO v_source_mapping_id;
  IF v_source_mapping_id IS NULL THEN
    RAISE EXCEPTION 'Integration plugin source mapping is not owned by this version' USING ERRCODE = '23514';
  END IF;

  v_source_identifier := format(
    'ip-%s-%s',
    left(replace(v_plugin.id::text, '-', ''), 10),
    left(replace(v_version.id::text, '-', ''), 10)
  );

  WHILE EXISTS (SELECT 1 FROM public.webhook_sources ws WHERE ws.source_identifier = v_source_identifier) LOOP
    v_source_suffix := v_source_suffix + 1;
    v_source_identifier := format(
      'ip-%s-%s-%s',
      left(replace(v_plugin.id::text, '-', ''), 8),
      left(replace(v_version.id::text, '-', ''), 8),
      v_source_suffix
    );
  END LOOP;

  v_source_name := format('%s integration source', v_plugin.name);
  v_source_token := 'ipt_' || replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');

  INSERT INTO public.webhook_sources (
    organization_id,
    source_identifier,
    name,
    provider_type,
    auth_token,
    mapping_config_id,
    sender_id,
    enabled,
    managed_by,
    managed_metadata
  )
  VALUES (
      v_plugin.organization_id,
      v_source_identifier,
      left(v_source_name, 200),
      'generic',
      v_source_token,
      v_source_mapping_id,
      v_source_sender_id,
    TRUE,
    'integration_plugin',
    jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id) || v_source_binding_metadata
  )
  RETURNING id INTO v_source_id;

  v_binding_payload := jsonb_strip_nulls(jsonb_build_object(
    'source_identifier', v_source_identifier,
    'issued_token', v_source_token,
    'source_sender_id', v_source_sender_id,
    'source_client_id', v_source_client_id
  ));

  INSERT INTO public.integration_plugin_bindings (
    plugin_version_id,
    organization_id,
    scope_type,
    scope_id,
    binding_type,
    runtime_resource_type,
    runtime_resource_id,
    enabled,
    activation_payload,
    metadata,
    created_by
  )
  VALUES (
    v_version.id,
    v_plugin.organization_id,
    v_scope_type,
    v_scope_id,
    'webhook_source',
    'webhook_sources',
    v_source_id,
    TRUE,
    v_binding_payload,
    jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id),
    auth.uid()
  );

  v_provider_base_url := public.integration_plugin_activation_provider_base_url_v1(v_version.id);

  IF lower(v_plugin.plugin_kind) = 'webhook' THEN
    v_webhook_policy := jsonb_build_object(
      'version', 1,
      'ack', jsonb_build_object(
        'mode', 'accepted_async',
        'status_code', 202,
        'default_headers', jsonb_build_object('content-type', 'application/json')
      ),
      'workflow', jsonb_strip_nulls(jsonb_build_object(
        'template_id', v_workflow_template_id,
        'template_name', v_workflow_template_name,
        'intent', COALESCE(NULLIF(btrim(v_version.workflow_binding->>'intent'), ''), 'integration_plugin'),
        'templates_by_intent',
          CASE
            WHEN NULLIF(btrim(v_version.workflow_binding->>'intent'), '') IS NULL THEN NULL
            ELSE jsonb_build_object(
              NULLIF(btrim(v_version.workflow_binding->>'intent'), ''),
              jsonb_build_object(
                'template_id', v_workflow_template_id::text,
                'template_name', v_workflow_template_name
              )
            )
          END,
        'notes', format('plugin_id=%s plugin_version_id=%s', v_plugin.id, v_version.id)
      ))
    );

    PERFORM public.upsert_webhook_ingest_policy('source', v_source_id, v_webhook_policy);
  ELSE
    INSERT INTO public.providers (
      organization_id,
      name,
      provider_type,
      enabled,
      priority_rank,
      health_status,
      metadata
    )
    VALUES (
      v_plugin.organization_id,
      format('integration_plugin_%s_v%s', v_plugin.plugin_key, v_version.version_no),
      'webhook',
      TRUE,
      100,
      'healthy',
      jsonb_strip_nulls(jsonb_build_object(
        'managed_by', 'integration_plugin',
        'plugin_id', v_plugin.id,
        'plugin_version_id', v_version.id,
        'base_url', v_provider_base_url
      ))
    )
    ON CONFLICT (organization_id, name) DO NOTHING;

    SELECT p.id INTO v_provider_id
    FROM public.providers p
    WHERE p.organization_id = v_plugin.organization_id
      AND p.name = format('integration_plugin_%s_v%s', v_plugin.plugin_key, v_version.version_no)
      AND p.provider_type = 'webhook'
      AND p.metadata->>'managed_by' = 'integration_plugin'
      AND p.metadata->>'plugin_id' = v_plugin.id::text
      AND p.metadata->>'plugin_version_id' = v_version.id::text
    LIMIT 1;
    IF v_provider_id IS NULL THEN
      RAISE EXCEPTION 'Integration plugin provider is not owned by this version' USING ERRCODE = '23514';
    END IF;

    v_pack_name := format(
      'ip-%s-v%s-%s',
      v_plugin.plugin_key,
      v_version.version_no,
      left(replace(v_scope_id::text, '-', ''), 8)
    );

    WHILE EXISTS (SELECT 1 FROM public.api_route_packs p WHERE p.name = v_pack_name) LOOP
      v_pack_suffix := v_pack_suffix + 1;
      v_pack_name := left(
        format('ip-%s-v%s-%s-%s', v_plugin.plugin_key, v_version.version_no, left(replace(v_scope_id::text, '-', ''), 6), v_pack_suffix),
        120
      );
    END LOOP;

    INSERT INTO public.api_route_packs (
      name,
      description,
      enabled,
      scope_type,
      scope_id,
      managed_by,
      managed_metadata
    )
    VALUES (
      v_pack_name,
      format('Integration plugin pack: %s (version %s)', v_plugin.name, v_version.version_no),
      TRUE,
      v_scope_type,
      v_scope_id,
      'integration_plugin',
      jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id) || v_source_binding_metadata
    )
    RETURNING id INTO v_pack_id;

    v_method := upper(COALESCE(NULLIF(v_version.inbound_config #>> '{route,method}', ''), 'POST'));
    v_path_template := COALESCE(
      NULLIF(v_version.inbound_config #>> '{route,path_template}', ''),
      format('/plugins/%s', v_plugin.plugin_key)
    );
    v_upstream_method := upper(COALESCE(NULLIF(v_version.inbound_config #>> '{route,upstream_method}', ''), v_method));
    v_upstream_path_template := COALESCE(
      NULLIF(v_version.inbound_config #>> '{route,upstream_path_template}', ''),
      v_path_template
    );
    v_path_template := public.integration_plugin_resolve_api_route_path_v1(
      v_plugin.plugin_key,
      v_version.id,
      v_method,
      v_path_template,
      v_scope_type,
      v_scope_id
    );

    v_route_policy := public.jsonb_deep_merge(
      public.integration_plugin_default_route_policy_v1(
        v_plugin.plugin_kind,
        COALESCE(v_version.workflow_binding, '{}'::jsonb),
        v_plugin.organization_id
      ),
      COALESCE(v_version.inbound_config #> '{route,policy}', '{}'::jsonb)
    );
    IF jsonb_typeof(v_route_policy) <> 'object' THEN
      v_route_policy := '{}'::jsonb;
    END IF;
    v_route_policy := jsonb_set(v_route_policy, '{workflow}',
      COALESCE(v_route_policy->'workflow', '{}'::jsonb) || jsonb_build_object(
        'enabled', TRUE, 'template_name', v_workflow_template_name), TRUE);
    v_route_policy := jsonb_set(v_route_policy, '{delivery}',
      COALESCE(v_route_policy->'delivery', '{}'::jsonb) || jsonb_build_object(
        'mode', 'accepted_async', 'status_code', 202), TRUE);
    IF NULLIF(btrim(COALESCE(v_version.workflow_binding->>'intent', '')), '') IS NOT NULL THEN
      v_route_policy := jsonb_set(v_route_policy, '{workflow,intent}', to_jsonb(NULLIF(btrim(v_version.workflow_binding->>'intent'), '')), TRUE);
    END IF;

    INSERT INTO public.api_routes (
      pack_id,
      route_name,
      enabled,
      method,
      path_template,
      scope_type,
      scope_id,
      provider_id,
      upstream_method,
      upstream_path_template,
      policy,
      managed_by,
      managed_metadata
    )
    VALUES (
      v_pack_id,
      format('integration_plugin_%s_v%s', v_plugin.plugin_key, v_version.version_no),
      TRUE,
      v_method,
      v_path_template,
      v_scope_type,
      v_scope_id,
      v_provider_id,
      v_upstream_method,
      v_upstream_path_template,
      v_route_policy,
      'integration_plugin',
      jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id) || v_source_binding_metadata
    )
    RETURNING id INTO v_route_id;

    INSERT INTO public.integration_plugin_bindings (
      plugin_version_id,
      organization_id,
      scope_type,
      scope_id,
      binding_type,
      runtime_resource_type,
      runtime_resource_id,
      enabled,
      activation_payload,
      metadata,
      created_by
    )
    VALUES
      (
        v_version.id,
        v_plugin.organization_id,
        v_scope_type,
        v_scope_id,
        'api_route',
        'api_routes',
        v_route_id,
        TRUE,
        jsonb_build_object('pack_id', v_pack_id, 'path_template', v_path_template, 'method', v_method),
        jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id),
        auth.uid()
      ),
      (
        v_version.id,
        v_plugin.organization_id,
        v_scope_type,
        v_scope_id,
        'provider',
        'providers',
        v_provider_id,
        TRUE,
        jsonb_build_object('provider_id', v_provider_id),
        jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id),
        auth.uid()
      );
  END IF;

  IF jsonb_typeof(COALESCE(v_version.outbound_operations, '[]'::jsonb)) = 'array'
     AND jsonb_array_length(COALESCE(v_version.outbound_operations, '[]'::jsonb)) > 0 THEN

    IF v_provider_id IS NULL THEN
      INSERT INTO public.providers (
        organization_id,
        name,
        provider_type,
        enabled,
        priority_rank,
        health_status,
        metadata
      )
      VALUES (
        v_plugin.organization_id,
        format('integration_plugin_%s_v%s_ops', v_plugin.plugin_key, v_version.version_no),
        'webhook',
        TRUE,
        100,
        'healthy',
        jsonb_strip_nulls(jsonb_build_object(
          'managed_by', 'integration_plugin',
          'plugin_id', v_plugin.id,
          'plugin_version_id', v_version.id,
          'base_url', v_provider_base_url
        ))
      )
      ON CONFLICT (organization_id, name) DO NOTHING;

      SELECT p.id INTO v_provider_id
      FROM public.providers p
      WHERE p.organization_id = v_plugin.organization_id
        AND p.name = format('integration_plugin_%s_v%s_ops', v_plugin.plugin_key, v_version.version_no)
        AND p.provider_type = 'webhook'
        AND p.metadata->>'managed_by' = 'integration_plugin'
        AND p.metadata->>'plugin_id' = v_plugin.id::text
        AND p.metadata->>'plugin_version_id' = v_version.id::text
      LIMIT 1;
      IF v_provider_id IS NULL THEN
        RAISE EXCEPTION 'Integration plugin provider is not owned by this version' USING ERRCODE = '23514';
      END IF;

      INSERT INTO public.integration_plugin_bindings (
        plugin_version_id,
        organization_id,
        scope_type,
        scope_id,
        binding_type,
        runtime_resource_type,
        runtime_resource_id,
        enabled,
        activation_payload,
        metadata,
        created_by
      )
      VALUES (
        v_version.id,
        v_plugin.organization_id,
        v_scope_type,
        v_scope_id,
        'provider',
        'providers',
        v_provider_id,
        TRUE,
        jsonb_build_object('provider_id', v_provider_id),
        jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id),
        auth.uid()
      )
      ON CONFLICT DO NOTHING;
    END IF;

    FOR v_op IN
      SELECT value
      FROM jsonb_array_elements(COALESCE(v_version.outbound_operations, '[]'::jsonb))
    LOOP
      v_op_name := NULLIF(COALESCE(v_op->>'operation_name', ''), '');
      v_op_method := upper(COALESCE(NULLIF(v_op->>'method', ''), 'POST'));
      v_op_url := NULLIF(COALESCE(v_op->>'url_template', ''), '');
      v_op_headers := COALESCE(v_op->'headers_template', '{}'::jsonb);
      v_op_body := COALESCE(v_op->'body_template', '{}'::jsonb);
      v_op_mappings := COALESCE(v_op->'request_mappings', '{}'::jsonb);
      v_op_timeout := COALESCE(NULLIF(v_op->>'timeout_seconds', '')::INT, 30);

      IF v_op_name IS NULL OR v_op_url IS NULL THEN
        CONTINUE;
      END IF;

      INSERT INTO public.mapping_configs (
        mapping_type,
        mapping_key,
        mapping_config,
        mapping_version,
        notes,
        organization_id,
        managed_by,
        managed_metadata
      )
      VALUES (
        'provider_response',
        format('integration_plugin:%s:%s', v_version.id, v_op_name),
        COALESCE(v_op->'response_mapping', '{}'::jsonb),
        1,
        format('integration plugin operation mapping: %s', v_op_name),
        v_plugin.organization_id,
        'integration_plugin',
        jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id, 'operation_name', v_op_name)
      )
      ON CONFLICT (mapping_type, mapping_key)
      DO UPDATE SET
        mapping_config = EXCLUDED.mapping_config,
        organization_id = EXCLUDED.organization_id,
        managed_by = EXCLUDED.managed_by,
        managed_metadata = EXCLUDED.managed_metadata,
        updated_at = now()
      WHERE mapping_configs.organization_id = v_plugin.organization_id
        AND mapping_configs.managed_by = 'integration_plugin'
        AND mapping_configs.managed_metadata->>'plugin_id' = v_plugin.id::text
        AND mapping_configs.managed_metadata->>'plugin_version_id' = v_version.id::text
      RETURNING id INTO v_op_mapping_id;
      IF v_op_mapping_id IS NULL THEN
        RAISE EXCEPTION 'Integration plugin response mapping is not owned by this version' USING ERRCODE = '23514';
      END IF;

      INSERT INTO public.operation_templates (
        provider_id,
        operation_name,
        handler_key,
        handler_version,
        method,
        url_template,
        headers_template,
        body_template,
        request_mappings,
        mapping_config_id,
        timeout_seconds,
        call_type,
        metadata
      )
      VALUES (
        v_provider_id,
        v_op_name,
        'outbound_http',
        'v1',
        v_op_method,
        v_op_url,
        v_op_headers,
        v_op_body,
        v_op_mappings,
        v_op_mapping_id,
        GREATEST(v_op_timeout, 1),
        'provider_api',
        jsonb_build_object(
          'managed_by', 'integration_plugin',
          'plugin_id', v_plugin.id,
          'plugin_version_id', v_version.id,
          'auth', COALESCE(v_op->'auth', '{}'::jsonb)
        )
      )
      ON CONFLICT (provider_id, operation_name)
      DO UPDATE SET
        handler_key = EXCLUDED.handler_key,
        handler_version = EXCLUDED.handler_version,
        method = EXCLUDED.method,
        url_template = EXCLUDED.url_template,
        headers_template = EXCLUDED.headers_template,
        body_template = EXCLUDED.body_template,
        request_mappings = EXCLUDED.request_mappings,
        mapping_config_id = EXCLUDED.mapping_config_id,
        timeout_seconds = EXCLUDED.timeout_seconds,
        call_type = EXCLUDED.call_type,
        metadata = EXCLUDED.metadata,
        updated_at = now()
      WHERE operation_templates.provider_id = v_provider_id
        AND operation_templates.metadata->>'managed_by' = 'integration_plugin'
        AND operation_templates.metadata->>'plugin_id' = v_plugin.id::text
        AND operation_templates.metadata->>'plugin_version_id' = v_version.id::text
      RETURNING id INTO v_op_template_id;
      IF v_op_template_id IS NULL THEN
        RAISE EXCEPTION 'Integration plugin operation template is not owned by this version' USING ERRCODE = '23514';
      END IF;

      INSERT INTO public.integration_plugin_bindings (
        plugin_version_id,
        organization_id,
        scope_type,
        scope_id,
        binding_type,
        runtime_resource_type,
        runtime_resource_id,
        enabled,
        activation_payload,
        metadata,
        created_by
      )
      VALUES (
        v_version.id,
        v_plugin.organization_id,
        v_scope_type,
        v_scope_id,
        'operation_template',
        'operation_templates',
        v_op_template_id,
        TRUE,
        jsonb_build_object('operation_name', v_op_name),
        jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id),
        auth.uid()
      )
      ON CONFLICT DO NOTHING;
    END LOOP;
  END IF;

  v_artifact_hash := public.integration_plugin_hash_payload_v1(
    jsonb_build_object(
      'plugin_id', v_plugin.id,
      'plugin_version_id', v_version.id,
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'workflow_template_name', v_workflow_template_name,
      'source_id', v_source_id,
      'route_id', v_route_id,
      'provider_id', v_provider_id,
      'outbound_operations', v_version.outbound_operations
    )
  );

  UPDATE public.integration_plugin_versions
     SET status = 'active',
         activated_at = now(),
         activated_by = auth.uid(),
         artifact_hash = v_artifact_hash,
         updated_by = auth.uid(),
         updated_at = now()
   WHERE id = v_version.id;

  UPDATE public.integration_plugins
     SET status = 'active',
         active_version_id = v_version.id,
         updated_by = auth.uid(),
         updated_at = now()
   WHERE id = v_plugin.id;

  INSERT INTO public.integration_plugin_approval_events (
    plugin_version_id,
    organization_id,
    action,
    actor_user_id,
    reason,
    diff_hash,
    artifact_hash,
    payload
  )
  VALUES (
    v_version.id,
    v_plugin.organization_id,
    'activated',
    auth.uid(),
    NULLIF(btrim(COALESCE(p_reason, '')), ''),
    public.integration_plugin_hash_payload_v1(
      jsonb_build_object(
        'normalized_contract', v_version.normalized_contract,
        'inbound_config', v_version.inbound_config,
        'mapping_config', v_version.mapping_config,
        'workflow_binding', v_version.workflow_binding,
        'outbound_operations', v_version.outbound_operations
      )
    ),
    v_artifact_hash,
    jsonb_build_object(
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'source_id', v_source_id,
      'source_identifier', v_source_identifier,
      'route_id', v_route_id,
      'provider_id', v_provider_id
    )
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'plugin_id', v_plugin.id,
    'plugin_version_id', v_version.id,
    'status', 'active',
    'scope_type', v_scope_type,
    'scope_id', v_scope_id,
    'webhook_source_id', v_source_id,
    'webhook_source_identifier', v_source_identifier,
    'issued_token', v_source_token,
    'api_route_id', v_route_id,
    'api_route_pack_id', v_pack_id,
    'provider_id', v_provider_id,
    'artifact_hash', v_artifact_hash
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.integration_plugin_activate_core_v1(uuid,text,uuid,text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_start_workflow_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_metadata JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
    v_template_id UUID;
    v_child_context JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_context_patch JSONB := COALESCE(v_metadata->'context_patch', '{}'::jsonb);
    v_child_run_id UUID;
    v_now TIMESTAMPTZ := now();
    v_response workflow_handler_response;
BEGIN
    PERFORM set_config('search_path', 'public, pg_temp', true);
    v_template_id := COALESCE(
        NULLIF(v_metadata->>'child_workflow_template_id', '')::UUID,
        NULLIF(v_metadata->>'workflow_template_id', '')::UUID,
        NULLIF(p_operation_result->>'child_workflow_template_id', '')::UUID
    );

    IF v_template_id IS NULL THEN
        RAISE EXCEPTION 'execute_start_workflow_v1: child workflow template id missing for step %', p_step.id;
    END IF;

    IF v_context_patch IS NOT NULL AND jsonb_typeof(v_context_patch) = 'object' THEN
        v_child_context := v_child_context || (v_context_patch - 'organization_id');
    END IF;

    v_child_run_id := start_workflow_run(v_template_id, v_child_context);

    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object(
        'child_workflow_run_id', v_child_run_id,
        'child_workflow_template_id', v_template_id
    );
    v_response.context_patch := jsonb_build_object(
        'child_workflows',
            COALESCE(p_run.context->'child_workflows', '[]'::jsonb)
            || jsonb_build_array(jsonb_build_object(
                'parent_step_id', p_step.workflow_template_step_id,
                'workflow_template_id', v_template_id,
                'workflow_run_id', v_child_run_id,
                'started_at', v_now
            )),
        'latest_child_workflow_run_id', v_child_run_id
    );

    UPDATE workflow_run_steps
    SET operation_result = v_response.operation_result,
        metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('child_workflow_run_id', v_child_run_id),
        updated_at = v_now
    WHERE id = p_step.id;

    UPDATE workflow_runs
    SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
            'started_by_run_id', p_step.workflow_run_id,
            'started_by_step_id', p_step.workflow_template_step_id
        ),
        updated_at = v_now
    WHERE id = v_child_run_id;

    RETURN v_response;
END;
$function$;
REVOKE ALL ON FUNCTION workflow_handlers.execute_start_workflow_v1(public.workflow_run_steps,public.workflow_runs,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION workflow_handlers.execute_start_workflow_v1(public.workflow_run_steps,public.workflow_runs,jsonb) TO PUBLIC, service_role;

CREATE OR REPLACE FUNCTION workflow_handlers.dispatch_followup_workflow_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_context JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_followup JSONB := COALESCE(v_context->'workflow', '{}'::jsonb);
    v_existing_followup UUID := COALESCE(
        NULLIF(v_context->>'followup_workflow_run_id', '')::UUID,
        NULLIF(v_followup#>>'{context_patch,followup_workflow_run_id}', '')::UUID
    );
    v_template_id UUID := NULLIF(v_followup#>>'{context_patch,followup_template_id}', '')::UUID;
    v_template_context JSONB := COALESCE(v_followup->'context_patch', '{}'::jsonb);
    v_webhook_id UUID := NULLIF(v_context->>'webhook_id', '')::UUID;
    v_organization_id UUID := NULLIF(v_context->>'organization_id', '')::UUID;
    v_correlation_id UUID := NULLIF(v_context->>'correlation_id', '')::UUID;
    v_followup_run_id UUID;
    v_response public.workflow_handler_response;
BEGIN
    PERFORM set_config('search_path', 'public, pg_temp', true);

    IF v_template_id IS NULL THEN
        v_template_id := NULLIF(v_followup->>'template_id', '')::UUID;
    END IF;

    IF v_template_id IS NOT NULL AND v_template_id = p_run.workflow_template_id THEN
        v_template_id := NULL;
    END IF;

    IF v_template_id IS NULL THEN
        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object('workflow_enqueued', FALSE);
        RETURN v_response;
    END IF;

    IF v_existing_followup IS NULL THEN
      SELECT wr.id
        INTO v_existing_followup
        FROM public.workflow_runs wr
       WHERE wr.workflow_template_id = v_template_id
         AND (
           wr.metadata->>'started_by_run_id' = p_run.id::text
           OR wr.context->>'started_by_run_id' = p_run.id::text
         )
       ORDER BY wr.created_at ASC, wr.id ASC
       LIMIT 1;
    END IF;

    IF v_existing_followup IS NOT NULL THEN
        UPDATE public.workflow_runs
           SET context = COALESCE(context, '{}'::jsonb) || jsonb_build_object(
                 'followup_workflow_run_id', v_existing_followup
               ),
               updated_at = now()
         WHERE id = p_run.id
           AND COALESCE(context, '{}'::jsonb)->>'followup_workflow_run_id' IS NULL;

        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object(
            'workflow_enqueued', FALSE,
            'skipped', 'followup_already_started',
            'followup_workflow_run_id', v_existing_followup
        );
        v_response.context_patch := jsonb_build_object(
            'followup_workflow_run_id', v_existing_followup
        );

        IF v_webhook_id IS NOT NULL THEN
            PERFORM public.log_decision(
                p_organization_id := v_organization_id,
                p_decision_category := 'webhook_processing',
                p_resource_type := 'webhook_inbox',
                p_resource_id := v_webhook_id,
                p_decision_point := 'workflow_start',
                p_decision_outcome := 'workflow_enqueued',
                p_performed_by_system := 'workflow_engine',
                p_correlation_id := v_correlation_id,
                p_decision_inputs := jsonb_build_object(
                    'workflow_run_id', v_existing_followup,
                    'followup_workflow_run_id', v_existing_followup,
                    'workflow_template_id', v_template_id,
                    'workflow_enqueued', FALSE,
                    'skipped', 'followup_already_started'
                ),
                p_decision_reason := 'followup_already_started'
            );
        END IF;

        RETURN v_response;
    END IF;

    v_followup_run_id := public.start_workflow_run(
        v_template_id,
        jsonb_strip_nulls(jsonb_build_object(
            'webhook_id', v_webhook_id,
            'correlation_id', v_correlation_id,
            'organization_id', v_organization_id,
            'payload', v_context->'payload',
            'transformed_payload', v_context->'transformed_payload',
            'headers', v_context->'headers',
            'policy', v_context->'policy',
            'validation', v_context->'validation',
            'workflow_run_id', p_run.id
        ) || (v_template_context - 'organization_id'))
    );

    UPDATE public.workflow_runs
    SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
            'started_by_run_id', p_run.id,
            'started_by_step_id', p_step.workflow_template_step_id
        )),
        updated_at = now()
    WHERE id = v_followup_run_id;

    UPDATE public.workflow_runs
    SET context = COALESCE(context, '{}'::jsonb) || jsonb_build_object(
        'followup_workflow_run_id', v_followup_run_id
    ),
        updated_at = now()
    WHERE id = p_run.id;

    IF v_webhook_id IS NOT NULL THEN
        UPDATE public.decision_log
        SET decision_inputs = jsonb_set(
                COALESCE(decision_inputs, '{}'::jsonb),
                '{followup_workflow_run_id}',
                to_jsonb(v_followup_run_id::TEXT),
                TRUE
            )
        WHERE id = (
            SELECT id
            FROM public.decision_log
            WHERE resource_type = 'webhook_inbox'
              AND resource_id = v_webhook_id
              AND decision_category = 'http_response_emitted'
            ORDER BY timestamp DESC
            LIMIT 1
        );
    END IF;

    IF v_webhook_id IS NOT NULL THEN
        PERFORM public.log_decision(
            p_organization_id := v_organization_id,
            p_decision_category := 'webhook_processing',
            p_resource_type := 'webhook_inbox',
            p_resource_id := v_webhook_id,
            p_decision_point := 'workflow_start',
            p_decision_outcome := 'workflow_enqueued',
            p_performed_by_system := 'workflow_engine',
            p_correlation_id := v_correlation_id,
            p_decision_inputs := jsonb_build_object(
                'workflow_run_id', v_followup_run_id,
                'workflow_template_id', v_template_id
            ),
            p_decision_reason := NULL
        );
    END IF;

    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object(
        'workflow_enqueued', TRUE,
        'followup_workflow_run_id', v_followup_run_id,
        'workflow_template_id', v_template_id
    );
    v_response.context_patch := jsonb_build_object(
        'followup_workflow_run_id', v_followup_run_id
    );

    RETURN v_response;
END;
$function$;
REVOKE ALL ON FUNCTION workflow_handlers.dispatch_followup_workflow_v1(public.workflow_run_steps,public.workflow_runs,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION workflow_handlers.dispatch_followup_workflow_v1(public.workflow_run_steps,public.workflow_runs,jsonb) TO PUBLIC, service_role;

CREATE OR REPLACE FUNCTION public.run_domain_events_worker()
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_throttle RECORD;
    v_context UUID;
    v_processed INT := 0;
    v_error BOOLEAN := FALSE;
    v_event RECORD;
    v_policy JSONB;
    v_template UUID;
    v_context_patch JSONB;
    v_workflow_context JSONB;
    v_run UUID;
    v_org UUID;
    v_resolved_org UUID;
BEGIN
    SELECT * INTO v_throttle FROM public.check_throttle('domain_events_worker');
    IF NOT v_throttle.should_run THEN
        RETURN json_build_object('status', 'throttled', 'reason', v_throttle.reason);
    END IF;

    v_context := public.create_request_context('domain_events_worker');

    FOR v_event IN
        SELECT *
        FROM public.domain_events
        WHERE status = 'pending'
        ORDER BY created_at ASC
        LIMIT v_throttle.batch_size
        FOR UPDATE SKIP LOCKED
    LOOP
        BEGIN
            v_org := v_event.organization_id;

            IF v_org IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations WHERE id = v_org) THEN
                v_resolved_org := NULL;

                IF v_event.resource_type IS NOT NULL AND v_event.resource_id IS NOT NULL THEN
                    BEGIN
                        v_resolved_org := public.resolve_organization_id_strict(v_event.resource_type, v_event.resource_id);
                    EXCEPTION
                        WHEN others THEN
                            v_resolved_org := NULL;
                    END;
                END IF;

                IF v_resolved_org IS NULL THEN
                    UPDATE public.domain_events
                    SET status = 'failed',
                        error_reason = 'organization_not_found',
                        processed_at = now(),
                        updated_at = now()
                    WHERE id = v_event.id;

                    CONTINUE;
                END IF;

                UPDATE public.domain_events
                SET organization_id = v_resolved_org,
                    updated_at = now()
                WHERE id = v_event.id;

                v_org := v_resolved_org;
                v_event.organization_id := v_resolved_org;
            END IF;

            v_policy := public.resolve_domain_event_policy(v_org, v_event.event_type);
            v_template := NULLIF(v_policy->>'workflow_template_id', '')::UUID;
            v_context_patch := COALESCE(v_policy->'context_patch', '{}'::jsonb);

            IF v_template IS NULL THEN
                UPDATE public.domain_events
                SET status = 'skipped',
                    error_reason = 'policy_not_found',
                    processed_at = now(),
                    updated_at = now()
                WHERE id = v_event.id;

                PERFORM public.log_decision(
                    p_organization_id := v_org,
                    p_decision_category := 'domain_event',
                    p_resource_type := 'domain_event',
                    p_resource_id := v_event.id,
                    p_decision_point := 'dispatch',
                    p_decision_outcome := 'skipped',
                    p_performed_by_system := 'domain_events_worker',
                    p_correlation_id := v_event.correlation_id,
                    p_decision_inputs := jsonb_build_object(
                        'event_type', v_event.event_type,
                        'resource_type', v_event.resource_type,
                        'resource_id', v_event.resource_id,
                        'reason', 'policy_not_found'
                    ),
                    p_decision_reason := NULL
                );

                CONTINUE;
            END IF;

            v_workflow_context := jsonb_strip_nulls(
                jsonb_build_object(
                    'organization_id', v_org,
                    'domain_event_id', v_event.id,
                    'event_type', v_event.event_type,
                    'resource_type', v_event.resource_type,
                    'resource_id', v_event.resource_id,
                    'payload', v_event.payload,
                    'trigger_source', 'domain_event',
                    'correlation_id', v_event.correlation_id
                )
            ) || jsonb_strip_nulls(COALESCE(v_context_patch, '{}'::jsonb) - 'organization_id');

            v_run := public.start_workflow_run(v_template, v_workflow_context);

            UPDATE public.domain_events
            SET status = 'processing',
                workflow_run_id = v_run,
                processed_at = now(),
                updated_at = now()
            WHERE id = v_event.id;

            PERFORM public.log_decision(
                p_organization_id := v_org,
                p_decision_category := 'domain_event',
                p_resource_type := 'domain_event',
                p_resource_id := v_event.id,
                p_decision_point := 'dispatch',
                p_decision_outcome := 'enqueued',
                p_performed_by_system := 'domain_events_worker',
                p_correlation_id := v_event.correlation_id,
                p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
                    'workflow_run_id', v_run,
                    'workflow_template_id', v_template,
                    'event_type', v_event.event_type,
                    'resource_type', v_event.resource_type,
                    'resource_id', v_event.resource_id
                )),
                p_decision_reason := NULL
            );

            v_processed := v_processed + 1;
        EXCEPTION
            WHEN OTHERS THEN
                v_error := TRUE;
                UPDATE public.domain_events
                SET status = 'failed',
                    error_reason = SQLERRM,
                    processed_at = now(),
                    updated_at = now()
                WHERE id = v_event.id;

                IF v_org IS NOT NULL THEN
                    PERFORM public.log_decision(
                        p_organization_id := v_org,
                        p_decision_category := 'domain_event',
                        p_resource_type := 'domain_event',
                        p_resource_id := v_event.id,
                        p_decision_point := 'dispatch',
                        p_decision_outcome := 'error',
                        p_performed_by_system := 'domain_events_worker',
                        p_correlation_id := v_event.correlation_id,
                        p_decision_reason := SQLERRM,
                        p_decision_inputs := jsonb_build_object(
                            'event_type', v_event.event_type,
                            'resource_type', v_event.resource_type,
                            'resource_id', v_event.resource_id
                        )
                    );
                END IF;
        END;
    END LOOP;

    PERFORM public.complete_request_context(v_context, v_error, v_processed);
    PERFORM public.update_cron_config('domain_events_worker');

    RETURN json_build_object(
        'status', 'completed',
        'items_processed', v_processed,
        'error_occurred', v_error
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.run_domain_events_worker() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_domain_events_worker() TO service_role;

CREATE OR REPLACE FUNCTION public.settings_change_requested_inline_approval_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_policy JSONB;
  v_template UUID;
  v_context_patch JSONB;
  v_workflow_context JSONB;
  v_run_id UUID;
  v_progress JSONB;
  v_task_id UUID;
  v_operator_task_id UUID;
  v_org UUID;
  v_resolved_org UUID;
  v_settings_version public.settings_versions%ROWTYPE;
  v_existing_run UUID;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RETURN NEW;
  END IF;

  IF NEW.event_type <> 'settings_change.requested' THEN
    RETURN NEW;
  END IF;

  IF COALESCE(NEW.status, '') <> 'pending' THEN
    RETURN NEW;
  END IF;

  IF NEW.resource_type <> 'settings_version' OR NEW.resource_id IS NULL THEN
    RAISE EXCEPTION 'settings_change.requested requires settings_version resource lineage';
  END IF;

  SELECT *
    INTO v_settings_version
    FROM public.settings_versions sv
   WHERE sv.id = NEW.resource_id
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'settings_change.requested referenced settings_version % was not found', NEW.resource_id;
  END IF;

  v_resolved_org := public.settings_version_resolved_organization_v1(NEW.resource_id);
  v_org := COALESCE(NEW.organization_id, v_resolved_org);

  IF v_org IS NULL THEN
    RAISE EXCEPTION 'settings_change.requested could not resolve organization_id';
  END IF;

  IF v_resolved_org IS NOT NULL AND v_org IS DISTINCT FROM v_resolved_org THEN
    RAISE EXCEPTION 'settings_change.requested organization_id % does not match settings_version organization %',
      v_org,
      v_resolved_org;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('settings_change.requested:' || NEW.resource_id::text));

  SELECT de.workflow_run_id
    INTO v_existing_run
    FROM public.domain_events de
   WHERE de.id <> NEW.id
     AND de.event_type = NEW.event_type
     AND de.resource_type = NEW.resource_type
     AND de.resource_id = NEW.resource_id
     AND de.workflow_run_id IS NOT NULL
     AND de.status IN ('processing', 'completed', 'failed')
   ORDER BY de.created_at ASC
   LIMIT 1;

  IF v_existing_run IS NOT NULL THEN
    UPDATE public.domain_events
       SET status = 'skipped',
           error_reason = 'duplicate settings_change.requested event for settings_version',
           workflow_run_id = v_existing_run,
           processed_at = now(),
           updated_at = now()
     WHERE id = NEW.id;
    RETURN NEW;
  END IF;

  v_policy := public.resolve_domain_event_policy(v_org, NEW.event_type);
  v_template := NULLIF(v_policy->>'workflow_template_id', '')::uuid;
  v_context_patch := COALESCE(v_policy->'context_patch', '{}'::jsonb);

  IF v_template IS NULL THEN
    RAISE EXCEPTION 'settings_change.requested missing workflow_template_id policy';
  END IF;

  v_workflow_context := jsonb_strip_nulls(
    jsonb_build_object(
      'organization_id', v_org,
      'domain_event_id', NEW.id,
      'event_type', NEW.event_type,
      'resource_type', NEW.resource_type,
      'resource_id', NEW.resource_id,
      'payload', NEW.payload,
      'trigger_source', 'domain_event',
      'correlation_id', NEW.correlation_id
    )
  ) || jsonb_strip_nulls(v_context_patch - 'organization_id');

  v_run_id := public.start_workflow_run(v_template, v_workflow_context);

  UPDATE public.domain_events
     SET status = 'processing',
         organization_id = v_org,
         workflow_run_id = v_run_id,
         processed_at = now(),
         updated_at = now()
   WHERE id = NEW.id;

  PERFORM public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'domain_event',
    p_resource_type := 'domain_event',
    p_resource_id := NEW.id,
    p_decision_point := 'dispatch',
    p_decision_outcome := 'enqueued',
    p_performed_by_system := 'settings_change_requested_inline_approval_v1',
    p_correlation_id := NEW.correlation_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'workflow_run_id', v_run_id,
      'workflow_template_id', v_template,
      'event_type', NEW.event_type,
      'resource_type', NEW.resource_type,
      'resource_id', NEW.resource_id
    )),
    p_decision_reason := NULL
  );

  v_progress := public.progress_workflow_run_until_wait_v1(
    v_run_id,
    '{}'::jsonb,
    1000,
    3
  );

  SELECT mrt.id
    INTO v_task_id
    FROM public.manual_review_tasks mrt
   WHERE mrt.task_type = 'settings_approval'
     AND mrt.resource_type = 'settings_version'
     AND mrt.resource_id = NEW.resource_id
     AND NULLIF(mrt.metadata->>'workflow_run_id', '')::uuid = v_run_id
   ORDER BY mrt.created_at DESC
   LIMIT 1;

  IF v_task_id IS NULL THEN
    RAISE EXCEPTION 'settings_change.requested did not create settings_approval manual review task (event_id=%, workflow_run_id=%, progress=%)',
      NEW.id,
      v_run_id,
      v_progress;
  END IF;

  v_operator_task_id := public.settings_approval_review_queue_task_sync_v1(v_task_id);
  IF v_operator_task_id IS NULL THEN
    RAISE EXCEPTION 'settings_change.requested did not project settings_approval into Review Queue tasks (event_id=%, manual_review_task_id=%)',
      NEW.id,
      v_task_id;
  END IF;

  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.settings_change_requested_inline_approval_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settings_change_requested_inline_approval_v1() TO service_role;

COMMIT;
