-- Scope loader access in the FieldOps pickup and loader-today resolvers.
-- Same signatures and return shapes as 20261130232908 (pickups) and
-- 202605281800 (loader-today), so the prior release's callers keep working.
--
-- resolve_fieldops_pickups_v1: only drivers and riders read pickups, and only
-- on routes assigned to them, with tasks.read. FieldOps shows Pickups only to
-- roles with pickups.read (driver roles, 202605271620); loaders work from
-- loader-today and their load tasks, so every other role now gets no rows.
--
-- resolve_fieldops_loader_today_v1: only the active loader role (with
-- tasks.read, via fieldops_route_read_role_v1) gets data. Route, parcel and
-- driver figures cover only routes at warehouses where the caller may record
-- load scans (route_execution_manifest.load with an active branch membership,
-- warehouse_route_manifest_visible_v1) and only with tasks.complete, the same
-- checks as the load-scan writer. Any other role gets the empty envelope.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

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
      'instructions', NULLIF(origin.additional_directions, '')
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

REVOKE EXECUTE ON FUNCTION public.resolve_fieldops_pickups_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_pickups_v1(TEXT, JSONB) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_loader_today_v1(
  p_active_role TEXT DEFAULT 'loader',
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
  v_first_name TEXT;
  v_total_parcels INT := 0;
  v_scanned_parcels INT := 0;
  v_cold_chain INT := 0;
  v_live_routes INT := 0;
  v_drivers_waiting INT := 0;
  v_drivers JSONB := '[]'::jsonb;
  v_quick_actions JSONB;
  v_active_ops_session_id UUID;
  v_wave_label TEXT;
  v_bay TEXT;
  v_route_label TEXT;
  v_cut_off TEXT;
  v_route_ids UUID[] := ARRAY[]::UUID[];
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_loader_today_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();

  v_quick_actions := jsonb_build_array(
    jsonb_build_object('id','loader-scan','icon','scan','label','Scan-out','sub','Induct parcels'),
    jsonb_build_object('id','loader-manifest','icon','list','label','Manifest','sub','Route manifest'),
    jsonb_build_object('id','bay-board','icon','package','label','Bay board','sub','Driver queue - cages'),
    jsonb_build_object('id','inbound','icon','truck','label','Inbound dock','sub','Arrivals'),
    jsonb_build_object('id','hold','icon','flag','label','Hold queue','sub','Exceptions'),
    jsonb_build_object('id','sync','icon','cloud-up','label','Sync','sub','Outbox')
  );

  -- No organisation, or a role other than loader: the empty envelope. The
  -- FieldOps shell reads this resolver for every role, so other roles get no
  -- data rather than an error.
  IF v_org IS NULL OR lower(btrim(COALESCE(p_active_role, ''))) IS DISTINCT FROM 'loader' THEN
    RETURN jsonb_build_object(
      'greeting_name', NULL,
      'active_ops_session_id', NULL,
      'wave_label', NULL,
      'bay', NULL,
      'route_label', NULL,
      'cut_off', NULL,
      'cold_chain_count', 0,
      'live_routes', 0,
      'total_parcels', 0,
      'scanned_parcels', 0,
      'drivers_waiting', 0,
      'quick_actions', v_quick_actions,
      'drivers', '[]'::jsonb
    );
  END IF;

  -- Raises 42501 unless the caller is a tenant user whose active role is a
  -- held loader role with tasks.read.
  PERFORM public.fieldops_route_read_role_v1(p_active_role, v_org, 'tasks');

  v_first_name := public.fieldops_v2_user_first_name_v1(v_user_id);

  -- Loader session context is canonicalized through ops_sessions. A loader
  -- with an open warehouse_scan session can induct against its backend-read
  -- bay; no fixture bay is ever substituted when no session exists.
  SELECT
    os.id,
    NULLIF(btrim(COALESCE(os.metadata->>'wave_label', os.metadata->>'wave', '')), ''),
    NULLIF(btrim(COALESCE(os.metadata->>'bay', os.metadata->>'active_bay', os.metadata->>'bay_id', '')), ''),
    NULLIF(btrim(COALESCE(os.metadata->>'route_label', os.metadata->>'route', os.metadata->>'route_id', '')), ''),
    NULLIF(btrim(COALESCE(os.metadata->>'cut_off', os.metadata->>'cutoff', os.metadata->>'cut_off_at', '')), '')
    INTO v_active_ops_session_id, v_wave_label, v_bay, v_route_label, v_cut_off
    FROM public.ops_sessions os
   WHERE os.organization_id = v_org
     AND os.actor_user_id = v_user_id
     AND os.session_type = 'warehouse_scan'
     AND os.status = 'open'
   ORDER BY os.opened_at DESC, os.created_at DESC
   LIMIT 1;

  -- Live routes at warehouses where the caller may record load scans, with
  -- the same permission checks as the load-scan writer.
  IF COALESCE(public.user_has_permission_v1('tasks.complete', v_org), FALSE) THEN
    v_route_ids := ARRAY(
      SELECT rr.id
        FROM public.route_runs rr
       WHERE rr.organization_id = v_org
         AND rr.status IN ('planned', 'loading', 'staged', 'started', 'in_progress')
         AND EXISTS (
           SELECT 1
             FROM public.warehouse_route_manifest_visible_v1(rr.id, 'route_execution_manifest.load') visible
            WHERE visible.id = rr.id
         )
    );
  END IF;

  v_live_routes := COALESCE(array_length(v_route_ids, 1), 0);

  SELECT
    COALESCE(COUNT(*), 0)::int,
    COALESCE(SUM(CASE WHEN COALESCE(rs.metadata->>'scan_state', '') IN ('scanned', 'inducted', 'loaded')
                      THEN 1 ELSE 0 END), 0)::int,
    COALESCE(SUM(CASE WHEN COALESCE((rs.metadata->>'cold_chain')::boolean, FALSE)
                      THEN 1 ELSE 0 END), 0)::int
    INTO v_total_parcels, v_scanned_parcels, v_cold_chain
    FROM public.route_stops rs
   WHERE rs.organization_id = v_org
     AND rs.route_run_id = ANY(v_route_ids);

  -- Driver names only for routes at the caller's own warehouses: the loader
  -- hands those drivers their cages.
  WITH run_progress AS (
    SELECT
      rr.id AS run_id,
      rr.driver_user_id,
      rr.status AS run_status,
      COUNT(rs.id) AS stop_total,
      SUM(CASE WHEN COALESCE(rs.metadata->>'scan_state', '') IN ('scanned', 'inducted', 'loaded')
               THEN 1 ELSE 0 END) AS stop_scanned
    FROM public.route_runs rr
    LEFT JOIN public.route_stops rs
      ON rs.route_run_id = rr.id
     AND rs.organization_id = rr.organization_id
    WHERE rr.organization_id = v_org
      AND rr.id = ANY(v_route_ids)
      AND rr.driver_user_id IS NOT NULL
    GROUP BY rr.id, rr.driver_user_id, rr.status
  )
  SELECT
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'name',   COALESCE(u.full_name, '-'),
          'route',  COALESCE('RT-' || substr(rp.run_id::text, 1, 8), '-'),
          'pct',    CASE WHEN rp.stop_total > 0
                         THEN ROUND((rp.stop_scanned::numeric / rp.stop_total) * 100)::int
                         ELSE 0 END,
          'status', CASE WHEN COALESCE(rp.stop_scanned, 0) > 0 THEN 'loading' ELSE 'waiting' END
        )
        ORDER BY u.full_name
      ),
      '[]'::jsonb
    ),
    COALESCE(SUM(CASE WHEN COALESCE(rp.stop_scanned, 0) = 0 THEN 1 ELSE 0 END), 0)::int
    INTO v_drivers, v_drivers_waiting
    FROM run_progress rp
    LEFT JOIN public.users u
      ON u.id = rp.driver_user_id
     AND u.organization_id = v_org;

  RETURN jsonb_build_object(
    'greeting_name', v_first_name,
    'active_ops_session_id', v_active_ops_session_id,
    'wave_label', v_wave_label,
    'bay', v_bay,
    'route_label', v_route_label,
    'cut_off', v_cut_off,
    'cold_chain_count', v_cold_chain,
    'live_routes', v_live_routes,
    'total_parcels', v_total_parcels,
    'scanned_parcels', v_scanned_parcels,
    'drivers_waiting', v_drivers_waiting,
    'quick_actions', v_quick_actions,
    'drivers', v_drivers
  );
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_fieldops_loader_today_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_loader_today_v1(TEXT, JSONB) TO authenticated, service_role;

COMMIT;
