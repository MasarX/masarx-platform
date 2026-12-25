-- FieldOps writes follow the access rules their screens already read.
-- Stop actions use the allowed_actions of the stop readback, hold decisions use
-- hold.write, and inductions use the loader rule. A replayed idempotency key
-- still returns its stored result first, so queued offline writes settle.
-- Signatures and return shapes do not change.

CREATE FUNCTION public.fieldops_stop_action_allowed_v1(p_stop_id UUID, p_action TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $$
  -- With no role named, the readback covers only the run's driver and routes.write.
  SELECT COALESCE(
    workflow_handlers.route_stop_state_readback_v1(p_stop_id, FALSE)->'allowed_actions' ? p_action,
    FALSE
  );
$$;

CREATE FUNCTION public.fieldops_can_write_holds_v1(p_organization_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $$
  -- hold.write comes from an RBAC role (loaders) or from the access policy.
  SELECT public.current_user_scope_type() IS NOT DISTINCT FROM 'tenant'
    AND public.current_user_org_id() IS NOT DISTINCT FROM p_organization_id
    AND (
      public.user_has_permission_v1('hold.write', p_organization_id)
      OR public.user_has_capability_v1('hold.write', 'tenant', p_organization_id)
    );
$$;

CREATE FUNCTION public.fieldops_parcel_hold_allowed_v1(p_parcel_id UUID, p_organization_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $$
  -- A parcel id is a box id, or the shipment id when the shipment has no boxes.
  WITH parcel AS (
    SELECT b.shipment_id FROM public.shipment_boxes b
     WHERE b.id = p_parcel_id AND b.organization_id = p_organization_id
    UNION
    SELECT s.id FROM public.shipments s
     WHERE s.id = p_parcel_id AND s.organization_id = p_organization_id
  )
  SELECT EXISTS (SELECT 1 FROM parcel)
    AND (
      public.fieldops_can_write_holds_v1(p_organization_id)
      OR EXISTS (
        SELECT 1 FROM parcel
        JOIN public.route_stops rs
          ON rs.shipment_id = parcel.shipment_id AND rs.organization_id = p_organization_id
        WHERE public.fieldops_stop_action_allowed_v1(rs.id, 'flag_damage_hold')
      )
    );
$$;

-- Internal helpers: only the SECURITY DEFINER writes below call them.
REVOKE ALL ON FUNCTION public.fieldops_stop_action_allowed_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fieldops_can_write_holds_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fieldops_parcel_hold_allowed_v1(UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.submit_fieldops_reschedule_v1(p_stop_id uuid, p_window_start timestamp with time zone, p_window_end timestamp with time zone, p_note text, p_idempotency_key uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id     UUID := auth.uid();
  v_org         UUID;
  v_note        TEXT := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_existing    UUID;
  v_decision_id UUID;
  v_stop        public.route_stops%ROWTYPE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_reschedule_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_reschedule_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_reschedule_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF p_stop_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_reschedule_v1 requires stop_id' USING ERRCODE = '22023';
  END IF;
  IF p_window_start IS NULL OR p_window_end IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_reschedule_v1 requires window_start and window_end' USING ERRCODE = '22023';
  END IF;
  IF p_window_end <= p_window_start THEN
    RAISE EXCEPTION 'submit_fieldops_reschedule_v1: window_end must be after window_start' USING ERRCODE = '22023';
  END IF;

  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_reschedule', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'stop_id', p_stop_id
    );
  END IF;

  -- Lock the stop before checking it, so a reassignment cannot land in between.
  SELECT * INTO v_stop FROM public.route_stops WHERE id = p_stop_id AND organization_id = v_org FOR UPDATE;
  IF NOT FOUND OR NOT public.fieldops_stop_action_allowed_v1(p_stop_id, 'reschedule_stop') THEN
    RAISE EXCEPTION 'submit_fieldops_reschedule_v1: stop % is not available to the caller', p_stop_id USING ERRCODE = '42501';
  END IF;
  UPDATE public.route_stops
     SET planned_window_start_at = p_window_start,
         planned_window_end_at   = p_window_end,
         updated_at              = now()
   WHERE id = v_stop.id;

  v_decision_id := public.log_decision(
    p_organization_id     := v_org,
    p_decision_category   := 'fieldops_reschedule',
    p_resource_type       := 'route_stop',
    p_resource_id         := p_stop_id,
    p_decision_point      := 'reschedule_stop',
    p_decision_outcome    := 'rescheduled',
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id      := p_idempotency_key,
    p_decision_inputs     := jsonb_strip_nulls(jsonb_build_object(
                               'stop_id',       p_stop_id,
                               'window_start',  p_window_start,
                               'window_end',    p_window_end,
                               'note',          v_note,
                               'stop_found',    TRUE,
                               'actor_user_id', v_user_id
                             )),
    p_decision_reason     := v_note,
    p_settings_resolution_id := NULL
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', 'rescheduled',
    'stop_id', p_stop_id,
    'stop_found', TRUE
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.submit_fieldops_damage_hold_v1(p_parcel_id uuid, p_severity_id text, p_note text, p_photo_path text, p_idempotency_key uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id     UUID := auth.uid();
  v_org         UUID;
  v_severity    TEXT := NULLIF(btrim(COALESCE(p_severity_id, '')), '');
  v_note        TEXT := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_path        TEXT := NULLIF(btrim(COALESCE(p_photo_path, '')), '');
  v_existing    UUID;
  v_decision_id UUID;
  v_hold_id     UUID := gen_random_uuid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_damage_hold_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_damage_hold_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_damage_hold_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF p_parcel_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_damage_hold_v1 requires parcel_id' USING ERRCODE = '22023';
  END IF;
  IF v_severity IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_damage_hold_v1 requires severity_id' USING ERRCODE = '22023';
  END IF;
  IF v_note IS NULL OR length(v_note) < 3 THEN
    RAISE EXCEPTION 'submit_fieldops_damage_hold_v1 requires a note of at least 3 chars' USING ERRCODE = '22023';
  END IF;
  IF v_path IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_damage_hold_v1 requires photo_path' USING ERRCODE = '22023';
  END IF;

  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_damage_hold', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'parcel_id', p_parcel_id
    );
  END IF;

  IF NOT public.fieldops_parcel_hold_allowed_v1(p_parcel_id, v_org) THEN
    RAISE EXCEPTION 'submit_fieldops_damage_hold_v1: parcel % is not available to the caller', p_parcel_id USING ERRCODE = '42501';
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id     := v_org,
    p_decision_category   := 'fieldops_damage_hold',
    p_resource_type       := 'shipment_hold',
    p_resource_id         := v_hold_id,
    p_decision_point      := 'flag_damage_hold',
    p_decision_outcome    := 'open',
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id      := p_idempotency_key,
    p_decision_inputs     := jsonb_strip_nulls(jsonb_build_object(
                               'parcel_id',     p_parcel_id,
                               'severity_id',   v_severity,
                               'note',          v_note,
                               'photo_path',    v_path,
                               'actor_user_id', v_user_id
                             )),
    p_decision_reason     := v_note,
    p_settings_resolution_id := NULL
  );

  INSERT INTO public.shipment_holds (
    id, organization_id, parcel_id, reported_by_user_id, severity_id,
    status, note, photo_storage_path, decision_log_id, metadata
  ) VALUES (
    v_hold_id, v_org, p_parcel_id, v_user_id, v_severity,
    'open', v_note, v_path, v_decision_id,
    jsonb_build_object('correlation_id', p_idempotency_key)
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', 'open',
    'hold_id', v_hold_id,
    'parcel_id', p_parcel_id
  );
END;
$function$;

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
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_hold_decision_v1 requires organization context'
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

  IF NOT public.fieldops_can_write_holds_v1(v_org) THEN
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

CREATE OR REPLACE FUNCTION public.submit_fieldops_incident_v1(p_type_id text, p_stop_id uuid, p_severity text, p_statement text, p_photo_path text, p_idempotency_key uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id     UUID := auth.uid();
  v_org         UUID;
  v_type        TEXT := NULLIF(btrim(COALESCE(p_type_id, '')), '');
  v_severity    TEXT := lower(btrim(COALESCE(p_severity, '')));
  v_statement   TEXT := NULLIF(btrim(COALESCE(p_statement, '')), '');
  v_path        TEXT := NULLIF(btrim(COALESCE(p_photo_path, '')), '');
  v_existing    UUID;
  v_decision_id UUID;
  v_incident_id UUID := gen_random_uuid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_incident_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_incident_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_incident_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF v_type IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_incident_v1 requires type_id' USING ERRCODE = '22023';
  END IF;
  IF v_severity NOT IN ('high', 'med', 'low') THEN
    RAISE EXCEPTION 'submit_fieldops_incident_v1: invalid severity %', p_severity USING ERRCODE = '22023';
  END IF;

  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_incident', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'type_id', v_type
    );
  END IF;

  IF public.current_user_scope_type() IS DISTINCT FROM 'tenant' THEN
    RAISE EXCEPTION 'submit_fieldops_incident_v1 requires tenant access' USING ERRCODE = '42501';
  END IF;
  -- The report belongs to its author, so it stays valid after a reassignment.
  -- It may only name a stop of the same tenant.
  IF p_stop_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.route_stops rs WHERE rs.id = p_stop_id AND rs.organization_id = v_org
  ) THEN
    RAISE EXCEPTION 'submit_fieldops_incident_v1: stop % is not available to the caller', p_stop_id USING ERRCODE = '42501';
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id     := v_org,
    p_decision_category   := 'fieldops_incident',
    p_resource_type       := 'fieldops_v2_incident',
    p_resource_id         := v_incident_id,
    p_decision_point      := 'submit_incident',
    p_decision_outcome    := v_severity,
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id      := p_idempotency_key,
    p_decision_inputs     := jsonb_strip_nulls(jsonb_build_object(
                               'type_id',       v_type,
                               'severity',      v_severity,
                               'stop_id',       p_stop_id,
                               'statement',     v_statement,
                               'photo_path',    v_path,
                               'actor_user_id', v_user_id
                             )),
    p_decision_reason     := v_statement,
    p_settings_resolution_id := NULL
  );

  INSERT INTO public.fieldops_v2_incidents (
    id, organization_id, reported_by_user_id, stop_id, type_id, severity,
    statement, photo_storage_path, decision_log_id, metadata
  ) VALUES (
    v_incident_id, v_org, v_user_id, p_stop_id, v_type, v_severity,
    v_statement, v_path, v_decision_id,
    jsonb_build_object('correlation_id', p_idempotency_key)
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', v_severity,
    'incident_id', v_incident_id,
    'type_id', v_type
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.induct_fieldops_parcel_v1(p_bay text, p_tracking_number text, p_idempotency_key uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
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
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF v_bay IS NULL THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1 requires bay' USING ERRCODE = '22023';
  END IF;
  IF v_tracking IS NULL THEN
    RAISE EXCEPTION 'induct_fieldops_parcel_v1 requires tracking_number' USING ERRCODE = '22023';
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

  -- Same rule as the loader home: the active role is a held loader role with tasks.read.
  PERFORM public.fieldops_route_read_role_v1('loader', v_org, 'tasks');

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
$function$;

REVOKE ALL ON FUNCTION public.submit_fieldops_reschedule_v1(UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_reschedule_v1(UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, UUID) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.submit_fieldops_damage_hold_v1(UUID, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_damage_hold_v1(UUID, TEXT, TEXT, TEXT, UUID) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.submit_fieldops_hold_decision_v1(UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_hold_decision_v1(UUID, TEXT, TEXT, UUID) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.submit_fieldops_incident_v1(TEXT, UUID, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_incident_v1(TEXT, UUID, TEXT, TEXT, TEXT, UUID) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.induct_fieldops_parcel_v1(TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.induct_fieldops_parcel_v1(TEXT, TEXT, UUID) TO authenticated, service_role;

COMMENT ON FUNCTION public.submit_fieldops_reschedule_v1(UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, UUID) IS
  'Mobile V2 stop-reschedule write. Allowed when the stop readback offers reschedule_stop to the caller. Idempotent on p_idempotency_key.';
