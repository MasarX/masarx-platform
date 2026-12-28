-- Keep outbound calls and workflow steps that took more than 24.8 days from failing with "integer out of range".
--
-- duration_ms is an integer, which holds at most 2,147,483,647 ms. These places cast the elapsed time to integer
-- before limiting it, so a longer (or equally negative) span raised an error instead of being stored:
--   ensure_outbound_call_has_step        the insert of an outbound call failed.
--   store_response                       recording the answer of a long-waiting call failed, so it stayed open.
--   finalize_outbound_workflow_step_v1   its callers ignore the error, so the workflow step was never finished.
--   v_workflow_run_directory             one such run made every list page that contained it fail.
-- The span is now limited to 0..2,147,483,647 first. Shorter durations are stored as before; start and completion
-- times keep the exact span. Each body is the live definition with only that expression changed.
--
-- Effective grants, unchanged:
--   ensure_outbound_call_has_step(), store_response(uuid, jsonb, integer): anon, authenticated, service_role
--   finalize_outbound_workflow_step_v1(uuid, text): service_role
--   v_workflow_run_directory: SELECT to authenticated and ui_rpc_executor, ALL to service_role (replacing keeps them)
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.ensure_outbound_call_has_step()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_run_id UUID;
    v_step_id UUID;
    v_template_id CONSTANT UUID := '99990000-0000-0000-0000-000000350000';
    v_template_step_id CONSTANT UUID := '99990000-0000-0000-0000-000000350101';
    v_step_status TEXT;
    v_run_status TEXT;
    v_operation_started_at TIMESTAMPTZ;
    v_operation_completed_at TIMESTAMPTZ;
    v_duration_ms INT;
    v_now TIMESTAMPTZ := COALESCE(NEW.created_at, now());
    v_failure_reason TEXT;
    v_last_error JSONB;
    v_context JSONB := COALESCE(NEW.context, '{}'::jsonb);
