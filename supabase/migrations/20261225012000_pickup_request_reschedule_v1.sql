-- Move the window of a pickup request that has not been picked up yet.
--
-- Nothing could change it. The Console called shipment_amend_cancel_v1 with op 'reschedule', which reserves
-- a delivery slot and answered slot_date_required. submit_fieldops_reschedule_v1 moves a route stop only and
-- leaves the request with its old window.
--
-- A pickup request is a shipment with service_type 'pickup' (view pickup_requests), so pickup_request_id is
-- the shipment id. Access follows create_pickup_request_v1: tenant or platform scope with shipments.write.
-- The statuses come from pickup_policy. Business errors are in the reply, access errors raise 42501.
--
-- Effective grants: authenticated and service_role on public and api pickup_request_reschedule_v1; none for
-- PUBLIC or anon.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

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
  v_reply := v_reply || jsonb_build_object('route_run_ids', to_jsonb(v_wave_ids));

  IF v_dry_run THEN
    RETURN v_reply;
  END IF;

  IF v_changed THEN
    -- metadata.pickup_request keeps the window first asked for; the action below keeps each change.
    UPDATE public.shipments s
       SET promised_window_start_at = v_start,
           promised_window_end_at = v_end,
           updated_at = workflow_now(),
           version = s.version + 1
     WHERE s.id = v_id AND s.client_id = v_shipment.client_id;
  END IF;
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
      'status', v_shipment.status,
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

COMMENT ON FUNCTION public.pickup_request_reschedule_v1(JSONB)
  IS 'Move the window of an open pickup request and of its stop in a wave that has not started. Needs shipments.write in tenant or platform scope. Statuses come from pickup_policy. Writes a shipment action, domain event and decision.';

REVOKE ALL ON FUNCTION public.pickup_request_reschedule_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pickup_request_reschedule_v1(JSONB) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.pickup_request_reschedule_v1(p_input JSONB)
RETURNS JSONB
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.pickup_request_reschedule_v1(p_input);
$function$;

COMMENT ON FUNCTION api.pickup_request_reschedule_v1(JSONB)
  IS 'api-schema wrapper exposing public.pickup_request_reschedule_v1 to browser clients.';

REVOKE ALL ON FUNCTION api.pickup_request_reschedule_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.pickup_request_reschedule_v1(JSONB) TO authenticated, service_role;

COMMIT;
