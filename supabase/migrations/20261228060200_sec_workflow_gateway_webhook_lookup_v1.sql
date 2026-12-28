-- The gateway and webhook steps of a workflow, and the handling of a provider answer, act only on records of the organization of the run.
-- Continues 20261227206000 with its helper workflow_run_record_id_v1. Any other id counts as missing:
--
--   * the helper now also knows received webhooks: they belong to the organization of their source;
--   * api_gateway_dispatch_outbound checks the gateway request, its route, the sender, the source and the address, and takes a provider
--     of its own organization or a shared one of the platform;
--   * the answer of a provider is handled only if the request belongs to the organization of the run that made the call, whichever way
--     the call was created, and only addresses of that organization are used. Runs from before 20261226160000 that the platform made for
--     a direct call name their organization only in the call, and keep working;
--   * shipment_status_update, comms_reply and shipment_create check the received webhook; shipment_create also checks the client and the
--     sender, wherever the context names them, and fills in only shipments of its organization. A planned id that is in use gives way to
--     a new one;
--   * shipment_delete changes only the shipment that it checked;
--   * wait_for_shipment takes only a shipment of its own organization, whatever the shipment says about its request;
--   * dispatch_followup_workflow checks the received webhook and completes only the response record of its own organization;
--   * a run that waits for the reply of a recipient gets only replies to its own organization, and only such a run is told about them.
--
-- The id of a shipment or an address belongs to one organization and never changes. Two triggers see to it.
--
-- Bodies start from the live definitions. No signature, data or grant changes, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.workflow_run_record_id_v1(p_run workflow_runs, p_table regclass, p_id text)
 RETURNS uuid
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_run_org uuid;
  v_record_org uuid;
