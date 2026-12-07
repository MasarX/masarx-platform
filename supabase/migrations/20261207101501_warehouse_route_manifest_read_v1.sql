-- Give warehouse operators scoped manifest access and per-parcel load scans.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, is_default, status, metadata)
SELECT id, permission.value, permission.label, permission.description,
       permission.sort_order, FALSE, 'active',
       jsonb_build_object('resource', split_part(permission.value, '.', 1), 'action', split_part(permission.value, '.', 2))
FROM public.lookup_definitions
CROSS JOIN (VALUES
  ('route_execution_manifest.read', 'Route Execution Manifest Read', 'Read the execution manifest for a route at an assigned warehouse.', 155),
  ('route_execution_manifest.load', 'Route Execution Manifest Load', 'Record a parcel load scan for a route at an assigned warehouse.', 156)
) AS permission(value, label, description, sort_order)
WHERE category = 'rbac_permission'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.rbac_role_template_permissions (role_template_id, permission_id, metadata)
SELECT template.id, permission.id, jsonb_build_object('seed', TRUE, 'source', 'warehouse_route_manifest_read_v1')
FROM public.rbac_role_templates template
JOIN public.lookup_definitions definition ON definition.category = 'rbac_permission'
JOIN public.lookup_values permission ON permission.lookup_definition_id = definition.id
  AND permission.organization_id IS NULL AND permission.value IN ('route_execution_manifest.read', 'route_execution_manifest.load')
WHERE template.key IN ('warehouse_operator', 'super_admin')
ON CONFLICT (role_template_id, permission_id) DO NOTHING;

-- Backfill existing warehouse roles. Super Admin coverage comes from the platform template.
INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id, metadata)
SELECT role.organization_id, role.id, grant_row.permission_id,
       jsonb_build_object('source', 'template', 'template_key', template.key)
FROM public.rbac_roles role
JOIN public.rbac_role_templates template ON template.key = role.key
JOIN public.rbac_role_template_permissions grant_row ON grant_row.role_template_id = template.id
JOIN public.lookup_values permission ON permission.id = grant_row.permission_id
  AND permission.organization_id IS NULL AND permission.value IN ('route_execution_manifest.read', 'route_execution_manifest.load')
JOIN public.lookup_definitions definition ON definition.id = permission.lookup_definition_id
  AND definition.category = 'rbac_permission'
WHERE template.key = 'warehouse_operator'
ON CONFLICT ON CONSTRAINT rbac_role_permissions_unique DO NOTHING;

CREATE OR REPLACE FUNCTION public.warehouse_route_manifest_visible_v1(p_route_run_id UUID, p_permission_key TEXT)
RETURNS public.route_runs
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT rr.*
  FROM public.route_runs rr
  JOIN public.branches b
    ON b.id = rr.branch_id AND b.organization_id = rr.organization_id AND b.is_active
  WHERE rr.id = p_route_run_id
    AND rr.organization_id = public.current_user_org_id()
    AND rr.organization_id = public.current_user_scope_id()
    AND public.current_user_scope_type() = 'tenant'
    AND (
      (NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb ? 'organization_id') IS NOT TRUE
      OR lower(NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb->>'organization_id') = rr.organization_id::text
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
      WHERE a.organization_id = rr.organization_id AND a.user_id = auth.uid() AND a.revoked_at IS NULL
        AND bm.is_active AND bm.effective_from <= now()
        AND (bm.effective_to IS NULL OR bm.effective_to > now())
    );
$function$;
REVOKE ALL ON FUNCTION public.warehouse_route_manifest_visible_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.warehouse_route_manifest_visible_v1(UUID, TEXT) TO postgres;

