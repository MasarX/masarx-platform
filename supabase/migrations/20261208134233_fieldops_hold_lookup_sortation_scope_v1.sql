-- Scope the FieldOps hold, lookup and sortation resolvers to role and warehouse.
-- Same signatures and envelope shapes as 202605291930 (hold), 202605111000
-- (lookup) and 202605281800 (sortation), so the prior release's callers keep
-- working.
--
-- Each resolver denies by default: a role outside its list gets the empty
-- envelope, a role the caller does not hold raises 42501
-- (fieldops_route_read_role_v1), and the role's permission is checked with
-- user_has_permission_v1. Warehouse scope reuses
-- warehouse_manifest_branch_ids_v1 (20261208094252) with
-- route_execution_manifest.read: warehouses where the caller's role holds
-- that permission and an active branch membership.
--
-- resolve_fieldops_hold_v1 (Hold queue screen, roles with hold.read):
--   loader: open holds on parcels of routes at the caller's warehouses;
--   driver: open holds on parcels of routes assigned to the caller.
--   Each row carries only what the screen shows: id, parcel, reason, note, atMs.
-- resolve_fieldops_lookup_v1 (Lookup screen, roles with shipments.read):
--   driver and rider: shipments on routes assigned to the caller;
--   loader: shipments on routes at the caller's warehouses.
-- resolve_fieldops_sortation_v1 (Sortation screen, loader only):
--   inductions the caller recorded, plus inductions of shipments on routes at
--   the caller's warehouses. Bay counts and throughput use the same rows.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.resolve_fieldops_hold_v1(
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
  v_role TEXT := lower(btrim(COALESCE(p_active_role, 'driver')));
  v_branch_ids UUID[] := ARRAY[]::UUID[];
  v_rows JSONB;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_hold_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL OR v_role NOT IN ('loader', 'driver') THEN
    RETURN '[]'::jsonb;
  END IF;

  -- Raises 42501 unless the caller holds the active role it names.
  v_role := public.fieldops_route_read_role_v1(p_active_role, v_org, 'tasks');
  IF NOT COALESCE(public.user_has_permission_v1('hold.read', v_org), FALSE) THEN
    RETURN '[]'::jsonb;
  END IF;
  IF v_role = 'loader' THEN
    v_branch_ids := ARRAY(SELECT public.warehouse_manifest_branch_ids_v1('route_execution_manifest.read'));
  END IF;

  SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', h.id,
               'parcel', h.parcel_id::text,
               'reason', 'damage',
               'note', h.note,
               'atMs', floor(extract(epoch from h.created_at) * 1000)::bigint
             )
             ORDER BY h.created_at DESC, h.id DESC
           ),
           '[]'::jsonb
         )
    INTO v_rows
    FROM (
      SELECT hold.id, hold.parcel_id, hold.note, hold.created_at
      FROM public.shipment_holds hold
      WHERE hold.organization_id = v_org
        AND hold.status = 'open'
        -- A hold names a shipment or one of its boxes.
        AND EXISTS (
          SELECT 1
          FROM public.route_stops rs
          JOIN public.route_runs rr
            ON rr.id = rs.route_run_id
           AND rr.organization_id = rs.organization_id
          WHERE rs.organization_id = hold.organization_id
            AND rs.shipment_id IN (
              SELECT s.id FROM public.shipments s
              WHERE s.id = hold.parcel_id AND s.organization_id = hold.organization_id
              UNION ALL
              SELECT b.shipment_id FROM public.shipment_boxes b
              WHERE b.id = hold.parcel_id AND b.organization_id = hold.organization_id
            )
            AND CASE
                  WHEN v_role = 'loader' THEN rr.branch_id = ANY(v_branch_ids)
                  ELSE rr.driver_user_id = v_user_id
                END
        )
      ORDER BY hold.created_at DESC, hold.id DESC
      LIMIT 50
    ) h;

  RETURN v_rows;
END;
$$;

COMMENT ON FUNCTION public.resolve_fieldops_hold_v1(TEXT, JSONB) IS
  'Mobile V2 hold queue: open shipment_holds for a loader at the caller''s warehouses or a driver on the caller''s routes, with hold.read. Other roles get an empty list.';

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
  v_role TEXT := lower(btrim(COALESCE(p_active_role, 'driver')));
  v_query TEXT := NULLIF(btrim(COALESCE(p_query, '')), '');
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

  -- Raises 42501 unless the caller holds the active role it names.
  v_role := public.fieldops_route_read_role_v1(p_active_role, v_org, 'tasks');
  IF NOT COALESCE(public.user_has_permission_v1('shipments.read', v_org), FALSE) THEN
    RETURN jsonb_build_object('records', '[]'::jsonb, 'recent', '[]'::jsonb);
  END IF;
  IF v_role = 'loader' THEN
    v_branch_ids := ARRAY(SELECT public.warehouse_manifest_branch_ids_v1('route_execution_manifest.read'));
  END IF;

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
        s.tracking_number ILIKE ('%' || v_query || '%')
        OR s.client_reference_number ILIKE ('%' || v_query || '%')
        OR r.name ILIKE ('%' || v_query || '%')
      )
      AND EXISTS (
        SELECT 1
        FROM public.route_stops rs
        JOIN public.route_runs rr
          ON rr.id = rs.route_run_id
         AND rr.organization_id = rs.organization_id
        WHERE rs.organization_id = s.organization_id
          AND rs.shipment_id = s.id
          AND CASE
                WHEN v_role = 'loader' THEN rr.branch_id = ANY(v_branch_ids)
                ELSE rr.driver_user_id = v_user_id
              END
      )
    ORDER BY s.updated_at DESC, s.id
    LIMIT 10
  ) s;

  RETURN jsonb_build_object('records', v_records, 'recent', '[]'::jsonb);