BEGIN
  IF NULLIF(p_id, '') IS NULL OR NOT pg_input_is_valid(p_id, 'uuid') THEN
    RETURN NULL;
  END IF;
  v_run_org := public.resolve_workflow_context_org_id(p_run.context, p_run.workflow_template_id);
  IF p_table IS NULL OR v_run_org IS NULL THEN
    RETURN NULL;
  END IF;
  IF p_table = 'public.workflow_runs'::regclass THEN
    SELECT public.resolve_workflow_context_org_id(r.context, r.workflow_template_id) INTO v_record_org FROM public.workflow_runs r WHERE r.id = p_id::uuid;
  ELSIF p_table = 'public.senders'::regclass THEN
    SELECT c.organization_id INTO v_record_org FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE s.id = p_id::uuid;
  ELSIF p_table = 'public.webhook_inbox'::regclass THEN
    -- A received webhook belongs to the organization of its source.
    SELECT ws.organization_id INTO v_record_org FROM public.webhook_inbox wi JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id WHERE wi.id = p_id::uuid;
  ELSE
    -- The key of some tables has a second column, so an id alone may not name one record: look inside the organization of the run.
    EXECUTE format('SELECT t.organization_id FROM %s t WHERE t.id = $1 ORDER BY t.organization_id = $2 DESC NULLS LAST LIMIT 1', p_table) INTO v_record_org USING p_id::uuid, v_run_org;
  END IF;
  -- Only the platform starts a run of the platform organization, and such a run may serve any organization.
  IF v_record_org = v_run_org OR v_record_org IS NOT NULL AND v_run_org = '00000000-0000-0000-0000-000000000000' THEN
    RETURN p_id::uuid;
  END IF;
  -- Staff of the platform works for every organization.
  IF p_table = 'public.users'::regclass AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_id::uuid AND u.access_scope_type = 'platform') THEN
    RETURN p_id::uuid;
  END IF;
  RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.process_api_gateway_outbound_response_v1(p_job outbound_calls, p_response jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_result JSONB;
  v_request_id UUID;
  v_shipment_id UUID;
  v_org_id UUID;
  v_client_id UUID;
  v_run public.workflow_runs%ROWTYPE;
BEGIN
  -- The request decides whose shipments the answer changes, so it must belong to the organization of the run that made the call.
  SELECT r.* INTO v_run
    FROM public.workflow_run_steps s
    JOIN public.workflow_runs r ON r.id = s.workflow_run_id
   WHERE s.id = p_job.workflow_run_step_id;
  -- Before 20261226160000 the platform wrapped a direct call in a run that names its organization only inside the call. No newer run is
  -- without an organization, so only those old runs get here.
  IF v_run.entry_point = 'legacy_bridge' AND v_run.workflow_template_id = '99990000-0000-0000-0000-000000350000'
     AND v_run.metadata->>'legacy_auto_attach' = 'true' AND NULLIF(btrim(v_run.context->>'organization_id'), '') IS NULL
     AND NULLIF(btrim(v_run.context #>> '{job_context,organization_id}'), '') IS NOT NULL THEN
    v_run.context := v_run.context || jsonb_build_object('organization_id', v_run.context #>> '{job_context,organization_id}');
  END IF;
  IF public.workflow_run_record_id_v1(v_run, 'public.api_gateway_requests', p_job.context->>'api_gateway_request_id') IS NULL THEN
    RETURN jsonb_build_object('handled', FALSE, 'handler', 'api_gateway', 'reason', 'request_not_found');
  END IF;
  -- The same holds for addresses that the run prepared.
  IF jsonb_typeof(p_job.context->'api_gateway_materialized') = 'object' THEN
    p_job.context := jsonb_set(p_job.context, '{api_gateway_materialized}', jsonb_strip_nulls(
      (p_job.context->'api_gateway_materialized') || jsonb_build_object(
        'origin_address_id', public.workflow_run_record_id_v1(v_run, 'public.addresses', p_job.context #>> '{api_gateway_materialized,origin_address_id}'),
        'destination_address_id', public.workflow_run_record_id_v1(v_run, 'public.addresses', p_job.context #>> '{api_gateway_materialized,destination_address_id}'))));
  END IF;

  v_result := workflow_handlers.process_api_gateway_outbound_response_v1_base_202608161860(
    p_job,
    p_response
  );

  BEGIN
    v_request_id := NULLIF(p_job.context->>'api_gateway_request_id', '')::UUID;
    v_shipment_id := NULLIF(v_result#>>'{postprocess,shipment_id}', '')::UUID;
  EXCEPTION
    WHEN invalid_text_representation THEN
      v_request_id := NULL;
      v_shipment_id := NULL;
  END;

  IF COALESCE((v_result->>'handled')::BOOLEAN, FALSE)
     AND v_request_id IS NOT NULL
     AND v_shipment_id IS NOT NULL THEN
    SELECT s.organization_id, s.client_id
      INTO v_org_id, v_client_id
      FROM public.shipments s
     WHERE s.id = v_shipment_id;

    IF v_org_id IS NOT NULL AND v_client_id IS NOT NULL THEN
      INSERT INTO public.shipment_actions (
        shipment_id,
        action_type,
        action_category,
        performed_by_system,
        action_data,
        timestamp,
        organization_id,
        client_id
      )
      SELECT
        v_shipment_id,
        'api_gateway_materialized',
        'api_gateway',
        'workflow_handlers.process_api_gateway_outbound_response_v1',
        jsonb_strip_nulls(jsonb_build_object(
          'api_gateway_request_id', v_request_id,
          'api_gateway_route_id', NULLIF(p_job.context->>'api_gateway_route_id', ''),
          'outbound_call_id', p_job.id
        )),
        now(),
        v_org_id,
        v_client_id
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.shipment_actions sa
        WHERE sa.shipment_id = v_shipment_id
          AND sa.action_type = 'api_gateway_materialized'
          AND sa.action_data->>'api_gateway_request_id' = v_request_id::TEXT
      );

      IF NOT EXISTS (
        SELECT 1
        FROM public.decision_log dl
        WHERE dl.organization_id = v_org_id
          AND dl.resource_type = 'shipment'
          AND dl.resource_id = v_shipment_id
          AND dl.decision_point = 'api_gateway_materialization'
          AND dl.decision_inputs->>'api_gateway_request_id' = v_request_id::TEXT
      ) THEN
        PERFORM public.log_decision(
          v_org_id,
          'shipment_create',
          'shipment',
          v_shipment_id,
          'api_gateway_materialization',
          'materialized',
          'workflow_handlers.process_api_gateway_outbound_response_v1',
          COALESCE(p_job.correlation_id, gen_random_uuid()),
          jsonb_strip_nulls(jsonb_build_object(
            'api_gateway_request_id', v_request_id,
            'api_gateway_route_id', NULLIF(p_job.context->>'api_gateway_route_id', ''),
            'outbound_call_id', p_job.id
          )),
          NULL
        );
      END IF;
    END IF;
  END IF;

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_api_gateway_dispatch_outbound_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_metadata JSONB := COALESCE(p_step.metadata, '{}'::jsonb);

  v_wait_step_status TEXT;
  v_wait_poll_seconds INT;
  v_wait_child_run_id UUID;
  v_wait_child_status TEXT;

  v_ctx JSONB;
  v_api JSONB;

  v_corr UUID;

  v_request_id UUID;
  v_route_id UUID;
  v_provider_id UUID;
  v_org UUID;
  v_client UUID;
  v_sender UUID;
  v_source UUID;

  v_request_body JSONB;
  v_headers JSONB;
  v_method TEXT;
  v_url TEXT;
  v_priority INT;
  v_max_retries INT;
  v_auth JSONB;
  v_provider_account_category TEXT;
  v_provider_account_settings_resolution_id UUID;

  v_address_id UUID;
  v_address_resolution JSONB;
  v_address_effective JSONB;
  v_effective_line1 TEXT;
  v_effective_line2 TEXT;
  v_effective_district TEXT;
  v_effective_city TEXT;

  v_path_line1 TEXT[];
  v_path_line2 TEXT[];
  v_path_district TEXT[];
  v_path_city TEXT[];

  v_body JSONB;
  v_outbound_id UUID;

  v_response public.workflow_handler_response;
BEGIN
  PERFORM set_config('app.workflow_run_id', p_run.id::text, true);
  PERFORM set_config('app.workflow_run_step_id', p_step.id::text, true);

  -- Defensive sequencing gate: if a prior wait_workflow step exists and is not
  -- completed, do not dispatch yet.
  SELECT
    wrs.step_status,
    GREATEST(COALESCE(NULLIF((wrs.metadata->>'poll_interval_seconds')::INT, 0), 5), 5),
    NULLIF(wrs.operation_result->>'child_workflow_run_id', '')::uuid,
    NULLIF(wrs.operation_result->>'status', '')
  INTO
    v_wait_step_status,
    v_wait_poll_seconds,
    v_wait_child_run_id,
    v_wait_child_status
  FROM public.workflow_run_steps wrs
  WHERE wrs.workflow_run_id = p_step.workflow_run_id
    AND wrs.sequence_order < p_step.sequence_order
    AND wrs.handler_key = 'wait_workflow'
  ORDER BY wrs.sequence_order DESC
  LIMIT 1;

  IF FOUND AND COALESCE(v_wait_step_status, '') <> 'completed' THEN
    IF v_wait_step_status = 'failed' THEN
      v_response.status := 'failed';
      v_response.workflow_status := 'failed';
      v_response.last_error := 'blocked_by_wait_workflow_failed';
      v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
        'blocked_by', 'wait_workflow',
        'wait_step_status', v_wait_step_status,
        'child_workflow_run_id', v_wait_child_run_id,
        'child_workflow_status', v_wait_child_status
      ));
      RETURN v_response;
    END IF;

    v_response.status := 'pending';
    v_response.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
    v_response.next_run_at := v_now + make_interval(secs => v_wait_poll_seconds);
    v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'blocked_by', 'wait_workflow',
      'wait_step_status', v_wait_step_status,
      'child_workflow_run_id', v_wait_child_run_id,
      'child_workflow_status', v_wait_child_status,
      'next_poll_seconds', v_wait_poll_seconds
    ));
    RETURN v_response;
  END IF;

  v_ctx := COALESCE(p_run.context, '{}'::jsonb);
  v_api := COALESCE(v_ctx->'api_gateway', '{}'::jsonb);

  BEGIN
    v_corr := NULLIF(v_ctx->>'correlation_id', '')::uuid;
  EXCEPTION
    WHEN others THEN
      v_corr := NULL;
  END;
  v_corr := COALESCE(v_corr, public.current_correlation_id(), gen_random_uuid());

  v_request_id := public.workflow_run_record_id_v1(p_run, 'public.api_gateway_requests', v_api->>'api_gateway_request_id');
  v_route_id := (SELECT r.route_id FROM public.api_gateway_requests r WHERE r.id = v_request_id AND r.route_id = NULLIF(v_api->>'route_id', '')::uuid);
  v_provider_id := NULLIF(v_api->>'provider_id', '')::uuid;
  v_org := NULLIF(v_ctx->>'organization_id', '')::uuid;
  v_client := NULLIF(v_ctx->>'client_id', '')::uuid;
  v_sender := public.workflow_run_record_id_v1(p_run, 'public.senders', v_ctx->>'sender_id');
  v_source := public.workflow_run_record_id_v1(p_run, 'public.webhook_sources', v_ctx->>'source_id');
  -- Every organization may use a shared provider of the platform.
  IF public.workflow_run_record_id_v1(p_run, 'public.providers', v_provider_id::text) IS NULL
     AND NOT public.outbound_provider_in_organization_v1(v_provider_id, v_org) THEN
    v_provider_id := NULL;
  END IF;

  IF v_org IS NULL OR v_request_id IS NULL OR v_route_id IS NULL OR v_provider_id IS NULL THEN
    RAISE EXCEPTION 'api_gateway dispatch: missing required context (organization_id/api_gateway_request_id/route_id/provider_id)';
  END IF;

  v_request_body := COALESCE(v_api->'request_body', '{}'::jsonb);
  v_headers := COALESCE(v_api->'outbound_headers', '{}'::jsonb);
  v_method := upper(COALESCE(NULLIF(v_api->>'upstream_method', ''), 'POST'));
  v_url := COALESCE(NULLIF(v_api->>'upstream_url', ''), '');
  v_priority := COALESCE(NULLIF(v_api->>'priority', '')::int, 100);
  v_max_retries := COALESCE(NULLIF(v_api->>'max_retries', '')::int, 3);
  v_auth := COALESCE(v_api->'auth', '{}'::jsonb);
  v_provider_account_category := NULLIF(v_api->>'provider_account_category', '');
  v_provider_account_settings_resolution_id := NULLIF(v_api->>'provider_account_settings_resolution_id', '')::uuid;

  IF v_url IS NULL OR btrim(v_url) = '' THEN
    RAISE EXCEPTION 'api_gateway dispatch: upstream_url missing in run.context.api_gateway';
  END IF;

  v_address_id := public.workflow_run_record_id_v1(p_run, 'public.addresses', v_ctx->>'address_id');

  -- Optional: override address fields from SSOT effective destination address.
  BEGIN
    v_path_line1 := ARRAY(
      SELECT jsonb_array_elements_text(COALESCE(v_metadata->'address_line_overrides'->'line1_path', '[]'::jsonb))
    );
  EXCEPTION
    WHEN others THEN
      v_path_line1 := NULL;
  END;

  BEGIN
    v_path_line2 := ARRAY(
      SELECT jsonb_array_elements_text(COALESCE(v_metadata->'address_line_overrides'->'line2_path', '[]'::jsonb))
    );
  EXCEPTION
    WHEN others THEN
      v_path_line2 := NULL;
  END;

  BEGIN
    v_path_district := ARRAY(
      SELECT jsonb_array_elements_text(COALESCE(v_metadata->'address_line_overrides'->'district_path', '[]'::jsonb))
    );
  EXCEPTION
    WHEN others THEN
      v_path_district := NULL;
  END;

  BEGIN
    v_path_city := ARRAY(
      SELECT jsonb_array_elements_text(COALESCE(v_metadata->'address_line_overrides'->'city_path', '[]'::jsonb))
    );
  EXCEPTION
    WHEN others THEN
      v_path_city := NULL;
  END;

  v_body := COALESCE(v_request_body, '{}'::jsonb);

  IF v_address_id IS NOT NULL AND v_client IS NOT NULL AND v_path_line1 IS NOT NULL AND array_length(v_path_line1, 1) > 0 THEN
    v_address_resolution := public.resolve_address_effective_v1(v_address_id, v_client, 'client', v_client);
    v_address_effective := COALESCE(v_address_resolution->'effective', '{}'::jsonb);

    v_effective_line1 := COALESCE(
      NULLIF(v_address_effective->>'normalized_line1', ''),
      NULLIF(v_address_effective->>'line1', '')
    );
    v_effective_line2 := COALESCE(
      NULLIF(v_address_effective->>'normalized_line2', ''),
      NULLIF(v_address_effective->>'line2', '')
    );
    v_effective_district := NULLIF(v_address_effective->>'district', '');
    v_effective_city := NULLIF(v_address_effective->>'city', '');

    IF v_effective_line1 IS NOT NULL THEN
      v_body := jsonb_set(v_body, v_path_line1, to_jsonb(v_effective_line1), TRUE);
    END IF;

    IF v_effective_line2 IS NOT NULL AND v_path_line2 IS NOT NULL AND array_length(v_path_line2, 1) > 0 THEN
      v_body := jsonb_set(v_body, v_path_line2, to_jsonb(v_effective_line2), TRUE);
    END IF;

    IF v_effective_district IS NOT NULL AND v_path_district IS NOT NULL AND array_length(v_path_district, 1) > 0 THEN
      v_body := jsonb_set(v_body, v_path_district, to_jsonb(v_effective_district), TRUE);
    END IF;

    IF v_effective_city IS NOT NULL AND v_path_city IS NOT NULL AND array_length(v_path_city, 1) > 0 THEN
      v_body := jsonb_set(v_body, v_path_city, to_jsonb(v_effective_city), TRUE);
    END IF;
  END IF;

  INSERT INTO public.outbound_calls (
    workflow_run_step_id,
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
    p_step.id,
    'provider_api',
    'provider',
    v_provider_id,
    v_method,
    v_url,
    COALESCE(v_headers, '{}'::jsonb),
    COALESCE(v_body, '{}'::jsonb),
    'pending_edge',
    v_priority,
    v_max_retries,
    v_now,
    v_corr,
    jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_org,
      'client_id', v_client,
      'sender_id', v_sender,
      'source_id', v_source,
      'api_gateway_request_id', v_request_id,
      'api_gateway_route_id', v_route_id,
      'api_gateway_route_name', NULLIF(v_api->>'route_name', ''),
      'api_gateway_request_mapping', COALESCE(v_api->'api_gateway_request_mapping', '{}'::jsonb),
      'api_gateway_request_mapping_applied', COALESCE((v_api->>'api_gateway_request_mapping_applied')::BOOLEAN, FALSE),
      'api_gateway_path_params', COALESCE(v_api->'path_params', '{}'::jsonb),
      'api_gateway_materialized', COALESCE(v_api->'materialized', '{}'::jsonb),
      'provider_account_category', v_provider_account_category,
      'provider_account_settings_resolution_id', v_provider_account_settings_resolution_id,
      'auth', v_auth,
      'address_id', v_address_id,
      'address_effective', v_address_effective
    )),
    v_now
  )
  RETURNING id INTO v_outbound_id;

  UPDATE public.api_gateway_requests
  SET outbound_call_id = v_outbound_id,
      updated_at = v_now
  WHERE id = v_request_id;

  v_response.status := 'completed';
  v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'outbound_call_id', v_outbound_id,
    'address_id', v_address_id
  ));
  v_response.context_patch := jsonb_build_object(
    'api_gateway', jsonb_build_object(
      'outbound_call_id', v_outbound_id
    )
  );

  UPDATE public.workflow_run_steps
  SET operation_result = v_response.operation_result,
      updated_at = v_now
  WHERE id = p_step.id;

  RETURN v_response;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_shipment_status_update_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_response public.workflow_handler_response;
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_system TEXT := 'workflow_status_update';

  v_webhook_id UUID;
  v_webhook RECORD;
  v_source RECORD;

  v_org_id UUID;
  v_client_id UUID;
  v_sender_id UUID;
  v_source_id UUID;
  v_provider_name TEXT;
  v_correlation_id UUID;

  v_transformed JSONB;
  v_shipment JSONB;
  v_tracking TEXT;
  v_provider_status_raw TEXT;
  v_provider_status_norm TEXT;
  v_canonical_status TEXT;
  v_status_mapping_id UUID;
  v_time_raw TEXT;
  v_occurred_at TIMESTAMPTZ;

  v_shipment_id UUID;
  v_previous_status TEXT;
  v_action_data JSONB;

  v_policy_row RECORD;
  v_policy JSONB;
  v_filter_mode TEXT;
  v_filter_statuses JSONB;
  v_filter_has BOOLEAN := FALSE;
  v_forward_allowed BOOLEAN := FALSE;
  v_forward_reason TEXT;
  v_settings_resolution_id UUID;

  v_payload JSONB;
  v_payload_mode TEXT;
  v_payload_mapping_id UUID;
  v_headers JSONB;
  v_method TEXT;
  v_url TEXT;
  v_auth JSONB;
  v_outbound_id UUID;
BEGIN
  PERFORM set_config('search_path', 'public, workflow_handlers, extensions, pg_temp', true);

  BEGIN
    v_webhook_id := NULLIF(v_ctx->>'webhook_id', '')::UUID;
  EXCEPTION
    WHEN others THEN
      v_webhook_id := NULL;
  END;

  IF v_webhook_id IS NULL THEN
    v_response.status := 'failed';
    v_response.last_error := 'missing_webhook_id';
    v_response.operation_result := jsonb_build_object('error', 'missing_webhook_id');
    RETURN v_response;
  END IF;

  SELECT wi.*
    INTO v_webhook
    FROM public.webhook_inbox wi
   WHERE wi.id = public.workflow_run_record_id_v1(p_run, 'public.webhook_inbox', v_webhook_id::text);

  IF NOT FOUND THEN
    v_response.status := 'failed';
    v_response.last_error := 'webhook_not_found';
    v_response.operation_result := jsonb_build_object('error', 'webhook_not_found', 'webhook_id', v_webhook_id);
    RETURN v_response;
  END IF;

  SELECT ws.id,
         ws.organization_id,
         ws.provider_type,
         ws.sender_id,
         ws.mapping_config_id,
         s.client_id,
         ws.source_identifier
    INTO v_source
    FROM public.webhook_sources ws
    LEFT JOIN public.senders s ON s.id = ws.sender_id
   WHERE ws.id = v_webhook.webhook_source_id;

  IF NOT FOUND THEN
    v_response.status := 'failed';
    v_response.last_error := 'webhook_source_not_found';
    v_response.operation_result := jsonb_build_object('error', 'webhook_source_not_found', 'webhook_source_id', v_webhook.webhook_source_id);
    RETURN v_response;
  END IF;

  v_org_id := COALESCE(NULLIF(v_ctx->>'organization_id', '')::UUID, v_source.organization_id);
  v_client_id := COALESCE(NULLIF(v_ctx->>'client_id', '')::UUID, v_source.client_id);
  v_sender_id := COALESCE(NULLIF(v_ctx->>'sender_id', '')::UUID, v_source.sender_id);
  v_source_id := v_source.id;
  v_correlation_id := COALESCE(NULLIF(v_ctx->>'correlation_id', '')::UUID, v_webhook.correlation_id);
  v_provider_name := COALESCE(NULLIF(v_source.provider_type, ''), 'logestechs_3pl');

  IF v_org_id IS NULL OR v_client_id IS NULL THEN
    v_response.status := 'failed';
    v_response.last_error := 'missing_scope';
    v_response.operation_result := jsonb_build_object('error', 'missing_org_or_client', 'webhook_id', v_webhook_id);
    RETURN v_response;
  END IF;

  v_transformed := v_webhook.transformed_payload;
  IF v_transformed IS NULL
     OR v_transformed = '{}'::jsonb
     OR jsonb_typeof(v_transformed->'shipment') <> 'object'
     OR v_transformed->'shipment' = '{}'::jsonb THEN
    v_transformed := public.apply_mapping_config(v_webhook.raw_payload, v_source.mapping_config_id);
    UPDATE public.webhook_inbox
       SET transformed_payload = COALESCE(v_transformed, '{}'::jsonb)
     WHERE id = v_webhook_id;
  END IF;

  v_transformed := COALESCE(v_transformed, '{}'::jsonb);
  v_shipment := COALESCE(v_transformed->'shipment', '{}'::jsonb);

  v_tracking := NULLIF(v_shipment->>'tracking_number', '');
  IF v_tracking IS NULL THEN
    v_tracking := NULLIF(v_shipment->>'barcode', '');
  END IF;
  IF v_tracking IS NULL THEN
    v_tracking := NULLIF(v_transformed->>'barcode', '');
  END IF;
  IF v_tracking IS NULL THEN
    v_tracking := NULLIF(v_webhook.raw_payload->>'barcode', '');
  END IF;

  IF v_tracking IS NULL THEN
    PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'webhook_processing',
      p_resource_type := 'webhook_inbox',
      p_resource_id := v_webhook_id,
      p_decision_point := 'shipment_lookup',
      p_decision_outcome := 'missing_tracking',
      p_performed_by_system := v_system,
      p_correlation_id := v_correlation_id,
      p_decision_inputs := jsonb_build_object('webhook_id', v_webhook_id)
    );
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object('status', 'skipped_missing_tracking', 'webhook_id', v_webhook_id);
    RETURN v_response;
  END IF;

  v_provider_status_raw := NULLIF(v_shipment->>'provider_status', '');
  IF v_provider_status_raw IS NULL THEN
    v_provider_status_raw := NULLIF(v_transformed->>'newStatus', '');
  END IF;
  IF v_provider_status_raw IS NULL THEN
    v_provider_status_raw := NULLIF(v_webhook.raw_payload->>'newStatus', '');
  END IF;

  IF v_provider_status_raw IS NULL THEN
    PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'webhook_processing',
      p_resource_type := 'webhook_inbox',
      p_resource_id := v_webhook_id,
      p_decision_point := 'status_mapping',
      p_decision_outcome := 'missing_status',
      p_performed_by_system := v_system,
      p_correlation_id := v_correlation_id,
      p_decision_inputs := jsonb_build_object('tracking_number', v_tracking)
    );
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object('status', 'skipped_missing_status', 'tracking_number', v_tracking);
    RETURN v_response;
  END IF;

  SELECT provider_value_normalized, canonical_value, mapping_id
    INTO v_provider_status_norm, v_canonical_status, v_status_mapping_id
    FROM public.resolve_field_mapping_enum_v1(
      'shipment_status',
      v_provider_name,
      'inbound',
      v_provider_status_raw
    );

  IF v_provider_status_norm IS NULL THEN
    PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'transformation',
      p_resource_type := 'webhook_inbox',
      p_resource_id := v_webhook_id,
      p_decision_point := 'status_mapping',
      p_decision_outcome := 'invalid_status',
      p_performed_by_system := v_system,
      p_correlation_id := v_correlation_id,
      p_decision_inputs := jsonb_build_object('provider_status', v_provider_status_raw)
    );
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object('status', 'skipped_invalid_status', 'provider_status', v_provider_status_raw);
    RETURN v_response;
  END IF;

  IF v_canonical_status IS NULL THEN
    PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'transformation',
      p_resource_type := 'webhook_inbox',
      p_resource_id := v_webhook_id,
      p_decision_point := 'status_mapping',
      p_decision_outcome := 'unmapped_status',
      p_performed_by_system := v_system,
      p_correlation_id := v_correlation_id,
      p_decision_inputs := jsonb_build_object(
        'provider_status', v_provider_status_raw,
        'provider_status_normalized', v_provider_status_norm,
        'provider_name', v_provider_name
      )
    );
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object(
      'status', 'skipped_unmapped_status',
      'provider_status', v_provider_status_raw,
      'provider_status_normalized', v_provider_status_norm
    );
    RETURN v_response;
  END IF;

  IF NOT public.is_active_lookup_value_v1('shipment_status', v_canonical_status, TRUE) THEN
    PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'transformation',
      p_resource_type := 'webhook_inbox',
      p_resource_id := v_webhook_id,
      p_decision_point := 'status_mapping',
      p_decision_outcome := 'invalid_canonical_status',
      p_performed_by_system := v_system,
      p_correlation_id := v_correlation_id,
      p_decision_inputs := jsonb_build_object(
        'provider_status', v_provider_status_raw,
        'provider_status_normalized', v_provider_status_norm,
        'provider_name', v_provider_name,
        'canonical_status', v_canonical_status,
        'status_mapping_id', v_status_mapping_id
      )
    );
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object(
      'status', 'skipped_invalid_canonical_status',
      'provider_status', v_provider_status_raw,
      'provider_status_normalized', v_provider_status_norm,
      'canonical_status', v_canonical_status
    );
    RETURN v_response;
  END IF;

  PERFORM public.log_decision(
    p_organization_id := v_org_id,
    p_decision_category := 'transformation',
    p_resource_type := 'webhook_inbox',
    p_resource_id := v_webhook_id,
    p_decision_point := 'status_mapping',
    p_decision_outcome := 'mapped',
    p_performed_by_system := v_system,
    p_correlation_id := v_correlation_id,
    p_decision_inputs := jsonb_build_object(
      'provider_status', v_provider_status_raw,
      'provider_status_normalized', v_provider_status_norm,
      'canonical_status', v_canonical_status,
      'provider_name', v_provider_name,
      'status_mapping_id', v_status_mapping_id
    )
  );

  SELECT id, status
    INTO v_shipment_id, v_previous_status
    FROM public.shipments
   WHERE client_id = v_client_id
     AND tracking_upper = upper(v_tracking)
   LIMIT 1;

  IF v_shipment_id IS NULL THEN
    PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'webhook_processing',
      p_resource_type := 'webhook_inbox',
      p_resource_id := v_webhook_id,
      p_decision_point := 'shipment_lookup',
      p_decision_outcome := 'shipment_not_found',
      p_performed_by_system := v_system,
      p_correlation_id := v_correlation_id,
      p_decision_inputs := jsonb_build_object(
        'tracking_number', v_tracking,
        'client_id', v_client_id
      )
    );
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object('status', 'skipped_shipment_missing', 'tracking_number', v_tracking);
    RETURN v_response;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.shipment_actions sa
     WHERE sa.shipment_id = v_shipment_id
       AND sa.action_data->>'webhook_id' = v_webhook_id::text
     LIMIT 1
  ) THEN
    PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'webhook_processing',
      p_resource_type := 'shipment',
      p_resource_id := v_shipment_id,
      p_decision_point := 'status_update',
      p_decision_outcome := 'duplicate_webhook',
      p_performed_by_system := v_system,
      p_correlation_id := v_correlation_id,
      p_decision_inputs := jsonb_build_object('webhook_id', v_webhook_id)
    );
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object('status', 'duplicate_webhook', 'shipment_id', v_shipment_id);
    RETURN v_response;
  END IF;

  v_time_raw := NULLIF(v_shipment->>'occurred_at', '');
  IF v_time_raw IS NULL THEN
    v_time_raw := NULLIF(v_shipment->>'time', '');
  END IF;
  IF v_time_raw IS NULL THEN
    v_time_raw := NULLIF(v_transformed->>'time', '');
  END IF;
  IF v_time_raw IS NULL THEN
    v_time_raw := NULLIF(v_webhook.raw_payload->>'time', '');
  END IF;

  IF v_time_raw IS NOT NULL THEN
    BEGIN
      v_occurred_at := to_timestamp((v_time_raw::numeric) / 1000.0);
    EXCEPTION
      WHEN others THEN
        BEGIN
          v_occurred_at := v_time_raw::timestamptz;
        EXCEPTION
          WHEN others THEN
            v_occurred_at := NULL;
        END;
    END;
  END IF;

  UPDATE public.shipments
     SET status = v_canonical_status,
         status_updated_at = COALESCE(v_occurred_at, now()),
         updated_at = now()
   WHERE id = v_shipment_id
     AND client_id = v_client_id;

  v_action_data := jsonb_strip_nulls(jsonb_build_object(
    'webhook_id', v_webhook_id,
    'webhook_source_id', v_source_id,
    'source_identifier', v_source.source_identifier,
    'provider_status', v_provider_status_raw,
    'provider_status_normalized', v_provider_status_norm,
    'status_mapping_id', v_status_mapping_id,
    'tracking_number', v_tracking,
    'barcode', v_shipment->>'barcode',
    'bundle_id', v_shipment->>'bundle_id',
    'invoice_number', v_shipment->>'invoice_number',
    'cod', v_shipment->'cod',
    'payment_type', v_shipment->>'payment_type',
    'driver_name', v_shipment->>'driver_name',
    'driver_phone', v_shipment->>'driver_phone',
    'attachment_urls', v_shipment->'attachment_urls',
    'webhook_url', v_shipment->>'webhook_url',
    'package_id', v_shipment->>'package_id'
  ));

  INSERT INTO public.shipment_actions (
    shipment_id,
    organization_id,
    client_id,
    action_type,
    action_category,
    canonical_status,
    performed_by_system,
    action_data,
    timestamp
  ) VALUES (
    v_shipment_id,
    v_org_id,
    v_client_id,
    'status_change',
    'operational',
    v_canonical_status,
    v_system,
    v_action_data,
    COALESCE(v_occurred_at, now())
  );

  PERFORM public.log_decision(
    p_organization_id := v_org_id,
    p_decision_category := 'webhook_processing',
    p_resource_type := 'shipment',
    p_resource_id := v_shipment_id,
    p_decision_point := 'status_update',
    p_decision_outcome := 'updated',
    p_performed_by_system := v_system,
    p_correlation_id := v_correlation_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'previous_status', v_previous_status,
      'canonical_status', v_canonical_status,
      'provider_status', v_provider_status_norm,
      'status_mapping_id', v_status_mapping_id
    ))
  );

  SELECT *
    INTO v_policy_row
    FROM public.resolve_settings_row_from_context(
      'client_webhook_policy',
      jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_org_id,
        'client_id', v_client_id,
        'sender_id', v_sender_id,
        'webhook_source_id', v_source_id
      ))
    )
   LIMIT 1;

  v_policy := COALESCE(v_policy_row.value, '{}'::jsonb);

  IF v_policy_row.settings_id IS NOT NULL THEN
    v_settings_resolution_id := public.log_settings_resolution(
      p_organization_id := v_org_id,
      p_category := 'client_webhook_policy',
      p_winning_scope_type := v_policy_row.scope_type,
      p_winning_scope_id := v_policy_row.scope_id,
      p_winning_settings_id := v_policy_row.settings_id,
      p_winning_settings_version_id := v_policy_row.settings_version_id,
      p_winning_version := COALESCE(v_policy_row.version, 1),
      p_scope_path := v_policy_row.scope_path,
      p_inputs := jsonb_strip_nulls(jsonb_build_object(
        'webhook_id', v_webhook_id,
        'shipment_id', v_shipment_id,
        'canonical_status', v_canonical_status,
        'provider_status', v_provider_status_norm,
        'client_id', v_client_id,
        'sender_id', v_sender_id,
        'webhook_source_id', v_source_id
      )),
      p_merge_notes := NULL
    );
  END IF;

  v_forward_allowed := COALESCE(NULLIF(v_policy->>'enabled', '')::BOOLEAN, FALSE);
  v_url := NULLIF(v_policy->>'url', '');
  IF v_forward_allowed AND v_url IS NULL THEN
    v_forward_allowed := FALSE;
    v_forward_reason := 'missing_url';
  END IF;

  v_filter_mode := COALESCE(NULLIF(v_policy#>>'{filter,mode}', ''), 'all');
  v_filter_statuses := COALESCE(v_policy#>'{filter,statuses}', '[]'::jsonb);

  IF v_forward_allowed THEN
    IF v_filter_mode = 'none' THEN
      v_forward_allowed := FALSE;
      v_forward_reason := 'filter_none';
    ELSIF v_filter_mode = 'allowlist' THEN
      SELECT EXISTS(
        SELECT 1
          FROM jsonb_array_elements_text(v_filter_statuses) AS s(val)
         WHERE lower(s.val) = lower(v_canonical_status)
      ) INTO v_filter_has;
      v_forward_allowed := v_filter_has;
      IF NOT v_filter_has THEN
        v_forward_reason := 'filter_allowlist_miss';
      END IF;
    ELSIF v_filter_mode = 'blocklist' THEN
      SELECT EXISTS(
        SELECT 1
          FROM jsonb_array_elements_text(v_filter_statuses) AS s(val)
         WHERE lower(s.val) = lower(v_canonical_status)
      ) INTO v_filter_has;
      v_forward_allowed := NOT v_filter_has;
      IF v_filter_has THEN
        v_forward_reason := 'filter_blocked';
      END IF;
    ELSIF v_filter_mode <> 'all' THEN
      v_forward_allowed := FALSE;
      v_forward_reason := 'filter_unknown';
    END IF;
  END IF;

  PERFORM public.log_decision(
    p_organization_id := v_org_id,
    p_decision_category := 'webhook_routing',
    p_resource_type := 'webhook_inbox',
    p_resource_id := v_webhook_id,
    p_decision_point := 'client_webhook_filter',
    p_decision_outcome := CASE WHEN v_forward_allowed THEN 'forward' ELSE 'skip' END,
    p_performed_by_system := v_system,
    p_correlation_id := v_correlation_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'canonical_status', v_canonical_status,
      'filter_mode', v_filter_mode,
      'filter_statuses', v_filter_statuses,
      'policy_enabled', COALESCE(NULLIF(v_policy->>'enabled', '')::BOOLEAN, FALSE),
      'url', v_url
    )),
    p_decision_reason := v_forward_reason,
    p_settings_resolution_id := v_settings_resolution_id
  );

  IF v_forward_allowed THEN
    v_payload_mapping_id := NULLIF(v_policy#>>'{payload,mapping_config_id}', '')::UUID;
    IF v_payload_mapping_id IS NOT NULL THEN
      v_payload := public.apply_mapping_config(v_webhook.raw_payload, v_payload_mapping_id);
    ELSE
      v_payload_mode := COALESCE(NULLIF(v_policy#>>'{payload,mode}', ''), 'passthrough_raw');
      IF v_payload_mode = 'passthrough_transformed' THEN
        v_payload := v_transformed;
      ELSIF v_payload_mode = 'shipment_fields' THEN
        -- Chosen when the client turned updates on: named fields of the client's own shipment, never the partner's message.
        v_payload := public.client_updates_payload_v1(v_client_id, v_shipment_id, v_canonical_status, v_previous_status, v_occurred_at);
      ELSE
        v_payload := v_webhook.raw_payload;
      END IF;
    END IF;

    v_headers := COALESCE(v_policy->'headers', '{}'::jsonb);
    IF jsonb_typeof(v_headers) <> 'object' THEN
      v_headers := '{}'::jsonb;
    END IF;
    IF NOT (v_headers ? 'content-type') THEN
      v_headers := v_headers || jsonb_build_object('content-type', 'application/json');
    END IF;

    v_method := upper(COALESCE(NULLIF(v_policy->>'method', ''), 'POST'));
    v_auth := v_policy->'auth';
    IF jsonb_typeof(v_auth) <> 'object' THEN
      v_auth := NULL;
    END IF;

    INSERT INTO public.outbound_calls (
      call_type,
      target_type,
      target_id,
      method,
      url,
      headers,
      body,
      correlation_id,
      shipment_id,
      context,
      workflow_run_step_id
    ) VALUES (
      'client_webhook',
      'client',
      v_client_id,
      v_method,
      v_url,
      v_headers,
      COALESCE(v_payload, '{}'::jsonb),
      v_correlation_id,
      v_shipment_id,
      jsonb_strip_nulls(jsonb_build_object(
        'webhook_id', v_webhook_id,
        'webhook_source_id', v_source_id,
        'client_id', v_client_id,
        'shipment_id', v_shipment_id,
        'canonical_status', v_canonical_status,
        'provider_status', v_provider_status_norm,
        'status_mapping_id', v_status_mapping_id,
        'shipment_fields', CASE WHEN v_payload_mapping_id IS NULL AND v_payload_mode = 'shipment_fields' THEN TRUE END,
        'auth', v_auth
      )),
      p_step.id
    )
    RETURNING id INTO v_outbound_id;

    PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'webhook_routing',
      p_resource_type := 'outbound_call',
      p_resource_id := v_outbound_id,
      p_decision_point := 'client_webhook_enqueue',
      p_decision_outcome := 'enqueued',
      p_performed_by_system := v_system,
      p_correlation_id := v_correlation_id,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'shipment_id', v_shipment_id,
        'canonical_status', v_canonical_status,
        'method', v_method,
        'url', v_url
      )),
      p_settings_resolution_id := v_settings_resolution_id
    );
  END IF;

  v_response.status := 'completed';
  v_response.workflow_status := NULL;
  v_response.next_run_at := NULL;
  v_response.last_error := NULL;
  v_response.retry_attempt := COALESCE(p_step.retry_attempt, 1);
  v_response.max_retries := COALESCE(p_step.max_retries, 3);
  v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'shipment_id', v_shipment_id,
    'tracking_number', v_tracking,
    'canonical_status', v_canonical_status,
    'provider_status', v_provider_status_raw,
    'forwarded', v_forward_allowed,
    'outbound_call_id', v_outbound_id
  ));
  v_response.context_patch := jsonb_strip_nulls(jsonb_build_object(
    'shipment', jsonb_build_object(
      'id', v_shipment_id,
      'tracking_number', v_tracking,
      'status', v_canonical_status
    ),
    'client_webhook', jsonb_build_object(
      'forwarded', v_forward_allowed,
      'outbound_call_id', v_outbound_id
    )
  ));

  RETURN v_response;
