BEGIN;

-- Legacy IDs are positive. Descending negative IDs stay distinct and exact in JSON number consumers.
CREATE SEQUENCE public.outbound_request_id_seq AS bigint
  INCREMENT BY -1 MINVALUE -9007199254740991 MAXVALUE -1 START WITH -1 NO CYCLE;
REVOKE ALL ON SEQUENCE public.outbound_request_id_seq FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT USAGE ON SEQUENCE public.outbound_request_id_seq TO postgres;

CREATE OR REPLACE FUNCTION public.enqueue_label_renderer_edge_v1(p_organization_id uuid, p_payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_provider jsonb := public.resolve_label_renderer_edge_config_v1(p_organization_id);
  v_job_id uuid := gen_random_uuid();
  v_run_id uuid := gen_random_uuid();
  v_step_id uuid := gen_random_uuid();
  v_request_id bigint;
  v_bridge_template_id CONSTANT uuid := '99990000-0000-0000-0000-000000350000';
  v_bridge_step_id CONSTANT uuid := '99990000-0000-0000-0000-000000350101';
  v_template public.workflow_templates%ROWTYPE;
  v_template_step public.workflow_template_steps%ROWTYPE;
  v_prior_run text := current_setting('app.workflow_run_id', true);
  v_prior_step text := current_setting('app.workflow_run_step_id', true);
BEGIN
  IF v_provider->>'state' <> 'ready' THEN
    RETURN jsonb_build_object('completed', true, 'status', 503, 'body',
      jsonb_build_object('error', 'label_renderer_unavailable', 'reason', v_provider->>'state'));
  END IF;

  -- Keep transport settlement independent from the renderer's owning-step callback.
  SELECT wt.* INTO v_template
    FROM public.resolve_settings_row_from_context('workflow_defaults',
      jsonb_strip_nulls(jsonb_build_object('organization_id', p_organization_id))) d
    JOIN public.workflow_templates wt ON wt.id = CASE
      WHEN pg_input_is_valid(d.value->>'legacy_outbound_template_id', 'uuid')
      THEN (d.value->>'legacy_outbound_template_id')::uuid END
   WHERE wt.status = 'active'
   ORDER BY wt.updated_at DESC
   LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'label_renderer_workflow_template_unavailable' USING ERRCODE = '55000';
  END IF;

  -- Match ensure_outbound_call_has_step for the bridge, whose synthetic step is never run.
  SELECT s.* INTO v_template_step
    FROM public.workflow_template_steps s
   WHERE s.workflow_template_id = v_template.id
     AND CASE WHEN v_template.id = v_bridge_template_id THEN s.id = v_bridge_step_id ELSE s.enabled END
   ORDER BY s.sequence_order, s.updated_at DESC
   LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'label_renderer_workflow_step_unavailable' USING ERRCODE = '55000';
  END IF;

  PERFORM set_config('app.workflow_run_id', v_run_id::text, true);
  PERFORM set_config('app.workflow_run_step_id', v_step_id::text, true);
  INSERT INTO public.workflow_runs (
    id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context, metadata,
    started_at, completed_at
  ) VALUES (
    v_run_id, v_template.id, v_template.version, 'enqueue_outbound_call', 'completed',
    jsonb_strip_nulls(jsonb_build_object('organization_id', p_organization_id)), '{}'::jsonb, now(), now()
  );
  INSERT INTO public.workflow_run_steps (
    id, workflow_run_id, workflow_template_step_id, sequence_order, step_status, operation_name,
    handler_key, handler_version, max_retries, operation_started_at, operation_completed_at, enqueued_at
  ) VALUES (
    v_step_id, v_run_id, v_template_step.id, v_template_step.sequence_order, 'completed',
    v_template_step.operation_name, v_template_step.handler_key, v_template_step.handler_version,
    1, now(), now(), now()
  );

  v_request_id := nextval('public.outbound_request_id_seq'::regclass);
  INSERT INTO public.outbound_calls (
    id, call_type, target_type, target_id, url, method, headers, body, status, max_retries,
    workflow_run_step_id, context, renderer_request_id, renderer_credential_ref
  ) VALUES (
    v_job_id, 'provider_api', 'provider', (v_provider->>'renderer_credential_ref')::uuid,
    v_provider->>'url', 'POST', '{}'::jsonb, p_payload, 'pending_edge', 1, v_step_id,
    jsonb_strip_nulls(jsonb_build_object('organization_id', p_organization_id)),
    v_request_id, (v_provider->>'renderer_credential_ref')::uuid
  );
  PERFORM set_config('app.workflow_run_id', COALESCE(v_prior_run, ''), true);
  PERFORM set_config('app.workflow_run_step_id', COALESCE(v_prior_step, ''), true);

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'status', 202, 'completed', FALSE, 'request_id', v_request_id, 'edge_job_id', v_job_id,
    'latency_ms', 0, 'headers', '{}'::jsonb,
    'body', jsonb_build_object('message', 'Renderer job accepted', 'request_id', v_request_id),
    'request_payload', p_payload, 'provider_name', v_provider->>'provider_name'
  ));
END;
$function$;

