-- Hold decisions and parcel induction answer one organization, person and request.
--
-- Access rules stay as set by 20261225020000_fieldops_write_access_rules_v1.sql
-- (a hold decision needs hold.write) and 20261225081000_fieldops_hub_loader_v1.sql
-- (inducting needs tasks.complete with the loading permission or routes.write).
-- This migration adds to them:
--   an organization claim that differs from the caller's organization is refused;
--   a hold decision key runs one request at a time and answers only the person,
--     hold, action and note it was first used for;
--   each row of the hold queue says whether the caller may decide it.
-- Signatures and existing answers do not change, so the prior release keeps working.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- The screen offers actions only where the decision write would accept them.
CREATE OR REPLACE FUNCTION api.resolve_fieldops_hold_v1(
  p_active_role TEXT DEFAULT 'loader',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT COALESCE(jsonb_agg(
    queue.entry || jsonb_build_object('can_decide', access.can_decide) ORDER BY queue.position
  ), '[]'::jsonb)
  FROM jsonb_array_elements(public.resolve_fieldops_hold_v1(p_active_role, p_context))
         WITH ORDINALITY AS queue(entry, position)
  CROSS JOIN (
    SELECT COALESCE(public.fieldops_hold_access_v1('hold.write', public.current_user_org_id()), FALSE) AS can_decide
  ) access;
$function$;

REVOKE ALL ON FUNCTION api.resolve_fieldops_hold_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.resolve_fieldops_hold_v1(TEXT, JSONB) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.submit_fieldops_hold_decision_v1(p_hold_id uuid, p_action text, p_note text, p_idempotency_key uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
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
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_hold_decision_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (auth.jwt() ? 'organization_id'
         AND lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text) THEN
    RAISE EXCEPTION 'submit_fieldops_hold_decision_v1 requires organization context' USING ERRCODE = '42501';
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

  SELECT *
    INTO v_hold
    FROM public.shipment_holds
   WHERE id = p_hold_id
     AND organization_id = v_org
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'submit_fieldops_hold_decision_v1: hold is not visible for this organization'
      USING ERRCODE = '42501';
  END IF;

  v_hold_status := CASE v_action
    WHEN 'reinduct' THEN 'resolved'
    WHEN 'escalate' THEN 'escalated'
    ELSE 'discarded'
  END;

  -- Serialize retries of the same receipt within this tenant and action.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    concat_ws(':', 'fieldops_hold_decision', v_org, p_idempotency_key), 0
  ));
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_hold_decision', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.decision_log d
      WHERE d.organization_id = v_org AND d.id = v_existing
        AND d.decision_inputs->>'actor_user_id' = v_user_id::text
        AND d.resource_type = 'hold_queue_item' AND d.resource_id = v_hold.id
        AND d.decision_outcome = v_action
        AND d.decision_inputs->>'note' IS NOT DISTINCT FROM v_note
    ) THEN
      RAISE EXCEPTION 'submit_fieldops_hold_decision_v1: request key does not match this action' USING ERRCODE = '22023';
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

  IF NOT public.fieldops_hold_access_v1('hold.write', v_org) THEN
    RAISE EXCEPTION 'submit_fieldops_hold_decision_v1 requires hold.write' USING ERRCODE = '42501';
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
$function$;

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
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (auth.jwt() ? 'organization_id'
         AND lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text) THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF NOT public.user_has_permission_v1('tasks.complete', v_org)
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

REVOKE ALL ON FUNCTION public.induct_fieldops_parcel_v1(TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.induct_fieldops_parcel_v1(TEXT, TEXT, UUID) TO authenticated, service_role;

COMMIT;
