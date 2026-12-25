-- Honest trip and pickup reads for the driver app.
-- Same signatures and top-level keys as 20261127162400 (trips), 20261208130628
-- (pickups) and 202605120300 (trip stage), so the prior release keeps working.
--
-- resolve_fieldops_trips_v1: an unknown arrival estimate or distance is NULL
-- (it read 0, shown as "Now" and "0 km"); the vehicle falls back to the
-- assigned vehicle's plate; origin and dest carry the hub's coordinates when
-- the trip names a branch of the same tenant; a canceled trip reads finished;
-- the list holds the newest 200 trips, open ones first.
-- resolve_fieldops_pickups_v1: meta carries the pickup address coordinates.
-- advance_fieldops_trip_stage_v1: a trip with no recorded stage advances from
-- the stage the resolver shows, not always from "assigned".
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.resolve_fieldops_trips_v1(
  p_active_role TEXT DEFAULT 'driver',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_role TEXT;
  v_rows JSONB := '[]'::jsonb;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_trips_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  v_role := public.fieldops_route_read_role_v1(p_active_role, v_org, 'routes');

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id',              rr.id::text,
        'code',            'TRIP-' || substr(rr.id::text, 1, 8),
        'leg',             COALESCE(rr.metadata->>'leg', 'Hub → Hub'),
        'driver',          CASE WHEN rr.driver_user_id = v_user_id THEN 'You'
                                ELSE COALESCE(rr.metadata->>'driver_name', '—') END,
        'vehicle',         COALESCE(NULLIF(btrim(rr.metadata->>'vehicle'), ''), vehicle.plate_number, '—'),
        -- 2nd-pass audit fix: prefer explicit metadata.stage when present
        -- (already in FE allow-list); else map rr.status (run-status
        -- vocabulary) into the FE trip-stage allow-list. Unknown values
        -- safely fall to "assigned".
        'stage',           CASE
                             WHEN rr.metadata->>'stage' IN (
                               'assigned', 'gate-in', 'loading', 'sealed',
                               'in-transit', 'arrived', 'gate-out', 'reconciled'
                             ) THEN rr.metadata->>'stage'
                             WHEN rr.status = 'pending'      THEN 'assigned'
                             WHEN rr.status = 'in_progress'  THEN 'in-transit'
                             WHEN rr.status = 'completed'    THEN 'reconciled'
                             WHEN rr.status = 'closed'       THEN 'reconciled'
                             WHEN rr.status IN ('canceled', 'cancelled') THEN 'reconciled'
                             ELSE 'assigned'
                           END,
        'origin',          jsonb_build_object(
          'id',   COALESCE(rr.metadata->>'origin_hub_id', 'HUB-ORG'),
          'name', COALESCE(rr.metadata->>'origin_hub_name', origin_hub.name, 'Origin hub'),
          'latitude',  ST_Y(origin_hub.coordinates::geometry),
          'longitude', ST_X(origin_hub.coordinates::geometry)
        ),
        'dest',            jsonb_build_object(
          'id',   COALESCE(rr.metadata->>'dest_hub_id', 'HUB-ORG'),
          'name', COALESCE(rr.metadata->>'dest_hub_name', dest_hub.name, 'Dest hub'),
          'latitude',  ST_Y(dest_hub.coordinates::geometry),
          'longitude', ST_X(dest_hub.coordinates::geometry)
        ),
        'plannedDepart',   COALESCE(rr.metadata->>'planned_depart', ''),
        'plannedArrive',   COALESCE(rr.metadata->>'planned_arrive', ''),
        -- NULL means the arrival estimate or distance is not known.
        'etaMin',          (rr.metadata->>'eta_min')::numeric::int,
        'distance',        (rr.metadata->>'distance_km')::numeric::int,
        'totalParcels',    COALESCE((rr.metadata->>'total_parcels')::numeric, 0)::int,
        'scanned',         COALESCE((rr.metadata->>'scanned_parcels')::numeric, 0)::int,
        'sealNo',          rr.metadata->>'seal_no',
        'manifest',        COALESCE(rr.metadata->'manifest', '[]'::jsonb)
      )
      ORDER BY rr.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_rows
  FROM (
    SELECT run.*
      FROM public.route_runs run
     WHERE run.organization_id = v_org
       AND (v_role NOT IN ('driver', 'rider') OR run.driver_user_id = v_user_id)
       AND COALESCE(run.metadata->>'kind', 'route') = ANY (ARRAY['route', 'trip', 'linehaul', 'transfer'])
     ORDER BY run.status IN ('completed', 'closed', 'canceled', 'cancelled'), run.created_at DESC
     LIMIT 200
  ) rr
  LEFT JOIN public.vehicles vehicle
    ON vehicle.id = rr.vehicle_id
   AND vehicle.organization_id = rr.organization_id
  -- A trip names its hubs by branch id or branch code, inside its own tenant.
  LEFT JOIN LATERAL (
    SELECT b.name, b.coordinates
      FROM public.branches b
     WHERE b.organization_id = rr.organization_id
       AND (b.id::text = lower(btrim(rr.metadata->>'origin_hub_id'))
            OR b.code = lower(btrim(rr.metadata->>'origin_hub_id')))
     ORDER BY b.id
     LIMIT 1
  ) AS origin_hub ON TRUE
  LEFT JOIN LATERAL (
    SELECT b.name, b.coordinates
      FROM public.branches b
     WHERE b.organization_id = rr.organization_id
       AND (b.id::text = lower(btrim(rr.metadata->>'dest_hub_id'))
            OR b.code = lower(btrim(rr.metadata->>'dest_hub_id')))
     ORDER BY b.id
     LIMIT 1
  ) AS dest_hub ON TRUE;

  RETURN v_rows;