EXCEPTION
  WHEN others THEN
    v_response.status := 'failed';
    v_response.last_error := SQLERRM;
    v_response.operation_result := jsonb_build_object('error', SQLERRM);
    RETURN v_response;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_comms_reply_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_response public.workflow_handler_response;
  v_webhook_id UUID;
  v_webhook RECORD;
  v_source RECORD;
  v_transformed JSONB;
  v_comm JSONB;
  v_org_id UUID;
  v_client_id UUID;

  v_reply_result JSONB;
  v_mark_result JSONB;
  v_stop_workflow BOOLEAN := FALSE;
  v_stop_reason TEXT := 'reply_received';

  v_receipt_result JSONB;
BEGIN
  BEGIN
    v_webhook_id := NULLIF(p_run.context->>'webhook_id', '')::UUID;
  EXCEPTION
    WHEN others THEN
      v_webhook_id := NULL;
  END;

  IF v_webhook_id IS NULL THEN
    v_response.status := 'failed';
    v_response.last_error := 'missing_webhook_id';
    v_response.operation_result := jsonb_build_object('error', 'missing_webhook_id');
    RETURN v_response;
  END IF;

  SELECT wi.*
    INTO v_webhook
    FROM public.webhook_inbox wi
   WHERE wi.id = public.workflow_run_record_id_v1(p_run, 'public.webhook_inbox', v_webhook_id::text);

  IF NOT FOUND THEN
    v_response.status := 'failed';
    v_response.last_error := 'webhook_not_found';
    v_response.operation_result := jsonb_build_object('error', 'webhook_not_found', 'webhook_id', v_webhook_id);
    RETURN v_response;
  END IF;

  SELECT ws.id,
         ws.organization_id,
         ws.mapping_config_id,
         ws.sender_id,
         s.client_id
    INTO v_source
    FROM public.webhook_sources ws
    LEFT JOIN public.senders s ON s.id = ws.sender_id
   WHERE ws.id = v_webhook.webhook_source_id;

  IF NOT FOUND THEN
    v_response.status := 'failed';
    v_response.last_error := 'webhook_source_not_found';
    v_response.operation_result := jsonb_build_object('error', 'webhook_source_not_found', 'webhook_source_id', v_webhook.webhook_source_id);
    RETURN v_response;
  END IF;

  v_org_id := COALESCE(
    NULLIF(p_run.context->>'organization_id', '')::UUID,
    v_source.organization_id
  );
  v_client_id := v_source.client_id;

  -- Map payload into a canonical communication object via mapping_configs (row-driven).
  v_transformed := public.apply_mapping_config(v_webhook.raw_payload, v_source.mapping_config_id);
  v_comm := COALESCE(v_transformed->'communication', '{}'::jsonb);

  -- Persist transformed payload for observability/troubleshooting.
  UPDATE public.webhook_inbox
     SET transformed_payload = COALESCE(v_transformed, '{}'::jsonb)
   WHERE id = v_webhook_id;

  -- Status receipt: update comms_attempts and stop (no auto-reply).
  IF NULLIF(COALESCE(v_comm->>'status', ''), '') IS NOT NULL THEN
    v_receipt_result := public.process_comms_delivery_receipt(
      p_webhook_id := v_webhook_id,
      p_webhook_source_id := v_source.id,
      p_comm := v_comm,
      p_organization_id := v_org_id
    );

    v_response.status := 'completed';
    v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'webhook_id', v_webhook_id,
      'receipt', v_receipt_result
    ));
    RETURN v_response;
  END IF;

  -- Inbound message: policy-driven automated reply (queues outbound_calls; no direct network calls).
  v_reply_result := public.send_comms_reply(
    v_webhook_id,
    v_source.id,
    v_comm,
    v_org_id
  );

  v_stop_workflow := COALESCE(NULLIF(v_reply_result->>'stop_workflow', '')::BOOLEAN, FALSE);
  IF COALESCE(NULLIF(v_reply_result->>'opt_out', '')::BOOLEAN, FALSE) THEN
    v_stop_reason := 'opt_out';
  END IF;

  -- Mark reply receipt on the related workflow run (scoped + policy-driven stop).
  v_mark_result := public.worker_action_mark_communication_reply(
    v_webhook_id,
    jsonb_strip_nulls(jsonb_build_object(
      'stop_reason', v_stop_reason,
      'stop_workflow', v_stop_workflow,
      'organization_id', v_org_id,
      'client_id', v_client_id
    )),
    jsonb_build_object('transformed_payload', jsonb_build_object('communication', v_comm))
  );

  v_response.status := 'completed';
  v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'webhook_id', v_webhook_id,
    'reply', v_reply_result,
    'mark_reply', v_mark_result
  ));
  v_response.context_patch := jsonb_strip_nulls(jsonb_build_object(
    'comms_reply', v_reply_result
  ));
  RETURN v_response;
