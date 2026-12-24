-- Portal senders request shipment changes through the existing customer change review (#2133, PR 1).
-- Adds one capability key, one private scope helper and two sender RPCs, and removes
-- direct browser-role EXECUTE on the unchecked apply step.
-- The requests are ordinary public-tracking review cases (request_source = 'public_tracking')
-- with requester_channel = 'portal_sender', so the operator queue, review and apply paths are unchanged.
BEGIN;
SET LOCAL search_path TO public, workflow_handlers, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-------------------------------------------------------------------------------
-- 1) Capability: customer_shipment_changes.request, granted to sender_user only.
-------------------------------------------------------------------------------

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, status, metadata)
SELECT ld.id,
       'customer_shipment_changes.request',
       'Customer Shipment Changes Request',
       'Submit an amend request for a shipment in the caller''s own scope into customer change review.',
       'active',
       '{"resource":"customer_shipment_changes","action":"request"}'::jsonb
  FROM public.lookup_definitions ld
 WHERE ld.category = 'rbac_permission'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

-- The super_admin template holds every active permission. The sender scope check still applies.
INSERT INTO public.rbac_role_template_permissions (role_template_id, permission_id)
SELECT t.id, p.id
  FROM public.rbac_role_templates t
  JOIN public.lookup_definitions ld ON ld.category = 'rbac_permission'
  JOIN public.lookup_values p ON p.lookup_definition_id = ld.id AND p.value = 'customer_shipment_changes.request'
 WHERE t.key = 'super_admin'
ON CONFLICT (role_template_id, permission_id) DO NOTHING;

DO $grant_sender_request$
DECLARE
  v_actor CONSTANT TEXT := 'migration:20261215221600_shipment_change_request_sender_v1.sql';
  v_key CONSTANT TEXT := 'customer_shipment_changes.request';
  v_row RECORD;
  v_value JSONB;
  v_roles JSONB;
  v_capabilities JSONB;
  v_entry JSONB;
  v_keys JSONB;
  v_next_roles JSONB;
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.value, COALESCE(sv.schema_version, 1) AS schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE s.category = 'access_control_policy'
       AND jsonb_typeof(sv.value) = 'object'
     ORDER BY s.scope_type, s.scope_id
  LOOP
    v_value := v_row.value;
    v_roles := v_value->'roles';

    -- Only rows that define the sender_user role carry its capability list.
    IF jsonb_typeof(v_roles) IS DISTINCT FROM 'array' OR NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_roles) AS role_item WHERE role_item->>'key' = 'sender_user'
    ) THEN
      CONTINUE;
    END IF;

    v_next_roles := '[]'::jsonb;
    FOR v_entry IN SELECT role_item FROM jsonb_array_elements(v_roles) AS role_item LOOP
      IF v_entry->>'key' = 'sender_user' THEN
        v_keys := CASE
          WHEN jsonb_typeof(v_entry->'capability_keys') = 'array' THEN v_entry->'capability_keys'
          ELSE '[]'::jsonb
        END;
        IF NOT (v_keys ? v_key) THEN
          v_entry := jsonb_set(v_entry, '{capability_keys}', v_keys || to_jsonb(v_key), TRUE);
        END IF;
      END IF;
      v_next_roles := v_next_roles || jsonb_build_array(v_entry);
    END LOOP;
    v_value := jsonb_set(v_value, '{roles}', v_next_roles, TRUE);

    v_capabilities := v_value->'capabilities';
    IF jsonb_typeof(v_capabilities) = 'array' AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_capabilities) AS item WHERE item->>'key' = v_key
    ) THEN
      v_value := jsonb_set(
        v_value,
        '{capabilities}',
        v_capabilities || jsonb_build_array(jsonb_build_object(
          'key', v_key,
          'label', 'Customer shipment changes request'
        )),
        TRUE
      );
    END IF;

    IF v_value IS DISTINCT FROM v_row.value THEN
      PERFORM public.upsert_settings_value_v1(
        'access_control_policy',
        v_row.scope_type,
        v_row.scope_id,
        v_value,
        v_actor,
        v_row.schema_version,
        'Grant customer_shipment_changes.request to sender_user'
      );
    END IF;
  END LOOP;
END;
$grant_sender_request$;

-------------------------------------------------------------------------------
-- 2) Private scope helper: authenticated sender, capability, own sender scope.
-------------------------------------------------------------------------------

