-- SYS-07: a busy request queue must not turn proof into a permanent FK error.
-- Same signature and grants. The worker remains the only component that dispatches and charges work.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION api.ui_finalize_route_stop_closeout_event_v1(
  p_task_event_id UUID,
  p_max_iterations INTEGER DEFAULT 50
)
RETURNS TABLE (
  task_event_id UUID,
  workflow_run_id UUID,
  workflow_status TEXT,
  shipment_action_id UUID,
  shipment_id UUID,
  route_stop_id UUID
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO public, workflow_handlers, extensions, pg_temp
AS $function$
DECLARE
  v_task_event public.task_events%ROWTYPE;
  v_task public.tasks%ROWTYPE;
  v_task_type_key TEXT;
  v_event public.domain_events%ROWTYPE;
  v_template UUID;
  v_workflow_run_id UUID;
  v_workflow_status TEXT;
  v_shipment_action_id UUID;
  v_shipment_id UUID;
  v_route_stop_id UUID;
  v_max_iterations INTEGER := LEAST(GREATEST(COALESCE(p_max_iterations, 50), 1), 100);
  v_last_error TEXT;
BEGIN
  IF p_task_event_id IS NULL THEN
    RAISE EXCEPTION 'ui_finalize_route_stop_closeout_event_v1 requires task_event_id';
  END IF;

  SELECT *
    INTO v_task_event
    FROM public.task_events te
   WHERE te.id = p_task_event_id
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'route-stop closeout task_event % not found', p_task_event_id
      USING ERRCODE = '23503';
  END IF;

  SELECT *
    INTO v_task
    FROM public.tasks t
   WHERE t.id = v_task_event.task_id
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'route-stop closeout task % not found', v_task_event.task_id
      USING ERRCODE = '23503';
  END IF;

  SELECT tt.key
    INTO v_task_type_key
    FROM public.task_types tt
   WHERE tt.id = v_task.task_type_id
   LIMIT 1;

  IF v_task_type_key IS DISTINCT FROM 'route_stop_execute'
     OR v_task.resource_type IS DISTINCT FROM 'route_stop'
     OR v_task.resource_id IS NULL THEN
    RAISE EXCEPTION 'task_event % is not a route_stop_execute closeout event', p_task_event_id
      USING ERRCODE = '23514';
  END IF;

  IF lower(COALESCE(v_task_event.to_status, '')) IS DISTINCT FROM 'completed' THEN
    RAISE EXCEPTION 'task_event % is not a completed route-stop closeout', p_task_event_id
      USING ERRCODE = '23514';
  END IF;

  IF NOT public.organization_access_open_v1(v_task.organization_id)
     OR public.ui_get_resource_v1('tasks', v_task.id) IS NULL THEN
    RAISE EXCEPTION 'route-stop closeout task % is not visible to the current operator', v_task.id
      USING ERRCODE = '42501';
  END IF;

  v_route_stop_id := v_task.resource_id;
  SELECT rs.shipment_id
    INTO v_shipment_id
    FROM public.route_stops rs
   WHERE rs.id = v_route_stop_id
     AND rs.organization_id = v_task.organization_id
   LIMIT 1;

  IF v_shipment_id IS NULL THEN
    RAISE EXCEPTION 'route-stop closeout shipment readback unavailable for stop %', v_route_stop_id
      USING ERRCODE = '23503';
  END IF;

  SELECT de.* INTO v_event
    FROM public.domain_events de
   WHERE de.organization_id = v_task.organization_id
     AND de.event_type = 'task.completed.route_stop_execute'
     AND de.resource_type = 'route_stop'
     AND de.resource_id = v_route_stop_id
     AND de.payload->>'task_id' = v_task.id::text
     AND de.payload->>'task_event_id' = p_task_event_id::text
   ORDER BY de.created_at DESC
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'route-stop closeout domain event readback unavailable for task_event %', p_task_event_id
      USING ERRCODE = '23503';
  END IF;

  -- Only an undispatched, valid event can be deferred. A failed/skipped
  -- event or broken policy still needs intervention, even under a cap.
  IF v_event.workflow_run_id IS NULL AND v_event.status = 'pending' THEN
    v_template := NULLIF(public.resolve_domain_event_policy(
      v_task.organization_id, v_event.event_type)->>'workflow_template_id', '')::uuid;
    IF NOT public.workflow_template_available_v1(v_template, v_task.organization_id, v_task.client_id, v_task.sender_id)
       OR NOT EXISTS (SELECT FROM public.workflow_templates wt WHERE wt.id = v_template AND wt.status = 'active')
       OR v_event.payload->>'organization_id' IS DISTINCT FROM v_task.organization_id::text
       OR v_event.payload->>'resource_id' IS DISTINCT FROM v_route_stop_id::text
       OR jsonb_typeof(v_event.payload->'task_event_payload') IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'route-stop closeout dispatch configuration or payload invalid' USING ERRCODE = '23514';
    END IF;

    -- Another tick may already own this row (the worker uses SKIP LOCKED).
    BEGIN
      SELECT de.* INTO STRICT v_event FROM public.domain_events de
       WHERE de.id = v_event.id AND de.organization_id = v_task.organization_id
       FOR UPDATE NOWAIT;
    EXCEPTION WHEN lock_not_available THEN
      RAISE EXCEPTION 'Route stop closeout pending' USING ERRCODE = 'PT429', DETAIL = 'route_stop_closeout_deferred';
    END;
  END IF;

  FOR v_iter IN 0..v_max_iterations LOOP
    EXIT WHEN v_event.workflow_run_id IS NOT NULL OR v_event.status IS DISTINCT FROM 'pending';

    -- Use the worker's own lock and capacity calculation, including when an
    -- earlier event just consumed the last slot in this transaction.
    IF public.system_work_request_capacity_v1(v_task.organization_id, 1) IS DISTINCT FROM 1
       OR EXISTS (SELECT FROM public.system_work_worker_state
                  WHERE worker_name = 'domain_events_worker' AND paused) THEN
      -- PostgREST returns HTTP 429. FieldOps rolls back and queues the original
      -- proof; Console has already committed the task and retries only this RPC.
      RAISE EXCEPTION 'Route stop closeout pending' USING ERRCODE = 'PT429', DETAIL = 'route_stop_closeout_deferred';
    END IF;
    EXIT WHEN v_iter = v_max_iterations;

    UPDATE public.cron_config
       SET last_run_at = NULL
     WHERE worker_name = 'domain_events_worker';
    PERFORM public.run_domain_events_worker();
    SELECT de.* INTO v_event FROM public.domain_events de
     WHERE de.id = v_event.id AND de.organization_id = v_task.organization_id;
  END LOOP;

  v_workflow_run_id := v_event.workflow_run_id;
  IF v_workflow_run_id IS NULL THEN
    RAISE EXCEPTION 'route-stop closeout workflow run readback unavailable for task_event %', p_task_event_id
      USING ERRCODE = '23503';
  END IF;

  FOR v_iter IN 0..v_max_iterations LOOP
    SELECT wr.workflow_status
      INTO v_workflow_status
      FROM public.workflow_runs wr
     WHERE wr.id = v_workflow_run_id
       AND public.workflow_run_organization_v1(wr.context, wr.workflow_template_id) = v_task.organization_id::text
       AND wr.context->>'domain_event_id' = v_event.id::text
     LIMIT 1;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'route-stop closeout workflow run unavailable' USING ERRCODE = '23503';
    END IF;

    EXIT WHEN v_iter = v_max_iterations OR v_workflow_status IN ('completed', 'failed', 'cancelled', 'canceled');

    PERFORM public.progress_workflow_run(v_workflow_run_id, '{}'::jsonb);
  END LOOP;

  IF v_workflow_status IS DISTINCT FROM 'completed' THEN
    SELECT wrs.last_error
      INTO v_last_error
      FROM public.workflow_run_steps wrs
     WHERE wrs.workflow_run_id = v_workflow_run_id
       AND wrs.step_status = 'failed'
     ORDER BY wrs.sequence_order
     LIMIT 1;

    RAISE EXCEPTION 'route-stop closeout workflow did not complete for task_event %: % %',
      p_task_event_id,
      COALESCE(v_workflow_status, 'missing'),
      COALESCE(v_last_error, '')
      USING ERRCODE = '23514';
  END IF;

  SELECT sa.id
    INTO v_shipment_action_id
    FROM public.shipment_actions sa
   WHERE sa.shipment_id = v_shipment_id
     AND sa.organization_id = v_task.organization_id
     AND sa.action_data->>'task_event_id' = p_task_event_id::text
   ORDER BY sa.timestamp DESC, sa.created_at DESC
   LIMIT 1;

  IF v_shipment_action_id IS NULL THEN
    RAISE EXCEPTION 'route-stop closeout shipment_action readback unavailable for task_event %', p_task_event_id
      USING ERRCODE = '23503';
  END IF;

  task_event_id := p_task_event_id;
  workflow_run_id := v_workflow_run_id;
  workflow_status := v_workflow_status;
  shipment_action_id := v_shipment_action_id;
  shipment_id := v_shipment_id;
  route_stop_id := v_route_stop_id;
  RETURN NEXT;
END;
$function$;

COMMENT ON FUNCTION api.ui_finalize_route_stop_closeout_event_v1(UUID, INTEGER)
  IS 'Console V2 browser-safe route-stop closeout readback gate: dispatches/progresses the canonical task.completed.route_stop_execute workflow for one task_event and returns shipment_action proof.';

REVOKE ALL ON FUNCTION api.ui_finalize_route_stop_closeout_event_v1(UUID, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION api.ui_finalize_route_stop_closeout_event_v1(UUID, INTEGER) FROM anon;
GRANT EXECUTE ON FUNCTION api.ui_finalize_route_stop_closeout_event_v1(UUID, INTEGER) TO authenticated, service_role;

COMMIT;
