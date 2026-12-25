-- FieldOps hold, lookup and sortation read scopes. Keep the shipped RPC signatures
-- and payload shapes. Lookup and the loader's sortation view use permissions from
-- the active mobile persona.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- Return the held roles that grant all of the screen's permissions. With no
-- saved selection, the caller may use their sole eligible mobile persona.
CREATE FUNCTION public.fieldops_read_role_ids_v1(
  p_org UUID,
  p_role TEXT,
  p_permissions TEXT[]
)
RETURNS UUID[]
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_saved_role TEXT;
  v_sole_role TEXT;
  v_held_role_ids UUID[];
BEGIN
  IF v_user_id IS NULL OR p_org IS NULL
     OR p_org IS DISTINCT FROM public.current_user_org_id()
     OR p_org IS DISTINCT FROM public.current_user_scope_id()
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR (auth.jwt() ? 'organization_id'
         AND (
           jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(btrim(auth.jwt()->>'organization_id')) IS DISTINCT FROM p_org::text
         )) THEN
    RAISE EXCEPTION 'FieldOps screen read requires tenant access' USING ERRCODE = '42501';
  END IF;

  IF p_permissions IS NULL OR cardinality(p_permissions) = 0 THEN
    RETURN ARRAY[]::UUID[];
  END IF;

  SELECT lower(btrim(active_role.role_key)) INTO v_saved_role
  FROM public.mobile_v2_active_role active_role
  WHERE active_role.user_id = v_user_id AND active_role.organization_id = p_org;

  WITH held AS (
    -- Match auth_get_active_role_v1 and auth_set_active_role_v1. Only an
    -- absent or empty alias falls back to the key. Stored spaces matter.
    SELECT r.id, lower(COALESCE(NULLIF(r.metadata->>'mobile_v2_role', ''), r.key)) AS persona
    FROM public.rbac_user_role_assignments a
    JOIN public.rbac_roles r ON r.id = a.role_id AND r.organization_id = a.organization_id
    WHERE a.user_id = v_user_id AND a.organization_id = p_org AND a.revoked_at IS NULL AND r.is_active
  )
  SELECT array_agg(id) FILTER (WHERE persona = p_role),
         CASE WHEN count(DISTINCT persona) = 1 THEN min(persona) END
  INTO v_held_role_ids, v_sole_role
  FROM held
  -- Use the personas offered by auth_get_active_role_v1. Console roles
  -- such as dispatcher cannot be selected in the FieldOps role switcher.
  WHERE persona IN ('driver', 'loader', 'rider', 'supervisor');

  IF v_held_role_ids IS NULL OR COALESCE(v_saved_role, v_sole_role) IS DISTINCT FROM p_role THEN
    RAISE EXCEPTION 'FieldOps screen read requires an authorized active role' USING ERRCODE = '42501';
  END IF;

  RETURN ARRAY(
    SELECT rp.role_id
    FROM public.rbac_role_permissions rp
    JOIN public.lookup_values permission ON permission.id = rp.permission_id
      AND permission.organization_id IS NULL AND permission.value = ANY(p_permissions)
      AND permission.status = 'active'
      AND (permission.effective_from IS NULL OR permission.effective_from <= now())
      AND (permission.effective_until IS NULL OR permission.effective_until > now())
    JOIN public.lookup_definitions definition ON definition.id = permission.lookup_definition_id
      AND definition.category = 'rbac_permission'
    WHERE rp.organization_id = p_org AND rp.role_id = ANY(v_held_role_ids)
    GROUP BY rp.role_id
    HAVING count(DISTINCT permission.value) = (
      SELECT count(DISTINCT req_perm) FROM unnest(p_permissions) AS req_perm
    )
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.fieldops_read_role_ids_v1(UUID, TEXT, TEXT[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_read_role_ids_v1(UUID, TEXT, TEXT[]) TO postgres;

-- Share warehouse membership and permission checks with the manifest readers.
CREATE OR REPLACE FUNCTION public.warehouse_manifest_branch_ids_v1(
  p_permission_key TEXT,
  p_role_ids UUID[]
)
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
      OR (
        jsonb_typeof(NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb->'organization_id') = 'string'
        AND lower(btrim(NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb->>'organization_id')) = b.organization_id::text
      )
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
        AND (p_role_ids IS NULL OR a.role_id = ANY(p_role_ids))
        AND bm.is_active AND bm.effective_from <= now()
        AND (bm.effective_to IS NULL OR bm.effective_to > now())
    );
$function$;
REVOKE ALL ON FUNCTION public.warehouse_manifest_branch_ids_v1(TEXT, UUID[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.warehouse_manifest_branch_ids_v1(TEXT, UUID[]) TO postgres;

CREATE OR REPLACE FUNCTION public.warehouse_manifest_branch_ids_v1(p_permission_key TEXT)
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.warehouse_manifest_branch_ids_v1(p_permission_key, NULL::UUID[]);
$function$;
REVOKE ALL ON FUNCTION public.warehouse_manifest_branch_ids_v1(TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.warehouse_manifest_branch_ids_v1(TEXT) TO postgres;

-- Resolve the latest stop before applying visibility. Reassignment can move
-- the stop to another run. When a newer stop supersedes an earlier stop, a
-- run that still holds the earlier stop cannot grant access.
CREATE FUNCTION public.fieldops_shipment_assignment_visible_v1(
  p_org UUID,
  p_client_id UUID,
  p_shipment_id UUID,
  p_role TEXT,
  p_branch_ids UUID[]
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  WITH latest AS (
    SELECT rs.id, rs.route_run_id, rs.metadata,
      NULLIF(lower(btrim(rs.metadata->>'status')), '') AS recorded_status
    FROM public.route_stops rs
    WHERE (rs.organization_id, rs.client_id, rs.shipment_id) = (p_org, p_client_id, p_shipment_id)
    ORDER BY rs.created_at DESC
    FETCH FIRST 1 ROW WITH TIES
  )
  SELECT EXISTS (
    SELECT 1
    FROM latest stop
    JOIN public.route_runs rr ON rr.id = stop.route_run_id AND rr.organization_id = p_org
    LEFT JOIN public.route_run_assignments assignment
      ON assignment.route_run_id = rr.id AND assignment.organization_id = rr.organization_id
    WHERE (SELECT count(*) FROM latest) = 1
      AND rr.status IN ('planned', 'in_progress') AND rr.ended_at IS NULL
      AND NULLIF(btrim(stop.metadata->>'shipment_action'), '') IS NULL
      AND COALESCE(stop.recorded_status, 'pending') IN ('open', 'pending', 'assigned', 'in_progress', 'held')
      -- Mirror the Console closeout fallback in route_stop_state_readback_v1
      -- without using its separate stop-detail access and capability checks.
      AND (stop.recorded_status IS NOT NULL OR (
        COALESCE(stop.metadata #>> '{delivery_completion,completion_kind}', '') NOT IN ('full', 'partial')
        AND NOT COALESCE((
          SELECT sa.action_data->>'outcome' IN ('delivered', 'failed', 'partial')
            OR sa.delivery_attempt_outcome IN ('delivered', 'failed', 'partial', 'partial_delivery')
            OR (sa.delivery_attempt_outcome = 'not_delivered'
              AND (sa.canonical_status = 'delivery_failed' OR sa.action_type = 'exception'))
          FROM public.shipment_actions sa
          WHERE (sa.organization_id, sa.client_id, sa.shipment_id) = (p_org, p_client_id, p_shipment_id)
            AND sa.action_data->>'route_stop_id' = stop.id::text
            AND (sa.delivery_attempt_outcome IS NOT NULL
              OR sa.action_data->>'outcome' IN ('delivered', 'failed', 'partial'))
          ORDER BY sa.timestamp DESC, sa.created_at DESC, sa.id DESC
          LIMIT 1
        ), FALSE)
      ))
      AND CASE p_role
        WHEN 'loader' THEN rr.status = 'planned' AND rr.branch_id = ANY(p_branch_ids)
        WHEN 'driver' THEN (
          (assignment.id IS NULL AND rr.driver_user_id = auth.uid())
          OR (
            assignment.assignment_status IN ('assigned', 'acknowledged', 'accepted')
            AND assignment.driver_user_id = auth.uid()
            AND (rr.driver_user_id IS NULL OR rr.driver_user_id = auth.uid())
          )
        )
        WHEN 'rider' THEN (
          (assignment.id IS NULL AND rr.driver_user_id = auth.uid())
          OR (
            assignment.assignment_status IN ('assigned', 'acknowledged', 'accepted')
            AND assignment.driver_user_id = auth.uid()
            AND (rr.driver_user_id IS NULL OR rr.driver_user_id = auth.uid())
          )
        )
        ELSE FALSE
      END
  );
$function$;
REVOKE ALL ON FUNCTION public.fieldops_shipment_assignment_visible_v1(UUID, UUID, UUID, TEXT, UUID[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_shipment_assignment_visible_v1(UUID, UUID, UUID, TEXT, UUID[]) TO postgres;

-- The queue keeps the rule of 20261225020000_fieldops_write_access_rules_v1.sql:
-- hold.read or hold.write shows the tenant's open holds, everyone else sees the
-- holds they reported. A mismatched organization claim is refused.
CREATE OR REPLACE FUNCTION public.resolve_fieldops_hold_v1(p_active_role text DEFAULT 'loader'::text, p_context jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_rows JSONB;
  v_reads_queue BOOLEAN;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_hold_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;
  IF auth.jwt() ? 'organization_id'
     AND lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text THEN
    RAISE EXCEPTION 'resolve_fieldops_hold_v1 requires a matching organization' USING ERRCODE = '42501';
  END IF;

  -- Without queue access a caller still sees the holds they reported.
  v_reads_queue := public.fieldops_hold_access_v1('hold.read', v_org) OR public.fieldops_hold_access_v1('hold.write', v_org);

  SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', h.id,
               'hold_id', h.id,
               'parcel', h.parcel_id::text,
               'parcel_id', h.parcel_id,
               'reason', 'damage',
               'severity_id', h.severity_id,
               'status', h.status,
               'state', h.status,
               'note', h.note,
               'photo_storage_path', h.photo_storage_path,
               'decision_log_id', h.decision_log_id,
               'atMs', floor(extract(epoch from h.created_at) * 1000)::bigint,
               'submitted_at', h.created_at
             )
             ORDER BY h.created_at DESC, h.id DESC
           ),
           '[]'::jsonb
         )
    INTO v_rows
    FROM (
      SELECT *
      FROM public.shipment_holds
      WHERE organization_id = v_org
        AND status = 'open'
        AND (v_reads_queue OR reported_by_user_id = v_user_id)
      ORDER BY created_at DESC, id DESC
      LIMIT 50
    ) h;

  RETURN v_rows;
END;
$function$;

COMMENT ON FUNCTION public.resolve_fieldops_hold_v1(TEXT, JSONB) IS
  'Mobile V2 hold queue: the tenant''s open shipment_holds with hold.read or hold.write, otherwise the open holds the caller reported.';

REVOKE ALL ON FUNCTION public.resolve_fieldops_hold_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_hold_v1(TEXT, JSONB) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_lookup_v1(
  p_active_role TEXT DEFAULT 'driver',
  p_context JSONB DEFAULT '{}'::jsonb,
  p_query TEXT DEFAULT NULL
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
  v_role TEXT := lower(btrim(COALESCE(p_active_role, '')));
  v_role_ids UUID[];
  v_query TEXT := NULLIF(btrim(COALESCE(p_query, '')), '');
  v_query_pattern TEXT;
  v_branch_ids UUID[] := ARRAY[]::UUID[];
  v_records JSONB := '[]'::jsonb;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_lookup_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL OR v_query IS NULL OR v_role NOT IN ('driver', 'rider', 'loader') THEN
    RETURN jsonb_build_object('records', '[]'::jsonb, 'recent', '[]'::jsonb);
  END IF;

  v_role_ids := public.fieldops_read_role_ids_v1(v_org, v_role,
    CASE WHEN v_role = 'loader' THEN ARRAY['tasks.read', 'shipments.read'] ELSE ARRAY['shipments.read'] END);
  IF cardinality(v_role_ids) = 0
     OR NOT COALESCE(public.user_has_permission_v1('shipments.read', v_org), FALSE)
     OR (v_role = 'loader' AND NOT COALESCE(public.user_has_permission_v1('tasks.read', v_org), FALSE)) THEN
    RETURN jsonb_build_object('records', '[]'::jsonb, 'recent', '[]'::jsonb);
  END IF;
  IF v_role = 'loader' THEN
    v_branch_ids := ARRAY(SELECT public.warehouse_manifest_branch_ids_v1('route_execution_manifest.read', v_role_ids));
    IF cardinality(v_branch_ids) = 0 THEN
      RETURN jsonb_build_object('records', '[]'::jsonb, 'recent', '[]'::jsonb);
    END IF;
  END IF;

  v_query_pattern := '%' || replace(replace(replace(v_query, '\', '\\'), '%', '\%'), '_', '\_') || '%';

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id',       s.id::text,
        'kind',     CASE WHEN s.service_type = 'pickup' THEN 'pickup' ELSE 'stop' END,
        'parcel',   s.tracking_number,
        'customer', COALESCE(s.customer_name, s.metadata->>'merchant_name', '—'),
        'area',     COALESCE(s.metadata->>'area', s.destination_city),
        'status',   s.status
      )
      ORDER BY s.updated_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_records
  FROM (
    SELECT s.id, s.service_type, s.tracking_number, s.metadata, s.status, s.updated_at,
           r.name AS customer_name, a.city AS destination_city
    FROM public.shipments s
    LEFT JOIN public.recipients r
      ON r.id = s.recipient_id AND r.organization_id = s.organization_id AND r.client_id = s.client_id
    LEFT JOIN public.addresses a
      ON a.id = s.destination_address_id AND a.organization_id = s.organization_id AND a.client_id = s.client_id
    WHERE s.organization_id = v_org
      AND (
        s.tracking_number ILIKE v_query_pattern ESCAPE '\'
        OR s.client_reference_number ILIKE v_query_pattern ESCAPE '\'
        OR r.name ILIKE v_query_pattern ESCAPE '\'
      )
      AND public.fieldops_shipment_assignment_visible_v1(
        s.organization_id, s.client_id, s.id, v_role, v_branch_ids)
    ORDER BY s.updated_at DESC, s.id
    LIMIT 10
  ) s;

  RETURN jsonb_build_object('records', v_records, 'recent', '[]'::jsonb);
END;
$$;

COMMENT ON FUNCTION public.resolve_fieldops_lookup_v1(TEXT, JSONB, TEXT) IS
  'Mobile V2 shipment lookup by tracking number, client reference or recipient name, up to 10 records, with shipments.read: a driver or rider searches current assigned shipments, a loader those on current planned routes at the caller''s warehouses. Other roles get no records.';

REVOKE ALL ON FUNCTION public.resolve_fieldops_lookup_v1(TEXT, JSONB, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_lookup_v1(TEXT, JSONB, TEXT) TO authenticated, service_role;

-- Bays and warehouse scope come from 20261225081000_fieldops_hub_loader_v1.sql.
-- Added here: tasks.read, a held loader role for the loader's view and a
-- matching organization claim.
CREATE OR REPLACE FUNCTION public.resolve_fieldops_sortation_v1(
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
  v_context JSONB;
  v_policy JSONB := '{}'::jsonb;
  v_window_minutes INT := 5;
  v_exception_bay TEXT := 'EX';
  v_transfer_bay TEXT := 'TX';
  v_recent JSONB := '[]'::jsonb;
  v_bays JSONB := '[]'::jsonb;
  v_inducted INT := 0;
  v_minutes_elapsed INT := 0;
  v_throughput_per_hour INT := 0;
  v_branch_ids UUID[] := NULL;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_sortation_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RETURN jsonb_build_object(
      'bays', '[]'::jsonb,
      'recent', '[]'::jsonb,
      'inducted', 0,
      'throughput_per_hour', 0,
      'minutes_elapsed', 0
    );
  END IF;

  -- Bays hold every client's parcels, so client and sender users never read them.
  IF public.current_user_scope_type() IS DISTINCT FROM 'tenant' THEN
    RAISE EXCEPTION 'resolve_fieldops_sortation_v1 requires tenant access' USING ERRCODE = '42501';
  END IF;

  IF auth.jwt() ? 'organization_id'
     AND lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text THEN
    RAISE EXCEPTION 'resolve_fieldops_sortation_v1 requires a matching organization' USING ERRCODE = '42501';
  END IF;
  IF NOT COALESCE(public.user_has_permission_v1('tasks.read', v_org), FALSE) THEN
    RETURN jsonb_build_object(
      'bays', '[]'::jsonb,
      'recent', '[]'::jsonb,
      'inducted', 0,
      'throughput_per_hour', 0,
      'minutes_elapsed', 0
    );
  END IF;

  -- A loader reads the bays of their own warehouses; other roles keep the
  -- tenant-wide read, without route or driver. Only a held loader role may ask
  -- for the loader's view.
  IF lower(btrim(COALESCE(p_active_role, ''))) = 'loader' THEN
    PERFORM public.fieldops_read_role_ids_v1(v_org, 'loader', ARRAY['tasks.read']);
    v_branch_ids := ARRAY(SELECT public.warehouse_manifest_branch_ids_v1('route_execution_manifest.load'));
  END IF;

  v_context :=
    CASE
      WHEN jsonb_typeof(COALESCE(p_context, '{}'::jsonb)) = 'object'
        THEN COALESCE(p_context, '{}'::jsonb)
      ELSE '{}'::jsonb
    END || jsonb_build_object('organization_id', v_org);

  BEGIN
    SELECT r.value
      INTO v_policy
      FROM public.resolve_settings_row_from_policy_context_v1('mobile_sortation_policy', v_context) r
     LIMIT 1;
  EXCEPTION WHEN OTHERS THEN
    v_policy := '{}'::jsonb;
  END;

  BEGIN
    v_window_minutes := COALESCE(NULLIF(v_policy->>'throughput_window_minutes', '')::INT, 5);
  EXCEPTION WHEN OTHERS THEN
    v_window_minutes := 5;
  END;
  v_window_minutes := LEAST(GREATEST(v_window_minutes, 1), 60);
  v_exception_bay := COALESCE(NULLIF(btrim(v_policy->>'exception_bay'), ''), 'EX');
  v_transfer_bay := COALESCE(NULLIF(btrim(v_policy->>'transfer_bay'), ''), 'TX');

  WITH scoped AS (
    SELECT
      i.id,
      i.tracking_number,
      i.bay,
      i.created_at,
      COALESCE(
        NULLIF(s.metadata->>'area', ''),
        NULLIF(s.metadata->>'destination', ''),
        NULLIF(s.metadata->>'recipient_city', ''),
        NULLIF(s.status, ''),
        ''
      ) AS dest
    FROM public.fieldops_v2_inductions i
    LEFT JOIN public.shipments s
      ON s.id = i.shipment_id
     AND s.client_id = i.client_id
     AND s.organization_id = i.organization_id
    WHERE i.organization_id = v_org
      AND i.closed_reason IS DISTINCT FROM 'moved'
      AND (v_branch_ids IS NULL OR i.branch_id IS NULL OR i.branch_id = ANY(v_branch_ids))
    ORDER BY i.created_at DESC
    LIMIT 20
  )
  SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', id::text,
               'parcel', tracking_number,
               'bay', bay,
               'dest', dest,
               'at', to_char(created_at, 'HH24:MI')
             )
             ORDER BY created_at DESC
           ),
           '[]'::jsonb
         )
    INTO v_recent
    FROM scoped;

  SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', bay.bay,
               'label', bay.label,
               'routeId', bay.route_label,
               'transfer', bay.bay = v_transfer_bay,
               'exception', bay.bay = v_exception_bay,
               'count', bay.parcel_count,
               'capacity', COALESCE(bay.capacity, GREATEST(bay.parcel_count, 1)),
               'capacityKnown', bay.capacity IS NOT NULL,
               'driver', bay.driver_name,
               'status', bay.status,
               'loadedPct', bay.loaded_pct
             )
             ORDER BY bay.bay
           ),
           '[]'::jsonb
         )
    INTO v_bays
    FROM public.fieldops_bay_states_v1(v_org, v_branch_ids) bay;

  SELECT
    COUNT(*)::INT,
    COALESCE(FLOOR(EXTRACT(EPOCH FROM (now() - MIN(i.created_at))) / 60)::INT, 0)
    INTO v_inducted, v_minutes_elapsed
    FROM public.fieldops_v2_inductions i
   WHERE i.organization_id = v_org
     AND NOT (i.metadata ? 'moved_from_bay')
     AND (v_branch_ids IS NULL OR i.branch_id IS NULL OR i.branch_id = ANY(v_branch_ids))
     AND i.created_at >= now() - make_interval(mins => v_window_minutes);

  IF v_inducted > 0 THEN
    v_minutes_elapsed := GREATEST(v_minutes_elapsed, 1);
    v_throughput_per_hour := CEIL((v_inducted::NUMERIC * 60) / v_minutes_elapsed)::INT;
  END IF;

  RETURN jsonb_build_object(
    'bays', v_bays,
    'recent', v_recent,
    'inducted', v_inducted,
    'throughput_per_hour', v_throughput_per_hour,
    'minutes_elapsed', v_minutes_elapsed
  );
END;
$$;

COMMENT ON FUNCTION public.resolve_fieldops_sortation_v1(TEXT, JSONB) IS
  'Mobile V2 sortation bays, recent inductions and throughput with tasks.read: a loader reads the bays of their own warehouses, other tenant roles read the tenant.';

REVOKE ALL ON FUNCTION public.resolve_fieldops_sortation_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_sortation_v1(TEXT, JSONB) TO authenticated, service_role;

COMMIT;