CREATE FUNCTION public.shipment_change_request_target_v1(
  p_shipment_id UUID
)
RETURNS public.shipments
LANGUAGE plpgsql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_target public.shipments;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'shipment change request requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  IF public.current_user_scope_type() IS DISTINCT FROM 'sender'
     OR public.current_user_sender_id() IS NULL THEN
    RAISE EXCEPTION 'shipment change request requires sender scope'
      USING ERRCODE = '42501';
  END IF;

  IF public.user_has_resource_capability_v1('shipments', 'read') IS NOT TRUE
     OR public.user_has_resource_capability_v1('customer_shipment_changes', 'request') IS NOT TRUE THEN
    RAISE EXCEPTION 'shipment change request requires customer_shipment_changes.request capability'
      USING ERRCODE = '42501';
  END IF;

  -- Same sender predicate as shipments_select; tenant, client and sender come from this row only.
  SELECT s.*
    INTO v_target
    FROM public.shipments s
   WHERE s.id = p_shipment_id
     AND s.sender_id IS NOT NULL
     AND s.sender_id = public.current_user_sender_id()
     AND s.organization_id = public.current_user_org_id()
   LIMIT 1;

  RETURN v_target;
END;
$function$;

REVOKE ALL ON FUNCTION public.shipment_change_request_target_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.shipment_change_request_target_v1(UUID)
  IS 'Owner-only helper for sender change requests: raises 42501 unless the caller is an authenticated sender-scoped user holding shipments.read and customer_shipment_changes.request, then returns the shipment only when it belongs to that sender (NULL row otherwise).';

-------------------------------------------------------------------------------
-- 3) Sender submit: opens a review_required customer change review case.
-------------------------------------------------------------------------------