-- The private overloads reuse the projections after manifest authorization.
CREATE OR REPLACE FUNCTION public.route_run_assignment_projection_current_v1(
  p_route_run_id UUID,
  p_warehouse_manifest BOOLEAN
)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT CASE
    WHEN $1 IS NULL THEN NULL
    ELSE (
      SELECT (
        SELECT jsonb_strip_nulls(
                 jsonb_build_object(
                   'route_run_assignment_id', rra.id,
                   'assignment_status', rra.assignment_status,
                   'assignment_mode', rra.assignment_mode,
                   'assignment_version', rra.assignment_version,
                   'driver_user_id', rra.driver_user_id,
                   'vehicle_id', rra.vehicle_id,
                   'partner', rra.partner,
                   'assigned_by_user_id', rra.assigned_by_user_id,
                   'assigned_at', rra.assigned_at,
                   'notes', rra.notes,
                   'metadata', NULLIF(rra.metadata, '{}'::jsonb),
                   'responded_by_user_id', rra.responded_by_user_id,
                   'acknowledged_at', rra.acknowledged_at,
                   'accepted_at', rra.accepted_at,
                   'refused_at', rra.refused_at,
                   'refusal_reason', rra.refusal_reason,
                   'response_notes', rra.response_notes,
                   'response_metadata', NULLIF(rra.response_metadata, '{}'::jsonb)
                 )
               )
          FROM public.route_run_assignments rra
         WHERE rra.route_run_id = rr.id
         ORDER BY rra.created_at DESC, rra.id DESC
         LIMIT 1
      )
        FROM public.route_runs rr
       WHERE rr.id = $1
         AND (p_warehouse_manifest OR public.route_run_actor_can_read_v1(
           rr.organization_id,
           rr.id,
           rr.driver_user_id
         ))
       LIMIT 1
    )
  END
