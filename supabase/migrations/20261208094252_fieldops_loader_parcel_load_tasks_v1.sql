-- FieldOps loaders load delivery routes by parcel barcode (#2161).
-- Replaces the task source behind the late-bound resolve_fieldops_tasks_v1
-- wrapper (20261205160248). Same signature and return shape; the loader
-- branch adds one task per parcel for departing routes at warehouses where
-- the caller holds route_execution_manifest.load, and keeps every earlier row.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_tasks_base_v1(
  p_active_role TEXT DEFAULT 'driver',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (
  task_id TEXT,
  type TEXT,
  title TEXT,
  sub TEXT,
  urgency TEXT,
  cta TEXT,
  route TEXT,
  eta_iso TIMESTAMPTZ,
  priority INT,
  area TEXT,
  code TEXT,
  action TEXT,
  tone TEXT,
  meta JSONB
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_caller_org UUID;
  v_active_role TEXT;
  v_now TIMESTAMPTZ := now();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_tasks_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  v_caller_org := public.current_user_org_id();
  IF v_caller_org IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_tasks_v1: caller has no organization context' USING ERRCODE = '42501';
  END IF;

  v_active_role := public.fieldops_route_read_role_v1(p_active_role, v_caller_org, 'tasks');

  IF v_active_role IN ('driver', 'rider') THEN
    RETURN QUERY
    SELECT
      ('stop:' || rs.id::text) AS task_id,
      COALESCE(rs.stop_kind, 'delivery') AS type,
      CASE
        WHEN lower(COALESCE(rs.stop_kind, '')) = 'pickup'
        THEN COALESCE(NULLIF(btrim(s.client_reference_number), ''), NULLIF(btrim(s.tracking_number), ''), 'STOP-' || substr(rs.id::text, 1, 6))
        ELSE COALESCE(NULLIF(btrim(s.tracking_number), ''), NULLIF(btrim(s.client_reference_number), ''), 'STOP-' || substr(rs.id::text, 1, 6))
      END AS title,
      CONCAT_WS(
        ' ' || chr(183) || ' ',
        NULLIF(s.service_level, ''),
        NULLIF(rs.metadata->>'area', '')
      ) AS sub,
      public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now) AS urgency,
      CASE lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending'))
        WHEN 'done' THEN 'Done'
        WHEN 'failed' THEN 'Failed'
        WHEN 'partial' THEN 'Partial'
        ELSE CASE
          WHEN rs.planned_window_start_at IS NOT NULL
           AND rs.planned_window_start_at <= v_now + INTERVAL '60 minutes' THEN 'Start'
          ELSE 'Open'
        END
      END AS cta,
      ('/mobile/stop/' || rs.id::text) AS route,
      rs.planned_window_start_at AS eta_iso,
      public.fieldops_v2_priority_int(s.priority_score) AS priority,
      NULLIF(rs.metadata->>'area', '') AS area,
      s.tracking_number AS code,
      lower(rs.stop_kind) AS action,
      CASE lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending'))
        WHEN 'done' THEN 'success'
        WHEN 'failed' THEN 'danger'
        WHEN 'partial' THEN 'warning'
        ELSE public.fieldops_v2_resolve_tone(
          public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now),
          public.fieldops_v2_priority_int(s.priority_score),
          rs.planned_window_start_at,
          v_now
        )
      END AS tone,
      jsonb_strip_nulls(jsonb_build_object(
        'route_run_id', rr.id,
        'route_run_status', rr.status,
        'route_stop_status', lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending')),
        'shipment_id', rs.shipment_id,
        'client_id', rs.client_id,
        'sequence_order', rs.sequence_order,
        'service_level', s.service_level,
        'cod_amount', s.cod_amount,
        'cod_currency', collection.currency,
        'box_count', s.box_count,
        'shipment_status', s.status,
        'client_reference_number', NULLIF(btrim(s.client_reference_number), ''),
        'tracking_number', NULLIF(btrim(s.tracking_number), ''),
        'display_reference', CASE
          WHEN lower(COALESCE(rs.stop_kind, '')) = 'pickup'
          THEN COALESCE(NULLIF(btrim(s.client_reference_number), ''), NULLIF(btrim(s.tracking_number), ''))
          ELSE COALESCE(NULLIF(btrim(s.tracking_number), ''), NULLIF(btrim(s.client_reference_number), ''))
        END,
        'destination_address_id', s.destination_address_id,
        'address_validation_status', da.validation_status,
        'short_address', NULLIF(da.sa_short_code, ''),
        'short_national_address', NULLIF(da.sa_short_code, ''),
        'latitude', geo.latitude,
        'longitude', geo.longitude,
        'destination_latitude', geo.latitude,
        'destination_longitude', geo.longitude,
        'geocoding_status', CASE
          WHEN da.id IS NULL THEN NULL
          WHEN geo.latitude IS NULL OR geo.longitude IS NULL THEN 'needs_review'
          ELSE 'geocoded'
        END,
        'geocoding_accuracy', geo.accuracy_type,
        'geocoding_confidence', geo.confidence_score,
        'geocoding_accuracy_m', geo.accuracy_m,
        'geocoding_provider', geo.provider_name,
        'geocoding_match_strategy', COALESCE(
          geo.match_strategy,
          CASE WHEN NULLIF(da.sa_short_code, '') IS NOT NULL THEN 'sa_short_code' ELSE NULL END
        )
      )) AS meta
    FROM public.route_runs rr
    JOIN public.route_stops rs
      ON rs.route_run_id = rr.id
     AND rs.organization_id = rr.organization_id
    LEFT JOIN public.shipments s
      ON s.id = rs.shipment_id
     AND s.client_id = rs.client_id
    LEFT JOIN LATERAL public.fieldops_route_stop_collection_v1(rs, s, rr.branch_id) collection ON TRUE
    LEFT JOIN public.addresses da
      ON da.id = s.destination_address_id
     AND da.client_id = s.client_id
     AND da.organization_id = rr.organization_id
    LEFT JOIN LATERAL (
      SELECT
        g.provider_name,
        g.confidence_score,
        g.accuracy_type,
        ST_Y(g.coordinates::geometry) AS latitude,
        ST_X(g.coordinates::geometry) AS longitude,
        CASE
          WHEN jsonb_typeof(g.metadata->'accuracy_m') = 'number'
          THEN (g.metadata->>'accuracy_m')::NUMERIC
          WHEN jsonb_typeof(g.metadata->'accuracyM') = 'number'
          THEN (g.metadata->>'accuracyM')::NUMERIC
          ELSE NULL
        END AS accuracy_m,
        COALESCE(
          NULLIF(g.metadata->>'match_strategy', ''),
          NULLIF(g.metadata->>'match_type', ''),
          NULLIF(g.metadata->>'source', '')
        ) AS match_strategy
      FROM public.geocodes g
      WHERE g.address_id = da.id
        AND g.client_id = da.client_id
        AND g.organization_id = da.organization_id
      ORDER BY
        CASE WHEN COALESCE(g.is_primary, FALSE) THEN 0 ELSE 1 END,
        g.geocoded_at DESC NULLS LAST
      LIMIT 1
    ) geo ON TRUE
    WHERE rr.organization_id = v_caller_org
      AND rr.driver_user_id = v_user_id
      AND (
        rr.status NOT IN ('completed', 'cancelled', 'closed')
        OR (
          rr.status = 'completed'
          AND lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending')) IN ('done', 'failed', 'partial')
          AND COALESCE(rr.updated_at, rr.ended_at, rr.created_at) >= v_now - INTERVAL '12 hours'
        )
      )
    ORDER BY
      CASE public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now)
        WHEN 'now' THEN 0
        WHEN 'today' THEN 1
        ELSE 2
      END,
      public.fieldops_v2_priority_int(s.priority_score) DESC,
      rs.planned_window_start_at NULLS LAST,
      rs.sequence_order;

  ELSIF v_active_role = 'loader' THEN
    -- Departing routes at the caller's assigned warehouse: one load task per
    -- parcel, keyed by the parcel barcode that record_scan_event_v1 matches.
    -- These rows come first so the app's route selection lands on the
    -- loader's own warehouse route. Pickup, load and transfer stops keep
    -- the rows below unchanged.
    RETURN QUERY
    WITH warehouse_routes AS (
      SELECT rr.id, rr.organization_id, rr.branch_id, rr.status, rr.planned_start_at
      FROM public.route_runs rr
      WHERE rr.organization_id = v_caller_org
        AND rr.status IN ('planned', 'loading', 'in_progress', 'started')
        AND rr.branch_id IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM public.warehouse_route_manifest_visible_v1(rr.id, 'route_execution_manifest.load') visible
          WHERE visible.branch_id = rr.branch_id
        )
    )
    SELECT
      ('parcel:' || rs.id::text || ':' || sb.id::text) AS task_id,
      COALESCE(rs.stop_kind, 'delivery') AS type,
      btrim(sb.barcode) AS title,
      CONCAT_WS(' ' || chr(183) || ' ', NULLIF(btrim(s.tracking_number), ''), NULLIF(s.service_level, '')) AS sub,
      public.fieldops_v2_classify_urgency(COALESCE(wr.planned_start_at, rs.planned_window_start_at), v_now) AS urgency,
      CASE WHEN load_scan.scanned THEN 'Done' ELSE 'Scan' END AS cta,
      ('/mobile/loader-scan?stop=' || rs.id::text) AS route,
      COALESCE(wr.planned_start_at, rs.planned_window_start_at) AS eta_iso,
      public.fieldops_v2_priority_int(s.priority_score) AS priority,
      NULLIF(rs.metadata->>'area', '') AS area,
      btrim(sb.barcode) AS code,
      'load_scan' AS action,
      CASE
        WHEN load_scan.scanned THEN 'success'
        ELSE public.fieldops_v2_resolve_tone(
          public.fieldops_v2_classify_urgency(COALESCE(wr.planned_start_at, rs.planned_window_start_at), v_now),
          public.fieldops_v2_priority_int(s.priority_score),
          COALESCE(wr.planned_start_at, rs.planned_window_start_at),
          v_now
        )
      END AS tone,
      jsonb_strip_nulls(jsonb_build_object(
        'route_run_id', wr.id,
        'route_run_status', wr.status,
        'branch_id', wr.branch_id,
        'route_stop_id', rs.id,
        'route_stop_status', lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending')),
        'stop_kind', COALESCE(rs.stop_kind, 'delivery'),
        'sequence_order', rs.sequence_order,
        'shipment_id', rs.shipment_id,
        'client_id', rs.client_id,
        'shipment_box_id', sb.id,
        'box_number', sb.box_number,
        'parcel_barcode', btrim(sb.barcode),
        'parcel_status', CASE WHEN load_scan.scanned THEN 'scanned' ELSE 'pending' END,
        'box_count', s.box_count,
        'shipment_status', s.status,
        'client_reference_number', NULLIF(btrim(s.client_reference_number), ''),
        'tracking_number', NULLIF(btrim(s.tracking_number), ''),
        'display_reference', btrim(sb.barcode)
      )) AS meta
    FROM warehouse_routes wr
    JOIN public.route_stops rs
      ON rs.route_run_id = wr.id
     AND rs.organization_id = wr.organization_id
    JOIN public.shipments s
      ON s.id = rs.shipment_id
     AND s.client_id = rs.client_id
     AND s.organization_id = wr.organization_id
    JOIN public.shipment_boxes sb
      ON sb.shipment_id = s.id
     AND sb.client_id = s.client_id
     AND sb.organization_id = s.organization_id
    CROSS JOIN LATERAL (
      SELECT EXISTS (
        SELECT 1
        FROM public.scan_events se
        WHERE se.organization_id = wr.organization_id
          AND se.route_run_id = wr.id
          AND se.scan_type = 'load'
          AND upper(btrim(se.barcode)) = upper(btrim(sb.barcode))
          AND (se.route_stop_id IS NULL OR se.route_stop_id = rs.id)
      ) AS scanned
    ) load_scan
    WHERE COALESCE(rs.stop_kind, 'delivery') NOT IN ('pickup', 'load', 'transfer')
      AND NULLIF(btrim(sb.barcode), '') IS NOT NULL
    ORDER BY
      wr.planned_start_at NULLS LAST,
      wr.id,
      rs.sequence_order,
      sb.box_number,
      sb.barcode;

    RETURN QUERY
    SELECT
      ('stop:' || rs.id::text) AS task_id,
      COALESCE(rs.stop_kind, 'pickup') AS type,
      CASE
        WHEN lower(COALESCE(rs.stop_kind, '')) = 'pickup'
        THEN COALESCE(NULLIF(btrim(s.client_reference_number), ''), NULLIF(btrim(s.tracking_number), ''), 'STOP-' || substr(rs.id::text, 1, 6))
        ELSE COALESCE(NULLIF(btrim(s.tracking_number), ''), NULLIF(btrim(s.client_reference_number), ''), 'STOP-' || substr(rs.id::text, 1, 6))
      END AS title,
      CONCAT_WS(' ' || chr(183) || ' ', NULLIF(s.service_level, ''), 'box ' || s.box_count::text) AS sub,
      public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now) AS urgency,
      CASE lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending'))
        WHEN 'done' THEN 'Done'
        WHEN 'failed' THEN 'Failed'
        WHEN 'partial' THEN 'Partial'
        ELSE 'Scan'
      END AS cta,
      ('/mobile/loader-scan?stop=' || rs.id::text) AS route,
      rs.planned_window_start_at AS eta_iso,
      public.fieldops_v2_priority_int(s.priority_score) AS priority,
      NULLIF(rs.metadata->>'area', '') AS area,
      s.tracking_number AS code,
      'load_scan' AS action,
      CASE lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending'))
        WHEN 'done' THEN 'success'
        WHEN 'failed' THEN 'danger'
        WHEN 'partial' THEN 'warning'
        ELSE public.fieldops_v2_resolve_tone(
          public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now),
          public.fieldops_v2_priority_int(s.priority_score),
          rs.planned_window_start_at,
          v_now
        )
      END AS tone,
      jsonb_build_object(
        'route_run_id', rr.id,
        'route_stop_status', lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending')),
        'shipment_id', rs.shipment_id,
        'client_id', rs.client_id,
        'box_count', s.box_count,
        'shipment_status', s.status,
        'client_reference_number', NULLIF(btrim(s.client_reference_number), ''),
        'tracking_number', NULLIF(btrim(s.tracking_number), ''),
        'display_reference', CASE
          WHEN lower(COALESCE(rs.stop_kind, '')) = 'pickup'
          THEN COALESCE(NULLIF(btrim(s.client_reference_number), ''), NULLIF(btrim(s.tracking_number), ''))
          ELSE COALESCE(NULLIF(btrim(s.tracking_number), ''), NULLIF(btrim(s.client_reference_number), ''))
        END,
        'destination_address_id', s.destination_address_id,
        'address_validation_status', da.validation_status,
        'short_address', NULLIF(da.sa_short_code, ''),
        'short_national_address', NULLIF(da.sa_short_code, ''),
        'latitude', geo.latitude,
        'longitude', geo.longitude,
        'destination_latitude', geo.latitude,
        'destination_longitude', geo.longitude,
        'geocoding_status', CASE
          WHEN da.id IS NULL THEN NULL
          WHEN geo.latitude IS NULL OR geo.longitude IS NULL THEN 'needs_review'
          ELSE 'geocoded'
        END,
        'geocoding_accuracy', geo.accuracy_type,
        'geocoding_confidence', geo.confidence_score,
        'geocoding_accuracy_m', geo.accuracy_m,
        'geocoding_provider', geo.provider_name,
        'geocoding_match_strategy', COALESCE(
          geo.match_strategy,
          CASE WHEN NULLIF(da.sa_short_code, '') IS NOT NULL THEN 'sa_short_code' ELSE NULL END
        )
      ) AS meta
    FROM public.route_runs rr
    JOIN public.route_stops rs
      ON rs.route_run_id = rr.id
     AND rs.organization_id = rr.organization_id
    LEFT JOIN public.shipments s
      ON s.id = rs.shipment_id
     AND s.client_id = rs.client_id
    LEFT JOIN public.addresses da
      ON da.id = s.destination_address_id
     AND da.client_id = s.client_id
     AND da.organization_id = rr.organization_id
    LEFT JOIN LATERAL (
      SELECT
        g.provider_name,
        g.confidence_score,
        g.accuracy_type,
        ST_Y(g.coordinates::geometry) AS latitude,
        ST_X(g.coordinates::geometry) AS longitude,
        CASE
          WHEN jsonb_typeof(g.metadata->'accuracy_m') = 'number'
          THEN (g.metadata->>'accuracy_m')::NUMERIC
          WHEN jsonb_typeof(g.metadata->'accuracyM') = 'number'
          THEN (g.metadata->>'accuracyM')::NUMERIC
          ELSE NULL
        END AS accuracy_m,
        COALESCE(
          NULLIF(g.metadata->>'match_strategy', ''),
          NULLIF(g.metadata->>'match_type', ''),
          NULLIF(g.metadata->>'source', '')
        ) AS match_strategy
      FROM public.geocodes g
      WHERE g.address_id = da.id
        AND g.client_id = da.client_id
        AND g.organization_id = da.organization_id
      ORDER BY
        CASE WHEN COALESCE(g.is_primary, FALSE) THEN 0 ELSE 1 END,
        g.geocoded_at DESC NULLS LAST
      LIMIT 1
    ) geo ON TRUE
    WHERE rr.organization_id = v_caller_org
      AND rr.status IN ('planned', 'loading', 'in_progress', 'started')
      AND rs.stop_kind IN ('pickup', 'load', 'transfer')
    ORDER BY
      CASE public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now)
        WHEN 'now' THEN 0
        WHEN 'today' THEN 1
        ELSE 2
      END,
      public.fieldops_v2_priority_int(s.priority_score) DESC,
      rs.sequence_order;

  ELSIF v_active_role = 'supervisor' THEN
    RETURN QUERY
    SELECT
      ('run:' || rr.id::text) AS task_id,
      'route_review' AS type,
      COALESCE('Run ' || substr(rr.id::text, 1, 8), 'Run') AS title,
      CONCAT_WS(' ' || chr(183) || ' ', rr.status, rr.planned_date::text) AS sub,
      public.fieldops_v2_classify_urgency(rr.planned_start_at, v_now) AS urgency,
      'Review' AS cta,
      ('/mobile/supervisor-today?run=' || rr.id::text) AS route,
      rr.planned_start_at AS eta_iso,
      public.fieldops_v2_priority_int(
        CASE
          WHEN rr.metadata ? 'priority_score'
          THEN (rr.metadata->>'priority_score')::numeric::int
          ELSE 50
        END
      ) AS priority,
      NULLIF(rr.metadata->>'area', '') AS area,
      ('RUN-' || substr(rr.id::text, 1, 6)) AS code,
      'review' AS action,
      public.fieldops_v2_resolve_tone(
        public.fieldops_v2_classify_urgency(rr.planned_start_at, v_now),
        public.fieldops_v2_priority_int(
          CASE
            WHEN rr.metadata ? 'priority_score'
            THEN (rr.metadata->>'priority_score')::numeric::int
            ELSE 50
          END
        ),
        rr.planned_start_at,
        v_now
      ) AS tone,
      jsonb_build_object(
        'route_run_id', rr.id,
        'route_run_status', rr.status,
        'driver_user_id', rr.driver_user_id,
        'branch_id', rr.branch_id
      ) AS meta
    FROM public.route_runs rr
    WHERE rr.organization_id = v_caller_org
      AND rr.status IN ('pending_review', 'requires_review', 'awaiting_approval')
      AND NOT EXISTS (
        SELECT 1 FROM public.fieldops_supervisor_decisions d
        WHERE d.organization_id = v_caller_org AND d.resource_type = 'route_run' AND d.resource_id = rr.id
          AND d.action IN ('approve', 'reject')
      )
    ORDER BY
      CASE public.fieldops_v2_classify_urgency(rr.planned_start_at, v_now)
        WHEN 'now' THEN 0
        WHEN 'today' THEN 1
        ELSE 2
      END,
      rr.planned_start_at NULLS LAST;

  ELSE
    RETURN;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_fieldops_tasks_base_v1(TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_tasks_base_v1(TEXT, JSONB) TO service_role;

COMMIT;
