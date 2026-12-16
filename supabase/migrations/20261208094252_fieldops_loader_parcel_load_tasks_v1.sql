-- FieldOps loaders load planned routes by parcel barcode (#2161).
-- Replaces the task source behind the late-bound resolve_fieldops_tasks_v1
-- wrapper (20261205160248). Same signature and return shape. The loader
-- branch returns one task per parcel of each planned route at a warehouse
-- where the caller may record load scans; departed, completed and canceled
-- routes get none, and the earlier organisation-wide stop rows are gone.
-- Two private helpers keep one source each:
--   warehouse_manifest_branch_ids_v1: the warehouses where the caller holds a
--     manifest permission (warehouse_route_manifest_visible_v1 now uses it);
--   route_load_parcels_v1: each route parcel's load state (route_load_manifest_v1
--     now uses it), computed per batch of routes with hash joins.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

-- Warehouses in the caller's own organisation and tenant scope where the
-- caller has an active role holding p_permission_key and an active branch
-- membership for that role. The rule body is unchanged from
-- warehouse_route_manifest_visible_v1 (20261207101501), moved here so the
-- per-route check and the loader task list share it.
CREATE OR REPLACE FUNCTION public.warehouse_manifest_branch_ids_v1(p_permission_key TEXT)
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT b.id
  FROM public.branches b
  WHERE b.is_active
    AND b.organization_id = public.current_user_org_id()
    AND b.organization_id = public.current_user_scope_id()
    AND public.current_user_scope_type() = 'tenant'
    AND (
      (NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb ? 'organization_id') IS NOT TRUE
      OR lower(NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb->>'organization_id') = b.organization_id::text
    )
    AND EXISTS (
      SELECT 1
      FROM public.rbac_user_role_assignments a
      JOIN public.rbac_roles r ON r.id = a.role_id AND r.organization_id = a.organization_id AND r.is_active
      JOIN public.rbac_role_permissions rp ON rp.role_id = r.id AND rp.organization_id = a.organization_id
      JOIN public.lookup_values permission ON permission.id = rp.permission_id
        AND permission.organization_id IS NULL AND permission.value = p_permission_key
        AND permission.status = 'active'
        AND (permission.effective_from IS NULL OR permission.effective_from <= now())
        AND (permission.effective_until IS NULL OR permission.effective_until > now())
      JOIN public.lookup_definitions definition ON definition.id = permission.lookup_definition_id
        AND definition.category = 'rbac_permission'
      JOIN public.branch_memberships bm ON bm.branch_id = b.id AND bm.user_id = a.user_id AND bm.role_key = r.key
      WHERE a.organization_id = b.organization_id AND a.user_id = auth.uid() AND a.revoked_at IS NULL
        AND bm.is_active AND bm.effective_from <= now()
        AND (bm.effective_to IS NULL OR bm.effective_to > now())
    );
