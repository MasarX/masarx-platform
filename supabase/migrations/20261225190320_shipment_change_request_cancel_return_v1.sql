-- A client or sender asks to cancel or return its own shipment, and staff decide it in customer change review.
-- The request never changes the shipment. Approving runs the existing staff cancel or return as the reviewer.
-- shipment_operation_policy delete.customer_request and return.customer_request turn each kind on or off.
-- The prior release keeps working: signatures and the date and address requests are unchanged.
BEGIN;
SET LOCAL search_path TO public, workflow_handlers, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- Kinds a client or sender may ask for. The recipient tracking page keeps its own shorter list.
CREATE OR REPLACE FUNCTION public.shipment_change_request_kind_v1(p_request_type text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT COALESCE(
    public.public_tracking_request_type_key_v1(p_request_type),
    CASE lower(btrim(p_request_type)) WHEN 'cancel' THEN 'cancel' WHEN 'return' THEN 'return' END
  );
$function$;
REVOKE ALL ON FUNCTION public.shipment_change_request_kind_v1(text) FROM PUBLIC, anon, authenticated, service_role;

-- Onboarding copies this policy into client and sender rows, so the tenant's own row is read as well:
-- turning a kind off for the tenant turns it off for every client, and a client row can also turn it off.
CREATE OR REPLACE FUNCTION public.shipment_change_request_enabled_v1(p_policy jsonb, p_organization_id uuid, p_kind text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT bool_and(public.public_tracking_bool_v1(
           policy.value, ARRAY[CASE p_kind WHEN 'cancel' THEN 'delete' ELSE p_kind END, 'customer_request', 'enabled'], TRUE))
    FROM (VALUES
      (p_policy),
      (public.resolve_shipment_operation_policy_v1(jsonb_build_object('organization_id', p_organization_id)))
    ) AS policy(value);
$function$;
REVOKE ALL ON FUNCTION public.shipment_change_request_enabled_v1(jsonb, uuid, text) FROM PUBLIC, anon, authenticated, service_role;

-- 1) Who may ask: a sender for its shipments, a client for every shipment of that client.
CREATE OR REPLACE FUNCTION public.shipment_change_request_target_v1(p_shipment_id uuid)
 RETURNS shipments
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_target public.shipments;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'shipment change request requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  IF NOT COALESCE(
       (public.current_user_scope_type() = 'sender' AND public.current_user_sender_id() IS NOT NULL)
       OR (public.current_user_scope_type() = 'client' AND public.current_user_client_id() IS NOT NULL),
       FALSE) THEN
    RAISE EXCEPTION 'shipment change request requires client or sender scope'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_resource_capability_v1('shipments', 'read')
     OR NOT public.user_has_resource_capability_v1('customer_shipment_changes', 'request') THEN
    RAISE EXCEPTION 'shipment change request requires customer_shipment_changes.request capability'
      USING ERRCODE = '42501';
  END IF;

  -- Same client and sender predicates as shipments_select; tenant, client and sender come from this row only.
  SELECT s.*
    INTO v_target
    FROM public.shipments s
   WHERE s.id = p_shipment_id
     AND CASE public.current_user_scope_type()
           WHEN 'sender' THEN s.sender_id IS NOT NULL AND s.sender_id = public.current_user_sender_id()
           WHEN 'client' THEN s.client_id IS NOT NULL AND s.client_id = public.current_user_client_id()
           ELSE FALSE
         END
     AND s.organization_id = public.current_user_org_id()
   LIMIT 1;

  RETURN v_target;
END;
$function$;
REVOKE ALL ON FUNCTION public.shipment_change_request_target_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- 2) The request.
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

  -- The same status rule an operator amend would hit for this operation.
  v_guard := public.shipment_operation_guard_state_v1(
    v_operation_policy,
    CASE v_request_type
      WHEN 'reschedule_date' THEN 'reschedule'
      WHEN 'location_change' THEN 'address'
      ELSE v_request_type
    END,
    v_target.status,
    v_target.created_at
  );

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

