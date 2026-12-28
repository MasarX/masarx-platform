-- The route stop, dispatch exception and route plan steps of a workflow act only on records of the organization of the run.
-- Continues 20261227206000 with its helper workflow_run_record_id_v1. Any other id counts as missing:
--
--   * route_stop_finalize: the active version checks the stop once, before the versions that it calls;
--   * the proof of a delivery goes only to the shipment of that stop, also if the history of another shipment names the stop;
--   * the history names a person only if they belong to the organization or the platform;
--   * dispatch_exception_resolution_apply checks the review task and its shipment, route_plan_apply checks the plan;
--   * a route gets only a branch, driver, vehicle, clients and shipments of its organization, and a plan is checked against those;
--   * a task gets the details of a stop or a shipment action only if both belong to the same organization.
--
-- Bodies start from the live definitions. No signature, data or grant changes, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION workflow_handlers.execute_route_stop_finalize_v11(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_resp public.workflow_handler_response;
  v_prev_actor_system TEXT := COALESCE(current_setting('app.actor_system', true), '');
  v_prev_claims TEXT := COALESCE(current_setting('request.jwt.claims', true), '');
  v_prev_role TEXT := COALESCE(current_setting('request.jwt.claim.role', true), '');
  v_prev_sub TEXT := COALESCE(current_setting('request.jwt.claim.sub', true), '');
  v_claims JSONB := '{}'::jsonb;
  v_service_claims JSONB := '{}'::jsonb;
  v_run public.workflow_runs := p_run;
  v_stop_id UUID := public.mapping_studio_try_uuid_v1(p_run.context->>'resource_id');
  v_actor TEXT := p_run.context #>> '{payload,actor_user_id}';
BEGIN
  PERFORM set_config('search_path', 'public, workflow_handlers, extensions, pg_temp', true);

  -- The stop belongs to the organization of the run; every other record follows from it.
  IF v_stop_id IS NOT NULL AND public.workflow_run_record_id_v1(p_run, 'public.route_stops', v_stop_id::text) IS NULL THEN
    RAISE EXCEPTION 'route_stop_finalize: route_stop % not found', v_stop_id USING ERRCODE = '23503';
  END IF;
  -- The history names a person of that organization or staff of the platform.
  IF v_actor IS NOT NULL AND public.workflow_run_record_id_v1(p_run, 'public.users', v_actor) IS NULL THEN
    v_run.context := v_run.context #- '{payload,actor_user_id}';
  END IF;

  BEGIN
    v_claims := NULLIF(v_prev_claims, '')::jsonb;
  EXCEPTION WHEN others THEN
    v_claims := '{}'::jsonb;
  END;
  IF jsonb_typeof(COALESCE(v_claims, '{}'::jsonb)) IS DISTINCT FROM 'object' THEN
    v_claims := '{}'::jsonb;
  END IF;

  v_service_claims := (v_claims - 'sub') || jsonb_build_object('role', 'service_role');

  BEGIN
    PERFORM set_config('app.actor_system', COALESCE(NULLIF(v_prev_actor_system, ''), 'dispatch_engine'), true);
    PERFORM set_config('request.jwt.claim.sub', '', true);
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    PERFORM set_config('request.jwt.claims', v_service_claims::text, true);

    v_resp := workflow_handlers.execute_route_stop_finalize_v10(p_step, v_run, p_operation_result);

    PERFORM set_config('request.jwt.claims', v_prev_claims, true);
    PERFORM set_config('request.jwt.claim.role', v_prev_role, true);
    PERFORM set_config('request.jwt.claim.sub', v_prev_sub, true);
    PERFORM set_config('app.actor_system', v_prev_actor_system, true);
  EXCEPTION WHEN others THEN
    PERFORM set_config('request.jwt.claims', v_prev_claims, true);
    PERFORM set_config('request.jwt.claim.role', v_prev_role, true);
    PERFORM set_config('request.jwt.claim.sub', v_prev_sub, true);
    PERFORM set_config('app.actor_system', v_prev_actor_system, true);
    RAISE;
  END;

  RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_route_stop_finalize_v10(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_resp public.workflow_handler_response;
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_payload JSONB := COALESCE(v_ctx->'payload', '{}'::jsonb);
  v_task_event_payload JSONB := '{}'::jsonb;

  v_task_event_id UUID := NULL;
  v_route_stop_id UUID := NULL;
  v_shipment_action_id UUID := NULL;
  v_shipment_id UUID := NULL;
  v_org UUID := NULL;
  v_client_id UUID := NULL;
  v_sender_id UUID := NULL;
  v_route_run_id UUID := NULL;
  v_branch_id UUID := NULL;
  v_tracking_number TEXT := NULL;
  v_service_type TEXT := NULL;

  v_exception_reason TEXT := NULL;
  v_followup_task_type_key TEXT := NULL;
  v_default_ndr_action TEXT := NULL;
  v_allowed_ndr_actions JSONB := NULL;
  v_followup_idempotency_key TEXT := NULL;
  v_followup_created RECORD;

  v_prev_actor_system TEXT := COALESCE(current_setting('app.actor_system', true), '');
  v_prev_claims TEXT := COALESCE(current_setting('request.jwt.claims', true), '');
  v_prev_role TEXT := COALESCE(current_setting('request.jwt.claim.role', true), '');
  v_prev_sub TEXT := COALESCE(current_setting('request.jwt.claim.sub', true), '');
  v_claims JSONB := '{}'::jsonb;
  v_service_claims JSONB := '{}'::jsonb;
BEGIN
  PERFORM set_config('search_path', 'public, workflow_handlers, extensions, pg_temp', true);

  v_resp := workflow_handlers.execute_route_stop_finalize_v9(p_step, p_run, p_operation_result);
  IF COALESCE(v_resp.status, '') <> 'completed' THEN
    RETURN v_resp;
  END IF;

  v_task_event_payload := COALESCE(
    v_resp.operation_result->'task_event_payload',
    v_payload->'task_event_payload',
    '{}'::jsonb
  );
  IF jsonb_typeof(v_task_event_payload) IS DISTINCT FROM 'object' THEN
    v_task_event_payload := '{}'::jsonb;
  END IF;

  BEGIN
    v_task_event_id := COALESCE(
      NULLIF(v_resp.operation_result->>'task_event_id', ''),
      NULLIF(v_task_event_payload->>'task_event_id', ''),
      NULLIF(v_payload->>'task_event_id', '')
    )::uuid;
  EXCEPTION WHEN others THEN
    v_task_event_id := NULL;
  END;

  BEGIN
    v_route_stop_id := COALESCE(
      NULLIF(v_resp.operation_result->>'route_stop_id', ''),
      NULLIF(v_ctx->>'resource_id', ''),
      NULLIF(v_task_event_payload->>'route_stop_id', ''),
      NULLIF(v_task_event_payload #>> '{route_stop_completion,route_stop_id}', '')
    )::uuid;
  EXCEPTION WHEN others THEN
    v_route_stop_id := NULL;
  END;

  BEGIN
    v_shipment_action_id := COALESCE(
      NULLIF(v_resp.operation_result->>'shipment_action_id', ''),
      NULLIF(v_resp.operation_result #>> '{dispatch_stop,shipment_action_id}', '')
    )::uuid;
  EXCEPTION WHEN others THEN
    v_shipment_action_id := NULL;
  END;

  IF v_shipment_action_id IS NULL AND v_route_stop_id IS NOT NULL THEN
    SELECT sa.id
      INTO v_shipment_action_id
      FROM public.shipment_actions sa
      JOIN public.route_stops rs ON rs.id = v_route_stop_id AND rs.shipment_id = sa.shipment_id AND rs.organization_id = sa.organization_id
     WHERE (sa.action_data->>'route_stop_id') = v_route_stop_id::text
     ORDER BY sa.timestamp DESC, sa.created_at DESC, sa.id DESC
     LIMIT 1;
  END IF;

  IF v_shipment_action_id IS NOT NULL THEN
    SELECT
      sa.id,
      sa.shipment_id,
      sa.organization_id,
      sa.client_id,
      sa.action_data,
      sa.dispatch_exception_reason,
      s.sender_id,
      s.tracking_number,
      s.service_type,
      rs.route_run_id,
      rr.branch_id
      INTO
        v_shipment_action_id,
        v_shipment_id,
        v_org,
        v_client_id,
        v_task_event_payload,
        v_exception_reason,
        v_sender_id,
        v_tracking_number,
        v_service_type,
        v_route_run_id,
        v_branch_id
      FROM public.shipment_actions sa
      JOIN public.shipments s
        ON s.id = sa.shipment_id
       AND s.client_id = sa.client_id
      LEFT JOIN public.route_stops rs
        ON rs.id = v_route_stop_id
      LEFT JOIN public.route_runs rr
        ON rr.id = rs.route_run_id
     WHERE sa.id = v_shipment_action_id
     LIMIT 1;
  END IF;

  IF v_shipment_id IS NULL THEN
    BEGIN
      v_shipment_id := COALESCE(
        NULLIF(v_resp.operation_result->>'shipment_id', ''),
        NULLIF(v_task_event_payload->>'shipment_id', '')
      )::uuid;
    EXCEPTION WHEN others THEN
      v_shipment_id := NULL;
    END;
  END IF;

  IF v_shipment_id IS NOT NULL AND (v_org IS NULL OR v_client_id IS NULL OR v_sender_id IS NULL OR v_tracking_number IS NULL) THEN
    SELECT
      s.organization_id,
      s.client_id,
      s.sender_id,
      s.tracking_number,
      s.service_type
      INTO v_org, v_client_id, v_sender_id, v_tracking_number, v_service_type
      FROM public.shipments s
     WHERE s.id = v_shipment_id
     LIMIT 1;
  END IF;

  v_exception_reason := lower(NULLIF(btrim(COALESCE(
    v_exception_reason,
    v_task_event_payload->>'dispatch_exception_reason',
    v_task_event_payload->>'outcome_reason',
    v_task_event_payload->>'status_reason',
    v_task_event_payload #>> '{delivery_attempt,dispatch_exception_reason}',
    v_task_event_payload #>> '{route_stop_completion,delivery_attempt,dispatch_exception_reason}',
    v_task_event_payload #>> '{task_event_payload,delivery_attempt,dispatch_exception_reason}',
    ''
  )), ''));

  IF v_exception_reason IS NULL
     OR v_org IS NULL
     OR v_client_id IS NULL
     OR v_shipment_id IS NULL THEN
    RETURN v_resp;
  END IF;

  SELECT
    NULLIF(btrim(COALESCE(lv.metadata->>'recommended_followup_task_type_key', '')), ''),
    NULLIF(btrim(COALESCE(lv.metadata->>'default_ndr_action', '')), '')
    INTO v_followup_task_type_key, v_default_ndr_action
    FROM public.lookup_values lv
    JOIN public.lookup_definitions ld
      ON ld.id = lv.lookup_definition_id
   WHERE ld.category = 'dispatch_exception_reason'
     AND lv.value = v_exception_reason
     AND COALESCE(lv.status, 'active') = 'active'
   ORDER BY lv.sort_order NULLS LAST, lv.created_at, lv.id
   LIMIT 1;

  v_followup_task_type_key := lower(NULLIF(btrim(COALESCE(v_followup_task_type_key, '')), ''));
  v_default_ndr_action := lower(NULLIF(btrim(COALESCE(v_default_ndr_action, '')), ''));
  IF v_followup_task_type_key IS NULL THEN
    RETURN v_resp;
  END IF;

  IF v_default_ndr_action IS NOT NULL THEN
    v_allowed_ndr_actions := jsonb_build_array(v_default_ndr_action);
  END IF;

  v_followup_idempotency_key := format(
    'dispatch_stop_followup:%s:%s',
    COALESCE(v_task_event_id::text, v_shipment_action_id::text, v_shipment_id::text),
    v_followup_task_type_key
  );

  BEGIN
    BEGIN
      v_claims := current_setting('request.jwt.claims', true)::jsonb;
    EXCEPTION WHEN others THEN
      v_claims := '{}'::jsonb;
    END;
    IF jsonb_typeof(v_claims) IS DISTINCT FROM 'object' THEN
      v_claims := '{}'::jsonb;
    END IF;
    v_service_claims := (v_claims - 'sub') || jsonb_build_object('role', 'service_role');

    PERFORM set_config('app.actor_system', 'dispatch_engine', true);
    PERFORM set_config('request.jwt.claim.sub', '', true);
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    PERFORM set_config('request.jwt.claims', v_service_claims::text, true);

    SELECT *
      INTO v_followup_created
      FROM public.create_task_system_v1(
        jsonb_strip_nulls(jsonb_build_object(
          'task_type_key', v_followup_task_type_key,
          'context', jsonb_strip_nulls(jsonb_build_object(
            'organization_id', v_org,
            'client_id', v_client_id,
            'sender_id', v_sender_id,
            'branch_id', v_branch_id,
            'shipment_id', v_shipment_id,
            'route_run_id', v_route_run_id,
            'route_stop_id', v_route_stop_id,
            'shipment_action_id', v_shipment_action_id,
            'dispatch_exception_reason', v_exception_reason,
            'service_type', v_service_type,
            'allowed_ndr_actions', v_allowed_ndr_actions
          )),
          'resource_type', 'shipment',
          'resource_id', v_shipment_id,
          'idempotency_key', v_followup_idempotency_key,
          'metadata', jsonb_strip_nulls(jsonb_build_object(
            'parent_workflow_run_id', p_run.id,
            'parent_workflow_step_id', p_step.id,
            'shipment_action_id', v_shipment_action_id,
            'route_stop_id', v_route_stop_id,
            'dispatch_exception_reason', v_exception_reason,
            'tracking_number', v_tracking_number,
            'subject', CASE
              WHEN v_tracking_number IS NOT NULL THEN 'NDR review ' || v_tracking_number
              ELSE NULL
            END,
            'service_type', v_service_type,
            'allowed_ndr_actions', v_allowed_ndr_actions,
            'resolution_action', v_default_ndr_action
          )),
          'actor_system', 'dispatch_engine'
        ))
      )
     LIMIT 1;

    PERFORM set_config('request.jwt.claims', v_prev_claims, true);
    PERFORM set_config('request.jwt.claim.role', v_prev_role, true);
    PERFORM set_config('request.jwt.claim.sub', v_prev_sub, true);
    PERFORM set_config('app.actor_system', v_prev_actor_system, true);
  EXCEPTION WHEN others THEN
    PERFORM set_config('request.jwt.claims', v_prev_claims, true);
    PERFORM set_config('request.jwt.claim.role', v_prev_role, true);
    PERFORM set_config('request.jwt.claim.sub', v_prev_sub, true);
    PERFORM set_config('app.actor_system', v_prev_actor_system, true);
    RAISE;
  END;

  IF v_followup_created.task_id IS NOT NULL THEN
    v_resp.operation_result := jsonb_set(
      COALESCE(v_resp.operation_result, '{}'::jsonb),
      '{followup_task_ids}',
      jsonb_build_array(v_followup_created.task_id),
      TRUE
    );
  END IF;

  RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_route_stop_finalize_v9(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_resp public.workflow_handler_response;
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_payload JSONB := COALESCE(v_ctx->'payload', '{}'::jsonb);
  v_task_event_payload JSONB := '{}'::jsonb;
  v_route_stop_id UUID := NULL;
  v_task_event_id UUID := NULL;
  v_shipment_action_id UUID := NULL;
  v_shipment_id UUID := NULL;
  v_org UUID := NULL;
  v_client_id UUID := NULL;
  v_action_route_stop_id UUID := NULL;
  v_proof_patch JSONB := '{}'::jsonb;
  v_delivery_completion JSONB := '{}'::jsonb;
  v_otp_confirmed BOOLEAN := FALSE;
  v_otp_last4 TEXT := NULL;
  v_identity_kind TEXT := NULL;
  v_identity_last4 TEXT := NULL;
BEGIN
  PERFORM set_config('search_path', 'public, workflow_handlers, extensions, pg_temp', true);

  v_resp := workflow_handlers.execute_route_stop_finalize_v8(p_step, p_run, p_operation_result);
  IF COALESCE(v_resp.status, '') <> 'completed' THEN
    RETURN v_resp;
  END IF;

  v_task_event_payload := COALESCE(
    v_resp.operation_result->'task_event_payload',
    v_payload->'task_event_payload',
    '{}'::jsonb
  );
  IF jsonb_typeof(v_task_event_payload) IS DISTINCT FROM 'object' THEN
    v_task_event_payload := '{}'::jsonb;
  END IF;

  BEGIN
    v_route_stop_id := COALESCE(
      NULLIF(v_ctx->>'resource_id', ''),
      NULLIF(v_resp.operation_result->>'route_stop_id', ''),
      NULLIF(v_resp.operation_result #>> '{delivery_completion,route_stop_id}', ''),
      NULLIF(v_task_event_payload->>'route_stop_id', ''),
      NULLIF(v_task_event_payload #>> '{delivery_completion,route_stop_id}', ''),
      NULLIF(v_task_event_payload #>> '{pod,route_stop_id}', '')
    )::uuid;
  EXCEPTION
    WHEN others THEN
      v_route_stop_id := NULL;
  END;

  BEGIN
    v_task_event_id := COALESCE(
      NULLIF(v_resp.operation_result->>'task_event_id', ''),
      NULLIF(v_resp.operation_result #>> '{task_event_payload,task_event_id}', ''),
      NULLIF(v_task_event_payload->>'task_event_id', ''),
      NULLIF(v_task_event_payload #>> '{delivery_completion,task_event_id}', '')
    )::uuid;
  EXCEPTION
    WHEN others THEN
      v_task_event_id := NULL;
  END;

  v_otp_confirmed := COALESCE(
    (v_task_event_payload->>'otp_confirmed')::boolean,
    (v_task_event_payload #>> '{pod,otp_confirmed}')::boolean,
    FALSE
  );
  v_otp_last4 := upper(
    NULLIF(
      regexp_replace(
        COALESCE(
          v_task_event_payload->>'otp_last4',
          v_task_event_payload #>> '{pod,otp_last4}',
          ''
        ),
        '[^A-Za-z0-9]',
        '',
        'g'
      ),
      ''
    )
  );
  IF v_otp_last4 IS NOT NULL THEN
    v_otp_last4 := right(v_otp_last4, 4);
  END IF;

  v_identity_kind := lower(
    NULLIF(
      btrim(
        COALESCE(
          v_task_event_payload->>'recipient_identity_kind',
          v_task_event_payload #>> '{pod,recipient_identity_kind}',
          ''
        )
      ),
      ''
    )
  );
  v_identity_last4 := upper(
    NULLIF(
      regexp_replace(
        COALESCE(
          v_task_event_payload->>'recipient_identity_last4',
          v_task_event_payload #>> '{pod,recipient_identity_last4}',
          ''
        ),
        '[^A-Za-z0-9]',
        '',
        'g'
      ),
      ''
    )
  );
  IF v_identity_last4 IS NOT NULL THEN
    v_identity_last4 := right(v_identity_last4, 4);
  END IF;

  v_proof_patch := jsonb_strip_nulls(jsonb_build_object(
    'otp_confirmed', CASE WHEN v_otp_confirmed THEN TRUE ELSE NULL END,
    'otp_last4', v_otp_last4,
    'recipient_identity_kind', v_identity_kind,
    'recipient_identity_last4', v_identity_last4
  ));

  IF v_proof_patch = '{}'::jsonb THEN
    RETURN v_resp;
  END IF;

  IF v_task_event_id IS NOT NULL THEN
    SELECT
      sa.id,
      sa.shipment_id,
      sa.organization_id,
      sa.client_id,
      CASE
        WHEN COALESCE(sa.action_data->>'route_stop_id', '') ~* '^[0-9a-f-]{36}$'
          THEN (sa.action_data->>'route_stop_id')::uuid
        ELSE NULL
      END AS route_stop_id
      INTO v_shipment_action_id, v_shipment_id, v_org, v_client_id, v_action_route_stop_id
    FROM public.shipment_actions sa
    JOIN public.route_stops rs ON rs.id = v_route_stop_id AND rs.shipment_id = sa.shipment_id AND rs.organization_id = sa.organization_id
    WHERE (sa.action_data->>'task_event_id') = v_task_event_id::text
    ORDER BY sa.timestamp DESC, sa.created_at DESC
    LIMIT 1;
  END IF;

  IF v_route_stop_id IS NULL THEN
    v_route_stop_id := v_action_route_stop_id;
  END IF;

  IF v_route_stop_id IS NULL AND v_task_event_id IS NOT NULL THEN
    BEGIN
      SELECT t.resource_id
        INTO v_route_stop_id
      FROM public.task_events te
      JOIN public.tasks t
        ON t.id = te.task_id
      WHERE te.id = v_task_event_id
        AND t.resource_type = 'route_stop'
        AND t.organization_id = public.resolve_workflow_context_org_id(p_run.context, p_run.workflow_template_id)
      LIMIT 1;
    EXCEPTION
      WHEN others THEN
        v_route_stop_id := NULL;
    END;
  END IF;

  IF v_shipment_action_id IS NULL AND v_route_stop_id IS NOT NULL THEN
    SELECT
      sa.id,
      sa.shipment_id,
      sa.organization_id,
      sa.client_id
      INTO v_shipment_action_id, v_shipment_id, v_org, v_client_id
    FROM public.shipment_actions sa
    JOIN public.route_stops rs ON rs.id = v_route_stop_id AND rs.shipment_id = sa.shipment_id AND rs.organization_id = sa.organization_id
    WHERE (sa.action_data->>'route_stop_id') = v_route_stop_id::text
    ORDER BY sa.timestamp DESC, sa.created_at DESC
    LIMIT 1;
  END IF;

  IF v_route_stop_id IS NOT NULL AND (v_shipment_id IS NULL OR v_org IS NULL OR v_client_id IS NULL) THEN
    SELECT
      rs.shipment_id,
      rs.organization_id,
      rs.client_id
      INTO v_shipment_id, v_org, v_client_id
    FROM public.route_stops rs
    WHERE rs.id = v_route_stop_id
    LIMIT 1;
  END IF;

  v_delivery_completion := COALESCE(v_resp.operation_result->'delivery_completion', '{}'::jsonb);
  IF jsonb_typeof(v_delivery_completion) IS DISTINCT FROM 'object' THEN
    v_delivery_completion := '{}'::jsonb;
  END IF;
  v_delivery_completion := v_delivery_completion || v_proof_patch;

  IF v_shipment_action_id IS NOT NULL THEN
    UPDATE public.shipment_actions sa
       SET action_data = jsonb_set(
             COALESCE(sa.action_data, '{}'::jsonb),
             '{delivery_completion}',
             COALESCE(sa.action_data->'delivery_completion', '{}'::jsonb) || v_delivery_completion,
             TRUE
           )
     WHERE sa.id = v_shipment_action_id;
  END IF;

  IF v_shipment_id IS NOT NULL AND v_client_id IS NOT NULL THEN
    UPDATE public.shipments s
       SET metadata = jsonb_set(
             COALESCE(s.metadata, '{}'::jsonb),
             '{delivery_completion}',
             COALESCE(s.metadata->'delivery_completion', '{}'::jsonb) || v_delivery_completion,
             TRUE
           ),
           updated_at = now()
     WHERE s.id = v_shipment_id
       AND s.client_id = v_client_id;
  END IF;

  IF v_route_stop_id IS NOT NULL THEN
    UPDATE public.route_stops rs
       SET metadata = jsonb_set(
             COALESCE(rs.metadata, '{}'::jsonb),
             '{delivery_completion}',
             COALESCE(rs.metadata->'delivery_completion', '{}'::jsonb) || v_delivery_completion,
             TRUE
           ),
           updated_at = now()
     WHERE rs.id = v_route_stop_id;
  END IF;

  v_resp.operation_result := jsonb_set(
    COALESCE(v_resp.operation_result, '{}'::jsonb),
    '{delivery_completion}',
    v_delivery_completion,
    TRUE
  );

  RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_dispatch_exception_resolution_apply_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_payload JSONB := CASE
    WHEN jsonb_typeof(v_ctx->'payload') = 'object' THEN COALESCE(v_ctx->'payload', '{}'::jsonb)
    ELSE '{}'::jsonb
  END;
  v_task_id UUID := NULL;
  v_resolution_action TEXT := NULL;
  v_resolution_notes TEXT := NULL;
  v_result JSONB := '{}'::jsonb;
  v_resp public.workflow_handler_response;
BEGIN
  BEGIN
    v_task_id := COALESCE(
      NULLIF(v_ctx->>'dispatch_exception_review_task_id', '')::uuid,
      NULLIF(v_payload->>'dispatch_exception_review_task_id', '')::uuid,
      CASE
        WHEN lower(COALESCE(v_ctx->>'resource_type', '')) = 'task'
          THEN NULLIF(v_ctx->>'resource_id', '')::uuid
        ELSE NULL
      END
    );
  EXCEPTION
    WHEN others THEN
      v_task_id := NULL;
  END;

  v_resolution_action := lower(NULLIF(btrim(COALESCE(
    p_operation_result->>'resolution_action',
    v_ctx->>'resolution_action',
    v_payload->>'resolution_action',
    ''
  )), ''));
  v_resolution_notes := NULLIF(btrim(COALESCE(
    p_operation_result->>'resolution_notes',
    v_ctx->>'resolution_notes',
    v_payload->>'resolution_notes',
    ''
  )), '');

  IF v_task_id IS NULL OR v_resolution_action IS NULL THEN
    RAISE EXCEPTION 'dispatch_exception_resolution_apply: missing task_id or resolution_action (workflow_run_id=%)', p_run.id;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.tasks t
     WHERE t.id = public.workflow_run_record_id_v1(p_run, 'public.tasks', v_task_id::text)
       AND (lower(t.resource_type) IS DISTINCT FROM 'shipment'
            OR public.workflow_run_record_id_v1(p_run, 'public.shipments', t.resource_id::text) IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'apply_dispatch_exception_resolution_v1 task % not found', v_task_id USING ERRCODE = '23503';
  END IF;

  v_result := public.apply_dispatch_exception_resolution_v1(
    jsonb_strip_nulls(jsonb_build_object(
      'task_id', v_task_id,
      'resolution_action', v_resolution_action,
      'resolution_notes', v_resolution_notes,
      'approval_granted', TRUE,
      'actor_system', 'dispatch_exception_resolution_apply',
      'workflow_run_id', p_run.id
    ))
  );

  v_resp.status := 'completed';
  v_resp.operation_result := v_result;
  v_resp.context_patch := jsonb_strip_nulls(jsonb_build_object(
    'dispatch_exception_resolution', v_result
  ));
  RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_route_plan_apply_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_meta JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);

  v_context_key TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'context_key', '')), ''), 'route_plan_apply');
  v_route_plan_id_path TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'route_plan_id_jsonpath', '')), ''), '$.route_plan_id');
  v_actor_system TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'actor_system', '')), ''), 'workflow_engine');
  v_idempotency_key TEXT := COALESCE(
    NULLIF(btrim(COALESCE(v_meta->>'idempotency_key', '')), ''),
    format('workflow_run:%s:step:%s', p_run.id, p_step.id)
  );

  v_route_plan_id UUID := NULL;
  v_created RECORD;
  v_resp public.workflow_handler_response;
