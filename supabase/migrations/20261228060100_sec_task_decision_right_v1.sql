-- Finishing a task that decides something needs the permission of the decision.
--
-- Everybody who works on tasks can finish one: that asks only for tasks.complete. For most tasks this is right, because
-- the task records work that was done. A few tasks decide instead: the workflow behind them approves a settlement, moves
-- money, closes a stock difference or sets the status of a shipment. guard_task_decision_v1() asks for these tasks what
-- the direct decision asks for, whichever way the task ends.
--
-- task_decision_right_v1() lists them. The list is code and not a setting, because an organization can override the
-- catalog of task types, and the people it limits could then change it. A test fails when a shipped workflow or a shipped
-- completion effect acts on a finished task without an entry here or a stated reason.
--
-- Only the statuses in which somebody still works on the task are free. Every other status ends it and is checked, also
-- one that is added later.
--
-- Nobody decides about their own cash: the person a settlement is about does not count it and does not approve it.
--
-- A run without a signed-in person decides nothing by itself, because an organization can schedule runs. It can only
-- cancel a task that is no longer needed. Three server functions finish a follow-up of something that was decided before:
--   * pickup_request_reschedule_v1() checks the caller, or gets a pickup that the portal has checked, and then finishes the
--     follow-up that asked for a new time.
--   * ui_accept_route_stop_reschedule_v1() asks for shipments.write and then finishes the proposal it accepts.
--   * apply_dispatch_exception_resolution_v1() applies a decision later, for the workflow run that the review names.
-- Each names that one task in a setting of the transaction while it finishes it. API callers cannot set these settings:
-- they call functions only, and no function they can call sets a setting by a name they pass.
--
-- Open tasks and waiting settlements are not touched. They go on as soon as somebody with the permission decides.
-- Settings and access changes have their own check in settings_approval_operator_task_resolve_v1.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.task_decision_right_v1(p_task_type_key TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT CASE p_task_type_key
    WHEN 'cod_manager_approval' THEN 'settlements.write'
    WHEN 'bank_deposit_manager_approval' THEN 'settlements.write'
    WHEN 'bank_deposit_bank_match' THEN 'finance.write'
    WHEN 'warehouse_supervisor_approval' THEN 'warehouse.write'
    WHEN 'warehouse_scan_supervisor_approval' THEN 'warehouse.write'
    WHEN 'geocoding_manual_review' THEN 'manual_review.resolve'
    WHEN 'dispatch_swap_completion' THEN 'shipments.write'
    WHEN 'dispatch_pickup_escalation_review' THEN 'shipments.write'
    WHEN 'dispatch_rto_pickup' THEN 'shipments.write'
    WHEN 'dispatch_return_pickup' THEN 'shipments.write'
    WHEN 'dispatch_reattempt_delivery' THEN 'shipments.write'
    WHEN 'dispatch_reschedule_delivery' THEN 'shipments.write'
    WHEN 'dispatch_reschedule_pickup' THEN 'shipments.write'
  END;
$function$;

CREATE FUNCTION public.guard_task_decision_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_right TEXT := COALESCE(public.task_decision_right_v1(OLD.task_type_key), public.task_decision_right_v1(NEW.task_type_key));
  v_settlement BOOLEAN := lower(COALESCE(NEW.resource_type, '')) = 'settlement_batch';
  v_person UUID := auth.uid();
BEGIN
  IF (v_right IS NULL AND COALESCE(OLD.task_type_key, '') <> 'cod_cashier_count' AND COALESCE(NEW.task_type_key, '') <> 'cod_cashier_count')
     OR lower(NEW.status) IN ('open', 'pending', 'assigned', 'in_progress', 'awaiting_input', 'snoozed', 'escalated') THEN
    RETURN NEW;
  END IF;

  -- A review that was decided on its own page takes its task along.
  IF NEW.task_type_key = 'geocoding_manual_review' AND EXISTS (
    SELECT 1 FROM public.manual_review_tasks m
     WHERE m.id = public.mapping_studio_try_uuid_v1(NEW.metadata->>'manual_review_task_id')
       AND m.organization_id = NEW.organization_id AND m.status NOT IN ('pending', 'assigned', 'escalated')
  ) THEN
    RETURN NEW;
  END IF;

  -- A settlement that was decided directly leaves an open approval task behind, which is then canceled.
  IF v_settlement AND lower(NEW.status) IN ('canceled', 'cancelled') AND EXISTS (
    SELECT 1 FROM public.settlement_batches b
     WHERE b.id = NEW.resource_id AND b.organization_id = NEW.organization_id AND b.status NOT IN ('open', 'locked')
  ) THEN
    RETURN NEW;
  END IF;

  -- A pickup that got a new time no longer needs the task that asked for one.
  IF NEW.task_type_key = 'dispatch_reschedule_pickup' AND lower(NEW.status) = 'completed'
     AND current_setting('app.pickup_reschedule_task_id', TRUE) = NEW.id::text THEN
    RETURN NEW;
  END IF;

  IF v_person IS NULL THEN
    -- A job can cancel such a task, except an address review, where that is an answer. It completes one only as the
    -- follow-up that a server function names.
    IF (lower(NEW.status) IN ('canceled', 'cancelled') AND NEW.task_type_key <> 'geocoding_manual_review')
       OR (NEW.task_type_key IN ('dispatch_reattempt_delivery', 'dispatch_reschedule_delivery', 'dispatch_rto_pickup')
           AND lower(NEW.status) = 'completed' AND current_setting('app.dispatch_followup_task_id', TRUE) = NEW.id::text) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'task % needs a person who decides', NEW.task_type_key USING ERRCODE = '42501';
  END IF;

  IF v_settlement AND EXISTS (
    SELECT 1 FROM public.settlement_batches b
     WHERE b.id = NEW.resource_id AND b.organization_id = NEW.organization_id AND b.subject_id = v_person
  ) THEN
    RAISE EXCEPTION 'task % cannot be decided by the person it is about', NEW.task_type_key USING ERRCODE = '42501';
  END IF;

  -- The functions that change shipments accept the capability or the role permission, so this does too. The permission
  -- check answers yes to every server function, and there only the capability of the person counts.
  IF v_right IS NOT NULL AND NOT (
    COALESCE(public.current_user_scope_type() IN ('tenant', 'platform'), FALSE) AND (
      public.user_has_capability_v1(v_right)
      OR (v_right = 'shipments.write' AND NOT public.request_role_is_service_v1()
          AND public.user_has_permission_v1(v_right, NEW.organization_id))
    )
  ) THEN
    RAISE EXCEPTION 'task % requires % capability', NEW.task_type_key, v_right USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.task_decision_right_v1(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.task_decision_right_v1(TEXT) TO service_role;
REVOKE ALL ON FUNCTION public.guard_task_decision_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_task_decision_v1() TO service_role;

-- As in 20261225090000, with the two lines that name the follow-up task while it is finished.
CREATE OR REPLACE FUNCTION public.pickup_request_reschedule_v1(p_input JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, workflow_handlers, extensions, pg_temp
AS $function$
DECLARE
  v_input JSONB := COALESCE(p_input, '{}'::jsonb);
  v_dry_run BOOLEAN := lower(COALESCE(v_input->>'dry_run', 'false')) IN ('true', 't', '1', 'yes', 'on');
  v_user_id UUID := auth.uid();
  v_platform BOOLEAN := COALESCE(public.is_platform_user(), FALSE);
  v_id UUID;
  v_start TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_reason TEXT := NULLIF(btrim(COALESCE(v_input->>'reason', '')), '');
  v_key TEXT := NULLIF(btrim(COALESCE(v_input->>'idempotency_key', '')), '');
  v_request_hash TEXT;
  v_shipment public.shipments%ROWTYPE;
  v_existing RECORD;
  v_policy RECORD;
  v_allowed JSONB;
  v_wave RECORD;
  v_wave_ids UUID[] := '{}';
  v_changed BOOLEAN;
  v_status TEXT;
  v_task_id UUID;
  v_reply JSONB;
  v_correlation_id UUID := gen_random_uuid();
  v_action_id UUID;
  v_decision_id UUID;
BEGIN
  BEGIN
    v_id := NULLIF(v_input->>'pickup_request_id', '')::uuid;
    v_start := NULLIF(v_input->>'window_start_at', '')::timestamptz;
    v_end := NULLIF(v_input->>'window_end_at', '')::timestamptz;
  EXCEPTION WHEN data_exception THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
  END;
  IF v_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
  END IF;

  SELECT * INTO v_shipment FROM public.shipments s WHERE s.id = v_id;
  -- One message for a missing request and one of another tenant.
  IF NOT public.request_is_service_role_v1() AND (
    v_user_id IS NULL
    OR v_shipment.id IS NULL
    OR NOT (v_platform OR COALESCE(public.current_user_scope_type() = 'tenant'
      AND public.current_user_org_id() = v_shipment.organization_id, FALSE))
    OR NOT public.user_has_permission_v1('shipments.write', v_shipment.organization_id)
  ) THEN
    RAISE EXCEPTION 'pickup_request_reschedule_v1 requires shipments.write in the scope of the request'
      USING ERRCODE = '42501';
  END IF;
  IF v_shipment.id IS NULL OR lower(COALESCE(v_shipment.service_type, '')) <> 'pickup' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'pickup_request_not_found'));
  END IF;

  IF v_start IS NULL OR v_end IS NULL OR NOT isfinite(v_start) OR NOT isfinite(v_end) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'window_required'));
  ELSIF v_end <= v_start THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'window_end_before_start'));
  ELSIF v_reason IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'reason_required'));
  ELSIF v_key IS NULL AND NOT v_dry_run THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'idempotency_key_required'));
  END IF;

  -- Waves before the request, the order in which waves are assigned and departed.
  PERFORM 1
     FROM public.route_runs rr
    WHERE rr.organization_id = v_shipment.organization_id
      AND rr.id IN (SELECT rs.route_run_id FROM public.route_stops rs
                     WHERE rs.shipment_id = v_id AND rs.client_id = v_shipment.client_id AND rs.stop_kind = 'pickup')
      AND rr.status NOT IN ('completed', 'canceled')
    ORDER BY rr.id
      FOR UPDATE;
  SELECT * INTO STRICT v_shipment
    FROM public.shipments s
   WHERE s.id = v_id AND s.client_id = v_shipment.client_id
     FOR UPDATE;

  v_request_hash := encode(digest(jsonb_build_array(
    extract(epoch FROM v_start), extract(epoch FROM v_end), v_reason
  )::text, 'sha256'), 'hex');
  v_changed := (v_shipment.promised_window_start_at, v_shipment.promised_window_end_at) IS DISTINCT FROM (v_start, v_end);
  v_reply := jsonb_build_object(
    'ok', TRUE, 'dry_run', v_dry_run, 'already_processed', FALSE, 'changed', v_changed,
    'pickup_request_id', v_id,
    'tracking_number', v_shipment.tracking_number,
    'status', v_shipment.status,
    'previous_window_start_at', v_shipment.promised_window_start_at,
    'previous_window_end_at', v_shipment.promised_window_end_at,
    'window_start_at', v_start,
    'window_end_at', v_end
  );

  IF NOT v_dry_run THEN
    SELECT sa.id, sa.action_data
      INTO v_existing
      FROM public.shipment_actions sa
     WHERE sa.shipment_id = v_id
       AND sa.client_id = v_shipment.client_id
       AND sa.action_type = 'pickup_reschedule'
       AND sa.action_data->>'idempotency_key' = v_key
     LIMIT 1;
    IF v_existing.id IS NOT NULL THEN
      IF v_existing.action_data->>'request_hash' IS DISTINCT FROM v_request_hash THEN
        RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'idempotency_key_conflict'));
      END IF;
      RETURN v_reply || jsonb_build_object(
        'already_processed', TRUE, 'changed', FALSE,
        'shipment_action_id', v_existing.id,
        'previous_window_start_at', v_existing.action_data->'previous_window_start_at',
        'previous_window_end_at', v_existing.action_data->'previous_window_end_at',
        'route_run_ids', v_existing.action_data->'route_run_ids'
      );
    END IF;
  END IF;

  IF v_end <= workflow_now() THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'window_in_past'));
  END IF;

  -- Open requests: the status a new request gets, those a wave accepts, and the one a wave gives.
  SELECT * INTO v_policy
    FROM public.resolve_pickup_policy(jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_shipment.organization_id,
      'client_id', v_shipment.client_id,
      'sender_id', v_shipment.sender_id
    )))
   LIMIT 1;
  v_allowed := jsonb_build_array(
      v_policy.value #>> '{request,shipment_status}',
      v_policy.value #>> '{wave,shipment_status}'
    ) || COALESCE(v_policy.value #> '{wave,allowed_shipment_statuses}', '[]'::jsonb);
  IF NOT workflow_handlers.shipment_status_allowed_v1(v_shipment.status, v_allowed) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object(
      'code', 'pickup_status_not_allowed', 'status', v_shipment.status, 'allowed_statuses', v_allowed));
  END IF;

  FOR v_wave IN
    SELECT rr.id, rr.status, rr.started_at, rr.planned_start_at, rr.planned_end_at
      FROM public.route_runs rr
     WHERE rr.organization_id = v_shipment.organization_id
       AND rr.id IN (SELECT rs.route_run_id FROM public.route_stops rs
                      WHERE rs.shipment_id = v_id AND rs.client_id = v_shipment.client_id AND rs.stop_kind = 'pickup')
       AND rr.status NOT IN ('completed', 'canceled')
     ORDER BY rr.id
       FOR UPDATE
  LOOP
    IF v_wave.started_at IS NOT NULL OR v_wave.status = 'in_progress' THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object(
        'code', 'pickup_wave_started', 'route_run_id', v_wave.id));
    ELSIF v_start > v_wave.planned_end_at OR v_end < v_wave.planned_start_at THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object(
        'code', 'window_outside_wave', 'route_run_id', v_wave.id,
        'wave_start_at', v_wave.planned_start_at, 'wave_end_at', v_wave.planned_end_at));
    END IF;
    v_wave_ids := v_wave_ids || v_wave.id;
  END LOOP;
  -- A failed request is open again: scheduled when a wave still holds it, else waiting for one.
  v_status := CASE
    WHEN lower(v_shipment.status) IN (
      lower(v_policy.value #>> '{request,shipment_status}'), lower(v_policy.value #>> '{wave,shipment_status}')
    ) THEN v_shipment.status
    WHEN cardinality(v_wave_ids) > 0 THEN v_policy.value #>> '{wave,shipment_status}'
    ELSE v_policy.value #>> '{request,shipment_status}'
  END;
  v_changed := v_changed OR v_status IS DISTINCT FROM v_shipment.status;
  v_reply := v_reply || jsonb_build_object(
    'route_run_ids', to_jsonb(v_wave_ids),
    'changed', v_changed,
    'previous_status', v_shipment.status,
    'status', v_status
  );

  IF v_dry_run THEN
    RETURN v_reply;
  END IF;

  IF v_changed THEN
    -- metadata.pickup_request keeps the window first asked for; the action below keeps each change.
    UPDATE public.shipments s
       SET promised_window_start_at = v_start,
           promised_window_end_at = v_end,
           status = v_status,
           status_updated_at = CASE WHEN v_status IS DISTINCT FROM s.status THEN workflow_now() ELSE s.status_updated_at END,
           updated_at = workflow_now(),
           version = s.version + 1
     WHERE s.id = v_id AND s.client_id = v_shipment.client_id;
  END IF;
  -- The follow-up that asked for a new window is done.
  FOR v_task_id IN
    SELECT t.id
      FROM public.tasks t
     WHERE t.organization_id = v_shipment.organization_id
       AND lower(t.resource_type) = 'shipment'
       AND t.resource_id = v_id
       AND t.task_type_key = v_policy.value #>> '{failure,followup,reschedule_task_type_key}'
       AND lower(t.status) NOT IN ('completed', 'canceled', 'cancelled')
     ORDER BY t.id
  LOOP
    PERFORM set_config('app.pickup_reschedule_task_id', v_task_id::text, TRUE);
    PERFORM public.transition_task_system_v1(
      p_task_id := v_task_id,
      p_to_status := 'completed',
      p_status_reason := 'pickup_rescheduled',
      p_payload := jsonb_build_object('actor_user_id', v_user_id, 'window_start_at', v_start, 'window_end_at', v_end),
      p_actor_system := 'public.pickup_request_reschedule_v1',
      p_idempotency_key := v_key
    );
    PERFORM set_config('app.pickup_reschedule_task_id', '', TRUE);
  END LOOP;
  -- The driver app shows the window of the stop.
  UPDATE public.route_stops rs
     SET planned_window_start_at = v_start,
         planned_window_end_at = v_end
   WHERE rs.organization_id = v_shipment.organization_id
     AND rs.route_run_id = ANY (v_wave_ids)
     AND rs.shipment_id = v_id
     AND rs.client_id = v_shipment.client_id
     AND rs.stop_kind = 'pickup'
     AND (rs.planned_window_start_at, rs.planned_window_end_at) IS DISTINCT FROM (v_start, v_end);

  -- The insert trigger emits shipment_action.pickup_reschedule.
  v_action_id := workflow_handlers.record_shipment_action_v1(
    p_shipment_id := v_id,
    p_action_type := 'pickup_reschedule',
    p_action_category := 'operational',
    p_action_data := jsonb_build_object(
      'idempotency_key', v_key,
      'request_hash', v_request_hash,
      'previous_window_start_at', v_shipment.promised_window_start_at,
      'previous_window_end_at', v_shipment.promised_window_end_at,
      'window_start_at', v_start,
      'window_end_at', v_end,
      'previous_status', v_shipment.status,
      'status', v_status,
      'route_run_ids', to_jsonb(v_wave_ids),
      'changed', v_changed
    ),
    p_notes := v_reason,
    p_performed_by_system := 'public.pickup_request_reschedule_v1'
  );
  UPDATE public.shipment_actions sa
     SET performed_by_user_id = v_user_id
   WHERE sa.id = v_action_id;

  v_decision_id := public.log_decision(
    p_organization_id := v_shipment.organization_id,
    p_decision_category := 'dispatch',
    p_resource_type := 'shipment',
    p_resource_id := v_id,
    p_decision_point := 'pickup_request_reschedule_v1',
    p_decision_outcome := CASE WHEN v_changed THEN 'updated' ELSE 'no_op' END,
    p_performed_by_system := 'public.pickup_request_reschedule_v1',
    p_correlation_id := v_correlation_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'actor_user_id', v_user_id,
      'client_id', v_shipment.client_id,
      'previous_status', v_shipment.status,
      'status', v_status,
      'allowed_statuses', v_allowed,
      'settings_version_id', v_policy.settings_version_id,
      'previous_window_start_at', v_shipment.promised_window_start_at,
      'previous_window_end_at', v_shipment.promised_window_end_at,
      'window_start_at', v_start,
      'window_end_at', v_end,
      'route_run_ids', to_jsonb(v_wave_ids),
      'shipment_action_id', v_action_id
    )),
    p_decision_reason := v_reason
  );

  RETURN v_reply || jsonb_build_object(
    'shipment_action_id', v_action_id,
    'decision_id', v_decision_id,
    'correlation_id', v_correlation_id
  );