END;
$$;

COMMENT ON FUNCTION public.resolve_fieldops_lookup_v1(TEXT, JSONB, TEXT) IS
  'Mobile V2 shipment lookup by tracking number, client reference or recipient name, up to 10 records, with shipments.read: a driver or rider searches shipments on the caller''s routes, a loader those on routes at the caller''s warehouses. Other roles get no records.';

REVOKE ALL ON FUNCTION public.resolve_fieldops_lookup_v1(TEXT, JSONB, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_lookup_v1(TEXT, JSONB, TEXT) TO authenticated, service_role;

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
  v_branch_ids UUID[] := ARRAY[]::UUID[];
  v_recent JSONB := '[]'::jsonb;
  v_bays JSONB := '[]'::jsonb;
  v_inducted INT := 0;
  v_minutes_elapsed INT := 0;
  v_throughput_per_hour INT := 0;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_sortation_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL OR lower(btrim(COALESCE(p_active_role, ''))) IS DISTINCT FROM 'loader' THEN
    RETURN jsonb_build_object(
      'bays', '[]'::jsonb,
      'recent', '[]'::jsonb,
      'inducted', 0,
      'throughput_per_hour', 0,
      'minutes_elapsed', 0
    );
  END IF;

  -- Raises 42501 unless the caller is a tenant user whose active role is a
  -- held loader role with tasks.read (checked with user_has_permission_v1).
  PERFORM public.fieldops_route_read_role_v1(p_active_role, v_org, 'tasks');
  v_branch_ids := ARRAY(SELECT public.warehouse_manifest_branch_ids_v1('route_execution_manifest.read'));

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

  WITH visible AS (
    SELECT i.id, i.tracking_number, i.bay, i.created_at, i.shipment_id, i.client_id, i.organization_id
    FROM public.fieldops_v2_inductions i
    WHERE i.organization_id = v_org
      AND (
        i.inducted_by_user_id = v_user_id
        OR EXISTS (
          SELECT 1
          FROM public.route_stops rs
          JOIN public.route_runs rr
            ON rr.id = rs.route_run_id
           AND rr.organization_id = rs.organization_id
          WHERE rs.organization_id = i.organization_id
            AND rs.shipment_id = i.shipment_id
            AND rr.branch_id = ANY(v_branch_ids)
        )
      )
  ),
  recent AS (
    SELECT
      v.id,
      v.tracking_number,
      v.bay,
      v.created_at,
      COALESCE(
        NULLIF(s.metadata->>'area', ''),
        NULLIF(s.metadata->>'destination', ''),
        NULLIF(s.metadata->>'recipient_city', ''),
        NULLIF(s.status, ''),
        ''
      ) AS dest
    FROM visible v
    LEFT JOIN public.shipments s
      ON s.id = v.shipment_id
     AND s.client_id = v.client_id
     AND s.organization_id = v.organization_id
    ORDER BY v.created_at DESC
    LIMIT 20
  ),
  bay_counts AS (
    SELECT v.bay, COUNT(*)::INT AS parcel_count
    FROM visible v
    GROUP BY v.bay
  ),
  in_window AS (
    SELECT
      COUNT(*)::INT AS inducted,
      COALESCE(FLOOR(EXTRACT(EPOCH FROM (now() - MIN(v.created_at))) / 60)::INT, 0) AS minutes_elapsed
    FROM visible v
    WHERE v.created_at >= now() - make_interval(mins => v_window_minutes)
  )
  SELECT
    (SELECT COALESCE(
              jsonb_agg(
                jsonb_build_object(
                  'id', r.id::text,
                  'parcel', r.tracking_number,
                  'bay', r.bay,
                  'dest', r.dest,
                  'at', to_char(r.created_at, 'HH24:MI')
                )
                ORDER BY r.created_at DESC
              ),
              '[]'::jsonb
            )
       FROM recent r),
    (SELECT COALESCE(
              jsonb_agg(
                jsonb_build_object(
                  'id', b.bay,
                  'label', 'Bay ' || b.bay,
                  'routeId', NULL,
                  'transfer', b.bay = v_transfer_bay,
                  'exception', b.bay = v_exception_bay,
                  'count', b.parcel_count,
                  'capacity', GREATEST(b.parcel_count, 1)
                )
                ORDER BY b.bay
              ),
              '[]'::jsonb
            )
       FROM bay_counts b),
    w.inducted,
    w.minutes_elapsed
    INTO v_recent, v_bays, v_inducted, v_minutes_elapsed
    FROM in_window w;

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
  'Mobile V2 sortation bays, recent inductions and throughput for the active loader role: inductions the caller recorded and those of shipments on routes at the caller''s warehouses. Other roles get the empty envelope.';

REVOKE ALL ON FUNCTION public.resolve_fieldops_sortation_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_sortation_v1(TEXT, JSONB) TO authenticated, service_role;

COMMIT;
