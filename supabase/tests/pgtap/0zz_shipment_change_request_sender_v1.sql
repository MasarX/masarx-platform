-- pgTAP: Portal sender change requests reuse customer change review (#2133).
-- Role matrix: own sender (allowed), sibling sender in the same tenant, other tenant,
-- client user, tenant operator queue and decision, other-tenant operator, anon.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT no_plan();

-- Contracts and grants.
SELECT ok(to_regprocedure('public.shipment_change_request_submit_v1(jsonb)') IS NOT NULL, 'submit RPC exists');
SELECT ok(to_regprocedure('public.shipment_change_request_status_v1(uuid)') IS NOT NULL, 'status RPC exists');
SELECT ok(to_regprocedure('public.shipment_change_request_target_v1(uuid)') IS NOT NULL, 'scope helper exists');
SELECT ok(to_regprocedure('api.shipment_change_request_submit_v1(jsonb)') IS NOT NULL, 'api submit wrapper exists');
SELECT ok(to_regprocedure('api.shipment_change_request_status_v1(uuid)') IS NOT NULL, 'api status wrapper exists');

SELECT ok(
  (SELECT bool_and(p.prosecdef AND p.proconfig::text LIKE '%search_path=%')
     FROM pg_proc p
    WHERE p.oid IN (
      'public.shipment_change_request_submit_v1(jsonb)'::regprocedure,
      'public.shipment_change_request_status_v1(uuid)'::regprocedure
    )),
  'submit and status RPCs are SECURITY DEFINER with a pinned search_path'
);
SELECT ok(
  (SELECT NOT p.prosecdef AND p.proconfig::text LIKE '%search_path=%'
     FROM pg_proc p
    WHERE p.oid = 'public.shipment_change_request_target_v1(uuid)'::regprocedure),
  'scope helper is SECURITY INVOKER with a pinned search_path'
);

SELECT ok(
  has_function_privilege('authenticated', 'public.shipment_change_request_submit_v1(jsonb)', 'EXECUTE')
  AND has_function_privilege('authenticated', 'public.shipment_change_request_status_v1(uuid)', 'EXECUTE')
  AND has_function_privilege('authenticated', 'api.shipment_change_request_submit_v1(jsonb)', 'EXECUTE')
  AND has_function_privilege('authenticated', 'api.shipment_change_request_status_v1(uuid)', 'EXECUTE'),
  'authenticated can execute the sender RPCs and their api wrappers'
);
SELECT ok(
  NOT has_function_privilege('anon', 'public.shipment_change_request_submit_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.shipment_change_request_status_v1(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'api.shipment_change_request_submit_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'api.shipment_change_request_status_v1(uuid)', 'EXECUTE'),
  'anon cannot execute the sender RPCs or their api wrappers'
);
SELECT ok(
  NOT has_function_privilege('service_role', 'public.shipment_change_request_submit_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.shipment_change_request_status_v1(uuid)', 'EXECUTE'),
  'service_role is not granted the user-identity sender RPCs'
);
SELECT ok(
  NOT has_function_privilege('anon', 'public.shipment_change_request_target_v1(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.shipment_change_request_target_v1(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.shipment_change_request_target_v1(uuid)', 'EXECUTE'),
  'scope helper is owner-only'
);
SELECT ok(
  NOT has_function_privilege('authenticated', 'public.public_tracking_apply_support_case_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.public_tracking_apply_support_case_v1(jsonb)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.public_tracking_apply_support_case_v1(jsonb)', 'EXECUTE'),
  'a signed-in user cannot call the apply path directly'
);

-- Prior-release contracts stay in place (rollback compatibility).
SELECT ok(
  to_regprocedure('public.public_tracking_submit_request_v2(jsonb)') IS NOT NULL
  AND to_regprocedure('public.public_tracking_review_request_v1(jsonb)') IS NOT NULL
  AND to_regprocedure('public.public_tracking_apply_support_case_v1(jsonb)') IS NOT NULL,
  'recipient submit, operator review and apply signatures are unchanged'
);

-- Capability: one key, sender_user only, mirrored into the RBAC permission registry.
SELECT ok(
  EXISTS (
    SELECT 1
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(sv.value->'roles') = 'array' THEN sv.value->'roles' ELSE '[]'::jsonb END
      ) AS role_item
     WHERE s.category = 'access_control_policy'
       AND s.scope_type = public.get_root_scope_type_key_v1()
       AND s.scope_id IS NULL
       AND role_item->>'key' = 'sender_user'
       AND role_item->'capability_keys' ? 'customer_shipment_changes.request'
  ),
  'global sender_user role holds customer_shipment_changes.request'
);
SELECT is(
  (SELECT count(*)::int
     FROM public.settings s
     JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(sv.value->'roles') = 'array' THEN sv.value->'roles' ELSE '[]'::jsonb END
      ) AS role_item
    WHERE s.category = 'access_control_policy'
      AND role_item->>'key' <> 'sender_user'
      AND role_item->'capability_keys' ? 'customer_shipment_changes.request'),
  0,
  'no other role is granted customer_shipment_changes.request'
);
SELECT ok(
  EXISTS (
    SELECT 1
      FROM public.lookup_values lv
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'rbac_permission'
       AND lv.value = 'customer_shipment_changes.request'
       AND COALESCE(lv.status, 'active') = 'active'
  ),
  'customer_shipment_changes.request is an active RBAC permission'
);
SELECT ok(
  EXISTS (
    SELECT 1
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(sv.value->'resources') = 'array' THEN sv.value->'resources' ELSE '[]'::jsonb END
      ) AS resource
     WHERE s.category = 'ui_read_registry'
       AND resource->>'key' = 'customer_shipment_changes'
       AND resource->'select' ? 'requester_channel'
  ),
  'operator queue resource already selects requester_channel'
);