END;
$$;


CREATE OR REPLACE FUNCTION public.resolve_fieldops_pickups_v1(p_active_role text DEFAULT 'driver'::text, p_context jsonb DEFAULT '{}'::jsonb)
 RETURNS TABLE(task_id text, type text, title text, sub text, urgency text, cta text, route text, eta_iso timestamp with time zone, priority integer, area text, code text, action text, tone text, meta jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_caller_org UUID;
  v_active_role TEXT;
  v_now TIMESTAMPTZ := now();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_pickups_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_caller_org := public.current_user_org_id();
  IF v_caller_org IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_pickups_v1: caller has no organization context'
      USING ERRCODE = '42501';
  END IF;

  -- Raises 42501 unless the caller holds the active role it names.
  v_active_role := public.fieldops_route_read_role_v1(p_active_role, v_caller_org, 'tasks');

  -- Pickups are a driver and rider surface: only the caller's own routes,
  -- and only with tasks.read. Every other role gets no rows.
  IF v_active_role NOT IN ('driver', 'rider')
     OR NOT COALESCE(public.user_has_permission_v1('tasks.read', v_caller_org), FALSE) THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    ('pickup:' || rs.id::text)                                              AS task_id,
    'pickup'::text                                                          AS type,
    COALESCE(s.tracking_number, 'PU-' || substr(rs.id::text, 1, 6))         AS title,
    CONCAT_WS(' - ',
      NULLIF(s.service_level, ''),
      'box ' || pickup_projection.expected_qty::text,
      NULLIF(rs.metadata->>'area', '')
    )                                                                       AS sub,
    public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now)  AS urgency,
    CASE
      WHEN pickup_projection.pickup_status IN ('completed', 'failed') THEN 'Readback'
      WHEN rs.planned_window_start_at IS NOT NULL
       AND rs.planned_window_start_at <= v_now + INTERVAL '60 minutes' THEN 'Pick up'
      ELSE 'Open'
    END                                                                     AS cta,
    ('/mobile/pickup/' || rs.id::text)                                      AS route,
    rs.planned_window_start_at                                              AS eta_iso,
    public.fieldops_v2_priority_int(s.priority_score)                       AS priority,
    COALESCE(NULLIF(rs.metadata->>'area', ''), NULLIF(origin.district, ''), NULLIF(origin.city, '')) AS area,
    s.tracking_number                                                       AS code,
    'pickup'::text                                                          AS action,
    public.fieldops_v2_resolve_tone(
      public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now),
      public.fieldops_v2_priority_int(s.priority_score),
      rs.planned_window_start_at,
      v_now
    )                                                                       AS tone,
    jsonb_strip_nulls(jsonb_build_object(
      'route_stop_id', rs.id,
      'stop_kind', rs.stop_kind,
      'status', pickup_projection.pickup_status,
      'route_stop_status', pickup_projection.route_stop_status,
      'pickup_status', pickup_projection.pickup_status,
      'expected_qty', pickup_projection.expected_qty,
      'picked', pickup_projection.picked_qty,
      'failure_reason', pickup_projection.failure_reason,
      'failure_note', pickup_projection.failure_note,
      'route_stop_task_id', route_task.task_id,
      'task_event_id', latest_action.task_event_id,
      'workflow_run_id', latest_action.workflow_run_id,
      'shipment_action_id', latest_action.shipment_action_id,
      'route_run_id', rr.id,
      'route_run_status', rr.status,
      'shipment_id', rs.shipment_id,
      'client_id', rs.client_id,
      'sender_id', s.sender_id,
      'sequence_order', rs.sequence_order,
      'service_level', s.service_level,
      'box_count', s.box_count,
      'shipment_status', s.status,
      'service_type', s.service_type,
      'tracking_number', s.tracking_number,
      'merchant', COALESCE(NULLIF(sender.brand_name, ''), NULLIF(sender.name, ''), NULLIF(client.name, '')),
      'address', CONCAT_WS(', ',
        NULLIF(origin.normalized_line1, ''),
        NULLIF(origin.district, ''),
        NULLIF(origin.city, '')
      ),
      'window', CONCAT_WS(' - ',
        CASE WHEN s.promised_window_start_at IS NOT NULL THEN to_char(s.promised_window_start_at, 'HH24:MI') ELSE NULL END,
        CASE WHEN s.promised_window_end_at IS NOT NULL THEN to_char(s.promised_window_end_at, 'HH24:MI') ELSE NULL END
      ),
      'instructions', NULLIF(origin.additional_directions, ''),
      'latitude', ST_Y(origin.coordinates::geometry),
      'longitude', ST_X(origin.coordinates::geometry)
    ))                                                                      AS meta
  FROM public.route_runs rr
  JOIN public.route_stops rs
    ON rs.route_run_id = rr.id
   AND rs.organization_id = rr.organization_id
  LEFT JOIN public.shipments s
    ON s.id = rs.shipment_id
   AND s.client_id = rs.client_id
  LEFT JOIN public.clients client
    ON client.id = rs.client_id
   AND client.organization_id = rr.organization_id
  LEFT JOIN public.senders sender
    ON sender.id = s.sender_id
   AND sender.client_id = rs.client_id
  LEFT JOIN public.addresses origin
    ON origin.id = s.origin_address_id
   AND origin.client_id = rs.client_id
  LEFT JOIN LATERAL (
    SELECT
      lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending')) AS route_stop_status,
      lower(COALESCE(NULLIF(btrim(s.status), ''), 'pending')) AS shipment_status,
      GREATEST(COALESCE(s.box_count, 0), 0)::int AS expected_qty,
      NULLIF(btrim(COALESCE(
        rs.metadata #>> '{last_proof,evidence,confirmed_quantity}',
        rs.metadata #>> '{last_proof,evidence,pickup,confirmed_quantity}',
        rs.metadata #>> '{last_proof,evidence,picked}',
        ''
      )), '') AS confirmed_quantity_text,
      NULLIF(btrim(COALESCE(
        rs.metadata #>> '{last_proof,evidence,status_reason}',
        rs.metadata #>> '{last_proof,evidence,reason_code}',
        rs.metadata #>> '{last_proof,evidence,exception_reason}',
        rs.metadata #>> '{last_proof,evidence,pickup,failure_reason}',
        ''
      )), '') AS failure_reason,
      NULLIF(btrim(COALESCE(
        rs.metadata #>> '{last_proof,evidence,exception_notes}',
        rs.metadata #>> '{last_proof,evidence,pickup,failure_notes}',
        ''
      )), '') AS failure_note
  ) AS projection_seed ON TRUE
  LEFT JOIN LATERAL (
    SELECT
      projection_seed.route_stop_status,
      CASE
        WHEN projection_seed.route_stop_status IN ('failed')
          OR projection_seed.shipment_status = 'pickup_failed' THEN 'failed'
        WHEN projection_seed.route_stop_status IN ('done', 'completed')
          OR projection_seed.shipment_status IN ('in_transit', 'picked_up') THEN 'completed'
        ELSE 'pending'
      END AS pickup_status,
      projection_seed.expected_qty,
      CASE
        WHEN projection_seed.route_stop_status IN ('done', 'completed')
          OR projection_seed.shipment_status IN ('in_transit', 'picked_up') THEN projection_seed.expected_qty
        WHEN COALESCE(projection_seed.confirmed_quantity_text, '') ~ '^[0-9]+$' THEN
          LEAST(projection_seed.expected_qty, projection_seed.confirmed_quantity_text::int)
        ELSE LEAST(projection_seed.expected_qty, (
          WITH parcel_barcodes AS (
            SELECT b.barcode
            FROM public.shipment_boxes b
            WHERE b.organization_id = rs.organization_id AND b.client_id = rs.client_id
              AND b.shipment_id = rs.shipment_id
          )
          SELECT count(DISTINCT se.barcode)
          FROM public.scan_events se
          WHERE se.organization_id = rs.organization_id AND se.route_run_id = rr.id
            AND se.route_stop_id = rs.id AND se.client_id = rs.client_id
            AND se.shipment_id = rs.shipment_id AND se.scan_type = 'stop_parcel'
            AND (
              se.barcode IN (SELECT b.barcode FROM parcel_barcodes b)
              OR (se.barcode = s.tracking_number AND NOT EXISTS (SELECT 1 FROM parcel_barcodes))
            )
        ))::int
      END AS picked_qty,
      projection_seed.failure_reason,
      projection_seed.failure_note
  ) AS pickup_projection ON TRUE
  LEFT JOIN LATERAL (
    SELECT t.id::text AS task_id
      FROM public.tasks t
      JOIN public.task_types tt
        ON tt.id = t.task_type_id
       AND tt.organization_id = t.organization_id
     WHERE t.organization_id = rr.organization_id
       AND t.resource_type = 'route_stop'
       AND t.resource_id = rs.id
       AND tt.key = 'route_stop_execute'
     ORDER BY
       CASE WHEN lower(COALESCE(t.status, '')) IN ('completed', 'cancelled', 'canceled') THEN 1 ELSE 0 END,
       t.created_at DESC,
       t.id DESC
     LIMIT 1
  ) AS route_task ON TRUE
  LEFT JOIN LATERAL (
    SELECT
      sa.id::text AS shipment_action_id,
      NULLIF(sa.action_data->>'task_event_id', '') AS task_event_id,
      NULLIF(sa.action_data->>'workflow_run_id', '') AS workflow_run_id
      FROM public.shipment_actions sa
     WHERE sa.organization_id = rr.organization_id
       AND sa.shipment_id = rs.shipment_id
       AND sa.action_data->>'route_stop_id' = rs.id::text
     ORDER BY sa.timestamp DESC, sa.created_at DESC, sa.id DESC
     LIMIT 1
  ) AS latest_action ON TRUE
  WHERE rr.organization_id = v_caller_org
    AND rs.stop_kind = 'pickup'
    AND (
      lower(COALESCE(rr.status, '')) NOT IN ('completed', 'cancelled', 'canceled', 'closed')
      OR (
        lower(COALESCE(rr.status, '')) = 'completed'
        AND pickup_projection.pickup_status IN ('completed', 'failed')
        AND COALESCE(rr.updated_at, rr.ended_at, rr.created_at) >= v_now - INTERVAL '12 hours'
      )
    )
    AND rr.driver_user_id = v_user_id
  ORDER BY
    CASE
      WHEN pickup_projection.pickup_status = 'pending'
       AND public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now) = 'now' THEN 0
      WHEN pickup_projection.pickup_status = 'pending'
       AND public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now) = 'today' THEN 1
      ELSE 2
    END,
    public.fieldops_v2_priority_int(s.priority_score) DESC,
    rs.planned_window_start_at NULLS LAST,
    rs.sequence_order;
