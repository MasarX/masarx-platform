-- Add a role gate and warehouse or route scope to the FieldOps hold decision
-- and parcel induction writers. Same signatures and return shapes as
-- 202605292300 (hold decision) and 202605120300 (induction), so the prior
-- release's callers keep working. The api.* wrappers are unchanged.
--
-- Both writers deny by default and check the caller's permission with
-- user_has_permission_v1 before any read, replay or write. Warehouse scope
-- reuses warehouse_manifest_branch_ids_v1 (20261208094252): warehouses where
-- the caller's role holds the given permission and an active branch
-- membership. Neither writer takes an active role, so scope is the union of
-- the warehouse path and, for holds, the route assigned to the caller.
--
-- submit_fieldops_hold_decision_v1 (Hold queue screen), hold.write:
--   the hold's parcel (a shipment or one of its boxes) is on a route at the
--   caller's warehouses (route_execution_manifest.read), or on a route
--   assigned to the caller. Any other hold is refused as not visible.
-- induct_fieldops_parcel_v1 (loader scan screen, sort action),
--   route_execution_manifest.load: the shipment is on a route at a warehouse
--   where the caller's role holds that permission. An unknown tracking
--   number still raises P0001; a known one outside scope raises 42501.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.submit_fieldops_hold_decision_v1(
  p_hold_id UUID,
  p_action TEXT,
  p_note TEXT,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_action TEXT := lower(btrim(COALESCE(p_action, '')));
  v_note TEXT := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_existing UUID;
  v_decision_id UUID;
  v_hold public.shipment_holds%ROWTYPE;
  v_hold_status TEXT;
  v_resolved_at TIMESTAMPTZ;
  v_branch_ids UUID[];
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_hold_decision_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_hold_decision_v1 requires organization context'
      USING ERRCODE = '42501';
  END IF;

  IF NOT COALESCE(public.user_has_permission_v1('hold.write', v_org), FALSE) THEN
    RAISE EXCEPTION 'submit_fieldops_hold_decision_v1 requires hold.write'
      USING ERRCODE = '42501';
  END IF;

  IF p_hold_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_hold_decision_v1 requires hold_id'
      USING ERRCODE = '22023';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_hold_decision_v1 requires idempotency_key'
      USING ERRCODE = '22023';
  END IF;

  IF v_action NOT IN ('reinduct', 'escalate', 'discard') THEN
    RAISE EXCEPTION 'submit_fieldops_hold_decision_v1: invalid action %', p_action
      USING ERRCODE = '22023';
  END IF;

  IF v_action = 'discard' AND v_note IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_hold_decision_v1: discard requires a non-empty note'
      USING ERRCODE = '22023';
  END IF;

  v_branch_ids := ARRAY(SELECT public.warehouse_manifest_branch_ids_v1('route_execution_manifest.read'));

  SELECT hold.*
    INTO v_hold
    FROM public.shipment_holds hold
   WHERE hold.id = p_hold_id
     AND hold.organization_id = v_org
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
         AND (rr.branch_id = ANY(v_branch_ids) OR rr.driver_user_id = v_user_id)
     )
   FOR UPDATE OF hold;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'submit_fieldops_hold_decision_v1: hold is not visible for this organization'
      USING ERRCODE = '42501';
  END IF;

  v_hold_status := CASE v_action
    WHEN 'reinduct' THEN 'resolved'
    WHEN 'escalate' THEN 'escalated'
    ELSE 'discarded'
  END;

  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_hold_decision', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'action', v_action,
      'hold_id', p_hold_id,
      'hold_status', v_hold.status,
      'resolved_at', v_hold.resolved_at
    );
  END IF;

  IF v_hold.status <> 'open' THEN
    RAISE EXCEPTION 'submit_fieldops_hold_decision_v1: hold is already %', v_hold.status
      USING ERRCODE = '22023';
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'fieldops_hold_decision',
    p_resource_type := 'hold_queue_item',
    p_resource_id := p_hold_id,
    p_decision_point := 'decide_hold',
    p_decision_outcome := v_action,
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id := p_idempotency_key,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'hold_id', p_hold_id,
      'action', v_action,
      'hold_status', v_hold_status,
      'note', v_note,
      'actor_user_id', v_user_id
    )),
    p_decision_reason := v_note,
    p_settings_resolution_id := NULL
  );

  UPDATE public.shipment_holds
     SET status = v_hold_status,
         resolved_at = now(),
         decision_log_id = v_decision_id,
         metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
           'latest_mobile_v2_hold_decision', jsonb_build_object(
             'action', v_action,
             'status', v_hold_status,
             'note', v_note,
             'decision_log_id', v_decision_id,
             'actor_user_id', v_user_id,
             'decided_at', now()
           )
         ))
   WHERE id = p_hold_id
     AND organization_id = v_org
   RETURNING status, resolved_at
        INTO v_hold_status, v_resolved_at;

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', v_action,
    'action', v_action,
    'hold_id', p_hold_id,
    'hold_status', v_hold_status,
    'resolved_at', v_resolved_at
  );
