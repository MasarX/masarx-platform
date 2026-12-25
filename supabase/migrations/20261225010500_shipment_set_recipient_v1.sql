-- Link a recipient to an existing shipment, or replace the one it has.
--
-- Shipments made in the Portal can have no recipient, and nothing could add one afterwards, so the
-- customer could not open tracking and the driver had no contact.
--
-- Follows shipment_amend_cancel_v1: the same access helper, the same "modify" lock from
-- shipment_operation_policy, business errors in the reply, access errors raised as 42501.
--
-- Effective grants: authenticated and service_role on public and api shipment_set_recipient_v1; none for
-- PUBLIC or anon. shipment_recipient_readback_v1 has no application grant.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

-- Internal: the row returned to callers. No application grant.
CREATE OR REPLACE FUNCTION public.shipment_recipient_readback_v1(
  p_shipment public.shipments,
  p_recipient public.recipients
)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT jsonb_build_object(
    'id', p_shipment.id,
    'tracking_number', p_shipment.tracking_number,
    'status', p_shipment.status,
    'client_id', p_shipment.client_id,
    'sender_id', p_shipment.sender_id,
    'recipient_id', p_recipient.id,
    'updated_at', p_shipment.updated_at,
    'recipient', CASE WHEN p_recipient.name IS NULL THEN NULL ELSE jsonb_build_object(
      'id', p_recipient.id,
      'name', p_recipient.name,
      'phone_number', p_recipient.phone_number,
      'email', p_recipient.email,
      'preferred_language', p_recipient.preferred_language
    ) END
  );
$function$;