$function$;
REVOKE ALL ON FUNCTION public.warehouse_manifest_branch_ids_v1(TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.warehouse_manifest_branch_ids_v1(TEXT) TO postgres;

-- Same result as 20261207101501: the route when it belongs to the caller's
-- organisation and sits at one of those warehouses.
CREATE OR REPLACE FUNCTION public.warehouse_route_manifest_visible_v1(p_route_run_id UUID, p_permission_key TEXT)
RETURNS public.route_runs
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT rr.*
  FROM public.route_runs rr
  WHERE rr.id = p_route_run_id
    AND rr.organization_id = public.current_user_org_id()
    AND rr.branch_id IN (SELECT public.warehouse_manifest_branch_ids_v1(p_permission_key));
$function$;
REVOKE ALL ON FUNCTION public.warehouse_route_manifest_visible_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.warehouse_route_manifest_visible_v1(UUID, TEXT) TO postgres;

-- Load state of every parcel on the given routes, after the caller has
-- authorized them. Status rule unchanged from route_load_manifest_v1
-- (20261207101501): a mark_missing action newer than the last load scan
-- reads missing, otherwise any load scan for the parcel's barcode (bound to
-- its stop or to no stop) reads scanned, otherwise pending. Load scans and
-- the latest action per parcel are each read once per batch and hash-joined,
-- not looked up per parcel.
CREATE OR REPLACE FUNCTION public.route_load_parcels_v1(p_organization_id UUID, p_route_run_ids UUID[])
RETURNS TABLE (
  route_run_id UUID,
  route_stop_id UUID,
  shipment_id UUID,
  client_id UUID,
  shipment_box_id UUID,
  box_number INTEGER,
  barcode TEXT,
  weight_kg NUMERIC,
  cold_chain BOOLEAN,
  status TEXT,
  reason TEXT
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  WITH routes AS (
    SELECT DISTINCT requested.id
    FROM unnest(p_route_run_ids) AS requested(id)
    WHERE requested.id IS NOT NULL
  ),
  parcels AS (
    SELECT rs.route_run_id, rs.id AS route_stop_id, s.id AS shipment_id, s.client_id,
           sb.id AS shipment_box_id, sb.box_number, sb.barcode, sb.weight_kg, sb.cold_chain,
           upper(sb.barcode) AS barcode_key
    FROM routes
    JOIN public.route_stops rs
      ON rs.route_run_id = routes.id AND rs.organization_id = p_organization_id
    JOIN public.shipments s
      ON s.id = rs.shipment_id AND s.client_id = rs.client_id AND s.organization_id = p_organization_id
    JOIN public.shipment_boxes sb
      ON sb.shipment_id = s.id AND sb.client_id = s.client_id AND sb.organization_id = s.organization_id
  ),
  load_scans AS (
    SELECT se.route_run_id, se.route_stop_id, upper(btrim(se.barcode)) AS barcode_key,
           MAX(se.received_at) AS received_at
    FROM routes
    JOIN public.scan_events se
      ON se.route_run_id = routes.id AND se.organization_id = p_organization_id
    WHERE se.scan_type = 'load'
    GROUP BY se.route_run_id, se.route_stop_id, upper(btrim(se.barcode))
  ),
  latest_actions AS (
    SELECT DISTINCT ON (a.route_run_id, a.route_stop_id, a.shipment_box_id)
           a.route_run_id, a.route_stop_id, a.shipment_box_id, a.action, a.note, a.created_at
    FROM routes
    JOIN public.route_load_manifest_actions a
      ON a.route_run_id = routes.id AND a.organization_id = p_organization_id
    WHERE a.shipment_box_id IS NOT NULL
    ORDER BY a.route_run_id, a.route_stop_id, a.shipment_box_id, a.id DESC
  ),
  parcel_state AS (
    SELECT p.*, GREATEST(stop_scan.received_at, unbound_scan.received_at) AS received_at,
           latest.action, latest.note, latest.created_at AS action_at
    FROM parcels p
    LEFT JOIN load_scans stop_scan
      ON stop_scan.route_run_id = p.route_run_id AND stop_scan.route_stop_id = p.route_stop_id
     AND stop_scan.barcode_key = p.barcode_key
    LEFT JOIN load_scans unbound_scan
      ON unbound_scan.route_run_id = p.route_run_id AND unbound_scan.route_stop_id IS NULL
     AND unbound_scan.barcode_key = p.barcode_key
    LEFT JOIN latest_actions latest
      ON latest.route_run_id = p.route_run_id AND latest.route_stop_id = p.route_stop_id
     AND latest.shipment_box_id = p.shipment_box_id
  )
  SELECT ps.route_run_id, ps.route_stop_id, ps.shipment_id, ps.client_id, ps.shipment_box_id,
         ps.box_number, ps.barcode, ps.weight_kg, ps.cold_chain,
         CASE
           WHEN ps.action = 'mark_missing' AND (ps.received_at IS NULL OR ps.received_at <= ps.action_at) THEN 'missing'
           WHEN ps.received_at IS NOT NULL THEN 'scanned'
           ELSE 'pending'
         END,
         CASE
           WHEN ps.action = 'mark_missing' AND (ps.received_at IS NULL OR ps.received_at <= ps.action_at) THEN ps.note
           ELSE NULL
         END
  FROM parcel_state ps;
$function$;
REVOKE ALL ON FUNCTION public.route_load_parcels_v1(UUID, UUID[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.route_load_parcels_v1(UUID, UUID[]) TO postgres;

-- Same result as 20261207101501; parcel rows now come from route_load_parcels_v1.
CREATE OR REPLACE FUNCTION public.route_load_manifest_v1(p_route_run_id UUID)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp SET row_security = on
AS $function$
DECLARE
  v_route public.route_runs%ROWTYPE;
  v_warehouse_manifest BOOLEAN;
  v_parcels JSONB;
  v_scan_out JSONB;
  v_last_note TEXT;
BEGIN
  SELECT * INTO v_route FROM public.warehouse_route_manifest_visible_v1(p_route_run_id, 'route_execution_manifest.read');
  v_warehouse_manifest := v_route.id IS NOT NULL;
  IF v_route.id IS NULL THEN
    SELECT * INTO v_route FROM public.ui_route_run_visible_v1(p_route_run_id, 'read');
  END IF;
  v_scan_out := public.route_run_scan_out_reconciliation_v1(v_route.id);
  SELECT COALESCE(jsonb_agg(item.payload ORDER BY item.destination, item.barcode), '[]'::jsonb)
  INTO v_parcels FROM (
    SELECT parcel.route_stop_id::text AS destination, parcel.barcode,
      jsonb_build_object(
        'route_stop_id', parcel.route_stop_id, 'shipment_box_id', parcel.shipment_box_id, 'barcode', parcel.barcode,
        'weight_kg', parcel.weight_kg, 'cold_chain', parcel.cold_chain,
        'status', parcel.status,
        'reason', parcel.reason
      ) AS payload
    FROM public.route_load_parcels_v1(v_route.organization_id, ARRAY[v_route.id]) parcel
    UNION ALL
    SELECT '~extra', barcode, jsonb_build_object(
      'route_stop_id', NULL, 'shipment_box_id', NULL, 'barcode', barcode,
      'weight_kg', NULL, 'cold_chain', NULL, 'status', 'extra', 'reason', NULL
    ) FROM (
      SELECT DISTINCT se.barcode FROM public.scan_events se
      WHERE se.organization_id = v_route.organization_id AND se.route_run_id = v_route.id
        AND se.id::text IN (SELECT jsonb_array_elements_text(COALESCE(v_scan_out->'unexpected_scan_event_ids', '[]'::jsonb)))
        AND NOT EXISTS (
          SELECT 1 FROM public.route_stops rs JOIN public.shipment_boxes sb
            ON sb.shipment_id = rs.shipment_id AND sb.client_id = rs.client_id AND sb.organization_id = rs.organization_id
          WHERE rs.route_run_id = v_route.id AND rs.organization_id = v_route.organization_id AND upper(sb.barcode) = upper(btrim(se.barcode))
        )
    ) extras
  ) item;
  SELECT note INTO v_last_note FROM public.route_load_manifest_actions
    WHERE organization_id = v_route.organization_id AND route_run_id = v_route.id AND action = 'report_discrepancy' ORDER BY id DESC LIMIT 1;
  IF v_warehouse_manifest AND NOT EXISTS (
    SELECT 1 FROM public.warehouse_route_manifest_visible_v1(v_route.id, 'route_execution_manifest.read') rr
    WHERE rr.branch_id = v_route.branch_id
  ) THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_build_object(
    'parcels', v_parcels, 'last_discrepancy', v_last_note,
    'can_record_actions', auth.uid() IS NOT NULL
      AND (NOT v_warehouse_manifest OR (
        public.user_has_resource_capability_v1('routes', 'read', public.current_user_scope_type(), public.current_user_scope_id())
        AND public.route_run_actor_can_read_v1(v_route.organization_id, v_route.id, v_route.driver_user_id)
      ))
      AND lower(v_route.status) NOT IN ('completed', 'canceled')
      AND (v_route.driver_user_id = auth.uid() OR public.user_has_capability_v1('routes.write', public.current_user_scope_type(), COALESCE(public.current_user_scope_id(), public.current_user_org_id())))
      AND public.user_has_capability_v1('tasks.complete', public.current_user_scope_type(), COALESCE(public.current_user_scope_id(), public.current_user_org_id()))
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.route_load_manifest_v1(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.route_load_manifest_v1(UUID) TO service_role;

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
  v_load_route_ids UUID[];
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
    -- One load task per parcel of each planned route at a warehouse where the
    -- caller may record its load scans, keyed by the parcel barcode that
    -- record_scan_event_v1 matches. Same checks as that writer: tasks.complete
    -- and route_execution_manifest.load at the route's warehouse. Departure
    -- moves a route from planned to in_progress, so departed, completed and
    -- canceled routes get no tasks. Every stop kind is listed, as in the load
    -- manifest and the scan-out readiness.
    IF NOT COALESCE(public.user_has_permission_v1('tasks.complete', v_caller_org), FALSE) THEN
      RETURN;
    END IF;

    v_load_route_ids := ARRAY(
      SELECT rr.id
      FROM public.route_runs rr
      WHERE rr.organization_id = v_caller_org
        AND rr.branch_id IN (SELECT public.warehouse_manifest_branch_ids_v1('route_execution_manifest.load'))
        AND rr.status = 'planned'
    );

    RETURN QUERY
    SELECT
      ('parcel:' || parcel.route_stop_id::text || ':' || parcel.shipment_box_id::text) AS task_id,
      COALESCE(rs.stop_kind, 'delivery') AS type,
      parcel.barcode AS title,
      CONCAT_WS(' ' || chr(183) || ' ', NULLIF(btrim(s.tracking_number), ''), NULLIF(s.service_level, '')) AS sub,
      public.fieldops_v2_classify_urgency(COALESCE(rr.planned_start_at, rs.planned_window_start_at), v_now) AS urgency,
      CASE WHEN parcel.status = 'scanned' THEN 'Done' ELSE 'Scan' END AS cta,
      ('/mobile/loader-scan?stop=' || parcel.route_stop_id::text) AS route,
      COALESCE(rr.planned_start_at, rs.planned_window_start_at) AS eta_iso,
      public.fieldops_v2_priority_int(s.priority_score) AS priority,
      NULLIF(rs.metadata->>'area', '') AS area,
      parcel.barcode AS code,
      'load_scan' AS action,
      CASE parcel.status
        WHEN 'scanned' THEN 'success'
        WHEN 'missing' THEN 'danger'
        ELSE public.fieldops_v2_resolve_tone(
          public.fieldops_v2_classify_urgency(COALESCE(rr.planned_start_at, rs.planned_window_start_at), v_now),
          public.fieldops_v2_priority_int(s.priority_score),
          COALESCE(rr.planned_start_at, rs.planned_window_start_at),
          v_now
        )
      END AS tone,
      jsonb_strip_nulls(jsonb_build_object(
        'route_run_id', rr.id,
        'route_run_status', rr.status,
        'branch_id', rr.branch_id,
        'route_stop_id', parcel.route_stop_id,
        'route_stop_status', lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending')),
        'stop_kind', COALESCE(rs.stop_kind, 'delivery'),
        'sequence_order', rs.sequence_order,
        'shipment_id', parcel.shipment_id,
        'client_id', parcel.client_id,
        'shipment_box_id', parcel.shipment_box_id,
        'box_number', parcel.box_number,
        'parcel_barcode', parcel.barcode,
        'parcel_status', parcel.status,
        'box_count', s.box_count,
        'shipment_status', s.status,
        'tracking_number', NULLIF(btrim(s.tracking_number), ''),
        'display_reference', parcel.barcode
      )) AS meta
    FROM public.route_load_parcels_v1(v_caller_org, v_load_route_ids) parcel
    JOIN public.route_runs rr
      ON rr.id = parcel.route_run_id
     AND rr.organization_id = v_caller_org
    JOIN public.route_stops rs
      ON rs.id = parcel.route_stop_id
     AND rs.organization_id = v_caller_org
    JOIN public.shipments s
      ON s.id = parcel.shipment_id
     AND s.client_id = parcel.client_id
     AND s.organization_id = v_caller_org
    ORDER BY
      rr.planned_start_at NULLS LAST,
      rr.id,
      rs.sequence_order,
      parcel.box_number,
      parcel.barcode;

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