END;
$function$;

-- As in 20260914004000, with the two lines that name the accepted proposal while it is finished.
CREATE OR REPLACE FUNCTION public.ui_accept_route_stop_reschedule_v1(
  p_action_key TEXT,p_resource_key TEXT,p_selection_ids TEXT[] DEFAULT NULL,
  p_selection_id TEXT DEFAULT NULL,p_selection_count INTEGER DEFAULT NULL,
  p_params JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
SET row_security TO on
AS $function$
DECLARE
  v_actor UUID:=auth.uid();
  v_org UUID:=public.current_user_org_id();
  v_scope_type TEXT:=public.current_user_scope_type();
  v_scope_id UUID:=public.current_user_scope_id();
  v_registry JSONB;
  v_command JSONB;
  v_proposal_id UUID;
  v_proposal public.tasks%ROWTYPE;
  v_source public.tasks%ROWTYPE;
  v_stop public.route_stops_visible_v1%ROWTYPE;
  v_proposal_event_id UUID;
  v_accepted_event_id UUID;
  v_slot_date DATE;
  v_shipment_id UUID;
  v_action_id UUID;
  v_workflow_run_id UUID;
  v_amend JSONB;
  v_transition JSONB;
  v_claims JSONB;
  v_prev_claims TEXT;
  v_prev_role TEXT;
  v_prev_sub TEXT;
  v_service_claims JSONB;
BEGIN
  IF v_actor IS NULL OR v_org IS NULL THEN
    RAISE EXCEPTION 'route_stop_reschedule_accept_forbidden' USING ERRCODE='42501';
  END IF;
  v_registry:=public.resolve_settings_merged('ui_command_registry',v_scope_type,v_scope_id);
  SELECT value INTO v_command FROM jsonb_array_elements(COALESCE(v_registry->'commands','[]'::jsonb))
  WHERE value->>'key'=p_action_key LIMIT 1;
  IF v_command IS NULL
    OR COALESCE((v_command->>'available')::boolean,FALSE) IS NOT TRUE
    OR v_command->>'capability' IS DISTINCT FROM 'shipments.write'
    OR v_command#>>'{execution,rpc}' IS DISTINCT FROM 'ui_accept_route_stop_reschedule_v1' THEN
    RAISE EXCEPTION 'route_stop_reschedule_accept_invalid_command' USING ERRCODE='22023';
  END IF;
  PERFORM public.assert_capability_v1('tasks.read',v_scope_type,v_scope_id);
  PERFORM public.assert_capability_v1('shipments.write',v_scope_type,v_scope_id);
  IF p_action_key IS DISTINCT FROM 'tasks.accept_route_stop_reschedule'
    OR p_resource_key IS DISTINCT FROM 'tasks'
    OR COALESCE(p_selection_count,0)<>1
    OR COALESCE(cardinality(p_selection_ids),0)<>1
    OR NULLIF(btrim(COALESCE(p_selection_id,'')),'') IS NULL
    OR p_selection_ids[1] IS DISTINCT FROM p_selection_id
    OR jsonb_typeof(COALESCE(p_params,'{}'::jsonb)) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'route_stop_reschedule_accept_invalid_request' USING ERRCODE='22023';
  END IF;
  BEGIN v_proposal_id:=p_selection_id::uuid;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'route_stop_reschedule_accept_invalid_request' USING ERRCODE='22023';
  END;
  IF public.ui_get_resource_v1('tasks',v_proposal_id) IS NULL THEN
    RAISE EXCEPTION 'route_stop_reschedule_accept_forbidden' USING ERRCODE='42501';
  END IF;
  SELECT p.* INTO v_proposal
  FROM public.tasks p JOIN public.task_types pt ON pt.id=p.task_type_id
  WHERE p.id=v_proposal_id AND p.organization_id=v_org
    AND pt.key='dispatch_reschedule_delivery'
    AND p.resource_type='shipment'
    AND p.metadata->>'proposal_kind'='route_stop_reschedule_v1'
    AND (lower(p.status) IN ('open','pending','assigned','in_progress')
      OR (lower(p.status)='completed' AND p.completed_at IS NOT NULL))
    AND p.canceled_at IS NULL
  FOR UPDATE OF p;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'route_stop_reschedule_accept_forbidden' USING ERRCODE='42501';
  END IF;
  BEGIN
    v_slot_date:=NULLIF(v_proposal.metadata->>'proposed_slot_date','')::date;
    v_shipment_id:=NULLIF(v_proposal.metadata->>'shipment_id','')::uuid;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'route_stop_reschedule_accept_conflict' USING ERRCODE='23505';
  END;
  SELECT ev.id INTO v_proposal_event_id FROM public.task_events ev
  WHERE ev.task_id=v_proposal.id AND ev.organization_id=v_org
    AND ev.event_type='reschedule_proposed'
    AND ev.actor_user_id=(v_proposal.metadata->>'reported_by_user_id')::uuid
    AND ev.payload->>'proposal_task_id'=v_proposal.id::text
    AND ev.payload->>'source_task_id'=v_proposal.metadata->>'source_task_id'
    AND ev.payload->>'route_stop_id'=v_proposal.metadata->>'route_stop_id'
    AND ev.payload->>'shipment_id'=v_shipment_id::text
    AND ev.payload->>'slot_date'=v_slot_date::text
  ORDER BY ev.created_at,ev.id LIMIT 1;
  IF v_proposal_event_id IS NULL THEN
    RAISE EXCEPTION 'route_stop_reschedule_accept_conflict' USING ERRCODE='23505';
  END IF;
  SELECT ev.id INTO v_accepted_event_id FROM public.task_events ev
  WHERE ev.task_id=v_proposal.id AND ev.organization_id=v_org
    AND ev.event_type='status_changed' AND ev.to_status='completed'
    AND ev.payload->>'status_reason'='route_stop_reschedule_accepted'
    AND ev.payload->>'proposal_task_id'=v_proposal.id::text
    AND ev.payload->>'source_task_id'=v_proposal.metadata->>'source_task_id'
    AND ev.payload->>'route_stop_id'=v_proposal.metadata->>'route_stop_id'
    AND ev.payload->>'shipment_id'=v_shipment_id::text
    AND ev.payload->>'slot_date'=v_slot_date::text
    AND ev.idempotency_key='fieldops:route-stop-reschedule:accept:'||v_proposal.id||':accepted'
  ORDER BY ev.created_at DESC,ev.id DESC LIMIT 1;
  IF v_accepted_event_id IS NOT NULL THEN
    IF lower(v_proposal.status)<>'completed' OR v_proposal.completed_at IS NULL THEN
      RAISE EXCEPTION 'route_stop_reschedule_accept_conflict' USING ERRCODE='23505';
    END IF;
    BEGIN
      SELECT t.* INTO STRICT v_source FROM public.tasks t
      WHERE t.id=(v_proposal.metadata->>'source_task_id')::uuid
        AND t.organization_id=v_org AND t.resource_type='route_stop';
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'route_stop_reschedule_accept_conflict' USING ERRCODE='23505';
    END;
    RETURN public.ui_get_route_stop_reschedule_readback_v1(
      v_source.id,v_proposal.id,v_proposal_event_id);
  END IF;
  IF lower(v_proposal.status) NOT IN ('open','pending','assigned','in_progress')
    OR v_proposal.completed_at IS NOT NULL THEN
    RAISE EXCEPTION 'route_stop_reschedule_accept_conflict' USING ERRCODE='23505';
  END IF;
  BEGIN
    SELECT t.* INTO STRICT v_source
    FROM public.tasks t JOIN public.task_types st ON st.id=t.task_type_id
    WHERE t.id=(v_proposal.metadata->>'source_task_id')::uuid
      AND t.organization_id=v_org AND st.key='route_stop_execute'
      AND t.resource_type='route_stop'
      AND t.assigned_to=(v_proposal.metadata->>'reported_by_user_id')::uuid
      AND lower(t.status) IN ('open','pending','assigned','in_progress')
      AND t.completed_at IS NULL AND t.canceled_at IS NULL
    FOR UPDATE OF t;
    SELECT * INTO STRICT v_stop FROM public.route_stops_visible_v1 rs
    WHERE rs.id=(v_proposal.metadata->>'route_stop_id')::uuid
      AND rs.id=v_source.resource_id AND rs.organization_id=v_org
      AND rs.shipment_id=v_shipment_id AND v_proposal.resource_id=v_shipment_id;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'route_stop_reschedule_accept_conflict' USING ERRCODE='23505';
  END;
  v_amend:=public.shipment_amend_cancel_v1(jsonb_build_object(
    'shipment_id',v_shipment_id,'operation','reschedule','surface','console',
    'slot_date',v_slot_date,
    'idempotency_key','fieldops:route-stop-reschedule:accept:'||v_proposal.id));
  IF COALESCE((v_amend->>'ok')::boolean,FALSE) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'route_stop_reschedule_accept_failed: %',
      COALESCE(v_amend#>>'{error,code}','shipment_reschedule_failed') USING ERRCODE='55000';
  END IF;
  BEGIN v_action_id:=NULLIF(v_amend->>'shipment_action_id','')::uuid;
  EXCEPTION WHEN others THEN v_action_id:=NULL; END;
  IF v_action_id IS NULL THEN
    RAISE EXCEPTION 'route_stop_reschedule_accept_missing_action' USING ERRCODE='55000';
  END IF;
  SELECT NULLIF(sa.action_data->>'workflow_run_id','')::uuid INTO v_workflow_run_id
  FROM public.shipment_actions sa
  WHERE sa.id=v_action_id AND sa.shipment_id=v_shipment_id
    AND sa.action_type='delivery_slot_reserved'
    AND sa.action_data->>'slot_date'=v_slot_date::text
    AND sa.action_data->>'idempotency_key'='fieldops:route-stop-reschedule:accept:'||v_proposal.id;
  IF v_workflow_run_id IS NULL
    OR NOT EXISTS(SELECT 1 FROM public.workflow_runs wr WHERE wr.id=v_workflow_run_id) THEN
    RAISE EXCEPTION 'route_stop_reschedule_accept_action_conflict' USING ERRCODE='23505';
  END IF;
  v_prev_claims:=COALESCE(current_setting('request.jwt.claims',true),'');
  v_prev_role:=COALESCE(current_setting('request.jwt.claim.role',true),'');
  v_prev_sub:=COALESCE(current_setting('request.jwt.claim.sub',true),'');
  BEGIN v_claims:=NULLIF(v_prev_claims,'')::jsonb;
  EXCEPTION WHEN others THEN v_claims:='{}'::jsonb; END;
  v_service_claims:=(COALESCE(v_claims,'{}'::jsonb)-'sub')
    ||jsonb_build_object('role','service_role');
  PERFORM set_config('request.jwt.claims',v_service_claims::text,true);
  PERFORM set_config('request.jwt.claim.role','service_role',true);
  PERFORM set_config('request.jwt.claim.sub','',true);
  BEGIN
    PERFORM set_config('app.dispatch_followup_task_id',v_proposal.id::text,true);
    v_transition:=public.transition_task_system_v1(
      v_proposal.id,'completed','route_stop_reschedule_accepted',
      jsonb_build_object(
        'accepted_by_user_id',v_actor,'proposal_task_id',v_proposal.id,
        'proposal_task_event_id',v_proposal_event_id,'source_task_id',v_source.id,
        'route_stop_id',v_stop.id,'shipment_id',v_shipment_id,'slot_date',v_slot_date,
        'shipment_action_id',v_action_id,'workflow_run_id',v_workflow_run_id),
      'fieldops_route_stop_reschedule',
      'fieldops:route-stop-reschedule:accept:'||v_proposal.id||':accepted');
    PERFORM set_config('app.dispatch_followup_task_id','',true);
  EXCEPTION WHEN others THEN
    PERFORM set_config('request.jwt.claims',v_prev_claims,true);
    PERFORM set_config('request.jwt.claim.role',v_prev_role,true);
    PERFORM set_config('request.jwt.claim.sub',v_prev_sub,true);
    RAISE;
  END;
  PERFORM set_config('request.jwt.claims',v_prev_claims,true);
  PERFORM set_config('request.jwt.claim.role',v_prev_role,true);
  PERFORM set_config('request.jwt.claim.sub',v_prev_sub,true);
  v_accepted_event_id:=NULLIF(v_transition->>'task_event_id','')::uuid;
  IF v_accepted_event_id IS NULL THEN
    RAISE EXCEPTION 'route_stop_reschedule_accept_missing_completion_event' USING ERRCODE='55000';
  END IF;
  RETURN public.ui_get_route_stop_reschedule_readback_v1(v_source.id,v_proposal.id,v_proposal_event_id);
END;
$function$;

-- As in 202604091530, with the check of the run and the lines that name the follow-up while it is finished.
CREATE OR REPLACE FUNCTION public.apply_dispatch_exception_resolution_v1(
  p_input JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, workflow_handlers, extensions, pg_temp
AS $function$
DECLARE
  v_input JSONB := COALESCE(p_input, '{}'::jsonb);
  v_task_id UUID := NULL;
  v_review_task public.tasks%ROWTYPE;
  v_resolution_action TEXT := lower(NULLIF(btrim(COALESCE(v_input->>'resolution_action', '')), ''));
  v_resolution_notes TEXT := NULLIF(btrim(COALESCE(v_input->>'resolution_notes', '')), '');
  v_actor_system TEXT := COALESCE(NULLIF(btrim(COALESCE(v_input->>'actor_system', '')), ''), 'dispatch_exception_resolution_apply');
  v_approval_granted BOOLEAN := FALSE;
  v_invoked_from_workflow BOOLEAN := FALSE;
  v_schedule_for TIMESTAMPTZ := NULL;
  v_schedule_workflow_run_id UUID := NULL;
  v_schedule_workflow_template_name TEXT := 'dispatch_reattempt_delivery_schedule_v1';
  v_template_id UUID := NULL;
  v_preview JSONB := '{}'::jsonb;
  v_transition JSONB := '{}'::jsonb;
  v_completion JSONB := '{}'::jsonb;
  v_created RECORD;
  v_created_task_id UUID := NULL;
  v_task_event_id UUID := NULL;
  v_direct_action_id UUID := NULL;
BEGIN
  IF jsonb_typeof(v_input) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'apply_dispatch_exception_resolution_v1 expects JSON object input';
  END IF;

  BEGIN
    v_task_id := NULLIF(v_input->>'task_id', '')::uuid;
  EXCEPTION
    WHEN others THEN
      v_task_id := NULL;
  END;
  BEGIN
    v_approval_granted := COALESCE((v_input->>'approval_granted')::boolean, FALSE);
  EXCEPTION
    WHEN others THEN
      v_approval_granted := FALSE;
  END;

  IF v_task_id IS NULL THEN
    RAISE EXCEPTION 'apply_dispatch_exception_resolution_v1 requires task_id';
  END IF;
  IF v_resolution_action IS NULL THEN
    RAISE EXCEPTION 'apply_dispatch_exception_resolution_v1 requires resolution_action';
  END IF;

  SELECT *
    INTO v_review_task
    FROM public.tasks t
   WHERE t.id = v_task_id
   FOR UPDATE;

  IF v_review_task.id IS NULL THEN
    RAISE EXCEPTION 'apply_dispatch_exception_resolution_v1 task % not found', v_task_id
      USING ERRCODE = '23503';
  END IF;

  -- A run applies only the decision for which it was started: the review names the run and the action, and a decision
  -- that needed an approval has one from a person.
  IF NULLIF(btrim(COALESCE(v_input->>'workflow_run_id', '')), '') IS NOT NULL AND NOT COALESCE(
    v_review_task.metadata->>'resolution_workflow_run_id' = btrim(v_input->>'workflow_run_id')
    AND lower(v_review_task.metadata->>'resolution_action') = v_resolution_action
    AND (v_review_task.metadata->>'resolution_status' = 'scheduled' OR EXISTS (
      SELECT 1 FROM public.manual_review_tasks m
       WHERE m.id = public.mapping_studio_try_uuid_v1(v_review_task.metadata->>'resolution_manual_review_task_id')
         AND m.organization_id = v_review_task.organization_id
         AND m.metadata->>'workflow_run_id' = btrim(v_input->>'workflow_run_id')
         AND m.status = 'resolved' AND m.resolution_outcome = 'approved' AND m.resolved_by IS NOT NULL
    )), FALSE) THEN
    RAISE EXCEPTION 'apply_dispatch_exception_resolution_v1 workflow run was not started for the decision of task %', v_task_id
      USING ERRCODE = '42501';
  END IF;

  v_preview := public.preview_dispatch_exception_resolution_v1(v_task_id, v_resolution_action, v_input);

  IF COALESCE(v_preview->>'decision_status', '') = 'blocked' THEN
    RETURN jsonb_build_object(
      'status', 'blocked',
      'task_id', v_task_id,
      'resolution_action', v_resolution_action,
      'blocked_reason', v_preview->>'blocked_reason',
      'preview', v_preview
    );
  END IF;

  IF COALESCE(v_preview->>'decision_status', '') = 'manual_review_required' AND v_approval_granted IS NOT TRUE THEN
    RETURN jsonb_build_object(
      'status', 'pending_review',
      'task_id', v_task_id,
      'resolution_action', v_resolution_action,
      'preview', v_preview
    );
  END IF;

  BEGIN
    v_schedule_for := NULLIF(v_preview->>'scheduled_for', '')::timestamptz;
  EXCEPTION
    WHEN others THEN
      v_schedule_for := NULL;
  END;
  v_invoked_from_workflow := NULLIF(btrim(COALESCE(v_input->>'workflow_run_id', '')), '') IS NOT NULL;

  IF COALESCE(v_preview->>'task_type_key', '') <> '' THEN
    IF v_schedule_for IS NOT NULL AND v_invoked_from_workflow IS FALSE THEN
      SELECT wt.id
        INTO v_template_id
        FROM public.workflow_templates wt
       WHERE wt.name = v_schedule_workflow_template_name
         AND wt.status = 'active'
       ORDER BY wt.version DESC, wt.updated_at DESC NULLS LAST
       LIMIT 1;

      IF v_template_id IS NULL THEN
        RAISE EXCEPTION 'apply_dispatch_exception_resolution_v1 workflow template missing %', v_schedule_workflow_template_name
          USING ERRCODE = '23503';
      END IF;

      v_schedule_workflow_run_id := public.start_workflow_run(
        v_template_id,
        jsonb_strip_nulls(jsonb_build_object(
          'organization_id', v_review_task.organization_id,
          'client_id', v_review_task.client_id,
          'sender_id', v_review_task.sender_id,
          'resource_type', 'task',
          'resource_id', v_task_id,
          'dispatch_exception_review_task_id', v_task_id,
          'resolution_action', v_resolution_action,
          'resolution_notes', v_resolution_notes,
          'scheduled_for', v_schedule_for,
          'payload', jsonb_strip_nulls(jsonb_build_object(
            'dispatch_exception_review_task_id', v_task_id,
            'resolution_action', v_resolution_action,
            'resolution_notes', v_resolution_notes,
            'scheduled_for', v_schedule_for
          ))
        ))
      );

      UPDATE public.workflow_run_steps
         SET run_at = v_schedule_for,
             metadata = jsonb_strip_nulls(COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
               'scheduled_for', v_schedule_for
             )),
             updated_at = now()
       WHERE workflow_run_id = v_schedule_workflow_run_id
         AND sequence_order = 1;

      UPDATE public.workflow_runs
         SET context = jsonb_strip_nulls(COALESCE(context, '{}'::jsonb) || jsonb_build_object(
               'scheduled_for', v_schedule_for
             )),
             metadata = jsonb_strip_nulls(COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
               'scheduled_for', v_schedule_for
             )),
             updated_at = now()
       WHERE id = v_schedule_workflow_run_id;

      UPDATE public.tasks
         SET metadata = jsonb_strip_nulls(
               COALESCE(metadata, '{}'::jsonb)
               || jsonb_build_object(
                 'resolution_action', v_resolution_action,
                 'resolution_notes', v_resolution_notes,
                 'resolution_status', 'scheduled',
                 'resolution_workflow_run_id', v_schedule_workflow_run_id,
                 'resolution_scheduled_for', v_schedule_for,
                 'scheduled_for', v_schedule_for
               )
             ),
             updated_at = now()
       WHERE id = v_task_id;

      RETURN jsonb_strip_nulls(jsonb_build_object(
        'status', 'scheduled',
        'task_id', v_task_id,
        'resolution_action', v_resolution_action,
        'scheduled_for', v_schedule_for,
        'workflow_run_id', v_schedule_workflow_run_id,
        'preview', v_preview
      ));
    END IF;
    SELECT *
      INTO v_created
      FROM public.create_task_system_v1(
        jsonb_strip_nulls(jsonb_build_object(
          'task_type_key', v_preview->>'task_type_key',
          'context', jsonb_strip_nulls(jsonb_build_object(
            'organization_id', v_review_task.organization_id,
            'client_id', v_review_task.client_id,
            'sender_id', v_review_task.sender_id,
            'shipment_id', v_review_task.resource_id,
            'route_stop_id', NULLIF(v_review_task.metadata->>'route_stop_id', '')::uuid,
            'shipment_action_id', NULLIF(v_review_task.metadata->>'shipment_action_id', '')::uuid,
            'dispatch_exception_reason', v_preview->>'dispatch_exception_reason',
            'service_type', v_preview->>'service_type'
          )),
          'resource_type', 'shipment',
          'resource_id', v_review_task.resource_id,
          'idempotency_key', format('dispatch_exception_resolution:%s:%s', v_task_id, v_resolution_action),
          'metadata', jsonb_strip_nulls(jsonb_build_object(
            'parent_review_task_id', v_task_id,
            'dispatch_exception_reason', v_preview->>'dispatch_exception_reason',
            'shipment_action_id', NULLIF(v_review_task.metadata->>'shipment_action_id', '')::uuid,
            'resolution_action', v_resolution_action,
            'resolution_notes', v_resolution_notes,
            'service_type', v_preview->>'service_type',
            'scheduled_for', NULLIF(v_preview->>'scheduled_for', '')::timestamptz,
            'auto_resort_on_completion', CASE
              WHEN COALESCE((v_preview->>'auto_resort_on_completion')::boolean, FALSE) THEN TRUE
              ELSE NULL
            END
          )),
          'actor_system', 'dispatch_exception_resolution'
        ))
      )
     LIMIT 1;

    v_created_task_id := v_created.task_id;

    IF COALESCE((v_preview->>'auto_complete_task')::boolean, FALSE) IS TRUE AND v_created_task_id IS NOT NULL THEN
      -- The follow-up belongs to the shipment of the review. Its key could have been used for another task before.
      IF v_invoked_from_workflow AND EXISTS (
        SELECT 1 FROM public.tasks t
         WHERE t.id = v_created_task_id AND t.organization_id = v_review_task.organization_id AND t.resource_type = 'shipment'
           AND t.resource_id = v_review_task.resource_id AND t.task_type_key = v_preview->>'task_type_key'
      ) THEN
        PERFORM set_config('app.dispatch_followup_task_id', v_created_task_id::text, TRUE);
      END IF;
      v_transition := public.transition_task_system_v1(
        v_created_task_id,
        'completed',
        NULL,
        jsonb_strip_nulls(jsonb_build_object(
          'resolution_action', v_resolution_action,
          'resolution_notes', v_resolution_notes,
          'auto_resort_on_completion', COALESCE((v_preview->>'auto_resort_on_completion')::boolean, FALSE)
        )),
        'dispatch_exception_resolution',
        format('dispatch_exception_resolution:auto-complete:%s:%s', v_task_id, v_resolution_action)
      );
      PERFORM set_config('app.dispatch_followup_task_id', '', TRUE);
      BEGIN
        v_task_event_id := NULLIF(v_transition->>'task_event_id', '')::uuid;
      EXCEPTION
        WHEN others THEN
          v_task_event_id := NULL;
      END;

      IF v_task_event_id IS NOT NULL THEN
        v_completion := public.run_task_completion_effects_v1(
          v_created_task_id,
          v_task_event_id,
          'dispatch_exception_resolution'
        );
      END IF;
    END IF;
  ELSIF COALESCE(v_preview->>'shipment_action_type', '') <> '' THEN
    SELECT sa.id
      INTO v_direct_action_id
      FROM public.shipment_actions sa
     WHERE sa.shipment_id = v_review_task.resource_id
       AND sa.organization_id = v_review_task.organization_id
       AND sa.client_id = v_review_task.client_id
       AND sa.action_type = v_preview->>'shipment_action_type'
       AND COALESCE(sa.action_data->>'source_review_task_id', '') = v_task_id::text
     ORDER BY sa.created_at DESC, sa.id DESC
     LIMIT 1;

    IF v_direct_action_id IS NULL THEN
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
      )
      VALUES (
        v_review_task.resource_id,
        v_review_task.organization_id,
        v_review_task.client_id,
        v_preview->>'shipment_action_type',
        v_preview->>'shipment_action_category',
        NULL,
        auth.uid(),
        v_actor_system,
        jsonb_strip_nulls(jsonb_build_object(
          'source_review_task_id', v_task_id,
          'shipment_action_id', NULLIF(v_review_task.metadata->>'shipment_action_id', '')::uuid,
          'route_stop_id', NULLIF(v_review_task.metadata->>'route_stop_id', '')::uuid,
          'dispatch_exception_reason', v_preview->>'dispatch_exception_reason',
          'resolution_action', v_resolution_action,
          'resolution_notes', v_resolution_notes
        )),
        now()
      )
      RETURNING id INTO v_direct_action_id;
    END IF;
  END IF;

  UPDATE public.tasks
     SET metadata = jsonb_strip_nulls(
           COALESCE(metadata, '{}'::jsonb)
           || jsonb_strip_nulls(jsonb_build_object(
             'resolution_action', v_resolution_action,
             'resolution_notes', v_resolution_notes,
             'resolution_status', 'completed',
             'resolution_applied_at', now(),
             'resolution_task_id', v_created_task_id,
             'resolution_task_event_id', v_task_event_id,
             'resolution_direct_shipment_action_id', v_direct_action_id,
             'resolution_completion_effects', CASE
               WHEN jsonb_typeof(v_completion) = 'object' THEN v_completion
               ELSE NULL
             END
           ))
         ),
         updated_at = now()
   WHERE id = v_task_id;

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'status', 'completed',
    'task_id', v_task_id,
    'resolution_action', v_resolution_action,
    'downstream_task_id', v_created_task_id,
    'downstream_task_event_id', v_task_event_id,
    'shipment_action_id', v_direct_action_id,
    'completion_effects', CASE
      WHEN jsonb_typeof(v_completion) = 'object' THEN v_completion
      ELSE NULL
    END,
    'preview', v_preview
  ));
END;
$function$;

-- The two functions that start a run for a decision write its id to the review afterwards. A new task never has one, and
-- a workflow step can create tasks with details of its own.
CREATE FUNCTION public.guard_task_run_link_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  RAISE EXCEPTION 'a new task cannot name the workflow run of its decision' USING ERRCODE = '42501';
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_task_run_link_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_task_run_link_v1() TO service_role;

CREATE TRIGGER trg_guard_task_run_link_v1
  BEFORE INSERT ON public.tasks
  FOR EACH ROW WHEN (NEW.metadata ? 'resolution_workflow_run_id')
  EXECUTE FUNCTION public.guard_task_run_link_v1();

CREATE TRIGGER trg_guard_task_decision_v1
  BEFORE UPDATE OF status ON public.tasks
  FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status)
  EXECUTE FUNCTION public.guard_task_decision_v1();

COMMIT;
