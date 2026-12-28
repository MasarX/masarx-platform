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
-- Two server functions finish such a task for somebody who does not need the permission:
--   * The workflow of a dispatch exception applies the decision later, when no person is signed in.
--   * pickup_request_reschedule_v1() checks the caller, or gets a pickup that the portal has checked, and then finishes the
--     follow-up that asked for a new time. It names that one task in app.pickup_reschedule_task_id while it does. API
--     callers cannot set it: they call functions only, and no function they can call sets a setting by a name they pass.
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
    -- A job can close such a task, but not decide in favor, unless it applies what somebody has decided before.
    IF v_right IS NOT NULL AND lower(NEW.status) NOT IN ('canceled', 'cancelled', 'rejected') AND NEW.task_type_key NOT IN (
      'geocoding_manual_review', 'dispatch_reattempt_delivery', 'dispatch_reschedule_delivery', 'dispatch_rto_pickup'
    ) THEN
      RAISE EXCEPTION 'task % needs a person who decides', NEW.task_type_key USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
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

CREATE TRIGGER trg_guard_task_decision_v1
  BEFORE UPDATE OF status ON public.tasks
  FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status)
  EXECUTE FUNCTION public.guard_task_decision_v1();

COMMIT;
