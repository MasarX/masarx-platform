-- A workflow run keeps its organization, and its steps load a record only from that organization.
-- This extends the rule of 20261226151300 from the start of a run to its steps. These functions let the result of a step
-- name the organization, looked up a record without an organization filter, or took the organization from the payload:
--
--   * progress_workflow_run_base fails a run when the result of a step, or the label state, names another organization.
--     A run without an organization belongs to that of its template, or else of its client, and a step can name only that;
--   * resolve_shipment_target_v1, which the shipment steps share, finds only shipments of the run's organization;
--     without an organization it finds none, and every function that starts a run sets one;
--   * task_completion_effects acts only on a task of the run's organization;
--   * task_enqueue_dynamic refuses a task for another organization, as task_enqueue already does;
--   * recipient_notification_dynamic writes only to a recipient of the run's organization;
--   * resolve_workflow_context_org_id, which gives them that organization, returns the organization of a client, sender
--     or source template. It returned the scope id of the template.
--
-- Bodies start from the live definitions. No signature, data or grant changes, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';


CREATE OR REPLACE FUNCTION public.progress_workflow_run_base(p_workflow_run_id uuid, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_run workflow_runs%ROWTYPE;
    v_step workflow_run_steps%ROWTYPE;
    v_template_step workflow_template_steps%ROWTYPE;
    v_handler operation_handlers%ROWTYPE;
    v_handler_key TEXT;
    v_response_json JSONB;
    v_step_status TEXT;
    v_now TIMESTAMPTZ := clock_timestamp();
    v_error TEXT;
    v_context JSONB;
    v_duration_ms INT;
    v_next_run_at TIMESTAMPTZ;
    v_retry_attempt INT;
    v_operation_result JSONB;
    v_proc REGPROCEDURE;
    v_decision_payload JSONB;
    v_decision_id UUID;
    v_context_patch JSONB;
    v_skip_handler_key TEXT;
    v_skip_handler_version TEXT;
    v_policy_ctx JSONB;
    v_defaults JSONB;
    v_inline_dispatch BOOLEAN := FALSE;
    v_inline_error TEXT := NULL;
    v_run_org TEXT;
    v_has_explicit_input BOOLEAN := COALESCE(p_operation_result, '{}'::jsonb) <> '{}'::jsonb;
BEGIN
    SELECT *
    INTO v_run
    FROM workflow_runs
    WHERE id = p_workflow_run_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'progress_workflow_run: workflow % not found', p_workflow_run_id;
    END IF;
    PERFORM set_config('app.workflow_run_id', p_workflow_run_id::text, true);
    PERFORM set_config('app.workflow_run_step_id', '', true);

    IF v_run.workflow_status IN ('completed', 'failed', 'cancelled') THEN
        RETURN jsonb_build_object(
            'workflow_run_id', p_workflow_run_id,
            'status', v_run.workflow_status
        );
    END IF;

    -- Sequence gate: only the earliest pending step is eligible to execute.
    SELECT *
    INTO v_step
    FROM workflow_run_steps
    WHERE workflow_run_id = p_workflow_run_id
      AND step_status = 'pending'
    ORDER BY sequence_order
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        UPDATE workflow_runs
        SET workflow_status = 'completed',
            current_step_id = NULL,
            completed_at = COALESCE(completed_at, v_now),
            updated_at = v_now
        WHERE id = p_workflow_run_id;

        RETURN jsonb_build_object(
            'workflow_run_id', p_workflow_run_id,
            'status', 'completed'
        );
    END IF;

    -- Scheduling gate applies only to passive polling. Explicit input is treated as
    -- an interactive wake-up for the first pending step and can bypass run_at.
    IF COALESCE(v_step.run_at, v_now) > v_now AND NOT v_has_explicit_input THEN
        RETURN jsonb_build_object(
            'workflow_run_id', p_workflow_run_id,
            'status', 'waiting',
            'next_run_at', v_step.run_at
        );
    END IF;

    PERFORM set_config('app.workflow_run_step_id', v_step.id::text, true);

    SELECT *
    INTO v_template_step
    FROM workflow_template_steps
    WHERE id = v_step.workflow_template_step_id;

    -- Skip disabled template steps (row-driven control).
    IF COALESCE(v_template_step.enabled, TRUE) IS FALSE THEN
        UPDATE workflow_runs
        SET workflow_status = 'in_progress',
            current_step_id = v_step.workflow_template_step_id,
            started_at = COALESCE(started_at, v_now),
            updated_at = v_now
        WHERE id = p_workflow_run_id;

        v_skip_handler_key := COALESCE(NULLIF(v_step.handler_key, ''), NULLIF(v_template_step.handler_key, ''), 'disabled_step');
        v_skip_handler_version := COALESCE(NULLIF(v_step.handler_version, ''), NULLIF(v_template_step.handler_version, ''), NULL);

        v_operation_result := public.jsonb_deep_merge(
          COALESCE(v_step.operation_result, '{}'::jsonb),
          jsonb_strip_nulls(jsonb_build_object(
            'status', 'skipped',
            'reason', 'template_step_disabled',
            'workflow_template_step_id', v_step.workflow_template_step_id,
            'operation_name', v_template_step.operation_name
          ))
        );

        UPDATE workflow_run_steps
        SET step_status = 'completed',
            operation_started_at = COALESCE(operation_started_at, v_now),
            operation_completed_at = v_now,
            duration_ms = COALESCE(duration_ms, 0),
            operation_result = v_operation_result,
            last_error = NULL,
            updated_at = v_now
        WHERE id = v_step.id;

        v_decision_payload := jsonb_build_object(
            'status', 'completed',
            'handler_key', v_skip_handler_key,
            'handler_version', v_skip_handler_version,
            'operation_result', v_operation_result,
            'response', jsonb_build_object('status', 'completed', 'skipped', TRUE, 'reason', 'template_step_disabled'),
            'workflow_run_step_id', v_step.id
        );
        v_decision_id := record_workflow_decision(p_workflow_run_id, v_step.id, v_decision_payload);
        UPDATE workflow_run_steps
        SET decision_log_id = v_decision_id,
            updated_at = v_now
        WHERE id = v_step.id;

        IF NOT EXISTS (
          SELECT 1
          FROM workflow_run_steps
          WHERE workflow_run_id = p_workflow_run_id
            AND step_status = 'pending'
        ) THEN
          UPDATE workflow_runs
          SET workflow_status = 'completed',
              current_step_id = NULL,
              completed_at = COALESCE(completed_at, v_now),
              updated_at = v_now
          WHERE id = p_workflow_run_id;
        END IF;

        RETURN jsonb_build_object(
          'workflow_run_id', p_workflow_run_id,
          'step_id', v_step.id,
          'status', 'completed',
          'skipped', TRUE
        );
    END IF;

    -- A run belongs to the organization that started it, or else to that of its template, or of its client.
    v_run_org := lower(COALESCE(NULLIF(v_run.context->>'organization_id', ''), (
        SELECT public.resolve_organization_id_for_scope_v1(wt.scope_type, wt.scope_id)::text
        FROM workflow_templates wt WHERE wt.id = v_run.workflow_template_id),
        public.resolve_workflow_context_org_id(v_run.context, NULL)::text));
    -- Label steps keep a copy of it.
    IF lower(NULLIF(v_run.context#>>'{label_print,organization_id}', '')) <> v_run_org THEN
        RAISE EXCEPTION 'workflow_run_organization_mismatch' USING ERRCODE = '42501';
    END IF;

    v_handler_key := COALESCE(
        NULLIF(v_step.handler_key, ''),
        NULLIF(v_template_step.handler_key, ''),
        CASE
            WHEN v_template_step.operation_settings_category = 'operation_template' THEN 'outbound_http'
            ELSE NULL
        END
    );

    IF v_handler_key IS NULL THEN
        RAISE EXCEPTION 'progress_workflow_run: handler_key unresolved for step %', v_step.id;
    END IF;

    SELECT *
    INTO v_handler
    FROM operation_handlers
    WHERE handler_key = v_handler_key
      AND is_active = TRUE
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'progress_workflow_run: handler % not registered or inactive', v_handler_key;
    END IF;

    v_proc := to_regprocedure(format('%I.%I%s', v_handler.handler_schema, v_handler.handler_name, v_handler.handler_signature));
    IF v_proc IS NULL THEN
        RAISE EXCEPTION 'progress_workflow_run: handler function %I.%I%s missing',
            v_handler.handler_schema,
            v_handler.handler_name,
            v_handler.handler_signature;
    END IF;

    UPDATE workflow_runs
    SET workflow_status = 'in_progress',
        current_step_id = v_step.workflow_template_step_id,
        started_at = COALESCE(started_at, v_now),
        updated_at = v_now
    WHERE id = p_workflow_run_id;

    UPDATE workflow_run_steps
    SET step_status = 'in_progress',
        operation_started_at = v_now,
        handler_key = v_handler_key,
        handler_version = v_handler.handler_version,
        updated_at = v_now
    WHERE id = v_step.id;

    v_step.step_status := 'in_progress';
    v_step.handler_key := v_handler_key;
    v_step.handler_version := v_handler.handler_version;
    v_step.operation_started_at := v_now;

    PERFORM set_config('masarx.workflow_engine', '1', true);
    PERFORM set_config('masarx.workflow_run_step_id', v_step.id::text, true);

    BEGIN
        EXECUTE format(
            'SELECT to_jsonb(%I.%I($1,$2,$3))',
            v_handler.handler_schema,
            v_handler.handler_name
        )
        INTO v_response_json
        USING v_step, v_run, p_operation_result;
    EXCEPTION
        WHEN OTHERS THEN
            PERFORM set_config('masarx.workflow_run_step_id', '', true);
            PERFORM set_config('masarx.workflow_engine', '', true);
            RAISE;
    END;

    PERFORM set_config('masarx.workflow_run_step_id', '', true);
    PERFORM set_config('masarx.workflow_engine', '', true);

    v_context_patch := (v_response_json->'context_patch')::jsonb;

    IF v_response_json->>'status' IS NULL OR btrim(v_response_json->>'status') = '' THEN
        RAISE EXCEPTION 'progress_workflow_run: handler % returned NULL status', v_handler_key;
    END IF;

    v_step_status := lower(btrim(v_response_json->>'status'));
    v_step_status := translate(v_step_status, E'"()', '');
    IF v_step_status = '' THEN
        RAISE EXCEPTION 'progress_workflow_run: handler % returned NULL status', v_handler_key;
    END IF;
    IF v_step_status LIKE 'pending%' THEN
        v_step_status := 'pending';
    ELSIF v_step_status LIKE 'in_progress%' THEN
        v_step_status := 'in_progress';
    ELSIF v_step_status LIKE 'completed%' THEN
        v_step_status := 'completed';
    ELSIF v_step_status LIKE 'failed%' THEN
        v_step_status := 'failed';
    ELSE
        RAISE EXCEPTION 'progress_workflow_run: handler % returned invalid status %', v_handler_key, v_response_json->>'status';
    END IF;

    v_operation_result := COALESCE((v_response_json->'operation_result')::jsonb, p_operation_result);
    v_retry_attempt := COALESCE(
        (v_response_json->>'retry_attempt')::INT,
        LEAST(v_step.retry_attempt + 1, v_step.max_retries)
    );
    v_next_run_at := (v_response_json->>'next_run_at')::TIMESTAMPTZ;

    IF v_context_patch IS NOT NULL
       AND jsonb_typeof(v_context_patch) = 'object' THEN

        v_context := public.jsonb_deep_merge(COALESCE(v_run.context, '{}'::jsonb), v_context_patch);
        -- The settings of a step decide its result, so a result never moves the run to another organization.
        IF lower(NULLIF(v_context->>'organization_id', '')) IS DISTINCT FROM lower(NULLIF(v_run.context->>'organization_id', ''))
           AND lower(NULLIF(v_context->>'organization_id', '')) IS DISTINCT FROM v_run_org THEN
            RAISE EXCEPTION 'workflow_run_organization_mismatch' USING ERRCODE = '42501';
        END IF;
        v_context := jsonb_set(
            v_context,
            '{workflow,context_patch}',
            jsonb_strip_nulls(
                public.jsonb_deep_merge(
                    COALESCE(COALESCE(v_run.context, '{}'::jsonb)->'workflow'->'context_patch', '{}'::jsonb),
                    v_context_patch
                )
            ),
            TRUE
        );
    ELSE
        v_context := COALESCE(v_run.context, '{}'::jsonb);
    END IF;

    IF v_step_status = 'completed' THEN
        v_duration_ms := GREATEST(0, (extract(epoch FROM now() - COALESCE(v_step.operation_started_at, v_now)) * 1000)::INT);
        UPDATE workflow_run_steps
        SET step_status = 'completed',
            operation_completed_at = now(),
            duration_ms = COALESCE(duration_ms, v_duration_ms),
            operation_result = v_operation_result,
            last_error = NULL,
            updated_at = now()
        WHERE id = v_step.id;
    ELSIF v_step_status = 'pending' THEN
        UPDATE workflow_run_steps
        SET step_status = 'pending',
            operation_started_at = NULL,
            operation_completed_at = NULL,
            run_at = COALESCE(v_next_run_at, now()),
            retry_attempt = v_retry_attempt,
            max_retries = COALESCE((v_response_json->>'max_retries')::INT, max_retries),
            last_error = NULL,
            operation_result = v_operation_result,
            updated_at = now()
        WHERE id = v_step.id;
    ELSIF v_step_status = 'in_progress' THEN
        UPDATE workflow_run_steps
        SET operation_result = COALESCE(v_operation_result, workflow_run_steps.operation_result),
            last_error = NULL,
            updated_at = now()
        WHERE id = v_step.id;

        IF v_handler_key = 'outbound_http' THEN
            UPDATE workflow_run_steps wrs
            SET operation_result = sub.payload
            FROM (
                SELECT jsonb_build_object(
                           'outbound_call_id', oc.id,
                           'headers', oc.headers,
                           'body', oc.body
                       ) AS payload
                FROM outbound_calls oc
                WHERE oc.workflow_run_step_id = v_step.id
                ORDER BY oc.created_at DESC
                LIMIT 1
            ) sub
            WHERE wrs.id = v_step.id;
        END IF;
    ELSE
        UPDATE workflow_run_steps
        SET step_status = 'failed',
            operation_completed_at = now(),
            last_error = COALESCE(v_response_json->>'last_error', 'handler_failure'),
            operation_result = v_operation_result,
            updated_at = now()
        WHERE id = v_step.id;
    END IF;

    IF v_step_status = 'in_progress' AND v_handler_key = 'outbound_http' THEN
        v_policy_ctx := COALESCE(v_run.context, '{}'::jsonb);
        SELECT value
          INTO v_defaults
          FROM public.resolve_settings_row_from_context('workflow_defaults', v_policy_ctx)
         LIMIT 1;
        IF v_defaults IS NULL THEN
            v_defaults := public.resolve_settings('workflow_defaults', 'global', NULL);
        END IF;
        BEGIN
            v_inline_dispatch := NULLIF(v_defaults->>'inline_outbound_dispatch', '')::BOOLEAN;
        EXCEPTION
            WHEN others THEN
                v_inline_dispatch := NULL;
        END;
        IF v_inline_dispatch IS NULL THEN
            v_inline_dispatch := FALSE;
        END IF;

        IF v_inline_dispatch THEN
            PERFORM set_config('app.force_worker', 'outbound_worker', true);
            BEGIN
                PERFORM public.run_outbound_worker();
            EXCEPTION
                WHEN OTHERS THEN
                    v_inline_error := SQLERRM;
            END;
            PERFORM set_config('app.force_worker', '', true);

            IF v_inline_error IS NOT NULL THEN
                v_decision_payload := jsonb_build_object(
                    'status', 'inline_dispatch_failed',
                    'decision_point', 'workflow_inline_dispatch',
                    'decision_reason', v_inline_error,
                    'handler_key', v_handler_key,
                    'workflow_run_step_id', v_step.id
                );
                BEGIN
                    PERFORM record_workflow_decision(p_workflow_run_id, v_step.id, v_decision_payload);
                EXCEPTION
                    WHEN OTHERS THEN
                        NULL;
                END;
            END IF;
        END IF;
    END IF;

    IF v_step_status = 'failed' THEN
        UPDATE workflow_runs
        SET workflow_status = 'failed',
            failure_reason = COALESCE(v_response_json->>'last_error', 'handler_failure'),
            last_error = jsonb_build_object('error', COALESCE(v_response_json->>'last_error', 'handler_failure')),
            context = v_context,
            updated_at = now()
        WHERE id = p_workflow_run_id;

        v_decision_payload := jsonb_build_object(
            'status', v_step_status,
            'handler_key', v_handler_key,
            'handler_version', v_handler.handler_version,
            'operation_result', v_operation_result,
            'response', v_response_json,
            'workflow_run_step_id', v_step.id
        );
        v_decision_id := record_workflow_decision(p_workflow_run_id, v_step.id, v_decision_payload);
        UPDATE workflow_run_steps
        SET decision_log_id = v_decision_id,
            updated_at = now()
        WHERE id = v_step.id;

        RETURN jsonb_build_object(
            'workflow_run_id', p_workflow_run_id,
            'status', 'failed',
            'handler_key', v_handler_key,
            'error', COALESCE(v_response_json->>'last_error', 'handler_failure')
        );
    END IF;

    IF v_response_json->>'workflow_status' IS NOT NULL THEN
        IF v_response_json->>'workflow_status' = 'completed' THEN
            UPDATE workflow_runs
            SET workflow_status = 'completed',
                current_step_id = NULL,
                completed_at = COALESCE(completed_at, now()),
                context = v_context,
                updated_at = now()
            WHERE id = p_workflow_run_id;
        ELSE
            UPDATE workflow_runs
            SET workflow_status = v_response_json->>'workflow_status',
                context = v_context,
                updated_at = now()
            WHERE id = p_workflow_run_id;
        END IF;
    ELSE
        UPDATE workflow_runs
        SET context = v_context,
            updated_at = now()
        WHERE id = p_workflow_run_id;
    END IF;

    v_decision_payload := jsonb_build_object(
        'status', v_step_status,
        'handler_key', v_handler_key,
        'handler_version', v_handler.handler_version,
        'operation_result', v_operation_result,
        'response', v_response_json,
        'workflow_run_step_id', v_step.id
    );
    v_decision_id := record_workflow_decision(p_workflow_run_id, v_step.id, v_decision_payload);

    UPDATE workflow_run_steps
    SET decision_log_id = v_decision_id,
        updated_at = now()
    WHERE id = v_step.id;

    RETURN jsonb_build_object(
        'workflow_run_id', p_workflow_run_id,
        'step_id', v_step.id,
        'status', v_step_status,
        'handler_key', v_handler_key,
        'next_run_at', v_next_run_at
    );
EXCEPTION
    WHEN OTHERS THEN
        v_error := SQLERRM;

        IF v_step.id IS NOT NULL THEN
            UPDATE workflow_run_steps
            SET step_status = 'failed',
                last_error = v_error,
                updated_at = now()
            WHERE id = v_step.id;
        END IF;

        UPDATE workflow_runs
        SET workflow_status = 'failed',
            failure_reason = v_error,
            last_error = jsonb_build_object('error', v_error),
            updated_at = now()
        WHERE id = p_workflow_run_id;

        RETURN jsonb_build_object(
            'workflow_run_id', p_workflow_run_id,
            'status', 'failed',
            'error', v_error
        );

END;
$function$;

CREATE OR REPLACE FUNCTION public.resolve_workflow_context_org_id(p_context jsonb, p_workflow_template_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org UUID;
  v_client UUID;
BEGIN
  BEGIN
    v_org := NULLIF(p_context->>'organization_id', '')::UUID;
  EXCEPTION
    WHEN others THEN
      v_org := NULL;
  END;

  IF v_org IS NULL THEN
    BEGIN
      v_client := NULLIF(p_context->>'client_id', '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_client := NULL;
    END;

    IF v_client IS NOT NULL THEN
      SELECT organization_id
        INTO v_org
        FROM public.clients
       WHERE id = v_client;
    END IF;
  END IF;

  IF v_org IS NULL AND p_workflow_template_id IS NOT NULL THEN
    SELECT public.resolve_organization_id_for_scope_v1(wt.scope_type, wt.scope_id)
      INTO v_org
      FROM public.workflow_templates wt
     WHERE wt.id = p_workflow_template_id
       AND wt.scope_id IS NOT NULL
     LIMIT 1;
  END IF;

  RETURN v_org;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_task_enqueue_dynamic_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_meta JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_payload_path TEXT := COALESCE(
    NULLIF(btrim(COALESCE(v_meta->>'task_path', '')), ''),
    '$.context.binding_payload.task'
  );
  v_context_key TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'context_key', '')), ''), 'task');
  v_task_json JSONB := NULL;
  v_task_context JSONB := '{}'::jsonb;
  v_org_id UUID := NULL;
  v_resource_type TEXT := NULL;
  v_resource_id UUID := NULL;
  v_task_type_key TEXT := NULL;
  v_queue_key TEXT := NULL;
  v_priority INT := NULL;
  v_sla_minutes INT := NULL;
  v_idempotency_key TEXT := NULL;
  v_actor_system TEXT := NULL;
  v_task_metadata JSONB := '{}'::jsonb;
  v_created RECORD;
  v_resp public.workflow_handler_response;
BEGIN
  v_task_json := public.safe_jsonpath_query_first(
    jsonb_build_object(
      'context', v_ctx,
      'operation_result', COALESCE(p_operation_result, '{}'::jsonb)
    ),
    v_payload_path
  );

  IF v_task_json IS NULL OR jsonb_typeof(v_task_json) <> 'object' THEN
    RAISE EXCEPTION 'task_enqueue_dynamic: missing object at % (workflow_run_id=% step_id=%)', v_payload_path, p_run.id, p_step.id;
  END IF;

  v_task_type_key := lower(NULLIF(btrim(COALESCE(v_task_json->>'task_type_key', '')), ''));
  IF v_task_type_key IS NULL THEN
    RAISE EXCEPTION 'task_enqueue_dynamic: task_type_key missing (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;

  BEGIN v_org_id := NULLIF(COALESCE(v_task_json->>'organization_id', v_ctx->>'organization_id'), '')::UUID; EXCEPTION WHEN others THEN v_org_id := NULL; END;
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'task_enqueue_dynamic: organization_id missing (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;
  IF v_org_id IS DISTINCT FROM public.resolve_workflow_context_org_id(v_ctx, p_run.workflow_template_id) THEN
    RAISE EXCEPTION 'task_enqueue_dynamic: task organization is outside the workflow run scope'
      USING ERRCODE = '42501';
  END IF;

  v_task_context := COALESCE(v_task_json->'context', '{}'::jsonb);
  IF jsonb_typeof(v_task_context) <> 'object' THEN
    v_task_context := '{}'::jsonb;
  END IF;
  v_task_context := public.jsonb_deep_merge(
    v_task_context,
    jsonb_build_object('organization_id', v_org_id)
  );

  v_resource_type := NULLIF(lower(btrim(COALESCE(v_task_json->>'resource_type', ''))), '');
  BEGIN v_resource_id := NULLIF(btrim(COALESCE(v_task_json->>'resource_id', '')), '')::UUID; EXCEPTION WHEN others THEN v_resource_id := NULL; END;
  v_queue_key := NULLIF(btrim(COALESCE(v_task_json->>'queue_key', '')), '');
  BEGIN v_priority := NULLIF(btrim(COALESCE(v_task_json->>'priority', '')), '')::INT; EXCEPTION WHEN others THEN v_priority := NULL; END;
  BEGIN v_sla_minutes := NULLIF(btrim(COALESCE(v_task_json->>'sla_minutes', '')), '')::INT; EXCEPTION WHEN others THEN v_sla_minutes := NULL; END;
  v_idempotency_key := COALESCE(
    NULLIF(btrim(COALESCE(v_task_json->>'idempotency_key', '')), ''),
    format('workflow_binding:%s:%s', p_run.id, p_step.id)
  );
  v_actor_system := COALESCE(
    NULLIF(btrim(COALESCE(v_task_json->>'actor_system', '')), ''),
    NULLIF(btrim(COALESCE(v_ctx #>> ARRAY['actor', 'system'], '')), ''),
    'workflow_binding'
  );
  v_task_metadata := COALESCE(v_task_json->'metadata', '{}'::jsonb);
  IF jsonb_typeof(v_task_metadata) <> 'object' THEN
    v_task_metadata := '{}'::jsonb;
  END IF;
  v_task_metadata := public.jsonb_deep_merge(
    v_task_metadata,
    jsonb_strip_nulls(
      jsonb_build_object(
        'parent_workflow_run_id', p_run.id,
        'parent_workflow_step_id', p_step.id,
        'binding', v_ctx->'binding'
      )
    )
  );

  SELECT *
    INTO v_created
    FROM public.create_task_system_v1(
      jsonb_strip_nulls(
        jsonb_build_object(
          'task_type_key', v_task_type_key,
          'context', v_task_context,
          'resource_type', v_resource_type,
          'resource_id', v_resource_id,
          'queue_key', v_queue_key,
          'priority', v_priority,
          'sla_minutes', v_sla_minutes,
          'idempotency_key', v_idempotency_key,
          'metadata', v_task_metadata,
          'actor_system', v_actor_system
        )
      )
    )
   LIMIT 1;

  IF v_created.task_id IS NULL THEN
    RAISE EXCEPTION 'task_enqueue_dynamic: create_task_system_v1 returned NULL task_id (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;

  v_resp.status := 'completed';
  v_resp.operation_result := jsonb_strip_nulls(
    jsonb_build_object(
      'task_id', v_created.task_id,
      'task_event_id', v_created.task_event_id,
      'workflow_run_id', v_created.workflow_run_id,
      'task_type_key', v_task_type_key,
      'resource_type', v_resource_type,
      'resource_id', v_resource_id
    )
  );
  v_resp.context_patch := jsonb_build_object(v_context_key, v_resp.operation_result);
  RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.resolve_shipment_target_v1(p_context jsonb)
 RETURNS TABLE(shipment_id uuid, organization_id uuid, client_id uuid, sender_id uuid, tracking_number text, status text, destination_address_id uuid, recipient_id uuid, created_at timestamp with time zone)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_context JSONB := COALESCE(p_context, '{}'::jsonb);
  v_payload JSONB := workflow_handlers.resolve_input_payload_v1(v_context);
  v_shipment_id UUID := NULL;
  v_org_id UUID := NULL;
  v_client_id UUID := NULL;
  v_tracking TEXT := NULL;
  v_client_reference TEXT := NULL;
  v_carrier_reference TEXT := NULL;
BEGIN
  BEGIN
    v_shipment_id := COALESCE(
      NULLIF(v_context->>'shipment_id', '')::UUID,
      NULLIF(v_context#>>'{shipment,id}', '')::UUID,
      NULLIF(v_context->>'planned_shipment_id', '')::UUID,
      NULLIF(v_context#>>'{shipment,shipment_id}', '')::UUID,
      NULLIF(v_payload->>'shipment_id', '')::UUID,
      NULLIF(v_payload#>>'{shipment,id}', '')::UUID,
      NULLIF(v_payload#>>'{resource,id}', '')::UUID
    );
  EXCEPTION
    WHEN others THEN
      v_shipment_id := NULL;
  END;

  BEGIN
    v_org_id := COALESCE(
      NULLIF(v_context->>'organization_id', '')::UUID,
      NULLIF(v_payload->>'organization_id', '')::UUID,
      NULLIF(v_payload#>>'{shipment,organization_id}', '')::UUID
    );
  EXCEPTION
    WHEN others THEN
      v_org_id := NULL;
  END;

  BEGIN
    v_client_id := COALESCE(
      NULLIF(v_context->>'client_id', '')::UUID,
      NULLIF(v_context#>>'{shipment,client_id}', '')::UUID,
      NULLIF(v_payload->>'client_id', '')::UUID,
      NULLIF(v_payload#>>'{shipment,client_id}', '')::UUID
    );
  EXCEPTION
    WHEN others THEN
      v_client_id := NULL;
  END;

  v_tracking := COALESCE(
    NULLIF(btrim(v_context->>'tracking_number'), ''),
    NULLIF(btrim(v_context#>>'{shipment,tracking_number}'), ''),
    NULLIF(btrim(v_payload->>'tracking_number'), ''),
    NULLIF(btrim(v_payload#>>'{shipment,tracking_number}'), ''),
    NULLIF(btrim(v_payload#>>'{resource,tracking_number}'), '')
  );
  v_client_reference := COALESCE(
    NULLIF(btrim(v_context->>'client_reference_number'), ''),
    NULLIF(btrim(v_context#>>'{shipment,client_reference_number}'), ''),
    NULLIF(btrim(v_payload->>'client_reference_number'), ''),
    NULLIF(btrim(v_payload#>>'{shipment,client_reference_number}'), '')
  );
  v_carrier_reference := COALESCE(
    NULLIF(btrim(v_context->>'carrier_reference_number'), ''),
    NULLIF(btrim(v_context#>>'{shipment,carrier_reference_number}'), ''),
    NULLIF(btrim(v_payload->>'carrier_reference_number'), ''),
    NULLIF(btrim(v_payload#>>'{shipment,carrier_reference_number}'), '')
  );

  IF v_shipment_id IS NOT NULL THEN
    RETURN QUERY
    SELECT s.id, s.organization_id, s.client_id, s.sender_id, s.tracking_number, s.status, s.destination_address_id, s.recipient_id, s.created_at
    FROM public.shipments s
    WHERE s.id = v_shipment_id
      AND s.organization_id = v_org_id
    LIMIT 1;
    IF FOUND THEN RETURN; END IF;
  END IF;

  IF v_client_id IS NOT NULL AND v_tracking IS NOT NULL THEN
    RETURN QUERY
    SELECT s.id, s.organization_id, s.client_id, s.sender_id, s.tracking_number, s.status, s.destination_address_id, s.recipient_id, s.created_at
    FROM public.shipments s
    WHERE s.client_id = v_client_id
      AND s.organization_id = v_org_id
      AND s.tracking_upper = upper(v_tracking)
    ORDER BY s.created_at DESC
    LIMIT 1;
    IF FOUND THEN RETURN; END IF;
  END IF;

  IF v_org_id IS NOT NULL AND v_tracking IS NOT NULL THEN
    RETURN QUERY
    SELECT s.id, s.organization_id, s.client_id, s.sender_id, s.tracking_number, s.status, s.destination_address_id, s.recipient_id, s.created_at
    FROM public.shipments s
    WHERE s.organization_id = v_org_id
      AND s.tracking_upper = upper(v_tracking)
    ORDER BY s.created_at DESC
    LIMIT 1;
    IF FOUND THEN RETURN; END IF;
  END IF;

  IF v_client_id IS NOT NULL AND v_client_reference IS NOT NULL THEN
    RETURN QUERY
    SELECT s.id, s.organization_id, s.client_id, s.sender_id, s.tracking_number, s.status, s.destination_address_id, s.recipient_id, s.created_at
    FROM public.shipments s
    JOIN public.find_shipment_by_client_reference_v1(v_client_id, v_client_reference) ref
      ON ref.shipment_id = s.id
    WHERE s.organization_id = v_org_id
    LIMIT 1;
    IF FOUND THEN RETURN; END IF;
  END IF;

  IF v_client_id IS NOT NULL AND v_carrier_reference IS NOT NULL THEN
    RETURN QUERY
    SELECT s.id, s.organization_id, s.client_id, s.sender_id, s.tracking_number, s.status, s.destination_address_id, s.recipient_id, s.created_at
    FROM public.shipments s
    JOIN public.shipment_reference_numbers srn
      ON srn.shipment_id = s.id
     AND srn.client_id = s.client_id
    WHERE s.client_id = v_client_id
      AND s.organization_id = v_org_id
      AND srn.reference_type = 'carrier_reference_number'
      AND srn.reference_value_upper = upper(v_carrier_reference)
    ORDER BY srn.created_at DESC
    LIMIT 1;
    IF FOUND THEN RETURN; END IF;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_task_completion_effects_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_meta JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_context_key TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'context_key', '')), ''), 'task_effects');

  v_payload JSONB := COALESCE(v_ctx->'payload', '{}'::jsonb);

  v_domain_event_id UUID := NULL;
  v_task_event_id UUID := NULL;
  v_task_id UUID := NULL;
  v_task_type_key TEXT := lower(NULLIF(btrim(COALESCE(v_payload->>'task_type_key', '')), ''));

  v_org_id UUID := NULL;
  v_client_id UUID := NULL;
  v_sender_id UUID := NULL;

  v_resource_type TEXT := lower(NULLIF(btrim(COALESCE(v_payload->>'resource_type', '')), ''));
  v_resource_id UUID := NULL;

  v_actor_user_id UUID := NULL;
  v_actor_system TEXT := NULLIF(btrim(COALESCE(v_payload->>'actor_system', '')), '');
  v_task_event_payload JSONB := COALESCE(v_payload->'task_event_payload', '{}'::jsonb);
  v_task_event_created_at TIMESTAMPTZ := NULL;

  v_task public.tasks%ROWTYPE;
  v_ship RECORD;

  v_policy_ctx JSONB := '{}'::jsonb;
  v_policy_row RECORD;
  v_policy JSONB := '{}'::jsonb;
  v_defaults JSONB := '{}'::jsonb;
  v_effect JSONB := '{}'::jsonb;

  v_settings_resolution_id UUID := NULL;

  v_new_status TEXT := NULL;
  v_action_type TEXT := NULL;
  v_action_category TEXT := NULL;
  v_auto_resort_on_completion BOOLEAN := FALSE;

  v_existing BOOLEAN := FALSE;
  v_action_id UUID := NULL;
  v_resort_result RECORD;
  v_resort_payload JSONB := NULL;

  v_resp public.workflow_handler_response;
BEGIN
  BEGIN v_domain_event_id := NULLIF(v_ctx->>'domain_event_id', '')::uuid; EXCEPTION WHEN others THEN v_domain_event_id := NULL; END;
  BEGIN v_task_event_id := NULLIF(v_payload->>'task_event_id', '')::uuid; EXCEPTION WHEN others THEN v_task_event_id := NULL; END;
  BEGIN v_task_id := NULLIF(v_payload->>'task_id', '')::uuid; EXCEPTION WHEN others THEN v_task_id := NULL; END;
  BEGIN v_resource_id := NULLIF(v_payload->>'resource_id', '')::uuid; EXCEPTION WHEN others THEN v_resource_id := NULL; END;
  BEGIN v_actor_user_id := NULLIF(v_payload->>'actor_user_id', '')::uuid; EXCEPTION WHEN others THEN v_actor_user_id := NULL; END;
  BEGIN v_task_event_created_at := NULLIF(v_payload->>'task_event_created_at', '')::timestamptz; EXCEPTION WHEN others THEN v_task_event_created_at := NULL; END;

  BEGIN v_org_id := NULLIF(v_payload->>'organization_id', '')::uuid; EXCEPTION WHEN others THEN v_org_id := NULL; END;
  BEGIN v_client_id := NULLIF(v_payload->>'client_id', '')::uuid; EXCEPTION WHEN others THEN v_client_id := NULL; END;
  BEGIN v_sender_id := NULLIF(v_payload->>'sender_id', '')::uuid; EXCEPTION WHEN others THEN v_sender_id := NULL; END;

  IF v_task_id IS NULL THEN
    RAISE EXCEPTION 'task_completion_effects: missing payload.task_id (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;

  SELECT * INTO v_task
  FROM public.tasks t
  WHERE t.id = v_task_id
  LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'task_completion_effects: task not found: %', v_task_id USING ERRCODE = '23503';
  END IF;

  -- The ids come from the payload of the run. The task must belong to the organization of the run.
  IF v_task.organization_id IS DISTINCT FROM public.resolve_workflow_context_org_id(COALESCE(p_run.context, '{}'::jsonb), p_run.workflow_template_id) THEN
    RAISE EXCEPTION 'task_completion_effects: task is outside the workflow run scope'
      USING ERRCODE = '42501';
  END IF;
  v_org_id := v_task.organization_id;
  v_client_id := COALESCE(v_client_id, v_task.client_id);
  v_sender_id := COALESCE(v_sender_id, v_task.sender_id);
  v_resource_type := COALESCE(v_resource_type, lower(NULLIF(btrim(COALESCE(v_task.resource_type, '')), '')));
  v_resource_id := COALESCE(v_resource_id, v_task.resource_id);

  IF jsonb_typeof(v_task_event_payload) IS DISTINCT FROM 'object' THEN
    v_task_event_payload := '{}'::jsonb;
  END IF;

  BEGIN
    v_auto_resort_on_completion := COALESCE(
      (v_task_event_payload->>'auto_resort_on_completion')::boolean,
      (v_task.metadata->>'auto_resort_on_completion')::boolean,
      FALSE
    );
  EXCEPTION
    WHEN others THEN
      v_auto_resort_on_completion := FALSE;
  END;

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'task_completion_effects: organization_id missing (task_id=%)', v_task_id;
  END IF;

  IF v_task_type_key IS NULL THEN
    SELECT tt.key INTO v_task_type_key
    FROM public.task_types tt
    WHERE tt.id = v_task.task_type_id
    LIMIT 1;
    v_task_type_key := lower(NULLIF(btrim(COALESCE(v_task_type_key, '')), ''));
  END IF;
  IF v_task_type_key IS NULL THEN
    RAISE EXCEPTION 'task_completion_effects: task_type_key missing (task_id=%)', v_task_id;
  END IF;

  v_policy_ctx := jsonb_strip_nulls(jsonb_build_object(
    'organization_id', v_org_id,
    'client_id', v_client_id,
    'sender_id', v_sender_id
  ));

  SELECT * INTO v_policy_row
  FROM public.resolve_settings_row_from_policy_context_v1('task_completion_effects_policy', v_policy_ctx)
  LIMIT 1;

  IF FOUND AND v_policy_row.value IS NOT NULL THEN
    v_policy := v_policy_row.value;
  END IF;

  IF v_policy_row.settings_id IS NOT NULL THEN
    v_settings_resolution_id := public.log_settings_resolution(
      p_organization_id := v_org_id,
      p_category := 'task_completion_effects_policy',
      p_winning_scope_type := v_policy_row.scope_type,
      p_winning_scope_id := v_policy_row.scope_id,
      p_winning_settings_id := v_policy_row.settings_id,
      p_winning_settings_version_id := v_policy_row.settings_version_id,
      p_winning_version := v_policy_row.version,
      p_scope_path := v_policy_row.scope_path,
      p_inputs := jsonb_strip_nulls(jsonb_build_object(
        'task_type_key', v_task_type_key,
        'resource_type', v_resource_type
      )),
      p_merge_notes := NULL
    );
  END IF;

  v_defaults := jsonb_strip_nulls(COALESCE(v_policy->'defaults', '{}'::jsonb));
  v_effect := COALESCE(v_policy#>ARRAY['task_type_map', v_task_type_key], '{}'::jsonb);
  IF jsonb_typeof(v_effect) IS DISTINCT FROM 'object' THEN
    v_effect := '{}'::jsonb;
  END IF;
  v_effect := jsonb_strip_nulls(v_effect);

  IF v_effect = '{}'::jsonb THEN
    PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'task',
      p_resource_type := 'task',
      p_resource_id := v_task_id,
      p_decision_point := 'completion_effects',
      p_decision_outcome := 'skipped',
      p_performed_by_system := 'task_completion_effects_v1',
      p_correlation_id := public.current_correlation_id(),
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'task_type_key', v_task_type_key,
        'resource_type', v_resource_type,
        'resource_id', v_resource_id,
        'task_event_id', v_task_event_id,
        'domain_event_id', v_domain_event_id
      )),
      p_decision_reason := 'no_effect_spec',
      p_settings_resolution_id := v_settings_resolution_id
    );

    v_resp.status := 'completed';
    v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'applied', FALSE,
      'reason', 'no_effect_spec'
    ));
    v_resp.context_patch := jsonb_build_object(
      v_context_key,
      jsonb_strip_nulls(jsonb_build_object(
        'applied', FALSE,
        'reason', 'no_effect_spec'
      ))
    );
    RETURN v_resp;
  END IF;

  v_new_status := lower(NULLIF(btrim(COALESCE(v_effect->>'shipment_status', '')), ''));
  v_action_type := lower(NULLIF(btrim(COALESCE(v_effect->>'action_type', v_defaults->>'action_type', '')), ''));
  v_action_category := lower(NULLIF(btrim(COALESCE(v_effect->>'action_category', v_defaults->>'action_category', '')), ''));

  IF v_resource_type IS DISTINCT FROM 'shipment' OR v_resource_id IS NULL THEN
    PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'task',
      p_resource_type := 'task',
      p_resource_id := v_task_id,
      p_decision_point := 'completion_effects',
      p_decision_outcome := 'skipped',
      p_performed_by_system := 'task_completion_effects_v1',
      p_correlation_id := public.current_correlation_id(),
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'task_type_key', v_task_type_key,
        'resource_type', v_resource_type,
        'resource_id', v_resource_id,
        'task_event_id', v_task_event_id,
        'domain_event_id', v_domain_event_id
      )),
      p_decision_reason := 'unsupported_resource',
      p_settings_resolution_id := v_settings_resolution_id
    );

    v_resp.status := 'completed';
    v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'applied', FALSE,
      'reason', 'unsupported_resource'
    ));
    v_resp.context_patch := jsonb_build_object(
      v_context_key,
      jsonb_strip_nulls(jsonb_build_object(
        'applied', FALSE,
        'reason', 'unsupported_resource'
      ))
    );
    RETURN v_resp;
  END IF;

  IF v_action_type IS NULL OR v_action_category IS NULL THEN
    RAISE EXCEPTION 'task_completion_effects: missing action_type/action_category for task_type_key=%', v_task_type_key
      USING ERRCODE = '23514';
  END IF;

  IF v_client_id IS NOT NULL THEN
    SELECT s.id AS shipment_id,
           s.client_id,
           s.organization_id,
           s.status AS shipment_status
      INTO v_ship
      FROM public.shipments s
     WHERE s.id = v_resource_id
       AND s.client_id = v_client_id
     LIMIT 1;
  ELSE
    SELECT s.id AS shipment_id,
           s.client_id,
           s.organization_id,
           s.status AS shipment_status
      INTO v_ship
      FROM public.shipments s
     WHERE s.id = v_resource_id
     LIMIT 1;
  END IF;

  IF v_ship.shipment_id IS NULL THEN
    RAISE EXCEPTION 'task_completion_effects: shipment not found: %', v_resource_id USING ERRCODE = '23503';
  END IF;

  IF v_ship.organization_id IS DISTINCT FROM v_org_id THEN
    RAISE EXCEPTION 'task_completion_effects: shipment org mismatch (shipment org %, task org %)', v_ship.organization_id, v_org_id
      USING ERRCODE = '23514';
  END IF;

  IF v_task_event_id IS NOT NULL THEN
    SELECT TRUE
      INTO v_existing
      FROM public.shipment_actions sa
     WHERE sa.shipment_id = v_ship.shipment_id
       AND sa.organization_id = v_org_id
       AND sa.client_id = v_ship.client_id
       AND (sa.action_data->>'task_event_id') = v_task_event_id::text
     LIMIT 1;

    IF v_existing THEN
      PERFORM public.log_decision(
        p_organization_id := v_org_id,
        p_decision_category := 'task',
        p_resource_type := 'shipment',
        p_resource_id := v_ship.shipment_id,
        p_decision_point := 'completion_effects',
        p_decision_outcome := 'duplicate_ignored',
        p_performed_by_system := 'task_completion_effects_v1',
        p_correlation_id := public.current_correlation_id(),
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'task_id', v_task_id,
          'task_type_key', v_task_type_key,
          'task_event_id', v_task_event_id,
          'domain_event_id', v_domain_event_id,
          'workflow_run_id', p_run.id
        )),
        p_decision_reason := 'shipment_action already exists for task_event_id',
        p_settings_resolution_id := v_settings_resolution_id
      );

      v_resp.status := 'completed';
      v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
        'shipment_id', v_ship.shipment_id,
        'applied', FALSE,
        'reason', 'duplicate_task_event'
      ));
      v_resp.context_patch := jsonb_build_object(
        v_context_key,
        jsonb_strip_nulls(jsonb_build_object(
          'shipment_id', v_ship.shipment_id,
          'applied', FALSE,
          'reason', 'duplicate_task_event'
        ))
      );
      RETURN v_resp;
    END IF;
  END IF;

  IF v_new_status IS NOT NULL THEN
    UPDATE public.shipments
       SET status = v_new_status,
           status_updated_at = COALESCE(v_task_event_created_at, now()),
           updated_at = now()
     WHERE id = v_ship.shipment_id
       AND client_id = v_ship.client_id;
  END IF;

  INSERT INTO public.shipment_actions (
    shipment_id,
    organization_id,
    client_id,
    action_type,
    action_category,
    canonical_status,
    performed_by_user_id,
    performed_by_system,
    action_data,
    timestamp
  ) VALUES (
    v_ship.shipment_id,
    v_org_id,
    v_ship.client_id,
    v_action_type,
    v_action_category,
    v_new_status,
    v_actor_user_id,
    COALESCE(v_actor_system, 'workflow_engine'),
    jsonb_strip_nulls(jsonb_build_object(
      'task_id', v_task_id,
      'task_event_id', v_task_event_id,
      'task_type_key', v_task_type_key,
      'domain_event_id', v_domain_event_id,
      'workflow_run_id', p_run.id,
      'settings_resolution_id', v_settings_resolution_id,
      'task_event_payload', v_task_event_payload
    )),
    COALESCE(v_task_event_created_at, now())
  )
  RETURNING id INTO v_action_id;

  IF v_task_type_key = 'dispatch_reattempt_delivery' AND COALESCE(v_auto_resort_on_completion, FALSE) IS TRUE THEN
    SELECT *
      INTO v_resort_result
      FROM public.resort_shipment_v1(
        jsonb_strip_nulls(jsonb_build_object(
          'shipment_id', v_ship.shipment_id,
          'client_id', v_ship.client_id,
          'actor_user_id', v_actor_user_id,
          'actor_system', 'task_completion_effects'
        ))
      )
     LIMIT 1;

    v_resort_payload := jsonb_strip_nulls(jsonb_build_object(
      'status', v_resort_result.status,
      'workflow_run_id', v_resort_result.workflow_run_id,
      'previous_basket_id', v_resort_result.previous_basket_id,
      'basket_id', v_resort_result.basket_id,
      'basket_item_id', v_resort_result.basket_item_id,
      'reason', v_resort_result.reason,
      'settings_resolution_id', v_resort_result.settings_resolution_id
    ));

    UPDATE public.shipment_actions
       SET action_data = jsonb_strip_nulls(COALESCE(action_data, '{}'::jsonb) || jsonb_build_object(
             'shipment_resort', v_resort_payload
           ))
     WHERE id = v_action_id;
  END IF;

  PERFORM public.log_decision(
    p_organization_id := v_org_id,
    p_decision_category := 'task',
    p_resource_type := 'shipment',
    p_resource_id := v_ship.shipment_id,
    p_decision_point := 'completion_effects',
    p_decision_outcome := 'updated',
    p_performed_by_system := 'task_completion_effects_v1',
    p_correlation_id := public.current_correlation_id(),
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'previous_status', v_ship.shipment_status,
      'new_status', v_new_status,
      'task_id', v_task_id,
      'task_type_key', v_task_type_key,
      'task_event_id', v_task_event_id,
      'domain_event_id', v_domain_event_id,
      'workflow_run_id', p_run.id,
      'shipment_action_id', v_action_id,
      'shipment_resort', v_resort_payload
    )),
    p_decision_reason := NULL,
    p_settings_resolution_id := v_settings_resolution_id
  );

  v_resp.status := 'completed';
  v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'shipment_id', v_ship.shipment_id,
    'applied', TRUE,
    'shipment_status', v_new_status,
    'shipment_action_id', v_action_id,
    'shipment_resort', v_resort_payload
  ));
  v_resp.context_patch := jsonb_build_object(
    v_context_key,
    jsonb_strip_nulls(jsonb_build_object(
      'shipment_id', v_ship.shipment_id,
      'applied', TRUE,
      'shipment_status', v_new_status,
      'shipment_action_id', v_action_id,
      'shipment_resort', v_resort_payload
    ))
  );

  RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_recipient_notification_dynamic_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_meta JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_payload_path TEXT := COALESCE(
    NULLIF(btrim(COALESCE(v_meta->>'notification_path', '')), ''),
    '$.context.binding_payload.notification'
  );
  v_context_key TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'context_key', '')), ''), 'notification');
  v_notification JSONB := NULL;
  v_recipient_id UUID := NULL;
  v_org_id UUID := NULL;
  v_support_case_id UUID := NULL;
  v_channel_mode TEXT := NULL;
  v_channel TEXT := NULL;
  v_call_type TEXT := NULL;
  v_priority INT := 100;
  v_max_retries INT := 3;
  v_message TEXT := NULL;
  v_stage TEXT := NULL;
  v_payload JSONB := '{}'::jsonb;
  v_context JSONB := '{}'::jsonb;
  v_source TEXT := NULL;
  v_recipient RECORD;
  v_outbound_id UUID := NULL;
  v_resp public.workflow_handler_response;