EXCEPTION
  WHEN others THEN
    v_response.status := 'failed';
    v_response.last_error := SQLERRM;
    v_response.operation_result := jsonb_build_object('error', SQLERRM);
    RETURN v_response;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_shipment_create_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_ctx_patch JSONB := COALESCE(v_ctx->'workflow'->'context_patch', '{}'::jsonb);
    v_payload JSONB := COALESCE(v_ctx->'payload', '{}'::jsonb);
    v_transformed_payload JSONB := COALESCE(v_ctx->'transformed_payload', '{}'::jsonb);
    v_materialized_payload JSONB := CASE
      WHEN jsonb_typeof(v_transformed_payload) = 'object' AND v_transformed_payload <> '{}'::jsonb
        THEN v_transformed_payload
      ELSE v_payload
    END;
    v_resource JSONB := COALESCE(v_payload->'resource', '{}'::jsonb);
    v_payload_shipment JSONB := jsonb_strip_nulls(
      COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload->'shipment') = 'object' THEN v_materialized_payload->'shipment' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_resource->'shipment') = 'object' THEN v_resource->'shipment' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx_patch->'shipment') = 'object' THEN v_ctx_patch->'shipment' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx->'shipment') = 'object' THEN v_ctx->'shipment' END, '{}'::jsonb)
    );
    v_payload_recipient JSONB := jsonb_strip_nulls(
      COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload->'recipient') = 'object' THEN v_materialized_payload->'recipient' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload#>'{shipment,recipient}') = 'object' THEN v_materialized_payload#>'{shipment,recipient}' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_resource->'recipient') = 'object' THEN v_resource->'recipient' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_resource#>'{shipment,recipient}') = 'object' THEN v_resource#>'{shipment,recipient}' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx_patch->'recipient') = 'object' THEN v_ctx_patch->'recipient' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx_patch#>'{shipment,recipient}') = 'object' THEN v_ctx_patch#>'{shipment,recipient}' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx->'recipient') = 'object' THEN v_ctx->'recipient' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx#>'{shipment,recipient}') = 'object' THEN v_ctx#>'{shipment,recipient}' END, '{}'::jsonb)
    );
    v_payload_address JSONB := jsonb_strip_nulls(
      COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload->'address') = 'object' THEN v_materialized_payload->'address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload->'destination_address') = 'object' THEN v_materialized_payload->'destination_address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload#>'{shipment,recipient,address}') = 'object' THEN v_materialized_payload#>'{shipment,recipient,address}' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_resource->'address') = 'object' THEN v_resource->'address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_resource->'destination_address') = 'object' THEN v_resource->'destination_address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx_patch->'address') = 'object' THEN v_ctx_patch->'address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx_patch->'destination_address') = 'object' THEN v_ctx_patch->'destination_address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx->'address') = 'object' THEN v_ctx->'address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx->'destination_address') = 'object' THEN v_ctx->'destination_address' END, '{}'::jsonb)
    );

    v_org UUID := COALESCE(
        NULLIF(v_ctx->>'organization_id', '')::UUID,
        NULLIF(v_ctx_patch->>'organization_id', '')::UUID
    );
    v_client UUID := COALESCE(
        public.workflow_run_record_id_v1(p_run, 'public.clients', v_ctx->>'client_id'),
        public.workflow_run_record_id_v1(p_run, 'public.clients', v_ctx_patch->>'client_id')
    );
    v_sender UUID := COALESCE(
        public.workflow_run_record_id_v1(p_run, 'public.senders', v_ctx->>'sender_id'),
        public.workflow_run_record_id_v1(p_run, 'public.senders', v_ctx_patch->>'sender_id')
    );
    v_planned_id UUID := COALESCE(
        NULLIF(v_ctx->>'planned_shipment_id', '')::UUID,
        NULLIF(v_ctx->>'planned_resource_id', '')::UUID,
        NULLIF(v_ctx_patch->>'planned_shipment_id', '')::UUID,
        NULLIF(v_ctx_patch->>'planned_resource_id', '')::UUID,
        NULLIF((v_ctx->'shipment'->>'id'), '')::UUID,
        NULLIF((v_ctx_patch->'shipment'->>'id'), '')::UUID
    );
    v_planned_tracking TEXT := COALESCE(
        NULLIF(v_ctx->>'planned_tracking_number', ''),
        NULLIF(v_ctx_patch->>'planned_tracking_number', ''),
        NULLIF((v_ctx->'shipment'->>'tracking_number'), ''),
        NULLIF((v_ctx_patch->'shipment'->>'tracking_number'), '')
    );
    v_service_type TEXT := COALESCE(
        NULLIF(v_ctx->>'service_type', ''),
        NULLIF(v_ctx_patch->>'service_type', ''),
        NULLIF(v_payload_shipment->>'service_type', ''),
        'delivery'
    );
    v_service_level TEXT := COALESCE(
        NULLIF(v_ctx->>'service_level', ''),
        NULLIF(v_ctx_patch->>'service_level', ''),
        NULLIF(v_payload_shipment->>'service_level', '')
    );
    v_provider_service_type TEXT;
    v_provider_service_level TEXT;
    v_status TEXT := COALESCE(NULLIF(v_ctx->>'initial_status', ''), 'pending');
    v_metadata_source UUID := COALESCE(
        public.workflow_run_record_id_v1(p_run, 'public.webhook_inbox', v_ctx->>'webhook_id'),
        public.workflow_run_record_id_v1(p_run, 'public.webhook_inbox', v_ctx_patch->>'webhook_id')
    );
    v_requested_by UUID := COALESCE(
        NULLIF(v_ctx->>'requested_by', '')::UUID,
        NULLIF(v_ctx_patch->>'requested_by', '')::UUID
    );

    v_client_reference TEXT := COALESCE(
        NULLIF(v_ctx->>'client_reference_number', ''),
        NULLIF(v_ctx_patch->>'client_reference_number', ''),
        NULLIF(v_ctx#>>'{shipment,client_reference_number}', ''),
        NULLIF(v_ctx_patch#>>'{shipment,client_reference_number}', ''),
        NULLIF(v_payload_shipment->>'client_reference_number', ''),
        NULLIF(v_payload_shipment->>'reference_number', ''),
        NULLIF(v_payload_shipment->>'external_id', ''),
        NULLIF(v_resource->>'client_reference_number', ''),
        NULLIF(v_resource#>>'{shipment,client_reference_number}', '')
    );
    v_carrier_reference TEXT := COALESCE(
        NULLIF(v_ctx->>'carrier_reference_number', ''),
        NULLIF(v_ctx_patch->>'carrier_reference_number', ''),
        NULLIF(v_ctx#>>'{shipment,carrier_reference_number}', ''),
        NULLIF(v_ctx_patch#>>'{shipment,carrier_reference_number}', ''),
        NULLIF(v_payload_shipment->>'carrier_reference_number', ''),
        NULLIF(v_payload_shipment->>'carrier_reference', ''),
        NULLIF(v_resource->>'carrier_reference_number', ''),
        NULLIF(v_resource#>>'{shipment,carrier_reference_number}', '')
    );

    -- Set by ui_create_shipment_v1 and the shipment import, never from a provider payload.
    v_reject_existing BOOLEAN := COALESCE(v_ctx#>>'{create_rules,reject_existing}', '') = 'true';
    v_owner_sender UUID := CASE
      WHEN v_ctx#>>'{create_rules,recipient_owner}' = 'sender' THEN v_sender
    END;
    v_recipient_id UUID := COALESCE(
        NULLIF(v_ctx->>'recipient_id', '')::UUID,
        NULLIF(v_ctx_patch->>'recipient_id', '')::UUID,
        NULLIF(v_payload_recipient->>'id', '')::UUID
    );
    v_recipient_external_id TEXT := NULLIF(btrim(COALESCE(v_payload_recipient->>'external_id', '')), '');
    v_recipient_name TEXT := NULLIF(btrim(COALESCE(v_payload_recipient->>'name', '')), '');
    v_recipient_phone TEXT := COALESCE(
        NULLIF(btrim(COALESCE(v_payload_recipient->>'phone_number', '')), ''),
        NULLIF(btrim(COALESCE(v_payload_recipient->>'phone', '')), '')
    );
    v_recipient_phone_normalized TEXT;
    v_recipient_email TEXT := NULLIF(btrim(COALESCE(v_payload_recipient->>'email', '')), '');

    v_address_line1 TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'line1', v_payload_address->>'normalized_line1', '')), '');
    v_address_line2 TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'line2', v_payload_address->>'normalized_line2', '')), '');
    v_address_district TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'district', '')), '');
    v_address_city TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'city', '')), '');
    v_address_province TEXT := COALESCE(
        NULLIF(btrim(v_payload_address->>'province'), ''),
        NULLIF(btrim(v_payload_address->>'region'), ''),
        v_address_city
    );
    v_address_postal_code TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'postal_code', '')), '');
    v_address_country TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'country_code', v_payload_address->>'country', '')), '');
    v_address_directions TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'additional_directions', v_payload_address->>'directions', '')), '');
    v_address_lat_text TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'lat', v_payload_address->>'latitude', '')), '');
    v_address_lng_text TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'lng', v_payload_address->>'longitude', '')), '');
    v_address_lat NUMERIC;
    v_address_lng NUMERIC;
    v_address_sa_short_code TEXT;
    v_address_geocoding_policy JSONB;
    v_address_short_plugin JSONB;
    v_address_coordinates geography;
    v_destination_address_id UUID;

    v_cod_amount_text TEXT := NULLIF(btrim(COALESCE(v_payload_shipment->>'cod_amount', v_payload_shipment->>'cash_on_delivery_amount', '')), '');
    v_cod_amount NUMERIC;
    v_cod_currency TEXT := COALESCE(
      NULLIF(btrim(COALESCE(v_payload_shipment->>'cod_currency', '')), ''),
      NULLIF(btrim(COALESCE(v_payload_shipment->>'currency', '')), '')
    );

    v_logistics_refs JSONB;
    v_reference_map JSONB := '{}'::jsonb;
    v_refs JSONB := '{}'::jsonb;
    v_ref_meta JSONB;
    v_input_metadata JSONB := '{}'::jsonb;

    v_correlation_id UUID;
    v_row_id UUID;
    v_tracking_number TEXT;
    v_operation TEXT := 'inserted';
    v_result public.workflow_handler_response;