-- 3) What may be asked now, and what was asked before.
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
    v_guard := public.shipment_operation_guard_state_v1(
      v_operation_policy,
      CASE v_kind WHEN 'reschedule_date' THEN 'reschedule' WHEN 'location_change' THEN 'address' ELSE v_kind END,
      v_target.status,
      v_target.created_at
    );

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

-- 4) Approval of a cancellation or return.
CREATE OR REPLACE FUNCTION public.public_tracking_apply_support_case_v1(p_input jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_input JSONB := COALESCE(p_input, '{}'::jsonb);
  v_support_case_id UUID := NULL;
  v_actor_user_id UUID := NULL;
  v_actor_system TEXT := COALESCE(NULLIF(btrim(COALESCE(v_input->>'actor_system', '')), ''), 'public_tracking');
  v_case RECORD;
  v_policy JSONB;
  v_result JSONB;
  v_current_snapshot JSONB;
  v_applied_snapshot JSONB;
  v_action_id UUID := NULL;
  v_failure TEXT := NULL;
BEGIN
  BEGIN v_support_case_id := NULLIF(v_input->>'support_case_id', '')::UUID; EXCEPTION WHEN others THEN v_support_case_id := NULL; END;
  BEGIN v_actor_user_id := NULLIF(v_input->>'actor_user_id', '')::UUID; EXCEPTION WHEN others THEN v_actor_user_id := NULL; END;

  IF v_support_case_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'support_case_id_required'));
  END IF;

  SELECT
    sc.id,
    sc.organization_id,
    sc.client_id,
    sc.sender_id,
    sc.resource_id,
    sc.status,
    sc.status_reason,
    sc.version,
    sc.request_source,
    sc.request_type_key,
    sc.metadata
  INTO v_case
  FROM public.support_cases sc
  WHERE sc.id = v_support_case_id
  FOR UPDATE;

  IF v_case.id IS NULL OR v_case.request_source <> 'public_tracking' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_found'));
  END IF;

  -- Only an open request may be applied: one that was closed or canceled without a decision stays closed.
  IF v_case.status NOT IN ('open', 'in_progress')
     AND 'applied' IS DISTINCT FROM COALESCE(NULLIF(btrim(v_case.metadata->>'request_outcome'), ''), v_case.status_reason) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_closed'),
      'current_snapshot', COALESCE(v_case.metadata->'current_snapshot', '{}'::jsonb));
  END IF;

  IF v_case.status NOT IN ('open', 'in_progress') THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'support_case_id', v_case.id,
      'outcome', 'applied',
      'already_processed', TRUE,
      'current_snapshot', COALESCE(v_case.metadata->'current_snapshot', '{}'::jsonb)
    );
  END IF;

  v_policy := public.public_tracking_policy_v1(jsonb_build_object(
    'organization_id', v_case.organization_id,
    'client_id', v_case.client_id,
    'sender_id', v_case.sender_id
  ));


  IF v_case.request_type_key = 'delivery_option' THEN
    v_result := public.public_tracking_apply_delivery_option_v1(
      v_case.organization_id, v_case.client_id, v_case.resource_id,
      v_case.metadata #> '{requested_snapshot,recipient_delivery_option}', v_policy
    );
    IF v_result->'ok' IS DISTINCT FROM 'true'::jsonb THEN
      RETURN v_result;
    END IF;
  ELSIF v_case.request_type_key = 'reschedule_date' THEN
    v_result := public.reserve_delivery_slot_v1(
      jsonb_build_object(
        'shipment_id', v_case.resource_id,
        'client_id', v_case.client_id,
        'slot_date', v_case.metadata #>> ARRAY['requested_snapshot','promised_delivery_date'],
        'performed_by_system', v_actor_system
      )
    );

    IF COALESCE((v_result->>'reserved')::BOOLEAN, FALSE) IS DISTINCT FROM TRUE THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', jsonb_build_object(
          'code', COALESCE(v_result->>'reason', 'apply_failed'),
          'message', COALESCE(v_result->>'reason', 'apply_failed')
        ),
        'current_snapshot', COALESCE(v_case.metadata->'current_snapshot', v_case.metadata->'before_snapshot', '{}'::jsonb)
      );
    END IF;
  ELSIF v_case.request_type_key = 'location_change' THEN
    v_result := public.shipment_apply_destination_address_change_v1(
      jsonb_build_object(
        'shipment_id', v_case.resource_id,
        'client_id', v_case.client_id,
        'support_case_id', v_case.id,
        'request_type_key', v_case.request_type_key,
        'performed_by_system', v_actor_system,
        'address_text', v_case.metadata #>> ARRAY['requested_snapshot','address','raw_input'],
        'short_national_address', v_case.metadata #>> ARRAY['requested_snapshot','address','short_national_address'],
        'landmark', v_case.metadata #>> ARRAY['requested_snapshot','address','landmark'],
        'drop_point', COALESCE(
          v_case.metadata #>> ARRAY['requested_snapshot','address','drop_point'],
          v_case.metadata #>> ARRAY['requested_snapshot','address','line2']
        ),
        'map_pin', COALESCE(v_case.metadata #> ARRAY['requested_snapshot','address','map_pin'], '{}'::jsonb),
        'notes', COALESCE(
          NULLIF(v_case.metadata->>'notes', ''),
          NULLIF(v_case.metadata #>> ARRAY['requested_snapshot','notes'], '')
        )
      )
    );

    IF COALESCE((v_result->>'ok')::BOOLEAN, FALSE) IS DISTINCT FROM TRUE THEN
      RETURN jsonb_strip_nulls(
        jsonb_build_object(
          'ok', FALSE,
          'error', jsonb_build_object(
            'code', COALESCE(v_result #>> ARRAY['error','code'], 'apply_failed'),
            'message', COALESCE(v_result #>> ARRAY['error','message'], v_result #>> ARRAY['error','code'], 'apply_failed')
          ),
          'validation', v_result->'validation',
          'current_snapshot', COALESCE(v_case.metadata->'current_snapshot', v_case.metadata->'before_snapshot', '{}'::jsonb)
        )
      );
    END IF;

    BEGIN
      v_action_id := NULLIF(v_result->>'shipment_action_id', '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_action_id := NULL;
    END;
  ELSIF v_case.request_type_key IN ('cancel', 'return') THEN
    -- The reviewer's own identity runs the staff operation, so it checks shipments.write, the reviewer's
    -- scope and the shipment policy again. The operation is rolled back unless it finished.
    BEGIN
      v_result := CASE v_case.request_type_key
        WHEN 'cancel' THEN public.shipment_amend_cancel_v1(jsonb_build_object(
          'shipment_id', v_case.resource_id,
          'operation', 'cancel',
          'surface', 'console',
          'reason', NULLIF(v_case.metadata->>'notes', ''),
          'idempotency_key', format('customer-shipment-change:%s', v_case.id)
        ))
        ELSE public.shipment_return_request_v1(jsonb_build_object(
          'shipment_id', v_case.resource_id,
          'operation', 'return',
          'surface', 'console',
          'reason', NULLIF(v_case.metadata->>'notes', ''),
          'idempotency_key', format('customer-shipment-change:%s', v_case.id)
        ))
      END;
      IF v_result->'ok' IS DISTINCT FROM 'true'::jsonb THEN
        v_failure := COALESCE(NULLIF(v_result #>> ARRAY['error','code'], ''), 'apply_failed');
      ELSIF COALESCE(v_result->>'workflow_status', '') NOT IN ('completed', 'succeeded') THEN
        v_failure := 'operation_not_finished';
      END IF;
      IF v_failure IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'shipment_change_apply_failed';
      END IF;
    EXCEPTION
      WHEN insufficient_privilege THEN
        v_failure := 'shipment_write_required';
      WHEN raise_exception OR check_violation THEN
        v_failure := COALESCE(v_failure, 'apply_failed');
    END;
    IF v_failure IS NOT NULL THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', jsonb_build_object('code', v_failure, 'message', v_failure),
        'current_snapshot', public.public_tracking_shipment_snapshot_v1(v_case.resource_id, v_case.client_id)
      );
    END IF;
    v_result := jsonb_strip_nulls(jsonb_build_object(
      'ok', TRUE,
      'operation', v_case.request_type_key,
      'workflow_run_id', v_result->'workflow_run_id',
      'shipment_action_id', v_result->'shipment_action_id',
      'return_shipment_id', v_result->'return_shipment_id',
      'return_tracking_number', v_result->'return_tracking_number'
    ));
    v_action_id := NULLIF(v_result->>'shipment_action_id', '')::UUID;
  ELSE
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
  END IF;

  v_current_snapshot := public.public_tracking_shipment_snapshot_v1(v_case.resource_id, v_case.client_id);

  IF v_case.request_type_key = 'delivery_option' THEN
    v_current_snapshot := v_current_snapshot || jsonb_build_object(
      'recipient_delivery_option', v_result->'recipient_delivery_option'
    );
  END IF;
  v_applied_snapshot := COALESCE(v_current_snapshot, '{}'::jsonb);

  IF v_case.request_type_key = 'reschedule_date' THEN
    v_action_id := workflow_handlers.record_shipment_action_v1(
      v_case.resource_id,
      'customer_change_applied',
      'administrative',
      jsonb_build_object(
        'support_case_id', v_case.id,
        'request_type_key', v_case.request_type_key,
        'changed_fields', COALESCE(v_case.metadata->'changed_fields', '[]'::jsonb),
        'diff', COALESCE(v_case.metadata->'diff', '{}'::jsonb),
        'reservation_result', v_result
      ),
      NULL,
      NULL,
      v_actor_system,
      NULL
    );
  END IF;

  UPDATE public.support_cases
     SET status = 'resolved',
         status_reason = 'applied',
         resolved_at = COALESCE(resolved_at, workflow_now()),
         version = version + 1,
         metadata = public.deep_merge_jsonb(
           metadata,
           jsonb_strip_nulls(
             jsonb_build_object(
               'request_outcome', 'applied',
               'applied_snapshot', v_applied_snapshot,
               'current_snapshot', v_current_snapshot,
               'applied_at', workflow_now(),
               'last_apply_error', NULL
             )
           )
         ),
         updated_at = workflow_now()
   WHERE id = v_case.id
   RETURNING version, metadata INTO v_case.version, v_case.metadata;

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
    v_case.id,
    v_case.organization_id,
    'applied',
    v_case.status,
    'resolved',
    v_actor_user_id,
    v_actor_system,
    public.deep_merge_jsonb(
      public.public_tracking_event_payload_v1(
        v_case.request_type_key,
        COALESCE(v_case.metadata->'before_snapshot', '{}'::jsonb),
        COALESCE(v_case.metadata->'requested_snapshot', '{}'::jsonb),
        '{}'::jsonb
      ),
      jsonb_strip_nulls(
        jsonb_build_object(
          'apply_outcome', 'applied',
          'applied_snapshot', v_applied_snapshot,
          'current_snapshot', v_current_snapshot,
          'shipment_action_id', v_action_id,
          'apply_result', v_result
        )
      )
    ),
    format('customer-shipment-change:applied:%s:%s', v_case.id, v_case.version),
    v_case.version,
    workflow_now()
  );

  PERFORM public.public_tracking_emit_support_message_v1(
    v_case.id,
    v_case.organization_id,
    'internal',
    'internal',
    v_actor_system,
    format('Customer shipment change applied (%s).', v_case.request_type_key),
    jsonb_build_object('request_outcome', 'applied')
  );

  IF public.public_tracking_bool_v1(v_policy, ARRAY['notifications','requester_applied'], TRUE) THEN
    PERFORM public.public_tracking_enqueue_recipient_notification_v1(
      v_case.id,
      v_case.organization_id,
      NULLIF(v_case.metadata->>'recipient_id', '')::UUID,
      'applied',
      format('Your %s request was applied.', replace(v_case.request_type_key, '_', ' ')),
      jsonb_build_object('change_summary', v_case.metadata->>'change_summary')
    );
  END IF;

  RETURN jsonb_strip_nulls(
    jsonb_build_object(
      'ok', TRUE,
      'support_case_id', v_case.id,
      'outcome', 'applied',
      'current_snapshot', v_current_snapshot,
      'applied_snapshot', v_applied_snapshot,
      'apply_result', v_result
    )
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.public_tracking_apply_support_case_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_tracking_apply_support_case_v1(jsonb) TO service_role;

-- 5) The recipient page does not show these requests.
CREATE OR REPLACE FUNCTION public.public_tracking_session_v1(p_input jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_input JSONB := COALESCE(p_input, '{}'::jsonb);
  v_token TEXT := NULLIF(btrim(COALESCE(v_input->>'session_token', '')), '');
  v_ip_hash TEXT := NULLIF(btrim(COALESCE(v_input->>'ip_hash', '')), '');
  v_global_policy JSONB := public.public_tracking_policy_v1('{}'::jsonb);
  v_rate RECORD;
  v_session RECORD;
  v_policy JSONB;
  v_payload JSONB;
  v_latest_request JSONB;
BEGIN
  IF v_token IS NULL OR v_ip_hash IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_session'));
  END IF;

  SELECT * INTO v_rate
  FROM public.public_tracking_rate_limit_state_v1(v_global_policy, 'session', v_ip_hash)
  LIMIT 1;

  IF COALESCE(v_rate.recent_requests, 0) >= COALESCE(v_rate.max_requests, 1) THEN
    PERFORM public.public_tracking_log_event_v1('session', v_ip_hash, NULL, 'rate_limited');
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'rate_limited'));
  END IF;

  SELECT ts.id, ts.organization_id, ts.client_id, ts.sender_id, ts.shipment_id, ts.expires_at
    INTO v_session
    FROM public.tracking_sessions ts
   WHERE ts.id = public.tracking_session_id_v1(v_token);

  IF NOT FOUND THEN
    PERFORM public.public_tracking_log_event_v1('session', v_ip_hash, NULL, 'invalid_session');
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_session'));
  END IF;

  UPDATE public.tracking_sessions
  SET last_viewed_at = workflow_now(),
      view_count = view_count + 1
  WHERE id = v_session.id;

  v_policy := public.public_tracking_policy_v1(jsonb_build_object(
    'organization_id', v_session.organization_id,
    'client_id', v_session.client_id,
    'sender_id', v_session.sender_id
  ));

  v_payload := public.public_tracking_build_payload_v1(v_session.id, v_policy);

  SELECT jsonb_strip_nulls(
           jsonb_build_object(
             'support_case_id', sc.id,
             'request_type', sc.request_type_key,
             'outcome',
               COALESCE(
                 NULLIF(btrim(sc.request_outcome), ''),
                 CASE
                   WHEN NULLIF(btrim(sc.status_reason), '') = 'applied' THEN 'applied'
                   WHEN NULLIF(btrim(sc.status_reason), '') = 'rejected' THEN 'rejected'
                   WHEN NULLIF(btrim(sc.status), '') = 'open' THEN 'pending_review'
                   ELSE NULL
                 END
               )
           )
         )
    INTO v_latest_request
    FROM public.support_cases sc
    JOIN public.shipments s
      ON s.id = v_session.shipment_id
     AND s.client_id = v_session.client_id
    LEFT JOIN LATERAL (
      SELECT max(sce.created_at) AS last_event_at
      FROM public.support_case_events sce
      WHERE sce.support_case_id = sc.id
        AND sce.event_type IN ('requested', 'applied', 'rejected')
    ) latest_event ON true
    LEFT JOIN LATERAL (
      SELECT CASE
               WHEN sc.metadata #>> ARRAY['public_tracking_request_order'] ~ '^[0-9]+$'
                 THEN (sc.metadata #>> ARRAY['public_tracking_request_order'])::BIGINT
               ELSE 0
             END AS request_order
    ) request_sequence ON true
   WHERE sc.organization_id = v_session.organization_id
     AND sc.client_id = v_session.client_id
     AND sc.request_source = 'public_tracking'
     -- A cancellation or return asked for by the client or sender is not the recipient's request.
     AND sc.request_type_key NOT IN ('cancel', 'return')
     AND sc.tracking_number = s.tracking_number
     AND COALESCE(
           NULLIF(btrim(sc.request_outcome), ''),
           CASE
             WHEN NULLIF(btrim(sc.status_reason), '') = 'applied' THEN 'applied'
             WHEN NULLIF(btrim(sc.status_reason), '') = 'rejected' THEN 'rejected'
             WHEN NULLIF(btrim(sc.status), '') = 'open' THEN 'pending_review'
             ELSE NULL
           END
         ) IS NOT NULL
   ORDER BY request_sequence.request_order DESC,
            COALESCE(latest_event.last_event_at, sc.created_at) DESC,
            sc.created_at DESC,
            sc.id DESC
   LIMIT 1;

  IF v_latest_request IS NOT NULL AND v_latest_request <> '{}'::jsonb THEN
    v_payload := public.deep_merge_jsonb(
      v_payload,
      jsonb_build_object('request', v_latest_request)
    );
  END IF;

  PERFORM public.public_tracking_log_event_v1(
    'session',
    v_ip_hash,
    NULL,
    'rehydrated',
    v_session.organization_id,
    v_session.client_id,
    v_session.shipment_id,
    v_session.id
  );


  -- Use tenant policy because onboarding copies defaults into client and sender rows.
  v_payload := jsonb_set(v_payload, '{live_delivery}', COALESCE(
    public.public_tracking_live_payload_v1(
      v_session.id,
      public.public_tracking_policy_v1(jsonb_build_object('organization_id', v_session.organization_id))
    ), 'null'::jsonb
  ));
  RETURN jsonb_build_object('ok', TRUE, 'tracking', v_payload);

END;
$function$;
REVOKE ALL ON FUNCTION public.public_tracking_session_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_tracking_session_v1(jsonb) TO service_role;

-- 6) Policy: both kinds are on by default, and a tenant can turn either off.
DO $policy$
DECLARE
  v_row RECORD;
  v_value JSONB;
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.value, COALESCE(sv.schema_version, 1) AS schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE s.category = 'shipment_operation_policy'
       AND jsonb_typeof(sv.value) = 'object'
     ORDER BY s.scope_type, s.scope_id
  LOOP
    v_value := v_row.value;
    IF jsonb_typeof(v_value->'delete') = 'object' AND NOT (v_value->'delete' ? 'customer_request') THEN
      v_value := jsonb_set(v_value, '{delete,customer_request}', '{"enabled":true,"priority":"high","sla_minutes":60}'::jsonb, TRUE);
    END IF;
    IF jsonb_typeof(v_value->'return') = 'object' AND NOT (v_value->'return' ? 'customer_request') THEN
      v_value := jsonb_set(v_value, '{return,customer_request}', '{"enabled":true,"priority":"medium","sla_minutes":240}'::jsonb, TRUE);
    END IF;
    IF v_value IS DISTINCT FROM v_row.value THEN
      PERFORM public.upsert_settings_value_v1(
        'shipment_operation_policy', v_row.scope_type, v_row.scope_id, v_value,
        'migration:20261225190320_shipment_change_request_cancel_return_v1.sql',
        v_row.schema_version,
        'Let clients and senders ask to cancel or return a shipment'
      );
    END IF;
  END LOOP;
END;
$policy$;

COMMIT;
