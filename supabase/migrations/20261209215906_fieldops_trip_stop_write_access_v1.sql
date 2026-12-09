-- Gate FieldOps trip and stop writes by permission and resource scope.
BEGIN;
SET LOCAL lock_timeout = '30s';

-- A current assignment takes precedence over the route's legacy driver projection.
CREATE FUNCTION public.fieldops_writer_route_is_assigned_v1(p_route public.route_runs)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT COALESCE(CASE WHEN a.id IS NOT NULL THEN
      a.driver_user_id = auth.uid() AND a.assignment_status IN ('assigned', 'acknowledged', 'accepted')
    ELSE
      COALESCE(p_route.driver_user_id::text,
        NULLIF(lower(btrim(p_route.metadata #>> '{route_assignment,driver_user_id}')), '')) = auth.uid()::text
    END, FALSE)
  FROM (VALUES (p_route.id)) AS route(id)
  LEFT JOIN public.route_run_assignments a
    ON a.route_run_id = route.id AND a.organization_id = p_route.organization_id;
$function$;

REVOKE ALL ON FUNCTION public.fieldops_writer_route_is_assigned_v1(public.route_runs)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_writer_route_is_assigned_v1(public.route_runs) TO postgres;


CREATE OR REPLACE FUNCTION public.advance_fieldops_trip_stage_v1(
  p_trip_id UUID,
  p_next_stage TEXT,
  p_seal_no TEXT,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id  UUID := auth.uid();
  v_org      UUID;
  v_next     TEXT := lower(btrim(COALESCE(p_next_stage, '')));
  v_run      public.route_runs%ROWTYPE;
  v_meta     JSONB;
  v_existing UUID;
  v_decision_id UUID;
  v_current   TEXT;
  v_stages    TEXT[] := ARRAY[
    'assigned', 'gate-in', 'loading', 'sealed',
    'in-transit', 'arrived', 'gate-out', 'reconciled'
  ];
  v_can_drive BOOLEAN;
  v_can_manage BOOLEAN;
  v_can_load BOOLEAN;
  v_cur_idx INT;
  v_next_idx INT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (auth.jwt() ? 'organization_id'
         AND lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text) THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires organization context' USING ERRCODE = '42501';
  END IF;

  IF p_trip_id IS NULL THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires trip_id' USING ERRCODE = '22023';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  v_can_drive := COALESCE(public.user_has_permission_v1('tasks.complete', v_org), FALSE);
  v_can_manage := COALESCE(public.user_has_permission_v1('routes.write', v_org), FALSE);
  v_can_load := v_next IN ('loading', 'sealed')
    AND COALESCE(public.user_has_permission_v1('route_execution_manifest.load', v_org), FALSE);
  IF NOT (v_can_drive OR v_can_manage OR v_can_load) THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires stage advancement permission' USING ERRCODE = '42501';
  END IF;

  IF NOT (v_next = ANY (v_stages)) THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1: invalid next_stage %', p_next_stage USING ERRCODE = '22023';
  END IF;

  SELECT rr.* INTO v_run
  FROM public.route_runs rr
  WHERE rr.id = p_trip_id AND rr.organization_id = v_org
    AND (
      (v_can_drive AND public.fieldops_writer_route_is_assigned_v1(rr))
      OR (v_can_manage AND public.route_run_actor_can_read_v1(v_org, rr.id, rr.driver_user_id))
      OR (v_can_load AND rr.branch_id IN (
        SELECT public.warehouse_manifest_branch_ids_v1('route_execution_manifest.load')
      ))
    )
  FOR UPDATE OF rr;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires an in-scope trip' USING ERRCODE = '42501';
  END IF;

  -- Serialize retries of the same receipt within this tenant and action.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    concat_ws(':', 'fieldops_trip_stage', v_org, p_idempotency_key), 0
  ));
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_trip_stage', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.decision_log d
      WHERE d.organization_id = v_org AND d.id = v_existing
        AND d.resource_id = p_trip_id
        AND d.decision_inputs->>'actor_user_id' = v_user_id::text
        AND d.decision_inputs->>'next_stage' = v_next
        AND d.decision_inputs->>'seal_no' IS NOT DISTINCT FROM NULLIF(btrim(p_seal_no), '')
    ) THEN
      RAISE EXCEPTION 'advance_fieldops_trip_stage_v1: request key does not match this action' USING ERRCODE = '42501';
    END IF;
    RETURN jsonb_build_object(
      'decision_log_id', v_existing, 'ok', TRUE, 'state', 'replayed', 'trip_id', p_trip_id
    );
  END IF;

  v_meta := COALESCE(v_run.metadata, '{}'::jsonb);
  v_current := lower(COALESCE(NULLIF(btrim(v_meta->>'stage'), ''), 'assigned'));

  -- Locate stages in the ordered vocabulary.
  v_cur_idx  := array_position(v_stages, v_current);
  v_next_idx := array_position(v_stages, v_next);

  IF v_cur_idx IS NULL THEN
    -- current is unknown vocab; treat as assigned
    v_cur_idx := 1;
  END IF;
  IF v_next_idx IS NULL THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1: invalid next_stage %', p_next_stage USING ERRCODE = '22023';
  END IF;
  -- Only the next legal step is accepted.
  IF v_next_idx <> v_cur_idx + 1 THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1: invalid transition % -> %', v_current, v_next USING ERRCODE = 'P0001';
  END IF;

  v_meta := jsonb_set(v_meta, '{stage}', to_jsonb(v_next), TRUE);
  IF NULLIF(btrim(COALESCE(p_seal_no, '')), '') IS NOT NULL THEN
    v_meta := jsonb_set(v_meta, '{seal_no}', to_jsonb(p_seal_no), TRUE);
  END IF;

  UPDATE public.route_runs
     SET metadata = v_meta,
         updated_at = now()
   WHERE id = v_run.id;

  v_decision_id := public.log_decision(
    p_organization_id     := v_org,
    p_decision_category   := 'fieldops_trip_stage',
    p_resource_type       := 'route_run',
    p_resource_id         := v_run.id,
    p_decision_point      := 'advance_stage',
    p_decision_outcome    := v_next,
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id      := p_idempotency_key,
    p_decision_inputs     := jsonb_strip_nulls(jsonb_build_object(
                               'previous_stage', v_current,
                               'next_stage',     v_next,
                               'seal_no',        NULLIF(btrim(COALESCE(p_seal_no, '')), ''),
                               'actor_user_id',  v_user_id
                             )),
    p_decision_reason     := NULL,
    p_settings_resolution_id := NULL
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', v_next,
    'trip_id', v_run.id
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.advance_fieldops_trip_stage_v1(UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.advance_fieldops_trip_stage_v1(UUID, TEXT, TEXT, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.submit_fieldops_incident_v1(
  p_type_id TEXT,
  p_stop_id UUID,
  p_severity TEXT,
  p_statement TEXT,
  p_photo_path TEXT,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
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
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (auth.jwt() ? 'organization_id'
         AND lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text) THEN
    RAISE EXCEPTION 'submit_fieldops_incident_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF NOT COALESCE(public.user_has_permission_v1('tasks.complete', v_org), FALSE) THEN
    RAISE EXCEPTION 'submit_fieldops_incident_v1 requires tasks.complete permission' USING ERRCODE = '42501';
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

  IF p_stop_id IS NOT NULL THEN
    PERFORM 1
    FROM public.route_stops rs
    JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
    WHERE rs.id = p_stop_id AND rs.organization_id = v_org
      AND (
        public.fieldops_writer_route_is_assigned_v1(rr)
        OR (
          public.user_has_permission_v1('routes.write', v_org)
          AND public.route_run_actor_can_read_v1(v_org, rr.id, rr.driver_user_id)
        )
      )
    FOR SHARE OF rr, rs;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'submit_fieldops_incident_v1 requires an in-scope stop' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF v_path IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.artifacts a
    JOIN storage.objects o ON o.bucket_id = a.storage_bucket AND o.name = a.storage_key
    WHERE a.organization_id = v_org AND a.created_by_user_id = v_user_id
      AND o.owner = v_user_id AND a.storage_bucket = 'fieldops-evidence' AND a.storage_key = v_path
      AND a.metadata->>'surface' = 'mobile_v2_incident' AND a.metadata->>'artifact_kind' = 'photo'
      AND (p_stop_id IS NULL OR a.metadata->>'route_stop_id' IS NULL
           OR a.metadata->>'route_stop_id' = p_stop_id::text)
  ) THEN
    RAISE EXCEPTION 'submit_fieldops_incident_v1 requires caller-owned registered photo' USING ERRCODE = '42501';
  END IF;

  -- Serialize retries of the same receipt within this tenant and action.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    concat_ws(':', 'fieldops_incident', v_org, p_idempotency_key), 0
  ));
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_incident', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.decision_log d
      WHERE d.organization_id = v_org AND d.id = v_existing
        AND d.decision_inputs->>'actor_user_id' = v_user_id::text
        AND d.decision_inputs->>'stop_id' IS NOT DISTINCT FROM p_stop_id::text
        AND d.decision_inputs->>'type_id' = v_type
        AND d.decision_inputs->>'severity' = v_severity
        AND d.decision_inputs->>'statement' IS NOT DISTINCT FROM v_statement
        AND d.decision_inputs->>'photo_path' IS NOT DISTINCT FROM v_path
    ) THEN
      RAISE EXCEPTION 'submit_fieldops_incident_v1: request key does not match this action' USING ERRCODE = '42501';
    END IF;
    RETURN jsonb_build_object(
      'decision_log_id', v_existing, 'ok', TRUE, 'state', 'replayed', 'type_id', v_type
    );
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

REVOKE ALL ON FUNCTION public.submit_fieldops_incident_v1(TEXT, UUID, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_incident_v1(TEXT, UUID, TEXT, TEXT, TEXT, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.submit_fieldops_reschedule_v1(
  p_stop_id UUID,
  p_window_start TIMESTAMPTZ,
  p_window_end TIMESTAMPTZ,
  p_note TEXT,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id     UUID := auth.uid();
  v_org         UUID;
  v_note        TEXT := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_existing    UUID;
  v_decision_id UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_reschedule_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (auth.jwt() ? 'organization_id'
         AND lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text) THEN
    RAISE EXCEPTION 'submit_fieldops_reschedule_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF NOT COALESCE(public.user_has_permission_v1('tasks.complete', v_org), FALSE) THEN
    RAISE EXCEPTION 'submit_fieldops_reschedule_v1 requires tasks.complete permission' USING ERRCODE = '42501';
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

  PERFORM 1
  FROM public.route_stops rs
  JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
  WHERE rs.id = p_stop_id AND rs.organization_id = v_org
    AND public.fieldops_writer_route_is_assigned_v1(rr)
  FOR UPDATE OF rs FOR SHARE OF rr;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'submit_fieldops_reschedule_v1 requires an assigned stop' USING ERRCODE = '42501';
  END IF;

  -- Serialize retries of the same receipt within this tenant and action.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    concat_ws(':', 'fieldops_reschedule', v_org, p_idempotency_key), 0
  ));
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_reschedule', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.decision_log d
      WHERE d.organization_id = v_org AND d.id = v_existing
        AND d.resource_id = p_stop_id
        AND d.decision_inputs->>'actor_user_id' = v_user_id::text
        AND (d.decision_inputs->>'window_start')::timestamptz = p_window_start
        AND (d.decision_inputs->>'window_end')::timestamptz = p_window_end
        AND d.decision_inputs->>'note' IS NOT DISTINCT FROM v_note
    ) THEN
      RAISE EXCEPTION 'submit_fieldops_reschedule_v1: request key does not match this action' USING ERRCODE = '42501';
    END IF;
    RETURN jsonb_build_object(
      'decision_log_id', v_existing, 'ok', TRUE, 'state', 'replayed', 'stop_id', p_stop_id
    );
  END IF;

  IF NOT COALESCE(
    (workflow_handlers.route_stop_state_readback_v1(p_stop_id, FALSE)->'allowed_actions') ? 'reschedule_stop',
    FALSE
  ) THEN
    RAISE EXCEPTION 'submit_fieldops_reschedule_v1 requires a reschedulable stop' USING ERRCODE = '42501';
  END IF;

  UPDATE public.route_stops
     SET planned_window_start_at = p_window_start,
         planned_window_end_at = p_window_end,
         updated_at = now()
   WHERE id = p_stop_id AND organization_id = v_org;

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

COMMENT ON FUNCTION public.submit_fieldops_reschedule_v1(UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, UUID) IS
  'Reschedules an eligible assigned FieldOps stop and records the requested window in the decision log.';

REVOKE ALL ON FUNCTION public.submit_fieldops_reschedule_v1(UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_reschedule_v1(UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.submit_fieldops_damage_hold_v1(
  p_parcel_id UUID,
  p_severity_id TEXT,
  p_note TEXT,
  p_photo_path TEXT,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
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
  v_can_drive   BOOLEAN;
  v_can_hold    BOOLEAN;
  v_stop_id     UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_damage_hold_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (auth.jwt() ? 'organization_id'
         AND lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text) THEN
    RAISE EXCEPTION 'submit_fieldops_damage_hold_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  v_can_drive := COALESCE(public.user_has_permission_v1('tasks.complete', v_org), FALSE);
  v_can_hold := COALESCE(public.user_has_permission_v1('hold.write', v_org), FALSE);
  IF NOT (v_can_drive OR v_can_hold) THEN
    RAISE EXCEPTION 'submit_fieldops_damage_hold_v1 requires tasks.complete or hold.write permission'
      USING ERRCODE = '42501';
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

  -- Resolve either parcel representation to its latest stop before applying route scope.
  WITH parcel AS (
    SELECT s.id AS shipment_id, s.client_id FROM public.shipments s
    WHERE s.id = p_parcel_id AND s.organization_id = v_org
    UNION ALL
    SELECT b.shipment_id, b.client_id FROM public.shipment_boxes b
    WHERE b.id = p_parcel_id AND b.organization_id = v_org
  ), latest AS (
    SELECT rs.id, rs.route_run_id
    FROM parcel p
    JOIN public.route_stops rs ON (rs.organization_id, rs.client_id, rs.shipment_id) = (v_org, p.client_id, p.shipment_id)
    WHERE (SELECT count(*) FROM parcel) = 1
    ORDER BY rs.created_at DESC
    FETCH FIRST 1 ROW WITH TIES
  )
  SELECT rs.id INTO v_stop_id
  FROM latest
  JOIN public.route_runs rr ON rr.id = latest.route_run_id AND rr.organization_id = v_org
  JOIN public.route_stops rs ON rs.id = latest.id AND rs.organization_id = v_org
  WHERE (SELECT count(*) FROM latest) = 1
    AND (
      ((v_can_drive OR v_can_hold) AND public.fieldops_writer_route_is_assigned_v1(rr))
      OR (v_can_hold AND rr.branch_id IN (SELECT public.warehouse_manifest_branch_ids_v1('hold.write')))
    )
  FOR SHARE OF rr, rs;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'submit_fieldops_damage_hold_v1 requires an in-scope parcel' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.artifacts a
    JOIN storage.objects o ON o.bucket_id = a.storage_bucket AND o.name = a.storage_key
    WHERE a.organization_id = v_org AND a.created_by_user_id = v_user_id
      AND o.owner = v_user_id AND a.storage_bucket = 'fieldops-evidence' AND a.storage_key = v_path
      AND a.metadata->>'surface' = 'mobile_v2_damage_hold' AND a.metadata->>'artifact_kind' = 'photo'
      AND a.metadata->>'parcel_id' = p_parcel_id::text
      AND a.metadata->>'route_stop_id' = v_stop_id::text
  ) THEN
    RAISE EXCEPTION 'submit_fieldops_damage_hold_v1 requires caller-owned registered parcel photo' USING ERRCODE = '42501';
  END IF;

  -- Serialize retries of the same receipt within this tenant and action.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    concat_ws(':', 'fieldops_damage_hold', v_org, p_idempotency_key), 0
  ));
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_damage_hold', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.decision_log d
      WHERE d.organization_id = v_org AND d.id = v_existing
        AND d.decision_inputs->>'actor_user_id' = v_user_id::text
        AND d.decision_inputs->>'parcel_id' = p_parcel_id::text
        AND d.decision_inputs->>'severity_id' = v_severity
        AND d.decision_inputs->>'note' = v_note
        AND d.decision_inputs->>'photo_path' = v_path
    ) THEN
      RAISE EXCEPTION 'submit_fieldops_damage_hold_v1: request key does not match this action' USING ERRCODE = '42501';
    END IF;
    RETURN jsonb_build_object(
      'decision_log_id', v_existing, 'ok', TRUE, 'state', 'replayed', 'parcel_id', p_parcel_id
    );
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

REVOKE ALL ON FUNCTION public.submit_fieldops_damage_hold_v1(UUID, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_damage_hold_v1(UUID, TEXT, TEXT, TEXT, UUID) TO authenticated, service_role;

COMMIT;