REVOKE ALL ON FUNCTION public.enqueue_label_renderer_edge_v1(uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_label_print_execute_v1(p_step public.workflow_run_steps, p_run public.workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS public.workflow_handler_response
 LANGUAGE plpgsql
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_response public.workflow_handler_response;
  v_context jsonb := COALESCE(p_run.context, '{}'::jsonb);
  v_payload jsonb := COALESCE(v_context->'payload', '{}'::jsonb);
  v_label_state jsonb := COALESCE(v_context->'label_print', '{}'::jsonb);
  v_policy jsonb := '{}'::jsonb;
  v_org_id uuid := NULL;
  v_requested_by uuid := NULL;
  v_shipments jsonb := '[]'::jsonb;
  v_options jsonb := '{}'::jsonb;
  v_target_state jsonb := '{}'::jsonb;
  v_targets jsonb := '[]'::jsonb;
  v_grouped_shipments jsonb := '[]'::jsonb;
  v_out_of_scope jsonb := '[]'::jsonb;
  v_invalid_boxes jsonb := '[]'::jsonb;
  v_counts jsonb := '{}'::jsonb;
  v_counts_patch jsonb := '{}'::jsonb;
  v_fresh_state jsonb := '{}'::jsonb;
  v_ready jsonb := '[]'::jsonb;
  v_pending jsonb := '[]'::jsonb;
  v_failed jsonb := '[]'::jsonb;
  v_label_job_ids jsonb := '[]'::jsonb;
  v_execute_async jsonb := COALESCE(v_label_state->'execute_async', '{}'::jsonb);
  v_execute_request_id bigint := NULL;
  v_execute_request_id_text text := '';
  v_execute_response jsonb := COALESCE(v_label_state->'execute_response', '{}'::jsonb);
  v_result jsonb := '{}'::jsonb;
  v_result_status text := '';
  v_bundle_response jsonb := '{}'::jsonb;
  v_bundle_status text := '';
  v_last_error text := NULL;
  v_expected_count int := 0;
  v_ready_count int := 0;
  v_pending_count int := 0;
  v_failed_count int := 0;
  v_poll_seconds int := 1;
  v_workflow_progress_budget_ms int := 1200;
  v_workflow_progress_max_steps int := 10;
  v_requested_source text := format('workflow.labels_print_execute:%s', p_step.id);
  v_print_payload jsonb := '{}'::jsonb;
  v_http_response jsonb := '{}'::jsonb;
  v_http_body jsonb := '{}'::jsonb;
  v_http_completed boolean := false;
  v_client_id text := NULL;
  v_sender_id text := NULL;
  v_label_type text := 'shipping';
  v_output_name text := NULL;
  v_expires_seconds int := NULL;
  v_print_mode text := 'print_sync';
  v_job_purpose text := 'primary';
  v_artifact_kind text := NULL;
  v_execute_dispatch_mode text := 'sync_wait';
  v_execute_wait_seconds int := 12;
  v_execute_wait_poll_ms int := 100;
  v_execute_initial_defer_ms int := 250;
  v_execute_wait_ready boolean := false;
  v_enqueue_requested_source text := NULL;
  v_progress_budget_ms int := NULL;
  v_progress_elapsed_ms int := NULL;
  v_progress_remaining_ms int := NULL;
  v_effective_dispatch_mode text := 'sync_wait';
  v_execute_wait_seconds_effective int := 12;
BEGIN
  v_org_id := COALESCE(
    NULLIF(v_label_state->>'organization_id', '')::uuid,
    NULLIF(v_context->>'organization_id', '')::uuid,
    NULLIF(v_payload->>'organization_id', '')::uuid
  );
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'execute_label_print_execute_v1: organization_id missing from workflow context';
  END IF;

  v_policy := COALESCE(
    v_label_state->'policy',
    public.resolve_settings('label_print_policy', 'tenant', v_org_id),
    public.resolve_settings('label_print_policy', 'global', NULL),
    '{}'::jsonb
  );

  v_requested_by := COALESCE(
    NULLIF(v_context->>'requested_by', '')::uuid,
    NULLIF(v_payload->>'requested_by', '')::uuid,
    NULLIF(v_context->'payload'->>'requested_by', '')::uuid,
    NULLIF(p_run.metadata->>'requested_by', '')::uuid
  );
  v_shipments := COALESCE(v_label_state->'shipments', v_payload->'shipments', '[]'::jsonb);
  v_options := COALESCE(v_label_state->'options', v_payload->'options', '{}'::jsonb);
  v_job_purpose := lower(COALESCE(
    NULLIF(v_options->>'job_purpose', ''),
    NULLIF(v_payload->>'job_purpose', ''),
    NULLIF(v_context #>> '{ui_command,params,job_purpose}', ''),
    'primary'
  ));
  IF v_job_purpose NOT IN ('primary', 'reprint', 'manual') THEN
    v_job_purpose := 'primary';
  END IF;
  v_client_id := NULLIF(COALESCE(v_label_state->>'client_id', v_payload->>'client_id'), '');
  v_sender_id := NULLIF(COALESCE(v_label_state->>'sender_id', v_payload->>'sender_id'), '');
  v_label_type := lower(COALESCE(NULLIF(v_options->>'label_type', ''), NULLIF(v_payload->>'label_type', ''), 'shipping'));
  v_output_name := NULLIF(COALESCE(v_options->>'output_name', v_payload->>'output_name'), '');
  IF COALESCE(v_options->>'expires_seconds', '') ~ '^\d+$' THEN
    v_expires_seconds := GREATEST((v_options->>'expires_seconds')::int, 60);
  ELSIF COALESCE(v_payload->>'expires_seconds', '') ~ '^\d+$' THEN
    v_expires_seconds := GREATEST((v_payload->>'expires_seconds')::int, 60);
  END IF;

  v_targets := COALESCE(v_label_state->'targets', '[]'::jsonb);
  v_grouped_shipments := COALESCE(v_label_state->'grouped_shipments', '[]'::jsonb);
  v_out_of_scope := COALESCE(v_label_state->'out_of_scope', '[]'::jsonb);
  v_invalid_boxes := COALESCE(v_label_state->'invalid_boxes', '[]'::jsonb);
  v_counts := COALESCE(v_label_state->'counts', '{}'::jsonb);

  IF jsonb_typeof(v_targets) IS DISTINCT FROM 'array' OR jsonb_array_length(v_targets) = 0 THEN
    v_target_state := public.resolve_label_print_targets_v1(v_org_id, v_shipments);
    v_targets := COALESCE(v_target_state->'targets', '[]'::jsonb);
    v_grouped_shipments := COALESCE(v_target_state->'grouped_shipments', '[]'::jsonb);
    v_out_of_scope := COALESCE(v_target_state->'out_of_scope', '[]'::jsonb);
    v_invalid_boxes := COALESCE(v_target_state->'invalid_boxes', '[]'::jsonb);
    v_counts := COALESCE(v_target_state->'counts', '{}'::jsonb);
  END IF;

  v_expected_count := COALESCE(jsonb_array_length(v_targets), 0);
  v_counts_patch := jsonb_strip_nulls(jsonb_build_object(
    'requested', COALESCE(NULLIF(v_counts->>'requested', '')::int, 0),
    'in_scope', COALESCE(NULLIF(v_counts->>'in_scope', '')::int, 0),
    'expected', v_expected_count,
    'out_of_scope', COALESCE(jsonb_array_length(v_out_of_scope), 0),
    'invalid_box_requests', COALESCE(jsonb_array_length(v_invalid_boxes), 0)
  ));
  v_counts := COALESCE(v_counts, '{}'::jsonb) || v_counts_patch;

  IF COALESCE(v_policy->>'poll_interval_seconds', '') ~ '^\d+$' THEN
    v_poll_seconds := LEAST(GREATEST((v_policy->>'poll_interval_seconds')::int, 1), 300);
  END IF;
  IF COALESCE(v_policy->>'bundle_inline_progress_budget_ms', '') ~ '^\d+$' THEN
    v_workflow_progress_budget_ms := LEAST(GREATEST((v_policy->>'bundle_inline_progress_budget_ms')::int, 25), 5000);
  END IF;
  IF COALESCE(v_policy->>'bundle_inline_progress_max_steps', '') ~ '^\d+$' THEN
    v_workflow_progress_max_steps := LEAST(GREATEST((v_policy->>'bundle_inline_progress_max_steps')::int, 1), 50);
  END IF;

  v_execute_dispatch_mode := lower(COALESCE(
    NULLIF(v_label_state->>'execute_dispatch_mode', ''),
    NULLIF(v_policy->>'execute_dispatch_mode', ''),
    'sync_wait'
  ));
  IF v_execute_dispatch_mode NOT IN ('async', 'sync_wait') THEN
    v_execute_dispatch_mode := 'sync_wait';
  END IF;
  IF COALESCE(v_policy->>'execute_wait_seconds', '') ~ '^\d+$' THEN
    v_execute_wait_seconds := LEAST(GREATEST((v_policy->>'execute_wait_seconds')::int, 1), 60);
  END IF;
  IF COALESCE(v_policy->>'execute_initial_defer_ms', '') ~ '^\d+$' THEN
    v_execute_initial_defer_ms := LEAST(GREATEST((v_policy->>'execute_initial_defer_ms')::int, 0), 5000);
  END IF;
  IF COALESCE(v_policy->>'quick_poll_interval_ms', '') ~ '^\d+$' THEN
    v_execute_wait_poll_ms := LEAST(GREATEST((v_policy->>'quick_poll_interval_ms')::int, 25), 1000);
  END IF;
  v_execute_wait_ready := lower(COALESCE(NULLIF(v_label_state->>'execute_wait_ready', ''), 'false')) IN ('1', 't', 'true', 'y', 'yes', 'on');
  v_effective_dispatch_mode := 'async';
  v_execute_wait_seconds_effective := 1;

  BEGIN
    IF COALESCE(current_setting('masarx.workflow_progress_budget_ms', true), '') ~ '^\d+$' THEN
      v_progress_budget_ms := GREATEST(current_setting('masarx.workflow_progress_budget_ms', true)::int, 0);
    END IF;
    IF COALESCE(current_setting('masarx.workflow_progress_elapsed_ms', true), '') ~ '^\d+$' THEN
      v_progress_elapsed_ms := GREATEST(current_setting('masarx.workflow_progress_elapsed_ms', true)::int, 0);
    END IF;
    IF COALESCE(current_setting('masarx.workflow_progress_remaining_ms', true), '') ~ '^\d+$' THEN
      v_progress_remaining_ms := GREATEST(current_setting('masarx.workflow_progress_remaining_ms', true)::int, 0);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    v_progress_budget_ms := NULL;
    v_progress_elapsed_ms := NULL;
    v_progress_remaining_ms := NULL;
  END;

  IF v_progress_remaining_ms IS NULL AND v_progress_budget_ms IS NOT NULL THEN
    v_progress_remaining_ms := GREATEST(v_progress_budget_ms - COALESCE(v_progress_elapsed_ms, 0), 0);
  END IF;

  -- pg_net-backed HTTP dispatch is commit-gated. Waiting inside the same transaction only delays
  -- commit and therefore delays the actual renderer start. Keep the workflow path async and let
  -- post-commit status polling reconcile completion.
  IF v_execute_dispatch_mode = 'sync_wait' AND v_progress_remaining_ms IS NOT NULL THEN
    v_execute_wait_seconds_effective := LEAST(
      v_execute_wait_seconds,
      GREATEST(GREATEST(v_progress_remaining_ms - 250, 0) / 1000, 0)
    );
  END IF;

  IF v_expected_count > 1 THEN
    v_execute_wait_seconds_effective := 1;
  END IF;

  v_execute_initial_defer_ms := 0;

  IF v_expected_count = 0 THEN
    v_response.status := 'failed';
    v_response.workflow_status := 'failed';
    v_response.last_error := 'no_printable_label_targets';
    v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'status', 'failed',
      'error', 'no_printable_label_targets',
      'counts', v_counts,
      'out_of_scope', v_out_of_scope,
      'invalid_boxes', v_invalid_boxes
    ));
    v_response.context_patch := jsonb_build_object(
      'label_print', jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_org_id,
        'requested_by', v_requested_by,
        'shipments', v_grouped_shipments,
        'targets', v_targets,
        'grouped_shipments', v_grouped_shipments,
        'out_of_scope', v_out_of_scope,
        'invalid_boxes', v_invalid_boxes,
        'counts', v_counts,
        'options', v_options,
        'policy', v_policy,
        'fresh_generation_required', true,
        'fresh_resolve_mode', 'workflow_scope_only',
        'fresh_request_scope_key', p_step.id::text,
        'requested_source', v_requested_source,
        'execute_dispatch_mode', v_execute_dispatch_mode
      ))
    );
    RETURN v_response;
  END IF;

  IF lower(COALESCE(NULLIF(p_operation_result->>'external_step_result', ''), 'false')) IN ('1', 't', 'true', 'y', 'yes', 'on') THEN
    v_result := COALESCE(p_operation_result->'execute', p_operation_result->'body', p_operation_result);
    IF jsonb_typeof(v_result) IS DISTINCT FROM 'object' THEN
      v_result := '{}'::jsonb;
    END IF;
    IF jsonb_typeof(p_operation_result->'bundle') = 'object'
       AND COALESCE(jsonb_typeof(v_result->'bundle'), '') IS DISTINCT FROM 'object' THEN
      v_result := v_result || jsonb_build_object('bundle', p_operation_result->'bundle');
    END IF;
    IF NULLIF(v_result->>'status', '') IS NULL AND NULLIF(p_operation_result->>'status', '') IS NOT NULL THEN
      v_result := v_result || jsonb_build_object('status', p_operation_result->>'status');
    END IF;
    IF NULLIF(v_result->>'mode', '') IS NULL
       AND COALESCE(NULLIF(p_operation_result->>'print_mode', ''), NULLIF(p_operation_result->>'mode', '')) IS NOT NULL THEN
      v_result := v_result || jsonb_build_object('mode', COALESCE(NULLIF(p_operation_result->>'print_mode', ''), NULLIF(p_operation_result->>'mode', '')));
    END IF;
    IF NULLIF(v_result->>'artifact_kind', '') IS NULL AND NULLIF(p_operation_result->>'artifact_kind', '') IS NOT NULL THEN
      v_result := v_result || jsonb_build_object('artifact_kind', p_operation_result->>'artifact_kind');
    END IF;
    IF NULLIF(v_result->>'source', '') IS NULL AND NULLIF(p_operation_result->>'source', '') IS NOT NULL THEN
      v_result := v_result || jsonb_build_object('source', p_operation_result->>'source');
    END IF;
  ELSE
    v_execute_request_id_text := COALESCE(
      NULLIF(v_execute_async->>'request_id', ''),
      NULLIF(v_execute_response->>'request_id', '')
    );
    IF v_execute_request_id_text ~ '^-?[0-9]+$' AND pg_input_is_valid(v_execute_request_id_text, 'bigint') THEN
      v_execute_request_id := v_execute_request_id_text::bigint;
    END IF;

    IF v_execute_request_id IS NULL THEN
      IF v_effective_dispatch_mode = 'sync_wait' AND v_execute_initial_defer_ms > 0 AND NOT v_execute_wait_ready THEN
        v_response.status := 'pending';
        v_response.next_run_at := now() + ((v_execute_initial_defer_ms::text || ' milliseconds')::interval);
        v_response.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
        v_response.max_retries := p_step.max_retries;
        v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
          'status', 'pending',
          'dispatch_mode', v_effective_dispatch_mode,
          'counts', v_counts,
          'ready', '[]'::jsonb,
          'pending', v_targets,
          'failed', '[]'::jsonb
        ));
        v_response.context_patch := jsonb_build_object(
          'label_print', jsonb_strip_nulls(jsonb_build_object(
            'organization_id', v_org_id,
            'requested_by', v_requested_by,
            'shipments', v_grouped_shipments,
            'targets', v_targets,
            'grouped_shipments', v_grouped_shipments,
            'out_of_scope', v_out_of_scope,
            'invalid_boxes', v_invalid_boxes,
            'counts', v_counts,
            'options', v_options,
            'policy', v_policy,
            'ready', '[]'::jsonb,
            'pending', v_targets,
            'failed', '[]'::jsonb,
            'fresh_generation_required', true,
            'fresh_resolve_mode', 'workflow_scope_only',
            'fresh_request_scope_key', p_step.id::text,
            'requested_source', v_requested_source,
            'execute_dispatch_mode', v_effective_dispatch_mode,
            'execute_wait_ready', true
          ))
        );
        RETURN v_response;
      END IF;

      v_print_payload := jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_org_id,
        'client_id', v_client_id,
        'sender_id', v_sender_id,
        'label_type', v_label_type,
        'shipments', v_grouped_shipments,
        'output_name', v_output_name,
        'expires_seconds', v_expires_seconds,
        'workflow_progress_enabled', CASE WHEN v_effective_dispatch_mode = 'sync_wait' THEN false ELSE true END,
        'workflow_progress_budget_ms', v_workflow_progress_budget_ms,
        'workflow_progress_max_steps', v_workflow_progress_max_steps,
        'execute_dispatch_mode', v_effective_dispatch_mode,
        'execute_wait_seconds', v_execute_wait_seconds_effective,
        'execute_wait_poll_ms', v_execute_wait_poll_ms,
        'job_purpose', v_job_purpose,
        'metadata', jsonb_strip_nulls(
          public.jsonb_deep_merge(
            COALESCE(v_options->'metadata', '{}'::jsonb),
            jsonb_build_object(
              'correlation_id', NULLIF(v_context->>'correlation_id', ''),
              'fresh_generation_required', true,
              'fresh_request_scope_key', p_step.id::text,
              'requested_source', v_requested_source
            )
          )
        )
      ));

      v_execute_response := public.invoke_label_renderer_print_sync_v1(
        p_run.id,
        p_step.id,
        v_print_payload
      );
      v_execute_request_id_text := NULLIF(v_execute_response->>'request_id', '');
      IF v_execute_request_id_text ~ '^-?[0-9]+$' AND pg_input_is_valid(v_execute_request_id_text, 'bigint') THEN
        v_execute_request_id := v_execute_request_id_text::bigint;
      END IF;

      IF COALESCE((v_execute_response->>'completed')::boolean, false)
         AND (jsonb_typeof(v_execute_response->'body') = 'object'
              OR COALESCE((v_execute_response->>'status')::int, 0) NOT BETWEEN 200 AND 299) THEN
        v_result := CASE
          WHEN COALESCE((v_execute_response->>'status')::int, 0) NOT BETWEEN 200 AND 299
            THEN jsonb_build_object('status', 'failed', 'error', 'label_print_execute_http_error',
                                    'http_status', COALESCE((v_execute_response->>'status')::int, 0))
          ELSE COALESCE(v_execute_response->'body', '{}'::jsonb)
        END;
      ELSE
        v_response.status := 'pending';
        v_response.next_run_at := now() + ((v_execute_wait_poll_ms::text || ' milliseconds')::interval);
        v_response.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
        v_response.max_retries := p_step.max_retries;
        v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
          'status', 'pending',
          'request_id', v_execute_request_id,
          'dispatch_mode', v_effective_dispatch_mode,
          'counts', v_counts,
          'ready', '[]'::jsonb,
          'pending', v_targets,
          'failed', '[]'::jsonb
        ));
        v_response.context_patch := jsonb_build_object(
          'label_print', jsonb_strip_nulls(jsonb_build_object(
            'organization_id', v_org_id,
            'requested_by', v_requested_by,
            'shipments', v_grouped_shipments,
            'targets', v_targets,
            'grouped_shipments', v_grouped_shipments,
            'out_of_scope', v_out_of_scope,
            'invalid_boxes', v_invalid_boxes,
            'counts', v_counts,
            'options', v_options,
            'policy', v_policy,
            'ready', '[]'::jsonb,
            'pending', v_targets,
            'failed', '[]'::jsonb,
            'fresh_generation_required', true,
            'fresh_resolve_mode', 'workflow_scope_only',
            'fresh_request_scope_key', p_step.id::text,
            'requested_source', v_requested_source,
            'execute_dispatch_mode', v_effective_dispatch_mode,
            'execute_wait_ready', true,
            'execute_async', jsonb_strip_nulls(jsonb_build_object(
              'request_id', v_execute_request_id,
              'requested_at', now(),
              'request_payload', v_execute_response->'request_payload',
              'provider_name', v_execute_response->>'provider_name',
              'dispatch_mode', COALESCE(NULLIF(v_execute_response->>'dispatch_mode', ''), v_effective_dispatch_mode),
              'completed', false
            ))
          ))
        );
        RETURN v_response;
      END IF;
    ELSIF v_execute_request_id IS NOT NULL THEN
      BEGIN
        v_http_response := COALESCE(public.check_async_response(v_execute_request_id), '{}'::jsonb);
        v_http_completed := COALESCE((v_http_response->>'completed')::boolean, false);
        IF jsonb_typeof(v_http_response->'body') = 'object' THEN
          v_http_body := v_http_response->'body';
        END IF;
      EXCEPTION WHEN OTHERS THEN
        v_http_response := '{}'::jsonb;
        v_http_body := '{}'::jsonb;
        v_http_completed := false;
      END;

      IF NOT v_http_completed THEN
        v_response.status := 'pending';
        v_response.next_run_at := now() + ((v_execute_wait_poll_ms::text || ' milliseconds')::interval);
        v_response.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
        v_response.max_retries := p_step.max_retries;
        v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
          'status', 'pending',
          'request_id', v_execute_request_id,
          'dispatch_mode', v_effective_dispatch_mode,
          'counts', v_counts,
          'ready', COALESCE(v_label_state->'ready', '[]'::jsonb),
          'pending', COALESCE(v_label_state->'pending', v_targets),
          'failed', COALESCE(v_label_state->'failed', '[]'::jsonb)
        ));
        v_response.context_patch := jsonb_build_object(
          'label_print', jsonb_strip_nulls(jsonb_build_object(
            'organization_id', v_org_id,
            'requested_by', v_requested_by,
            'shipments', v_grouped_shipments,
            'targets', v_targets,
            'grouped_shipments', v_grouped_shipments,
            'out_of_scope', v_out_of_scope,
            'invalid_boxes', v_invalid_boxes,
            'counts', v_counts,
            'options', v_options,
            'policy', v_policy,
            'ready', COALESCE(v_label_state->'ready', '[]'::jsonb),
            'pending', COALESCE(v_label_state->'pending', v_targets),
            'failed', COALESCE(v_label_state->'failed', '[]'::jsonb),
            'fresh_generation_required', true,
            'fresh_resolve_mode', 'workflow_scope_only',
            'fresh_request_scope_key', p_step.id::text,
            'requested_source', v_requested_source,
            'execute_dispatch_mode', v_effective_dispatch_mode,
            'execute_wait_ready', true,
            'execute_async', jsonb_strip_nulls(jsonb_build_object(
              'request_id', v_execute_request_id,
              'requested_at', COALESCE(v_execute_async->>'requested_at', now()::text),
              'request_payload', COALESCE(v_execute_async->'request_payload', v_execute_response->'request_payload'),
              'provider_name', COALESCE(v_execute_async->>'provider_name', v_execute_response->>'provider_name'),
              'dispatch_mode', COALESCE(NULLIF(v_execute_async->>'dispatch_mode', ''), NULLIF(v_execute_response->>'dispatch_mode', ''), v_effective_dispatch_mode),
              'completed', false
            ))
          ))
        );
        RETURN v_response;
      END IF;

      v_result := CASE
        WHEN COALESCE((v_http_response->>'status')::int, 0) NOT BETWEEN 200 AND 299
          THEN jsonb_build_object('status', 'failed', 'error', 'label_print_execute_http_error',
                                  'http_status', COALESCE((v_http_response->>'status')::int, 0))
        ELSE COALESCE(v_http_body, '{}'::jsonb)
      END;
    END IF;
  END IF;

  v_result_status := lower(COALESCE(NULLIF(v_result->>'status', ''), 'ok'));
  v_bundle_response := COALESCE(v_result->'bundle', '{}'::jsonb);
  v_bundle_status := lower(COALESCE(NULLIF(v_bundle_response->>'status', ''), v_result_status, 'ok'));
  v_print_mode := COALESCE(NULLIF(v_result->>'mode', ''), 'print_sync');
  v_artifact_kind := COALESCE(
    NULLIF(v_result->>'artifact_kind', ''),
    NULLIF(v_bundle_response->>'artifact_kind', ''),
    CASE
      WHEN COALESCE(
        NULLIF(v_bundle_response->>'file_path', ''),
        NULLIF(v_bundle_response->>'file_url', ''),
        NULLIF(v_bundle_response->>'signed_url', '')
      ) IS NOT NULL
        THEN 'bundle'
      ELSE NULL
    END
  );

  IF v_artifact_kind IS NOT NULL THEN
    IF NULLIF(v_result->>'artifact_kind', '') IS NULL THEN
      v_result := v_result || jsonb_build_object('artifact_kind', v_artifact_kind);
    END IF;
    IF jsonb_typeof(v_bundle_response) = 'object'
       AND NULLIF(v_bundle_response->>'artifact_kind', '') IS NULL THEN
      v_bundle_response := v_bundle_response || jsonb_build_object('artifact_kind', v_artifact_kind);
    END IF;
  END IF;

  v_fresh_state := public.resolve_label_print_fresh_scope_v1(p_step.id, v_targets);
  v_ready := COALESCE(v_fresh_state->'ready', '[]'::jsonb);
  v_pending := COALESCE(v_fresh_state->'pending', '[]'::jsonb);
  v_failed := COALESCE(v_fresh_state->'failed', '[]'::jsonb);
  v_label_job_ids := COALESCE(v_fresh_state->'label_job_ids', '[]'::jsonb);
  v_ready_count := COALESCE(NULLIF(v_fresh_state->>'ready_count', '')::int, 0);
  v_pending_count := COALESCE(NULLIF(v_fresh_state->>'pending_count', '')::int, 0);
  v_failed_count := COALESCE(NULLIF(v_fresh_state->>'failed_count', '')::int, 0);

  SELECT NULLIF(step_elem->>'requested_source', '')
  INTO v_enqueue_requested_source
  FROM jsonb_array_elements(COALESCE(v_result->'steps', '[]'::jsonb)) AS step_elem
  WHERE step_elem->>'step' = 'enqueue_label_jobs'
  LIMIT 1;

  IF v_pending_count > 0
     AND v_enqueue_requested_source IS NOT NULL
     AND COALESCE(
       NULLIF(v_bundle_response #>> '{metadata,fresh_request_scope_key}', ''),
       NULLIF(v_result #>> '{bundle,metadata,fresh_request_scope_key}', '')
     ) = p_step.id::text
  THEN
    UPDATE public.label_jobs lj
    SET workflow_run_step_id = p_step.id
    WHERE lj.workflow_run_step_id IS NULL
      AND lj.requested_source = v_enqueue_requested_source
      AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements(v_targets) AS t(elem)
        WHERE lj.shipment_id = NULLIF(elem->>'shipment_id', '')::uuid
          AND lj.shipment_box_id IS NOT DISTINCT FROM CASE
            WHEN COALESCE(elem->>'shipment_box_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
              THEN (elem->>'shipment_box_id')::uuid
            ELSE NULL
          END
      );

    v_fresh_state := public.resolve_label_print_fresh_scope_v1(p_step.id, v_targets);
    v_ready := COALESCE(v_fresh_state->'ready', '[]'::jsonb);
    v_pending := COALESCE(v_fresh_state->'pending', '[]'::jsonb);
    v_failed := COALESCE(v_fresh_state->'failed', '[]'::jsonb);
    v_label_job_ids := COALESCE(v_fresh_state->'label_job_ids', '[]'::jsonb);
    v_ready_count := COALESCE(NULLIF(v_fresh_state->>'ready_count', '')::int, 0);
    v_pending_count := COALESCE(NULLIF(v_fresh_state->>'pending_count', '')::int, 0);
    v_failed_count := COALESCE(NULLIF(v_fresh_state->>'failed_count', '')::int, 0);
  END IF;

  IF v_pending_count > 0
     AND v_result_status NOT IN ('failed', 'error')
     AND v_bundle_status NOT IN ('failed', 'error')
     AND COALESCE(
       NULLIF(v_bundle_response->>'file_path', ''),
       NULLIF(v_bundle_response->>'file_url', ''),
       NULLIF(v_bundle_response->>'signed_url', '')
     ) IS NOT NULL
     AND COALESCE(
       NULLIF(v_bundle_response #>> '{metadata,fresh_request_scope_key}', ''),
       NULLIF(v_result #>> '{bundle,metadata,fresh_request_scope_key}', '')
     ) = p_step.id::text
  THEN
    SELECT COALESCE(
      jsonb_agg(
        jsonb_strip_nulls(elem || jsonb_build_object('status', 'ready'))
        ORDER BY ordinality
      ),
      '[]'::jsonb
    )
    INTO v_ready
    FROM jsonb_array_elements(v_targets) WITH ORDINALITY AS t(elem, ordinality);

    v_pending := '[]'::jsonb;
    v_ready_count := GREATEST(v_expected_count - v_failed_count, 0);
    v_pending_count := 0;
  END IF;

  v_counts := COALESCE(v_counts, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
    'ready', v_ready_count,
    'pending', v_pending_count,
    'failed', v_failed_count,
    'expected', v_expected_count,
    'bundled', CASE
      WHEN COALESCE(v_bundle_response #>> '{counts,bundled}', '') ~ '^\d+$' THEN (v_bundle_response #>> '{counts,bundled}')::int
      ELSE NULL
    END
  ));

  IF v_result_status IN ('failed', 'error') OR v_bundle_status IN ('failed', 'error') OR NULLIF(v_result->>'error', '') IS NOT NULL THEN
    v_response.status := 'failed';
    v_response.workflow_status := 'failed';
    v_last_error := COALESCE(NULLIF(v_result->>'error', ''), NULLIF(v_bundle_response->>'error', ''), 'label_print_execute_failed');
    v_response.last_error := v_last_error;
  ELSIF v_pending_count > 0 THEN
    v_response.status := 'pending';
    v_response.next_run_at := now() + ((v_execute_wait_poll_ms::text || ' milliseconds')::interval);
    v_response.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
    v_response.max_retries := p_step.max_retries;
  ELSIF COALESCE(NULLIF(v_bundle_response->>'file_path', ''), NULLIF(v_bundle_response->>'file_url', ''), NULLIF(v_bundle_response->>'signed_url', '')) IS NULL THEN
    v_response.status := 'pending';
    v_response.next_run_at := now() + ((v_execute_wait_poll_ms::text || ' milliseconds')::interval);
    v_response.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
    v_response.max_retries := p_step.max_retries;
  ELSE
    v_response.status := 'completed';
  END IF;

  v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'status', CASE
      WHEN v_response.status = 'completed' THEN 'ok'
      ELSE v_response.status
    END,
    'execute', v_result,
    'bundle', CASE WHEN jsonb_typeof(v_bundle_response) = 'object' THEN v_bundle_response ELSE NULL END,
    'counts', v_counts,
    'ready', v_ready,
    'pending', v_pending,
    'failed', v_failed,
    'artifact_kind', v_artifact_kind,
    'print_mode', v_print_mode,
    'dispatch_mode', v_effective_dispatch_mode,
    'request_id', v_execute_request_id,
    'error', CASE WHEN v_response.status = 'failed' THEN v_last_error ELSE NULL END
  ));

  v_response.context_patch := jsonb_build_object(
    'label_print', jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_org_id,
      'requested_by', v_requested_by,
      'shipments', v_grouped_shipments,
      'targets', v_targets,
      'grouped_shipments', v_grouped_shipments,
      'out_of_scope', v_out_of_scope,
      'invalid_boxes', v_invalid_boxes,
      'counts', v_counts,
      'options', v_options,
      'policy', v_policy,
      'ready', v_ready,
      'pending', v_pending,
      'failed', v_failed,
      'label_job_ids', v_label_job_ids,
      'fresh_generation_required', true,
      'fresh_resolve_mode', 'workflow_scope_only',
      'fresh_request_scope_key', p_step.id::text,
      'requested_source', v_requested_source,
      'execute_dispatch_mode', v_effective_dispatch_mode,
      'execute_wait_ready', true,
      'execute_async', jsonb_strip_nulls(jsonb_build_object(
        'request_id', v_execute_request_id,
        'requested_at', COALESCE(v_execute_async->>'requested_at', now()::text),
        'request_payload', COALESCE(v_execute_async->'request_payload', v_execute_response->'request_payload'),
        'provider_name', COALESCE(v_execute_async->>'provider_name', v_execute_response->>'provider_name'),
        'dispatch_mode', COALESCE(NULLIF(v_execute_async->>'dispatch_mode', ''), NULLIF(v_execute_response->>'dispatch_mode', ''), v_effective_dispatch_mode),
        'completed', CASE WHEN v_response.status = 'completed' THEN true ELSE NULL END
      )),
      'execute_response', v_result,
      'bundle_response', CASE WHEN jsonb_typeof(v_bundle_response) = 'object' THEN v_bundle_response ELSE NULL END,
      'artifact_kind', v_artifact_kind,
      'print_mode', v_print_mode
    ))
  );

  RETURN v_response;
