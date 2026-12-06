BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';

-- Shared by the mobile reads and the Console route manifest.
CREATE FUNCTION workflow_handlers.route_stop_state_readback_v1(
  p_stop_id UUID,
  p_include_parcels BOOLEAN,
  p_active_role TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  stop RECORD;
  attempt RECORD;
  recorded_status TEXT;
  state TEXT;
  proof JSONB;
  reason_code TEXT;
  closed_at TEXT;
  actions JSONB := '[]'::jsonb;
  parcels JSONB;
  actor UUID := auth.uid();
BEGIN
  SELECT rs.id, rs.organization_id, rs.client_id, rs.shipment_id, rs.metadata,
    rr.id AS route_id, rr.driver_user_id, rr.status AS run_status, rr.ended_at, rr.metadata AS run_metadata
  INTO stop
  FROM public.route_stops rs
  JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
  WHERE rs.id = p_stop_id
    AND actor IS NOT NULL
    AND rs.organization_id = public.current_user_org_id()
    AND public.current_user_scope_type() = 'tenant'
    AND (NOT COALESCE(auth.jwt() ? 'organization_id', FALSE)
         OR lower(auth.jwt()->>'organization_id') = rs.organization_id::text);
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF stop.driver_user_id IS DISTINCT FROM actor
     AND NOT COALESCE(public.route_run_actor_can_read_v1(stop.organization_id, stop.route_id, stop.driver_user_id), FALSE) THEN
    IF p_active_role IS NULL THEN
      RETURN NULL;
    END IF;
    BEGIN
      IF public.fieldops_route_read_role_v1(p_active_role, stop.organization_id, 'routes')
           NOT IN ('dispatcher', 'supervisor', 'loader') THEN
        RETURN NULL;
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      RETURN NULL;
    END;
  END IF;

  recorded_status := NULLIF(lower(btrim(stop.metadata->>'status')), '');
  proof := stop.metadata->'last_proof';
  state := CASE recorded_status
    WHEN 'done' THEN 'delivered'
    WHEN 'delivered' THEN 'delivered'
    WHEN 'failed' THEN 'failed'
    WHEN 'partial' THEN 'partial'
    WHEN 'held' THEN 'held'
    WHEN 'rto' THEN 'returned'
    WHEN 'returned' THEN 'returned'
    WHEN 'skipped' THEN 'skipped'
    WHEN 'canceled' THEN 'cancelled'
    WHEN 'cancelled' THEN 'cancelled'
    ELSE CASE WHEN COALESCE(recorded_status, 'pending') IN ('open', 'pending', 'assigned', 'in_progress')
      THEN 'open' ELSE 'unknown' END
  END;

  IF state = 'open' AND stop.run_status = 'completed'
     AND jsonb_typeof(stop.run_metadata #> '{route_closeout,remaining_stop_ids}') = 'array'
     AND (stop.run_metadata #> '{route_closeout,remaining_stop_ids}') ? stop.id::text THEN
    state := 'skipped';
    closed_at := to_jsonb(stop.ended_at) #>> '{}';
  END IF;

  IF state IN ('open', 'delivered', 'failed', 'partial') THEN
    SELECT CASE sa.delivery_attempt_outcome
        WHEN 'partial_delivery' THEN 'partial'
        WHEN 'not_delivered' THEN CASE WHEN sa.canonical_status = 'delivery_failed'
          OR sa.action_type = 'exception' THEN 'failed' END
        ELSE sa.delivery_attempt_outcome
      END AS outcome, sa.dispatch_exception_reason, sa.delivery_attempt_reason,
      sa.action_data, sa.delivery_attempted_at, sa.timestamp AS action_timestamp
    INTO attempt
    FROM public.shipment_actions sa
    WHERE sa.organization_id = stop.organization_id AND sa.client_id = stop.client_id
      AND sa.shipment_id = stop.shipment_id AND sa.action_data->>'route_stop_id' = stop.id::text
      AND (sa.delivery_attempt_outcome IS NOT NULL OR sa.action_data->>'outcome' IN ('delivered', 'failed', 'partial'))
    ORDER BY sa.timestamp DESC, sa.created_at DESC, sa.id DESC
    LIMIT 1;

    -- The canonical attempt also covers stops closed from the Console workflow.
    IF state = 'open' AND recorded_status IS NULL THEN
      state := CASE stop.metadata #>> '{delivery_completion,completion_kind}'
        WHEN 'full' THEN 'delivered'
        WHEN 'partial' THEN 'partial'
        ELSE CASE WHEN 'failed' IN (attempt.outcome, attempt.action_data->>'outcome') THEN 'failed' ELSE 'open' END
      END;
    END IF;
    IF state IN ('delivered', 'failed', 'partial') AND proof->>'outcome' = state THEN
      reason_code := COALESCE(NULLIF(proof #>> '{evidence,reason_code}', ''),
        NULLIF(proof #>> '{evidence,status_reason}', ''));
      closed_at := NULLIF(btrim(proof->>'submitted_at'), '');
    END IF;
    IF state IN ('delivered', 'partial') THEN
      closed_at := COALESCE(closed_at, NULLIF(btrim(stop.metadata #>> '{delivery_completion,completed_at}'), ''));
      reason_code := COALESCE(reason_code, stop.metadata #>> '{delivery_completion,status_reason}');
    END IF;
    IF state IN ('delivered', 'failed', 'partial')
       AND state IN (attempt.outcome, attempt.action_data->>'outcome') THEN
      reason_code := COALESCE(reason_code, attempt.dispatch_exception_reason, attempt.delivery_attempt_reason);
      closed_at := COALESCE(closed_at,
        NULLIF(btrim(attempt.action_data #>> '{delivery_completion,completed_at}'), ''),
        to_jsonb(attempt.delivery_attempted_at) #>> '{}',
        NULLIF(btrim(attempt.action_data #>> '{delivery_attempt,attempted_at}'), ''),
        to_jsonb(attempt.action_timestamp) #>> '{}');
    END IF;
  ELSIF state = 'returned' THEN
    SELECT to_jsonb(d.timestamp) #>> '{}' INTO closed_at
    FROM public.decision_log d
    WHERE d.organization_id = stop.organization_id AND d.resource_type = 'route_stop'
      AND d.resource_id = stop.id AND d.decision_category = 'fieldops_return_received'
      AND d.decision_point = 'mark_return_received' AND d.decision_outcome = 'rto'
    ORDER BY d.timestamp DESC, d.id DESC
    LIMIT 1;
  END IF;

  IF reason_code !~ '^[a-z0-9][a-z0-9_-]{0,63}$' THEN
    reason_code := NULL;
  END IF;
  IF closed_at IS NOT NULL AND NOT pg_input_is_valid(closed_at, 'timestamp with time zone') THEN
    closed_at := NULL;
  END IF;

  IF state IN ('open', 'held', 'failed', 'partial', 'skipped') THEN
    IF public.user_has_capability_v1('tasks.read', 'tenant', stop.organization_id)
       AND public.user_has_capability_v1('tasks.complete', 'tenant', stop.organization_id) THEN
      actions := actions || '["reschedule_stop"]'::jsonb;
    END IF;
    IF stop.shipment_id IS NOT NULL
       AND public.user_has_capability_v1('hold.write', 'tenant', stop.organization_id) THEN
      actions := actions || '["flag_damage_hold"]'::jsonb;
    END IF;
  END IF;
  IF state IN ('failed', 'partial', 'skipped', 'cancelled')
     AND public.user_has_capability_v1('returns.write', 'tenant', stop.organization_id) THEN
    actions := actions || '["mark_return_received"]'::jsonb;
  END IF;

  IF p_include_parcels THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', COALESCE(b.id, s.id),
      'state', CASE
        WHEN hold.id IS NOT NULL THEN 'held'
        WHEN b.status IN ('delivered', 'failed', 'missing', 'damaged') THEN b.status
        WHEN b.status IN ('rto', 'returned') THEN 'returned'
        WHEN state IN ('failed', 'returned') OR (b.id IS NULL AND state = 'delivered') THEN state
        WHEN b.status = 'scanned' THEN 'scanned'
        ELSE 'pending'
      END,
      'reason_code', CASE
        WHEN hold.severity_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$' THEN hold.severity_id
        WHEN state = 'failed' AND COALESCE(b.status, 'pending') IN ('pending', 'scanned') THEN reason_code
        ELSE NULL
      END,
      'closed_at', CASE
        WHEN hold.id IS NOT NULL THEN to_jsonb(hold.created_at) #>> '{}'
        WHEN b.status = 'delivered' THEN to_jsonb(b.delivered_at) #>> '{}'
        WHEN state IN ('failed', 'returned') AND COALESCE(b.status, 'pending') IN ('pending', 'scanned') THEN closed_at
        WHEN b.id IS NULL AND state = 'delivered' THEN closed_at
        ELSE NULL
      END
    ) ORDER BY b.box_number, b.id), '[]'::jsonb)
    INTO parcels
    FROM public.shipments s
    LEFT JOIN public.shipment_boxes b
      ON b.shipment_id = s.id AND b.organization_id = s.organization_id AND b.client_id = s.client_id
    LEFT JOIN LATERAL (
      SELECT h.id, h.severity_id, h.created_at
      FROM public.shipment_holds h
      WHERE h.organization_id = s.organization_id AND h.parcel_id = COALESCE(b.id, s.id)
        AND h.status IN ('open', 'escalated')
      ORDER BY h.created_at DESC, h.id DESC
      LIMIT 1
    ) hold ON TRUE
    WHERE s.id = stop.shipment_id AND s.organization_id = stop.organization_id AND s.client_id = stop.client_id;
  END IF;

  RETURN jsonb_build_object(
    'state', state,
    'reason_code', reason_code,
    'closed_at', closed_at,
    'allowed_actions', actions
  ) || CASE WHEN p_include_parcels THEN jsonb_build_object('parcels', parcels) ELSE '{}'::jsonb END;
END;
$function$;

REVOKE ALL ON FUNCTION workflow_handlers.route_stop_state_readback_v1(UUID, BOOLEAN, TEXT)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION workflow_handlers.route_stop_state_readback_v1(UUID, BOOLEAN, TEXT)
  TO authenticated, service_role, ui_rpc_executor;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_stop_detail_contact_base_v1(
  p_stop_id UUID,
  p_active_role TEXT DEFAULT 'driver',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
DECLARE
  v_envelope JSONB;
  v_parcel_count INT;
  v_shipment_id TEXT;
  v_tracking_code TEXT;
  v_service_level TEXT;
  v_scan_done BOOLEAN := FALSE;
BEGIN
  v_envelope := public.resolve_fieldops_stop_detail_base_v1(p_stop_id, p_active_role, p_context);

  v_parcel_count := CASE
    WHEN jsonb_typeof(v_envelope->'parcels') = 'array' THEN jsonb_array_length(v_envelope->'parcels')
    ELSE 0
  END;
  v_shipment_id := NULLIF(v_envelope#>>'{meta,shipment_id}', '');

  IF v_parcel_count = 0 AND v_shipment_id IS NOT NULL THEN
    v_tracking_code := COALESCE(NULLIF(v_envelope->>'trackingCode', ''), NULLIF(v_envelope->>'id', ''), v_shipment_id);
    v_service_level := NULLIF(v_envelope#>>'{meta,service_level}', '');

    SELECT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(
        CASE
          WHEN jsonb_typeof(v_envelope->'proofChecklist') = 'array' THEN v_envelope->'proofChecklist'
          ELSE '[]'::jsonb
        END
      ) AS item
      WHERE item->>'key' = 'scan'
        AND item->>'status' = 'done'
    )
    INTO v_scan_done;

    v_envelope := jsonb_set(
      v_envelope,
      '{parcels}',
      jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
        'id', v_shipment_id,
        'code', v_tracking_code,
        'status', CASE WHEN v_scan_done THEN 'scanned' ELSE 'pending' END,
        'description', v_service_level,
        'source', 'shipment',
        'shipment_id', v_shipment_id
      ))),
      TRUE
    );

    IF NULLIF(v_envelope->>'parcelsTotalLabel', '') IS NULL THEN
      v_envelope := jsonb_set(v_envelope, '{parcelsTotalLabel}', to_jsonb('1x'::text), TRUE);
    END IF;
  END IF;

  RETURN v_envelope;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.resolve_fieldops_stop_detail_contact_base_v1(UUID, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_stop_detail_contact_base_v1(UUID, TEXT, JSONB) TO service_role;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_stop_detail_v1(
  p_stop_id UUID,
  p_active_role TEXT DEFAULT 'driver',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_envelope JSONB;
  v_state JSONB;
  v_cod_amount NUMERIC;
  v_cod_currency TEXT;
  v_action_id UUID;
  v_payment JSONB;
  v_expected_amount NUMERIC;
  v_collected_amount NUMERIC;
  v_tendered_amount NUMERIC;
  v_change_due_amount NUMERIC;
  v_expected_text TEXT;
  v_collected_text TEXT;
  v_tendered_text TEXT;
  v_change_text TEXT;
  v_outcome TEXT;
  v_method TEXT;
  v_source TEXT := 'shipment_cod_amount';
BEGIN
  v_envelope := public.resolve_fieldops_stop_detail_cod_collection_base_v1(
    p_stop_id,
    p_active_role,
    p_context
  );

  -- The base resolver authorizes the stop first. Route visibility also protects
  -- the new ledger projection independently of the caller-supplied active role.
  IF jsonb_typeof(v_envelope->'parcels') = 'array' THEN
    WITH confirmed AS (
      SELECT DISTINCT se.barcode
      FROM public.route_stops rs
      JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
      JOIN public.scan_events se
        ON se.route_stop_id = rs.id AND se.organization_id = rs.organization_id
        AND se.route_run_id = rs.route_run_id AND se.client_id = rs.client_id AND se.shipment_id = rs.shipment_id
      WHERE rs.id = p_stop_id AND se.scan_type = 'stop_parcel'
        AND public.route_run_actor_can_read_v1(rs.organization_id, rr.id, rr.driver_user_id)
    )
    SELECT jsonb_set(v_envelope, '{parcels}', COALESCE(jsonb_agg(
      CASE WHEN c.barcode IS NOT NULL AND parcel.value->>'status' = 'pending'
        THEN parcel.value || '{"status":"scanned"}'::jsonb
        ELSE parcel.value
      END ORDER BY parcel.ordinality), '[]'::jsonb), FALSE)
    INTO v_envelope
    FROM jsonb_array_elements(v_envelope->'parcels') WITH ORDINALITY AS parcel(value, ordinality)
    LEFT JOIN confirmed c ON c.barcode = parcel.value->>'code';
  END IF;

  v_state := workflow_handlers.route_stop_state_readback_v1(p_stop_id, TRUE, p_active_role);
  IF v_state IS NOT NULL THEN
    v_envelope := v_envelope || jsonb_build_object('closeout', v_state - 'parcels');
    SELECT jsonb_set(v_envelope, '{parcels}', COALESCE(jsonb_agg(
      parcel.value || COALESCE(p.state - 'id', '{}'::jsonb)
        || CASE
          WHEN p.state->>'state' = 'held' THEN '{"status":"damaged"}'::jsonb
          ELSE '{}'::jsonb
        END ORDER BY parcel.ordinality), '[]'::jsonb), FALSE)
    INTO v_envelope
    FROM jsonb_array_elements(v_envelope->'parcels') WITH ORDINALITY AS parcel(value, ordinality)
    LEFT JOIN jsonb_array_elements(v_state->'parcels') p(state) ON p.state->>'id' = parcel.value->>'id';
  END IF;

  SELECT s.cod_amount, collection.currency, collection.action_id, collection.payment, collection.source
    INTO v_cod_amount, v_cod_currency, v_action_id, v_payment, v_source
  FROM public.route_stops rs
  JOIN public.shipments s
    ON s.id = rs.shipment_id
   AND s.organization_id = rs.organization_id
   AND s.client_id = rs.client_id
  LEFT JOIN public.route_runs rr
    ON rr.id = rs.route_run_id
   AND rr.organization_id = rs.organization_id
  CROSS JOIN LATERAL public.fieldops_route_stop_collection_v1(rs, s, rr.branch_id) collection
  WHERE rs.id = p_stop_id
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN v_envelope;
  END IF;

  IF jsonb_typeof(v_envelope->'cod') = 'object' THEN
    v_envelope := jsonb_set(v_envelope, '{cod,currency}', COALESCE(to_jsonb(v_cod_currency), 'null'::jsonb), TRUE);

    -- The base envelope has one accent shield chip for COD. Keep the label
    -- for previous app releases and add a key for localized rendering.
    SELECT jsonb_set(v_envelope, '{hazards}', COALESCE(jsonb_agg(
      CASE WHEN hazard.value->>'tone' = 'accent' AND hazard.value->>'icon' = 'shield'
        THEN hazard.value || jsonb_build_object(
          'key', 'cod', 'label', concat_ws(' ', 'Collect', v_cod_amount, v_cod_currency)
        )
        ELSE hazard.value
      END ORDER BY hazard.ordinality), '[]'::jsonb), FALSE)
    INTO v_envelope
    FROM jsonb_array_elements(v_envelope->'hazards') WITH ORDINALITY AS hazard(value, ordinality);

    SELECT jsonb_set(v_envelope, '{proofChecklist}', COALESCE(jsonb_agg(
      CASE WHEN checkpoint.value->>'key' = 'cod'
        THEN checkpoint.value || jsonb_build_object(
          'label', concat_ws(' ', 'Collect COD', v_cod_amount, v_cod_currency)
        )
        ELSE checkpoint.value
      END ORDER BY checkpoint.ordinality), '[]'::jsonb), FALSE)
    INTO v_envelope
    FROM jsonb_array_elements(v_envelope->'proofChecklist') WITH ORDINALITY AS checkpoint(value, ordinality);
  END IF;

  v_expected_text := COALESCE(v_payment->>'expected_amount', '');
  v_collected_text := COALESCE(v_payment->>'collected_amount', '');
  v_tendered_text := COALESCE(v_payment->>'tendered_amount', '');
  v_change_text := COALESCE(v_payment->>'change_due_amount', '');

  v_expected_amount := CASE
    WHEN v_expected_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN v_expected_text::numeric
    ELSE v_cod_amount
  END;
  v_collected_amount := CASE
    WHEN v_collected_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN v_collected_text::numeric
    ELSE NULL
  END;
  v_tendered_amount := CASE
    WHEN v_tendered_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN v_tendered_text::numeric
    ELSE NULL
  END;
  v_change_due_amount := CASE
    WHEN v_change_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN v_change_text::numeric
    ELSE NULL
  END;
  v_outcome := NULLIF(btrim(COALESCE(v_payment->>'outcome', '')), '');
  v_method := NULLIF(btrim(COALESCE(v_payment->>'method', '')), '');

  v_envelope := jsonb_set(
    v_envelope,
    '{paymentCollection}',
    jsonb_strip_nulls(jsonb_build_object(
      'outcome', v_outcome,
      'method', v_method,
      'expectedAmount', v_expected_amount,
      'collectedAmount', v_collected_amount,
      'tenderedAmount', v_tendered_amount,
      'changeDueAmount', v_change_due_amount,
      'currency', v_cod_currency,
      'source', v_source,
      'shipmentActionId', v_action_id
    )),
    TRUE
  );

  RETURN v_envelope;
END;
$function$;

REVOKE ALL ON FUNCTION public.resolve_fieldops_stop_detail_v1(UUID, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_stop_detail_v1(UUID, TEXT, JSONB) TO authenticated, service_role;

-- The API wrapper stays late-bound. The task source keeps its existing role and row checks.
ALTER FUNCTION public.resolve_fieldops_tasks_v1(TEXT, JSONB) RENAME TO resolve_fieldops_tasks_base_v1;
REVOKE ALL ON FUNCTION public.resolve_fieldops_tasks_base_v1(TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_tasks_base_v1(TEXT, JSONB) TO service_role;

CREATE FUNCTION public.resolve_fieldops_tasks_v1(
  p_active_role TEXT DEFAULT 'driver',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (
  task_id TEXT, type TEXT, title TEXT, sub TEXT,
  urgency TEXT, cta TEXT, route TEXT, eta_iso TIMESTAMPTZ,
  priority INT, area TEXT, code TEXT, action TEXT, tone TEXT, meta JSONB
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
  SELECT t.task_id, t.type, t.title, t.sub, t.urgency, t.cta, t.route, t.eta_iso,
    t.priority, t.area, t.code, t.action, t.tone,
    CASE WHEN t.task_id LIKE 'stop:%' THEN t.meta || jsonb_build_object(
      'closeout', workflow_handlers.route_stop_state_readback_v1(substr(t.task_id, 6)::uuid, FALSE, p_active_role))
    ELSE t.meta END
  FROM public.resolve_fieldops_tasks_base_v1(p_active_role, p_context) t;
$$;

REVOKE ALL ON FUNCTION public.resolve_fieldops_tasks_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_tasks_v1(TEXT, JSONB) TO authenticated, service_role;

CREATE OR REPLACE VIEW public.route_stops_visible_v1
WITH (security_invoker = true) AS
SELECT
  rs.id, rs.organization_id, rs.route_run_id, rs.client_id, rs.shipment_id,
  rs.stop_kind, rs.sequence_order, rs.planned_window_start_at, rs.planned_window_end_at,
  COALESCE((SELECT rs.metadata || jsonb_build_object('closeout', s.value - 'parcels', 'parcel_states', s.value->'parcels')
    FROM workflow_handlers.route_stop_state_readback_v1(rs.id, TRUE) AS s(value)
    WHERE s.value IS NOT NULL), rs.metadata) AS metadata,
  rs.created_at, rs.updated_at,
  rr.status AS route_run_status,
  rr.driver_user_id,
  rr.vehicle_id,
  rr.branch_id,
  rr.route_plan_id,
  rr.planned_date,
  rr.planned_start_at AS route_planned_start_at,
  rr.planned_end_at AS route_planned_end_at,
  COALESCE(
    public.route_run_assignment_projection_v1(rr.id),
    COALESCE(rr.metadata->'route_assignment', '{}'::jsonb)
  ) AS route_assignment,
  shipment_snapshot.cod_amount,
  shipment_snapshot.cod_currency,
  shipment_snapshot.payment AS payment,
  CASE
    WHEN COALESCE(shipment_snapshot.payment->>'expected_amount', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
      THEN (shipment_snapshot.payment->>'expected_amount')::numeric
    ELSE NULL
  END AS expected_amount,
  CASE lower(COALESCE(shipment_snapshot.payment->>'collection_required', ''))
    WHEN 'true' THEN TRUE
    WHEN 'false' THEN FALSE
    ELSE NULL
  END AS collection_required,
  COALESCE(shipment_snapshot.payment->'allowed_methods', '[]'::jsonb) AS allowed_methods,
  NULLIF(btrim(COALESCE(shipment_snapshot.payment->>'payment_mode_label', '')), '') AS payment_mode_label,
  latest_action.id AS shipment_action_id,
  COALESCE(
    NULLIF(btrim(COALESCE(rs.metadata #>> ARRAY['execution', 'outcome'], '')), ''),
    latest_action.route_stop_outcome,
    CASE
      WHEN latest_action.id IS NOT NULL AND latest_action.delivery_attempt_outcome = 'delivered' THEN 'completed'
      WHEN latest_action.id IS NOT NULL THEN 'attempted'
      WHEN EXISTS (
        SELECT 1
          FROM jsonb_array_elements_text(
                 CASE
                   WHEN jsonb_typeof(rr.metadata #> '{route_closeout,remaining_stop_ids}') = 'array'
                     THEN rr.metadata #> '{route_closeout,remaining_stop_ids}'
                   ELSE '[]'::jsonb
                 END
               ) AS remaining(value)
         WHERE remaining.value = rs.id::text
      ) THEN 'skipped'
      ELSE 'untouched'
    END
  ) AS route_stop_outcome,
  latest_action.delivery_attempt_outcome,
  latest_action.delivery_attempt_reason,
  latest_action.dispatch_exception_reason,
  latest_action.delivery_attempt_ndr_action,
  latest_action.delivery_attempt_count,
  latest_action.delivery_attempt_eligible,
  latest_action.delivery_attempted_at,
  COALESCE(load_scan.load_scan_count, 0) AS load_scan_count,
  load_scan.last_load_scanned_at,
  CASE
    WHEN rs.shipment_id IS NULL THEN NULL
    WHEN COALESCE(load_scan.load_scan_count, 0) > 0 THEN 'scanned'
    ELSE 'missing'
  END AS load_scan_status,
  public.route_stop_task_contact_metadata_v1(rs.id)->'address' AS destination_address
FROM public.route_stops rs
JOIN public.route_runs rr
  ON rr.id = rs.route_run_id
LEFT JOIN LATERAL public.route_stop_shipment_payment_snapshot_v1(rs.id) AS shipment_snapshot
  ON TRUE
LEFT JOIN LATERAL (
  SELECT
    sa.id,
    sa.route_stop_outcome,
    sa.delivery_attempt_outcome,
    sa.delivery_attempt_reason,
    sa.dispatch_exception_reason,
    sa.delivery_attempt_ndr_action,
    sa.delivery_attempt_count,
    sa.delivery_attempt_eligible,
    sa.delivery_attempted_at,
    sa.canonical_status
  FROM public.shipment_actions sa
  WHERE sa.organization_id = rs.organization_id
    AND sa.client_id = rs.client_id
    AND sa.shipment_id = rs.shipment_id
    AND sa.action_data->>'route_stop_id' = rs.id::text
  ORDER BY sa.timestamp DESC, sa.created_at DESC, sa.id DESC
  LIMIT 1
) AS latest_action
  ON TRUE
LEFT JOIN LATERAL public.route_stop_load_scan_summary_v1(rs.id) load_scan ON TRUE
WHERE public.route_run_actor_can_read_v1(rs.organization_id, rs.route_run_id, rr.driver_user_id);
REVOKE ALL ON TABLE public.route_stops_visible_v1 FROM PUBLIC, anon, service_role;
GRANT SELECT ON TABLE public.route_stops_visible_v1 TO authenticated, ui_rpc_executor;

DO $receipt$
DECLARE
  prior_seal text;
  prior_before jsonb;
  prior_after jsonb;
  allowed_dependency jsonb := jsonb_build_array(jsonb_build_object(
    'object_kind', 'function', 'object_id', 'workflow_handlers.route_stop_state_readback_v1(uuid,boolean,text)'::regprocedure::oid,
    'privilege', 'EXECUTE', 'column_name', NULL));
  current_plan jsonb;
  expected_after jsonb;
  digest text;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid = 'public.marketplace_review_readback_state_v1'::regclass)
      IS DISTINCT FROM current_user::regrole::oid THEN
    RAISE EXCEPTION 'Route stop readback receipt extension requires the existing receipt owner' USING ERRCODE = '42501';
  END IF;
  prior_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  IF prior_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || digest THEN
    RAISE EXCEPTION 'Marketplace predecessor receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT prior_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT prior_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
    INTO current_plan FROM public.ui_rpc_executor_privilege_plan_v1() AS p;
  SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
    entry->>'privilege', entry->>'column_name') INTO expected_after
  FROM jsonb_array_elements(prior_after || allowed_dependency) AS plan(entry);
  IF current_plan IS DISTINCT FROM expected_after THEN
    RAISE EXCEPTION 'Unexpected executor plan after extending route stop readback';
  END IF;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value) VALUES (
    'route_stop_state_readback_extension_v1',
    jsonb_build_object('predecessor_seal', prior_seal, 'plan_before', prior_before,
      'plan_after', prior_after, 'added', allowed_dependency)
  );
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || allowed_dependency) AS plan(entry)
  ) WHERE key IN ('plan_before', 'plan_after');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || digest);
END;
$receipt$;

COMMIT;