CREATE FUNCTION pg_temp.shipment_change_request_sender_checks()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_other_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_other_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid();
  v_sibling_sender UUID := gen_random_uuid();
  v_other_sender UUID := gen_random_uuid();
  v_recipient UUID := gen_random_uuid();
  v_sibling_recipient UUID := gen_random_uuid();
  v_other_recipient UUID := gen_random_uuid();
  v_ship UUID := gen_random_uuid();
  v_ship_in_transit UUID := gen_random_uuid();
  v_sibling_ship UUID := gen_random_uuid();
  v_other_ship UUID := gen_random_uuid();
  v_sender_user UUID := gen_random_uuid();
  v_sibling_sender_user UUID := gen_random_uuid();
  v_client_user UUID := gen_random_uuid();
  v_operator UUID := gen_random_uuid();
  v_other_operator UUID := gen_random_uuid();
  v_recipient_open_case UUID := gen_random_uuid();
  v_recipient_rejected_case UUID := gen_random_uuid();
  v_first_request UUID := gen_random_uuid();
  v_payload JSONB := jsonb_build_object(
    'address_text', 'Building 7, north gate',
    'short_national_address', 'RRRD2133',
    'map_pin', jsonb_build_object('lat', 24.7136, 'lng', 46.6753),
    'notes', 'Sender gate note'
  );
  v_ship_before TEXT;
  v_case UUID;
  v_submit JSONB;
  v_replay JSONB;
  v_pending JSONB;
  v_cross_sender JSONB;
  v_cross_tenant JSONB;
  v_not_allowed JSONB;
  v_bad_date JSONB;
  v_invalid JSONB;
  v_claims_after JSONB;
  v_claim_role_after TEXT;
  v_status JSONB;
  v_status_sibling JSONB;
  v_status_other JSONB;
  v_sibling_submit JSONB;
  v_other_review JSONB;
  v_reject JSONB;
  v_status_after JSONB;
  v_resubmit JSONB;
  v_status_recipient JSONB;
  v_pending_reschedule JSONB;
  v_queue_channel TEXT;
  v_state TEXT;
  v_row JSONB;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'Sender change request fixture', 'pgt-2133-' || id
    FROM unnest(ARRAY[v_org, v_other_org]) AS o(id);

  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES
    (v_client, v_org, 'Sender change client', 'pgt-2133-' || v_client, 'active'),
    (v_other_client, v_other_org, 'Other tenant client', 'pgt-2133-' || v_other_client, 'active');

  INSERT INTO public.senders (id, client_id, name, status)
  VALUES
    (v_sender, v_client, 'Own sender', 'active'),
    (v_sibling_sender, v_client, 'Sibling sender', 'active'),
    (v_other_sender, v_other_client, 'Other tenant sender', 'active');

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id, status)
  VALUES
    (v_sender_user, v_org, v_sender_user || '@example.test', 'Own sender user', 'sender_user', 'sender', v_sender, 'active'),
    (v_sibling_sender_user, v_org, v_sibling_sender_user || '@example.test', 'Sibling sender user', 'sender_user', 'sender', v_sibling_sender, 'active'),
    (v_client_user, v_org, v_client_user || '@example.test', 'Client admin user', 'client_admin', 'client', v_client, 'active'),
    (v_operator, v_org, v_operator || '@example.test', 'Tenant operator', 'ops_admin', 'tenant', NULL, 'active'),
    (v_other_operator, v_other_org, v_other_operator || '@example.test', 'Other tenant operator', 'ops_admin', 'tenant', NULL, 'active');

  INSERT INTO public.recipients (id, organization_id, client_id, name, phone_number, email)
  VALUES
    (v_recipient, v_org, v_client, 'Recipient one', '+966500002133', 'recipient-one@example.test'),
    (v_sibling_recipient, v_org, v_client, 'Recipient two', '+966500002134', 'recipient-two@example.test'),
    (v_other_recipient, v_other_org, v_other_client, 'Recipient three', '+966500002135', 'recipient-three@example.test');

  INSERT INTO public.shipments (
    id, organization_id, client_id, sender_id, service_type, tracking_number, status, recipient_id, box_count
  )
  VALUES
    (v_ship, v_org, v_client, v_sender, 'delivery', 'PGT2133-OWN-' || left(v_ship::text, 8), 'pending', v_recipient, 1),
    (v_ship_in_transit, v_org, v_client, v_sender, 'delivery', 'PGT2133-TRN-' || left(v_ship_in_transit::text, 8), 'in_transit', v_recipient, 1),
    (v_sibling_ship, v_org, v_client, v_sibling_sender, 'delivery', 'PGT2133-SIB-' || left(v_sibling_ship::text, 8), 'pending', v_sibling_recipient, 1),
    (v_other_ship, v_other_org, v_other_client, v_other_sender, 'delivery', 'PGT2133-OTH-' || left(v_other_ship::text, 8), 'pending', v_other_recipient, 1);

  SELECT concat_ws('|', s.status, s.destination_address_id, s.promised_delivery_date, s.updated_at)
    INTO v_ship_before
    FROM public.shipments s
   WHERE s.id = v_ship;

  -- 1. Own sender: submit, replay, pending guard, cross-sender, cross-tenant, guards, read.
  PERFORM set_config('request.jwt.claim.sub', v_sender_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_sender_user, 'role', 'authenticated')::text, true);

  RETURN NEXT ok(
    public.user_has_resource_capability_v1('customer_shipment_changes', 'request')
    AND NOT public.user_has_resource_capability_v1('customer_shipment_changes', 'write')
    AND NOT public.user_has_capability_v1('shipments.write'),
    'sender_user can request but cannot review changes or write shipments'
  );

  SET LOCAL ROLE authenticated;
  v_submit := api.shipment_change_request_submit_v1(jsonb_build_object(
    'shipment_id', v_ship, 'request_type', 'location_change',
    'client_request_id', v_first_request, 'payload', v_payload
  ));
  v_claims_after := NULLIF(current_setting('request.jwt.claims', true), '')::jsonb;
  v_claim_role_after := current_setting('request.jwt.claim.role', true);
  v_replay := public.shipment_change_request_submit_v1(jsonb_build_object(
    'shipment_id', v_ship, 'request_type', 'location_change',
    'client_request_id', v_first_request, 'payload', v_payload
  ));
  v_pending := public.shipment_change_request_submit_v1(jsonb_build_object(
    'shipment_id', v_ship, 'request_type', 'location_change',
    'client_request_id', gen_random_uuid(), 'payload', v_payload
  ));
  v_cross_sender := public.shipment_change_request_submit_v1(jsonb_build_object(
    'shipment_id', v_sibling_ship, 'request_type', 'location_change',
    'client_request_id', gen_random_uuid(), 'payload', v_payload
  ));
  v_cross_tenant := public.shipment_change_request_submit_v1(jsonb_build_object(
    'shipment_id', v_other_ship, 'request_type', 'location_change',
    'client_request_id', gen_random_uuid(), 'payload', v_payload
  ));
  v_not_allowed := public.shipment_change_request_submit_v1(jsonb_build_object(
    'shipment_id', v_ship_in_transit, 'request_type', 'location_change',
    'client_request_id', gen_random_uuid(), 'payload', v_payload
  ));
  v_bad_date := public.shipment_change_request_submit_v1(jsonb_build_object(
    'shipment_id', v_ship, 'request_type', 'reschedule_date',
    'client_request_id', gen_random_uuid(), 'payload', jsonb_build_object('requested_date', '2000-01-01')
  ));
  v_invalid := public.shipment_change_request_submit_v1(jsonb_build_object(
    'shipment_id', v_ship, 'request_type', 'location_change', 'payload', v_payload
  ));
  v_status := api.shipment_change_request_status_v1(v_ship);
  v_status_sibling := public.shipment_change_request_status_v1(v_sibling_ship);
  v_status_other := public.shipment_change_request_status_v1(v_other_ship);

  v_state := NULL;
  BEGIN
    PERFORM public.public_tracking_review_request_v1(jsonb_build_object(
      'support_case_id', v_submit->>'support_case_id', 'decision', 'approve'
    ));
    v_state := 'allowed';
  EXCEPTION
    WHEN insufficient_privilege THEN v_state := SQLSTATE;
  END;
  RESET ROLE;

  v_case := NULLIF(v_submit->>'support_case_id', '')::uuid;

  RETURN NEXT ok(
    (v_submit->>'ok')::boolean AND (v_submit->>'submitted')::boolean AND v_submit->>'outcome' = 'pending_review',
    'own sender submits a location change into review'
  );
  RETURN NEXT ok(
    EXISTS (
      SELECT 1
        FROM public.support_cases sc
       WHERE sc.id = v_case
         AND sc.request_source = 'public_tracking'
         AND sc.requester_channel = 'portal_sender'
         AND sc.request_type_key = 'location_change'
         AND sc.request_outcome = 'pending_review'
         AND sc.status = 'open'
         AND sc.resource_type = 'shipment'
         AND sc.resource_id = v_ship
         AND sc.organization_id = v_org
         AND sc.client_id = v_client
         AND sc.sender_id = v_sender
         AND sc.metadata->>'execution_mode' = 'review_required'
         AND sc.metadata->>'requester_user_id' = v_sender_user::text
         AND NOT (sc.metadata ? 'recipient_id')
         AND NOT (sc.metadata ? 'session_id')
         AND sc.metadata ? 'review_task'
    ),
    'the request is a customer change review case marked as sender-originated, scoped from the shipment row'
  );
  RETURN NEXT ok(
    EXISTS (
      SELECT 1
        FROM public.support_case_events e
       WHERE e.support_case_id = v_case
         AND e.event_type = 'requested'
         AND e.actor_user_id = v_sender_user
         AND e.actor_system = 'portal.shipment_change_request'
    ),
    'the requested event records the signed-in sender'
  );
  RETURN NEXT is(
    (SELECT concat_ws('|', s.status, s.destination_address_id, s.promised_delivery_date, s.updated_at)
       FROM public.shipments s WHERE s.id = v_ship),
    v_ship_before,
    'submitting never writes the shipment'
  );
  RETURN NEXT ok(
    v_claims_after->>'sub' = v_sender_user::text
    AND v_claims_after->>'role' = 'authenticated'
    AND v_claim_role_after = 'authenticated',
    'the caller claims are restored after the reviewer task is queued'
  );
  RETURN NEXT ok(
    (v_replay->>'deduped')::boolean AND v_replay->>'support_case_id' = v_case::text,
    'replaying the same client_request_id returns the existing request'
  );
  RETURN NEXT is(
    (v_pending #>> '{error,code}') || ':' || (v_pending #>> '{error,support_case_id}'),
    'request_already_pending:' || v_case::text,
    'a second open request of the same kind is refused and points at the pending one'
  );
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.support_cases sc WHERE sc.resource_id = v_ship AND sc.request_source = 'public_tracking'),
    1,
    'replay and pending guard leave one request row'
  );
  RETURN NEXT is(v_cross_sender #>> '{error,code}', 'request_not_found', 'cross-sender (same tenant) submit is not found');
  RETURN NEXT is(v_cross_tenant #>> '{error,code}', 'request_not_found', 'cross-tenant submit is not found');
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.support_cases sc WHERE sc.resource_id IN (v_sibling_ship, v_other_ship)),
    0,
    'denied submits write no request rows'
  );
  RETURN NEXT is(
    (v_not_allowed #>> '{error,code}') || ':' || (v_not_allowed #>> '{error,reason}'),
    'operation_not_allowed:shipment_status_not_allowed',
    'the shipment operation policy status rule applies to sender requests'
  );
  RETURN NEXT is(v_bad_date #>> '{error,code}', 'invalid_request', 'an unavailable reschedule date is refused');
  RETURN NEXT is(v_invalid #>> '{error,code}', 'invalid_request', 'a request without client_request_id is refused');

  RETURN NEXT ok((v_status->>'ok')::boolean, 'own sender reads change requests on its shipment');
  RETURN NEXT is(jsonb_array_length(v_status->'requests'), 1, 'own sender sees its one request');
  v_row := v_status->'requests'->0;
  RETURN NEXT is(
    ARRAY(SELECT k COLLATE "C" FROM jsonb_object_keys(v_row) AS k ORDER BY 1),
    ARRAY['created_at', 'request_type', 'requested_by', 'requested_value', 'state', 'support_case_id'],
    'a pending request exposes only whitelisted keys'
  );
  RETURN NEXT ok(
    v_row->>'requested_by' = 'sender'
    AND v_row->>'state' = 'pending_review'
    AND v_row #>> '{requested_value,short_national_address}' = 'RRRD2133',
    'own pending request shows requester, state and requested value'
  );
  RETURN NEXT ok(
    EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_status->'request_types') AS kind
       WHERE kind->>'request_type' = 'location_change'
         AND (kind->>'allowed')::boolean IS FALSE
         AND kind->>'reason' = 'request_already_pending'
         AND kind->>'pending_support_case_id' = v_case::text
    ),
    'request types report the pending location change'
  );
  RETURN NEXT is(v_status_sibling #>> '{error,code}', 'request_not_found', 'cross-sender (same tenant) read is not found');
  RETURN NEXT is(v_status_other #>> '{error,code}', 'request_not_found', 'cross-tenant read is not found');
  RETURN NEXT is(v_state, '42501', 'a sender cannot decide its own request');

  -- 2. Sibling sender in the same client and tenant.
  PERFORM set_config('request.jwt.claim.sub', v_sibling_sender_user::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_sibling_sender_user, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_sibling_submit := public.shipment_change_request_submit_v1(jsonb_build_object(
    'shipment_id', v_ship, 'request_type', 'location_change',
    'client_request_id', gen_random_uuid(), 'payload', v_payload
  ));
  v_status_sibling := public.shipment_change_request_status_v1(v_ship);
  RESET ROLE;
  RETURN NEXT is(v_sibling_submit #>> '{error,code}', 'request_not_found', 'a sibling sender cannot request on another sender''s shipment');
  RETURN NEXT is(v_status_sibling #>> '{error,code}', 'request_not_found', 'a sibling sender cannot read another sender''s requests');

  -- 3. Client user and tenant operator are not sender-scoped: denied.
  PERFORM set_config('request.jwt.claim.sub', v_client_user::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_client_user, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_state := NULL;
  BEGIN
    PERFORM public.shipment_change_request_submit_v1(jsonb_build_object(
      'shipment_id', v_ship, 'request_type', 'location_change',
      'client_request_id', gen_random_uuid(), 'payload', v_payload
    ));
    v_state := 'allowed';
  EXCEPTION
    WHEN insufficient_privilege THEN v_state := SQLSTATE;
  END;
  RESET ROLE;
  RETURN NEXT is(v_state, '42501', 'a client-scoped user is denied by default');

  PERFORM set_config('request.jwt.claim.sub', v_operator::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_operator, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_state := NULL;
  BEGIN
    PERFORM public.shipment_change_request_status_v1(v_ship);
    v_state := 'allowed';
  EXCEPTION
    WHEN insufficient_privilege THEN v_state := SQLSTATE;
  END;
  -- The operator queue reads public.support_cases under tenant scope.
  SELECT sc.requester_channel INTO v_queue_channel FROM public.support_cases sc WHERE sc.id = v_case;
  RESET ROLE;
  RETURN NEXT is(v_state, '42501', 'a tenant operator cannot use the sender read');
  RETURN NEXT is(v_queue_channel, 'portal_sender', 'the tenant operator queue shows the sender request and who asked');

  -- 4. Other tenant operator cannot decide; own tenant operator rejects with a reason.
  PERFORM set_config('request.jwt.claim.sub', v_other_operator::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_other_operator, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_other_review := public.public_tracking_review_request_v1(jsonb_build_object(
    'support_case_id', v_case, 'decision', 'reject', 'reason', 'Cross-tenant attempt'
  ));
  RESET ROLE;
  RETURN NEXT is(v_other_review #>> '{error,code}', 'request_not_found', 'an other-tenant operator cannot see or decide the request');

  PERFORM set_config('request.jwt.claim.sub', v_operator::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_operator, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_reject := public.public_tracking_review_request_v1(jsonb_build_object(
    'support_case_id', v_case, 'decision', 'reject', 'reason', 'Gate is closed on that street'
  ));
  RESET ROLE;
  RETURN NEXT is(v_reject->>'outcome', 'rejected', 'the tenant operator decides the sender request through the existing review');

  -- 5. Own sender reads the decision and may ask again.
  PERFORM set_config('request.jwt.claim.sub', v_sender_user::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_sender_user, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_status_after := public.shipment_change_request_status_v1(v_ship);
  v_resubmit := public.shipment_change_request_submit_v1(jsonb_build_object(
    'shipment_id', v_ship, 'request_type', 'location_change',
    'client_request_id', gen_random_uuid(), 'payload', v_payload
  ));
  RESET ROLE;
  v_row := v_status_after->'requests'->0;
  RETURN NEXT ok(
    v_row->>'support_case_id' = v_case::text
    AND v_row->>'state' = 'rejected'
    AND v_row->>'decision_reason' = 'Gate is closed on that street'
    AND v_row ? 'resolved_at',
    'own sender sees the rejection and the operator''s reason'
  );
  RETURN NEXT ok(
    (v_resubmit->>'submitted')::boolean AND v_resubmit->>'support_case_id' <> v_case::text,
    'after a decision the sender can submit a new request'
  );

  -- 6. Recipient-originated requests on the same shipment: status only, no private input.
  INSERT INTO public.support_cases (
    id, organization_id, client_id, sender_id, resource_type, resource_id,
    status, status_reason, priority, opened_at, resolved_at, metadata
  )
  VALUES
    (
      v_recipient_open_case, v_org, v_client, v_sender, 'shipment', v_ship,
      'open', NULL, 'medium', workflow_now(), NULL,
      jsonb_build_object(
        'source', 'public_tracking', 'request_type', 'reschedule_date', 'request_outcome', 'pending_review',
        'requester_channel', 'public_tracking', 'recipient_id', v_recipient,
        'notes', 'Recipient private note',
        'requested_snapshot', jsonb_build_object('promised_delivery_date', '2030-01-02')
      )
    ),
    (
      v_recipient_rejected_case, v_org, v_client, v_sender, 'shipment', v_ship,
      'resolved', 'rejected', 'medium', workflow_now(), workflow_now(),
      jsonb_build_object(
        'source', 'public_tracking', 'request_type', 'location_change', 'request_outcome', 'rejected',
        'requester_channel', 'public_tracking', 'recipient_id', v_recipient,
        'notes', 'Recipient private note', 'review_reason', 'Recipient-facing reason',
        'requested_snapshot', jsonb_build_object('address', jsonb_build_object('raw_input', 'Recipient private address'))
      )
    );

  SET LOCAL ROLE authenticated;
  v_status_recipient := public.shipment_change_request_status_v1(v_ship);
  v_pending_reschedule := public.shipment_change_request_submit_v1(jsonb_build_object(
    'shipment_id', v_ship, 'request_type', 'reschedule_date',
    'client_request_id', gen_random_uuid(), 'payload', jsonb_build_object('requested_date', '2030-01-03')
  ));
  RESET ROLE;

  RETURN NEXT ok(
    EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_status_recipient->'requests') AS item
       WHERE item->>'support_case_id' = v_recipient_open_case::text
         AND item->>'requested_by' = 'recipient'
         AND item->>'state' = 'pending_review'
         AND NOT (item ? 'requested_value')
    )
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_status_recipient->'requests') AS item
       WHERE item->>'support_case_id' = v_recipient_rejected_case::text
         AND item->>'requested_by' = 'recipient'
         AND item->>'state' = 'rejected'
         AND NOT (item ? 'requested_value')
         AND NOT (item ? 'decision_reason')
    ),
    'recipient requests show kind, state and time only'
  );
  RETURN NEXT ok(
    position('Recipient private' IN v_status_recipient::text) = 0
    AND position('Recipient-facing reason' IN v_status_recipient::text) = 0,
    'the sender read never carries the recipient''s notes, address input or review reason'
  );
  RETURN NEXT is(
    v_pending_reschedule #>> '{error,code}',
    'request_already_pending',
    'the pending guard also counts a recipient request of the same kind'
  );
END;
$test$;

SELECT * FROM pg_temp.shipment_change_request_sender_checks();
SELECT * FROM finish();
ROLLBACK;
