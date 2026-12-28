-- A client or sender can no longer ask to change or cancel a shipment whose delivery route is final.
-- Both functions read the shipment-aware guard that staff changes already use; it adds the route freeze to the
-- status and cancellation window. A return stays open, as it does for staff.
-- Both bodies start from 20261226190320_shipment_change_request_cancel_return_v1.sql; only the guard call differs.
-- The prior release keeps working: signatures, grants and answer shapes are unchanged.
BEGIN;
SET LOCAL search_path TO public, workflow_handlers, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- 1) The request.
CREATE OR REPLACE FUNCTION public.shipment_change_request_submit_v1(p_input jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_input JSONB := COALESCE(p_input, '{}'::jsonb);
  v_shipment_id UUID := NULL;
  v_client_request_id UUID := NULL;
  v_request_type TEXT := public.shipment_change_request_kind_v1(v_input->>'request_type');
  v_stops_delivery BOOLEAN := v_request_type IN ('cancel', 'return');
  v_channel TEXT := CASE WHEN public.current_user_scope_type() = 'client' THEN 'portal_client' ELSE 'portal_sender' END;
  v_payload JSONB := CASE
    WHEN jsonb_typeof(v_input->'payload') = 'object' THEN v_input->'payload'
    ELSE '{}'::jsonb
  END;
  v_notes TEXT := NULL;
  v_user_id UUID := auth.uid();
  v_target public.shipments;
  v_context JSONB;
  v_policy JSONB;
  v_operation_policy JSONB;
  v_action_key TEXT;
  v_enabled BOOLEAN;
  v_priority TEXT;
  v_sla_minutes INT;
  v_guard JSONB;
  v_requested_date DATE := NULL;
  v_available_date BOOLEAN := FALSE;
  v_idempotency_key TEXT;
  v_existing RECORD;
  v_case_id UUID;
  v_case_version INT;
  v_before_snapshot JSONB;
  v_requested_snapshot JSONB;
  v_event_payload JSONB;
  v_policy_versions JSONB := '{}'::jsonb;
  v_case_metadata JSONB;
  v_task_result JSONB := '{}'::jsonb;
  v_saved_claims TEXT;
  v_saved_claim_role TEXT;
BEGIN
  BEGIN v_shipment_id := NULLIF(v_input->>'shipment_id', '')::UUID; EXCEPTION WHEN others THEN v_shipment_id := NULL; END;
  BEGIN v_client_request_id := NULLIF(v_input->>'client_request_id', '')::UUID; EXCEPTION WHEN others THEN v_client_request_id := NULL; END;
  v_notes := left(NULLIF(btrim(COALESCE(v_payload->>'notes', '')), ''), 1000);

  -- Deny by default: identity, client or sender scope and capability are checked before any input is used.
  v_target := public.shipment_change_request_target_v1(v_shipment_id);

  IF v_shipment_id IS NULL OR v_client_request_id IS NULL OR v_request_type IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
  END IF;

  -- Missing, other sender, other client and other tenant all return the same answer.
  IF v_target.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_found'));
  END IF;

  -- A reviewer decides a cancellation or return from the reason, so it is required.
  IF v_stops_delivery THEN
    v_notes := COALESCE(left(NULLIF(btrim(COALESCE(v_payload->>'reason', '')), ''), 1000), v_notes);
    IF v_notes IS NULL THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'reason_required'));
    END IF;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('shipment_change_request:' || v_target.id::text));

  v_idempotency_key := encode(
    digest(
      v_channel || ':' || v_target.id::text || ':' || v_request_type || ':' || v_client_request_id::text,
      'sha256'
    ),
    'hex'
  );

  SELECT sc.id, sc.metadata
    INTO v_existing
    FROM public.support_cases sc
   WHERE sc.organization_id = v_target.organization_id
     AND sc.idempotency_key = v_idempotency_key
   LIMIT 1;

  IF v_existing.id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'submitted', FALSE,
      'deduped', TRUE,
      'support_case_id', v_existing.id,
      'request_type', v_request_type,
      'outcome', COALESCE(v_existing.metadata->>'request_outcome', 'pending_review')
    );
  END IF;

  v_context := jsonb_build_object(
    'organization_id', v_target.organization_id,
    'client_id', v_target.client_id,
    'sender_id', v_target.sender_id,
    'shipment_id', v_target.id
  );
  v_policy := public.public_tracking_policy_v1(v_context - 'shipment_id');
  v_operation_policy := public.resolve_shipment_operation_policy_v1(v_context);
  IF v_stops_delivery THEN
    -- The same policy section that decides when staff may cancel or return says whether a client may ask.
    v_action_key := CASE v_request_type WHEN 'cancel' THEN 'delete' ELSE 'return' END;
    v_enabled := public.shipment_change_request_enabled_v1(v_operation_policy, v_target.organization_id, v_request_type);
    v_priority := public.public_tracking_text_v1(v_operation_policy, ARRAY[v_action_key, 'customer_request', 'priority'], 'medium');
    v_sla_minutes := public.public_tracking_int_v1(v_operation_policy, ARRAY[v_action_key, 'customer_request', 'sla_minutes'], 60, 1, 10080);
  ELSE
    v_action_key := public.public_tracking_policy_action_key_v1(v_request_type);
    v_enabled := public.public_tracking_bool_v1(v_policy, ARRAY['actions', v_action_key, 'enabled'], TRUE);
    v_priority := public.public_tracking_text_v1(v_policy, ARRAY['actions', v_action_key, 'priority'], 'medium');
    v_sla_minutes := public.public_tracking_int_v1(v_policy, ARRAY['actions', v_action_key, 'sla_minutes'], 60, 1, 10080);
  END IF;

  IF NOT v_enabled THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_type_disabled'));
  END IF;

  -- The same status, window and route freeze rules an operator amend would hit for this operation.
  v_guard := public.shipment_operation_guard_state_v1(
    -- Scoped rows saved before amend_lock_after existed inherit the root rule, as they do for staff.
    jsonb_build_object(
      'amend_lock_after',
      public.resolve_shipment_operation_policy_v1('{}'::jsonb)->'amend_lock_after'
    ) || v_operation_policy,
    v_target.organization_id,
    v_target.id,
    v_target.status,
    v_target.created_at
  ) -> CASE v_request_type
    WHEN 'reschedule_date' THEN 'reschedule'
    WHEN 'location_change' THEN 'address'
    ELSE v_request_type
  END;

  IF COALESCE((v_guard->>'allowed')::BOOLEAN, FALSE) IS DISTINCT FROM TRUE THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_strip_nulls(jsonb_build_object(
        'code', 'operation_not_allowed',
        'reason', COALESCE(v_guard->>'reason', 'operation_not_allowed')
      ))
    );
  END IF;

  -- One open request per shipment and kind, whichever channel opened it.
  SELECT sc.id
    INTO v_case_id
    FROM public.support_cases sc
   WHERE sc.organization_id = v_target.organization_id
     AND sc.resource_type = 'shipment'
     AND sc.resource_id = v_target.id
     AND sc.request_source = 'public_tracking'
     AND sc.request_type_key = v_request_type
     AND sc.status IN ('open', 'in_progress')
   ORDER BY sc.created_at DESC
   LIMIT 1;

  IF v_case_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code', 'request_already_pending', 'support_case_id', v_case_id)
    );
  END IF;

  -- Payload rules are the recipient path's (public_tracking_submit_request_v2).
  IF v_request_type = 'reschedule_date' THEN
    BEGIN
      v_requested_date := NULLIF(v_payload->>'requested_date', '')::DATE;
    EXCEPTION
      WHEN others THEN
        v_requested_date := NULL;
    END;

    IF v_requested_date IS NOT NULL THEN
      BEGIN
        SELECT EXISTS (
          SELECT 1
          FROM public.list_delivery_slots_v1(jsonb_build_object(
            'shipment_id', v_target.id,
            'client_id', v_target.client_id,
            'start_date', workflow_now()::date,
            'days', public.public_tracking_int_v1(v_policy, ARRAY['actions','reschedule','horizon_days'], 7, 1, 60),
            'include_unavailable', FALSE
          ))
          WHERE is_available IS TRUE
            AND slot_date = v_requested_date
        )
        INTO v_available_date;
      EXCEPTION
        WHEN others THEN
          v_available_date := FALSE;
      END;
    END IF;

    IF v_requested_date IS NULL OR v_available_date IS DISTINCT FROM TRUE THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
    END IF;
  ELSIF v_request_type = 'location_change' THEN
    IF NULLIF(btrim(COALESCE(v_payload->>'address_text', '')), '') IS NULL
      OR NULLIF(btrim(COALESCE(v_payload->>'short_national_address', '')), '') IS NULL
      OR NULLIF(v_payload #>> ARRAY['map_pin','lat'], '') IS NULL
      OR NULLIF(v_payload #>> ARRAY['map_pin','lng'], '') IS NULL THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
    END IF;
  ELSIF NOT v_stops_delivery THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
  END IF;

  -- Record the winning policy definitions with the request.
  BEGIN
    v_policy_versions := jsonb_strip_nulls(jsonb_build_object(
      'public_tracking_policy', (
        SELECT r.settings_version_id
          FROM public.resolve_settings_row_from_context('public_tracking_policy', v_context - 'shipment_id') AS r
         LIMIT 1
      ),
      'shipment_operation_policy', (
        SELECT r.settings_version_id
          FROM public.resolve_settings_row_from_context('shipment_operation_policy', v_context) AS r
         LIMIT 1
      )
    ));
  EXCEPTION
    WHEN others THEN
      v_policy_versions := '{}'::jsonb;
  END;

  v_before_snapshot := public.public_tracking_shipment_snapshot_v1(v_target.id, v_target.client_id);
  v_requested_snapshot := public.public_tracking_requested_snapshot_v1(v_request_type, v_before_snapshot, v_payload);
  v_event_payload := public.public_tracking_event_payload_v1(v_request_type, v_before_snapshot, v_requested_snapshot);
  IF v_stops_delivery THEN
    -- Nothing on the shipment record is proposed: approving runs the staff cancellation or return itself.
    v_event_payload := v_event_payload || jsonb_build_object(
      'change_type', v_request_type,
      'change_summary', CASE v_request_type WHEN 'cancel' THEN 'Cancel the shipment' ELSE 'Return the shipment' END
    );
  END IF;

  v_case_metadata := jsonb_strip_nulls(
    jsonb_build_object(
      'source', 'public_tracking',
      'request_type', v_request_type,
      'request_outcome', 'pending_review',
      'requester_channel', v_channel,
      'requester_user_id', v_user_id,
      'client_request_id', v_client_request_id,
      'tracking_number', v_target.tracking_number,
      'client_reference_number', NULLIF(btrim(v_target.client_reference_number), ''),
      'carrier_reference_number', NULLIF(btrim(v_target.carrier_reference_number), ''),
      'execution_mode', 'review_required',
      'notes', v_notes,
      'policy_versions', NULLIF(v_policy_versions, '{}'::jsonb),
      'before_snapshot', v_before_snapshot,
      'requested_snapshot', v_requested_snapshot,
      'current_snapshot', v_before_snapshot
    )
  );
  v_case_metadata := public.deep_merge_jsonb(v_case_metadata, v_event_payload);

  BEGIN
    INSERT INTO public.support_cases (
      organization_id,
      client_id,
      sender_id,
      resource_type,
      resource_id,
      status,
      priority,
      sla_minutes,
      sla_due_at,
      opened_at,
      idempotency_key,
      metadata,
      created_at,
      updated_at
    )
    VALUES (
      v_target.organization_id,
      v_target.client_id,
      v_target.sender_id,
      'shipment',
      v_target.id,
      'open',
      v_priority,
      v_sla_minutes,
      workflow_now() + make_interval(mins => v_sla_minutes),
      workflow_now(),
      v_idempotency_key,
      v_case_metadata,
      workflow_now(),
      workflow_now()
    )
    RETURNING id, version INTO v_case_id, v_case_version;
  EXCEPTION
    WHEN unique_violation THEN
      SELECT sc.id, sc.metadata
        INTO v_existing
        FROM public.support_cases sc
       WHERE sc.organization_id = v_target.organization_id
         AND sc.idempotency_key = v_idempotency_key
       LIMIT 1;

      RETURN jsonb_build_object(
        'ok', TRUE,
        'submitted', FALSE,
        'deduped', TRUE,
        'support_case_id', v_existing.id,
        'request_type', v_request_type,
        'outcome', COALESCE(v_existing.metadata->>'request_outcome', 'pending_review')
      );
  END;

  INSERT INTO public.support_case_events (
    support_case_id,
    organization_id,
    event_type,
    from_status,
    to_status,
    actor_user_id,
    actor_system,
    payload,
    idempotency_key,
    case_version,
    created_at
  )
  VALUES (
    v_case_id,
    v_target.organization_id,
    'requested',
    NULL,
    'open',
    v_user_id,
    'portal.shipment_change_request',
    public.deep_merge_jsonb(
      v_event_payload,
      jsonb_build_object('request_outcome', 'pending_review', 'requester_channel', v_channel)
    ),
    format('customer-shipment-change:requested:%s', v_case_id),
    COALESCE(v_case_version, 1),
    workflow_now()
  );

  PERFORM public.public_tracking_emit_support_message_v1(
    v_case_id,
    v_target.organization_id,
    'inbound',
    'in_app',
    'portal.shipment_change_request',
    COALESCE(v_notes, format('%s requested %s via Portal.', CASE v_channel WHEN 'portal_client' THEN 'Client' ELSE 'Sender' END, replace(v_request_type, '_', ' '))),
    jsonb_build_object('request_type', v_request_type, 'requester_channel', v_channel)
  );

  -- The task helper switches the request claims to service_role; restore the caller's claims after it.
  v_saved_claims := current_setting('request.jwt.claims', TRUE);
  v_saved_claim_role := current_setting('request.jwt.claim.role', TRUE);
  BEGIN
    v_task_result := public.public_tracking_create_reviewer_task_v1(
      v_case_id,
      v_target.organization_id,
      v_policy,
      jsonb_build_object(
        'support_case_id', v_case_id,
        'tracking_number', v_target.tracking_number,
        'change_summary', v_case_metadata->>'change_summary',
        'request_type', v_request_type,
        'requester_channel', v_channel
      )
    );
  EXCEPTION
    WHEN others THEN
      v_task_result := jsonb_build_object('queued', FALSE, 'reason', left(SQLERRM, 800));
  END;
  PERFORM set_config('request.jwt.claims', COALESCE(v_saved_claims, ''), TRUE);
  PERFORM set_config('request.jwt.claim.role', COALESCE(v_saved_claim_role, ''), TRUE);

  UPDATE public.support_cases
     SET metadata = public.deep_merge_jsonb(metadata, jsonb_build_object('review_task', v_task_result)),
         updated_at = workflow_now()
   WHERE id = v_case_id;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'submitted', TRUE,
    'deduped', FALSE,
    'support_case_id', v_case_id,
    'request_type', v_request_type,
    'outcome', 'pending_review'
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.shipment_change_request_submit_v1(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.shipment_change_request_submit_v1(jsonb) TO authenticated;

-- 2) What may be asked now, and what was asked before.
CREATE OR REPLACE FUNCTION public.shipment_change_request_status_v1(p_shipment_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_target public.shipments;
  v_context JSONB;
  v_policy JSONB;
  v_operation_policy JSONB;
  v_kind TEXT;
  v_enabled BOOLEAN;
  v_guards JSONB;
  v_guard JSONB;
  v_pending_id UUID;
  v_reason TEXT;
  v_dates JSONB;
  v_request_types JSONB := '[]'::jsonb;
  v_requests JSONB := '[]'::jsonb;
BEGIN
  v_target := public.shipment_change_request_target_v1(p_shipment_id);

  IF v_target.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_found'));
  END IF;

  v_context := jsonb_build_object(
    'organization_id', v_target.organization_id,
    'client_id', v_target.client_id,
    'sender_id', v_target.sender_id,
    'shipment_id', v_target.id
  );
  v_policy := public.public_tracking_policy_v1(v_context - 'shipment_id');
  v_operation_policy := public.resolve_shipment_operation_policy_v1(v_context);

  -- One read for every kind, so they all answer for the same route state.
  v_guards := public.shipment_operation_guard_state_v1(
    -- Scoped rows saved before amend_lock_after existed inherit the root rule, as they do for staff.
    jsonb_build_object(
      'amend_lock_after',
      public.resolve_shipment_operation_policy_v1('{}'::jsonb)->'amend_lock_after'
    ) || v_operation_policy,
    v_target.organization_id,
    v_target.id,
    v_target.status,
    v_target.created_at
  );

  FOREACH v_kind IN ARRAY ARRAY['reschedule_date', 'location_change', 'cancel', 'return'] LOOP
    v_enabled := CASE
      WHEN v_kind IN ('cancel', 'return')
        THEN public.shipment_change_request_enabled_v1(v_operation_policy, v_target.organization_id, v_kind)
      ELSE public.public_tracking_bool_v1(
        v_policy,
        ARRAY['actions', public.public_tracking_policy_action_key_v1(v_kind), 'enabled'],
        TRUE
      )
    END;
    v_guard := v_guards -> CASE v_kind
      WHEN 'reschedule_date' THEN 'reschedule'
      WHEN 'location_change' THEN 'address'
      ELSE v_kind
    END;

    SELECT sc.id
      INTO v_pending_id
      FROM public.support_cases sc
     WHERE sc.organization_id = v_target.organization_id
       AND sc.resource_type = 'shipment'
       AND sc.resource_id = v_target.id
       AND sc.request_source = 'public_tracking'
       AND sc.request_type_key = v_kind
       AND sc.status IN ('open', 'in_progress')
     ORDER BY sc.created_at DESC
     LIMIT 1;

    v_reason := CASE
      WHEN NOT v_enabled THEN 'request_type_disabled'
      WHEN COALESCE((v_guard->>'allowed')::BOOLEAN, FALSE) IS DISTINCT FROM TRUE
        THEN COALESCE(v_guard->>'reason', 'operation_not_allowed')
      WHEN v_pending_id IS NOT NULL THEN 'request_already_pending'
      ELSE NULL
    END;

    v_dates := NULL;
    IF v_kind = 'reschedule_date' AND v_reason IS NULL THEN
      BEGIN
        SELECT COALESCE(jsonb_agg(DISTINCT slot.slot_date ORDER BY slot.slot_date), '[]'::jsonb)
          INTO v_dates
          FROM public.list_delivery_slots_v1(jsonb_build_object(
            'shipment_id', v_target.id,
            'client_id', v_target.client_id,
            'start_date', workflow_now()::date,
            'days', public.public_tracking_int_v1(v_policy, ARRAY['actions','reschedule','horizon_days'], 7, 1, 60),
            'include_unavailable', FALSE
          )) AS slot
         WHERE slot.is_available IS TRUE;
      EXCEPTION
        WHEN others THEN
          v_dates := '[]'::jsonb;
      END;
    END IF;

    v_request_types := v_request_types || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
      'request_type', v_kind,
      'allowed', v_reason IS NULL,
      'reason', v_reason,
      'pending_support_case_id', v_pending_id,
      'available_dates', v_dates
    )));
  END LOOP;

  -- Whitelist only. Recipient-originated rows never carry the recipient's input or the review reason;
  -- their value appears only once it was applied to the shipment record. A sender sees its client's
  -- request the same way; a client sees the whole of its own and its senders' requests.
  SELECT COALESCE(jsonb_agg(item.value ORDER BY item.created_at DESC, item.id), '[]'::jsonb)
    INTO v_requests
    FROM (
      SELECT
        sc.id,
        sc.created_at,
        jsonb_strip_nulls(jsonb_build_object(
          'support_case_id', sc.id,
          'request_type', sc.request_type_key,
          'requested_by', state.requested_by,
          'state', state.state,
          'requested_value', CASE
            WHEN state.readable OR (state.state = 'applied' AND sc.request_type_key NOT IN ('cancel', 'return')) THEN
              CASE sc.request_type_key
                WHEN 'reschedule_date' THEN jsonb_strip_nulls(jsonb_build_object(
                  'requested_date', sc.metadata #>> ARRAY['requested_snapshot','promised_delivery_date']
                ))
                WHEN 'location_change' THEN jsonb_strip_nulls(jsonb_build_object(
                  'address_text', sc.metadata #>> ARRAY['requested_snapshot','address','raw_input'],
                  'short_national_address', sc.metadata #>> ARRAY['requested_snapshot','address','short_national_address'],
                  'landmark', sc.metadata #>> ARRAY['requested_snapshot','address','landmark'],
                  'drop_point', sc.metadata #>> ARRAY['requested_snapshot','address','drop_point'],
                  'map_pin', sc.metadata #> ARRAY['requested_snapshot','address','map_pin']
                ))
                ELSE jsonb_strip_nulls(jsonb_build_object('reason', NULLIF(sc.metadata->>'notes', '')))
              END
          END,
          'decision_reason', CASE
            -- Only the reason of a real rejection. A request closed without a decision has none.
            WHEN state.readable AND state.state = 'rejected' AND sc.request_outcome = 'rejected'
              THEN NULLIF(btrim(COALESCE(sc.metadata->>'review_reason', '')), '')
          END,
          'created_at', sc.created_at,
          'resolved_at', sc.resolved_at
        )) AS value
      FROM public.support_cases sc
      CROSS JOIN LATERAL (
        SELECT
          CASE sc.requester_channel
            WHEN 'portal_sender' THEN 'sender'
            WHEN 'portal_client' THEN 'client'
            ELSE 'recipient'
          END AS requested_by,
          sc.requester_channel = 'portal_sender'
            OR (sc.requester_channel = 'portal_client' AND public.current_user_scope_type() = 'client') AS readable,
          CASE
            WHEN sc.status_reason = 'applied' OR sc.request_outcome = 'applied' THEN 'applied'
            WHEN sc.status NOT IN ('open', 'in_progress') THEN 'rejected'
            WHEN sc.status_reason = 'apply_failed_pending_review' THEN 'apply_failed'
            ELSE 'pending_review'
          END AS state
      ) AS state
      WHERE sc.organization_id = v_target.organization_id
        AND sc.resource_type = 'shipment'
        AND sc.resource_id = v_target.id
        AND sc.request_source = 'public_tracking'
      ORDER BY sc.created_at DESC, sc.id
      LIMIT 50
    ) AS item;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'shipment_id', v_target.id,
    'request_types', v_request_types,
    'requests', v_requests
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.shipment_change_request_status_v1(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.shipment_change_request_status_v1(uuid) TO authenticated;

COMMIT;