$function$;
REVOKE ALL ON FUNCTION public.route_run_assignment_projection_current_v1(UUID, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.route_run_assignment_projection_current_v1(UUID, BOOLEAN) TO postgres;

CREATE OR REPLACE FUNCTION public.route_stop_load_scan_readback_v1(
  p_organization_id UUID,
  p_client_id UUID,
  p_route_run_id UUID,
  p_route_stop_id UUID,
  p_shipment_id UUID,
  p_warehouse_manifest BOOLEAN
)
RETURNS TABLE(load_scan_count INT, last_load_scanned_at TIMESTAMPTZ)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  WITH route_run_scope AS (
    SELECT rr.id
    FROM public.route_runs rr
    WHERE rr.id = p_route_run_id
      AND rr.organization_id = p_organization_id
      AND (p_warehouse_manifest OR public.route_run_actor_can_read_v1(rr.organization_id, rr.id, rr.driver_user_id))
    LIMIT 1
  ),
  route_stop_scope AS (
    SELECT
      rs.id AS route_stop_id,
      rs.shipment_id,
      rs.client_id,
      rs.organization_id
    FROM public.route_stops rs
    JOIN route_run_scope scope
      ON scope.id = rs.route_run_id
    WHERE rs.id = p_route_stop_id
      AND rs.route_run_id = p_route_run_id
      AND rs.organization_id = p_organization_id
      AND rs.client_id = p_client_id
      AND (
        p_shipment_id IS NULL
        OR rs.shipment_id = p_shipment_id
      )
    LIMIT 1
  ),
  expected_shipment AS (
    SELECT
      s.id,
      upper(NULLIF(btrim(COALESCE(s.tracking_number, '')), '')) AS tracking_upper
    FROM route_stop_scope stop
    JOIN public.shipments s
      ON s.id = stop.shipment_id
     AND s.client_id = stop.client_id
     AND s.organization_id = stop.organization_id
    WHERE p_shipment_id IS NOT NULL
      AND s.id = p_shipment_id
    LIMIT 1
  )
  SELECT
    COUNT(*)::INT AS load_scan_count,
    MAX(se.captured_at) AS last_load_scanned_at
  FROM public.scan_events se
  JOIN route_run_scope scope
    ON TRUE
  JOIN route_stop_scope stop
    ON TRUE
  LEFT JOIN expected_shipment expected
    ON TRUE
  WHERE se.organization_id = p_organization_id
    AND se.route_run_id = scope.id
    AND lower(COALESCE(se.scan_type, '')) = 'load'
    AND (
      se.route_stop_id = stop.route_stop_id
      OR (
        se.route_stop_id IS NULL
        AND expected.id IS NOT NULL
        AND se.shipment_id = expected.id
      )
      OR (
        se.route_stop_id IS NULL
        AND se.shipment_id IS NULL
        AND expected.id IS NOT NULL
        AND expected.tracking_upper IS NOT NULL
        AND upper(NULLIF(btrim(COALESCE(se.barcode, '')), '')) = expected.tracking_upper
      )
    );
$function$;
REVOKE ALL ON FUNCTION public.route_stop_load_scan_readback_v1(UUID, UUID, UUID, UUID, UUID, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.route_stop_load_scan_readback_v1(UUID, UUID, UUID, UUID, UUID, BOOLEAN) TO postgres;

CREATE OR REPLACE FUNCTION public.route_run_assignment_projection_current_v1(
  p_route_run_id UUID
)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
/* objectives:allow RLS_OFF Justification: SECURITY DEFINER helper re-applies explicit actor visibility checks before building the assignment projection. */
SET row_security = off
AS $function$
  SELECT public.route_run_assignment_projection_current_v1($1, FALSE);
$function$;
REVOKE ALL ON FUNCTION public.route_run_assignment_projection_current_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.route_run_assignment_projection_current_v1(UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.route_stop_load_scan_readback_v1(
  p_organization_id UUID,
  p_client_id UUID,
  p_route_run_id UUID,
  p_route_stop_id UUID,
  p_shipment_id UUID
)
RETURNS TABLE(load_scan_count INT, last_load_scanned_at TIMESTAMPTZ)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
/* objectives:allow RLS_OFF Justification: SECURITY DEFINER readback helper first validates route-run actor visibility, then resolves the route-stop shipment lineage inside that route run before reading scan events. */
SET row_security = off
AS $function$
  SELECT * FROM public.route_stop_load_scan_readback_v1($1, $2, $3, $4, $5, FALSE);
$function$;
REVOKE ALL ON FUNCTION public.route_stop_load_scan_readback_v1(UUID, UUID, UUID, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.route_stop_load_scan_readback_v1(UUID, UUID, UUID, UUID, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.route_run_execution_manifest_current_v1(
  p_route_run_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
/* objectives:allow RLS_OFF Justification: SECURITY DEFINER manifest builder composes vetted helper reads after explicit actor visibility validation. */
SET row_security = off
AS $function$
DECLARE
  v_route_run public.route_runs%ROWTYPE;
  v_warehouse_manifest BOOLEAN := FALSE;
  v_assignment JSONB := '{}'::jsonb;
  v_route_plan_pack JSONB := NULL;
  v_stops JSONB := '[]'::jsonb;
  v_stop_count INT := 0;
  v_completed_stop_count INT := 0;
  v_open_stop_task_count INT := 0;
  v_manifest_core JSONB := '{}'::jsonb;
  v_scan_out JSONB := '{}'::jsonb;
  v_route_departure JSONB := NULL;
BEGIN
  IF p_route_run_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT *
    INTO v_route_run
    FROM public.route_runs rr
   WHERE rr.id = p_route_run_id
   LIMIT 1;

  IF v_route_run.id IS NULL THEN
    RETURN NULL;
  END IF;

  IF NOT public.route_run_actor_can_read_v1(
    v_route_run.organization_id,
    v_route_run.id,
    v_route_run.driver_user_id
  ) THEN
    SELECT * INTO v_route_run FROM public.warehouse_route_manifest_visible_v1(p_route_run_id, 'route_execution_manifest.read');
    IF v_route_run.id IS NULL THEN
      RETURN NULL;
    END IF;
    v_warehouse_manifest := TRUE;
  END IF;

  v_assignment := COALESCE(public.route_run_assignment_projection_current_v1(v_route_run.id, v_warehouse_manifest), '{}'::jsonb);
  v_scan_out := COALESCE(public.route_run_scan_out_reconciliation_v1(v_route_run.id), '{}'::jsonb);
  v_route_departure := NULLIF(COALESCE(v_route_run.metadata->'route_departure', '{}'::jsonb), '{}'::jsonb);

  IF v_route_run.route_plan_id IS NOT NULL THEN
    v_route_plan_pack := public.route_plan_execution_pack_v1(v_route_run.route_plan_id);
  END IF;

  SELECT
    COALESCE(
      jsonb_agg(
        item.stop_payload
        ORDER BY item.sequence_order, item.route_stop_created_at, item.route_stop_id
      ),
      '[]'::jsonb
    ),
    COUNT(*)::INT,
    COUNT(*) FILTER (
      WHERE item.shipment_action IS NOT NULL
         OR item.task_status = 'completed'
         OR v_route_run.status = 'completed'
    )::INT,
    COUNT(*) FILTER (
      WHERE item.task_status IS NULL OR item.task_status NOT IN ('completed', 'canceled')
    )::INT
    INTO v_stops,
         v_stop_count,
         v_completed_stop_count,
         v_open_stop_task_count
    FROM (
      SELECT
        rs.id AS route_stop_id,
        rs.sequence_order,
        rs.created_at AS route_stop_created_at,
        NULLIF(btrim(COALESCE(rs.metadata->>'shipment_action', '')), '') AS shipment_action,
        COALESCE(t.status, '') AS task_status,
        jsonb_strip_nulls(
          jsonb_build_object(
            'route_stop_id', rs.id,
            'sequence_order', rs.sequence_order,
            'stop_kind', rs.stop_kind,
            'planned_window_start_at', rs.planned_window_start_at,
            'planned_window_end_at', rs.planned_window_end_at,
            'shipment_id', rs.shipment_id,
            'client_id', rs.client_id,
            'shipment_tracking_number', s.tracking_number,
            'shipment_status', s.status,
            'route_stop_metadata', NULLIF(rs.metadata, '{}'::jsonb),
            'scan_out', jsonb_strip_nulls(
              jsonb_build_object(
                'load_scan_count', COALESCE(load_scan.load_scan_count, 0),
                'last_load_scanned_at', load_scan.last_load_scanned_at,
                'status',
                  CASE
                    WHEN COALESCE(load_scan.load_scan_count, 0) > 0 THEN 'scanned'
                    ELSE 'missing'
                  END
              )
            ),
            'task',
              CASE
                WHEN t.id IS NULL THEN NULL
                ELSE jsonb_strip_nulls(
                  jsonb_build_object(
                    'task_id', t.id,
                    'status', t.status,
                    'assigned_to', t.assigned_to,
                    'workflow_run_id', t.workflow_run_id
                  )
                )
              END
          )
        ) AS stop_payload
      FROM public.route_stops rs
      JOIN public.shipments s
        ON s.id = rs.shipment_id
       AND s.client_id = rs.client_id
      LEFT JOIN LATERAL (
        SELECT
          t.id,
          t.status,
          t.assigned_to,
          t.workflow_run_id
        FROM public.tasks t
        JOIN public.task_types tt
          ON tt.id = t.task_type_id
       WHERE t.resource_type = 'route_stop'
         AND t.resource_id = rs.id
         AND tt.organization_id = v_route_run.organization_id
         AND tt.key = 'route_stop_execute'
       ORDER BY t.created_at DESC, t.id DESC
       LIMIT 1
      ) t ON TRUE
      LEFT JOIN LATERAL public.route_stop_load_scan_readback_v1(
        v_route_run.organization_id,
        rs.client_id,
        v_route_run.id,
        rs.id,
        rs.shipment_id,
        v_warehouse_manifest
      ) AS load_scan ON TRUE
      WHERE rs.route_run_id = v_route_run.id
    ) AS item;

  -- A dispatch change can move the route while the manifest is being assembled.
  IF v_warehouse_manifest AND NOT EXISTS (
    SELECT 1 FROM public.warehouse_route_manifest_visible_v1(v_route_run.id, 'route_execution_manifest.read') rr
    WHERE rr.branch_id = v_route_run.branch_id
  ) THEN
    RETURN NULL;
  END IF;

  v_manifest_core := jsonb_strip_nulls(
    jsonb_build_object(
      'route_run_id', v_route_run.id,
      'organization_id', v_route_run.organization_id,
      'branch_id', v_route_run.branch_id,
      'route_plan_id', v_route_run.route_plan_id,
      'planned_date', v_route_run.planned_date,
      'route_run_status', v_route_run.status,
      'started_at', v_route_run.started_at,
      'ended_at', v_route_run.ended_at,
      'driver_user_id', v_route_run.driver_user_id,
      'vehicle_id', v_route_run.vehicle_id,
      'route_plan_execution_pack_hash', NULLIF(COALESCE(v_route_run.metadata->>'route_plan_execution_pack_hash', ''), ''),
      'route_assignment', NULLIF(v_assignment, '{}'::jsonb),
      'published_execution_pack_hash', NULLIF(COALESCE(v_route_plan_pack->>'execution_pack_hash', ''), ''),
      'stop_count', v_stop_count,
      'completed_stop_count', v_completed_stop_count,
      'open_stop_task_count', v_open_stop_task_count,
      'scan_out', NULLIF(v_scan_out, '{}'::jsonb),
      'route_departure', v_route_departure,
      'stops', v_stops,
      'source', jsonb_strip_nulls(
        jsonb_build_object(
          'resource', 'route_runs',
          'route_plan_id', v_route_run.route_plan_id,
          'route_plan_execution_pack_hash', NULLIF(COALESCE(v_route_run.metadata->>'route_plan_execution_pack_hash', ''), ''),
          'route_run_assignment_id', NULLIF(v_assignment->>'route_run_assignment_id', '')
        )
      )
    )
  );

  RETURN jsonb_set(
    v_manifest_core,
    '{manifest_hash}',
    to_jsonb(public.route_plan_execution_pack_hash_v1(v_manifest_core)),
    TRUE
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.route_run_execution_manifest_current_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.route_run_execution_manifest_current_v1(UUID) TO authenticated, service_role;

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
    SELECT rs.id::text AS destination, sb.barcode,
      jsonb_build_object(
        'route_stop_id', rs.id, 'shipment_box_id', sb.id, 'barcode', sb.barcode,
        'weight_kg', sb.weight_kg, 'cold_chain', sb.cold_chain,
        'status', CASE
          WHEN latest.action = 'mark_missing' AND (load_scan.received_at IS NULL OR load_scan.received_at <= latest.created_at) THEN 'missing'
          WHEN load_scan.received_at IS NOT NULL THEN 'scanned'
          ELSE 'pending' END,
        'reason', CASE WHEN latest.action = 'mark_missing' AND (load_scan.received_at IS NULL OR load_scan.received_at <= latest.created_at) THEN latest.note ELSE NULL END
      ) AS payload
    FROM public.route_stops rs
    JOIN public.shipments s ON s.id = rs.shipment_id AND s.client_id = rs.client_id AND s.organization_id = v_route.organization_id
    JOIN public.shipment_boxes sb ON sb.shipment_id = s.id AND sb.client_id = s.client_id AND sb.organization_id = s.organization_id
    LEFT JOIN LATERAL (
      SELECT MAX(se.received_at) AS received_at FROM public.scan_events se
      WHERE se.organization_id = v_route.organization_id AND se.route_run_id = v_route.id
        AND se.scan_type = 'load' AND upper(btrim(se.barcode)) = upper(sb.barcode)
        AND (se.route_stop_id IS NULL OR se.route_stop_id = rs.id)
    ) load_scan ON TRUE
    LEFT JOIN LATERAL (
      SELECT a.action, a.note, a.created_at FROM public.route_load_manifest_actions a
      WHERE a.organization_id = v_route.organization_id AND a.route_run_id = v_route.id AND a.route_stop_id = rs.id AND a.shipment_box_id = sb.id
      ORDER BY a.id DESC LIMIT 1
    ) latest ON TRUE
    WHERE rs.route_run_id = v_route.id AND rs.organization_id = v_route.organization_id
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

CREATE OR REPLACE FUNCTION public.ui_route_run_execution_manifest_v1(p_route_run_id UUID)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_route public.route_runs%ROWTYPE; v_manifest JSONB; v_load_manifest JSONB;
BEGIN
  SELECT * INTO v_route FROM public.warehouse_route_manifest_visible_v1(p_route_run_id, 'route_execution_manifest.read');
  IF v_route.id IS NULL THEN
    SELECT * INTO v_route FROM public.ui_route_run_visible_v1(p_route_run_id, 'read');
  END IF;
  v_manifest := public.route_run_execution_manifest_current_v1(v_route.id);
  IF v_manifest IS NULL THEN RETURN NULL; END IF;
  v_load_manifest := public.route_load_manifest_v1(v_route.id);
  IF v_load_manifest IS NULL THEN RETURN NULL; END IF;
  -- Preserve the legacy manifest hash also exposed by api.route_runs.
  RETURN v_manifest || jsonb_build_object('load_manifest', v_load_manifest,
    'load_manifest_hash', public.route_plan_execution_pack_hash_v1(v_load_manifest));
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_route_run_execution_manifest_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_route_run_execution_manifest_v1(UUID) TO authenticated, service_role;

COMMIT;