BEGIN
    IF NEW.workflow_run_step_id IS NULL THEN
        v_step_status := CASE
            WHEN NEW.status = 'completed' THEN 'completed'
            WHEN NEW.status IN ('failed', 'permanently_failed') THEN 'failed'
            WHEN NEW.status = 'pending' THEN 'pending'
            ELSE 'in_progress'
        END;

        v_run_status := CASE
            WHEN v_step_status = 'completed' THEN 'completed'
            WHEN v_step_status = 'failed' THEN 'failed'
            WHEN v_step_status = 'pending' THEN 'pending'
            ELSE 'in_progress'
        END;

        v_operation_started_at := CASE
            WHEN v_step_status IN ('in_progress', 'completed', 'failed') THEN v_now
            ELSE NULL
        END;

        v_operation_completed_at := CASE
            WHEN v_step_status IN ('completed', 'failed') THEN COALESCE(NEW.completed_at, v_now)
            ELSE NULL
        END;

        IF v_operation_started_at IS NOT NULL AND v_operation_completed_at IS NOT NULL THEN
            v_duration_ms := GREATEST(
                0,
                LEAST(EXTRACT(EPOCH FROM (v_operation_completed_at - v_operation_started_at)) * 1000, 2147483647)
            );
        ELSE
            v_duration_ms := NULL;
        END IF;

        v_failure_reason := CASE
            WHEN v_run_status = 'failed' THEN COALESCE(NEW.error_message, 'legacy_outbound_failure')
            ELSE NULL
        END;

        v_last_error := CASE
            WHEN v_run_status = 'failed' THEN jsonb_build_object(
                'error', COALESCE(NEW.error_message, 'legacy_outbound_failure'),
                'status', NEW.status
            )
            ELSE NULL
        END;

        v_context := jsonb_strip_nulls(
            jsonb_build_object(
                'legacy_auto_attach', TRUE,
                'outbound_call_id', NEW.id,
                'call_type', NEW.call_type,
                'organization_id', v_context->>'organization_id',
                'client_id', v_context->>'client_id',
                'sender_id', v_context->>'sender_id',
                'job_context', v_context
            )
        );

        v_run_id := gen_random_uuid();
        v_step_id := gen_random_uuid();

        PERFORM set_config('app.workflow_run_id', v_run_id::text, true);
        PERFORM set_config('app.workflow_run_step_id', v_step_id::text, true);

        INSERT INTO public.workflow_runs (
            id,
            workflow_template_id,
            workflow_template_version,
            entry_point,
            workflow_status,
            current_step_id,
            context,
            metadata,
            created_at,
            started_at,
            updated_at,
            completed_at,
            failure_reason,
            last_error
        )
        VALUES (
            v_run_id,
            v_template_id,
            1,
            'legacy_bridge',
            v_run_status,
            CASE WHEN v_run_status = 'completed' THEN NULL ELSE v_template_step_id END,
            v_context,
            jsonb_build_object('legacy_auto_attach', TRUE),
            v_now,
            v_operation_started_at,
            v_now,
            CASE WHEN v_run_status IN ('completed', 'failed') THEN v_operation_completed_at ELSE NULL END,
            v_failure_reason,
            v_last_error
        );

        INSERT INTO public.workflow_run_steps (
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
            operation_result,
            operation_started_at,
            operation_completed_at,
            duration_ms,
            last_error,
            retry_attempt,
            enqueued_at,
            created_at,
            updated_at
        )
        VALUES (
            v_step_id,
            v_run_id,
            v_template_step_id,
            1,
            v_step_status,
            'legacy_outbound_job',
            GREATEST(NEW.max_retries, 1),
            jsonb_strip_nulls(jsonb_build_object(
                'legacy_auto_attach', TRUE,
                'original_status', NEW.status
            )),
            'outbound_http',
            'v1',
            jsonb_strip_nulls(jsonb_build_object(
                'outbound_call_id', NEW.id,
                'status', NEW.status,
                'response_status_code', NEW.response_status_code
            )),
            v_operation_started_at,
            v_operation_completed_at,
            v_duration_ms,
            CASE WHEN v_step_status = 'failed' THEN COALESCE(NEW.error_message, 'legacy_outbound_failure') ELSE NULL END,
            GREATEST(NEW.retry_count, 1),
            v_now,
            v_now,
            v_now
        );

        NEW.workflow_run_step_id := v_step_id;
    END IF;

    IF NEW.workflow_run_step_id IS NULL THEN
        RAISE EXCEPTION 'workflow_run_step_id is required for outbound_calls inserts/updates';
    END IF;

    RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.ensure_outbound_call_has_step() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ensure_outbound_call_has_step() TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.finalize_outbound_workflow_step_v1(p_job_id uuid, p_performed_by_system text DEFAULT 'outbound_worker'::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_call public.outbound_calls%ROWTYPE;
  v_step public.workflow_run_steps%ROWTYPE;
  v_run public.workflow_runs%ROWTYPE;
  v_now TIMESTAMPTZ := now();
  v_step_status TEXT;
  v_duration_ms INT;
  v_operation_result JSONB;
  v_decision_id UUID;
  v_policy_ctx JSONB;
  v_policy_row RECORD;
  v_defaults JSONB;
  v_inline_kick BOOLEAN := FALSE;
  v_inline_org UUID;
  v_inline_error TEXT;
  v_decision_payload JSONB;
BEGIN
  IF to_regclass('public.outbound_calls') IS NULL
     OR to_regclass('public.workflow_run_steps') IS NULL THEN
    RETURN;
  END IF;

  SELECT *
    INTO v_call
    FROM public.outbound_calls
   WHERE id = p_job_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'finalize_outbound_workflow_step_v1: outbound_call % not found', p_job_id;
  END IF;

  IF v_call.workflow_run_step_id IS NULL THEN
    RETURN;
  END IF;

  SELECT *
    INTO v_step
    FROM public.workflow_run_steps
   WHERE id = v_call.workflow_run_step_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_step.step_status IN ('completed', 'failed', 'skipped')
     AND v_step.operation_completed_at IS NOT NULL THEN
    RETURN;
  END IF;

  IF v_call.status = 'completed' THEN
    v_step_status := 'completed';
  ELSIF v_call.status = 'permanently_failed' THEN
    v_step_status := 'failed';
  ELSIF v_call.status = 'skipped' THEN
    v_step_status := 'skipped';
  ELSE
    RETURN;
  END IF;

  v_duration_ms := GREATEST(
    0,
    LEAST(EXTRACT(EPOCH FROM (v_now - COALESCE(v_step.operation_started_at, v_now))) * 1000, 2147483647)
  );

  v_operation_result := jsonb_strip_nulls(jsonb_build_object(
    'outbound_call_id', v_call.id,
    'status', v_call.status,
    'response_status_code', v_call.response_status_code,
    'response_headers', v_call.response_headers,
    'response_body', v_call.response_body,
    'latency_ms', v_call.latency_ms,
    'error_message', v_call.error_message
  ));

  UPDATE public.workflow_run_steps
     SET step_status = v_step_status,
         operation_completed_at = COALESCE(operation_completed_at, v_now),
         duration_ms = COALESCE(duration_ms, v_duration_ms),
         operation_result = COALESCE(v_step.operation_result, '{}'::jsonb) || v_operation_result,
         last_error = CASE
           WHEN v_step_status = 'failed' THEN COALESCE(v_call.error_message, 'outbound_call_failed')
           ELSE NULL
         END,
         updated_at = v_now
   WHERE id = v_step.id;

  IF v_step_status = 'failed' THEN
    UPDATE public.workflow_runs
       SET workflow_status = 'failed',
           failure_reason = COALESCE(v_call.error_message, 'outbound_call_failed'),
           last_error = jsonb_build_object('error', COALESCE(v_call.error_message, 'outbound_call_failed')),
           updated_at = v_now
     WHERE id = v_step.workflow_run_id;
  END IF;

  v_decision_payload := jsonb_strip_nulls(jsonb_build_object(
    'status', v_step_status,
    'decision_point', 'outbound_completion',
    'decision_reason', CASE
      WHEN v_step_status = 'failed' THEN COALESCE(v_call.error_message, 'outbound_call_failed')
      ELSE 'outbound_call_completed'
    END,
    'outbound_call_id', v_call.id,
    'response_status_code', v_call.response_status_code,
    'latency_ms', v_call.latency_ms,
    'performed_by_system', p_performed_by_system
  ));

  BEGIN
    v_decision_id := public.record_workflow_decision(v_step.workflow_run_id, v_step.id, v_decision_payload);
  EXCEPTION
    WHEN OTHERS THEN
      v_decision_id := NULL;
  END;

  IF v_decision_id IS NOT NULL THEN
    UPDATE public.workflow_run_steps
       SET decision_log_id = COALESCE(decision_log_id, v_decision_id),
           updated_at = v_now
     WHERE id = v_step.id;
  END IF;

  SELECT *
    INTO v_run
    FROM public.workflow_runs
   WHERE id = v_step.workflow_run_id;

  v_policy_ctx := COALESCE(v_run.context, '{}'::jsonb);

  SELECT *
    INTO v_policy_row
    FROM public.resolve_settings_row_from_context('workflow_defaults', v_policy_ctx)
   LIMIT 1;

  v_defaults := v_policy_row.value;
  IF v_defaults IS NULL THEN
    v_defaults := public.resolve_settings('workflow_defaults', 'global', NULL);
  END IF;

  IF v_defaults IS NOT NULL THEN
    BEGIN
      v_inline_kick := NULLIF(v_defaults->>'inline_kick_on_outbound_complete', '')::BOOLEAN;
    EXCEPTION
      WHEN OTHERS THEN
        v_inline_kick := NULL;
    END;
  END IF;

  IF v_inline_kick IS NULL THEN
    v_inline_kick := FALSE;
  END IF;

  v_inline_org := public.resolve_workflow_context_org_id(v_policy_ctx, v_run.workflow_template_id);

  IF v_inline_kick
     AND v_inline_org IS NOT NULL
     AND COALESCE(NULLIF(current_setting('masarx.workflow_engine', true), ''), '0') <> '1' THEN
    BEGIN
      PERFORM public.progress_workflow_run(v_step.workflow_run_id);
      v_decision_payload := jsonb_build_object(
        'status', 'inline_kick_success',
        'decision_point', 'workflow_inline_kick_outbound',
        'decision_reason', 'Inline kick executed after outbound completion',
        'workflow_run_step_id', v_step.id
      );
      BEGIN
        PERFORM public.record_workflow_decision(v_step.workflow_run_id, v_step.id, v_decision_payload);
      EXCEPTION
        WHEN OTHERS THEN
          NULL;
      END;
    EXCEPTION
      WHEN OTHERS THEN
        v_inline_error := SQLERRM;
        v_decision_payload := jsonb_build_object(
          'status', 'inline_kick_failed',
          'decision_point', 'workflow_inline_kick_outbound',
          'decision_reason', v_inline_error,
          'workflow_run_step_id', v_step.id
        );
        BEGIN
          PERFORM public.record_workflow_decision(v_step.workflow_run_id, v_step.id, v_decision_payload);
        EXCEPTION
          WHEN OTHERS THEN
            NULL;
        END;
    END;
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.finalize_outbound_workflow_step_v1(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_outbound_workflow_step_v1(uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.store_response(p_job_id uuid, p_response_body jsonb, p_status_code integer)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_step_id UUID;
    v_run_id UUID;
    v_step workflow_run_steps%ROWTYPE;
    v_run workflow_runs%ROWTYPE;
    v_now TIMESTAMPTZ := workflow_now();
    v_success BOOLEAN;
    v_error TEXT;
    v_duration INT;
    v_next_run_at TIMESTAMPTZ;
    v_state JSONB;
BEGIN
    UPDATE outbound_calls
    SET response_body = p_response_body,
        response_status_code = p_status_code,
        response_headers = COALESCE(response_headers, '{}'::jsonb),
        completed_at = v_now
    WHERE id = p_job_id
    RETURNING workflow_run_step_id INTO v_step_id;

    IF v_step_id IS NULL THEN
        RETURN;
    END IF;

    SELECT *
    INTO v_step
    FROM workflow_run_steps
    WHERE id = v_step_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    SELECT *
    INTO v_run
    FROM workflow_runs
    WHERE id = v_step.workflow_run_id
    FOR UPDATE;

    v_success := p_status_code BETWEEN 200 AND 299;

    IF v_step.operation_started_at IS NOT NULL THEN
        v_duration := GREATEST(0, LEAST(FLOOR(EXTRACT(EPOCH FROM (v_now - v_step.operation_started_at)) * 1000), 2147483647));
    ELSE
        v_duration := NULL;
    END IF;

    IF v_success THEN
        v_state := jsonb_set(
            COALESCE(v_step.runtime_state, '{}'::jsonb),
            '{last_success_at}',
            to_jsonb(v_now),
            TRUE
        );

        UPDATE workflow_run_steps
        SET step_status = 'completed',
            operation_completed_at = v_now,
            duration_ms = v_duration,
            operation_result = jsonb_build_object(
                'response_status_code', p_status_code,
                'response_body', p_response_body
            ),
            last_error = NULL,
            runtime_state = v_state,
            updated_at = v_now
        WHERE id = v_step_id
        RETURNING workflow_run_id INTO v_run_id;

        IF v_run_id IS NOT NULL THEN
            PERFORM progress_workflow_run(v_run_id);
        END IF;

        RETURN;
    END IF;

    v_error := format('HTTP %s response for outbound job %s', p_status_code, p_job_id);
    v_state := jsonb_set(
        COALESCE(v_step.runtime_state, '{}'::jsonb),
        '{last_failure_at}',
        to_jsonb(v_now),
        TRUE
    );
    v_state := jsonb_set(
        v_state,
        '{last_error}',
        to_jsonb(v_error),
        TRUE
    );

    IF v_step.retry_attempt < v_step.max_retries THEN
        v_next_run_at := workflow_compute_run_at(
            v_now,
            v_step.metadata,
            v_state,
            v_step.retry_attempt + 1,
            TRUE
        );

        UPDATE workflow_run_steps
        SET step_status = 'pending',
            operation_completed_at = v_now,
            duration_ms = v_duration,
            operation_result = jsonb_build_object(
                'response_status_code', p_status_code,
                'response_body', p_response_body
            ),
            last_error = v_error,
            retry_attempt = v_step.retry_attempt + 1,
            run_at = v_next_run_at,
            runtime_state = v_state,
            updated_at = v_now
        WHERE id = v_step_id;

        UPDATE workflow_runs
        SET workflow_status = 'in_progress',
            current_step_id = v_step.workflow_template_step_id,
            last_error = jsonb_build_object(
                'workflow_run_step_id', v_step_id,
                'status_code', p_status_code,
                'response', p_response_body
            ),
            updated_at = v_now
        WHERE id = v_run.id;

        RETURN;
    END IF;

    UPDATE workflow_run_steps
    SET step_status = 'failed',
        operation_completed_at = v_now,
        duration_ms = v_duration,
        operation_result = jsonb_build_object(
            'response_status_code', p_status_code,
            'response_body', p_response_body
        ),
        last_error = v_error,
        runtime_state = v_state,
        updated_at = v_now
    WHERE id = v_step_id;

    UPDATE workflow_runs
    SET workflow_status = 'failed',
        failure_reason = 'workflow_step_failed',
        last_error = jsonb_build_object(
            'workflow_run_step_id', v_step_id,
            'status_code', p_status_code,
            'response', p_response_body
        ),
        updated_at = v_now
    WHERE id = v_run.id;
END;
$function$;
REVOKE ALL ON FUNCTION public.store_response(uuid, jsonb, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.store_response(uuid, jsonb, integer) TO anon, authenticated, service_role;

CREATE OR REPLACE VIEW public.v_workflow_run_directory WITH (security_invoker = true) AS
 SELECT wr.id,
    'WFR-'::text || upper(substr(replace(wr.id::text, '-'::text, ''::text), 1, 8)) AS run_id,
    wr.workflow_template_id,
    wr.workflow_template_id AS template_id,
    wt.name AS template_name,
    wt.version AS template_version,
    wr.workflow_status,
    wr.workflow_status AS status,
    wr.entry_point,
    wr.entry_point AS triggered_by,
    wr.failure_reason,
    wr.failure_reason AS error,
    wr.started_at,
    wr.completed_at,
    wr.created_at,
    wr.updated_at,
        CASE
            WHEN wr.started_at IS NOT NULL AND wr.completed_at IS NOT NULL
              THEN GREATEST(0, LEAST(EXTRACT(epoch FROM wr.completed_at - wr.started_at) * 1000, 2147483647))::integer
            ELSE NULL::integer
        END AS duration_ms,
    wr.triggered_by_request_id::text AS correlation_id,
    wr.retry_count,
    wr.max_retries,
    wr.context,
    wr.metadata,
    wr.last_error,
    wr.current_step_id,
    wr.workflow_template_version
   FROM public.workflow_runs wr
     LEFT JOIN public.workflow_templates wt ON wt.id = wr.workflow_template_id;

COMMIT;
