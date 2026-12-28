-- A route run answers an assignment response only inside the caller's organization.
--
-- The lookup is limited to the caller's organization, so a run of another organization gets the same answer as a run
-- that does not exist. Platform accounts and the service role keep the access they have. The rest of the body,
-- the signature and the grants (authenticated and service_role) do not change, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.respond_route_run_assignment_v1(
  p_input JSONB
)
RETURNS TABLE (
  route_run_id UUID,
  route_run_assignment_id UUID,
  assignment_status TEXT,
  assignment_version INT,
  responded_by_user_id UUID,
  acknowledged_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  refused_at TIMESTAMPTZ,
  refusal_reason TEXT,
  response_notes TEXT,
  response_metadata JSONB,
  created BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_input JSONB := COALESCE(p_input, '{}'::jsonb);
  v_claims JSONB := NULL;
  v_role TEXT := NULL;
  v_scope_type TEXT := NULL;
  v_scope_id UUID := NULL;
  v_actor_user_id UUID := NULL;
  v_actor_system TEXT := COALESCE(NULLIF(btrim(COALESCE(v_input->>'actor_system', '')), ''), 'route_assignment_ui');
  v_action_key TEXT := lower(NULLIF(btrim(COALESCE(v_input->>'action_key', '')), ''));
  v_response_status TEXT := lower(NULLIF(btrim(COALESCE(v_input->>'response_status', '')), ''));
  v_route_run_id UUID := NULL;
  v_idempotency_key TEXT := NULLIF(btrim(COALESCE(v_input->>'idempotency_key', '')), '');
  v_response_notes TEXT := NULLIF(btrim(COALESCE(v_input->>'response_notes', '')), '');
  v_refusal_reason TEXT := NULLIF(btrim(COALESCE(v_input->>'refusal_reason', '')), '');
  v_requested_response_metadata JSONB := COALESCE(v_input->'response_metadata', '{}'::jsonb);
  v_route_run public.route_runs%ROWTYPE;
  v_assignment public.route_run_assignments%ROWTYPE;
  v_existing_event public.route_run_assignment_events%ROWTYPE;
  v_current_response_status TEXT := NULL;
  v_next_assignment_status TEXT := NULL;
  v_next_version INT := NULL;
  v_event_type TEXT := NULL;
  v_decision_id UUID := NULL;
  v_resolved_response_metadata JSONB := '{}'::jsonb;
  v_route_assignment_payload JSONB := '{}'::jsonb;
  v_prev_actor_system TEXT := COALESCE(current_setting('app.actor_system', true), '');
  v_prev_claims TEXT := COALESCE(current_setting('request.jwt.claims', true), '');
  v_prev_role TEXT := COALESCE(current_setting('request.jwt.claim.role', true), '');
  v_prev_sub TEXT := COALESCE(current_setting('request.jwt.claim.sub', true), '');
  v_is_service BOOLEAN := FALSE;
  v_can_write BOOLEAN := FALSE;
  v_is_self_driver BOOLEAN := FALSE;
BEGIN
  IF jsonb_typeof(v_input) <> 'object' THEN
    RAISE EXCEPTION 'respond_route_run_assignment_v1 expects JSON object input'
      USING ERRCODE = '23514';
  END IF;

  IF v_response_status = '' THEN
    CASE v_action_key
      WHEN 'route_runs.acknowledge_assignment' THEN
        v_response_status := 'acknowledged';
      WHEN 'route_runs.accept_assignment' THEN
        v_response_status := 'accepted';
      WHEN 'route_runs.refuse_assignment' THEN
        v_response_status := 'refused';
      ELSE
        v_response_status := '';
    END CASE;
  END IF;

  IF v_response_status NOT IN ('acknowledged', 'accepted', 'refused') THEN
    RAISE EXCEPTION 'respond_route_run_assignment_v1 invalid response status %', COALESCE(v_response_status, '')
      USING ERRCODE = '23514';
  END IF;

  BEGIN
    v_claims := current_setting('request.jwt.claims', true)::jsonb;
  EXCEPTION
    WHEN others THEN
      v_claims := NULL;
  END;

  v_role := NULLIF(btrim(COALESCE(v_claims->>'role', '')), '');
  v_is_service := COALESCE(v_role = 'service_role', FALSE);
  v_scope_type := COALESCE(public.current_user_scope_type(), 'global');
  v_scope_id := public.current_user_scope_id();

  BEGIN
    v_route_run_id := NULLIF(v_input->>'route_run_id', '')::uuid;
  EXCEPTION
    WHEN others THEN
      v_route_run_id := NULL;
  END;

  BEGIN
    v_actor_user_id := auth.uid();
  EXCEPTION
    WHEN others THEN
      v_actor_user_id := NULL;
  END;

  IF v_route_run_id IS NULL THEN
    RAISE EXCEPTION 'respond_route_run_assignment_v1 requires route_run_id'
      USING ERRCODE = '23514';
  END IF;

  IF NOT v_is_service AND auth.uid() IS NULL THEN
    RAISE EXCEPTION 'respond_route_run_assignment_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  SELECT rr.*
    INTO v_route_run
    FROM public.route_runs rr
   WHERE rr.id = v_route_run_id
     AND (
       v_is_service
       OR public.is_platform_user()
       OR rr.organization_id = public.current_user_org_id()
     )
   FOR UPDATE;

  IF v_route_run.id IS NULL THEN
    RAISE EXCEPTION 'respond_route_run_assignment_v1 route_run % not found', v_route_run_id
      USING ERRCODE = '23503';
  END IF;

  SELECT rra.*
    INTO v_assignment
    FROM public.route_run_assignments rra
   WHERE rra.route_run_id = v_route_run_id
   FOR UPDATE;

  IF v_assignment.id IS NULL THEN
    RAISE EXCEPTION 'respond_route_run_assignment_v1 route_run % has no assignment to respond to', v_route_run_id
      USING ERRCODE = '23503';
  END IF;

  v_can_write := public.user_has_resource_capability_v1('routes', 'write', v_scope_type, v_scope_id);
  v_is_self_driver := v_actor_user_id IS NOT NULL
    AND v_assignment.driver_user_id IS NOT NULL
    AND v_assignment.driver_user_id = v_actor_user_id;

  IF NOT v_is_service AND NOT v_can_write AND NOT v_is_self_driver THEN
    RAISE EXCEPTION 'respond_route_run_assignment_v1 requires routes.write capability or assignment ownership'
      USING ERRCODE = '42501';
  END IF;

  IF v_response_status = 'accepted' AND v_assignment.assignment_status = 'assigned' THEN
    RAISE EXCEPTION 'respond_route_run_assignment_v1 requires acknowledgement before acceptance'
      USING ERRCODE = '23514';
  END IF;

  IF v_response_status = 'refused' AND btrim(COALESCE(v_refusal_reason, '')) = '' THEN
    RAISE EXCEPTION 'respond_route_run_assignment_v1 requires refusal_reason for refusal'
      USING ERRCODE = '23514';
  END IF;

  IF v_assignment.assignment_status = v_response_status THEN
    route_run_id := v_route_run_id;
    route_run_assignment_id := v_assignment.id;
    assignment_status := v_assignment.assignment_status;
    assignment_version := v_assignment.assignment_version;
    responded_by_user_id := v_assignment.responded_by_user_id;
    acknowledged_at := v_assignment.acknowledged_at;
    accepted_at := v_assignment.accepted_at;
    refused_at := v_assignment.refused_at;
    refusal_reason := v_assignment.refusal_reason;
    response_notes := v_assignment.response_notes;
    response_metadata := v_assignment.response_metadata;
    created := FALSE;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_idempotency_key IS NOT NULL THEN
    SELECT *
      INTO v_existing_event
      FROM public.route_run_assignment_events ev
     WHERE ev.route_run_id = v_route_run_id
       AND ev.idempotency_key = v_idempotency_key
     LIMIT 1;

    IF v_existing_event.id IS NOT NULL THEN
      route_run_id := v_route_run_id;
      route_run_assignment_id := v_assignment.id;
      assignment_status := v_assignment.assignment_status;
      assignment_version := v_assignment.assignment_version;
      responded_by_user_id := v_assignment.responded_by_user_id;
      acknowledged_at := v_assignment.acknowledged_at;
      accepted_at := v_assignment.accepted_at;
      refused_at := v_assignment.refused_at;
      refusal_reason := v_assignment.refusal_reason;
      response_notes := v_assignment.response_notes;
      response_metadata := v_assignment.response_metadata;
      created := FALSE;
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;

  v_current_response_status := v_assignment.assignment_status;
  v_next_assignment_status := v_response_status;
  v_next_version := COALESCE(v_assignment.assignment_version, 0) + 1;

  IF v_current_response_status = 'acknowledged' AND v_next_assignment_status = 'accepted' THEN
    NULL;
  ELSIF v_current_response_status = 'assigned' AND v_next_assignment_status IN ('acknowledged', 'refused') THEN
    NULL;
  ELSIF v_current_response_status = 'acknowledged' AND v_next_assignment_status = 'refused' THEN
    NULL;
  ELSE
    RAISE EXCEPTION 'respond_route_run_assignment_v1 cannot transition % to %', v_current_response_status, v_next_assignment_status
      USING ERRCODE = '23514';
  END IF;

  v_resolved_response_metadata :=
    jsonb_strip_nulls(
      COALESCE(v_requested_response_metadata, '{}'::jsonb)
      || jsonb_build_object(
        'action_key', v_action_key,
        'response_status', v_next_assignment_status,
        'route_run_id', v_route_run_id,
        'route_run_assignment_id', v_assignment.id,
        'selection_id', v_route_run_id::text,
        'idempotency_key', v_idempotency_key,
        'actor_user_id', v_actor_user_id,
        'actor_system', v_actor_system,
        'response_notes', v_response_notes,
        'refusal_reason', v_refusal_reason,
        'recorded_at', now()
      )
    );
  IF v_next_assignment_status = 'acknowledged' THEN
    v_event_type := 'acknowledged';
  ELSIF v_next_assignment_status = 'accepted' THEN
    v_event_type := 'accepted';
  ELSE
    v_event_type := 'refused';
  END IF;

  UPDATE public.route_run_assignments rra
     SET assignment_status = v_next_assignment_status,
         assignment_version = v_next_version,
         responded_by_user_id = v_actor_user_id,
         acknowledged_at = CASE
           WHEN v_next_assignment_status IN ('acknowledged', 'accepted') THEN COALESCE(v_assignment.acknowledged_at, now())
           ELSE v_assignment.acknowledged_at
         END,
         accepted_at = CASE
           WHEN v_next_assignment_status = 'accepted' THEN COALESCE(v_assignment.accepted_at, now())
           ELSE NULL
         END,
         refused_at = CASE
           WHEN v_next_assignment_status = 'refused' THEN COALESCE(v_assignment.refused_at, now())
           ELSE NULL
         END,
         refusal_reason = CASE
           WHEN v_next_assignment_status = 'refused' THEN v_refusal_reason
           ELSE NULL
         END,
         response_notes = v_response_notes,
         response_metadata = v_resolved_response_metadata
   WHERE rra.route_run_id = v_route_run_id
   RETURNING *
    INTO v_assignment;

  v_route_assignment_payload := jsonb_strip_nulls(
    jsonb_build_object(
      'route_run_assignment_id', v_assignment.id,
      'assignment_status', v_assignment.assignment_status,
      'assignment_version', v_assignment.assignment_version,
      'assignment_mode', v_assignment.assignment_mode,
      'driver_user_id', v_assignment.driver_user_id,
      'vehicle_id', v_assignment.vehicle_id,
      'partner', v_assignment.partner,
      'assigned_by_user_id', v_assignment.assigned_by_user_id,
      'assigned_at', v_assignment.assigned_at,
      'responded_by_user_id', v_assignment.responded_by_user_id,
      'acknowledged_at', v_assignment.acknowledged_at,
      'accepted_at', v_assignment.accepted_at,
      'refused_at', v_assignment.refused_at,
      'refusal_reason', v_assignment.refusal_reason,
      'response_notes', v_assignment.response_notes,
      'response_metadata', NULLIF(v_assignment.response_metadata, '{}'::jsonb)
    )
  );

  UPDATE public.route_runs rr
     SET metadata = jsonb_set(COALESCE(rr.metadata, '{}'::jsonb), '{route_assignment}', v_route_assignment_payload, true)
   WHERE rr.id = v_route_run_id;

  UPDATE public.shipments s
     SET metadata = jsonb_set(COALESCE(s.metadata, '{}'::jsonb), '{route_assignment}', v_route_assignment_payload, true)
    FROM public.route_stops rs
   WHERE rs.route_run_id = v_route_run_id
     AND s.id = rs.shipment_id
     AND s.client_id = rs.client_id;

  INSERT INTO public.route_run_assignment_events (
    organization_id,
    route_run_assignment_id,
    route_run_id,
    assignment_version,
    event_type,
    from_status,
    to_status,
    assignment_mode,
    driver_user_id,
    vehicle_id,
    partner,
    actor_user_id,
    actor_system,
    notes,
    payload,
    idempotency_key,
    decision_log_id
  )
  VALUES (
    v_assignment.organization_id,
    v_assignment.id,
    v_route_run_id,
    v_assignment.assignment_version,
    v_event_type,
    v_current_response_status,
    v_assignment.assignment_status,
    v_assignment.assignment_mode,
    v_assignment.driver_user_id,
    v_assignment.vehicle_id,
    v_assignment.partner,
    v_actor_user_id,
    v_actor_system,
    COALESCE(v_response_notes, v_refusal_reason),
    jsonb_strip_nulls(
      jsonb_build_object(
        'response_status', v_assignment.assignment_status,
        'response_notes', v_response_notes,
        'refusal_reason', v_refusal_reason,
        'response_metadata', NULLIF(v_assignment.response_metadata, '{}'::jsonb),
        'route_run_assignment_id', v_assignment.id,
        'route_run_id', v_route_run_id,
        'recorded_at', now()
      )
    ),
    v_idempotency_key,
    v_decision_id
  );

  route_run_id := v_route_run_id;
  route_run_assignment_id := v_assignment.id;
  assignment_status := v_assignment.assignment_status;
  assignment_version := v_assignment.assignment_version;
  responded_by_user_id := v_assignment.responded_by_user_id;
  acknowledged_at := v_assignment.acknowledged_at;
  accepted_at := v_assignment.accepted_at;
  refused_at := v_assignment.refused_at;
  refusal_reason := v_assignment.refusal_reason;
  response_notes := v_assignment.response_notes;
  response_metadata := v_assignment.response_metadata;
  created := TRUE;

  RETURN NEXT;
END;
$function$;

REVOKE ALL ON FUNCTION public.respond_route_run_assignment_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.respond_route_run_assignment_v1(JSONB) TO authenticated, service_role;

COMMIT;