BEGIN
    BEGIN
      v_correlation_id := NULLIF(v_ctx->>'correlation_id', '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_correlation_id := NULL;
    END;
    IF v_correlation_id IS NULL THEN
      BEGIN
        v_correlation_id := NULLIF(v_ctx_patch->>'correlation_id', '')::UUID;
      EXCEPTION
        WHEN others THEN
          v_correlation_id := NULL;
      END;
    END IF;

    IF v_recipient_phone IS NOT NULL THEN
      v_recipient_phone_normalized := public.normalize_phone_number(v_recipient_phone);
    END IF;

    IF v_cod_amount_text IS NOT NULL THEN
      IF v_cod_amount_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        v_cod_amount := v_cod_amount_text::NUMERIC;
      ELSE
        RAISE EXCEPTION 'execute_shipment_create_v1 cod_amount must be numeric';
      END IF;
    END IF;

    IF v_address_lat_text IS NOT NULL THEN
      IF v_address_lat_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        v_address_lat := v_address_lat_text::NUMERIC;
      ELSE
        RAISE EXCEPTION 'execute_shipment_create_v1 address.lat must be numeric';
      END IF;
    END IF;
    IF v_address_lng_text IS NOT NULL THEN
      IF v_address_lng_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        v_address_lng := v_address_lng_text::NUMERIC;
      ELSE
        RAISE EXCEPTION 'execute_shipment_create_v1 address.lng must be numeric';
      END IF;
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM public.lookup_values lv
        JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
       WHERE ld.category = 'service_type'
         AND lv.value = v_service_type
         AND COALESCE(lv.status, 'active') = 'active'
    ) THEN
      v_provider_service_type := v_service_type;
      v_service_type := 'delivery';
    END IF;

    IF v_service_level IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
           FROM public.lookup_values lv
           JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
          WHERE ld.category = 'service_level'
            AND lv.value = v_service_level
            AND COALESCE(lv.status, 'active') = 'active'
       ) THEN
      v_provider_service_level := v_service_level;
      IF v_provider_service_type IS NOT NULL
         AND EXISTS (
           SELECT 1
             FROM public.lookup_values lv
             JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
            WHERE ld.category = 'service_level'
              AND lv.value = v_provider_service_type
              AND COALESCE(lv.status, 'active') = 'active'
         ) THEN
        v_service_level := v_provider_service_type;
      ELSE
        v_service_level := NULL;
      END IF;
    END IF;

    IF v_provider_service_type IS NOT NULL OR v_provider_service_level IS NOT NULL THEN
      v_input_metadata := v_input_metadata || jsonb_strip_nulls(jsonb_build_object(
        'provider_service_type', v_provider_service_type,
        'provider_service_level', v_provider_service_level
      ));
    END IF;

    IF v_org IS NULL OR v_client IS NULL OR v_planned_tracking IS NULL THEN
        v_result.status := 'failed';
        v_result.last_error := format(
          'execute_shipment_create_v1: missing required context (org %s, client %s, tracking %s)',
          COALESCE(v_org::TEXT, '<NULL>'),
          COALESCE(v_client::TEXT, '<NULL>'),
          COALESCE(v_planned_tracking, '<NULL>')
        );
        v_result.operation_result := jsonb_build_object(
          'reason', 'missing_required_context_failed_webhook_inbox',
          'error', v_result.last_error,
          'webhook_id', v_metadata_source,
          'organization_id', v_org,
          'client_id', v_client,
          'planned_tracking_number', v_planned_tracking
        );
        v_result.context_patch := jsonb_build_object(
          'shipment_create_error', v_result.operation_result
        );

        IF v_metadata_source IS NOT NULL THEN
          UPDATE public.webhook_inbox wi
             SET processing_status = 'failed',
                 processed_at = COALESCE(wi.processed_at, now()),
                 error_message = v_result.last_error,
                 updated_at = now()
           WHERE wi.id = v_metadata_source
             AND wi.processing_status IS DISTINCT FROM 'succeeded';

          IF v_org IS NOT NULL THEN
            PERFORM public.log_decision(
              p_organization_id := v_org,
              p_decision_category := 'webhook_processing',
              p_resource_type := 'webhook_inbox',
              p_resource_id := v_metadata_source,
              p_decision_point := 'shipment_create_context',
              p_decision_outcome := 'failed',
              p_performed_by_system := 'workflow_handlers.execute_shipment_create_v1',
              p_correlation_id := v_correlation_id,
              p_decision_inputs := v_result.operation_result,
              p_decision_reason := v_result.last_error
            );
          END IF;
        END IF;

        RETURN v_result;
    END IF;

    -- A planned id is only a wish. One that is in use names another shipment.
    IF v_planned_id IS NULL OR EXISTS (SELECT 1 FROM public.shipments s WHERE s.id = v_planned_id) THEN
        v_planned_id := gen_random_uuid();
    END IF;

    v_address_sa_short_code := public.address_sa_short_code_from_payload_v1(v_payload_address);
    v_address_coordinates := public.address_coordinates_from_payload_v1(v_payload_address);
    IF v_address_sa_short_code IS NOT NULL THEN
      v_address_geocoding_policy := COALESCE(
        public.resolve_settings('geocoding_policy', 'client', v_client),
        public.resolve_settings('geocoding_policy', 'tenant', v_org),
        public.resolve_settings('geocoding_policy', 'global', NULL),
        '{}'::jsonb
      );
      v_address_short_plugin := workflow_handlers.geocoding_get_plugin(v_address_geocoding_policy, 'short_code');
      v_address_sa_short_code := public.geocoding_normalize_candidate_code(
        v_address_sa_short_code,
        NULLIF(v_address_short_plugin->'params'->>'code_regex', '')
      );
    END IF;

    IF v_recipient_id IS NOT NULL THEN
      PERFORM 1
        FROM public.recipients r
       WHERE r.id = v_recipient_id
         AND r.client_id = v_client
         AND r.organization_id = v_org;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'execute_shipment_create_v1 recipient % is outside shipment client scope', v_recipient_id;
      END IF;
    END IF;

    IF v_recipient_id IS NULL AND v_recipient_external_id IS NOT NULL THEN
      SELECT r.id
        INTO v_recipient_id
        FROM public.recipients r
       WHERE r.client_id = v_client
         AND r.external_id = v_recipient_external_id
       ORDER BY r.created_at ASC, r.id ASC
       LIMIT 1;
    END IF;

    IF v_recipient_id IS NULL AND v_recipient_phone_normalized IS NOT NULL THEN
      -- A sender's own entry is reused only when it says the same thing.
      SELECT r.id
        INTO v_recipient_id
        FROM public.recipients r
       WHERE r.client_id = v_client
         AND public.normalize_phone_number(r.phone_number) = v_recipient_phone_normalized
         AND r.owner_sender_id IS NOT DISTINCT FROM v_owner_sender
         AND (v_owner_sender IS NULL OR (
           r.name = v_recipient_name AND r.email IS NOT DISTINCT FROM v_recipient_email
         ))
       ORDER BY r.created_at ASC, r.id ASC
       LIMIT 1;
    END IF;

    IF v_recipient_id IS NULL AND v_recipient_name IS NOT NULL AND v_recipient_phone IS NOT NULL THEN
      INSERT INTO public.recipients (
        organization_id,
        client_id,
        external_id,
        name,
        phone_number,
        phone_validation_status,
        email,
        owner_sender_id
      )
      VALUES (
        v_org,
        v_client,
        v_recipient_external_id,
        v_recipient_name,
        v_recipient_phone,
        'pending',
        v_recipient_email,
        v_owner_sender
      )
      ON CONFLICT DO NOTHING
      RETURNING id INTO v_recipient_id;

      IF v_recipient_id IS NULL AND v_recipient_phone_normalized IS NOT NULL THEN
        SELECT r.id
          INTO v_recipient_id
          FROM public.recipients r
         WHERE r.client_id = v_client
           AND r.phone_number_normalized = v_recipient_phone_normalized
         ORDER BY r.created_at ASC, r.id ASC
         LIMIT 1;
      END IF;
    END IF;

    IF v_address_line1 IS NOT NULL
       OR v_address_city IS NOT NULL
       OR v_address_district IS NOT NULL
       OR v_address_postal_code IS NOT NULL THEN
      INSERT INTO public.addresses (
        organization_id,
        client_id,
        raw_input,
        sa_short_code,
        normalized_line1,
        normalized_line2,
        line1,
        line2,
        district,
        city,
        province,
        postal_code,
        country,
        additional_directions,
        validation_status,
        is_pii,
        coordinates
      )
      VALUES (
        v_org,
        v_client,
        NULLIF(btrim(concat_ws(', ', v_address_line1, v_address_line2, v_address_district, v_address_city, v_address_province, v_address_country)), ''),
        v_address_sa_short_code,
        v_address_line1,
        v_address_line2,
        v_address_line1,
        v_address_line2,
        v_address_district,
        v_address_city,
        v_address_province,
        v_address_postal_code,
        COALESCE(v_address_country, 'SA'),
        v_address_directions,
        'pending',
        TRUE,
        COALESCE(
          v_address_coordinates,
          CASE
            WHEN v_address_lat IS NOT NULL AND v_address_lng IS NOT NULL
              THEN ST_SetSRID(ST_MakePoint(v_address_lng, v_address_lat), 4326)::geography
            ELSE NULL
          END
        )
      )
      RETURNING id INTO v_destination_address_id;
    END IF;

    IF v_metadata_source IS NOT NULL
       AND (v_recipient_id IS NULL OR v_destination_address_id IS NULL) THEN
      v_result.status := 'failed';
      v_result.last_error := 'execute_shipment_create_v1: missing required webhook shipment recipient/address';
      v_result.operation_result := jsonb_build_object(
        'reason', 'missing_required_webhook_party_address_failed_webhook_inbox',
        'error', v_result.last_error,
        'webhook_id', v_metadata_source
      );
      RETURN v_result;
    END IF;

    IF jsonb_typeof(v_resource->'references') = 'object' THEN
      v_reference_map := v_reference_map || v_resource->'references';
    END IF;
    IF jsonb_typeof(v_ctx->'references') = 'object' THEN
      v_reference_map := v_reference_map || v_ctx->'references';
    END IF;
    IF jsonb_typeof(v_ctx_patch->'references') = 'object' THEN
      v_reference_map := v_reference_map || v_ctx_patch->'references';
    END IF;
    IF jsonb_typeof(v_payload_shipment->'references') = 'object' THEN
      v_reference_map := v_reference_map || v_payload_shipment->'references';
    END IF;
    IF jsonb_typeof(v_resource->'metadata') = 'object' THEN
      v_input_metadata := v_input_metadata || v_resource->'metadata';
    END IF;
    IF jsonb_typeof(v_ctx->'metadata') = 'object' THEN
      v_input_metadata := v_input_metadata || v_ctx->'metadata';
    END IF;
    IF jsonb_typeof(v_ctx_patch->'metadata') = 'object' THEN
      v_input_metadata := v_input_metadata || v_ctx_patch->'metadata';
    END IF;

    v_logistics_refs := NULL;
    IF jsonb_typeof(v_resource->'logistics_reference_numbers') = 'array' THEN
      v_logistics_refs := v_resource->'logistics_reference_numbers';
    ELSIF jsonb_typeof(v_resource->'logistics_reference_number') IN ('array', 'string') THEN
      v_logistics_refs := v_resource->'logistics_reference_number';
    ELSIF jsonb_typeof(v_ctx->'logistics_reference_numbers') = 'array' THEN
      v_logistics_refs := v_ctx->'logistics_reference_numbers';
    ELSIF jsonb_typeof(v_ctx->'logistics_reference_number') IN ('array', 'string') THEN
      v_logistics_refs := v_ctx->'logistics_reference_number';
    ELSIF jsonb_typeof(v_ctx_patch->'logistics_reference_numbers') = 'array' THEN
      v_logistics_refs := v_ctx_patch->'logistics_reference_numbers';
    ELSIF jsonb_typeof(v_ctx_patch->'logistics_reference_number') IN ('array', 'string') THEN
      v_logistics_refs := v_ctx_patch->'logistics_reference_number';
    END IF;

    v_refs := jsonb_strip_nulls(
      v_reference_map || jsonb_build_object(
        'client_reference_number', NULLIF(btrim(v_client_reference), ''),
        'carrier_reference_number', NULLIF(btrim(v_carrier_reference), '')
      )
    );
    IF v_logistics_refs IS NOT NULL THEN
      v_refs := jsonb_strip_nulls(v_refs || jsonb_build_object('logistics_reference_number', v_logistics_refs));
    END IF;

    SELECT resolved.shipment_id, resolved.tracking_number, resolved.operation
      INTO v_row_id, v_tracking_number, v_operation
      FROM public.resolve_shipment_create_duplicate_v1(
        v_client,
        v_planned_tracking,
        v_client_reference
      ) AS resolved
     LIMIT 1;

    IF v_row_id IS NULL THEN
      BEGIN
        INSERT INTO public.shipments (
            id,
            organization_id,
            client_id,
            sender_id,
            service_type,
            service_level,
            tracking_number,
            carrier_reference_number,
            client_reference_number,
            recipient_id,
            destination_address_id,
            cod_amount,
            cod_currency,
            status,
            box_count,
            metadata
        )
        VALUES (
            v_planned_id,
            v_org,
            v_client,
            v_sender,
            v_service_type,
            v_service_level,
            v_planned_tracking,
            NULLIF(btrim(v_carrier_reference), ''),
            NULLIF(btrim(v_client_reference), ''),
            v_recipient_id,
            v_destination_address_id,
            v_cod_amount,
            COALESCE(v_cod_currency, public.organization_currency_v1(v_org)),
            v_status,
            1,
            jsonb_strip_nulls(
              v_input_metadata ||
              jsonb_build_object(
                'created_by', 'workflow',
                'workflow_run_id', p_run.id,
                'source_webhook_id', v_metadata_source,
                'requested_by', v_requested_by,
                'correlation_id', v_correlation_id,
                'provider_payload', jsonb_strip_nulls(jsonb_build_object(
                  'shipment', NULLIF(v_payload_shipment, '{}'::jsonb),
                  'recipient_external_id', v_recipient_external_id,
                  'destination_address_id', v_destination_address_id
                ))
              )
            )
        );
      EXCEPTION
        WHEN unique_violation THEN
          SELECT resolved.shipment_id, resolved.tracking_number, resolved.operation
            INTO v_row_id, v_tracking_number, v_operation
            FROM public.resolve_shipment_create_duplicate_v1(
              v_client,
              v_planned_tracking,
              v_client_reference
            ) AS resolved
           LIMIT 1;

          IF v_row_id IS NULL THEN
            RAISE;
          END IF;
      END;

      IF v_row_id IS NULL THEN
        v_row_id := v_planned_id;
        v_tracking_number := v_planned_tracking;
      END IF;
    END IF;

    IF v_reject_existing AND v_operation IN ('reused', 'reused_client_reference') THEN
      RAISE EXCEPTION 'client_reference_in_use' USING ERRCODE = '23505';
    END IF;

    UPDATE public.shipments
       SET recipient_id = COALESCE(public.shipments.recipient_id, v_recipient_id),
           destination_address_id = COALESCE(public.shipments.destination_address_id, v_destination_address_id),
           cod_amount = COALESCE(public.shipments.cod_amount, v_cod_amount),
           cod_currency = COALESCE(NULLIF(public.shipments.cod_currency, ''), v_cod_currency),
           service_level = COALESCE(NULLIF(public.shipments.service_level, ''), v_service_level),
           metadata = jsonb_strip_nulls(
             COALESCE(public.shipments.metadata, '{}'::jsonb)
             || v_input_metadata
             || jsonb_build_object(
               'provider_payload', jsonb_strip_nulls(jsonb_build_object(
                 'shipment', NULLIF(v_payload_shipment, '{}'::jsonb),
                 'recipient_external_id', v_recipient_external_id,
                 'recipient_id', v_recipient_id,
                 'destination_address_id', v_destination_address_id,
                 'workflow_run_id', p_run.id,
                 'webhook_id', v_metadata_source,
                 'correlation_id', v_correlation_id
               ))
             )
           ),
           updated_at = now()
     WHERE id = v_row_id
       AND client_id = v_client
       AND organization_id = v_org;

    IF v_operation = 'reused' THEN
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'shipment_create',
        p_resource_type := 'shipment',
        p_resource_id := v_row_id,
        p_decision_point := 'tracking_unique',
        p_decision_outcome := 'reused_existing_shipment',
        p_performed_by_system := 'workflow_handlers.execute_shipment_create_v1',
        p_correlation_id := v_correlation_id,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'planned_shipment_id', v_planned_id,
          'planned_tracking_number', v_planned_tracking,
          'client_reference_number', NULLIF(btrim(v_client_reference), '')
        )),
        p_decision_reason := 'tracking_number already exists for this client',
        p_settings_resolution_id := NULL
      );
    ELSIF v_operation = 'reused_client_reference' THEN
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'shipment_create',
        p_resource_type := 'shipment',
        p_resource_id := v_row_id,
        p_decision_point := 'client_reference_unique',
        p_decision_outcome := 'reused_existing_shipment',
        p_performed_by_system := 'workflow_handlers.execute_shipment_create_v1',
        p_correlation_id := v_correlation_id,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'planned_shipment_id', v_planned_id,
          'planned_tracking_number', v_planned_tracking,
          'client_reference_number', NULLIF(btrim(v_client_reference), ''),
          'existing_tracking_number', v_tracking_number
        )),
        p_decision_reason := 'client_reference_number already exists for this client',
        p_settings_resolution_id := NULL
      );
    END IF;

    UPDATE public.shipments
       SET client_reference_number = COALESCE(NULLIF(btrim(public.shipments.client_reference_number), ''), NULLIF(btrim(v_client_reference), ''), public.shipments.client_reference_number),
           carrier_reference_number = COALESCE(NULLIF(btrim(public.shipments.carrier_reference_number), ''), NULLIF(btrim(v_carrier_reference), ''), public.shipments.carrier_reference_number),
           updated_at = now()
     WHERE id = v_row_id
       AND client_id = v_client
       AND organization_id = v_org
       AND (
         ((public.shipments.client_reference_number IS NULL OR btrim(public.shipments.client_reference_number) = '') AND NULLIF(btrim(v_client_reference), '') IS NOT NULL)
         OR ((public.shipments.carrier_reference_number IS NULL OR btrim(public.shipments.carrier_reference_number) = '') AND NULLIF(btrim(v_carrier_reference), '') IS NOT NULL)
       );

    IF v_row_id IS NOT NULL AND v_refs IS NOT NULL AND v_refs <> '{}'::jsonb THEN
      v_ref_meta := jsonb_strip_nulls(jsonb_build_object(
        'source', 'workflow',
        'workflow_run_id', p_run.id,
        'workflow_run_step_id', p_step.id,
        'webhook_id', v_metadata_source,
        'requested_by', v_requested_by,
        'correlation_id', v_correlation_id
      ));

      PERFORM public.upsert_shipment_reference_numbers_v1(
        p_organization_id := v_org,
        p_client_id := v_client,
        p_shipment_id := v_row_id,
        p_reference_map := v_refs,
        p_source_type := 'workflow',
        p_source_id := NULL,
        p_metadata := v_ref_meta
      );
    END IF;

    IF v_metadata_source IS NOT NULL THEN
      UPDATE public.webhook_inbox wi
         SET processing_status = 'succeeded',
             processed_at = COALESCE(wi.processed_at, now()),
             error_message = NULL
       WHERE wi.id = v_metadata_source
         AND wi.processing_status IS DISTINCT FROM 'failed';
    END IF;

    v_result.status := 'completed';
    v_result.workflow_status := CASE
      WHEN v_operation IN ('reused', 'reused_client_reference')
           AND v_planned_id IS NOT NULL
           AND v_row_id <> v_planned_id THEN 'completed'
      ELSE NULL
    END;
    v_result.next_run_at := NULL;
    v_result.operation_result := jsonb_strip_nulls(jsonb_build_object(
        'shipment_id', v_row_id,
        'tracking_number', v_tracking_number,
        'operation', v_operation,
        'recipient_id', v_recipient_id,
        'destination_address_id', v_destination_address_id,
        'cod_amount', v_cod_amount,
        'cod_currency', v_cod_currency
    ));
    v_result.context_patch := jsonb_build_object(
        'shipment', jsonb_strip_nulls(jsonb_build_object(
            'id', v_row_id,
            'tracking_number', v_tracking_number,
            'client_reference_number', NULLIF(btrim(v_client_reference), '')
        )),
        'recipient_id', v_recipient_id,
        'destination_address_id', v_destination_address_id
    );
    v_result.last_error := NULL;
    v_result.retry_attempt := 1;
    v_result.max_retries := 1;

    RETURN v_result;