BEGIN
  PERFORM set_config('search_path', 'public, workflow_handlers, extensions, pg_temp', true);

  BEGIN
    v_route_plan_id := NULLIF(trim(both '"' FROM COALESCE(public.safe_jsonpath_query_first(v_ctx, v_route_plan_id_path)::text, '')), '')::uuid;
  EXCEPTION
    WHEN others THEN
      v_route_plan_id := NULL;
  END;

  IF v_route_plan_id IS NULL THEN
    RAISE EXCEPTION 'route_plan_apply: route_plan_id missing from workflow context (workflow_run_id=% step_id=% path=%)', p_run.id, p_step.id, v_route_plan_id_path;
  END IF;

  IF public.workflow_run_record_id_v1(p_run, 'public.route_plans', v_route_plan_id::text) IS NULL THEN
    RAISE EXCEPTION 'apply_route_plan_v1 route_plan % not found', v_route_plan_id USING ERRCODE = '23503';
  END IF;

  SELECT *
    INTO v_created
    FROM public.apply_route_plan_v1(
      jsonb_build_object(
        'route_plan_id', v_route_plan_id,
        'actor_system', v_actor_system,
        'idempotency_key', v_idempotency_key
      )
    )
    LIMIT 1;

  v_resp.status := 'completed';
  v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'route_plan_id', v_created.route_plan_id,
    'route_run_id', v_created.route_run_id,
    'stop_ids', to_jsonb(v_created.stop_ids),
    'created', v_created.created,
    'status', v_created.status
  ));
  v_resp.context_patch := jsonb_build_object(
    v_context_key,
    jsonb_strip_nulls(jsonb_build_object(
      'route_plan_id', v_created.route_plan_id,
      'route_run_id', v_created.route_run_id,
      'stop_ids', to_jsonb(v_created.stop_ids),
      'created', v_created.created,
      'status', v_created.status
    ))
  );

  RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION public.route_plan_validate_constraints_v1(p_route_plan_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_plan public.route_plans%ROWTYPE;
  v_policy_ctx JSONB := '{}'::jsonb;
  v_policy_row RECORD;
  v_policy JSONB := '{}'::jsonb;
  v_enabled BOOLEAN := TRUE;
  v_assigned_driver_user_type TEXT := 'driver';
  v_stop_count_capacity_key TEXT := 'shipments';
  v_enforce_stop_count_capacity BOOLEAN := FALSE;

  v_driver_statuses TEXT[] := ARRAY['active']::text[];
  v_vehicle_statuses TEXT[] := ARRAY['active']::text[];
  v_driver_skill_paths TEXT[] := ARRAY['metadata.skill_keys', 'metadata.route.skill_keys', 'metadata.route_planning.skill_keys']::text[];
  v_vehicle_skill_paths TEXT[] := ARRAY['metadata.skill_keys', 'metadata.route.skill_keys', 'metadata.route_planning.skill_keys']::text[];
  v_vehicle_capacity_paths TEXT[] := ARRAY['metadata.capacity', 'metadata.route.capacity', 'metadata.route_planning.capacity']::text[];
  v_stop_driver_skill_paths TEXT[] := ARRAY['required_driver_skill_keys', 'metadata.required_driver_skill_keys', 'metadata.route.required_driver_skill_keys']::text[];
  v_stop_vehicle_skill_paths TEXT[] := ARRAY['required_vehicle_skill_keys', 'metadata.required_vehicle_skill_keys', 'metadata.route.required_vehicle_skill_keys']::text[];
  v_stop_capacity_paths TEXT[] := ARRAY['capacity_demand', 'metadata.capacity_demand', 'metadata.route.capacity_demand']::text[];

  v_driver_user_id UUID := NULL;
  v_vehicle_id UUID := NULL;
  v_driver public.users%ROWTYPE;
  v_driver_profile public.driver_profiles%ROWTYPE;
  v_vehicle public.vehicles%ROWTYPE;
  v_vehicle_type public.vehicle_types%ROWTYPE;

  v_stops JSONB := '[]'::jsonb;
  v_stop JSONB := '{}'::jsonb;
  v_stop_count INT := 0;

  v_driver_profile_doc JSONB := '{}'::jsonb;
  v_vehicle_profile_doc JSONB := '{}'::jsonb;
  v_capacity_value JSONB := '{}'::jsonb;

  v_driver_skill_keys TEXT[] := ARRAY[]::text[];
  v_vehicle_skill_keys TEXT[] := ARRAY[]::text[];
  v_required_driver_skill_keys TEXT[] := ARRAY[]::text[];
  v_required_vehicle_skill_keys TEXT[] := ARRAY[]::text[];
  v_missing_driver_skill_keys TEXT[] := ARRAY[]::text[];
  v_missing_vehicle_skill_keys TEXT[] := ARRAY[]::text[];

  v_capacity_demand JSONB := '{}'::jsonb;
  v_vehicle_capacity JSONB := '{}'::jsonb;
  v_violations JSONB := '[]'::jsonb;
  v_capacity_entry RECORD;
  v_capacity_limit NUMERIC := NULL;
  v_capacity_required NUMERIC := NULL;
  v_needs_driver_validation BOOLEAN := FALSE;
  v_needs_vehicle_validation BOOLEAN := FALSE;
BEGIN
  IF p_route_plan_id IS NULL THEN
    RAISE EXCEPTION 'route_plan_validate_constraints_v1 missing route_plan_id' USING ERRCODE = '23514';
  END IF;

  SELECT *
    INTO v_plan
    FROM public.route_plans rp
   WHERE rp.id = p_route_plan_id
   LIMIT 1;

  IF v_plan.id IS NULL THEN
    RAISE EXCEPTION 'route_plan_validate_constraints_v1 route_plan % not found', p_route_plan_id USING ERRCODE = '23503';
  END IF;

  v_policy_ctx := jsonb_build_object(
    'organization_id', v_plan.organization_id,
    'branch_id', v_plan.branch_id
  );

  SELECT *
    INTO v_policy_row
    FROM public.resolve_settings_row_from_context('route_plan_constraint_policy', v_policy_ctx)
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'route_plan_validate_constraints_v1 missing route_plan_constraint_policy for organization %', v_plan.organization_id
      USING ERRCODE = 'P0001';
  END IF;

  v_policy := public.deep_merge_jsonb(
    public.route_plan_constraint_policy_default_v1(),
    COALESCE(v_policy_row.value, '{}'::jsonb)
  );

  BEGIN
    v_enabled := COALESCE((v_policy->>'enabled')::BOOLEAN, TRUE);
  EXCEPTION
    WHEN others THEN
      v_enabled := TRUE;
  END;

  v_assigned_driver_user_type := lower(COALESCE(NULLIF(btrim(COALESCE(v_policy->>'assigned_driver_user_type', '')), ''), 'driver'));
  v_stop_count_capacity_key := lower(COALESCE(NULLIF(btrim(COALESCE(v_policy->>'stop_count_capacity_key', '')), ''), 'shipments'));

  BEGIN
    v_enforce_stop_count_capacity := COALESCE(
      (v_plan.constraints->>'enforce_stop_count_capacity')::BOOLEAN,
      (v_policy->>'enforce_stop_count_capacity_default')::BOOLEAN,
      FALSE
    );
  EXCEPTION
    WHEN others THEN
      v_enforce_stop_count_capacity := FALSE;
  END;

  SELECT COALESCE(
           array_agg(NULLIF(btrim(value), '')) FILTER (WHERE NULLIF(btrim(value), '') IS NOT NULL),
           v_driver_statuses
         )
    INTO v_driver_statuses
    FROM jsonb_array_elements_text(
      CASE
        WHEN jsonb_typeof(COALESCE(v_policy->'active_driver_statuses', 'null'::jsonb)) = 'array' THEN v_policy->'active_driver_statuses'
        ELSE '[]'::jsonb
      END
    ) AS item(value);

  SELECT COALESCE(
           array_agg(NULLIF(btrim(value), '')) FILTER (WHERE NULLIF(btrim(value), '') IS NOT NULL),
           v_vehicle_statuses
         )
    INTO v_vehicle_statuses
    FROM jsonb_array_elements_text(
      CASE
        WHEN jsonb_typeof(COALESCE(v_policy->'active_vehicle_statuses', 'null'::jsonb)) = 'array' THEN v_policy->'active_vehicle_statuses'
        ELSE '[]'::jsonb
      END
    ) AS item(value);

  SELECT COALESCE(
           array_agg(NULLIF(btrim(value), '')) FILTER (WHERE NULLIF(btrim(value), '') IS NOT NULL),
           v_driver_skill_paths
         )
    INTO v_driver_skill_paths
    FROM jsonb_array_elements_text(
      CASE
        WHEN jsonb_typeof(COALESCE(v_policy->'driver_skill_paths', 'null'::jsonb)) = 'array' THEN v_policy->'driver_skill_paths'
        ELSE '[]'::jsonb
      END
    ) AS item(value);

  SELECT COALESCE(
           array_agg(NULLIF(btrim(value), '')) FILTER (WHERE NULLIF(btrim(value), '') IS NOT NULL),
           v_vehicle_skill_paths
         )
    INTO v_vehicle_skill_paths
    FROM jsonb_array_elements_text(
      CASE
        WHEN jsonb_typeof(COALESCE(v_policy->'vehicle_skill_paths', 'null'::jsonb)) = 'array' THEN v_policy->'vehicle_skill_paths'
        ELSE '[]'::jsonb
      END
    ) AS item(value);

  SELECT COALESCE(
           array_agg(NULLIF(btrim(value), '')) FILTER (WHERE NULLIF(btrim(value), '') IS NOT NULL),
           v_vehicle_capacity_paths
         )
    INTO v_vehicle_capacity_paths
    FROM jsonb_array_elements_text(
      CASE
        WHEN jsonb_typeof(COALESCE(v_policy->'vehicle_capacity_paths', 'null'::jsonb)) = 'array' THEN v_policy->'vehicle_capacity_paths'
        ELSE '[]'::jsonb
      END
    ) AS item(value);

  SELECT COALESCE(
           array_agg(NULLIF(btrim(value), '')) FILTER (WHERE NULLIF(btrim(value), '') IS NOT NULL),
           v_stop_driver_skill_paths
         )
    INTO v_stop_driver_skill_paths
    FROM jsonb_array_elements_text(
      CASE
        WHEN jsonb_typeof(COALESCE(v_policy->'stop_driver_skill_paths', 'null'::jsonb)) = 'array' THEN v_policy->'stop_driver_skill_paths'
        ELSE '[]'::jsonb
      END
    ) AS item(value);

  SELECT COALESCE(
           array_agg(NULLIF(btrim(value), '')) FILTER (WHERE NULLIF(btrim(value), '') IS NOT NULL),
           v_stop_vehicle_skill_paths
         )
    INTO v_stop_vehicle_skill_paths
    FROM jsonb_array_elements_text(
      CASE
        WHEN jsonb_typeof(COALESCE(v_policy->'stop_vehicle_skill_paths', 'null'::jsonb)) = 'array' THEN v_policy->'stop_vehicle_skill_paths'
        ELSE '[]'::jsonb
      END
    ) AS item(value);

  SELECT COALESCE(
           array_agg(NULLIF(btrim(value), '')) FILTER (WHERE NULLIF(btrim(value), '') IS NOT NULL),
           v_stop_capacity_paths
         )
    INTO v_stop_capacity_paths
    FROM jsonb_array_elements_text(
      CASE
        WHEN jsonb_typeof(COALESCE(v_policy->'stop_capacity_paths', 'null'::jsonb)) = 'array' THEN v_policy->'stop_capacity_paths'
        ELSE '[]'::jsonb
      END
    ) AS item(value);

  v_stops := public.route_plan_resolve_stops_v1(v_plan.id);
  IF jsonb_typeof(v_stops) IS DISTINCT FROM 'array' THEN
    v_stops := '[]'::jsonb;
  END IF;
  v_stop_count := jsonb_array_length(v_stops);

  BEGIN
    v_driver_user_id := NULLIF(COALESCE(v_plan.solution->>'driver_user_id', v_plan.inputs->>'driver_user_id', ''), '')::uuid;
  EXCEPTION
    WHEN others THEN
      v_driver_user_id := NULL;
  END;

  BEGIN
    v_vehicle_id := NULLIF(COALESCE(v_plan.solution->>'vehicle_id', v_plan.inputs->>'vehicle_id', ''), '')::uuid;
  EXCEPTION
    WHEN others THEN
      v_vehicle_id := NULL;
  END;

  v_required_driver_skill_keys := public.route_plan_text_array_v1(v_plan.constraints->'required_driver_skill_keys');
  v_required_vehicle_skill_keys := public.route_plan_text_array_v1(v_plan.constraints->'required_vehicle_skill_keys');
  v_capacity_demand := public.route_plan_normalize_numeric_map_v1(v_plan.constraints->'capacity_demand');

  FOR v_stop IN
    SELECT value
    FROM jsonb_array_elements(v_stops) AS value
  LOOP
    v_required_driver_skill_keys := (
      SELECT COALESCE(array_agg(DISTINCT item ORDER BY item), ARRAY[]::text[])
      FROM (
        SELECT unnest(v_required_driver_skill_keys) AS item
        UNION ALL
        SELECT unnest(public.route_plan_collect_text_set_v1(v_stop, v_stop_driver_skill_paths)) AS item
      ) AS merged
      WHERE item IS NOT NULL
    );

    v_required_vehicle_skill_keys := (
      SELECT COALESCE(array_agg(DISTINCT item ORDER BY item), ARRAY[]::text[])
      FROM (
        SELECT unnest(v_required_vehicle_skill_keys) AS item
        UNION ALL
        SELECT unnest(public.route_plan_collect_text_set_v1(v_stop, v_stop_vehicle_skill_paths)) AS item
      ) AS merged
      WHERE item IS NOT NULL
    );

    v_capacity_value := public.route_plan_first_path_value_v1(v_stop, v_stop_capacity_paths);
    IF jsonb_typeof(COALESCE(v_capacity_value, 'null'::jsonb)) = 'object' THEN
      v_capacity_demand := public.route_plan_sum_numeric_maps_v1(
        v_capacity_demand,
        public.route_plan_normalize_numeric_map_v1(v_capacity_value)
      );
    END IF;
  END LOOP;

  IF v_enforce_stop_count_capacity AND v_stop_count_capacity_key IS NOT NULL THEN
    v_capacity_demand := public.route_plan_sum_numeric_maps_v1(
      v_capacity_demand,
      jsonb_build_object(v_stop_count_capacity_key, v_stop_count)
    );
  END IF;

  v_needs_driver_validation := array_length(v_required_driver_skill_keys, 1) IS NOT NULL;
  v_needs_vehicle_validation := (
    array_length(v_required_vehicle_skill_keys, 1) IS NOT NULL
    OR (jsonb_typeof(v_capacity_demand) = 'object' AND v_capacity_demand <> '{}'::jsonb)
  );

  IF v_needs_driver_validation AND v_driver_user_id IS NOT NULL THEN
    SELECT u.*
      INTO v_driver
      FROM public.users u
     WHERE u.id = v_driver_user_id
       AND u.organization_id = v_plan.organization_id
     LIMIT 1;

    SELECT dp.*
      INTO v_driver_profile
      FROM public.driver_profiles dp
     WHERE dp.organization_id = v_plan.organization_id
       AND dp.user_id = v_driver_user_id
     LIMIT 1;

    v_driver_profile_doc := jsonb_build_object(
      'metadata',
      COALESCE(v_driver_profile.metadata, '{}'::jsonb)
    );
    v_driver_skill_keys := public.route_plan_collect_text_set_v1(v_driver_profile_doc, v_driver_skill_paths);
  ELSE
    v_driver_skill_keys := ARRAY[]::text[];
  END IF;

  IF v_needs_vehicle_validation AND v_vehicle_id IS NOT NULL THEN
    SELECT v.*
      INTO v_vehicle
      FROM public.vehicles v
     WHERE v.id = v_vehicle_id
       AND v.organization_id = v_plan.organization_id
     LIMIT 1;

    IF v_vehicle.vehicle_type_id IS NOT NULL THEN
      SELECT vt.*
        INTO v_vehicle_type
        FROM public.vehicle_types vt
       WHERE vt.id = v_vehicle.vehicle_type_id
       LIMIT 1;
    END IF;

    v_vehicle_profile_doc := jsonb_build_object(
      'metadata',
      public.deep_merge_jsonb(
        COALESCE(v_vehicle_type.metadata, '{}'::jsonb),
        COALESCE(v_vehicle.metadata, '{}'::jsonb)
      )
    );
    v_vehicle_skill_keys := public.route_plan_collect_text_set_v1(v_vehicle_profile_doc, v_vehicle_skill_paths);
    v_vehicle_capacity := public.route_plan_normalize_numeric_map_v1(
      public.route_plan_first_path_value_v1(v_vehicle_profile_doc, v_vehicle_capacity_paths)
    );
  ELSE
    v_vehicle_skill_keys := ARRAY[]::text[];
    v_vehicle_capacity := '{}'::jsonb;
  END IF;

  IF v_enabled IS NOT TRUE THEN
    RETURN jsonb_strip_nulls(jsonb_build_object(
      'valid', TRUE,
      'enabled', FALSE,
      'route_plan_id', v_plan.id,
      'organization_id', v_plan.organization_id,
      'branch_id', v_plan.branch_id,
      'planned_date', v_plan.planned_date,
      'stop_count', v_stop_count,
      'driver_user_id', v_driver_user_id,
      'vehicle_id', v_vehicle_id,
      'settings_id', v_policy_row.settings_id,
      'settings_version_id', v_policy_row.settings_version_id,
      'policy_version', COALESCE(v_policy_row.version, 1),
      'required_driver_skill_keys', to_jsonb(v_required_driver_skill_keys),
      'required_vehicle_skill_keys', to_jsonb(v_required_vehicle_skill_keys),
      'capacity_demand', v_capacity_demand,
      'violations', '[]'::jsonb
    ));
  END IF;

  IF v_needs_driver_validation AND v_driver_user_id IS NOT NULL THEN
    IF v_driver.id IS NULL THEN
      v_violations := v_violations || jsonb_build_array(jsonb_build_object(
        'code', 'driver_not_found',
        'message', format('Assigned driver %s was not found.', v_driver_user_id)
      ));
    ELSE
      IF COALESCE(NULLIF(btrim(COALESCE(v_driver.status, '')), ''), '') <> ''
         AND NOT (lower(v_driver.status) = ANY (v_driver_statuses)) THEN
        v_violations := v_violations || jsonb_build_array(jsonb_build_object(
          'code', 'driver_inactive',
          'message', format('Assigned driver %s is not in an allowed status (%s).', v_driver_user_id, array_to_string(v_driver_statuses, ', '))
        ));
      END IF;

      IF v_assigned_driver_user_type IS NOT NULL
         AND lower(COALESCE(NULLIF(btrim(v_driver.user_type), ''), '')) <> v_assigned_driver_user_type THEN
        v_violations := v_violations || jsonb_build_array(jsonb_build_object(
          'code', 'driver_user_type_invalid',
          'message', format('Assigned user %s must have user_type %s for route planning.', v_driver_user_id, v_assigned_driver_user_type)
        ));
      END IF;

      IF v_driver_profile.id IS NOT NULL
         AND lower(COALESCE(NULLIF(btrim(v_driver_profile.status), ''), '')) <> 'active' THEN
        v_violations := v_violations || jsonb_build_array(jsonb_build_object(
          'code', 'driver_profile_inactive',
          'message', format('Assigned driver profile %s is not active.', v_driver_profile.id)
        ));
      END IF;
    END IF;
  END IF;

  IF array_length(v_required_driver_skill_keys, 1) IS NOT NULL THEN
    IF v_driver_user_id IS NULL THEN
      v_violations := v_violations || jsonb_build_array(jsonb_build_object(
        'code', 'driver_required_for_skills',
        'message', 'Driver skill constraints were declared but no driver_user_id is assigned.'
      ));
    ELSE
      SELECT COALESCE(array_agg(skill ORDER BY skill), ARRAY[]::text[])
        INTO v_missing_driver_skill_keys
        FROM (
          SELECT required_skill AS skill
          FROM unnest(v_required_driver_skill_keys) AS required_skill
          EXCEPT
          SELECT available_skill
          FROM unnest(v_driver_skill_keys) AS available_skill
        ) AS missing;

      IF array_length(v_missing_driver_skill_keys, 1) IS NOT NULL THEN
        v_violations := v_violations || jsonb_build_array(jsonb_build_object(
          'code', 'driver_skill_missing',
          'message', format('Assigned driver %s is missing required skill keys: %s.', v_driver_user_id, array_to_string(v_missing_driver_skill_keys, ', ')),
          'missing_skill_keys', to_jsonb(v_missing_driver_skill_keys)
        ));
      END IF;
    END IF;
  END IF;

  IF v_needs_vehicle_validation AND v_vehicle_id IS NOT NULL THEN
    IF v_vehicle.id IS NULL THEN
      v_violations := v_violations || jsonb_build_array(jsonb_build_object(
        'code', 'vehicle_not_found',
        'message', format('Assigned vehicle %s was not found.', v_vehicle_id)
      ));
    ELSE
      IF COALESCE(v_vehicle.is_active, TRUE) IS NOT TRUE THEN
        v_violations := v_violations || jsonb_build_array(jsonb_build_object(
          'code', 'vehicle_inactive',
          'message', format('Assigned vehicle %s is not active.', v_vehicle_id)
        ));
      END IF;

      IF COALESCE(NULLIF(btrim(COALESCE(v_vehicle.status, '')), ''), '') <> ''
         AND NOT (lower(v_vehicle.status) = ANY (v_vehicle_statuses)) THEN
        v_violations := v_violations || jsonb_build_array(jsonb_build_object(
          'code', 'vehicle_status_invalid',
          'message', format('Assigned vehicle %s is not in an allowed status (%s).', v_vehicle_id, array_to_string(v_vehicle_statuses, ', '))
        ));
      END IF;
    END IF;
  END IF;

  IF array_length(v_required_vehicle_skill_keys, 1) IS NOT NULL THEN
    IF v_vehicle_id IS NULL THEN
      v_violations := v_violations || jsonb_build_array(jsonb_build_object(
        'code', 'vehicle_required_for_skills',
        'message', 'Vehicle skill constraints were declared but no vehicle_id is assigned.'
      ));
    ELSE
      SELECT COALESCE(array_agg(skill ORDER BY skill), ARRAY[]::text[])
        INTO v_missing_vehicle_skill_keys
        FROM (
          SELECT required_skill AS skill
          FROM unnest(v_required_vehicle_skill_keys) AS required_skill
          EXCEPT
          SELECT available_skill
          FROM unnest(v_vehicle_skill_keys) AS available_skill
        ) AS missing;

      IF array_length(v_missing_vehicle_skill_keys, 1) IS NOT NULL THEN
        v_violations := v_violations || jsonb_build_array(jsonb_build_object(
          'code', 'vehicle_skill_missing',
          'message', format('Assigned vehicle %s is missing required skill keys: %s.', v_vehicle_id, array_to_string(v_missing_vehicle_skill_keys, ', ')),
          'missing_skill_keys', to_jsonb(v_missing_vehicle_skill_keys)
        ));
      END IF;
    END IF;
  END IF;

  IF jsonb_typeof(v_capacity_demand) = 'object' AND v_capacity_demand <> '{}'::jsonb THEN
    IF v_vehicle_id IS NULL THEN
      v_violations := v_violations || jsonb_build_array(jsonb_build_object(
        'code', 'vehicle_required_for_capacity',
        'message', 'Capacity demand was declared but no vehicle_id is assigned.'
      ));
    ELSE
      FOR v_capacity_entry IN
        SELECT key, value
        FROM jsonb_each(v_capacity_demand)
      LOOP
        BEGIN
          v_capacity_required := NULLIF(v_capacity_entry.value::text, '')::NUMERIC;
        EXCEPTION
          WHEN others THEN
            v_capacity_required := NULL;
        END;

        BEGIN
          v_capacity_limit := NULLIF(v_vehicle_capacity->>v_capacity_entry.key, '')::NUMERIC;
        EXCEPTION
          WHEN others THEN
            v_capacity_limit := NULL;
        END;

        IF COALESCE(v_capacity_required, 0) <= 0 THEN
          CONTINUE;
        END IF;

        IF v_capacity_limit IS NULL THEN
          v_violations := v_violations || jsonb_build_array(jsonb_build_object(
            'code', 'vehicle_capacity_missing',
            'message', format('Assigned vehicle %s does not declare capacity key %s required by the route plan.', v_vehicle_id, v_capacity_entry.key),
            'capacity_key', v_capacity_entry.key
          ));
        ELSIF v_capacity_required > v_capacity_limit THEN
          v_violations := v_violations || jsonb_build_array(jsonb_build_object(
            'code', 'vehicle_capacity_exceeded',
            'message', format('Assigned vehicle %s capacity %s (%s) is below required demand %s.', v_vehicle_id, v_capacity_entry.key, v_capacity_limit, v_capacity_required),
            'capacity_key', v_capacity_entry.key,
            'required', v_capacity_required,
            'available', v_capacity_limit
          ));
        END IF;
      END LOOP;
    END IF;
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'valid', jsonb_array_length(v_violations) = 0,
    'enabled', TRUE,
    'route_plan_id', v_plan.id,
    'organization_id', v_plan.organization_id,
    'branch_id', v_plan.branch_id,
    'planned_date', v_plan.planned_date,
    'stop_count', v_stop_count,
    'driver_user_id', v_driver_user_id,
    'vehicle_id', v_vehicle_id,
    'required_driver_skill_keys', to_jsonb(v_required_driver_skill_keys),
    'required_vehicle_skill_keys', to_jsonb(v_required_vehicle_skill_keys),
    'driver_skill_keys', to_jsonb(v_driver_skill_keys),
    'vehicle_skill_keys', to_jsonb(v_vehicle_skill_keys),
    'capacity_demand', v_capacity_demand,
    'vehicle_capacity', v_vehicle_capacity,
    'settings_id', v_policy_row.settings_id,
    'settings_version_id', v_policy_row.settings_version_id,
    'policy_version', COALESCE(v_policy_row.version, 1),
    'validated_at', now(),
    'violations', v_violations
  ));
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_route_run_v1(p_input jsonb)
 RETURNS TABLE(route_run_id uuid, stop_ids uuid[], created boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_input JSONB := COALESCE(p_input, '{}'::jsonb);
  v_created BOOLEAN := TRUE;

  v_org_id UUID := NULL;
  v_branch_id UUID := NULL;
  v_driver_user_id UUID := NULL;
  v_vehicle_id UUID := NULL;

  v_status TEXT := NULL;
  v_planned_date DATE := NULL;
  v_planned_start_at TIMESTAMPTZ := NULL;
  v_planned_end_at TIMESTAMPTZ := NULL;

  v_idempotency_key TEXT := NULL;
  v_idempotency_hash TEXT := NULL;
  v_existing_hash TEXT := NULL;

  v_metadata JSONB := '{}'::jsonb;
  v_stops JSONB := NULL;

  v_run_id UUID := NULL;
  v_stop_ids UUID[] := '{}'::uuid[];

  v_item JSONB;
  v_seq INT := 0;

  v_client_id UUID := NULL;
  v_shipment_id UUID := NULL;
  v_stop_kind TEXT := NULL;
  v_sequence_order INT := NULL;
  v_win_start TIMESTAMPTZ := NULL;
  v_win_end TIMESTAMPTZ := NULL;
  v_stop_metadata JSONB := '{}'::jsonb;
BEGIN
  IF jsonb_typeof(v_input) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'create_route_run_v1 expects JSON object input' USING ERRCODE = '23514';
  END IF;

  BEGIN v_org_id := NULLIF(v_input->>'organization_id', '')::UUID; EXCEPTION WHEN others THEN v_org_id := NULL; END;
  BEGIN v_branch_id := NULLIF(v_input->>'branch_id', '')::UUID; EXCEPTION WHEN others THEN v_branch_id := NULL; END;
  BEGIN v_driver_user_id := NULLIF(v_input->>'driver_user_id', '')::UUID; EXCEPTION WHEN others THEN v_driver_user_id := NULL; END;
  BEGIN v_vehicle_id := NULLIF(v_input->>'vehicle_id', '')::UUID; EXCEPTION WHEN others THEN v_vehicle_id := NULL; END;

  v_status := lower(NULLIF(btrim(COALESCE(v_input->>'status', '')), ''));
  BEGIN v_planned_date := NULLIF(v_input->>'planned_date', '')::date; EXCEPTION WHEN others THEN v_planned_date := NULL; END;
  BEGIN v_planned_start_at := NULLIF(v_input->>'planned_start_at', '')::timestamptz; EXCEPTION WHEN others THEN v_planned_start_at := NULL; END;
  BEGIN v_planned_end_at := NULLIF(v_input->>'planned_end_at', '')::timestamptz; EXCEPTION WHEN others THEN v_planned_end_at := NULL; END;

  v_idempotency_key := NULLIF(btrim(COALESCE(v_input->>'idempotency_key', '')), '');
  v_metadata := COALESCE(v_input->'metadata', '{}'::jsonb);
  IF jsonb_typeof(v_metadata) IS DISTINCT FROM 'object' THEN
    v_metadata := '{}'::jsonb;
  END IF;

  v_stops := v_input->'stops';

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'create_route_run_v1 missing organization_id' USING ERRCODE = '23514';
  END IF;
  IF v_stops IS NULL THEN
    RAISE EXCEPTION 'create_route_run_v1 missing stops' USING ERRCODE = '23514';
  END IF;
  IF jsonb_typeof(v_stops) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'create_route_run_v1 expects stops as JSON array' USING ERRCODE = '23514';
  END IF;
  IF jsonb_array_length(v_stops) < 1 THEN
    RAISE EXCEPTION 'create_route_run_v1 requires at least one stop' USING ERRCODE = '23514';
  END IF;

  -- A record of another organization counts as missing, in the words of the triggers on route_runs and route_stops.
  IF v_branch_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.branches b WHERE b.id = v_branch_id AND b.organization_id = v_org_id) THEN
    RAISE EXCEPTION 'route_runs: branch % not found', v_branch_id USING ERRCODE = '23503';
  END IF;
  IF v_vehicle_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.vehicles v WHERE v.id = v_vehicle_id AND v.organization_id = v_org_id) THEN
    RAISE EXCEPTION 'route_runs: vehicle % not found', v_vehicle_id USING ERRCODE = '23503';
  END IF;
  IF v_driver_user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = v_driver_user_id AND u.organization_id = v_org_id) THEN
    RAISE EXCEPTION 'route_runs: user % not found', v_driver_user_id USING ERRCODE = '23503';
  END IF;

  -- Stable idempotency hash for mismatch detection on retries.
  v_idempotency_hash := encode(digest(v_input::text, 'sha256'), 'hex');

  IF v_idempotency_key IS NOT NULL THEN
    INSERT INTO public.route_runs (
      organization_id,
      branch_id,
      driver_user_id,
      vehicle_id,
      status,
      planned_date,
      planned_start_at,
      planned_end_at,
      metadata,
      idempotency_key,
      idempotency_hash
    )
    VALUES (
      v_org_id,
      v_branch_id,
      v_driver_user_id,
      v_vehicle_id,
      COALESCE(v_status, 'planned'),
      v_planned_date,
      v_planned_start_at,
      v_planned_end_at,
      v_metadata,
      v_idempotency_key,
      v_idempotency_hash
    )
    ON CONFLICT (organization_id, idempotency_key) DO NOTHING
    RETURNING id INTO v_run_id;

    IF v_run_id IS NULL THEN
      SELECT rr.id, rr.idempotency_hash
        INTO v_run_id, v_existing_hash
        FROM public.route_runs rr
       WHERE rr.organization_id = v_org_id
         AND rr.idempotency_key = v_idempotency_key
       LIMIT 1;

      IF v_run_id IS NULL THEN
        RAISE EXCEPTION 'create_route_run_v1 idempotency_key collision but row missing (org %, key %)', v_org_id, v_idempotency_key
          USING ERRCODE = '23514';
      END IF;

      IF v_existing_hash IS DISTINCT FROM v_idempotency_hash THEN
        RAISE EXCEPTION 'create_route_run_v1 idempotency_key reuse with different payload (org %, key %)', v_org_id, v_idempotency_key
          USING ERRCODE = '23514';
      END IF;

      v_created := FALSE;
    END IF;
  ELSE
    INSERT INTO public.route_runs (
      organization_id,
      branch_id,
      driver_user_id,
      vehicle_id,
      status,
      planned_date,
      planned_start_at,
      planned_end_at,
      metadata
    )
    VALUES (
      v_org_id,
      v_branch_id,
      v_driver_user_id,
      v_vehicle_id,
      COALESCE(v_status, 'planned'),
      v_planned_date,
      v_planned_start_at,
      v_planned_end_at,
      v_metadata
    )
    RETURNING id INTO v_run_id;
  END IF;

  IF v_run_id IS NULL THEN
    RAISE EXCEPTION 'create_route_run_v1 failed to create route_run' USING ERRCODE = '23514';
  END IF;

  -- Insert stops (idempotent via route_stops unique constraints).
  FOR v_item IN
    SELECT value
    FROM jsonb_array_elements(v_stops) AS t(value)
  LOOP
    v_seq := v_seq + 1;
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'create_route_run_v1 stop at index % must be JSON object', v_seq USING ERRCODE = '23514';
    END IF;

    BEGIN v_client_id := NULLIF(v_item->>'client_id', '')::UUID; EXCEPTION WHEN others THEN v_client_id := NULL; END;
    BEGIN v_shipment_id := NULLIF(v_item->>'shipment_id', '')::UUID; EXCEPTION WHEN others THEN v_shipment_id := NULL; END;
    v_stop_kind := lower(NULLIF(btrim(COALESCE(v_item->>'stop_kind', '')), ''));
    BEGIN v_sequence_order := NULLIF(v_item->>'sequence_order', '')::int; EXCEPTION WHEN others THEN v_sequence_order := NULL; END;
    BEGIN v_win_start := NULLIF(v_item->>'planned_window_start_at', '')::timestamptz; EXCEPTION WHEN others THEN v_win_start := NULL; END;
    BEGIN v_win_end := NULLIF(v_item->>'planned_window_end_at', '')::timestamptz; EXCEPTION WHEN others THEN v_win_end := NULL; END;
    v_stop_metadata := COALESCE(v_item->'metadata', '{}'::jsonb);
    IF jsonb_typeof(v_stop_metadata) IS DISTINCT FROM 'object' THEN
      v_stop_metadata := '{}'::jsonb;
    END IF;

    IF v_client_id IS NULL THEN
      RAISE EXCEPTION 'create_route_run_v1 stop % missing client_id', v_seq USING ERRCODE = '23514';
    END IF;
    IF v_shipment_id IS NULL THEN
      RAISE EXCEPTION 'create_route_run_v1 stop % missing shipment_id', v_seq USING ERRCODE = '23514';
    END IF;
    IF v_stop_kind IS NULL THEN
      v_stop_kind := 'delivery';
    END IF;
    IF v_sequence_order IS NULL OR v_sequence_order < 1 THEN
      v_sequence_order := v_seq;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM public.clients c WHERE c.id = v_client_id AND c.organization_id = v_org_id) THEN
      RAISE EXCEPTION 'route_stops: client % not found', v_client_id USING ERRCODE = '23503';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.shipments s WHERE s.id = v_shipment_id AND s.client_id = v_client_id AND s.organization_id = v_org_id) THEN
      RAISE EXCEPTION 'route_stops: shipment % not found for client %', v_shipment_id, v_client_id USING ERRCODE = '23503';
    END IF;

    INSERT INTO public.route_stops (
      organization_id,
      route_run_id,
      client_id,
      shipment_id,
      stop_kind,
      sequence_order,
      planned_window_start_at,
      planned_window_end_at,
      metadata
    ) VALUES (
      v_org_id,
      v_run_id,
      v_client_id,
      v_shipment_id,
      v_stop_kind,
      v_sequence_order,
      v_win_start,
      v_win_end,
      v_stop_metadata
    )
    ON CONFLICT DO NOTHING;
  END LOOP;

  SELECT COALESCE(array_agg(rs.id ORDER BY rs.sequence_order), '{}'::uuid[])
    INTO v_stop_ids
    FROM public.route_stops rs
   WHERE rs.route_run_id = v_run_id;

  route_run_id := v_run_id;
  stop_ids := v_stop_ids;
  created := v_created;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_task_enqueue_many_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_meta JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);

  v_context_key TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'context_key', '')), ''), 'tasks_many');
  v_items_path TEXT := NULLIF(btrim(COALESCE(v_meta->>'items_jsonpath', '')), '');
  v_task_type_key TEXT := lower(NULLIF(btrim(COALESCE(v_meta->>'task_type_key', '')), ''));
  v_resource_type TEXT := lower(NULLIF(btrim(COALESCE(v_meta->>'resource_type', '')), ''));
  v_actor_system TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'actor_system', '')), ''), 'workflow_engine');
  v_idempotency_prefix TEXT := COALESCE(
    NULLIF(btrim(COALESCE(v_meta->>'idempotency_prefix', '')), ''),
    NULLIF(btrim(COALESCE(v_ctx->>'idempotency_key', '')), ''),
    format('workflow_run:%s:step:%s', p_run.id, p_step.id)
  );

  v_org_id UUID := NULL;
  v_items JSONB := NULL;
  v_item JSONB;

  v_i INT := 0;
  v_resource_id UUID := NULL;
  v_idempotency_key TEXT := NULL;

  v_task_metadata_base JSONB := COALESCE(v_meta->'task_metadata', '{}'::jsonb);
  v_task_metadata JSONB := '{}'::jsonb;

  v_created RECORD;

  v_task_ids UUID[] := '{}'::uuid[];
  v_task_event_ids UUID[] := '{}'::uuid[];
  v_task_workflow_run_ids UUID[] := '{}'::uuid[];

  v_prev_claims TEXT := COALESCE(current_setting('request.jwt.claims', true), '');
  v_prev_role TEXT := COALESCE(current_setting('request.jwt.claim.role', true), '');
  v_service_claims JSONB := '{}'::jsonb;

  v_resp public.workflow_handler_response;
