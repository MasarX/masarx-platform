-- FieldOps hub and loader screens: bay board, bay detail, load list, inbound
-- dock and the loader's day count.
--
-- Extends the existing tables only:
--   fieldops_v2_inductions gains the warehouse of the scan and how a parcel
--     left its bay (sealed or moved), so a bay shows what is in it now;
--   route_load_manifest_actions takes the loader's missing marks;
--   route_runs.metadata takes the hub receipt of an inbound trip;
--   warehouse_locations rows of type 'bay' name a warehouse's bays and may
--     carry metadata.capacity.
--
-- resolve_fieldops_sortation_v1 and induct_fieldops_parcel_v1 keep their
-- signatures and existing keys, so the prior release's callers keep working.
-- Both now refuse client and sender users, and inducting needs tasks.complete
-- with the loading permission or routes.write.
-- Every new function needs an active loader role with tasks.read and
-- tasks.complete and a warehouse where the caller may load routes.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

INSERT INTO public.lookup_values (
  lookup_definition_id, value, label, description, sort_order, is_default, metadata
)
SELECT d.id, c.value, c.label, c.label || ' decision audit category for the FieldOps loader.',
       c.sort_order, FALSE, jsonb_build_object('source', 'fieldops_hub_loader_v1')
FROM public.lookup_definitions d
CROSS JOIN (VALUES
  ('fieldops_bay_seal', 'FieldOps bay seal', 9340),
  ('fieldops_bay_move', 'FieldOps bay parcel move', 9341),
  ('fieldops_load_mark', 'FieldOps load list mark', 9342),
  ('fieldops_inbound_receipt', 'FieldOps inbound trip receipt', 9343),
  ('fieldops_loader_day_count', 'FieldOps loader day count', 9344)
) AS c(value, label, sort_order)
WHERE d.category = 'decision_category'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.lookup_values (
  lookup_definition_id, value, label, description, sort_order, is_default, metadata
)
SELECT d.id, 'bay', 'Bay', 'Sorting or loading bay shown on the FieldOps bay board', 50, FALSE, '{}'::jsonb
FROM public.lookup_definitions d
WHERE d.category = 'warehouse_location_type'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

ALTER TABLE public.fieldops_v2_inductions
  ADD COLUMN branch_id UUID NULL REFERENCES public.branches(id) ON DELETE SET NULL,
  ADD COLUMN closed_at TIMESTAMPTZ NULL,
  ADD COLUMN closed_reason TEXT NULL,
  ADD COLUMN closing_decision_log_id UUID NULL,
  ADD CONSTRAINT fieldops_v2_inductions_closed_ck CHECK (
    (closed_at IS NULL AND closed_reason IS NULL)
    OR (closed_at IS NOT NULL AND closed_reason IS NOT NULL AND closed_reason IN ('sealed', 'moved'))
  );
COMMENT ON COLUMN public.fieldops_v2_inductions.branch_id IS
  'Warehouse the parcel was scanned in; NULL when the loader works at several warehouses and had no open session.';
COMMENT ON COLUMN public.fieldops_v2_inductions.closed_at IS
  'When the parcel left the bay: the bay was sealed or the parcel was moved to another bay.';

CREATE INDEX idx_fieldops_v2_inductions_branch
  ON public.fieldops_v2_inductions (branch_id) WHERE branch_id IS NOT NULL;
CREATE INDEX idx_fieldops_v2_inductions_open
  ON public.fieldops_v2_inductions (organization_id, shipment_id) WHERE closed_at IS NULL;

CREATE INDEX idx_route_runs_org_dest_hub
  ON public.route_runs (organization_id, lower(btrim(metadata->>'dest_hub_id')))
  WHERE metadata->>'dest_hub_id' IS NOT NULL;

-- Earlier scans belong to the warehouse of a loader who has exactly one.
UPDATE public.fieldops_v2_inductions i
   SET branch_id = home.branch_id
  FROM (
    SELECT bm.user_id, b.organization_id, (array_agg(DISTINCT bm.branch_id))[1] AS branch_id
    FROM public.branch_memberships bm
    JOIN public.branches b ON b.id = bm.branch_id
    WHERE bm.is_active
    GROUP BY bm.user_id, b.organization_id
    HAVING count(DISTINCT bm.branch_id) = 1
  ) home
 WHERE i.branch_id IS NULL
   AND i.inducted_by_user_id = home.user_id
   AND i.organization_id = home.organization_id;

-------------------------------------------------------------------------------
-- Private helpers
-------------------------------------------------------------------------------

-- The caller's organisation and warehouses, or 42501. Same checks as the
-- load-scan writer: active loader role, tasks.read, tasks.complete and
-- route_execution_manifest.load at a warehouse.
-- hub_refs holds the ids and codes a trip may use to name those warehouses.
CREATE FUNCTION public.fieldops_loader_scope_v1(OUT organization_id UUID, OUT branch_ids UUID[], OUT hub_refs TEXT[])
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
BEGIN
  organization_id := public.current_user_org_id();
  PERFORM public.fieldops_route_read_role_v1('loader', organization_id, 'tasks');
  branch_ids := ARRAY(SELECT public.warehouse_manifest_branch_ids_v1('route_execution_manifest.load'));
  IF cardinality(branch_ids) = 0
     OR NOT COALESCE(public.user_has_permission_v1('tasks.complete', organization_id), FALSE) THEN
    RAISE EXCEPTION 'FieldOps loader work requires an active warehouse assignment' USING ERRCODE = '42501';
  END IF;
  hub_refs := branch_ids::text[] || ARRAY(SELECT b.code FROM public.branches b WHERE b.id = ANY(branch_ids));
END;
$$;
REVOKE ALL ON FUNCTION public.fieldops_loader_scope_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_loader_scope_v1() TO postgres;

-- One warehouse for a scan: the open scan session's, else the caller's only one.
CREATE FUNCTION public.fieldops_induction_branch_v1(p_organization_id UUID)
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  WITH mine AS (
    SELECT public.warehouse_manifest_branch_ids_v1('route_execution_manifest.load') AS branch_id
  )
  SELECT COALESCE(
    (SELECT os.branch_id
       FROM public.ops_sessions os
      WHERE os.organization_id = p_organization_id
        AND os.actor_user_id = auth.uid()
        AND os.session_type = 'warehouse_scan'
        AND os.status = 'open'
        AND os.branch_id IN (SELECT mine.branch_id FROM mine)
      ORDER BY os.opened_at DESC
      LIMIT 1),
    (SELECT (array_agg(mine.branch_id))[1] FROM mine HAVING count(*) = 1)
  );