END;
$$;

COMMENT ON FUNCTION public.submit_fieldops_hold_decision_v1(UUID, TEXT, TEXT, UUID) IS
  'Mobile V2 hold-queue decision write. Requires hold.write and a hold on a route at the caller''s warehouses or assigned to the caller; logs decision lineage, transitions shipment_holds and returns same-screen readback metadata.';

REVOKE ALL ON FUNCTION public.submit_fieldops_hold_decision_v1(UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_hold_decision_v1(UUID, TEXT, TEXT, UUID) TO authenticated, service_role;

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
  v_decision_id UUID;
  v_induction_id UUID := gen_random_uuid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF NOT COALESCE(public.user_has_permission_v1('route_execution_manifest.load', v_org), FALSE) THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1 requires route_execution_manifest.load' USING ERRCODE = '42501';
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

  -- Resolve shipment in caller org.
  SELECT s.id, s.client_id
    INTO v_shipment_id, v_client_id
    FROM public.shipments s
   WHERE s.organization_id = v_org
     AND s.tracking_number = v_tracking
   ORDER BY s.updated_at DESC NULLS LAST
   LIMIT 1;

  IF v_shipment_id IS NULL THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1: tracking_number % not found in tenant', v_tracking USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.route_stops rs
    JOIN public.route_runs rr
      ON rr.id = rs.route_run_id
     AND rr.organization_id = rs.organization_id
    WHERE rs.organization_id = v_org
      AND rs.shipment_id = v_shipment_id
      AND rr.branch_id IN (SELECT public.warehouse_manifest_branch_ids_v1('route_execution_manifest.load'))
  ) THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1: tracking_number % is outside the caller''s warehouses', v_tracking
      USING ERRCODE = '42501';
  END IF;

  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_induction', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'tracking_number', v_tracking,
      'bay', v_bay
    );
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

  INSERT INTO public.fieldops_v2_inductions (
    id, organization_id, client_id, shipment_id, bay,
    tracking_number, inducted_by_user_id, decision_log_id, metadata
  ) VALUES (
    v_induction_id, v_org, v_client_id, v_shipment_id, v_bay,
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

COMMENT ON FUNCTION public.induct_fieldops_parcel_v1(TEXT, TEXT, UUID) IS
  'Mobile V2 loader sortation induct write. Requires route_execution_manifest.load and a shipment on a route at the caller''s warehouses; records an induction event in fieldops_v2_inductions + decision_log. Idempotent on p_idempotency_key.';

REVOKE ALL ON FUNCTION public.induct_fieldops_parcel_v1(TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.induct_fieldops_parcel_v1(TEXT, TEXT, UUID) TO authenticated, service_role;

COMMIT;