END;
$function$;

CREATE OR REPLACE FUNCTION public.advance_fieldops_trip_stage_v1(
  p_trip_id UUID,
  p_next_stage TEXT,
  p_seal_no TEXT,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id  UUID := auth.uid();
  v_org      UUID;
  v_next     TEXT := lower(btrim(COALESCE(p_next_stage, '')));
  v_run      public.route_runs%ROWTYPE;
  v_meta     JSONB;
  v_existing UUID;
  v_decision_id UUID;
  v_current   TEXT;
  v_stages    TEXT[] := ARRAY[
    'assigned', 'gate-in', 'loading', 'sealed',
    'in-transit', 'arrived', 'gate-out', 'reconciled'
  ];
  v_cur_idx INT;
  v_next_idx INT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires organization context' USING ERRCODE = '42501';
  END IF;

  IF p_trip_id IS NULL THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires trip_id' USING ERRCODE = '22023';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF NOT (v_next = ANY (v_stages)) THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1: invalid next_stage %', p_next_stage USING ERRCODE = '22023';
  END IF;

  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_trip_stage', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'trip_id', p_trip_id
    );
  END IF;

  SELECT * INTO v_run FROM public.route_runs WHERE id = p_trip_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1: trip % not found', p_trip_id USING ERRCODE = '22023';
  END IF;
  IF v_run.organization_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1: trip % outside tenant scope', p_trip_id USING ERRCODE = '42501';
  END IF;

  v_meta := COALESCE(v_run.metadata, '{}'::jsonb);
  -- Same fallback as resolve_fieldops_trips_v1, so the step the driver sees is
  -- the step this function advances from.
  v_current := CASE
    WHEN NULLIF(btrim(v_meta->>'stage'), '') IS NOT NULL THEN lower(btrim(v_meta->>'stage'))
    WHEN v_run.status = 'in_progress' THEN 'in-transit'
    WHEN v_run.status IN ('completed', 'closed', 'cancelled') THEN 'reconciled'
    ELSE 'assigned'
  END;

  -- Locate stages in the ordered vocabulary.
  v_cur_idx  := array_position(v_stages, v_current);
  v_next_idx := array_position(v_stages, v_next);

  IF v_cur_idx IS NULL THEN
    -- current is unknown vocab; treat as assigned
    v_cur_idx := 1;
  END IF;
  IF v_next_idx IS NULL THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1: invalid next_stage %', p_next_stage USING ERRCODE = '22023';
  END IF;
  -- Only the next legal step is accepted.
  IF v_next_idx <> v_cur_idx + 1 THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1: invalid transition % -> %', v_current, v_next USING ERRCODE = 'P0001';
  END IF;

  v_meta := jsonb_set(v_meta, '{stage}', to_jsonb(v_next), TRUE);
  IF NULLIF(btrim(COALESCE(p_seal_no, '')), '') IS NOT NULL THEN
    v_meta := jsonb_set(v_meta, '{seal_no}', to_jsonb(p_seal_no), TRUE);
  END IF;

  UPDATE public.route_runs
     SET metadata = v_meta,
         updated_at = now()
   WHERE id = v_run.id;

  v_decision_id := public.log_decision(
    p_organization_id     := v_org,
    p_decision_category   := 'fieldops_trip_stage',
    p_resource_type       := 'route_run',
    p_resource_id         := v_run.id,
    p_decision_point      := 'advance_stage',
    p_decision_outcome    := v_next,
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id      := p_idempotency_key,
    p_decision_inputs     := jsonb_strip_nulls(jsonb_build_object(
                               'previous_stage', v_current,
                               'next_stage',     v_next,
                               'seal_no',        NULLIF(btrim(COALESCE(p_seal_no, '')), ''),
                               'actor_user_id',  v_user_id
                             )),
    p_decision_reason     := NULL,
    p_settings_resolution_id := NULL
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', v_next,
    'trip_id', v_run.id
  );
END;
$$;


REVOKE EXECUTE ON FUNCTION public.resolve_fieldops_trips_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_trips_v1(TEXT, JSONB) TO authenticated, service_role;
REVOKE EXECUTE ON FUNCTION public.resolve_fieldops_pickups_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_pickups_v1(TEXT, JSONB) TO authenticated, service_role;
REVOKE EXECUTE ON FUNCTION public.advance_fieldops_trip_stage_v1(UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.advance_fieldops_trip_stage_v1(UUID, TEXT, TEXT, UUID) TO authenticated, service_role;

COMMIT;