$$;
REVOKE ALL ON FUNCTION public.fieldops_induction_branch_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_induction_branch_v1(UUID) TO postgres;

-- Parcels in the bays now: scanned in during the last 30 days, not sealed or
-- moved, and not yet loaded on a route or finished some other way. Scans carry the shipment number, not the parcel, so each loaded
-- parcel of a shipment takes out its oldest open scan.
CREATE FUNCTION public.fieldops_open_bay_parcels_v1(p_organization_id UUID, p_branch_ids UUID[])
RETURNS SETOF public.fieldops_v2_inductions
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  SELECT i.*
  FROM public.fieldops_v2_inductions i
  JOIN (
    SELECT o.id, row_number() OVER (PARTITION BY o.shipment_id ORDER BY o.created_at, o.id) AS position
    FROM public.fieldops_v2_inductions o
    JOIN public.shipments s
      ON s.id = o.shipment_id AND s.client_id = o.client_id AND s.organization_id = o.organization_id
    WHERE o.organization_id = p_organization_id AND o.closed_at IS NULL
      AND o.created_at >= now() - INTERVAL '30 days'
      -- A parcel scanned in after its delivery (a return) is still in the bay.
      AND NOT COALESCE(s.status IN ('delivered', 'cancelled') AND s.status_updated_at > o.created_at, FALSE)
  ) ranked ON ranked.id = i.id
  WHERE (p_branch_ids IS NULL OR i.branch_id IS NULL OR i.branch_id = ANY(p_branch_ids))
    AND ranked.position > (
      SELECT count(DISTINCT upper(btrim(se.barcode)))
      FROM public.scan_events se
      WHERE se.organization_id = i.organization_id
        AND se.client_id = i.client_id
        AND se.shipment_id = i.shipment_id
        AND se.scan_type = 'load'
        AND se.received_at >= i.created_at
    );
