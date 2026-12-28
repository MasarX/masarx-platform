-- The route stop, dispatch exception and route plan steps of a workflow act only on records of the organization of the run.
-- Continues 20261227206000 with its helper workflow_run_record_id_v1. Any other id counts as missing:
--
--   * route_stop_finalize: the active version checks the stop once, before the versions that it calls;
--   * the proof of a delivery goes only to the shipment of that stop, whichever task event the run names;
--   * the history names a person only if they belong to the organization or the platform;
--   * dispatch_exception_resolution_apply checks the review task and its shipment, route_plan_apply checks the plan;
--   * a task for a stop gets the contact details of the stop only if both belong to the same organization.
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
    WHERE (sa.action_data->>'task_event_id') = v_task_event_id::text
      AND sa.shipment_id = (SELECT rs.shipment_id FROM public.route_stops rs WHERE rs.id = v_route_stop_id)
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

  -- The stops follow the plan: route_stops accepts no shipment of another organization.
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

  NEW.metadata := public.jsonb_deep_merge(
    NEW.metadata - 'address',
    -- Contact details of a stop go only to a task of the same organization.
    public.route_stop_task_contact_metadata_v1((SELECT rs.id FROM public.route_stops rs WHERE rs.id = NEW.resource_id AND rs.organization_id = NEW.organization_id))
  );

  RETURN NEW;
END;
$function$;

COMMIT;