END;
$function$;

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
    v_webhook_id UUID := public.workflow_run_record_id_v1(p_run, 'public.webhook_inbox', v_context->>'webhook_id');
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
              AND organization_id = v_organization_id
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

CREATE OR REPLACE FUNCTION workflow_handlers.execute_wait_for_shipment_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_metadata JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
  v_context JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_request_id TEXT;
  v_poll_seconds INT := NULL;
  v_poll_default INT := NULL;
  v_poll_min INT := NULL;
  v_poll_max INT := NULL;
  v_max_wait_seconds INT := COALESCE(NULLIF(v_metadata->>'max_wait_seconds', '')::INT, 900);
  v_elapsed_seconds INT := 0;
  v_shipment RECORD;
  v_provider_failure RECORD;
  v_policy_row RECORD;
  v_defaults JSONB;
  v_response public.workflow_handler_response;
  v_now TIMESTAMPTZ := now();
BEGIN
  PERFORM set_config('search_path', 'public, workflow_handlers, extensions, pg_temp', true);

  SELECT *
    INTO v_policy_row
    FROM public.resolve_settings_row_from_context(
      'workflow_defaults',
      COALESCE(p_run.context, '{}'::jsonb)
    )
   LIMIT 1;
  v_defaults := v_policy_row.value;
  IF v_defaults IS NULL THEN
    v_defaults := public.resolve_settings('workflow_defaults', 'global', NULL);
  END IF;

  BEGIN
    v_poll_seconds := NULLIF(v_metadata->>'poll_interval_seconds', '')::INT;
  EXCEPTION
    WHEN others THEN
      v_poll_seconds := NULL;
  END;
  BEGIN
    v_poll_default := NULLIF(v_defaults->>'poll_seconds', '')::INT;
  EXCEPTION
    WHEN others THEN
      v_poll_default := NULL;
  END;
  BEGIN
    v_poll_min := NULLIF(v_defaults->>'poll_seconds_min', '')::INT;
  EXCEPTION
    WHEN others THEN
      v_poll_min := NULL;
  END;
  BEGIN
    v_poll_max := NULLIF(v_defaults->>'poll_seconds_max', '')::INT;
  EXCEPTION
    WHEN others THEN
      v_poll_max := NULL;
  END;

  IF v_poll_seconds IS NULL THEN
    v_poll_seconds := COALESCE(v_poll_default, v_poll_min, 30);
  END IF;
  v_poll_min := COALESCE(v_poll_min, v_poll_seconds);
  v_poll_max := COALESCE(v_poll_max, v_poll_seconds);
  v_poll_seconds := LEAST(GREATEST(v_poll_seconds, v_poll_min), v_poll_max);

  v_request_id := COALESCE(
    NULLIF(v_context->'api_gateway'->>'api_gateway_request_id', ''),
    NULLIF(v_context->>'api_gateway_request_id', ''),
    NULLIF(p_operation_result->>'api_gateway_request_id', '')
  );

  IF v_request_id IS NULL THEN
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object(
      'shipment_found', FALSE,
      'reason', 'api_gateway_request_id_missing'
    );
    RETURN v_response;
  END IF;

  v_elapsed_seconds := GREATEST(0, (extract(epoch FROM (
    v_now - COALESCE(p_step.operation_started_at, p_step.enqueued_at, p_step.created_at, p_step.updated_at)
  )))::INT);

  SELECT
    s.id,
    s.organization_id,
    s.client_id,
    s.sender_id,
    s.destination_address_id
  INTO v_shipment
  FROM public.shipments s
  WHERE s.metadata #>> '{source,api_gateway_request_id}' = v_request_id
    AND public.workflow_run_record_id_v1(p_run, 'public.shipments', s.id::text) IS NOT NULL
  ORDER BY s.created_at DESC
  LIMIT 1;

  IF FOUND THEN
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object(
      'shipment_found', TRUE,
      'shipment_id', v_shipment.id,
      'api_gateway_request_id', v_request_id
    );
    v_response.context_patch := jsonb_strip_nulls(jsonb_build_object(
      'shipment_id', v_shipment.id,
      'organization_id', v_shipment.organization_id,
      'client_id', v_shipment.client_id,
      'sender_id', v_shipment.sender_id,
      'address_id', v_shipment.destination_address_id,
      'shipment', jsonb_strip_nulls(jsonb_build_object(
        'id', v_shipment.id,
        'destination_address_id', v_shipment.destination_address_id
      ))
    ));
    RETURN v_response;
  END IF;

  -- Request/workflow lineage is authoritative; caller-supplied outbound IDs are not.
  SELECT outbound.id, outbound.status, outbound.response_status_code
    INTO v_provider_failure
    FROM public.api_gateway_requests request
    JOIN public.outbound_calls outbound ON outbound.id = request.outbound_call_id
   WHERE request.id::text = v_request_id
     AND request.workflow_run_id = p_run.id
     AND p_step.workflow_run_id = p_run.id
     AND outbound.call_type = 'provider_api'
     AND outbound.status = 'permanently_failed'
   LIMIT 1;

  IF FOUND THEN
    v_response.status := 'failed';
    v_response.workflow_status := 'failed';
    v_response.last_error := 'provider_outbound_permanently_failed';
    v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'shipment_found', FALSE,
      'reason', 'provider_outbound_permanently_failed',
      'api_gateway_request_id', v_request_id,
      'outbound_call_id', v_provider_failure.id,
      'provider_failure', jsonb_build_object(
        'status', v_provider_failure.status,
        'response_status_code', v_provider_failure.response_status_code
      )
    ));
    RETURN v_response;
  END IF;

  IF v_elapsed_seconds >= v_max_wait_seconds THEN
    v_response.status := 'failed';
    v_response.workflow_status := 'failed';
    v_response.last_error := 'shipment_wait_timeout';
    v_response.operation_result := jsonb_build_object(
      'shipment_found', FALSE,
      'reason', 'timeout',
      'max_wait_seconds', v_max_wait_seconds,
      'api_gateway_request_id', v_request_id
    );
    RETURN v_response;
  END IF;

  v_response.status := 'pending';
  v_response.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
  v_response.next_run_at := v_now + make_interval(secs => v_poll_seconds);
  v_response.operation_result := jsonb_build_object(
    'shipment_found', FALSE,
    'next_poll_seconds', v_poll_seconds,
    'api_gateway_request_id', v_request_id
  );
  RETURN v_response;
