-- Scope the Hold Queue actions and parcel induction to the caller's routes
-- and warehouses. Keep existing RPC signatures and response fields.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- A prior stop cannot grant access after the shipment moves to another run.
CREATE FUNCTION public.fieldops_current_shipment_route_v1(p_org UUID, p_client UUID, p_shipment UUID)
RETURNS SETOF public.route_runs
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  WITH latest AS (
    SELECT rs.route_run_id
    FROM public.route_stops rs
    WHERE (rs.organization_id, rs.client_id, rs.shipment_id) = (p_org, p_client, p_shipment)
    ORDER BY rs.created_at DESC
    FETCH FIRST 1 ROW WITH TIES
  )
  SELECT rr.*
  FROM latest
  JOIN public.route_runs rr ON rr.id = latest.route_run_id AND rr.organization_id = p_org
  WHERE (SELECT count(*) FROM latest) = 1;
$function$;

REVOKE ALL ON FUNCTION public.fieldops_current_shipment_route_v1(UUID, UUID, UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_current_shipment_route_v1(UUID, UUID, UUID) TO postgres;

-- Shared by queue readback and the write after each checks hold.write.
CREATE FUNCTION public.fieldops_hold_ids_in_decision_scope_v1(p_hold_ids UUID[])
RETURNS SETOF UUID
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID := public.current_user_org_id();
  v_claims JSONB := auth.jwt();
  v_branch_ids UUID[];
BEGIN
  IF v_user_id IS NULL OR v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (
       v_claims ? 'organization_id'
       AND (
         jsonb_typeof(v_claims->'organization_id') IS DISTINCT FROM 'string'
         OR lower(v_claims->>'organization_id') IS DISTINCT FROM v_org::text
       )
     ) THEN
    RETURN;
  END IF;

  v_branch_ids := ARRAY(SELECT public.warehouse_manifest_branch_ids_v1('hold.write'));

  RETURN QUERY
    SELECT h.id
    FROM public.shipment_holds h
    JOIN LATERAL (
      SELECT parcel.*, count(*) OVER () AS matches
      FROM (
        SELECT s.id AS shipment_id, s.client_id
        FROM public.shipments s
        WHERE s.id = h.parcel_id AND s.organization_id = h.organization_id
        UNION ALL
        SELECT b.shipment_id, b.client_id
        FROM public.shipment_boxes b
        WHERE b.id = h.parcel_id AND b.organization_id = h.organization_id
      ) parcel
    ) parcel ON parcel.matches = 1
    CROSS JOIN LATERAL public.fieldops_current_shipment_route_v1(
      h.organization_id, parcel.client_id, parcel.shipment_id
    ) rr
    LEFT JOIN public.route_run_assignments a ON a.route_run_id = rr.id AND a.organization_id = rr.organization_id
    WHERE h.id = ANY(p_hold_ids)
      AND h.organization_id = v_org
      AND (
        rr.branch_id = ANY(v_branch_ids)
        OR CASE WHEN a.id IS NOT NULL THEN
          a.assignment_status IN ('assigned', 'acknowledged', 'accepted') AND a.driver_user_id = v_user_id
        ELSE COALESCE(
          rr.driver_user_id::text,
          CASE
            WHEN NULLIF(lower(btrim(rr.metadata #>> '{route_assignment,assignment_status}')), '') IS NULL
              OR lower(btrim(rr.metadata #>> '{route_assignment,assignment_status}')) IN ('assigned', 'acknowledged', 'accepted')
            THEN NULLIF(lower(btrim(rr.metadata #>> '{route_assignment,driver_user_id}')), '')
            ELSE NULL
          END
        ) = v_user_id::text
        END
      );
END;
$function$;

REVOKE ALL ON FUNCTION public.fieldops_hold_ids_in_decision_scope_v1(UUID[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hold_ids_in_decision_scope_v1(UUID[]) TO postgres;

-- Decorate the existing resolver's rows at the Data API boundary so read
-- eligibility and action eligibility can evolve independently.
CREATE OR REPLACE FUNCTION api.resolve_fieldops_hold_v1(
  p_active_role TEXT DEFAULT 'loader',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_rows JSONB := public.resolve_fieldops_hold_v1(p_active_role, p_context);
  v_org UUID := public.current_user_org_id();
  v_actionable_ids UUID[] := ARRAY[]::UUID[];
BEGIN
  IF v_org IS NOT NULL
     AND jsonb_array_length(v_rows) > 0
     AND COALESCE(public.user_has_permission_v1('hold.write', v_org), FALSE) THEN
    v_actionable_ids := ARRAY(
      SELECT public.fieldops_hold_ids_in_decision_scope_v1(
        ARRAY(SELECT (entry->>'id')::uuid FROM jsonb_array_elements(v_rows) entry)
      )
    );
  END IF;

  RETURN (
    SELECT COALESCE(jsonb_agg(
      entry || jsonb_build_object('can_decide', (entry->>'id')::uuid = ANY(v_actionable_ids))
      ORDER BY position
    ), '[]'::jsonb)
    FROM jsonb_array_elements(v_rows) WITH ORDINALITY AS queue(entry, position)
  );
END;
$function$;

REVOKE ALL ON FUNCTION api.resolve_fieldops_hold_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.resolve_fieldops_hold_v1(TEXT, JSONB) TO authenticated, service_role;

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
  v_claims JSONB := auth.jwt();
  v_action TEXT := lower(btrim(COALESCE(p_action, '')));
  v_note TEXT := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_existing UUID;
  v_replay_matches BOOLEAN;
  v_decision_id UUID;
  v_hold public.shipment_holds%ROWTYPE;
  v_hold_status TEXT;
  v_resolved_at TIMESTAMPTZ;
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

  IF public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (
       v_claims ? 'organization_id'
       AND (
         jsonb_typeof(v_claims->'organization_id') IS DISTINCT FROM 'string'
         OR lower(v_claims->>'organization_id') IS DISTINCT FROM v_org::text
       )
     ) THEN
    RAISE EXCEPTION 'submit_fieldops_hold_decision_v1 requires tenant organization scope'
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

  SELECT hold.*
    INTO v_hold
    FROM public.shipment_holds hold
   WHERE hold.id = p_hold_id
     AND hold.organization_id = v_org
     AND hold.id IN (SELECT public.fieldops_hold_ids_in_decision_scope_v1(ARRAY[p_hold_id]))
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

  PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':fieldops_hold_decision:' || p_idempotency_key::text, 0));
  SELECT d.id,
         d.resource_type = 'hold_queue_item' AND d.resource_id = v_hold.id
           AND d.decision_outcome = v_action
           AND d.decision_inputs->>'actor_user_id' = v_user_id::text
           AND (d.decision_inputs->>'note') IS NOT DISTINCT FROM v_note
    INTO v_existing, v_replay_matches
    FROM public.decision_log d
   WHERE d.organization_id = v_org
     AND d.decision_category = 'fieldops_hold_decision'
     AND d.correlation_id = p_idempotency_key
   ORDER BY d.timestamp DESC, d.id DESC
   LIMIT 1;
  IF v_existing IS NOT NULL THEN
    IF v_replay_matches IS NOT TRUE THEN
      RAISE EXCEPTION 'submit_fieldops_hold_decision_v1: idempotency key was used for a different request'
        USING ERRCODE = '22023';
    END IF;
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
  v_claims   JSONB := auth.jwt();
  v_bay      TEXT := NULLIF(btrim(COALESCE(p_bay, '')), '');
  v_tracking TEXT := NULLIF(btrim(COALESCE(p_tracking_number, '')), '');
  v_shipment_id UUID;
  v_client_id   UUID;
  v_match_count BIGINT;
  v_branch_ids UUID[];
  v_existing UUID;
  v_replay_matches BOOLEAN;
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
  IF public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (
       v_claims ? 'organization_id'
       AND (
         jsonb_typeof(v_claims->'organization_id') IS DISTINCT FROM 'string'
         OR lower(v_claims->>'organization_id') IS DISTINCT FROM v_org::text
       )
     ) THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1 requires tenant organization scope' USING ERRCODE = '42501';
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

  v_branch_ids := ARRAY(SELECT public.warehouse_manifest_branch_ids_v1('route_execution_manifest.load'));
  IF cardinality(v_branch_ids) = 0 THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1: shipment is unavailable for induction' USING ERRCODE = '42501';
  END IF;

  SELECT s.id, s.client_id, count(*) OVER ()
    INTO v_shipment_id, v_client_id, v_match_count
    FROM public.shipments s
   WHERE s.organization_id = v_org
     AND s.tracking_number = v_tracking
     AND EXISTS (
       SELECT 1
       FROM public.fieldops_current_shipment_route_v1(s.organization_id, s.client_id, s.id) rr
       WHERE rr.branch_id = ANY(v_branch_ids)
     )
   LIMIT 1;

  IF v_match_count IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1: shipment is unavailable for induction' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':fieldops_induction:' || p_idempotency_key::text, 0));
  SELECT d.id,
         d.resource_type = 'shipment' AND d.resource_id = v_shipment_id
           AND d.decision_outcome = 'inducted'
           AND d.decision_inputs @> jsonb_build_object(
             'shipment_id', v_shipment_id, 'client_id', v_client_id, 'actor_user_id', v_user_id, 'tracking_number', v_tracking, 'bay', v_bay
           )
    INTO v_existing, v_replay_matches
    FROM public.decision_log d
   WHERE d.organization_id = v_org
     AND d.decision_category = 'fieldops_induction'
     AND d.correlation_id = p_idempotency_key
   ORDER BY d.timestamp DESC, d.id DESC
   LIMIT 1;
  IF v_existing IS NOT NULL THEN
    IF v_replay_matches IS NOT TRUE THEN
      RAISE EXCEPTION 'induct_fieldops_parcel_v1: idempotency key was used for a different request'
        USING ERRCODE = '22023';
    END IF;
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