BEGIN
  PERFORM set_config('search_path', 'public, workflow_handlers, extensions, pg_temp', true);

  IF v_items_path IS NULL THEN
    RAISE EXCEPTION 'task_enqueue_many: missing metadata.items_jsonpath (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;
  IF v_task_type_key IS NULL THEN
    RAISE EXCEPTION 'task_enqueue_many: missing metadata.task_type_key (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;
  IF v_resource_type IS NULL THEN
    RAISE EXCEPTION 'task_enqueue_many: missing metadata.resource_type (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;

  BEGIN v_org_id := NULLIF(v_ctx->>'organization_id', '')::uuid; EXCEPTION WHEN others THEN v_org_id := NULL; END;
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'task_enqueue_many: organization_id missing from workflow context (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;

  v_items := public.safe_jsonpath_query_first(v_ctx, v_items_path);
  IF v_items IS NULL OR jsonb_typeof(v_items) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'task_enqueue_many: items_jsonpath did not resolve to array (path=% workflow_run_id=% step_id=%)', v_items_path, p_run.id, p_step.id;
  END IF;

  IF jsonb_typeof(v_task_metadata_base) IS DISTINCT FROM 'object' THEN
    v_task_metadata_base := '{}'::jsonb;
  END IF;

  BEGIN
    v_service_claims := NULLIF(v_prev_claims, '')::jsonb;
  EXCEPTION
    WHEN others THEN
      v_service_claims := '{}'::jsonb;
  END;
  IF jsonb_typeof(v_service_claims) IS DISTINCT FROM 'object' THEN
    v_service_claims := '{}'::jsonb;
  END IF;
  v_service_claims := v_service_claims || jsonb_build_object('role', 'service_role');

  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claims', v_service_claims::text, true);

  FOR v_item IN
    SELECT value
    FROM jsonb_array_elements(v_items) AS t(value)
  LOOP
    v_i := v_i + 1;

    v_resource_id := NULL;
    IF jsonb_typeof(v_item) = 'string' THEN
      BEGIN v_resource_id := NULLIF(trim(both '"' FROM v_item::text), '')::uuid; EXCEPTION WHEN others THEN v_resource_id := NULL; END;
    ELSIF jsonb_typeof(v_item) = 'object' THEN
      BEGIN v_resource_id := NULLIF(v_item->>'resource_id', '')::uuid; EXCEPTION WHEN others THEN v_resource_id := NULL; END;
    END IF;

    IF v_resource_id IS NULL THEN
      RAISE EXCEPTION 'task_enqueue_many: item % missing resource_id/uuid', v_i USING ERRCODE = '23514';
    END IF;

    v_idempotency_key := format('%s:item:%s', v_idempotency_prefix, v_resource_id);

    v_task_metadata := public.jsonb_deep_merge(
      v_task_metadata_base,
      jsonb_strip_nulls(jsonb_build_object(
        'parent_workflow_run_id', p_run.id,
        'parent_workflow_step_id', p_step.id,
        'fanout_index', v_i
      ))
    );

    IF v_task_type_key = 'route_stop_execute' AND v_resource_type = 'route_stop' THEN
      v_task_metadata := public.jsonb_deep_merge(
        v_task_metadata - 'address',
        public.route_stop_task_contact_metadata_v1(public.workflow_run_record_id_v1(p_run, 'public.route_stops', v_resource_id::text))
      );
    END IF;

    SELECT *
      INTO v_created
      FROM public.create_task_system_v1(
        jsonb_strip_nulls(jsonb_build_object(
          'task_type_key', v_task_type_key,
          'context', jsonb_build_object('organization_id', v_org_id),
          'resource_type', v_resource_type,
          'resource_id', v_resource_id,
          'idempotency_key', v_idempotency_key,
          'metadata', v_task_metadata,
          'actor_system', v_actor_system
        ))
      )
      LIMIT 1;

    IF v_created.task_id IS NULL THEN
      RAISE EXCEPTION 'task_enqueue_many: create_task_system_v1 returned NULL task_id (idx=% resource_id=%)', v_i, v_resource_id
        USING ERRCODE = '23514';
    END IF;

    v_task_ids := array_append(v_task_ids, v_created.task_id);
    v_task_event_ids := array_append(v_task_event_ids, v_created.task_event_id);
    v_task_workflow_run_ids := array_append(v_task_workflow_run_ids, v_created.workflow_run_id);
  END LOOP;

  PERFORM set_config('request.jwt.claims', v_prev_claims, true);
  PERFORM set_config('request.jwt.claim.role', v_prev_role, true);

  v_resp.status := 'completed';
  v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'count', v_i,
    'task_ids', to_jsonb(v_task_ids),
    'task_event_ids', to_jsonb(v_task_event_ids),
    'task_workflow_run_ids', to_jsonb(v_task_workflow_run_ids)
  ));
  v_resp.context_patch := jsonb_build_object(
    v_context_key,
    jsonb_strip_nulls(jsonb_build_object(
      'count', v_i,
      'task_ids', to_jsonb(v_task_ids),
      'task_event_ids', to_jsonb(v_task_event_ids),
      'task_workflow_run_ids', to_jsonb(v_task_workflow_run_ids)
    ))
  );

  RETURN v_resp;