END;
$function$;

CREATE OR REPLACE FUNCTION public.process_workflow_run_comm_reply()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_comm JSONB := COALESCE(NEW.context->'communication', '{}'::jsonb);
    v_recipient TEXT := NULLIF(v_comm->>'recipient', '');
    v_message_id TEXT := NULLIF(v_comm->>'message_id', '');
    v_correlation TEXT := NULLIF(v_comm->>'correlation_id', '');
    v_webhook RECORD;
    v_transformed JSONB;
    v_organization_id UUID := public.resolve_workflow_context_org_id(NEW.context, NEW.workflow_template_id);
BEGIN
    -- Two organizations can deliver to the same person. A reply belongs to the organization whose source received it.
    IF v_organization_id IS NULL OR v_recipient IS NULL AND v_message_id IS NULL AND v_correlation IS NULL THEN
        RETURN NEW;
    END IF;

    -- Prefer message_id when present; otherwise fall back to correlation_id, then recipient.
    SELECT wi.*, ws.mapping_config_id
    INTO v_webhook
    FROM webhook_inbox wi
    JOIN webhook_sources ws ON ws.id = wi.webhook_source_id
    WHERE ws.source_identifier = 'dialog360_reply'
      AND ws.organization_id = v_organization_id
      AND (
        (v_message_id IS NOT NULL AND (
            wi.raw_payload #>> '{entry,0,changes,0,value,messages,0,id}' = v_message_id OR
            wi.raw_payload #>> '{entry,0,changes,0,value,messages,0,context,id}' = v_message_id OR
            wi.transformed_payload #>> '{communication,message_id}' = v_message_id
        ))
        OR (v_message_id IS NULL AND v_correlation IS NOT NULL AND (
            wi.transformed_payload #>> '{communication,correlation_id}' = v_correlation OR
            wi.raw_payload #>> '{entry,0,changes,0,value,messages,0,context,id}' = v_correlation
        ))
        OR (v_message_id IS NULL AND v_correlation IS NULL AND v_recipient IS NOT NULL AND (
            wi.raw_payload #>> '{entry,0,changes,0,value,contacts,0,wa_id}' = v_recipient OR
            wi.transformed_payload #>> '{communication,recipient}' = v_recipient
        ))
      )
    ORDER BY wi.created_at DESC
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN NEW;
    END IF;

    v_transformed := COALESCE(
        v_webhook.transformed_payload,
        public.apply_mapping_config(v_webhook.raw_payload, v_webhook.mapping_config_id)
    );

    PERFORM worker_action_mark_communication_reply(
        v_webhook.id,
        jsonb_build_object('stop_reason','reply_received', 'organization_id', v_organization_id),
        jsonb_build_object('transformed_payload', v_transformed)
    );

    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_shipment_delete_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_payload JSONB := workflow_handlers.resolve_input_payload_v1(v_ctx);
  v_policy JSONB := public.resolve_shipment_operation_policy_v1(v_ctx);
  v_target RECORD;
  v_result public.workflow_handler_response;
  v_allowed_statuses JSONB := COALESCE(v_policy#>'{delete,allowed_statuses}', '[]'::jsonb);
  v_target_status TEXT := COALESCE(NULLIF(v_policy#>>'{delete,target_status}', ''), 'cancelled');
  v_window_hours INT := COALESCE(NULLIF(v_policy#>>'{delete,window_hours}', '')::INT, 24);
  v_delete_mode TEXT := lower(COALESCE(NULLIF(v_policy#>>'{delete,mode}', ''), 'soft_cancel'));
  v_action_id UUID;
  v_event_id TEXT := workflow_handlers.resolve_event_id_v1(v_ctx);
  v_cancel_reason TEXT := NULLIF(btrim(COALESCE(
    NULLIF(v_ctx->>'cancel_reason', ''),
    NULLIF(v_ctx->>'reason', ''),
    NULLIF(v_ctx#>>'{shipment,cancel_reason}', ''),
    NULLIF(v_ctx#>>'{shipment,reason}', ''),
    NULLIF(v_ctx#>>'{cancellation,reason}', ''),
    NULLIF(v_ctx#>>'{transformed_payload,cancel_reason}', ''),
    NULLIF(v_ctx#>>'{transformed_payload,reason}', ''),
    NULLIF(v_ctx#>>'{transformed_payload,shipment,cancel_reason}', ''),
    NULLIF(v_ctx#>>'{transformed_payload,shipment,reason}', ''),
    NULLIF(v_ctx#>>'{payload,cancel_reason}', ''),
    NULLIF(v_ctx#>>'{payload,reason}', ''),
    NULLIF(v_ctx#>>'{payload,shipment,cancel_reason}', ''),
    NULLIF(v_ctx#>>'{payload,shipment,reason}', ''),
    NULLIF(v_payload->>'cancel_reason', ''),
    NULLIF(v_payload->>'reason', ''),
    NULLIF(v_payload#>>'{shipment,cancel_reason}', ''),
    NULLIF(v_payload#>>'{shipment,reason}', '')
  )), '');
BEGIN
  IF v_delete_mode <> 'soft_cancel' THEN
    v_result.status := 'failed';
    v_result.last_error := 'shipment_delete_mode_not_supported';
    v_result.operation_result := jsonb_build_object('error', 'shipment_delete_mode_not_supported', 'mode', v_delete_mode);
    RETURN v_result;
  END IF;

  SELECT * INTO v_target FROM workflow_handlers.resolve_shipment_target_v1(v_ctx) LIMIT 1;
  IF v_target.shipment_id IS NULL THEN
    v_result.status := 'failed';
    v_result.last_error := 'shipment_not_found';
    v_result.operation_result := jsonb_build_object('error', 'shipment_not_found');
    RETURN v_result;
  END IF;

  IF NOT workflow_handlers.shipment_status_allowed_v1(v_target.status, v_allowed_statuses) THEN
    v_result.status := 'failed';
    v_result.last_error := 'shipment_status_not_allowed';
    v_result.operation_result := jsonb_build_object('error', 'shipment_status_not_allowed', 'status', v_target.status);
    RETURN v_result;
  END IF;

  IF v_window_hours > 0 AND v_target.created_at < now() - make_interval(hours => v_window_hours) THEN
    v_result.status := 'failed';
    v_result.last_error := 'shipment_delete_window_expired';
    v_result.operation_result := jsonb_build_object('error', 'shipment_delete_window_expired', 'window_hours', v_window_hours);
    RETURN v_result;
  END IF;

  UPDATE public.shipments
     SET status = v_target_status,
         status_updated_at = now(),
         updated_at = now(),
         metadata = public.deep_merge_jsonb(
           COALESCE(metadata, '{}'::jsonb),
           jsonb_strip_nulls(jsonb_build_object(
             'deleted_by_workflow', TRUE,
             'delete_operation', 'soft_cancel',
             'cancel_reason', v_cancel_reason
           ))
         )
   WHERE id = v_target.shipment_id
     AND organization_id = v_target.organization_id
     AND client_id = v_target.client_id;

  v_action_id := workflow_handlers.record_shipment_action_v1(
    v_target.shipment_id,
    'delete',
    'administrative',
    jsonb_strip_nulls(jsonb_build_object(
      'idempotency_key', v_event_id,
      'target_status', v_target_status,
      'cancel_reason', v_cancel_reason
    )),
    v_cancel_reason,
    v_target_status,
    'workflow_handlers.execute_shipment_delete_v1',
    NULL,
    NULL
  );

  v_result.status := 'completed';
  v_result.retry_attempt := 1;
  v_result.max_retries := 1;
  v_result.context_patch := jsonb_build_object(
    'shipment',
    jsonb_strip_nulls(jsonb_build_object(
      'id', v_target.shipment_id,
      'tracking_number', v_target.tracking_number,
      'cancel_reason', v_cancel_reason
    ))
  );
  v_result.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'shipment_id', v_target.shipment_id,
    'shipment_action_id', v_action_id,
    'status', v_target_status,
    'operation', 'soft_cancel',
    'cancel_reason', v_cancel_reason
  ));
  RETURN v_result;
END;
$function$;

-- The key of shipments and addresses is the id together with the client, so the table itself accepts one id for two organizations. Lookups
-- read the id as unique. This keeps an id in one organization, also for a direct write through the api views, and an id never changes.
-- A row that repeats the id and the client goes on to the key and its conflict rule.
CREATE FUNCTION public.keep_record_id_unique_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 -- A plan made while the table is small must not read the whole table for each row of a large import.
 SET enable_seqscan TO off
AS $function$
DECLARE
  v_in_use boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'record_id_cannot_change' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_ARGV[0] = 'shipments' THEN
    v_in_use := EXISTS (SELECT 1 FROM public.shipments s WHERE s.id = NEW.id AND s.client_id <> NEW.client_id AND s.organization_id IS DISTINCT FROM NEW.organization_id);
  ELSE
    v_in_use := EXISTS (SELECT 1 FROM public.addresses a WHERE a.id = NEW.id AND a.client_id <> NEW.client_id AND a.organization_id IS DISTINCT FROM NEW.organization_id);
  END IF;
  IF v_in_use THEN
    RAISE EXCEPTION 'record_id_in_use' USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.keep_record_id_unique_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.keep_record_id_unique_v1() TO ui_rpc_executor;

-- The names sort last, so the triggers see the organization that the scope trigger filled in.
CREATE TRIGGER trg_zz_shipments_keep_id_unique BEFORE INSERT OR UPDATE OF id ON public.shipments
  FOR EACH ROW EXECUTE FUNCTION public.keep_record_id_unique_v1('shipments');
CREATE TRIGGER trg_zz_addresses_keep_id_unique BEFORE INSERT OR UPDATE OF id ON public.addresses
  FOR EACH ROW EXECUTE FUNCTION public.keep_record_id_unique_v1('addresses');

-- The sealed list of what ui_rpc_executor may do names the trigger function granted above.
DO $receipt$
DECLARE
  v_seal text := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  v_digest text;
  v_before jsonb;
  v_after jsonb;
  v_added jsonb;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_digest IS NULL OR v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Privilege receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  v_added := jsonb_build_array(jsonb_build_object('object_kind', 'function', 'object_id', 'public.keep_record_id_unique_v1()'::regprocedure::oid,
      'privilege', 'EXECUTE', 'column_name', NULL));

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('keep_record_id_unique_v1', jsonb_build_object('predecessor_seal', v_seal,
    'plan_before', v_before, 'plan_after', v_after, 'added', v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for the rule about record ids';
  END IF;

  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;