END;
$function$;

GRANT EXECUTE ON FUNCTION workflow_handlers.execute_label_print_execute_v1(
  public.workflow_run_steps, public.workflow_runs, jsonb
) TO service_role;

CREATE OR REPLACE FUNCTION public.ui_get_workflow_run_output_status_v1(p_workflow_run_id uuid, p_output_url_paths text[] DEFAULT NULL::text[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_org_id UUID := public.current_user_org_id();
  v_run RECORD;
  v_context JSONB := '{}'::jsonb;
  v_metadata JSONB := '{}'::jsonb;
  v_step_result JSONB := '{}'::jsonb;
  v_detail JSONB := '{}'::jsonb;
  v_path TEXT;
  v_segments TEXT[];
  v_value TEXT;
  v_output_url TEXT := NULL;
  v_output_file_path TEXT := NULL;
  v_output_bucket TEXT := 'labels';
  v_output_needs_signing BOOLEAN := FALSE;
  v_output_source TEXT := NULL;
  v_default_paths TEXT[] := ARRAY[
      'context.generated_labels[0].download_url',
      'context.generated_labels[0].url',
      'context.outputs[0].download_url',
      'context.outputs[0].url',
      'context.output.url',
      'context.label_print.execute_response.bundle.signed_url',
      'context.label_print.execute_response.bundle.file_url',
      'context.label_print.bundle_response.signed_url',
      'context.label_print.bundle_response.file_url',
      'metadata.generated_labels[0].download_url',
      'metadata.generated_labels[0].url',
      'metadata.outputs[0].download_url',
      'metadata.outputs[0].url',
      'metadata.output.url',
      'metadata.label_print.execute_response.bundle.signed_url',
      'metadata.label_print.execute_response.bundle.file_url',
      'metadata.label_print.bundle_response.signed_url',
      'metadata.label_print.bundle_response.file_url',
      'execute_result.bundle.signed_url',
      'execute_result.bundle.output_url',
      'execute_result.bundle.file_url',
      'step_result.signed_url',
      'step_result.output_url',
      'step_result.file_url',
      'step_result.execute.bundle.signed_url',
      'step_result.execute.bundle.output_url',
      'step_result.execute.bundle.file_url',
      'step_result.bundle.signed_url',
      'step_result.bundle.output_url',
      'step_result.bundle.file_url',
      'step_result.bundle.output_file_url',
      'execute_async_body.bundle.signed_url',
      'execute_async_body.bundle.output_url',
      'execute_async_body.bundle.file_url',
      'execute_async_body.bundle.output_file_url',
      'execute_async_response.body.bundle.signed_url',
      'execute_async_response.body.bundle.output_url',
      'execute_async_response.body.bundle.file_url',
      'execute_async_response.body.bundle.output_file_url',
      'async_body.bundle.signed_url',
      'async_body.bundle.output_url',
      'async_body.bundle.file_url',
      'async_body.bundle.output_file_url',
      'async_body.signed_url',
      'async_body.output_url',
      'async_response.body.bundle.signed_url',
      'async_response.body.bundle.output_url',
      'async_response.body.bundle.file_url',
      'async_response.body.bundle.output_file_url',
      'async_response.body.signed_url',
      'async_response.body.output_url'
    ]::TEXT[];
  v_fresh_paths TEXT[] := ARRAY[
      'context.label_print.execute_response.bundle.signed_url',
      'context.label_print.execute_response.bundle.file_url',
      'context.label_print.bundle_response.signed_url',
      'context.label_print.bundle_response.file_url',
      'metadata.label_print.execute_response.bundle.signed_url',
      'metadata.label_print.execute_response.bundle.file_url',
      'metadata.label_print.bundle_response.signed_url',
      'metadata.label_print.bundle_response.file_url',
      'execute_result.bundle.signed_url',
      'execute_result.bundle.output_url',
      'execute_result.bundle.file_url',
      'step_result.signed_url',
      'step_result.output_url',
      'step_result.file_url',
      'step_result.execute.bundle.signed_url',
      'step_result.execute.bundle.output_url',
      'step_result.execute.bundle.file_url',
      'step_result.bundle.signed_url',
      'step_result.bundle.output_url',
      'step_result.bundle.file_url',
      'step_result.bundle.output_file_url',
      'execute_async_body.bundle.signed_url',
      'execute_async_body.bundle.output_url',
      'execute_async_body.bundle.file_url',
      'execute_async_body.bundle.output_file_url',
      'execute_async_response.body.bundle.signed_url',
      'execute_async_response.body.bundle.output_url',
      'execute_async_response.body.bundle.file_url',
      'execute_async_response.body.bundle.output_file_url',
      'async_body.bundle.signed_url',
      'async_body.bundle.output_url',
      'async_body.bundle.file_url',
      'async_body.bundle.output_file_url',
      'async_body.signed_url',
      'async_body.output_url',
      'async_response.body.bundle.signed_url',
      'async_response.body.bundle.output_url',
      'async_response.body.bundle.file_url',
      'async_response.body.bundle.output_file_url',
      'async_response.body.signed_url',
      'async_response.body.output_url'
    ]::TEXT[];
  v_file_path_paths TEXT[] := ARRAY[
      'context.label_print.execute_response.bundle.file_path',
      'context.label_print.bundle_response.file_path',
      'metadata.label_print.execute_response.bundle.file_path',
      'metadata.label_print.bundle_response.file_path',
      'execute_result.bundle.file_path',
      'step_result.execute.bundle.file_path',
      'step_result.file_path',
      'step_result.bundle.file_path',
      'execute_async_body.bundle.file_path',
      'execute_async_response.body.bundle.file_path',
      'async_body.bundle.file_path',
      'async_response.body.bundle.file_path'
    ]::TEXT[];
  v_paths TEXT[] := NULL;
  v_pending_text TEXT := '';
  v_ready_text TEXT := '';
  v_pending_count INT := NULL;
  v_ready_count INT := NULL;
  v_phase TEXT := 'checking';
  v_terminal BOOLEAN := FALSE;
  v_failure_reason TEXT := NULL;
  v_run_org_raw TEXT := '';
  v_run_org_id UUID := NULL;
  v_status_checked_at TIMESTAMPTZ := clock_timestamp();
  v_function_total_raw TEXT := '';
  v_function_total_ms NUMERIC := NULL;
  v_execute_result JSONB := '{}'::jsonb;
  v_execute_request_raw TEXT := '';
  v_execute_request_id BIGINT := NULL;
  v_execute_async_response JSONB := '{}'::jsonb;
  v_execute_async_body JSONB := '{}'::jsonb;
  v_execute_async_completed BOOLEAN := FALSE;
  v_execute_step_id UUID := NULL;
  v_execute_step_raw TEXT := '';
  v_execute_step_status TEXT := NULL;
  v_execute_progress_result JSONB := NULL;
  v_execute_progress_attempted BOOLEAN := FALSE;
  v_execute_progress_status TEXT := NULL;
  v_execute_progress_error TEXT := NULL;
  v_async_request_raw TEXT := '';
  v_async_request_id BIGINT := NULL;
  v_async_response JSONB := '{}'::jsonb;
  v_async_body JSONB := '{}'::jsonb;
  v_async_completed BOOLEAN := FALSE;
  v_fresh_generation_required BOOLEAN := FALSE;
  v_fresh_resolve_mode TEXT := '';
  v_fresh_scope_key_raw TEXT := '';
  v_fresh_scope_step_id UUID := NULL;
  v_fresh_state JSONB := '{}'::jsonb;
  v_fresh_expected_count INT := 0;
  v_fresh_ready_count INT := 0;
  v_fresh_failed_count INT := 0;
  v_fresh_only_resolved BOOLEAN := FALSE;
  v_stage_prepare_ms NUMERIC := NULL;
  v_stage_execute_ms NUMERIC := NULL;
  v_stage_enqueue_ms NUMERIC := NULL;
  v_stage_render_ms NUMERIC := NULL;
  v_stage_bundle_ms NUMERIC := NULL;
  v_stage_complete_ms NUMERIC := NULL;
  v_stage_render_wait_ms NUMERIC := NULL;
  v_stage_bundle_wait_ms NUMERIC := NULL;
  v_stage_finalize_ms NUMERIC := NULL;
  v_artifact_persisted BOOLEAN := FALSE;
  v_job_completion_pending BOOLEAN := FALSE;
  v_timing_source TEXT := NULL;
  v_ready_source TEXT := NULL;
  v_prepare_duration_raw TEXT := '';
  v_execute_duration_raw TEXT := '';
  v_bundle_duration_raw TEXT := '';
  v_finalize_duration_raw TEXT := '';
  v_bundle_requested_raw TEXT := '';
  v_bundle_requested_count INT := NULL;
  v_bundle_bundled_raw TEXT := '';
  v_bundle_bundled_count INT := NULL;
  v_bundle_request_label_count INT := NULL;
  v_bundle_response JSONB := '{}'::jsonb;
  v_bundle_step_id UUID := NULL;
  v_bundle_step_raw TEXT := '';
  v_bundle_step_status TEXT := NULL;
  v_bundle_progress_budget_ms INT := 1200;
  v_bundle_progress_max_steps INT := 10;
  v_bundle_progress_result JSONB := NULL;
  v_bundle_progress_attempted BOOLEAN := FALSE;
  v_bundle_progress_status TEXT := NULL;
  v_bundle_progress_error TEXT := NULL;
  v_bundle_payload JSONB := '{}'::jsonb;
  v_poll_progress_enabled BOOLEAN := FALSE;
  v_poll_progress_budget_ms INT := 350;
  v_poll_progress_max_steps INT := 8;
  v_poll_progress_result JSONB := NULL;
  v_poll_progress_attempted BOOLEAN := FALSE;
  v_poll_progress_status TEXT := NULL;
  v_poll_progress_error TEXT := NULL;
  v_poll_progress_managed BOOLEAN := FALSE;
  v_print_mode TEXT := NULL;
  v_artifact_kind TEXT := NULL;
  v_reload_attempt INT := 0;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'ui_get_workflow_run_output_status_v1 requires authenticated user';
  END IF;
  IF p_workflow_run_id IS NULL THEN
    RAISE EXCEPTION 'ui_get_workflow_run_output_status_v1 requires workflow_run_id';
  END IF;

  PERFORM public.assert_capability_v1('workflow_runs.read', v_scope_type, v_scope_id);

  <<reload_run>>
  FOR v_reload_attempt IN 1..4 LOOP
    SELECT
      wr.id,
      wr.workflow_status,
      wr.context,
      wr.metadata,
      wr.failure_reason,
      wr.last_error,
      wts.operation_name AS current_operation
    INTO v_run
    FROM public.workflow_runs wr
    LEFT JOIN public.workflow_template_steps wts ON wts.id = wr.current_step_id
    WHERE wr.id = p_workflow_run_id
    LIMIT 1;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'ui_get_workflow_run_output_status_v1 workflow_run not found %', p_workflow_run_id;
    END IF;

    v_context := COALESCE(v_run.context, '{}'::jsonb);
    v_metadata := COALESCE(v_run.metadata, '{}'::jsonb);

    v_run_org_raw := COALESCE(v_context->>'organization_id', '');
    IF v_run_org_raw ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
      v_run_org_id := v_run_org_raw::UUID;
    ELSE
      v_run_org_id := NULL;
    END IF;

    IF NOT public.is_platform_user() THEN
      IF v_org_id IS NULL OR v_run_org_id IS NULL OR v_run_org_id IS DISTINCT FROM v_org_id THEN
        RAISE EXCEPTION 'ui_get_workflow_run_output_status_v1 access denied for workflow_run %', p_workflow_run_id;
      END IF;
    END IF;

    IF lower(COALESCE(NULLIF(v_context #>> '{ui_command,params,poll_progress_enabled}', ''), '')) IN ('1', 't', 'true', 'y', 'yes', 'on') THEN
      v_poll_progress_enabled := TRUE;
    ELSE
      v_poll_progress_enabled := FALSE;
    END IF;
    v_poll_progress_managed := v_poll_progress_enabled;

    IF COALESCE(v_context #>> '{ui_command,params,poll_progress_budget_ms}', '') ~ '^\d+$' THEN
      v_poll_progress_budget_ms := LEAST(
        GREATEST((v_context #>> '{ui_command,params,poll_progress_budget_ms}')::INT, 25),
        5000
      );
    END IF;
    IF COALESCE(v_context #>> '{ui_command,params,poll_progress_max_steps}', '') ~ '^\d+$' THEN
      v_poll_progress_max_steps := LEAST(
        GREATEST((v_context #>> '{ui_command,params,poll_progress_max_steps}')::INT, 1),
        50
      );
    END IF;

    IF v_reload_attempt = 1
       AND v_poll_progress_enabled
       AND COALESCE(v_run.workflow_status, '') NOT IN ('completed', 'failed', 'cancelled')
       AND NOT v_poll_progress_attempted THEN
      BEGIN
        v_poll_progress_result := public.progress_workflow_run_until_wait_v1(
          p_workflow_run_id,
          '{}'::jsonb,
          v_poll_progress_budget_ms,
          v_poll_progress_max_steps
        );
        v_poll_progress_attempted := TRUE;
        v_poll_progress_status := NULLIF(v_poll_progress_result->>'status', '');
      EXCEPTION
        WHEN OTHERS THEN
          v_poll_progress_attempted := TRUE;
          v_poll_progress_error := SQLERRM;
      END;
      CONTINUE reload_run;
    END IF;

    SELECT COALESCE(wrs.operation_result, '{}'::jsonb)
    INTO v_step_result
    FROM public.workflow_run_steps wrs
    WHERE wrs.workflow_run_id = p_workflow_run_id
      AND wrs.handler_key IN ('label_print_finalize', 'label_print_execute', 'label_bundle')
    ORDER BY wrs.sequence_order DESC, wrs.updated_at DESC
    LIMIT 1;

    v_execute_result := COALESCE(v_context #> '{label_print,execute_response}', '{}'::jsonb);
    IF COALESCE(jsonb_typeof(v_execute_result), '') IS DISTINCT FROM 'object' OR v_execute_result = '{}'::jsonb THEN
      SELECT COALESCE(
               CASE
                 WHEN jsonb_typeof(wrs.operation_result->'execute') = 'object' THEN wrs.operation_result->'execute'
                 ELSE wrs.operation_result
               END,
               '{}'::jsonb
             )
      INTO v_execute_result
      FROM public.workflow_run_steps wrs
      WHERE wrs.workflow_run_id = p_workflow_run_id
        AND wrs.handler_key = 'label_print_execute'
      ORDER BY wrs.sequence_order DESC, wrs.updated_at DESC
      LIMIT 1;
    END IF;

    v_execute_request_raw := COALESCE(
      NULLIF(v_context #>> '{label_print,execute_async,request_id}', ''),
      NULLIF(v_metadata #>> '{label_print,execute_async,request_id}', '')
    );
    v_execute_request_id := NULL;
    v_execute_async_response := '{}'::jsonb;
    v_execute_async_body := '{}'::jsonb;
    v_execute_async_completed := FALSE;

    IF v_execute_request_raw ~ '^-?[0-9]+$' AND pg_input_is_valid(v_execute_request_raw, 'bigint') THEN
      v_execute_request_id := v_execute_request_raw::BIGINT;
      BEGIN
        v_execute_async_response := COALESCE(public.check_async_response(v_execute_request_id), '{}'::jsonb);
        v_execute_async_completed := COALESCE((v_execute_async_response->>'completed')::BOOLEAN, FALSE);
        IF v_execute_async_completed
           AND COALESCE((v_execute_async_response->>'status')::int, 0) NOT BETWEEN 200 AND 299 THEN
          v_execute_async_body := jsonb_build_object(
            'status', 'failed', 'error', 'label_print_execute_http_error',
            'http_status', COALESCE((v_execute_async_response->>'status')::int, 0));
          v_execute_async_response := jsonb_set(v_execute_async_response, '{body}', v_execute_async_body);
        ELSIF jsonb_typeof(v_execute_async_response->'body') = 'object' THEN
          v_execute_async_body := v_execute_async_response->'body';
        END IF;
      EXCEPTION WHEN OTHERS THEN
        v_execute_async_response := '{}'::jsonb;
        v_execute_async_body := '{}'::jsonb;
        v_execute_async_completed := FALSE;
      END;
    END IF;

    v_async_request_raw := COALESCE(
      NULLIF(v_context #>> '{label_print,bundle_async,request_id}', ''),
      NULLIF(v_metadata #>> '{label_print,bundle_async,request_id}', '')
    );
    v_async_request_id := NULL;
    v_async_response := '{}'::jsonb;
    v_async_body := '{}'::jsonb;
    v_async_completed := FALSE;

    IF v_async_request_raw ~ '^-?[0-9]+$' AND pg_input_is_valid(v_async_request_raw, 'bigint') THEN
      v_async_request_id := v_async_request_raw::BIGINT;
      BEGIN
        v_async_response := COALESCE(public.check_async_response(v_async_request_id), '{}'::jsonb);
        v_async_completed := COALESCE((v_async_response->>'completed')::BOOLEAN, FALSE);
        IF v_async_completed
           AND COALESCE((v_async_response->>'status')::int, 0) NOT BETWEEN 200 AND 299 THEN
          v_async_body := jsonb_build_object(
            'status', 'failed', 'error', 'label_print_execute_http_error',
            'http_status', COALESCE((v_async_response->>'status')::int, 0));
          v_async_response := jsonb_set(v_async_response, '{body}', v_async_body);
        ELSIF jsonb_typeof(v_async_response->'body') = 'object' THEN
          v_async_body := v_async_response->'body';
        END IF;
      EXCEPTION WHEN OTHERS THEN
        v_async_response := '{}'::jsonb;
        v_async_body := '{}'::jsonb;
        v_async_completed := FALSE;
      END;
    END IF;

    v_bundle_response := COALESCE(v_context #> '{label_print,bundle_response}', '{}'::jsonb);
    IF COALESCE(jsonb_typeof(v_bundle_response), '') IS DISTINCT FROM 'object' OR v_bundle_response = '{}'::jsonb THEN
      v_bundle_response := COALESCE(
        CASE WHEN jsonb_typeof(v_execute_result->'bundle') = 'object' THEN v_execute_result->'bundle' ELSE NULL END,
        CASE WHEN jsonb_typeof(v_step_result->'bundle') = 'object' THEN v_step_result->'bundle' ELSE NULL END,
        '{}'::jsonb
      );
    END IF;

    IF v_reload_attempt <= 3
       AND v_execute_request_id IS NOT NULL
       AND v_execute_async_completed
       AND NOT v_execute_progress_attempted
       AND (
         COALESCE(jsonb_typeof(v_execute_result), '') IS DISTINCT FROM 'object'
         OR v_execute_result = '{}'::jsonb
         OR lower(COALESCE(NULLIF(v_execute_result->>'status', ''), 'pending')) IN ('pending', 'waiting', 'in_progress')
         OR COALESCE(
           NULLIF(v_execute_result #>> '{bundle,signed_url}', ''),
           NULLIF(v_execute_result #>> '{bundle,output_url}', ''),
           NULLIF(v_execute_result #>> '{bundle,file_url}', ''),
           NULLIF(v_execute_result #>> '{bundle,output_file_url}', ''),
           NULLIF(v_execute_result #>> '{bundle,file_path}', '')
         ) IS NULL
       ) THEN
      v_execute_step_raw := COALESCE(
        NULLIF(v_context #>> '{label_print,execute_async,request_payload,print,workflow_run_step_id}', ''),
        NULLIF(v_metadata #>> '{label_print,execute_async,request_payload,print,workflow_run_step_id}', ''),
        NULLIF(v_context #>> '{label_print,fresh_request_scope_key}', ''),
        NULLIF(v_metadata #>> '{label_print,fresh_request_scope_key}', '')
      );
      IF v_execute_step_raw ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
        v_execute_step_id := v_execute_step_raw::UUID;
      ELSE
        SELECT wrs.id
        INTO v_execute_step_id
        FROM public.workflow_run_steps wrs
        WHERE wrs.workflow_run_id = p_workflow_run_id
          AND wrs.handler_key = 'label_print_execute'
        ORDER BY wrs.sequence_order DESC
        LIMIT 1;
      END IF;

      IF v_execute_step_id IS NOT NULL THEN
        SELECT wrs.step_status
        INTO v_execute_step_status
        FROM public.workflow_run_steps wrs
        WHERE wrs.id = v_execute_step_id
          AND wrs.workflow_run_id = p_workflow_run_id
        LIMIT 1;

        IF v_execute_step_status = 'pending' THEN
          v_execute_progress_attempted := TRUE;
          BEGIN
            v_execute_progress_result := public.progress_workflow_run_step_result_v1(
              p_workflow_run_id,
              v_execute_step_id,
              jsonb_strip_nulls(jsonb_build_object(
                'status', CASE
                  WHEN lower(COALESCE(v_execute_async_body->>'status', '')) IN ('failed', 'error')
                       OR NULLIF(v_execute_async_body->>'error', '') IS NOT NULL
                  THEN 'failed'
                  ELSE 'completed'
                END,
                'source', 'ui_status_execute_async_reconcile',
                'print_mode', COALESCE(NULLIF(v_execute_async_body->>'mode', ''), 'print_sync'),
                'artifact_kind', COALESCE(NULLIF(v_execute_async_body->>'artifact_kind', ''), NULLIF(v_execute_async_body #>> '{bundle,artifact_kind}', '')),
                'execute', v_execute_async_body,
                'bundle', CASE
                  WHEN jsonb_typeof(v_execute_async_body->'bundle') = 'object' THEN v_execute_async_body->'bundle'
                  ELSE NULL
                END
              )),
              v_poll_progress_budget_ms,
              v_poll_progress_max_steps
            );
            v_execute_progress_status := NULLIF(v_execute_progress_result->>'status', '');
          EXCEPTION
            WHEN OTHERS THEN
              v_execute_progress_error := SQLERRM;
          END;
          CONTINUE reload_run;
        END IF;
      END IF;
    END IF;

    IF v_reload_attempt <= 3
       AND v_async_request_id IS NOT NULL
       AND v_async_completed
       AND NOT v_bundle_progress_attempted
       AND COALESCE(jsonb_typeof(v_bundle_response), '') = 'object'
       AND v_bundle_response = '{}'::jsonb THEN
      v_bundle_step_raw := COALESCE(
        NULLIF(v_context #>> '{label_print,bundle_async,request_payload,bundle,workflow_run_step_id}', ''),
        NULLIF(v_metadata #>> '{label_print,bundle_async,request_payload,bundle,workflow_run_step_id}', '')
      );
      IF v_bundle_step_raw ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
        v_bundle_step_id := v_bundle_step_raw::UUID;
      ELSE
        SELECT wrs.id
        INTO v_bundle_step_id
        FROM public.workflow_run_steps wrs
        WHERE wrs.workflow_run_id = p_workflow_run_id
          AND wrs.handler_key = 'label_bundle'
        ORDER BY wrs.sequence_order DESC
        LIMIT 1;
      END IF;

      IF COALESCE(v_context #>> '{label_print,bundle_async,request_payload,bundle,workflow_progress_budget_ms}', '') ~ '^\d+$' THEN
        v_bundle_progress_budget_ms := LEAST(
          GREATEST((v_context #>> '{label_print,bundle_async,request_payload,bundle,workflow_progress_budget_ms}')::INT, 25),
          5000
        );
      END IF;
      IF COALESCE(v_context #>> '{label_print,bundle_async,request_payload,bundle,workflow_progress_max_steps}', '') ~ '^\d+$' THEN
        v_bundle_progress_max_steps := LEAST(
          GREATEST((v_context #>> '{label_print,bundle_async,request_payload,bundle,workflow_progress_max_steps}')::INT, 1),
          50
        );
      END IF;

      IF v_bundle_step_id IS NOT NULL THEN
        SELECT wrs.step_status
        INTO v_bundle_step_status
        FROM public.workflow_run_steps wrs
        WHERE wrs.id = v_bundle_step_id
          AND wrs.workflow_run_id = p_workflow_run_id
        LIMIT 1;

        IF v_bundle_step_status = 'pending' THEN
          v_bundle_payload := COALESCE(v_async_body->'bundle', v_async_body, '{}'::jsonb);
          v_bundle_progress_attempted := TRUE;
          BEGIN
            v_bundle_progress_result := public.progress_workflow_run_step_result_v1(
              p_workflow_run_id,
              v_bundle_step_id,
              jsonb_strip_nulls(jsonb_build_object(
                'status', CASE
                  WHEN lower(COALESCE(v_bundle_payload->>'status', v_async_body->>'status', '')) IN ('failed', 'error')
                       OR NULLIF(v_async_body->>'error', '') IS NOT NULL
                  THEN 'failed'
                  ELSE 'completed'
                END,
                'source', 'ui_status_bundle_async_reconcile',
                'bundle', v_bundle_payload
              )),
              v_bundle_progress_budget_ms,
              v_bundle_progress_max_steps
            );
            v_bundle_progress_status := NULLIF(v_bundle_progress_result->>'status', '');
          EXCEPTION
            WHEN OTHERS THEN
              v_bundle_progress_error := SQLERRM;
          END;
          CONTINUE reload_run;
        END IF;
      END IF;
    END IF;

    EXIT reload_run;
  END LOOP;

  v_fresh_generation_required := COALESCE((v_context #>> '{label_print,fresh_generation_required}')::BOOLEAN, FALSE);
  v_fresh_resolve_mode := lower(COALESCE(NULLIF(v_context #>> '{label_print,fresh_resolve_mode}', ''), ''));
  v_fresh_scope_key_raw := COALESCE(
    NULLIF(v_context #>> '{label_print,fresh_request_scope_key}', ''),
    NULLIF(v_metadata #>> '{label_print,fresh_request_scope_key}', '')
  );
  IF v_fresh_scope_key_raw ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
    v_fresh_scope_step_id := v_fresh_scope_key_raw::uuid;
  END IF;

  IF v_fresh_generation_required AND v_fresh_resolve_mode = 'workflow_scope_only' AND v_fresh_scope_step_id IS NOT NULL THEN
    v_fresh_state := public.resolve_label_print_fresh_scope_v1(
      v_fresh_scope_step_id,
      COALESCE(v_context->'label_print'->'targets', v_metadata->'label_print'->'targets', '[]'::jsonb)
    );
    v_fresh_expected_count := COALESCE(NULLIF(v_fresh_state->>'expected_count', '')::INT, 0);
    v_fresh_ready_count := COALESCE(NULLIF(v_fresh_state->>'ready_count', '')::INT, 0);
    v_fresh_failed_count := COALESCE(NULLIF(v_fresh_state->>'failed_count', '')::INT, 0);
    v_pending_count := COALESCE(NULLIF(v_fresh_state->>'pending_count', '')::INT, 0);
    v_ready_count := v_fresh_ready_count;
    v_fresh_only_resolved := TRUE;
  ELSE
    v_pending_text := COALESCE(v_context #>> '{label_print,counts,pending}', '');
    IF v_pending_text ~ '^\d+$' THEN
      v_pending_count := v_pending_text::INT;
    END IF;

    v_ready_text := COALESCE(v_context #>> '{label_print,counts,ready}', '');
    IF v_ready_text ~ '^\d+$' THEN
      v_ready_count := v_ready_text::INT;
    END IF;
  END IF;

  v_detail := jsonb_build_object(
    'context', v_context,
    'metadata', v_metadata,
    'execute_result', COALESCE(v_execute_result, '{}'::jsonb),
    'step_result', COALESCE(v_step_result, '{}'::jsonb),
    'execute_async_response', COALESCE(v_execute_async_response, '{}'::jsonb),
    'execute_async_body', COALESCE(v_execute_async_body, '{}'::jsonb),
    'async_response', COALESCE(v_async_response, '{}'::jsonb),
    'async_body', COALESCE(v_async_body, '{}'::jsonb)
  );

  v_paths := CASE
    WHEN v_fresh_generation_required AND v_fresh_resolve_mode = 'workflow_scope_only' THEN v_fresh_paths
    WHEN p_output_url_paths IS NULL OR array_length(p_output_url_paths, 1) IS NULL THEN v_default_paths
    ELSE p_output_url_paths || v_default_paths
  END;

  FOREACH v_path IN ARRAY v_paths LOOP
    v_path := btrim(COALESCE(v_path, ''));
    IF v_path = '' THEN
      CONTINUE;
    END IF;

    v_segments := string_to_array(regexp_replace(v_path, '\\[(\\d+)\\]', '.\\1', 'g'), '.');
    IF v_segments IS NULL OR array_length(v_segments, 1) IS NULL THEN
      CONTINUE;
    END IF;

    v_value := NULLIF(btrim(v_detail #>> v_segments), '');
    IF v_value ~* '^https?://' THEN
      v_output_url := v_value;
      IF v_path LIKE 'context.%' THEN
        v_output_source := 'context';
      ELSIF v_path LIKE 'metadata.%' THEN
        v_output_source := 'metadata';
      ELSIF v_path LIKE 'execute_result.%' THEN
        v_output_source := 'execute_result';
      ELSIF v_path LIKE 'step_result.%' THEN
        v_output_source := 'step_result';
      ELSIF v_path LIKE 'execute_async_body.%' OR v_path LIKE 'execute_async_response.%' THEN
        v_output_source := 'execute_async_response';
      ELSIF v_path LIKE 'async_body.%' OR v_path LIKE 'async_response.%' THEN
        v_output_source := 'async_response';
      ELSE
        v_output_source := 'unknown';
      END IF;
      EXIT;
    END IF;
  END LOOP;

  v_bundle_requested_raw := COALESCE(
    NULLIF(v_context #>> '{label_print,execute_response,bundle,counts,requested}', ''),
    NULLIF(v_context #>> '{label_print,bundle_response,counts,requested}', ''),
    NULLIF(v_metadata #>> '{label_print,execute_response,bundle,counts,requested}', ''),
    NULLIF(v_metadata #>> '{label_print,bundle_response,counts,requested}', ''),
    NULLIF(v_execute_result #>> '{bundle,counts,requested}', ''),
    NULLIF(v_step_result #>> '{counts,requested}', ''),
    NULLIF(v_step_result #>> '{execute,bundle,counts,requested}', ''),
    NULLIF(v_step_result #>> '{bundle,counts,requested}', ''),
    NULLIF(v_execute_async_body #>> '{counts,requested}', ''),
    NULLIF(v_execute_async_body #>> '{bundle,counts,requested}', ''),
    NULLIF(v_execute_async_response #>> '{body,counts,requested}', ''),
    NULLIF(v_execute_async_response #>> '{body,bundle,counts,requested}', ''),
    NULLIF(v_async_body #>> '{counts,requested}', ''),
    NULLIF(v_async_body #>> '{bundle,counts,requested}', ''),
    NULLIF(v_async_response #>> '{body,counts,requested}', ''),
    NULLIF(v_async_response #>> '{body,bundle,counts,requested}', '')
  );
  IF v_bundle_requested_raw ~ '^\d+$' THEN
    v_bundle_requested_count := v_bundle_requested_raw::INT;
  END IF;

  v_bundle_bundled_raw := COALESCE(
    NULLIF(v_context #>> '{label_print,execute_response,bundle,counts,bundled}', ''),
    NULLIF(v_context #>> '{label_print,bundle_response,counts,bundled}', ''),
    NULLIF(v_metadata #>> '{label_print,execute_response,bundle,counts,bundled}', ''),
    NULLIF(v_metadata #>> '{label_print,bundle_response,counts,bundled}', ''),
    NULLIF(v_execute_result #>> '{bundle,counts,bundled}', ''),
    NULLIF(v_step_result #>> '{counts,bundled}', ''),
    NULLIF(v_step_result #>> '{execute,bundle,counts,bundled}', ''),
    NULLIF(v_step_result #>> '{bundle,counts,bundled}', ''),
    NULLIF(v_execute_async_body #>> '{counts,bundled}', ''),
    NULLIF(v_execute_async_body #>> '{bundle,counts,bundled}', ''),
    NULLIF(v_execute_async_response #>> '{body,counts,bundled}', ''),
    NULLIF(v_execute_async_response #>> '{body,bundle,counts,bundled}', ''),
    NULLIF(v_async_body #>> '{counts,bundled}', ''),
    NULLIF(v_async_body #>> '{bundle,counts,bundled}', ''),
    NULLIF(v_async_response #>> '{body,counts,bundled}', ''),
    NULLIF(v_async_response #>> '{body,bundle,counts,bundled}', '')
  );
  IF v_bundle_bundled_raw ~ '^\d+$' THEN
    v_bundle_bundled_count := v_bundle_bundled_raw::INT;
  END IF;

  IF jsonb_typeof(v_context #> '{label_print,bundle_async,request_payload,bundle,label_ids}') = 'array' THEN
    v_bundle_request_label_count := jsonb_array_length(v_context #> '{label_print,bundle_async,request_payload,bundle,label_ids}');
  ELSIF jsonb_typeof(v_metadata #> '{label_print,bundle_async,request_payload,bundle,label_ids}') = 'array' THEN
    v_bundle_request_label_count := jsonb_array_length(v_metadata #> '{label_print,bundle_async,request_payload,bundle,label_ids}');
  END IF;

  IF v_fresh_generation_required AND v_fresh_resolve_mode = 'workflow_scope_only' THEN
    IF v_pending_count > 0 OR v_fresh_ready_count < v_fresh_expected_count THEN
      v_output_url := NULL;
      v_output_source := NULL;
    ELSIF v_fresh_expected_count > 0 AND (
      (v_bundle_requested_count IS NOT NULL AND v_bundle_requested_count < v_fresh_expected_count)
      OR (v_bundle_bundled_count IS NOT NULL AND v_bundle_bundled_count < v_fresh_expected_count)
      OR (v_bundle_request_label_count IS NOT NULL AND v_bundle_request_label_count < v_fresh_expected_count)
    ) THEN
      v_output_url := NULL;
      v_output_source := NULL;
    END IF;
  END IF;

  SELECT COALESCE(
           NULLIF(wrs.operation_result #>> '{execute,timings,total_ms}', ''),
           NULLIF(wrs.operation_result #>> '{timings,total_ms}', ''),
           CASE
             WHEN wrs.duration_ms IS NOT NULL THEN wrs.duration_ms::text
             ELSE NULL
           END
         )
  INTO v_execute_duration_raw
  FROM public.workflow_run_steps wrs
  WHERE wrs.workflow_run_id = p_workflow_run_id
    AND wrs.handler_key = 'label_print_execute'
  ORDER BY wrs.sequence_order DESC, wrs.updated_at DESC
  LIMIT 1;
  IF COALESCE(v_execute_duration_raw, '') ~ '^[0-9]+(\.[0-9]+)?$' THEN
    v_stage_execute_ms := v_execute_duration_raw::numeric;
  END IF;

  SELECT COALESCE(
           NULLIF(wrs.operation_result #>> '{duration_ms}', ''),
           CASE
             WHEN wrs.duration_ms IS NOT NULL THEN wrs.duration_ms::text
             ELSE NULL
           END
         )
  INTO v_prepare_duration_raw
  FROM public.workflow_run_steps wrs
  WHERE wrs.workflow_run_id = p_workflow_run_id
    AND wrs.handler_key = 'label_print_prepare'
  ORDER BY wrs.sequence_order DESC, wrs.updated_at DESC
  LIMIT 1;
  IF COALESCE(v_prepare_duration_raw, '') ~ '^[0-9]+(\.[0-9]+)?$' THEN
    v_stage_prepare_ms := v_prepare_duration_raw::numeric;
  END IF;

  SELECT COALESCE(
           NULLIF(wrs.operation_result #>> '{bundle,timings,total_ms}', ''),
           NULLIF(wrs.operation_result #>> '{timings,total_ms}', ''),
           CASE
             WHEN wrs.duration_ms IS NOT NULL THEN wrs.duration_ms::text
             ELSE NULL
           END
         )
  INTO v_bundle_duration_raw
  FROM public.workflow_run_steps wrs
  WHERE wrs.workflow_run_id = p_workflow_run_id
    AND wrs.handler_key = 'label_bundle'
  ORDER BY wrs.sequence_order DESC, wrs.updated_at DESC
  LIMIT 1;
  IF COALESCE(v_bundle_duration_raw, '') ~ '^[0-9]+(\.[0-9]+)?$' THEN
    v_stage_bundle_wait_ms := v_bundle_duration_raw::numeric;
  END IF;

  SELECT COALESCE(
           NULLIF(wrs.operation_result #>> '{duration_ms}', ''),
           CASE
             WHEN wrs.duration_ms IS NOT NULL THEN wrs.duration_ms::text
             ELSE NULL
           END
         )
  INTO v_finalize_duration_raw
  FROM public.workflow_run_steps wrs
  WHERE wrs.workflow_run_id = p_workflow_run_id
    AND wrs.handler_key = 'label_print_finalize'
  ORDER BY wrs.sequence_order DESC, wrs.updated_at DESC
  LIMIT 1;
  IF COALESCE(v_finalize_duration_raw, '') ~ '^[0-9]+(\.[0-9]+)?$' THEN
    v_stage_finalize_ms := v_finalize_duration_raw::numeric;
  END IF;

  BEGIN
    v_stage_enqueue_ms := NULLIF(
      COALESCE(
        NULLIF(v_context #>> '{label_print,execute_response,timings,enqueue_ms}', ''),
        NULLIF(v_execute_result #>> '{timings,enqueue_ms}', ''),
        NULLIF(v_context #>> '{label_print,execute_response,steps,0,duration_ms}', ''),
        NULLIF(v_execute_result #>> '{steps,0,duration_ms}', ''),
        NULLIF(v_step_result #>> '{execute,timings,enqueue_ms}', ''),
        NULLIF(v_step_result #>> '{execute,steps,0,duration_ms}', ''),
        NULLIF(v_execute_async_body #>> '{timings,enqueue_ms}', ''),
        NULLIF(v_execute_async_body #>> '{steps,0,duration_ms}', ''),
        NULLIF(v_execute_async_response #>> '{body,timings,enqueue_ms}', '')
      ),
      ''
    )::numeric;
  EXCEPTION WHEN OTHERS THEN
    v_stage_enqueue_ms := NULL;
  END;
  IF v_stage_enqueue_ms IS NULL THEN
    BEGIN
      SELECT NULLIF(step_elem->>'duration_ms', '')::numeric
      INTO v_stage_enqueue_ms
      FROM jsonb_array_elements(
        COALESCE(
          v_execute_result->'steps',
          v_step_result->'execute'->'steps',
          v_execute_async_body->'steps',
          v_execute_async_response #> '{body,steps}',
          '[]'::jsonb
        )
      ) AS step_elem
      WHERE step_elem->>'step' = 'enqueue_label_jobs'
      LIMIT 1;
    EXCEPTION WHEN OTHERS THEN
      v_stage_enqueue_ms := NULL;
    END;
  END IF;
  BEGIN
    v_stage_render_ms := NULLIF(
      COALESCE(
        NULLIF(v_context #>> '{label_print,execute_response,timings,render_ms}', ''),
        NULLIF(v_context #>> '{label_print,execute_response,bundle,timings,render_ms}', ''),
        NULLIF(v_execute_result #>> '{timings,render_ms}', ''),
        NULLIF(v_execute_result #>> '{bundle,timings,render_ms}', ''),
        NULLIF(v_step_result #>> '{execute,timings,render_ms}', ''),
        NULLIF(v_step_result #>> '{execute,bundle,timings,render_ms}', ''),
        NULLIF(v_execute_async_body #>> '{timings,render_ms}', ''),
        NULLIF(v_execute_async_body #>> '{bundle,timings,render_ms}', ''),
        NULLIF(v_execute_async_response #>> '{body,timings,render_ms}', '')
      ),
      ''
    )::numeric;
  EXCEPTION WHEN OTHERS THEN
    v_stage_render_ms := NULL;
  END;
  IF v_stage_render_ms IS NULL THEN
    BEGIN
      SELECT COALESCE(
        NULLIF(step_elem->>'duration_ms', '')::numeric,
        NULLIF(step_elem #>> '{calls,0,render_ms}', '')::numeric
      )
      INTO v_stage_render_ms
      FROM jsonb_array_elements(
        COALESCE(
          v_execute_result->'steps',
          v_step_result->'execute'->'steps',
          v_execute_async_body->'steps',
          v_execute_async_response #> '{body,steps}',
          '[]'::jsonb
        )
      ) AS step_elem
      WHERE step_elem->>'step' = 'render_label_jobs'
      LIMIT 1;
    EXCEPTION WHEN OTHERS THEN
      v_stage_render_ms := NULL;
    END;
  END IF;
  BEGIN
    v_stage_bundle_ms := NULLIF(
      COALESCE(
        NULLIF(v_context #>> '{label_print,execute_response,timings,bundle_ms}', ''),
        NULLIF(v_context #>> '{label_print,execute_response,bundle,timings,total_ms}', ''),
        NULLIF(v_execute_result #>> '{timings,bundle_ms}', ''),
        NULLIF(v_execute_result #>> '{bundle,timings,total_ms}', ''),
        NULLIF(v_step_result #>> '{execute,timings,bundle_ms}', ''),
        NULLIF(v_step_result #>> '{execute,bundle,timings,total_ms}', ''),
        NULLIF(v_execute_async_body #>> '{timings,bundle_ms}', ''),
        NULLIF(v_execute_async_body #>> '{bundle,timings,total_ms}', ''),
        NULLIF(v_execute_async_response #>> '{body,timings,bundle_ms}', ''),
        NULLIF(v_execute_async_response #>> '{body,bundle,timings,total_ms}', '')
      ),
      ''
    )::numeric;
  EXCEPTION WHEN OTHERS THEN
    v_stage_bundle_ms := NULL;
  END;
  BEGIN
    v_stage_complete_ms := NULLIF(
      COALESCE(
        NULLIF(v_context #>> '{label_print,execute_response,timings,complete_ms}', ''),
        NULLIF(v_execute_result #>> '{timings,complete_ms}', ''),
        NULLIF(v_step_result #>> '{execute,timings,complete_ms}', ''),
        NULLIF(v_execute_async_body #>> '{timings,complete_ms}', ''),
        NULLIF(v_execute_async_response #>> '{body,timings,complete_ms}', '')
      ),
      ''
    )::numeric;
  EXCEPTION WHEN OTHERS THEN
    v_stage_complete_ms := NULL;
  END;

  v_print_mode := COALESCE(
    NULLIF(v_context #>> '{label_print,print_mode}', ''),
    NULLIF(v_execute_result->>'mode', ''),
    NULLIF(v_step_result->>'print_mode', ''),
    NULLIF(v_step_result #>> '{execute,mode}', ''),
    NULLIF(v_execute_async_body->>'mode', ''),
    'print_sync'
  );
  v_artifact_kind := COALESCE(
    NULLIF(v_context #>> '{label_print,artifact_kind}', ''),
    NULLIF(v_execute_result->>'artifact_kind', ''),
    NULLIF(v_execute_result #>> '{bundle,artifact_kind}', ''),
    NULLIF(v_step_result->>'artifact_kind', ''),
    NULLIF(v_step_result #>> '{execute,artifact_kind}', ''),
    NULLIF(v_step_result #>> '{execute,bundle,artifact_kind}', ''),
    NULLIF(v_execute_async_body->>'artifact_kind', ''),
    NULLIF(v_execute_async_body #>> '{bundle,artifact_kind}', ''),
    NULLIF(v_bundle_response->>'artifact_kind', '')
  );

  IF COALESCE(v_fresh_state->>'render_wait_ms', '') ~ '^\d+$' THEN
    v_stage_render_wait_ms := (v_fresh_state->>'render_wait_ms')::numeric;
  END IF;
  IF v_stage_render_wait_ms IS NULL THEN
    v_stage_render_wait_ms := v_stage_render_ms;
  END IF;
  IF v_stage_bundle_wait_ms IS NULL THEN
    v_stage_bundle_wait_ms := COALESCE(v_stage_bundle_ms, v_stage_execute_ms);
  END IF;
  IF v_stage_complete_ms IS NULL THEN
    v_stage_complete_ms := v_stage_finalize_ms;
  END IF;

  v_terminal := COALESCE(v_run.workflow_status, '') IN ('completed', 'failed', 'cancelled');
  IF v_output_url IS NULL
     AND v_output_file_path IS NULL
     AND v_terminal
     AND (
       (v_execute_request_id IS NOT NULL AND NOT v_execute_async_completed)
       OR (v_async_request_id IS NOT NULL AND NOT v_async_completed)
     ) THEN
    v_terminal := FALSE;
  END IF;

  IF COALESCE(v_run.workflow_status, '') IN ('failed', 'cancelled') THEN
    v_phase := 'failed';
  ELSIF v_output_url IS NOT NULL THEN
    v_phase := 'downloading';
  ELSIF v_output_file_path IS NOT NULL THEN
    v_phase := 'downloading';
  ELSIF v_fresh_generation_required AND v_fresh_resolve_mode = 'workflow_scope_only' AND v_pending_count > 0 THEN
    v_phase := 'generating';
  ELSIF v_execute_request_id IS NOT NULL AND NOT v_execute_async_completed THEN
    v_phase := 'generating';
  ELSIF v_async_request_id IS NOT NULL AND NOT v_async_completed THEN
    v_phase := 'bundling';
  ELSIF COALESCE(v_run.current_operation, '') IN ('label_print_prepare', 'execute_label_print') THEN
    v_phase := 'generating';
  ELSIF COALESCE(v_run.current_operation, '') IN ('label_bundle', 'label_print_finalize') THEN
    v_phase := 'bundling';
  ELSE
    v_phase := 'checking';
  END IF;

  IF COALESCE(v_run.workflow_status, '') IN ('failed', 'cancelled') THEN
    v_failure_reason := COALESCE(
      NULLIF(v_run.failure_reason, ''),
      NULLIF(v_run.last_error::TEXT, ''),
      format('workflow_status=%s', v_run.workflow_status)
    );
  ELSIF v_fresh_generation_required AND v_fresh_failed_count > 0 THEN
    v_failure_reason := 'label_jobs_failed';
  ELSIF v_fresh_generation_required AND v_fresh_resolve_mode = 'workflow_scope_only'
        AND v_fresh_expected_count > 0
        AND (
          (v_bundle_requested_count IS NOT NULL AND v_bundle_requested_count < v_fresh_expected_count)
          OR (v_bundle_bundled_count IS NOT NULL AND v_bundle_bundled_count < v_fresh_expected_count)
          OR (v_bundle_request_label_count IS NOT NULL AND v_bundle_request_label_count < v_fresh_expected_count)
        ) THEN
    v_failure_reason := 'incomplete_fresh_bundle_response';
  END IF;

  IF v_output_url IS NULL THEN
    FOREACH v_path IN ARRAY v_file_path_paths LOOP
      v_path := btrim(COALESCE(v_path, ''));
      IF v_path = '' THEN
        CONTINUE;
      END IF;

      v_segments := string_to_array(regexp_replace(v_path, '\\[(\\d+)\\]', '.\\1', 'g'), '.');
      IF v_segments IS NULL OR array_length(v_segments, 1) IS NULL THEN
        CONTINUE;
      END IF;

      v_value := NULLIF(btrim(v_detail #>> v_segments), '');
      IF v_value IS NOT NULL AND v_value !~* '^https?://' THEN
        v_output_file_path := v_value;
        IF v_path LIKE 'context.%' THEN
          v_output_source := 'context';
        ELSIF v_path LIKE 'metadata.%' THEN
          v_output_source := 'metadata';
        ELSIF v_path LIKE 'execute_result.%' THEN
          v_output_source := 'execute_result';
        ELSIF v_path LIKE 'step_result.%' THEN
          v_output_source := 'step_result';
        ELSIF v_path LIKE 'execute_async_body.%' OR v_path LIKE 'execute_async_response.%' THEN
          v_output_source := 'execute_async_response';
        ELSIF v_path LIKE 'async_body.%' OR v_path LIKE 'async_response.%' THEN
          v_output_source := 'async_response';
        ELSE
          v_output_source := 'file_path';
        END IF;
        EXIT;
      END IF;
    END LOOP;
  END IF;

  IF v_output_url IS NULL
     AND v_output_file_path IS NULL
     AND v_fresh_generation_required
     AND v_fresh_resolve_mode = 'workflow_scope_only'
     AND v_fresh_expected_count = 1
     AND v_fresh_ready_count = 1 THEN
    v_output_file_path := NULLIF(v_fresh_state #>> '{ready,0,file_url}', '');
    IF v_output_file_path ~* '^https?://' THEN
      v_output_url := v_output_file_path;
      v_output_file_path := NULL;
      v_output_source := 'fresh_ready_url';
    ELSIF v_output_file_path IS NOT NULL THEN
      v_output_source := 'fresh_ready_file';
      v_output_needs_signing := TRUE;
    END IF;
  END IF;

  IF v_output_file_path IS NOT NULL THEN
    v_output_needs_signing := TRUE;
    IF v_phase <> 'failed' THEN
      v_phase := 'downloading';
    END IF;
  END IF;

  IF COALESCE(v_run.workflow_status, '') = 'completed' AND v_output_url IS NULL AND v_output_file_path IS NULL THEN
    IF (v_execute_request_id IS NOT NULL AND NOT v_execute_async_completed)
       OR (v_async_request_id IS NOT NULL AND NOT v_async_completed) THEN
      v_failure_reason := NULL;
    ELSIF NULLIF(v_execute_async_body->>'error', '') IS NOT NULL THEN
      v_failure_reason := format('print_async_error: %s', v_execute_async_body->>'error');
    ELSIF NULLIF(v_async_body->>'error', '') IS NOT NULL THEN
      v_failure_reason := format('bundle_async_error: %s', v_async_body->>'error');
    ELSE
      v_failure_reason := 'workflow completed without output URL';
    END IF;
  END IF;

  v_function_total_raw := COALESCE(
    NULLIF(v_context #>> '{label_print,execute_response,timings,total_ms}', ''),
    NULLIF(v_execute_result #>> '{timings,total_ms}', ''),
    NULLIF(v_step_result #>> '{execute,timings,total_ms}', ''),
    NULLIF(v_step_result #>> '{timings,total_ms}', ''),
    NULLIF(v_step_result #>> '{bundle,timings,total_ms}', ''),
    NULLIF(v_execute_async_body #>> '{timings,total_ms}', ''),
    NULLIF(v_execute_async_body #>> '{bundle,timings,total_ms}', ''),
    NULLIF(v_context #>> '{label_print,bundle_response,timings,total_ms}', ''),
    NULLIF(v_metadata #>> '{label_print,bundle_response,timings,total_ms}', ''),
    NULLIF(v_async_body #>> '{timings,total_ms}', ''),
    NULLIF(v_async_body #>> '{bundle,timings,total_ms}', '')
  );
  BEGIN
    IF NULLIF(v_function_total_raw, '') IS NOT NULL THEN
      v_function_total_ms := v_function_total_raw::NUMERIC;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    v_function_total_ms := NULL;
  END;
  IF v_function_total_ms IS NULL THEN
    v_function_total_ms := COALESCE(v_stage_execute_ms, v_stage_bundle_ms, v_stage_bundle_wait_ms);
  END IF;

  v_artifact_persisted := (
    v_output_url IS NOT NULL
    OR v_output_file_path IS NOT NULL
    OR COALESCE(
      NULLIF(v_bundle_response->>'file_path', ''),
      NULLIF(v_bundle_response->>'file_url', ''),
      NULLIF(v_bundle_response->>'signed_url', ''),
      NULLIF(v_execute_result #>> '{bundle,file_path}', ''),
      NULLIF(v_execute_result #>> '{bundle,file_url}', ''),
      NULLIF(v_execute_result #>> '{bundle,signed_url}', ''),
      NULLIF(v_execute_async_body #>> '{bundle,file_path}', ''),
      NULLIF(v_execute_async_body #>> '{bundle,file_url}', ''),
      NULLIF(v_execute_async_body #>> '{bundle,signed_url}', '')
    ) IS NOT NULL
  );
  v_job_completion_pending := (
    v_artifact_persisted
    AND v_fresh_generation_required
    AND COALESCE(v_pending_count, 0) > 0
  );

  IF v_stage_execute_ms IS NOT NULL THEN
    v_timing_source := 'stage_execute_ms';
  ELSIF NULLIF(v_function_total_raw, '') IS NOT NULL THEN
    v_timing_source := 'function_total_ms';
  ELSIF v_stage_bundle_wait_ms IS NOT NULL THEN
    v_timing_source := 'stage_bundle_wait_ms';
  ELSIF v_stage_bundle_ms IS NOT NULL THEN
    v_timing_source := 'stage_bundle_ms';
  ELSE
    v_timing_source := 'missing';
  END IF;

  -- Definitive failure overrides residual downloadable bytes, not factual persistence.
  IF COALESCE(v_run.workflow_status, '') IN ('failed', 'cancelled') THEN
    v_terminal := TRUE;
    v_phase := 'failed';
    v_output_url := NULL;
    v_output_file_path := NULL;
    v_output_source := NULL;
    v_output_needs_signing := FALSE;
  END IF;

  v_ready_source := v_output_source;

  RETURN jsonb_strip_nulls(
    jsonb_build_object(
      'workflow_run_id', v_run.id,
      'organization_id', v_run_org_id,
      'workflow_status', v_run.workflow_status,
      'current_operation', v_run.current_operation,
      'phase', v_phase,
      'output_url', v_output_url,
      'output_file_path', v_output_file_path,
      'output_bucket', v_output_bucket,
      'output_needs_signing', v_output_needs_signing,
      'output_source', v_output_source,
      'ready_source', v_ready_source,
      'artifact_persisted', v_artifact_persisted,
      'job_completion_pending', v_job_completion_pending,
      'timing_source', v_timing_source,
      'output_ready', v_output_url IS NOT NULL OR v_output_file_path IS NOT NULL,
      'terminal', v_terminal,
      'failure_reason', v_failure_reason,
      'pending_count', v_pending_count,
      'ready_count', v_ready_count,
      'fresh_expected_count', v_fresh_expected_count,
      'fresh_ready_count', v_fresh_ready_count,
      'fresh_failed_count', v_fresh_failed_count,
      'fresh_bundle_requested_count', v_bundle_requested_count,
      'fresh_bundle_bundled_count', v_bundle_bundled_count,
      'fresh_bundle_request_label_count', v_bundle_request_label_count
    ) || jsonb_build_object(
      'fresh_request_scope_key', CASE WHEN v_fresh_scope_step_id IS NOT NULL THEN v_fresh_scope_step_id::text ELSE NULL END,
      'fresh_only_resolved', v_fresh_only_resolved,
      'print_async_request_id', v_execute_request_id,
      'print_async_completed', v_execute_async_completed,
      'print_mode', v_print_mode,
      'artifact_kind', v_artifact_kind,
      'bundle_async_request_id', v_async_request_id,
      'bundle_async_completed', v_async_completed,
      'function_total_ms', v_function_total_ms,
      'stage_prepare_ms', v_stage_prepare_ms,
      'stage_execute_ms', v_stage_execute_ms,
      'stage_enqueue_ms', v_stage_enqueue_ms,
      'stage_render_ms', v_stage_render_ms,
      'stage_bundle_ms', v_stage_bundle_ms,
      'stage_complete_ms', v_stage_complete_ms,
      'stage_render_wait_ms', v_stage_render_wait_ms,
      'stage_bundle_wait_ms', v_stage_bundle_wait_ms,
      'stage_finalize_ms', v_stage_finalize_ms,
      'status_checked_at', v_status_checked_at,
      'poll_progress_managed', CASE WHEN v_poll_progress_managed THEN TRUE ELSE NULL END,
      'poll_progress_attempted', CASE WHEN v_poll_progress_attempted THEN TRUE ELSE NULL END,
      'poll_progress_status', v_poll_progress_status,
      'poll_progress_error', v_poll_progress_error
    ) || jsonb_build_object(
      'print_async_progress_attempted', CASE WHEN v_execute_progress_attempted THEN TRUE ELSE NULL END,
      'print_async_progress_status', v_execute_progress_status,
      'print_async_progress_error', v_execute_progress_error,
      'async_progress_attempted', CASE WHEN v_bundle_progress_attempted THEN TRUE ELSE NULL END,
      'async_progress_status', v_bundle_progress_status,
      'async_progress_error', v_bundle_progress_error
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.ui_get_workflow_run_output_status_v1(uuid, text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_get_workflow_run_output_status_v1(uuid, text[]) TO authenticated, service_role;

COMMIT;