EXCEPTION
  WHEN others THEN
    PERFORM set_config('request.jwt.claims', v_prev_claims, true);
    PERFORM set_config('request.jwt.claim.role', v_prev_role, true);
    RAISE;
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_task_system_v1(p_payload jsonb)
 RETURNS TABLE(task_id uuid, task_event_id uuid, workflow_run_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_input JSONB := COALESCE(p_payload, '{}'::jsonb);
  v_claims JSONB := NULL;
  v_role TEXT := NULL;

  v_task_type_key TEXT := NULL;
  v_context JSONB := '{}'::jsonb;
  v_resource_type TEXT := NULL;
  v_resource_id UUID := NULL;
  v_queue_key TEXT := NULL;
  v_priority INT := NULL;
  v_sla_minutes INT := NULL;
  v_idempotency_key TEXT := NULL;
  v_metadata JSONB := '{}'::jsonb;
  v_actor_system TEXT := NULL;
  v_dispatch_exception_reason TEXT := NULL;
  v_followup_action_id UUID := NULL;
  v_followup_action RECORD;
  v_followup_action_data JSONB := '{}'::jsonb;
  v_followup_action_service_type TEXT := NULL;
  v_service_type TEXT := NULL;
  v_exception_notes TEXT := NULL;
  v_evidence_artifact_ids JSONB := NULL;
  v_allowed_ndr_actions JSONB := NULL;
  v_route_stop_id UUID := NULL;

  v_prev_actor_system TEXT := COALESCE(current_setting('app.actor_system', true), '');
  v_prev_claims TEXT := COALESCE(current_setting('request.jwt.claims', true), '');
  v_prev_role TEXT := COALESCE(current_setting('request.jwt.claim.role', true), '');
  v_prev_sub TEXT := COALESCE(current_setting('request.jwt.claim.sub', true), '');
  v_service_claims JSONB := '{}'::jsonb;
  v_prev_actor_user_id TEXT := COALESCE(current_setting('app.actor_user_id', true), '');
  v_org_id UUID := NULL;
  v_task_type RECORD;
  v_assignment_defaults JSONB := '{}'::jsonb;
BEGIN
  IF jsonb_typeof(v_input) <> 'object' THEN
    RAISE EXCEPTION 'create_task_system_v1 expects JSON object input' USING ERRCODE = '23514';
  END IF;

  BEGIN
    v_claims := current_setting('request.jwt.claims', true)::jsonb;
  EXCEPTION
    WHEN others THEN
      v_claims := NULL;
  END;
  v_role := NULLIF(btrim(COALESCE(v_claims->>'role', '')), '');

  IF session_user IS DISTINCT FROM 'postgres'
     AND session_user IS DISTINCT FROM 'supabase_admin'
     AND v_role IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'create_task_system_v1 requires service_role context';
  END IF;

  v_task_type_key := lower(NULLIF(btrim(COALESCE(v_input->>'task_type_key', '')), ''));
  IF v_task_type_key IS NULL THEN
    RAISE EXCEPTION 'create_task_system_v1 requires task_type_key' USING ERRCODE = '23514';
  END IF;

  v_context := COALESCE(v_input->'context', '{}'::jsonb);
  v_resource_type := NULLIF(btrim(COALESCE(v_input->>'resource_type', '')), '');
  BEGIN
    v_resource_id := NULLIF(v_input->>'resource_id', '')::uuid;
  EXCEPTION
    WHEN others THEN
      v_resource_id := NULL;
  END;
  v_queue_key := NULLIF(btrim(COALESCE(v_input->>'queue_key', '')), '');
  BEGIN
    v_priority := NULLIF(v_input->>'priority', '')::int;
  EXCEPTION
    WHEN others THEN
      v_priority := NULL;
  END;
  BEGIN
    v_sla_minutes := NULLIF(v_input->>'sla_minutes', '')::int;
  EXCEPTION
    WHEN others THEN
      v_sla_minutes := NULL;
  END;
  v_idempotency_key := NULLIF(btrim(COALESCE(v_input->>'idempotency_key', '')), '');
  v_metadata := COALESCE(v_input->'metadata', '{}'::jsonb);
  v_actor_system := NULLIF(btrim(COALESCE(v_input->>'actor_system', '')), '');

  BEGIN
    v_org_id := NULLIF(v_context->>'organization_id', '')::uuid;
  EXCEPTION
    WHEN others THEN
      v_org_id := NULL;
  END;

  IF v_org_id IS NOT NULL THEN
    PERFORM public.ensure_task_type_from_catalog_v1(v_org_id, v_task_type_key, v_context);

    SELECT
      tt.id,
      tt.default_queue_key,
      tt.metadata
      INTO v_task_type
      FROM public.task_types tt
     WHERE tt.organization_id = v_org_id
       AND tt.key = v_task_type_key
     LIMIT 1;

    IF jsonb_typeof(COALESCE(v_task_type.metadata, '{}'::jsonb)) = 'object'
       AND jsonb_typeof(COALESCE(v_task_type.metadata, '{}'::jsonb)->'assignment_defaults') = 'object' THEN
      v_assignment_defaults := COALESCE(v_task_type.metadata, '{}'::jsonb)->'assignment_defaults';
    END IF;

    IF v_queue_key IS NULL THEN
      v_queue_key := NULLIF(btrim(COALESCE(v_assignment_defaults->>'queue_key', '')), '');
    END IF;

    IF v_sla_minutes IS NULL THEN
      BEGIN
        v_sla_minutes := NULLIF(v_assignment_defaults->>'sla_minutes', '')::int;
      EXCEPTION
        WHEN others THEN
          v_sla_minutes := NULL;
      END;
    END IF;

    IF jsonb_typeof(v_metadata) IS DISTINCT FROM 'object' THEN
      v_metadata := '{}'::jsonb;
    END IF;

    IF jsonb_typeof(COALESCE(v_metadata->'assignment_defaults', 'null'::jsonb)) IS DISTINCT FROM 'object'
       AND jsonb_typeof(v_assignment_defaults) = 'object'
       AND v_assignment_defaults <> '{}'::jsonb THEN
      v_metadata := jsonb_set(v_metadata, '{assignment_defaults}', v_assignment_defaults, TRUE);
    END IF;
  END IF;

  IF jsonb_typeof(v_metadata) IS DISTINCT FROM 'object' THEN
    v_metadata := '{}'::jsonb;
  END IF;

  IF v_task_type_key = 'dispatch_exception_review' THEN
    v_dispatch_exception_reason := NULLIF(
      btrim(
        COALESCE(
          v_metadata->>'dispatch_exception_reason',
          v_context->>'dispatch_exception_reason',
          v_context->>'outcome_reason',
          v_input->>'status_reason',
          ''
        )
      ),
      ''
    );

    BEGIN
      v_followup_action_id := COALESCE(
        NULLIF(v_metadata->>'shipment_action_id', '')::uuid,
        NULLIF(v_context->>'shipment_action_id', '')::uuid
      );
    EXCEPTION
      WHEN others THEN
        v_followup_action_id := NULL;
    END;

    BEGIN
      v_route_stop_id := COALESCE(
        NULLIF(v_metadata->>'route_stop_id', '')::uuid,
        NULLIF(v_context->>'route_stop_id', '')::uuid
      );
    EXCEPTION
      WHEN others THEN
        v_route_stop_id := NULL;
    END;

    IF v_followup_action_id IS NOT NULL THEN
      SELECT
        sa.id AS shipment_action_id,
        sa.action_data,
        s.service_type
        INTO v_followup_action
       FROM public.shipment_actions sa
       LEFT JOIN public.shipments s
         ON s.id = sa.shipment_id
        AND s.client_id = sa.client_id
        AND s.organization_id = sa.organization_id
       WHERE sa.id = v_followup_action_id
         AND sa.organization_id = v_org_id
       LIMIT 1;

      v_followup_action_data := COALESCE(v_followup_action.action_data, '{}'::jsonb);
      v_followup_action_service_type := v_followup_action.service_type;
    END IF;

    v_service_type := NULLIF(
      btrim(
        COALESCE(
          v_metadata->>'service_type',
          v_context->>'service_type',
          v_followup_action_data->'task_event_payload'->>'service_type',
          v_followup_action_service_type,
          ''
        )
      ),
      ''
    );
    v_exception_notes := NULLIF(
      btrim(
        COALESCE(
          v_metadata->>'exception_notes',
          v_context->>'exception_notes',
          v_followup_action_data->'task_event_payload'->>'exception_notes',
          v_followup_action_data->'task_event_payload'->>'notes',
          ''
        )
      ),
      ''
    );
    v_evidence_artifact_ids := COALESCE(
      v_metadata->'evidence_artifact_ids',
      v_context->'evidence_artifact_ids',
      v_followup_action_data->'artifact_ids'
    );
    v_allowed_ndr_actions := COALESCE(
      v_metadata->'allowed_ndr_actions',
      v_context->'allowed_ndr_actions',
      v_followup_action_data->'task_event_payload'->'allowed_ndr_actions'
    );

    IF v_dispatch_exception_reason IS NOT NULL THEN
      v_metadata := v_metadata || jsonb_build_object('dispatch_exception_reason', v_dispatch_exception_reason);
    END IF;
    IF v_followup_action_id IS NOT NULL THEN
      v_metadata := v_metadata || jsonb_build_object('shipment_action_id', v_followup_action_id);
    END IF;
    IF v_route_stop_id IS NULL THEN
      BEGIN
        v_route_stop_id := NULLIF(v_followup_action_data->>'route_stop_id', '')::uuid;
      EXCEPTION
        WHEN others THEN
          v_route_stop_id := NULL;
      END;
    END IF;
    IF v_route_stop_id IS NOT NULL THEN
      v_metadata := v_metadata || jsonb_build_object('route_stop_id', v_route_stop_id);
    END IF;
    IF v_service_type IS NOT NULL THEN
      v_metadata := v_metadata || jsonb_build_object('service_type', v_service_type);
    END IF;
    IF v_exception_notes IS NOT NULL THEN
      v_metadata := v_metadata || jsonb_build_object('exception_notes', v_exception_notes);
    END IF;
    IF jsonb_typeof(v_evidence_artifact_ids) = 'array' THEN
      v_metadata := v_metadata || jsonb_build_object('evidence_artifact_ids', v_evidence_artifact_ids);
    END IF;
    IF jsonb_typeof(v_allowed_ndr_actions) = 'array' THEN
      v_metadata := v_metadata || jsonb_build_object('allowed_ndr_actions', v_allowed_ndr_actions);
    END IF;
    v_metadata := jsonb_strip_nulls(v_metadata);
  END IF;

  v_service_claims := COALESCE(v_claims, '{}'::jsonb);
  IF jsonb_typeof(v_service_claims) IS DISTINCT FROM 'object' THEN
    v_service_claims := '{}'::jsonb;
  END IF;
  v_service_claims := (v_service_claims - 'sub') || jsonb_build_object('role', 'service_role');

  PERFORM set_config('app.actor_system', COALESCE(v_actor_system, ''), true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claims', v_service_claims::text, true);
  BEGIN
    PERFORM set_config('app.actor_user_id', COALESCE(
      NULLIF(v_prev_sub, ''), NULLIF(v_claims->>'sub', ''), v_prev_actor_user_id
    ), true);
    RETURN QUERY
    SELECT *
      FROM public.create_task_v1(
        v_task_type_key,
        v_context,
        v_resource_type,
        v_resource_id,
        v_queue_key,
        v_priority,
        v_sla_minutes,
        v_idempotency_key,
        v_metadata
      );
  EXCEPTION
    WHEN others THEN
      PERFORM set_config('request.jwt.claims', v_prev_claims, true);
      PERFORM set_config('request.jwt.claim.role', v_prev_role, true);
      PERFORM set_config('request.jwt.claim.sub', v_prev_sub, true);
      PERFORM set_config('app.actor_system', v_prev_actor_system, true);
      RAISE;
  END;

  PERFORM set_config('request.jwt.claims', v_prev_claims, true);
  PERFORM set_config('request.jwt.claim.role', v_prev_role, true);
  PERFORM set_config('request.jwt.claim.sub', v_prev_sub, true);
  PERFORM set_config('app.actor_system', v_prev_actor_system, true);
  PERFORM set_config('app.actor_user_id', v_prev_actor_user_id, true);
END;
$function$;

CREATE OR REPLACE FUNCTION public.tg_tasks_route_stop_contact_metadata_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_task_type_key TEXT := NULL;
BEGIN
  IF lower(COALESCE(NEW.resource_type, '')) <> 'route_stop' OR NEW.resource_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT tt.key
    INTO v_task_type_key
    FROM public.task_types tt
   WHERE tt.id = NEW.task_type_id
   LIMIT 1;

  IF lower(COALESCE(v_task_type_key, '')) <> 'route_stop_execute' THEN
    RETURN NEW;
  END IF;

  IF NEW.metadata IS NULL OR jsonb_typeof(NEW.metadata) IS DISTINCT FROM 'object' THEN
    NEW.metadata := '{}'::jsonb;
  END IF;

  -- A task that moves to another stop keeps nothing of the previous one.
  IF TG_OP = 'UPDATE' AND NEW.resource_id IS DISTINCT FROM OLD.resource_id THEN
    NEW.metadata := NEW.metadata - ARRAY['route_run_id', 'route_stop_id', 'branch_id', 'client_id', 'sender_id', 'route_stop', 'customer', 'contact', 'support_contacts'];
  END IF;

  NEW.metadata := public.jsonb_deep_merge(
    NEW.metadata - 'address',
    -- Contact details of a stop go only to a task of the same organization.
    public.route_stop_task_contact_metadata_v1((SELECT rs.id FROM public.route_stops rs WHERE rs.id = NEW.resource_id AND rs.organization_id = NEW.organization_id))
  );

  RETURN NEW;
END;
$function$;

COMMIT;