CREATE FUNCTION public.shipment_change_request_submit_v1(
  p_input JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, workflow_handlers, extensions, pg_temp
AS $function$
DECLARE
  v_input JSONB := COALESCE(p_input, '{}'::jsonb);
  v_shipment_id UUID := NULL;
  v_client_request_id UUID := NULL;
  v_request_type TEXT := public.public_tracking_request_type_key_v1(v_input->>'request_type');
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

  -- Deny by default: identity, sender scope and capability are checked before any input is used.
  v_target := public.shipment_change_request_target_v1(v_shipment_id);

  IF v_shipment_id IS NULL OR v_client_request_id IS NULL OR v_request_type IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
  END IF;

  -- Missing, other sender, other client and other tenant all return the same answer.
  IF v_target.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_found'));
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('shipment_change_request:' || v_target.id::text));

  v_idempotency_key := encode(
    digest(
      'portal_sender:' || v_target.id::text || ':' || v_request_type || ':' || v_client_request_id::text,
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
  v_action_key := public.public_tracking_policy_action_key_v1(v_request_type);
  v_enabled := public.public_tracking_bool_v1(v_policy, ARRAY['actions', v_action_key, 'enabled'], TRUE);
  v_priority := public.public_tracking_text_v1(v_policy, ARRAY['actions', v_action_key, 'priority'], 'medium');
  v_sla_minutes := public.public_tracking_int_v1(v_policy, ARRAY['actions', v_action_key, 'sla_minutes'], 60, 1, 10080);

  IF NOT v_enabled THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_type_disabled'));
  END IF;

  -- The status rule an operator amend would hit. A request changes nothing until an
  -- operator reviews it, so a frozen route does not refuse the request itself.
  v_guard := public.shipment_operation_guard_state_v1(
    v_operation_policy,
    CASE v_request_type WHEN 'reschedule_date' THEN 'reschedule' ELSE 'address' END,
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
     AND sc.status = 'open'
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
  ELSE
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

  v_case_metadata := jsonb_strip_nulls(
    jsonb_build_object(
      'source', 'public_tracking',
      'request_type', v_request_type,
      'request_outcome', 'pending_review',
      'requester_channel', 'portal_sender',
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
      jsonb_build_object('request_outcome', 'pending_review', 'requester_channel', 'portal_sender')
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
    COALESCE(v_notes, format('Sender requested %s via Portal.', replace(v_request_type, '_', ' '))),
    jsonb_build_object('request_type', v_request_type, 'requester_channel', 'portal_sender')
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
        'requester_channel', 'portal_sender'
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

REVOKE ALL ON FUNCTION public.shipment_change_request_submit_v1(JSONB) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.shipment_change_request_submit_v1(JSONB) TO authenticated;

COMMENT ON FUNCTION public.shipment_change_request_submit_v1(JSONB)
  IS 'Portal sender amend request. Input: shipment_id, request_type (reschedule_date | location_change), payload, client_request_id (UUID per form open). Opens a review_required customer change review case (request_source public_tracking, requester_channel portal_sender); never writes the shipment. Output: ok, submitted, deduped, support_case_id, request_type, outcome. Errors: 42501 without sender scope or capability; invalid_request, request_not_found, request_type_disabled, operation_not_allowed, request_already_pending.';

-------------------------------------------------------------------------------
-- 4) Sender read: allowed request kinds plus each request's status and decision.
-------------------------------------------------------------------------------

CREATE FUNCTION public.shipment_change_request_status_v1(
  p_shipment_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, workflow_handlers, extensions, pg_temp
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

  FOREACH v_kind IN ARRAY ARRAY['reschedule_date', 'location_change'] LOOP
    v_enabled := public.public_tracking_bool_v1(
      v_policy,
      ARRAY['actions', public.public_tracking_policy_action_key_v1(v_kind), 'enabled'],
      TRUE
    );
    v_guard := public.shipment_operation_guard_state_v1(
      v_operation_policy,
      CASE v_kind WHEN 'reschedule_date' THEN 'reschedule' ELSE 'address' END,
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
       AND sc.status = 'open'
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
  -- their value appears only once it was applied to the shipment record.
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
            WHEN state.requested_by = 'sender' OR state.state = 'applied' THEN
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
              END
          END,
          'decision_reason', CASE
            WHEN state.requested_by = 'sender' AND state.state = 'rejected'
              THEN NULLIF(btrim(COALESCE(sc.metadata->>'review_reason', '')), '')
          END,
          'created_at', sc.created_at,
          'resolved_at', sc.resolved_at
        )) AS value
      FROM public.support_cases sc
      CROSS JOIN LATERAL (
        SELECT
          CASE WHEN sc.requester_channel = 'portal_sender' THEN 'sender' ELSE 'recipient' END AS requested_by,
          CASE
            WHEN sc.status_reason = 'applied' OR sc.request_outcome = 'applied' THEN 'applied'
            WHEN sc.status <> 'open' THEN 'rejected'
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

REVOKE ALL ON FUNCTION public.shipment_change_request_status_v1(UUID) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.shipment_change_request_status_v1(UUID) TO authenticated;

COMMENT ON FUNCTION public.shipment_change_request_status_v1(UUID)
  IS 'Portal sender read of change requests on one shipment in the caller''s own sender scope. Output: ok, shipment_id, request_types[] (request_type, allowed, reason, pending_support_case_id, available_dates) and requests[] (support_case_id, request_type, requested_by sender|recipient, state pending_review|apply_failed|applied|rejected, requested_value, decision_reason for the sender''s own rejected requests, created_at, resolved_at). Errors: 42501 without sender scope or capability; request_not_found.';

-------------------------------------------------------------------------------
-- 5) API wrappers: PostgREST exposes only the api schema.
-------------------------------------------------------------------------------

CREATE FUNCTION api.shipment_change_request_submit_v1(
  p_input JSONB
)
RETURNS JSONB
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.shipment_change_request_submit_v1(p_input);
$function$;

CREATE FUNCTION api.shipment_change_request_status_v1(
  p_shipment_id UUID
)
RETURNS JSONB
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.shipment_change_request_status_v1(p_shipment_id);
$function$;

-- Senders learn their case ID, and the apply step checks no caller. Only the
-- SECURITY DEFINER submit and review functions and service_role may run it.
REVOKE ALL ON FUNCTION public.public_tracking_apply_support_case_v1(JSONB) FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION api.shipment_change_request_submit_v1(JSONB) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.shipment_change_request_submit_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION api.shipment_change_request_status_v1(UUID) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.shipment_change_request_status_v1(UUID) TO authenticated;

COMMENT ON FUNCTION api.shipment_change_request_submit_v1(JSONB)
  IS 'API entry point for public.shipment_change_request_submit_v1 (Portal sender amend request).';
COMMENT ON FUNCTION api.shipment_change_request_status_v1(UUID)
  IS 'API entry point for public.shipment_change_request_status_v1 (Portal sender change-request read).';

COMMIT;
