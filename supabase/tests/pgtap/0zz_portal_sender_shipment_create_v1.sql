-- pgTAP: shipments.create lets a Portal sender add a shipment in its own scope and nothing else.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

-- Capability and grants.
SELECT is(
  (SELECT array_agg(DISTINCT role_item->>'key' ORDER BY role_item->>'key')
     FROM public.settings s
     JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     CROSS JOIN LATERAL jsonb_array_elements(
       CASE WHEN jsonb_typeof(sv.value->'roles') = 'array' THEN sv.value->'roles' ELSE '[]'::jsonb END
     ) AS role_item
    WHERE s.category = 'access_control_policy'
      AND role_item->'capability_keys' ? 'shipments.create'),
  ARRAY['client_admin', 'sender_user'],
  'only sender_user and client_admin hold shipments.create'
);
SELECT is(
  (SELECT count(*)::INT
     FROM public.settings s
     JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     CROSS JOIN LATERAL jsonb_array_elements(
       CASE WHEN jsonb_typeof(sv.value->'roles') = 'array' THEN sv.value->'roles' ELSE '[]'::jsonb END
     ) AS role_item
    WHERE s.category = 'access_control_policy'
      AND role_item->>'key' IN ('client_admin', 'sender_user')
      AND NOT (role_item->'capability_keys' ? 'shipments.create'
        AND NOT role_item->'capability_keys' ? 'shipments.write')),
  0,
  'every policy that defines the roles grants create without write'
);
SELECT ok(
  EXISTS (
    SELECT 1 FROM public.lookup_values lv
    JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
    WHERE ld.category = 'rbac_permission' AND lv.value = 'shipments.create' AND lv.status = 'active'
  ),
  'shipments.create is an active RBAC permission'
);
SELECT ok(
  has_function_privilege('authenticated', 'public.shipment_create_options_v1()', 'EXECUTE')
  AND has_function_privilege('authenticated', 'api.shipment_create_options_v1()', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.shipment_create_options_v1()', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'api.shipment_create_options_v1()', 'EXECUTE'),
  'the create options read is for signed-in callers only'
);
SELECT ok(
  NOT has_function_privilege('authenticated', 'public.recipient_same_number_ids_v1(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.shipment_create_recipient_v1(jsonb,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.shipment_create_cod_v1(jsonb,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.shipment_create_currency_v1(uuid)', 'EXECUTE'),
  'the validators and the same-number lookup are owner-only'
);

CREATE FUNCTION pg_temp.act_as(p_user UUID) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::TEXT, TRUE);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::TEXT, TRUE);
END;
$$;

CREATE FUNCTION pg_temp.create_sql(p_metadata JSONB, p_extra TEXT DEFAULT '') RETURNS TEXT LANGUAGE sql AS $$
  SELECT format('SELECT api.ui_create_shipment_v1(p_metadata => %L::jsonb%s)', p_metadata, p_extra);
$$;

CREATE FUNCTION pg_temp.held_back(p_client UUID, p_phone TEXT) RETURNS BOOLEAN[] LANGUAGE sql AS $$
  SELECT array_agg((public.should_skip_outbound_call_for_opt_out(
           'comms_whatsapp', NULL, jsonb_build_object('recipient_id', r.id))->>'skip')::BOOLEAN)
    FROM public.recipients r
   WHERE r.client_id = p_client AND r.phone_number = p_phone;
$$;

CREATE FUNCTION pg_temp.message_sql(p_client UUID, p_phone TEXT) RETURNS TEXT LANGUAGE sql AS $$
  SELECT format('SELECT public.enqueue_comms_whatsapp(gen_random_uuid(), %L, ''Hello'', NULL, NULL, %L)', p_phone, jsonb_build_object('client_id', p_client));
$$;

