-- A pickup request that failed and got a new window kept its failed status, so it stayed among the failures.
--
-- pickup_request_reschedule_v1 now opens it again: the status a wave gives when an open wave still holds the
-- request, else the status of a new request. Both come from pickup_policy. Other statuses stay as they are.
-- It also completes the open follow-up task that asked for a new window (pickup_policy failure.followup).
-- The signature does not change. The reply, the shipment action and the decision gain previous_status.
--
-- pickup_failures_list_v1 kept a request for as long as it had any follow-up task, finished ones included.
-- It now keeps failed requests and those with an open follow-up task.
--
-- Effective grants stay: authenticated and service_role on public and api pickup_request_reschedule_v1 and
-- on api pickup_failures_list_v1; none for PUBLIC or anon.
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
    PERFORM public.transition_task_system_v1(
      p_task_id := v_task_id,
      p_to_status := 'completed',
      p_status_reason := 'pickup_rescheduled',
      p_payload := jsonb_build_object('actor_user_id', v_user_id, 'window_start_at', v_start, 'window_end_at', v_end),
      p_actor_system := 'public.pickup_request_reschedule_v1',
      p_idempotency_key := v_key
    );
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

REVOKE ALL ON FUNCTION public.pickup_request_reschedule_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pickup_request_reschedule_v1(JSONB) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.pickup_failures_list_v1(
  p_shipment_ids UUID[] DEFAULT NULL,
  p_client_id UUID DEFAULT NULL,
  p_sender_id UUID DEFAULT NULL,
  p_status TEXT DEFAULT NULL,
  p_limit INT DEFAULT 25,
  p_offset INT DEFAULT 0
)
RETURNS TABLE (
  organization_id UUID,
  client_id UUID,
  sender_id UUID,
  shipment_id UUID,
  tracking_number TEXT,
  status TEXT,
  failed_at TIMESTAMPTZ,
  failure_reason TEXT,
  failure_action_data JSONB,
  followup_tasks JSONB,
  pickup_request JSONB
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
  WITH scope_context AS (
    SELECT * FROM api.pickup_read_scope_v1()
  ),
  scoped_shipments AS (
    SELECT
      s.organization_id,
      s.client_id,
      s.sender_id,
      s.id AS shipment_id,
      s.tracking_number,
      s.status,
      s.metadata
    FROM public.shipments s
    CROSS JOIN scope_context ctx
    WHERE lower(COALESCE(s.service_type, '')) = 'pickup'
      AND (
        ctx.is_service_request
        OR ctx.is_platform
        OR (
          ctx.scope_type = 'tenant'
          AND ctx.organization_id IS NOT NULL
          AND s.organization_id = ctx.organization_id
        )
        OR (
          ctx.scope_type = 'client'
          AND ctx.client_id IS NOT NULL
          AND s.client_id = ctx.client_id
        )
        OR (
          ctx.scope_type = 'sender'
          AND ctx.sender_id IS NOT NULL
          AND s.sender_id = ctx.sender_id
        )
      )
      AND (
        COALESCE(array_length(p_shipment_ids, 1), 0) = 0
        OR s.id = ANY(p_shipment_ids)
      )
      AND (p_client_id IS NULL OR s.client_id = p_client_id)
      AND (p_sender_id IS NULL OR s.sender_id = p_sender_id)
      AND (
        NULLIF(btrim(COALESCE(p_status, '')), '') IS NULL
        OR lower(COALESCE(s.status, '')) = lower(p_status)
      )
  ),
  followup_tasks AS (
    SELECT
      t.organization_id,
      t.resource_id AS shipment_id,
      jsonb_agg(
        jsonb_strip_nulls(jsonb_build_object(
          'task_id', t.id,
          'task_type_key', tt.key,
          'status', t.status,
          'queue_key', t.queue_key,
          'priority', t.priority,
          'created_at', t.created_at
        ))
        ORDER BY t.created_at DESC
      ) AS tasks
    FROM public.tasks t
    JOIN public.task_types tt
      ON tt.id = t.task_type_id
    JOIN scoped_shipments ss
      ON ss.shipment_id = t.resource_id
     AND ss.organization_id = t.organization_id
    WHERE lower(COALESCE(t.resource_type, '')) = 'shipment'
      AND lower(COALESCE(tt.key, '')) IN ('dispatch_reschedule_pickup', 'dispatch_pickup_escalation_review')
    GROUP BY t.organization_id, t.resource_id
  ),
  latest_exception AS (
    SELECT DISTINCT ON (sa.shipment_id)
      sa.shipment_id,
      sa.timestamp AS failed_at,
      COALESCE(sa.action_data #>> '{task_event_payload,status_reason}', sa.action_data->>'status_reason') AS failure_reason,
      sa.action_data AS failure_action_data
    FROM public.shipment_actions sa
    JOIN scoped_shipments ss
      ON ss.shipment_id = sa.shipment_id
    WHERE lower(COALESCE(sa.action_category, '')) = 'exception'
    ORDER BY sa.shipment_id, sa.timestamp DESC, sa.created_at DESC
  )
  SELECT
    ss.organization_id,
    ss.client_id,
    ss.sender_id,
    ss.shipment_id,
    ss.tracking_number,
    ss.status,
    le.failed_at,
    le.failure_reason,
    le.failure_action_data,
    ft.tasks AS followup_tasks,
    ss.metadata -> 'pickup_request' AS pickup_request
  FROM scoped_shipments ss
  LEFT JOIN latest_exception le
    ON le.shipment_id = ss.shipment_id
  LEFT JOIN followup_tasks ft
    ON ft.organization_id = ss.organization_id
   AND ft.shipment_id = ss.shipment_id
  WHERE lower(COALESCE(ss.status, '')) = 'pickup_failed'
     OR jsonb_path_exists(ft.tasks, '$[*] ? (@.status != "completed" && @.status != "canceled" && @.status != "cancelled")')
  ORDER BY le.failed_at DESC NULLS LAST, ss.shipment_id DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100)
  OFFSET GREATEST(COALESCE(p_offset, 0), 0);
$$;

REVOKE ALL ON FUNCTION api.pickup_failures_list_v1(UUID[], UUID, UUID, TEXT, INT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.pickup_failures_list_v1(UUID[], UUID, UUID, TEXT, INT, INT) TO authenticated, service_role;

COMMIT;