REVOKE ALL ON FUNCTION public.shipment_recipient_readback_v1(public.shipments, public.recipients)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.shipment_set_recipient_v1(p_input JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, workflow_handlers, extensions, pg_temp
AS $function$
DECLARE
  v_input JSONB := COALESCE(p_input, '{}'::jsonb);
  v_dry_run BOOLEAN := lower(COALESCE(v_input->>'dry_run', 'false')) IN ('true', 't', '1', 'yes', 'on');
  v_surface TEXT := lower(NULLIF(btrim(COALESCE(v_input->>'surface', '')), ''));
  v_system TEXT := CASE
    WHEN v_surface IN ('console', 'portal') THEN format('%s.shipment_set_recipient', v_surface)
    ELSE 'ui.shipment_set_recipient'
  END;
  v_user_id UUID := auth.uid();
  v_scope_type TEXT := public.current_user_scope_type();
  v_shipment_id UUID;
  v_recipient_id UUID;
  v_new JSONB := v_input->'new_recipient';
  v_creating BOOLEAN;
  v_name TEXT;
  v_phone TEXT;
  v_email TEXT;
  v_language TEXT;
  v_reason TEXT := NULLIF(btrim(COALESCE(v_input->>'reason', '')), '');
  v_key TEXT := NULLIF(btrim(COALESCE(v_input->>'idempotency_key', '')), '');
  v_request_hash TEXT;
  v_shipment public.shipments%ROWTYPE;
  v_recipient public.recipients%ROWTYPE;
  v_previous_recipient_id UUID;
  v_existing RECORD;
  v_guard JSONB;
  v_error TEXT;
  v_changed BOOLEAN;
  v_correlation_id UUID := gen_random_uuid();
  v_action_id UUID;
  v_decision_id UUID;
  v_task_ids UUID[];
  v_stops INT := 0;
  v_sessions INT := 0;
  v_claims TEXT;
  v_claim_role TEXT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'shipment_set_recipient_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_shipment_id := NULLIF(v_input->>'shipment_id', '')::uuid;
    v_recipient_id := NULLIF(v_input->>'recipient_id', '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
  END;

  v_creating := v_recipient_id IS NULL;
  -- Exactly one of recipient_id and new_recipient.
  IF v_shipment_id IS NULL
     OR v_creating IS DISTINCT FROM (COALESCE(jsonb_typeof(v_new), 'null') <> 'null')
     OR (v_creating AND jsonb_typeof(v_new) <> 'object') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
  END IF;

  -- Raises 42501 without shipments.write or when the shipment is outside the caller's scope.
  PERFORM 1 FROM public.ui_shipment_mutation_access_v1(v_shipment_id);
  IF v_creating THEN
    PERFORM public.assert_capability_v1('recipients.write');
  END IF;

  IF v_reason IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'reason_required'));
  END IF;
  IF v_key IS NULL AND NOT v_dry_run THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'idempotency_key_required'));
  END IF;

  IF v_creating THEN
    v_name := NULLIF(btrim(COALESCE(v_new->>'name', '')), '');
    v_phone := NULLIF(btrim(COALESCE(v_new->>'phone_number', '')), '');
    v_email := NULLIF(btrim(COALESCE(v_new->>'email', '')), '');
    v_language := NULLIF(btrim(COALESCE(v_new->>'preferred_language', '')), '');
    v_error := CASE
      WHEN v_name IS NULL THEN 'recipient_name_required'
      WHEN v_phone IS NULL THEN 'recipient_phone_required'
      WHEN NOT public.is_e164_phone_number(v_phone) THEN 'recipient_phone_invalid'
      WHEN v_language IS NOT NULL AND NOT public.is_active_lookup_value_v1('language_code', v_language, TRUE)
        THEN 'recipient_language_invalid'
    END;
    IF v_error IS NOT NULL THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', v_error));
    END IF;
  END IF;

  -- One change at a time per shipment, so the replay check and the lock rule read settled rows.
  SELECT * INTO STRICT v_shipment
    FROM public.shipments s
   WHERE s.id = v_shipment_id
     FOR UPDATE;
  v_previous_recipient_id := v_shipment.recipient_id;

  v_request_hash := encode(digest(jsonb_build_array(
    v_recipient_id, v_name, v_phone, v_email, v_language, v_reason
  )::text, 'sha256'), 'hex');

  v_guard := public.shipment_operation_guard_state_v1(
    public.resolve_shipment_operation_policy_v1(jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_shipment.organization_id,
      'client_id', v_shipment.client_id,
      'sender_id', v_shipment.sender_id,
      'shipment_id', v_shipment.id
    ))),
    'modify', v_shipment.status, v_shipment.created_at
  );

  IF NOT v_dry_run THEN
    SELECT sa.id, sa.action_data
      INTO v_existing
      FROM public.shipment_actions sa
     WHERE sa.shipment_id = v_shipment.id
       AND sa.client_id = v_shipment.client_id
       AND sa.action_type = 'recipient_update'
       AND sa.action_data->>'idempotency_key' = v_key
     LIMIT 1;

    IF v_existing.id IS NOT NULL THEN
      IF v_existing.action_data->>'request_hash' IS DISTINCT FROM v_request_hash THEN
        RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'idempotency_key_conflict'));
      END IF;
      SELECT * INTO v_recipient
        FROM public.recipients r
       WHERE r.id = v_shipment.recipient_id AND r.client_id = v_shipment.client_id;
      RETURN jsonb_build_object(
        'ok', TRUE, 'dry_run', FALSE, 'already_processed', TRUE, 'changed', FALSE,
        'recipient_created', COALESCE((v_existing.action_data->>'recipient_created')::boolean, FALSE),
        'shipment_action_id', v_existing.id,
        'shipment', public.shipment_recipient_readback_v1(v_shipment, v_recipient),
        'lock_state', v_guard
      );
    END IF;
  END IF;

  IF COALESCE((v_guard->>'allowed')::boolean, FALSE) IS DISTINCT FROM TRUE THEN
    RETURN jsonb_build_object('ok', FALSE,
      'error', jsonb_build_object('code', COALESCE(v_guard->>'reason', 'shipment_mutation_blocked')),
      'lock_state', v_guard);
  END IF;

  IF v_creating THEN
    SELECT * INTO v_recipient
      FROM public.recipients r
     WHERE r.client_id = v_shipment.client_id
       AND r.phone_number_normalized = public.normalize_phone_number(v_phone);
  ELSE
    SELECT * INTO v_recipient
      FROM public.recipients r
     WHERE r.id = v_recipient_id
       AND r.client_id = v_shipment.client_id
       AND r.organization_id = v_shipment.organization_id;
  END IF;

  -- The recipients read rule: a sender only sees recipients of its own shipments.
  IF v_recipient.id IS NOT NULL
     AND NOT (
       public.user_has_resource_capability_v1('recipients', 'read')
       AND (v_scope_type IS DISTINCT FROM 'sender' OR EXISTS (
         SELECT 1 FROM public.shipments s
          WHERE s.sender_id = public.current_user_sender_id()
            AND s.client_id = v_recipient.client_id
            AND s.recipient_id = v_recipient.id
       ))
     ) THEN
    v_recipient.id := NULL;
    v_error := 'hidden';
  END IF;

  IF v_creating AND (v_recipient.id IS NOT NULL OR v_error IS NOT NULL) THEN
    RETURN jsonb_build_object('ok', FALSE,
      'error', jsonb_strip_nulls(jsonb_build_object(
        'code', 'recipient_phone_exists', 'recipient_id', v_recipient.id
      )),
      'lock_state', v_guard);
  ELSIF NOT v_creating AND v_recipient.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE,
      'error', jsonb_build_object('code', 'recipient_not_found'), 'lock_state', v_guard);
  END IF;

  v_changed := v_creating OR v_recipient.id IS DISTINCT FROM v_previous_recipient_id;

  IF v_dry_run THEN
    IF v_creating THEN
      v_recipient.name := v_name;
      v_recipient.phone_number := v_phone;
      v_recipient.email := v_email;
      v_recipient.preferred_language := v_language;
    END IF;
    RETURN jsonb_build_object(
      'ok', TRUE, 'dry_run', TRUE, 'already_processed', FALSE, 'changed', v_changed,
      'recipient_created', v_creating,
      'shipment', public.shipment_recipient_readback_v1(v_shipment, v_recipient),
      'lock_state', v_guard
    );
  END IF;

  IF v_creating THEN
    BEGIN
      v_recipient_id := (public.recipient_create_v1(jsonb_strip_nulls(jsonb_build_object(
        'client_id', v_shipment.client_id,
        'name', v_name,
        'phone_number', v_phone,
        'email', v_email,
        'preferred_language', v_language
      )))->>'recipient_id')::uuid;
    EXCEPTION WHEN unique_violation THEN
      RETURN jsonb_build_object('ok', FALSE,
        'error', jsonb_build_object('code', 'recipient_phone_exists'), 'lock_state', v_guard);
    END;
    SELECT * INTO STRICT v_recipient FROM public.recipients r WHERE r.id = v_recipient_id;
  END IF;

  IF v_changed THEN
    UPDATE public.shipments s
       SET recipient_id = v_recipient.id,
           updated_at = workflow_now()
     WHERE s.id = v_shipment.id
       AND s.client_id = v_shipment.client_id
    RETURNING * INTO v_shipment;

    -- Open tracking links were verified with the previous recipient's phone.
    UPDATE public.tracking_sessions ts
       SET status = 'revoked',
           revoked_at = workflow_now()
     WHERE ts.shipment_id = v_shipment.id
       AND ts.client_id = v_shipment.client_id
       AND ts.organization_id = v_shipment.organization_id
       AND ts.status = 'active'
       AND ts.recipient_id IS DISTINCT FROM v_recipient.id;
    GET DIAGNOSTICS v_sessions = ROW_COUNT;

    SELECT array_agg(t.id ORDER BY t.id)
      INTO v_task_ids
      FROM public.route_stops rs
      JOIN public.route_runs rr
        ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
      JOIN public.tasks t
        ON t.organization_id = rs.organization_id
       AND t.resource_type = 'route_stop'
       AND t.resource_id = rs.id
      JOIN public.task_types tt
        ON tt.id = t.task_type_id AND tt.key = 'route_stop_execute'
     WHERE rs.shipment_id = v_shipment.id
       AND rs.client_id = v_shipment.client_id
       AND rs.organization_id = v_shipment.organization_id
       AND COALESCE(rr.status, '') NOT IN ('completed', 'canceled')
       AND COALESCE(t.status, '') NOT IN ('completed', 'canceled');

    IF v_task_ids IS NOT NULL THEN
      -- The task trigger rebuilds the contact copy for callers who can read the run, and strips the
      -- address for everyone else. Raise only the claimed role while it runs, as assign_route_run_v1 does.
      v_claims := COALESCE(current_setting('request.jwt.claims', TRUE), '');
      v_claim_role := COALESCE(current_setting('request.jwt.claim.role', TRUE), '');
      PERFORM set_config('request.jwt.claims',
        (COALESCE(NULLIF(v_claims, '')::jsonb, '{}'::jsonb) || '{"role":"service_role"}'::jsonb)::text, TRUE);
      PERFORM set_config('request.jwt.claim.role', 'service_role', TRUE);
      UPDATE public.tasks t
         SET metadata = t.metadata
       WHERE t.id = ANY (v_task_ids);
      GET DIAGNOSTICS v_stops = ROW_COUNT;
      PERFORM set_config('request.jwt.claims', v_claims, TRUE);
      PERFORM set_config('request.jwt.claim.role', v_claim_role, TRUE);
    END IF;
  END IF;

  -- The insert trigger emits shipment_action.recipient_update.
  v_action_id := workflow_handlers.record_shipment_action_v1(
    p_shipment_id := v_shipment.id,
    p_action_type := 'recipient_update',
    p_action_category := 'administrative',
    p_action_data := jsonb_strip_nulls(jsonb_build_object(
      'idempotency_key', v_key,
      'request_hash', v_request_hash,
      'previous_recipient_id', v_previous_recipient_id,
      'recipient_id', v_recipient.id,
      'recipient_created', v_creating,
      'changed', v_changed,
      'actor_user_id', v_user_id,
      'surface', COALESCE(v_surface, 'ui')
    )),
    p_notes := v_reason,
    p_performed_by_system := v_system
  );
  UPDATE public.shipment_actions sa
     SET performed_by_user_id = v_user_id
   WHERE sa.id = v_action_id;

  v_decision_id := public.log_decision(
    p_organization_id := v_shipment.organization_id,
    p_decision_category := 'recipients.update',
    p_resource_type := 'shipment',
    p_resource_id := v_shipment.id,
    p_decision_point := 'shipment_set_recipient_v1',
    p_decision_outcome := CASE WHEN v_changed THEN 'updated' ELSE 'no_op' END,
    p_performed_by_system := v_system,
    p_correlation_id := v_correlation_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'actor_user_id', v_user_id,
      'client_id', v_shipment.client_id,
      'previous_recipient_id', v_previous_recipient_id,
      'recipient_id', v_recipient.id,
      'recipient_created', v_creating,
      'shipment_action_id', v_action_id,
      'stops_refreshed', v_stops,
      'tracking_sessions_revoked', v_sessions,
      'lock_state', v_guard
    )),
    p_decision_reason := v_reason
  );

  RETURN jsonb_build_object(
    'ok', TRUE, 'dry_run', FALSE, 'already_processed', FALSE, 'changed', v_changed,
    'recipient_created', v_creating,
    'shipment_action_id', v_action_id,
    'decision_id', v_decision_id,
    'correlation_id', v_correlation_id,
    'stops_refreshed', v_stops,
    'tracking_sessions_revoked', v_sessions,
    'shipment', public.shipment_recipient_readback_v1(v_shipment, v_recipient),
    'lock_state', v_guard
  );
END;
$function$;

COMMENT ON FUNCTION public.shipment_set_recipient_v1(JSONB)
  IS 'Link an existing or new same-client recipient to a shipment. Needs shipments.write, plus recipients.write to create one. Uses the modify lock of shipment_operation_policy, refreshes the contact on open route stop tasks, ends tracking sessions verified by the previous recipient, and writes a shipment action, domain event and decision.';

REVOKE ALL ON FUNCTION public.shipment_set_recipient_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.shipment_set_recipient_v1(JSONB) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.shipment_set_recipient_v1(p_input JSONB)
RETURNS JSONB
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.shipment_set_recipient_v1(p_input);
$function$;

COMMENT ON FUNCTION api.shipment_set_recipient_v1(JSONB)
  IS 'api-schema wrapper exposing public.shipment_set_recipient_v1 to browser clients.';

REVOKE ALL ON FUNCTION api.shipment_set_recipient_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.shipment_set_recipient_v1(JSONB) TO authenticated, service_role;

COMMIT;