$$;
REVOKE ALL ON FUNCTION public.fieldops_open_bay_parcels_v1(UUID, UUID[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_open_bay_parcels_v1(UUID, UUID[]) TO postgres;

-- Every known bay with its contents. Bays come from the warehouse's registered
-- 'bay' locations and from the last 30 days of scans. The route is the planned
-- route that most of the bay's parcels leave on, and only at p_branch_ids.
CREATE FUNCTION public.fieldops_bay_states_v1(p_organization_id UUID, p_branch_ids UUID[])
RETURNS TABLE (
  bay TEXT,
  label TEXT,
  parcel_count INT,
  capacity INT,
  route_run_id UUID,
  route_label TEXT,
  driver_name TEXT,
  status TEXT,
  loaded_pct INT
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  WITH open_parcels AS MATERIALIZED (
    SELECT upper(btrim(p.bay)) AS bay, p.shipment_id, p.client_id
    FROM public.fieldops_open_bay_parcels_v1(p_organization_id, p_branch_ids) p
  ),
  registered AS (
    SELECT DISTINCT ON (upper(btrim(wl.code)))
      upper(btrim(wl.code)) AS bay, wl.name AS label, wl.is_active,
      CASE WHEN wl.metadata->>'capacity' ~ '^[1-9][0-9]{0,5}$' THEN (wl.metadata->>'capacity')::int END AS capacity
    FROM public.warehouse_locations wl
    WHERE wl.organization_id = p_organization_id
      AND wl.location_type = 'bay'
      AND (p_branch_ids IS NULL OR wl.branch_id = ANY(p_branch_ids))
    ORDER BY upper(btrim(wl.code)), wl.is_active DESC, wl.id
  ),
  bays AS (
    SELECT r.bay FROM registered r
    UNION
    SELECT o.bay FROM open_parcels o
    UNION
    SELECT upper(btrim(i.bay))
    FROM public.fieldops_v2_inductions i
    WHERE i.organization_id = p_organization_id
      AND i.created_at >= now() - INTERVAL '30 days'
      AND (p_branch_ids IS NULL OR i.branch_id IS NULL OR i.branch_id = ANY(p_branch_ids))
  ),
  counts AS (
    SELECT o.bay, count(*)::int AS parcel_count FROM open_parcels o GROUP BY o.bay
  ),
  bay_routes AS (
    SELECT DISTINCT ON (o.bay) o.bay, rr.id AS route_run_id, rr.driver_user_id
    FROM open_parcels o
    JOIN public.route_stops rs
      ON rs.shipment_id = o.shipment_id AND rs.client_id = o.client_id AND rs.organization_id = p_organization_id
    JOIN public.route_runs rr
      ON rr.id = rs.route_run_id AND rr.organization_id = p_organization_id
     AND rr.status = 'planned' AND rr.branch_id = ANY(p_branch_ids)
    GROUP BY o.bay, rr.id, rr.driver_user_id
    ORDER BY o.bay, count(*) DESC, rr.id
  ),
  route_progress AS (
    SELECT lp.route_run_id,
           (100 * count(*) FILTER (WHERE lp.status = 'scanned') / count(*))::int AS loaded_pct,
           count(*) FILTER (WHERE lp.status = 'scanned') > 0 AS started
    FROM public.route_load_parcels_v1(p_organization_id, ARRAY(SELECT br.route_run_id FROM bay_routes br)) lp
    GROUP BY lp.route_run_id
  )
  SELECT
    b.bay,
    COALESCE(r.label, 'Bay ' || b.bay),
    COALESCE(c.parcel_count, 0),
    r.capacity,
    br.route_run_id,
    'RT-' || substr(br.route_run_id::text, 1, 8),
    u.full_name,
    CASE
      WHEN r.is_active IS FALSE THEN 'maint'
      WHEN COALESCE(c.parcel_count, 0) = 0 THEN 'free'
      WHEN rp.started THEN 'loading'
      ELSE 'waiting'
    END,
    COALESCE(rp.loaded_pct, 0)
  FROM bays b
  LEFT JOIN registered r ON r.bay = b.bay
  LEFT JOIN counts c ON c.bay = b.bay
  LEFT JOIN bay_routes br ON br.bay = b.bay
  LEFT JOIN route_progress rp ON rp.route_run_id = br.route_run_id
  LEFT JOIN public.users u ON u.id = br.driver_user_id AND u.organization_id = p_organization_id;
$$;
REVOKE ALL ON FUNCTION public.fieldops_bay_states_v1(UUID, UUID[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_bay_states_v1(UUID, UUID[]) TO postgres;

-- Serializes one request key and returns the first answer for a repeat of the
-- same request by the same person; NULL when the key is new.
CREATE FUNCTION public.fieldops_loader_replay_v1(
  p_organization_id UUID, p_category TEXT, p_idempotency_key UUID, p_request JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_id UUID;
  v_outcome TEXT;
  v_inputs JSONB;
BEGIN
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION '% requires idempotency_key', p_category USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    p_organization_id::text || ':' || p_category || ':' || p_idempotency_key::text, 0));
  v_id := public.fieldops_v2_existing_decision_v1(p_organization_id, p_category, p_idempotency_key);
  IF v_id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT dl.decision_outcome, dl.decision_inputs INTO v_outcome, v_inputs
    FROM public.decision_log dl
   WHERE dl.id = v_id AND dl.organization_id = p_organization_id;
  IF v_inputs->>'actor_user_id' IS DISTINCT FROM auth.uid()::text
     OR v_inputs->'request' IS DISTINCT FROM p_request THEN
    RAISE EXCEPTION '%: idempotency key already used for a different request', p_category USING ERRCODE = '22023';
  END IF;
  RETURN COALESCE(v_inputs->'result', '{}'::jsonb)
    || jsonb_build_object('decision_log_id', v_id, 'ok', TRUE, 'state', v_outcome, 'replayed', TRUE);
END;
$$;
REVOKE ALL ON FUNCTION public.fieldops_loader_replay_v1(UUID, TEXT, UUID, JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_loader_replay_v1(UUID, TEXT, UUID, JSONB) TO postgres;

CREATE FUNCTION public.fieldops_loader_decide_v1(
  p_organization_id UUID, p_category TEXT, p_idempotency_key UUID, p_request JSONB,
  p_resource_type TEXT, p_resource_id UUID, p_outcome TEXT, p_result JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_id UUID;
BEGIN
  v_id := public.log_decision(
    p_organization_id     := p_organization_id,
    p_decision_category   := p_category,
    p_resource_type       := p_resource_type,
    p_resource_id         := p_resource_id,
    p_decision_point      := p_category,
    p_decision_outcome    := p_outcome,
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id      := p_idempotency_key,
    p_decision_inputs     := jsonb_build_object(
                               'actor_user_id', auth.uid(), 'request', p_request, 'result', p_result),
    p_decision_reason     := NULL,
    p_settings_resolution_id := NULL
  );
  RETURN p_result || jsonb_build_object('decision_log_id', v_id, 'ok', TRUE, 'state', p_outcome);
END;
$$;
REVOKE ALL ON FUNCTION public.fieldops_loader_decide_v1(UUID, TEXT, UUID, JSONB, TEXT, UUID, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_loader_decide_v1(UUID, TEXT, UUID, JSONB, TEXT, UUID, TEXT, JSONB) TO postgres;

-- Shipments expected on an inbound trip and how many were scanned into a bay
-- since the truck was received. Trips without stops only know their planned
-- total, so received is NULL.
CREATE FUNCTION public.fieldops_inbound_counts_v1(
  p_run public.route_runs, OUT expected INT, OUT received INT
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  WITH cargo AS (
    SELECT DISTINCT rs.shipment_id, rs.client_id
    FROM public.route_stops rs
    WHERE rs.route_run_id = p_run.id AND rs.organization_id = p_run.organization_id
      AND rs.shipment_id IS NOT NULL
  )
  SELECT
    CASE
      WHEN EXISTS (SELECT 1 FROM cargo) THEN (SELECT count(*)::int FROM cargo)
      WHEN p_run.metadata->>'total_parcels' ~ '^[0-9]{1,7}$' THEN (p_run.metadata->>'total_parcels')::int
      ELSE 0
    END,
    CASE WHEN EXISTS (SELECT 1 FROM cargo) THEN (
      SELECT count(*)::int FROM cargo
      WHERE p_run.metadata->>'hub_received_at' IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM public.fieldops_v2_inductions i
          WHERE i.organization_id = p_run.organization_id
            AND i.shipment_id = cargo.shipment_id AND i.client_id = cargo.client_id
            AND i.created_at >= (p_run.metadata->>'hub_received_at')::timestamptz
        )
    ) END;
$$;
REVOKE ALL ON FUNCTION public.fieldops_inbound_counts_v1(public.route_runs) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_inbound_counts_v1(public.route_runs) TO postgres;

-------------------------------------------------------------------------------
-- Existing sorting functions
-------------------------------------------------------------------------------

-- Same as 202605120300, plus the warehouse of the scan and the bay the parcel
-- came out of.
CREATE OR REPLACE FUNCTION public.induct_fieldops_parcel_v1(
  p_bay TEXT,
  p_tracking_number TEXT,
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
  v_bay      TEXT := NULLIF(btrim(COALESCE(p_bay, '')), '');
  v_tracking TEXT := NULLIF(btrim(COALESCE(p_tracking_number, '')), '');
  v_shipment_id UUID;
  v_client_id   UUID;
  v_existing UUID;
  v_inputs JSONB;
  v_decision_id UUID;
  v_induction_id UUID := gen_random_uuid();
  v_branch_id UUID;
  v_box_count INT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR NOT public.user_has_permission_v1('tasks.complete', v_org)
     OR NOT (public.user_has_permission_v1('route_execution_manifest.load', v_org)
             OR public.user_has_permission_v1('routes.write', v_org)) THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1 requires permission to load parcels' USING ERRCODE = '42501';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF v_bay IS NULL THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1 requires bay' USING ERRCODE = '22023';
  END IF;
  IF v_tracking IS NULL THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1 requires tracking_number' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    v_org::text || ':fieldops_induction:' || p_idempotency_key::text, 0));
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_induction', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    SELECT dl.decision_inputs INTO v_inputs
      FROM public.decision_log dl WHERE dl.id = v_existing AND dl.organization_id = v_org;
    IF v_inputs->>'actor_user_id' IS DISTINCT FROM v_user_id::text
       OR v_inputs->>'tracking_number' IS DISTINCT FROM v_tracking
       OR v_inputs->>'bay' IS DISTINCT FROM v_bay THEN
      RAISE EXCEPTION 'induct_fieldops_parcel_v1 idempotency_key conflict' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'tracking_number', v_tracking,
      'bay', v_bay
    );
  END IF;

  -- Resolve shipment in caller org.
  SELECT s.id, s.client_id, COALESCE(s.box_count, 1)
    INTO v_shipment_id, v_client_id, v_box_count
    FROM public.shipments s
   WHERE s.organization_id = v_org
     AND s.tracking_number = v_tracking
   ORDER BY s.updated_at DESC NULLS LAST
   LIMIT 1;

  IF v_shipment_id IS NULL THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1: tracking_number % not found in tenant', v_tracking USING ERRCODE = 'P0001';
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id     := v_org,
    p_decision_category   := 'fieldops_induction',
    p_resource_type       := 'shipment',
    p_resource_id         := v_shipment_id,
    p_decision_point      := 'induct_parcel',
    p_decision_outcome    := 'inducted',
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id      := p_idempotency_key,
    p_decision_inputs     := jsonb_strip_nulls(jsonb_build_object(
                               'bay',             v_bay,
                               'tracking_number', v_tracking,
                               'shipment_id',     v_shipment_id,
                               'client_id',       v_client_id,
                               'actor_user_id',   v_user_id
                             )),
    p_decision_reason     := NULL,
    p_settings_resolution_id := NULL
  );

  v_branch_id := public.fieldops_induction_branch_v1(v_org);

  -- A single-parcel shipment is in one bay at a time: scanning it into another
  -- bay takes it out of the one it was in.
  IF v_box_count <= 1 THEN
    UPDATE public.fieldops_v2_inductions i
       SET closed_at = now(), closed_reason = 'moved', closing_decision_log_id = v_decision_id
     WHERE i.organization_id = v_org
       AND i.client_id = v_client_id
       AND i.shipment_id = v_shipment_id
       AND i.closed_at IS NULL
       AND upper(btrim(i.bay)) <> upper(v_bay);
  END IF;

  INSERT INTO public.fieldops_v2_inductions (
    id, organization_id, branch_id, client_id, shipment_id, bay,
    tracking_number, inducted_by_user_id, decision_log_id, metadata
  ) VALUES (
    v_induction_id, v_org, v_branch_id, v_client_id, v_shipment_id, v_bay,
    v_tracking, v_user_id, v_decision_id,
    jsonb_build_object('correlation_id', p_idempotency_key)
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', 'inducted',
    'induction_id', v_induction_id,
    'shipment_id', v_shipment_id,
    'bay', v_bay
  );
END;
$$;

-- Same envelope as 202605281800. Bay counts now hold only the parcels still in
-- the bay, and each bay adds capacityKnown, driver, status and loadedPct.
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

  -- A loader reads the bays of their own warehouses; other roles keep the
  -- tenant-wide read, without route or driver.
  IF lower(btrim(COALESCE(p_active_role, ''))) = 'loader' THEN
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

-------------------------------------------------------------------------------
-- Bay detail, seal and move
-------------------------------------------------------------------------------

CREATE FUNCTION public.resolve_fieldops_bay_detail_v1(p_bay TEXT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_scope RECORD;
  v_bay TEXT := upper(btrim(COALESCE(p_bay, '')));
  v_parcels JSONB;
  v_count INT;
BEGIN
  SELECT * INTO v_scope FROM public.fieldops_loader_scope_v1();
  IF v_bay = '' THEN
    RAISE EXCEPTION 'resolve_fieldops_bay_detail_v1 requires bay' USING ERRCODE = '22023';
  END IF;

  WITH open_parcels AS (
    SELECT p.*, count(*) OVER () AS total
    FROM public.fieldops_open_bay_parcels_v1(v_scope.organization_id, v_scope.branch_ids) p
    WHERE upper(btrim(p.bay)) = v_bay
    ORDER BY p.created_at DESC, p.id
    LIMIT 200
  )
  SELECT
    COALESCE(max(o.total), 0)::int,
    COALESCE(jsonb_agg(jsonb_build_object(
      'id', o.id,
      'parcel', o.tracking_number,
      'dest', COALESCE(NULLIF(concat_ws(' ', NULLIF(a.district, ''), NULLIF(a.city, '')), ''), ''),
      'age_seconds', GREATEST(0, EXTRACT(EPOCH FROM now() - o.created_at))::int
    ) ORDER BY o.created_at DESC, o.id), '[]'::jsonb)
    INTO v_count, v_parcels
  FROM open_parcels o
  LEFT JOIN public.shipments s
    ON s.id = o.shipment_id AND s.client_id = o.client_id AND s.organization_id = o.organization_id
  LEFT JOIN public.addresses a
    ON a.id = s.destination_address_id AND a.client_id = s.client_id AND a.organization_id = s.organization_id;

  RETURN jsonb_build_object('bay', v_bay, 'count', v_count, 'parcels', v_parcels);
END;
$$;
COMMENT ON FUNCTION public.resolve_fieldops_bay_detail_v1(TEXT) IS
  'Parcels in one bay now, newest first (at most 200), for a loader at that warehouse.';
REVOKE ALL ON FUNCTION public.resolve_fieldops_bay_detail_v1(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_bay_detail_v1(TEXT) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.resolve_fieldops_bay_detail_v1(p_bay TEXT)
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  SELECT public.resolve_fieldops_bay_detail_v1(p_bay);
$$;
REVOKE ALL ON FUNCTION api.resolve_fieldops_bay_detail_v1(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.resolve_fieldops_bay_detail_v1(TEXT) TO authenticated, service_role;

CREATE FUNCTION public.seal_fieldops_bay_v1(p_bay TEXT, p_idempotency_key UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_scope RECORD;
  v_bay TEXT := upper(btrim(COALESCE(p_bay, '')));
  v_request JSONB;
  v_answer JSONB;
  v_ids UUID[];
BEGIN
  SELECT * INTO v_scope FROM public.fieldops_loader_scope_v1();
  IF v_bay = '' THEN
    RAISE EXCEPTION 'seal_fieldops_bay_v1 requires bay' USING ERRCODE = '22023';
  END IF;
  v_request := jsonb_build_object('bay', v_bay);
  v_answer := public.fieldops_loader_replay_v1(v_scope.organization_id, 'fieldops_bay_seal', p_idempotency_key, v_request);
  IF v_answer IS NOT NULL THEN
    RETURN v_answer;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_scope.organization_id::text || ':fieldops_bays', 0));
  v_ids := ARRAY(
    SELECT p.id FROM public.fieldops_open_bay_parcels_v1(v_scope.organization_id, v_scope.branch_ids) p
    WHERE upper(btrim(p.bay)) = v_bay
  );
  IF cardinality(v_ids) = 0 THEN
    RAISE EXCEPTION 'seal_fieldops_bay_v1: bay % is empty', v_bay USING ERRCODE = 'P0001';
  END IF;

  v_answer := public.fieldops_loader_decide_v1(
    v_scope.organization_id, 'fieldops_bay_seal', p_idempotency_key, v_request,
    'branch', v_scope.branch_ids[1], 'sealed',
    jsonb_build_object('bay', v_bay, 'parcels', cardinality(v_ids)));
  UPDATE public.fieldops_v2_inductions i
     SET closed_at = now(), closed_reason = 'sealed',
         closing_decision_log_id = (v_answer->>'decision_log_id')::uuid
   WHERE i.organization_id = v_scope.organization_id AND i.id = ANY(v_ids) AND i.closed_at IS NULL;
  RETURN v_answer;
END;
$$;
COMMENT ON FUNCTION public.seal_fieldops_bay_v1(TEXT, UUID) IS
  'Closes a bay''s current parcels as one sealed load; the next scan starts a new load. Loader-only, idempotent.';
REVOKE ALL ON FUNCTION public.seal_fieldops_bay_v1(TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.seal_fieldops_bay_v1(TEXT, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.seal_fieldops_bay_v1(p_bay TEXT, p_idempotency_key UUID)
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  SELECT public.seal_fieldops_bay_v1(p_bay, p_idempotency_key);
$$;
REVOKE ALL ON FUNCTION api.seal_fieldops_bay_v1(TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.seal_fieldops_bay_v1(TEXT, UUID) TO authenticated, service_role;

CREATE FUNCTION public.move_fieldops_bay_parcels_v1(
  p_induction_ids UUID[], p_target_bay TEXT, p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_scope RECORD;
  v_target TEXT := upper(btrim(COALESCE(p_target_bay, '')));
  v_ids UUID[] := ARRAY(SELECT DISTINCT x FROM unnest(p_induction_ids) x WHERE x IS NOT NULL ORDER BY x);
  v_request JSONB;
  v_answer JSONB;
  v_decision_id UUID;
BEGIN
  SELECT * INTO v_scope FROM public.fieldops_loader_scope_v1();
  IF v_target = '' OR cardinality(v_ids) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'move_fieldops_bay_parcels_v1 requires a target bay and 1 to 200 parcels' USING ERRCODE = '22023';
  END IF;
  v_request := jsonb_build_object('parcels', to_jsonb(v_ids), 'target_bay', v_target);
  v_answer := public.fieldops_loader_replay_v1(v_scope.organization_id, 'fieldops_bay_move', p_idempotency_key, v_request);
  IF v_answer IS NOT NULL THEN
    RETURN v_answer;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_scope.organization_id::text || ':fieldops_bays', 0));
  IF NOT EXISTS (
    SELECT 1 FROM public.fieldops_bay_states_v1(v_scope.organization_id, v_scope.branch_ids) b
    WHERE b.bay = v_target AND b.status <> 'maint'
  ) THEN
    RAISE EXCEPTION 'move_fieldops_bay_parcels_v1: bay % is not open', v_target USING ERRCODE = 'P0001';
  END IF;
  -- All or nothing: a parcel that has left its bay means the list is out of date.
  IF (SELECT count(*) FROM public.fieldops_open_bay_parcels_v1(v_scope.organization_id, v_scope.branch_ids) p
       WHERE p.id = ANY(v_ids) AND upper(btrim(p.bay)) <> v_target) <> cardinality(v_ids) THEN
    RAISE EXCEPTION 'move_fieldops_bay_parcels_v1: a parcel is no longer in that bay' USING ERRCODE = 'P0001';
  END IF;

  v_answer := public.fieldops_loader_decide_v1(
    v_scope.organization_id, 'fieldops_bay_move', p_idempotency_key, v_request,
    'branch', v_scope.branch_ids[1], 'moved',
    jsonb_build_object('target_bay', v_target, 'parcels', cardinality(v_ids)));
  v_decision_id := (v_answer->>'decision_log_id')::uuid;

  WITH closed AS (
    UPDATE public.fieldops_v2_inductions i
       SET closed_at = now(), closed_reason = 'moved', closing_decision_log_id = v_decision_id
     WHERE i.organization_id = v_scope.organization_id AND i.id = ANY(v_ids) AND i.closed_at IS NULL
    RETURNING i.*
  )
  INSERT INTO public.fieldops_v2_inductions (
    organization_id, branch_id, client_id, shipment_id, bay, tracking_number,
    inducted_by_user_id, decision_log_id, metadata
  )
  SELECT c.organization_id, c.branch_id, c.client_id, c.shipment_id, v_target, c.tracking_number,
         auth.uid(), v_decision_id, jsonb_build_object('moved_from_bay', c.bay, 'moved_from_id', c.id)
  FROM closed c;
  RETURN v_answer;
END;
$$;
COMMENT ON FUNCTION public.move_fieldops_bay_parcels_v1(UUID[], TEXT, UUID) IS
  'Moves parcels from their bay to another open bay, all or none. Loader-only, idempotent.';
REVOKE ALL ON FUNCTION public.move_fieldops_bay_parcels_v1(UUID[], TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.move_fieldops_bay_parcels_v1(UUID[], TEXT, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.move_fieldops_bay_parcels_v1(p_induction_ids UUID[], p_target_bay TEXT, p_idempotency_key UUID)
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  SELECT public.move_fieldops_bay_parcels_v1(p_induction_ids, p_target_bay, p_idempotency_key);
$$;
REVOKE ALL ON FUNCTION api.move_fieldops_bay_parcels_v1(UUID[], TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.move_fieldops_bay_parcels_v1(UUID[], TEXT, UUID) TO authenticated, service_role;

-------------------------------------------------------------------------------
-- Load list
-------------------------------------------------------------------------------

CREATE FUNCTION public.resolve_fieldops_loader_manifest_v1()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_scope RECORD;
  v_route_ids UUID[];
BEGIN
  SELECT * INTO v_scope FROM public.fieldops_loader_scope_v1();
  -- The same routes as the loader's load tasks.
  v_route_ids := ARRAY(
    SELECT rr.id FROM public.route_runs rr
    WHERE rr.organization_id = v_scope.organization_id
      AND rr.branch_id = ANY(v_scope.branch_ids)
      AND rr.status = 'planned'
  );
  RETURN jsonb_build_object(
    'routes', cardinality(v_route_ids),
    'parcels', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'route_run_id', lp.route_run_id,
        'route', 'RT-' || substr(lp.route_run_id::text, 1, 8),
        'route_stop_id', lp.route_stop_id,
        'stop', rs.sequence_order,
        'shipment_box_id', lp.shipment_box_id,
        'barcode', lp.barcode,
        'weight_kg', lp.weight_kg,
        'cold_chain', lp.cold_chain,
        'status', lp.status
      ) ORDER BY rr.planned_start_at NULLS LAST, rr.id, rs.sequence_order, lp.box_number, lp.barcode)
      FROM public.route_load_parcels_v1(v_scope.organization_id, v_route_ids) lp
      JOIN public.route_runs rr ON rr.id = lp.route_run_id AND rr.organization_id = v_scope.organization_id
      JOIN public.route_stops rs ON rs.id = lp.route_stop_id AND rs.organization_id = v_scope.organization_id
    ), '[]'::jsonb)
  );
END;
$$;
COMMENT ON FUNCTION public.resolve_fieldops_loader_manifest_v1() IS
  'Every parcel to load on the planned routes of the loader''s warehouses, with its load state.';
REVOKE ALL ON FUNCTION public.resolve_fieldops_loader_manifest_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_loader_manifest_v1() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.resolve_fieldops_loader_manifest_v1()
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  SELECT public.resolve_fieldops_loader_manifest_v1();
$$;
REVOKE ALL ON FUNCTION api.resolve_fieldops_loader_manifest_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.resolve_fieldops_loader_manifest_v1() TO authenticated, service_role;

CREATE FUNCTION public.mark_fieldops_load_parcel_v1(
  p_route_stop_id UUID, p_shipment_box_id UUID, p_action TEXT, p_note TEXT, p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_scope RECORD;
  v_note TEXT := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_request JSONB;
  v_answer JSONB;
  v_run_id UUID;
  v_status TEXT;
BEGIN
  SELECT * INTO v_scope FROM public.fieldops_loader_scope_v1();
  IF p_route_stop_id IS NULL OR p_shipment_box_id IS NULL
     OR p_action IS NULL OR p_action NOT IN ('mark_missing', 'undo_missing')
     OR char_length(v_note) > 1000 THEN
    RAISE EXCEPTION 'mark_fieldops_load_parcel_v1: invalid request' USING ERRCODE = '22023';
  END IF;
  v_request := jsonb_build_object('route_stop_id', p_route_stop_id, 'shipment_box_id', p_shipment_box_id,
                                  'action', p_action, 'note', v_note);
  v_answer := public.fieldops_loader_replay_v1(v_scope.organization_id, 'fieldops_load_mark', p_idempotency_key, v_request);
  IF v_answer IS NOT NULL THEN
    RETURN v_answer;
  END IF;

  SELECT rr.id INTO v_run_id
    FROM public.route_stops rs
    JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
   WHERE rs.id = p_route_stop_id AND rs.organization_id = v_scope.organization_id
     AND rr.branch_id = ANY(v_scope.branch_ids)
   FOR UPDATE OF rr;
  IF v_run_id IS NULL THEN
    RAISE EXCEPTION 'mark_fieldops_load_parcel_v1: stop is not at the caller''s warehouse' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.route_runs rr WHERE rr.id = v_run_id AND rr.status = 'planned') THEN
    RAISE EXCEPTION 'mark_fieldops_load_parcel_v1: the route has already left' USING ERRCODE = 'P0001';
  END IF;

  SELECT lp.status INTO v_status
    FROM public.route_load_parcels_v1(v_scope.organization_id, ARRAY[v_run_id]) lp
   WHERE lp.route_stop_id = p_route_stop_id AND lp.shipment_box_id = p_shipment_box_id;
  IF v_status IS NULL THEN
    RAISE EXCEPTION 'mark_fieldops_load_parcel_v1: parcel is not at that stop' USING ERRCODE = '42501';
  END IF;
  IF v_status IS DISTINCT FROM (CASE p_action WHEN 'mark_missing' THEN 'pending' ELSE 'missing' END) THEN
    RAISE EXCEPTION 'mark_fieldops_load_parcel_v1: parcel is already %', v_status USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.route_load_manifest_actions (
    organization_id, route_run_id, route_stop_id, shipment_box_id, actor_user_id, action, note, idempotency_key
  ) VALUES (
    v_scope.organization_id, v_run_id, p_route_stop_id, p_shipment_box_id, auth.uid(), p_action, v_note, p_idempotency_key::text
  );
  RETURN public.fieldops_loader_decide_v1(
    v_scope.organization_id, 'fieldops_load_mark', p_idempotency_key, v_request,
    'route_run', v_run_id, CASE p_action WHEN 'mark_missing' THEN 'missing' ELSE 'pending' END,
    jsonb_build_object('route_run_id', v_run_id));
END;
$$;
COMMENT ON FUNCTION public.mark_fieldops_load_parcel_v1(UUID, UUID, TEXT, TEXT, UUID) IS
  'Marks a parcel missing from a planned route''s load, or takes the mark back. Loader-only, idempotent.';
REVOKE ALL ON FUNCTION public.mark_fieldops_load_parcel_v1(UUID, UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_fieldops_load_parcel_v1(UUID, UUID, TEXT, TEXT, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.mark_fieldops_load_parcel_v1(p_route_stop_id UUID, p_shipment_box_id UUID, p_action TEXT, p_note TEXT, p_idempotency_key UUID)
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  SELECT public.mark_fieldops_load_parcel_v1(p_route_stop_id, p_shipment_box_id, p_action, p_note, p_idempotency_key);
$$;
REVOKE ALL ON FUNCTION api.mark_fieldops_load_parcel_v1(UUID, UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.mark_fieldops_load_parcel_v1(UUID, UUID, TEXT, TEXT, UUID) TO authenticated, service_role;

-------------------------------------------------------------------------------
-- Inbound dock
-------------------------------------------------------------------------------

CREATE FUNCTION public.resolve_fieldops_inbound_dock_v1()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_scope RECORD;
BEGIN
  SELECT * INTO v_scope FROM public.fieldops_loader_scope_v1();
  RETURN jsonb_build_object(
    'hub', (SELECT string_agg(b.name, ', ' ORDER BY b.name) FROM public.branches b
             WHERE b.id = ANY(v_scope.branch_ids) AND b.organization_id = v_scope.organization_id),
    'trucks', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', trip.id,
        'code', 'TRIP-' || substr(trip.id::text, 1, 8),
        'origin', trip.metadata->>'origin_hub_name',
        'vehicle', trip.metadata->>'vehicle',
        'driver', COALESCE(u.full_name, trip.metadata->>'driver_name'),
        'stage', trip.stage,
        'seal_no', NULLIF(btrim(trip.metadata->>'seal_no'), ''),
        'eta_min', CASE WHEN trip.metadata->>'eta_min' ~ '^-?[0-9]{1,6}$' THEN (trip.metadata->>'eta_min')::int END,
        'planned_arrive', trip.metadata->>'planned_arrive',
        'expected', counts.expected,
        'received', counts.received
      ) ORDER BY array_position(ARRAY['arrived', 'gate-out', 'in-transit'], trip.stage), trip.created_at DESC)
      FROM (
        SELECT rr.*, CASE
            WHEN rr.metadata->>'stage' IS NOT NULL THEN rr.metadata->>'stage'
            WHEN rr.status = 'in_progress' THEN 'in-transit'
          END AS stage
        FROM public.route_runs rr
        WHERE rr.organization_id = v_scope.organization_id
          AND rr.metadata->>'kind' IN ('trip', 'linehaul', 'transfer')
          AND lower(btrim(rr.metadata->>'dest_hub_id')) = ANY(v_scope.hub_refs)
          AND rr.status NOT IN ('canceled', 'cancelled', 'closed')
      ) trip
      CROSS JOIN LATERAL public.fieldops_inbound_counts_v1(
        (SELECT run FROM public.route_runs run WHERE run.id = trip.id)
      ) counts
      LEFT JOIN public.users u ON u.id = trip.driver_user_id AND u.organization_id = v_scope.organization_id
      WHERE trip.stage IN ('in-transit', 'arrived', 'gate-out')
    ), '[]'::jsonb)
  );
END;
$$;
COMMENT ON FUNCTION public.resolve_fieldops_inbound_dock_v1() IS
  'Trips on the way to or standing at the loader''s warehouses (route_runs.metadata.dest_hub_id is the branch id or code).';
REVOKE ALL ON FUNCTION public.resolve_fieldops_inbound_dock_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_inbound_dock_v1() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.resolve_fieldops_inbound_dock_v1()
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  SELECT public.resolve_fieldops_inbound_dock_v1();
$$;
REVOKE ALL ON FUNCTION api.resolve_fieldops_inbound_dock_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.resolve_fieldops_inbound_dock_v1() TO authenticated, service_role;

CREATE FUNCTION public.receive_fieldops_inbound_trip_v1(
  p_trip_id UUID, p_step TEXT, p_seal_no TEXT, p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_scope RECORD;
  v_run public.route_runs%ROWTYPE;
  v_counts RECORD;
  v_seal TEXT := NULLIF(upper(btrim(COALESCE(p_seal_no, ''))), '');
  v_recorded TEXT;
  v_request JSONB;
  v_answer JSONB;
  v_outcome TEXT;
BEGIN
  SELECT * INTO v_scope FROM public.fieldops_loader_scope_v1();
  IF p_trip_id IS NULL OR p_step IS NULL OR p_step NOT IN ('check-seal', 'close')
     OR (p_step = 'check-seal' AND (v_seal IS NULL OR char_length(v_seal) > 100)) THEN
    RAISE EXCEPTION 'receive_fieldops_inbound_trip_v1: invalid request' USING ERRCODE = '22023';
  END IF;
  v_request := jsonb_build_object('trip_id', p_trip_id, 'step', p_step,
                                  'seal_no', CASE WHEN p_step = 'check-seal' THEN v_seal END);
  v_answer := public.fieldops_loader_replay_v1(v_scope.organization_id, 'fieldops_inbound_receipt', p_idempotency_key, v_request);
  IF v_answer IS NOT NULL THEN
    RETURN v_answer;
  END IF;

  SELECT * INTO v_run FROM public.route_runs rr
   WHERE rr.id = p_trip_id AND rr.organization_id = v_scope.organization_id
     AND rr.metadata->>'kind' IN ('trip', 'linehaul', 'transfer')
     AND lower(btrim(rr.metadata->>'dest_hub_id')) = ANY(v_scope.hub_refs)
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'receive_fieldops_inbound_trip_v1: trip is not coming to the caller''s warehouse' USING ERRCODE = '42501';
  END IF;
  IF v_run.metadata->>'stage' IS DISTINCT FROM (CASE p_step WHEN 'check-seal' THEN 'arrived' ELSE 'gate-out' END) THEN
    RAISE EXCEPTION 'receive_fieldops_inbound_trip_v1: trip is not ready for this step' USING ERRCODE = 'P0001';
  END IF;

  IF p_step = 'check-seal' THEN
    v_recorded := NULLIF(upper(btrim(COALESCE(v_run.metadata->>'seal_no', ''))), '');
    v_outcome := CASE WHEN v_recorded IS NOT NULL AND v_recorded <> v_seal THEN 'seal-mismatch' ELSE 'gate-out' END;
    IF v_outcome = 'gate-out' THEN
      UPDATE public.route_runs
         SET metadata = v_run.metadata || jsonb_build_object(
               'stage', 'gate-out', 'seal_no', COALESCE(v_run.metadata->>'seal_no', v_seal),
               'hub_received_at', now(), 'hub_received_by', auth.uid()),
             updated_at = now()
       WHERE id = v_run.id;
    END IF;
    RETURN public.fieldops_loader_decide_v1(
      v_scope.organization_id, 'fieldops_inbound_receipt', p_idempotency_key, v_request,
      'route_run', v_run.id, v_outcome,
      jsonb_build_object('trip_id', v_run.id, 'seal_recorded', v_recorded IS NOT NULL));
  END IF;

  SELECT * INTO v_counts FROM public.fieldops_inbound_counts_v1(v_run);
  v_answer := jsonb_build_object(
    'expected', v_counts.expected, 'received', v_counts.received,
    'missing', GREATEST(v_counts.expected - v_counts.received, 0));
  UPDATE public.route_runs
     SET metadata = v_run.metadata || jsonb_build_object('stage', 'reconciled', 'hub_receipt', v_answer || jsonb_build_object('closed_at', now(), 'closed_by', auth.uid())),
         updated_at = now()
   WHERE id = v_run.id;
  RETURN public.fieldops_loader_decide_v1(
    v_scope.organization_id, 'fieldops_inbound_receipt', p_idempotency_key, v_request,
    'route_run', v_run.id, 'reconciled', v_answer || jsonb_build_object('trip_id', v_run.id));
END;
$$;
COMMENT ON FUNCTION public.receive_fieldops_inbound_trip_v1(UUID, TEXT, TEXT, UUID) IS
  'Receives an arrived trip at its hub: check-seal compares the seal and lets unloading start, close records the counts. A different seal is logged and leaves the trip where it was.';
REVOKE ALL ON FUNCTION public.receive_fieldops_inbound_trip_v1(UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.receive_fieldops_inbound_trip_v1(UUID, TEXT, TEXT, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.receive_fieldops_inbound_trip_v1(p_trip_id UUID, p_step TEXT, p_seal_no TEXT, p_idempotency_key UUID)
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  SELECT public.receive_fieldops_inbound_trip_v1(p_trip_id, p_step, p_seal_no, p_idempotency_key);
$$;
REVOKE ALL ON FUNCTION api.receive_fieldops_inbound_trip_v1(UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.receive_fieldops_inbound_trip_v1(UUID, TEXT, TEXT, UUID) TO authenticated, service_role;

-------------------------------------------------------------------------------
-- Loader day count. submit_fieldops_eod_recon_v2 needs the caller's own driving
-- route and cash, which a loader has neither of.
-------------------------------------------------------------------------------

CREATE FUNCTION public.fieldops_loader_day_rows_v1(p_organization_id UUID, p_branch_ids UUID[])
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  WITH hubs AS (
    SELECT b.id, b.code, COALESCE(NULLIF(b.timezone, ''), 'UTC') AS tz
    FROM public.branches b WHERE b.organization_id = p_organization_id AND b.id = ANY(p_branch_ids)
  ),
  loads AS (
    SELECT lp.status
    FROM public.route_load_parcels_v1(p_organization_id, ARRAY(
      SELECT rr.id FROM public.route_runs rr JOIN hubs ON hubs.id = rr.branch_id
      WHERE rr.organization_id = p_organization_id
        AND rr.planned_date = (now() AT TIME ZONE hubs.tz)::date
        AND rr.status NOT IN ('canceled', 'cancelled')
    )) lp
  ),
  inbound AS (
    SELECT counts.expected, counts.received
    FROM public.route_runs rr
    JOIN hubs ON lower(btrim(rr.metadata->>'dest_hub_id')) = ANY(ARRAY[hubs.id::text, hubs.code])
    CROSS JOIN LATERAL public.fieldops_inbound_counts_v1(rr) counts
    WHERE rr.organization_id = p_organization_id
      AND rr.metadata->>'hub_received_at' IS NOT NULL
      AND ((rr.metadata->>'hub_received_at')::timestamptz AT TIME ZONE hubs.tz)::date = (now() AT TIME ZONE hubs.tz)::date
      AND counts.received IS NOT NULL
  )
  SELECT jsonb_build_array(
    jsonb_build_object('id', 'received', 'count', COALESCE((SELECT sum(received) FROM inbound), 0),
                       'expected', COALESCE((SELECT sum(expected) FROM inbound), 0)),
    jsonb_build_object('id', 'loaded', 'count', (SELECT count(*) FILTER (WHERE status = 'scanned') FROM loads),
                       'expected', (SELECT count(*) FROM loads)),
    jsonb_build_object('id', 'missing', 'count', (SELECT count(*) FILTER (WHERE status = 'missing') FROM loads),
                       'expected', 0)
  );
$$;
REVOKE ALL ON FUNCTION public.fieldops_loader_day_rows_v1(UUID, UUID[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_loader_day_rows_v1(UUID, UUID[]) TO postgres;

CREATE FUNCTION public.resolve_fieldops_loader_day_count_v1()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_scope RECORD;
BEGIN
  SELECT * INTO v_scope FROM public.fieldops_loader_scope_v1();
  RETURN jsonb_build_object('rows', public.fieldops_loader_day_rows_v1(v_scope.organization_id, v_scope.branch_ids));
END;
$$;
COMMENT ON FUNCTION public.resolve_fieldops_loader_day_count_v1() IS
  'Today''s received, loaded and missing parcels at the loader''s warehouses.';
REVOKE ALL ON FUNCTION public.resolve_fieldops_loader_day_count_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_loader_day_count_v1() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.resolve_fieldops_loader_day_count_v1()
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  SELECT public.resolve_fieldops_loader_day_count_v1();
$$;
REVOKE ALL ON FUNCTION api.resolve_fieldops_loader_day_count_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.resolve_fieldops_loader_day_count_v1() TO authenticated, service_role;

CREATE FUNCTION public.submit_fieldops_loader_day_count_v1(p_idempotency_key UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_scope RECORD;
  v_answer JSONB;
  v_rows JSONB;
  v_differences INT;
BEGIN
  SELECT * INTO v_scope FROM public.fieldops_loader_scope_v1();
  v_answer := public.fieldops_loader_replay_v1(v_scope.organization_id, 'fieldops_loader_day_count', p_idempotency_key, '{}'::jsonb);
  IF v_answer IS NOT NULL THEN
    RETURN v_answer;
  END IF;
  v_rows := public.fieldops_loader_day_rows_v1(v_scope.organization_id, v_scope.branch_ids);
  SELECT count(*) INTO v_differences FROM jsonb_array_elements(v_rows) r WHERE r->'count' IS DISTINCT FROM r->'expected';
  RETURN public.fieldops_loader_decide_v1(
    v_scope.organization_id, 'fieldops_loader_day_count', p_idempotency_key, '{}'::jsonb,
    'branch', v_scope.branch_ids[1], CASE WHEN v_differences = 0 THEN 'clean' ELSE 'with_variances' END,
    jsonb_build_object('rows', v_rows, 'differences', v_differences, 'branch_ids', to_jsonb(v_scope.branch_ids)));
END;
$$;
COMMENT ON FUNCTION public.submit_fieldops_loader_day_count_v1(UUID) IS
  'Records the loader''s day count from the server''s own figures. Loader-only, idempotent.';
REVOKE ALL ON FUNCTION public.submit_fieldops_loader_day_count_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_loader_day_count_v1(UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.submit_fieldops_loader_day_count_v1(p_idempotency_key UUID)
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  SELECT public.submit_fieldops_loader_day_count_v1(p_idempotency_key);
$$;
REVOKE ALL ON FUNCTION api.submit_fieldops_loader_day_count_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.submit_fieldops_loader_day_count_v1(UUID) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