CREATE FUNCTION pg_temp.portal_sender_shipment_create_checks()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_other_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_sibling_client UUID := gen_random_uuid();
  v_other_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid();
  v_sibling_sender UUID := gen_random_uuid();
  v_inactive_sender UUID := gen_random_uuid();
  v_foreign_sender UUID := gen_random_uuid();
  v_sender_user UUID := gen_random_uuid();
  v_sibling_user UUID := gen_random_uuid();
  v_inactive_user UUID := gen_random_uuid();
  v_client_user UUID := gen_random_uuid();
  v_tenant_creator UUID := gen_random_uuid();
  v_operator UUID := gen_random_uuid();
  v_viewer UUID := gen_random_uuid();
  v_policy JSONB;
  v_policy_version INT;
  v_address JSONB := '{"line1":"Building 7","city":"Riyadh","district":"Olaya"}';
  v_base JSONB;
  v_result JSONB;
  v_again JSONB;
  v_sibling_result JSONB;
  v_preview JSONB;
  v_operator_result JSONB;
  v_legacy_result JSONB;
  v_options JSONB;
  v_ship public.shipments;
  v_recipient public.recipients;
  v_before TEXT;
  v_rows INT;
  v_case RECORD;
  v_shared UUID;
  v_owned UUID;
BEGIN
  v_base := jsonb_build_object(
    'recipient', jsonb_build_object('name', 'Recipient  One', 'phone', '0500004401', 'email', 'one@example.invalid'),
    'cod', jsonb_build_object('amount', 150.5),
    'destination_address', v_address
  );

  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'Portal create fixture', 'portal-create-' || id FROM unnest(ARRAY[v_org, v_other_org]) AS o(id);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Client', 'portal-create-' || v_client, 'active'),
    (v_sibling_client, v_org, 'Sibling client', 'portal-create-' || v_sibling_client, 'active'),
    (v_other_client, v_other_org, 'Other client', 'portal-create-' || v_other_client, 'active');
  INSERT INTO public.senders (id, client_id, name, status) VALUES
    (v_sender, v_client, 'Own sender', 'active'),
    (v_sibling_sender, v_client, 'Sibling sender', 'active'),
    (v_inactive_sender, v_client, 'Inactive sender', 'inactive'),
    (v_foreign_sender, v_other_client, 'Foreign sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (v_sender_user, v_org, v_sender_user || '@example.invalid', 'Sender user', 'sender_user', 'active', 'sender', v_sender),
    (v_sibling_user, v_org, v_sibling_user || '@example.invalid', 'Sibling user', 'sender_user', 'active', 'sender', v_sibling_sender),
    (v_inactive_user, v_org, v_inactive_user || '@example.invalid', 'Inactive sender user', 'sender_user', 'active', 'sender', v_inactive_sender),
    (v_client_user, v_org, v_client_user || '@example.invalid', 'Client admin', 'client_admin', 'active', 'client', v_client),
    (v_tenant_creator, v_org, v_tenant_creator || '@example.invalid', 'Tenant-scoped creator', 'sender_user', 'active', 'tenant', NULL),
    (v_operator, v_org, v_operator || '@example.invalid', 'Operator', 'ops_admin', 'active', 'tenant', NULL),
    (v_viewer, v_org, v_viewer || '@example.invalid', 'Finance viewer', 'finance_viewer', 'active', 'tenant', NULL);
  INSERT INTO public.recipients (organization_id, client_id, name, phone_number, email)
  VALUES (v_org, v_client, 'Shared recipient', '+966500004401', 'shared@example.invalid');
  INSERT INTO public.recipient_preferences (recipient_id, channel, language, opted_out, opted_out_at)
  SELECT id, 'whatsapp', 'en', TRUE, now() FROM public.recipients
   WHERE client_id = v_client AND name = 'Shared recipient';

  -- 1. Own sender: recipient and cash on delivery are stored once, in their own columns.
  PERFORM pg_temp.act_as(v_sender_user);
  SET LOCAL ROLE authenticated;
  v_options := api.shipment_create_options_v1();
  v_result := api.ui_create_shipment_v1(
    p_status => 'delivered',
    p_client_reference_number => 'PORTAL-1',
    p_metadata => v_base || '{"source":"spoofed","is_test":true,"priority_score":99}'
  );
  RETURN NEXT ok(
    (api.ui_shipment_create_readback_v1((v_result->>'shipment_id')::UUID, (v_result->>'workflow_run_id')::UUID, (v_result->>'correlation_id')::UUID)->>'visible')::BOOLEAN,
    'the sender can read back its new shipment'
  );
  v_again := api.ui_create_shipment_v1(p_client_reference_number => 'portal-1', p_metadata => v_base || '{"cod":{"amount":1}}');
  RESET ROLE;
  SELECT * INTO v_ship FROM public.shipments WHERE id = (v_result->>'shipment_id')::UUID;
  SELECT * INTO v_recipient FROM public.recipients WHERE id = v_ship.recipient_id;
  RETURN NEXT is(v_result->>'status', 'shipment_created', 'an own-sender create completes');
  RETURN NEXT is(
    jsonb_build_array(v_ship.organization_id, v_ship.client_id, v_ship.sender_id, v_ship.status, v_ship.cod_amount, v_ship.cod_currency),
    jsonb_build_array(v_org, v_client, v_sender, 'pending', 150.5, 'SAR'),
    'scope comes from the session, status is the default and cod is stored'
  );
  RETURN NEXT ok(v_ship.tracking_number IS NOT NULL AND v_ship.destination_address_id IS NOT NULL, 'tracking and address are assigned');
  RETURN NEXT is(
    jsonb_build_array(v_recipient.name, v_recipient.phone_number, v_recipient.email, v_recipient.owner_sender_id),
    jsonb_build_array('Recipient One', '+966500004401', 'one@example.invalid', v_sender),
    'the recipient holds what the sender typed, not the shared recipient with that phone'
  );
  RETURN NEXT ok(
    NOT v_ship.metadata ?| ARRAY['recipient', 'cod', 'is_test', 'priority_score']
      AND v_ship.metadata->>'source' = 'ui.manual_create' AND v_ship.metadata::TEXT NOT LIKE '%500004401%',
    'contact data and unknown keys stay out of shipment metadata'
  );
  RETURN NEXT ok(
    NOT EXISTS (SELECT 1 FROM public.workflow_runs WHERE id = (v_result->>'workflow_run_id')::UUID AND context::TEXT LIKE '%500004401%'),
    'the finished run no longer carries the contact details'
  );
  RETURN NEXT ok(
    (public.should_skip_outbound_call_for_opt_out('comms_whatsapp', v_ship.id, '{}'::jsonb)->>'skip')::BOOLEAN,
    'an existing opt-out for the phone applies to the new recipient row'
  );
  RETURN NEXT is(v_again, jsonb_build_object(
      'status', 'shipment_exists', 'operation', 'reused_client_reference', 'client_reference_number', 'portal-1',
      'shipment_id', v_ship.id, 'tracking_number', v_ship.tracking_number
    ), 'repeating an own reference returns the existing shipment');
  RETURN NEXT is(
    (SELECT to_jsonb(s) FROM public.shipments s WHERE s.id = v_ship.id), to_jsonb(v_ship),
    'and leaves it unchanged'
  );
  RETURN NEXT ok(
    jsonb_array_length(v_options->'service_offerings') > 0 AND v_options#>>'{cod,currency}' = 'SAR'
      AND NOT v_options->'service_offerings'->0 ?| ARRAY['metadata', 'branch_id', 'organization_id'],
    'the sender can list service names without prices or branches'
  );

  -- 2. A service from the list, same recipient again, and a preview.
  SET LOCAL ROLE authenticated;
  v_again := api.ui_create_shipment_v1(p_metadata => (v_base - 'cod')
    || jsonb_build_object('service_offering_id', v_options#>>'{service_offerings,0,id}'));
  v_preview := api.ui_create_shipment_v1(p_metadata => v_base || '{"ui":{"dry_run":true}}');
  RESET ROLE;
  RETURN NEXT is(
    (SELECT jsonb_build_array(recipient_id, cod_amount) FROM public.shipments WHERE id = (v_again->>'shipment_id')::UUID),
    jsonb_build_array(v_recipient.id, NULL),
    'the same recipient details are reused and cod stays optional'
  );
  RETURN NEXT is(
    jsonb_build_array(v_preview->>'status', v_preview#>>'{recipient,phone}', v_preview#>'{cod,amount}', v_preview ? 'shipment_id'),
    jsonb_build_array('shipment_create_preview', '+966500004401', 150.5, FALSE),
    'a preview validates and creates nothing'
  );

  -- 3. A sibling sender with the same phone and reference learns and changes nothing.
  v_before := to_jsonb(v_ship)::TEXT;
  PERFORM pg_temp.act_as(v_sibling_user);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(
    pg_temp.create_sql(v_base, ', p_client_reference_number => ''PORTAL-1'''),
    '23505', 'client_reference_in_use', 'another sender''s reference is refused without its details'
  );
  v_sibling_result := api.ui_create_shipment_v1(p_metadata => jsonb_set(v_base, '{recipient}', '{"name":"Someone else","phone":"+966 50 000 4401"}'));
  SELECT count(*)::INT INTO v_rows FROM public.recipients WHERE name IN ('Recipient One', 'Shared recipient');
  RETURN NEXT is(v_rows, 0, 'a known phone does not reveal another sender''s recipient');
  RETURN NEXT is((SELECT array_agg(name) FROM public.recipients), ARRAY['Someone else'], 'the sibling sees only what it entered');
  RETURN NEXT throws_ok(
    pg_temp.create_sql(v_base, format(', p_sender_id => %L', v_sender)),
    'P0001', 'ui_create_shipment_v1 sender scope cannot create for another sender', 'a sender cannot create for a sibling sender'
  );
  RESET ROLE;
  RETURN NEXT is((SELECT to_jsonb(s)::TEXT FROM public.shipments s WHERE s.id = v_ship.id), v_before, 'the first sender''s shipment is unchanged');
  RETURN NEXT is(
    (SELECT name FROM public.recipients WHERE id = v_recipient.id), 'Recipient One', 'and so is its recipient'
  );

  -- 4. Scope denials.
  PERFORM pg_temp.act_as(v_sender_user);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(
    pg_temp.create_sql(v_base, format(', p_client_id => %L', v_sibling_client)),
    'P0001', 'ui_create_shipment_v1 sender must belong to the selected client', 'a sender cannot create for another client'
  );
  RETURN NEXT throws_ok(
    pg_temp.create_sql(v_base, format(', p_sender_id => %L', v_foreign_sender)),
    'P0001', 'ui_create_shipment_v1 sender scope cannot create for another sender', 'a sender cannot create in another tenant'
  );
  RESET ROLE;
  PERFORM pg_temp.act_as(v_inactive_user);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(pg_temp.create_sql(v_base), '42501', 'ui_create_shipment_v1 sender is inactive', 'an inactive sender is denied');
  RESET ROLE;
  PERFORM pg_temp.act_as(v_tenant_creator);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(pg_temp.create_sql(v_base, format(', p_client_id => %L', v_client)),
    '42501', 'shipment_create_scope_required', 'the create permission needs a client or sender scope');
  RESET ROLE;
  PERFORM pg_temp.act_as(v_viewer);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(pg_temp.create_sql(v_base, format(', p_client_id => %L', v_client)),
    '42501', 'Capability denied: shipments.write', 'a role with neither permission is denied');
  RETURN NEXT throws_ok('SELECT api.shipment_create_options_v1()',
    '42501', 'Capability denied: shipments.create', 'and cannot read the create options');
  RESET ROLE;

  -- 5. Client admin: own client only, any of its senders.
  PERFORM pg_temp.act_as(v_client_user);
  SET LOCAL ROLE authenticated;
  v_again := api.ui_create_shipment_v1(p_sender_id => v_sibling_sender, p_metadata => v_base);
  RETURN NEXT is(v_again->>'status', 'shipment_created', 'a client admin can create for its own sender');
  RETURN NEXT throws_ok(pg_temp.create_sql(v_base, format(', p_client_id => %L', v_sibling_client)),
    'P0001', 'ui_create_shipment_v1 client scope cannot create for another client', 'a client admin cannot create for another client');
  RETURN NEXT throws_ok(
    pg_temp.create_sql(v_base, format(', p_client_reference_number => ''PORTAL-1'', p_sender_id => %L', v_sibling_sender)),
    '23505', 'client_reference_in_use', 'a client admin cannot reuse a reference across senders');
  RESET ROLE;
  RETURN NEXT is(
    (SELECT r.owner_sender_id FROM public.shipments s JOIN public.recipients r ON r.id = s.recipient_id WHERE s.id = (v_again->>'shipment_id')::UUID),
    v_sibling_sender, 'its recipient belongs to the sender that will see it');

  -- 6. Validation: one code per problem, nothing written.
  SELECT count(*)::INT INTO v_rows FROM public.shipments WHERE client_id = v_client;
  PERFORM pg_temp.act_as(v_sender_user);
  SET LOCAL ROLE authenticated;
  FOR v_case IN
    SELECT * FROM (VALUES
      (v_base - 'recipient', '', 'recipient_required'),
      (v_base || '{"recipient":"x"}', '', 'recipient_invalid'),
      (v_base || '{"recipient":{"name":"  ","phone":"0500004401"}}', '', 'recipient_name_required'),
      (jsonb_set(v_base, '{recipient,name}', to_jsonb(repeat('n', 121))), '', 'recipient_name_too_long'),
      (v_base || '{"recipient":{"name":"N"}}', '', 'recipient_phone_required'),
      (v_base || '{"recipient":{"name":"N","phone":"12"}}', '', 'recipient_phone_invalid'),
      (v_base || '{"recipient":{"name":"N","phone":"500004401"}}', '', 'recipient_phone_invalid'),
      (v_base || '{"recipient":{"name":"N","phone":"0500004401 ext"}}', '', 'recipient_phone_invalid'),
      (jsonb_set(v_base, '{recipient,email}', '"nope"'), '', 'recipient_email_invalid'),
      (v_base || '{"cod":5}', '', 'cod_invalid'),
      (v_base || '{"cod":{}}', '', 'cod_amount_invalid'),
      (v_base || '{"cod":{"amount":0}}', '', 'cod_amount_invalid'),
      (v_base || '{"cod":{"amount":-5}}', '', 'cod_amount_invalid'),
      (v_base || '{"cod":{"amount":"1e3"}}', '', 'cod_amount_invalid'),
      (v_base || '{"cod":{"amount":1.005}}', '', 'cod_amount_invalid'),
      (v_base || '{"cod":{"amount":100000.01}}', '', 'cod_amount_too_large'),
      (v_base || '{"cod":{"amount":5,"currency":"USD"}}', '', 'cod_currency_invalid'),
      (v_base - 'destination_address', '', 'destination_address_required'),
      (v_base || '{"destination_address":{"line1":"x"}}', '', 'destination_address requires line1 and city'),
      (v_base || '{"recipient_id":"00000000-0000-4000-8000-000000000000"}', '', 'shipment_create_field_not_allowed'),
      (v_base || '{"cod_amount":5}', '', 'shipment_create_field_not_allowed'),
      (v_base, ', p_tracking_number => ''T-1''', 'shipment_create_identifier_not_allowed'),
      (v_base, ', p_carrier_reference_number => ''C-1''', 'shipment_create_identifier_not_allowed'),
      (v_base || jsonb_build_object('note', repeat('x', 17000)), '', 'shipment_create_input_too_long')
    ) AS cases(metadata, extra, message)
  LOOP
    RETURN NEXT throws_ok(pg_temp.create_sql(v_case.metadata, v_case.extra), '22023', v_case.message, 'rejected: ' || v_case.message);
  END LOOP;

  -- 7. The permission does not reach any other shipment change.
  RETURN NEXT ok(
    NOT public.user_has_resource_capability_v1('shipments', 'write') AND NOT public.user_has_resource_capability_v1('shipments', 'delete'),
    'create does not imply write or delete'
  );
  RETURN NEXT throws_ok(
    format('SELECT api.shipment_amend_cancel_v1(%L::jsonb)', jsonb_build_object(
      'shipment_id', v_ship.id, 'operation', 'cancel', 'reason', 'test', 'client_request_id', gen_random_uuid())),
    '42501', NULL, 'a sender still cannot cancel its shipment');
  RETURN NEXT throws_ok(
    format('SELECT api.shipment_amend_cancel_v1(%L::jsonb)', jsonb_build_object(
      'shipment_id', v_ship.id, 'operation', 'address', 'reason', 'test', 'client_request_id', gen_random_uuid(), 'address', v_address)),
    '42501', NULL, 'a sender still cannot amend its shipment');
  UPDATE public.shipments SET status = 'delivered' WHERE id = v_ship.id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN NEXT is(v_rows, 0, 'a sender still cannot update the shipment row');
  DELETE FROM public.shipments WHERE id = v_ship.id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN NEXT is(v_rows, 0, 'a sender still cannot delete the shipment row');
  RETURN NEXT throws_ok(
    format('SELECT api.ui_create_manual_shipment_intake_v1(%L::jsonb)', jsonb_build_object(
      'client_id', v_client, 'sender_id', v_sender, 'new_recipient', '{"name":"N","phone_number":"+966500004499"}'::jsonb,
      'destination_address', v_address)),
    '42501', NULL, 'the staff intake path stays closed');
  RESET ROLE;
  RETURN NEXT is(
    (SELECT to_jsonb(s)::TEXT FROM public.shipments s WHERE s.id = v_ship.id), v_before, 'the shipment is still as created');

  -- 8. Callers with shipments.write keep their behaviour.
  PERFORM pg_temp.act_as(v_operator);
  SET LOCAL ROLE authenticated;
  v_legacy_result := api.ui_create_shipment_v1(
    p_client_id => v_client, p_sender_id => v_sender, p_tracking_number => 'OPS-' || left(v_client::TEXT, 8), p_status => 'pending',
    p_client_reference_number => 'OPS-1', p_carrier_reference_number => 'CAR-1',
    p_metadata => '{"cod_amount":20,"cod_currency":"SAR","custom":"kept"}');
  v_again := api.ui_create_shipment_v1(
    p_client_id => v_client, p_sender_id => v_sibling_sender, p_client_reference_number => 'OPS-1', p_metadata => '{}');
  v_operator_result := api.ui_create_shipment_v1(p_client_id => v_client, p_metadata => v_base);
  RETURN NEXT throws_ok(
    pg_temp.create_sql(v_base || jsonb_build_object('recipient_id', v_recipient.id), format(', p_client_id => %L', v_client)),
    '22023', 'recipient_ambiguous', 'staff cannot send both a recipient and a recipient id');
  RESET ROLE;
  RETURN NEXT is(
    (SELECT jsonb_build_array(tracking_number, carrier_reference_number, cod_amount, recipient_id, metadata->>'custom')
       FROM public.shipments WHERE id = (v_legacy_result->>'shipment_id')::UUID),
    jsonb_build_array('OPS-' || left(v_client::TEXT, 8), 'CAR-1', 20, NULL, 'kept'),
    'an operator create without the new objects is unchanged');
  RETURN NEXT is(
    jsonb_build_array(v_again->>'shipment_id', v_again->>'operation'),
    jsonb_build_array(v_legacy_result->>'shipment_id', 'reused_client_reference'),
    'operator duplicate reuse is unchanged');
  RETURN NEXT is(
    (SELECT jsonb_build_array(r.name, r.owner_sender_id) FROM public.shipments s JOIN public.recipients r ON r.id = s.recipient_id
      WHERE s.id = (v_operator_result->>'shipment_id')::UUID),
    jsonb_build_array('Shared recipient', NULL),
    'without a sender the client-wide recipient is still matched by phone');

  -- 9. Consent changes reach every row for the phone.
  PERFORM public.set_recipient_opt_out(v_recipient.id, 'whatsapp', FALSE);
  RETURN NEXT is(pg_temp.held_back(v_client, '+966500004401'), ARRAY[FALSE, FALSE, FALSE, FALSE],
    'opting in on one row applies to all recipient rows with the number');

  -- 10. An opt-out holds for the number, whichever row it is recorded on and whichever row comes later.
  RETURN NEXT is(
    (SELECT array_agg(DISTINCT (owner_sender_id IS NULL) = (phone_number_normalized IS NOT NULL)) FROM public.recipients WHERE client_id = v_client),
    ARRAY[TRUE], 'only client-wide rows hold the client-wide phone key');
  PERFORM public.set_recipient_opt_out(v_recipient.id, 'whatsapp', TRUE);
  RETURN NEXT is(pg_temp.held_back(v_client, '+966500004401'), ARRAY[TRUE, TRUE, TRUE, TRUE],
    'an opt-out on one sender''s row reaches the shared row and the other senders');
  PERFORM public.set_recipient_opt_out(v_recipient.id, 'whatsapp', FALSE);
  SELECT id INTO v_shared FROM public.recipients WHERE client_id = v_client AND name = 'Shared recipient';
  PERFORM public.set_recipient_opt_out(v_shared, 'WhatsApp', TRUE);
  RETURN NEXT is(pg_temp.held_back(v_client, '+966500004401'), ARRAY[TRUE, TRUE, TRUE, TRUE],
    'an opt-out on the shared row reaches every sender''s row');
  RETURN NEXT ok(
    (public.should_skip_outbound_call_for_opt_out('comms_whatsapp', v_ship.id, '{}'::jsonb)->>'skip')::BOOLEAN,
    'a message for the sender''s shipment is held back');

  INSERT INTO public.recipients (organization_id, client_id, name, phone_number, owner_sender_id)
  VALUES (v_org, v_client, 'Owned first', '+966500004402', v_sender) RETURNING id INTO v_owned;
  PERFORM public.set_recipient_opt_out(v_owned, 'whatsapp', TRUE);
  INSERT INTO public.recipients (organization_id, client_id, name, phone_number)
  VALUES (v_org, v_client, 'Shared later', '+966500004402') RETURNING id INTO v_shared;
  INSERT INTO public.recipients (organization_id, client_id, name, phone_number, owner_sender_id)
  VALUES (v_org, v_client, 'Sibling later', '+966500004402', v_sibling_sender),
         (v_org, v_client, 'Moves to the number', '+966500004403', v_sibling_sender);
  RETURN NEXT is(pg_temp.held_back(v_client, '+966500004402'), ARRAY[TRUE, TRUE, TRUE],
    'shared and sibling rows added after an owned opt-out start opted out');
  RETURN NEXT is(pg_temp.held_back(v_client, '+966500004403'), ARRAY[FALSE], 'another number is unaffected');
  UPDATE public.recipients SET phone_number = '+966500004402' WHERE client_id = v_client AND phone_number = '+966500004403';
  RETURN NEXT is(pg_temp.held_back(v_client, '+966500004402'), ARRAY[TRUE, TRUE, TRUE, TRUE],
    'a row whose phone changes to an opted-out number is opted out');

  INSERT INTO public.recipients (organization_id, client_id, name, phone_number)
  VALUES (v_org, v_client, 'Shared again', '+966500004402')
  ON CONFLICT (client_id, phone_number_normalized) WHERE phone_number_normalized IS NOT NULL
  DO UPDATE SET updated_at = now()
  RETURNING id INTO v_owned;
  RETURN NEXT is(v_owned, v_shared, 'the client-wide phone key still resolves to the one shared row');
  RETURN NEXT throws_ok(
    format('INSERT INTO public.recipients (organization_id, client_id, name, phone_number) VALUES (%L, %L, ''Duplicate'', ''+966500004402'')', v_org, v_client),
    '23505', NULL, 'and still refuses a second shared row');

  -- A free-text message needs a reply window on any row for the number. Past that check the missing provider is reported.
  INSERT INTO public.recipients (organization_id, client_id, name, phone_number, owner_sender_id)
  VALUES (v_org, v_client, 'Owned only', '+966500004404', v_sender) RETURNING id INTO v_owned;
  RETURN NEXT throws_ok(pg_temp.message_sql(v_client, '966500004404'),
    'P0001', 'whatsapp_session_missing', 'a number with only a sender-owned row is found, without a reply window');
  PERFORM public.touch_recipient_channel_session(v_owned, 'whatsapp', now());
  INSERT INTO public.recipients (organization_id, client_id, name, phone_number, created_at)
  VALUES (v_org, v_client, 'Shared newest', '+966500004404', now() + interval '1 minute');
  RETURN NEXT throws_ok(pg_temp.message_sql(v_client, '966500004404'),
    'P0001', 'provider_missing_for_auth_config', 'a reply window on a sender-owned row also serves the shared row');

  -- 11. A phone search finds shipments held by owned rows, inside the caller's scope only.
  PERFORM pg_temp.act_as(v_operator);
  RETURN NEXT ok(
    ARRAY[v_ship.id, (v_sibling_result->>'shipment_id')::UUID, (v_operator_result->>'shipment_id')::UUID]
      <@ public.ui_search_shipment_identifier_ids_v1(ARRAY['+966 50 000 4401']),
    'staff find shared and sender-owned recipients by phone');
  PERFORM pg_temp.act_as(v_sibling_user);
  RETURN NEXT ok(
    public.ui_search_shipment_identifier_ids_v1(ARRAY['+966500004401']) @> ARRAY[(v_sibling_result->>'shipment_id')::UUID]
      AND NOT public.ui_search_shipment_identifier_ids_v1(ARRAY['+966500004401']) @> ARRAY[v_ship.id],
    'a sender finds its own shipment by phone and not another sender''s');
END;
$test$;

SELECT * FROM pg_temp.portal_sender_shipment_create_checks();
SELECT * FROM finish();
ROLLBACK;
