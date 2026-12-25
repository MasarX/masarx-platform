-- Only the people who run a trip may move it to its next stage.
--
-- advance_fieldops_trip_stage_v1 checked the tenant alone, so any user of the
-- tenant, client users included, could advance any trip. It now needs a tenant
-- user with tasks.complete who is the trip's assigned driver (with routes.read)
-- or holds routes.write, the rule route departure already uses. A request key
-- answers only the person, trip and stage it was first used for, and a canceled
-- trip no longer advances.
--
-- The hub receives a trip through receive_fieldops_inbound_trip_v1, which has its
-- own warehouse check and does not call this function.
--
-- Rollback safety: same signature and answer, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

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
AS $$
DECLARE
  v_user_id  UUID := auth.uid();
  v_org      UUID;
  v_next     TEXT := lower(btrim(COALESCE(p_next_stage, '')));
  v_run      public.route_runs%ROWTYPE;
  v_meta     JSONB;
  v_existing UUID;
  v_replay   RECORD;
  v_decision_id UUID;
  v_current   TEXT;
  v_stages    TEXT[] := ARRAY[
    'assigned', 'gate-in', 'loading', 'sealed',
    'in-transit', 'arrived', 'gate-out', 'reconciled'
  ];
  v_cur_idx INT;
  v_next_idx INT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR NOT public.user_has_permission_v1('tasks.complete', v_org) THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires tenant access with tasks.complete' USING ERRCODE = '42501';
  END IF;

  IF p_trip_id IS NULL THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires trip_id' USING ERRCODE = '22023';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF NOT (v_next = ANY (v_stages)) THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1: invalid next_stage %', p_next_stage USING ERRCODE = '22023';
  END IF;

  -- The row lock also keeps a retry behind its original.
  SELECT * INTO v_run FROM public.route_runs WHERE id = p_trip_id AND organization_id = v_org FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1: trip % is not accessible', p_trip_id USING ERRCODE = '42501';
  END IF;

  -- A retry by the same person still gets its answer after the trip changes hands.
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_trip_stage', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    SELECT dl.resource_id, dl.decision_inputs INTO v_replay
      FROM public.decision_log dl WHERE dl.id = v_existing AND dl.organization_id = v_org;
    IF v_replay.resource_id IS DISTINCT FROM p_trip_id
       OR v_replay.decision_inputs->>'actor_user_id' IS DISTINCT FROM v_user_id::text
       OR v_replay.decision_inputs->>'next_stage' IS DISTINCT FROM v_next THEN
      RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 idempotency_key conflict' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'trip_id', p_trip_id
    );
  END IF;

  -- Same rule as ui_confirm_route_run_departure_v1.
  IF NOT public.user_has_permission_v1('routes.write', v_org)
     AND (v_run.driver_user_id IS DISTINCT FROM v_user_id
          OR NOT public.user_has_permission_v1('routes.read', v_org)) THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1 requires the trip''s own driver or routes.write' USING ERRCODE = '42501';
  END IF;
  IF v_run.status IN ('canceled', 'cancelled') THEN
    RAISE EXCEPTION 'advance_fieldops_trip_stage_v1: trip % is canceled', p_trip_id USING ERRCODE = 'P0001';
  END IF;

  v_meta := COALESCE(v_run.metadata, '{}'::jsonb);
  -- Same fallback as resolve_fieldops_trips_v1, so the step the driver sees is
  -- the step this function advances from.
  v_current := CASE
    WHEN NULLIF(btrim(v_meta->>'stage'), '') IS NOT NULL THEN lower(btrim(v_meta->>'stage'))
    WHEN v_run.status = 'in_progress' THEN 'in-transit'
    WHEN v_run.status IN ('completed', 'closed') THEN 'reconciled'
    ELSE 'assigned'
  END;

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
$$;

REVOKE EXECUTE ON FUNCTION public.advance_fieldops_trip_stage_v1(UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.advance_fieldops_trip_stage_v1(UUID, TEXT, TEXT, UUID) TO authenticated, service_role;

COMMIT;
