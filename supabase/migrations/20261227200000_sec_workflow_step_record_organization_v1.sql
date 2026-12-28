-- A workflow run gets its organization once, when it is created, and keeps it. Its steps load records only from it.
-- This extends the rule of 20261226151300 from the template of a run to the run itself:
--
--   * workflow_runs_keep_organization_v1, a trigger on workflow_runs, covers every function that starts a run or rewrites
--     its context. It settles the organization from the context, else the template, else the signed-in caller, else the
--     client named at the start, and stores it in the context. A signed-in user who is not platform staff can start a run
--     only for their own organization or for the platform. After that no step can add, change or remove the organization,
--     name a client of another one, or let the label state name another one. A refused step fails the run;
--   * resolve_workflow_context_org_id returns the organization of the template before that of the client. For a client,
--     sender or source template it returned the scope id of the template;
--   * resolve_shipment_target_v1, which the shipment steps share, finds only shipments of the organization in the context,
--     and no longer takes one from the payload;
--   * task_completion_effects acts only on a task of the run's organization, task_enqueue_dynamic refuses a task for
--     another organization, as task_enqueue already does, and recipient_notification_dynamic writes only to a recipient
--     of the run's organization.
--
-- A run that no one gave an organization finds no tenant record, and the engine ends it at its first decision, as before.
-- Function bodies start from the live definitions. No signature, data or existing grant changes, so the prior release keeps working.
-- Effective grants: EXECUTE on the trigger function to its owner and ui_rpc_executor, as on every trigger of this table. Creating the triggers
-- locks workflow_runs against writes for a moment, which lock_timeout limits.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.workflow_runs_keep_organization_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  c_platform CONSTANT uuid := '00000000-0000-0000-0000-000000000000';
  v_named text := NULLIF(btrim(NEW.context->>'organization_id'), '');
  v_label text := NULLIF(btrim(NEW.context#>>'{label_print,organization_id}'), '');
  v_client text := NULLIF(btrim(NEW.context->>'client_id'), '');
  v_client_org uuid;
  v_org uuid;
  -- Edge Functions and workers call without a user id: their subject is a name, or missing.
  v_subject text := COALESCE(NULLIF(current_setting('request.jwt.claim.sub', true), ''),
    NULLIF(current_setting('request.jwt.claims', true), '')::jsonb->>'sub');
  v_is_user boolean := v_subject IS NOT NULL AND pg_input_is_valid(v_subject, 'uuid');
  v_caller_org uuid;
BEGIN
  IF v_client IS NOT NULL AND pg_input_is_valid(v_client, 'uuid') THEN
    SELECT c.organization_id INTO v_client_org FROM public.clients c WHERE c.id = v_client::uuid;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF v_is_user THEN
      v_caller_org := public.current_user_org_id();
    END IF;
    IF v_named IS NULL THEN
      v_org := COALESCE(public.resolve_workflow_context_org_id('{}', NEW.workflow_template_id), v_caller_org, v_client_org);
      IF v_org IS NOT NULL THEN
        NEW.context := COALESCE(NEW.context, '{}'::jsonb) || jsonb_build_object('organization_id', v_org);
      END IF;
    ELSIF pg_input_is_valid(v_named, 'uuid') THEN
      v_org := v_named::uuid;
    END IF;
    IF v_is_user AND (v_org IS NULL OR v_org NOT IN (c_platform, COALESCE(v_caller_org, c_platform)))
       AND public.is_platform_user() IS NOT TRUE THEN
      RAISE EXCEPTION 'workflow_run_organization_mismatch' USING ERRCODE = '42501';
    END IF;
  ELSE
    -- A run from before this rule can be without one. It belongs to its template, or else to its client.
    v_org := public.resolve_workflow_context_org_id(OLD.context, OLD.workflow_template_id);
    IF (CASE WHEN v_named IS NULL THEN NULLIF(btrim(OLD.context->>'organization_id'), '') IS NOT NULL
             WHEN pg_input_is_valid(v_named, 'uuid') THEN v_named::uuid IS DISTINCT FROM v_org
             ELSE v_named IS DISTINCT FROM btrim(OLD.context->>'organization_id') END) THEN
      RAISE EXCEPTION 'workflow_run_organization_mismatch' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- A platform run may name the client that it is about. It still finds only records of the platform.
  IF v_client_org IS DISTINCT FROM v_org AND v_client_org IS NOT NULL AND v_org IS DISTINCT FROM c_platform
     OR v_label IS NOT NULL AND lower(v_label) IS DISTINCT FROM v_org::text THEN
    RAISE EXCEPTION 'workflow_run_organization_mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.workflow_runs_keep_organization_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_runs_keep_organization_v1() TO ui_rpc_executor;
COMMENT ON FUNCTION public.workflow_runs_keep_organization_v1() IS
  'Settles the organization of a workflow run when it is created, and refuses a later change of it.';

-- The names sort before the audit trigger, so that it records the settled context.
CREATE TRIGGER a01_workflow_run_settle_organization_v1 BEFORE INSERT ON public.workflow_runs
  FOR EACH ROW EXECUTE FUNCTION public.workflow_runs_keep_organization_v1();
CREATE TRIGGER a01_workflow_run_keep_organization_v1 BEFORE UPDATE OF context ON public.workflow_runs
  FOR EACH ROW WHEN ((OLD.context->'organization_id', OLD.context->'client_id', OLD.context#>'{label_print,organization_id}')
    IS DISTINCT FROM (NEW.context->'organization_id', NEW.context->'client_id', NEW.context#>'{label_print,organization_id}'))
  EXECUTE FUNCTION public.workflow_runs_keep_organization_v1();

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
    v_org := NULLIF(btrim(p_context->>'organization_id'), '')::UUID;
  EXCEPTION
    WHEN others THEN
      v_org := NULL;
  END;

  IF v_org IS NULL AND p_workflow_template_id IS NOT NULL THEN
    SELECT public.resolve_organization_id_for_scope_v1(wt.scope_type, wt.scope_id)
      INTO v_org
      FROM public.workflow_templates wt
     WHERE wt.id = p_workflow_template_id
       AND wt.scope_id IS NOT NULL
     LIMIT 1;
  END IF;

  IF v_org IS NULL THEN
    BEGIN
      v_client := NULLIF(btrim(p_context->>'client_id'), '')::UUID;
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

  RETURN v_org;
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
    -- Only the run decides this. The payload can come from outside.
    v_org_id := NULLIF(btrim(v_context->>'organization_id'), '')::UUID;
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

  BEGIN
    v_org_id := COALESCE(NULLIF(btrim(v_task_json->>'organization_id'), '')::UUID, public.resolve_workflow_context_org_id(v_ctx, p_run.workflow_template_id));
  EXCEPTION WHEN others THEN v_org_id := NULL;
  END;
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
  BEGIN
    v_org_id := COALESCE(NULLIF(btrim(v_notification->>'organization_id'), '')::UUID, public.resolve_workflow_context_org_id(v_ctx, p_run.workflow_template_id));
  EXCEPTION WHEN others THEN v_org_id := NULL;
  END;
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
  SELECT jsonb_agg(jsonb_build_object('object_kind', 'function', 'object_id', signature::regprocedure::oid,
      'privilege', 'EXECUTE', 'column_name', NULL) ORDER BY signature::regprocedure::oid)
    INTO v_added
    FROM unnest(ARRAY['public.workflow_runs_keep_organization_v1()']) signature;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('workflow_run_organization_v1', jsonb_build_object('predecessor_seal', v_seal,
    'plan_before', v_before, 'plan_after', v_after, 'added', v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for the workflow run organization';
  END IF;

  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;