BEGIN
  v_notification := public.safe_jsonpath_query_first(
    jsonb_build_object(
      'context', v_ctx,
      'operation_result', COALESCE(p_operation_result, '{}'::jsonb)
    ),
    v_payload_path
  );

  IF v_notification IS NULL OR jsonb_typeof(v_notification) <> 'object' THEN
    RAISE EXCEPTION 'recipient_notification_dynamic: missing object at % (workflow_run_id=% step_id=%)', v_payload_path, p_run.id, p_step.id;
  END IF;

  BEGIN v_recipient_id := NULLIF(v_notification->>'recipient_id', '')::UUID; EXCEPTION WHEN others THEN v_recipient_id := NULL; END;
  BEGIN v_org_id := NULLIF(COALESCE(v_notification->>'organization_id', v_ctx->>'organization_id'), '')::UUID; EXCEPTION WHEN others THEN v_org_id := NULL; END;
  IF v_org_id IS DISTINCT FROM public.resolve_workflow_context_org_id(v_ctx, p_run.workflow_template_id) THEN
    RAISE EXCEPTION 'recipient_notification_dynamic: notification organization is outside the workflow run scope'
      USING ERRCODE = '42501';
  END IF;
  BEGIN v_support_case_id := NULLIF(v_notification->>'support_case_id', '')::UUID; EXCEPTION WHEN others THEN v_support_case_id := NULL; END;
  v_stage := NULLIF(lower(btrim(COALESCE(v_notification->>'stage', ''))), '');
  v_message := NULLIF(btrim(COALESCE(v_notification->>'message', '')), '');
  v_channel_mode := lower(COALESCE(NULLIF(btrim(COALESCE(v_notification->>'channel', '')), ''), 'best_available'));
  BEGIN v_priority := NULLIF(btrim(COALESCE(v_notification->>'priority', '')), '')::INT; EXCEPTION WHEN others THEN v_priority := 100; END;
  BEGIN v_max_retries := NULLIF(btrim(COALESCE(v_notification->>'max_retries', '')), '')::INT; EXCEPTION WHEN others THEN v_max_retries := 3; END;
  v_payload := COALESCE(v_notification->'payload', '{}'::jsonb);
  IF jsonb_typeof(v_payload) <> 'object' THEN
    v_payload := '{}'::jsonb;
  END IF;

  IF v_recipient_id IS NULL OR v_message IS NULL THEN
    v_resp.status := 'completed';
    v_resp.operation_result := jsonb_build_object('queued', FALSE, 'reason', 'recipient_or_message_missing');
    RETURN v_resp;
  END IF;

  SELECT r.id, NULLIF(btrim(r.email), '') AS email, NULLIF(btrim(r.phone_number), '') AS phone_number
    INTO v_recipient
    FROM public.recipients r
   WHERE r.id = v_recipient_id
     AND r.organization_id = v_org_id
   LIMIT 1;

  IF v_recipient.id IS NULL THEN
    v_resp.status := 'completed';
    v_resp.operation_result := jsonb_build_object('queued', FALSE, 'reason', 'recipient_not_found');
    RETURN v_resp;
  END IF;

  IF v_channel_mode = 'sms' THEN
    IF v_recipient.phone_number IS NULL THEN
      v_resp.status := 'completed';
      v_resp.operation_result := jsonb_build_object('queued', FALSE, 'reason', 'recipient_phone_missing');
      RETURN v_resp;
    END IF;
    v_channel := 'sms';
    v_call_type := 'comms_sms';
  ELSIF v_channel_mode = 'email' THEN
    IF v_recipient.email IS NULL THEN
      v_resp.status := 'completed';
      v_resp.operation_result := jsonb_build_object('queued', FALSE, 'reason', 'recipient_email_missing');
      RETURN v_resp;
    END IF;
    v_channel := 'email';
    v_call_type := 'comms_email';
  ELSE
    IF v_recipient.email IS NOT NULL THEN
      v_channel := 'email';
      v_call_type := 'comms_email';
    ELSIF v_recipient.phone_number IS NOT NULL THEN
      v_channel := 'sms';
      v_call_type := 'comms_sms';
    ELSE
      v_resp.status := 'completed';
      v_resp.operation_result := jsonb_build_object('queued', FALSE, 'reason', 'recipient_contact_missing');
      RETURN v_resp;
    END IF;
  END IF;

  v_source := COALESCE(
    NULLIF(btrim(COALESCE(v_notification->>'source', '')), ''),
    NULLIF(btrim(COALESCE(v_ctx #>> ARRAY['actor', 'system'], '')), ''),
    NULLIF(btrim(COALESCE(v_ctx #>> ARRAY['binding', 'source_function'], '')), ''),
    'workflow_binding'
  );

  v_context := jsonb_strip_nulls(
    jsonb_build_object(
      'source', v_source,
      'binding', v_ctx->'binding',
      'support_case_id', v_support_case_id,
      'organization_id', v_org_id,
      'stage', v_stage
    )
  );

  INSERT INTO public.outbound_calls (
    call_type,
    target_type,
    target_id,
    method,
    url,
    headers,
    body,
    priority,
    max_retries,
    context,
    correlation_id
  )
  VALUES (
    v_call_type,
    'recipient',
    v_recipient_id,
    'POST',
    format('comms://%s', v_channel),
    '{}'::jsonb,
    jsonb_strip_nulls(
      jsonb_build_object(
        'stage', v_stage,
        'message', v_message,
        'support_case_id', v_support_case_id,
        'payload', v_payload
      )
    ),
    GREATEST(COALESCE(v_priority, 100), 0),
    GREATEST(COALESCE(v_max_retries, 3), 0),
    v_context,
    NULL
  )
  RETURNING id INTO v_outbound_id;

  v_resp.status := 'completed';
  v_resp.operation_result := jsonb_strip_nulls(
    jsonb_build_object(
      'queued', TRUE,
      'channel', v_channel,
      'outbound_call_id', v_outbound_id
    )
  );
  v_resp.context_patch := jsonb_build_object(v_context_key, v_resp.operation_result);
  RETURN v_resp;
END;
$function$;

COMMIT;
