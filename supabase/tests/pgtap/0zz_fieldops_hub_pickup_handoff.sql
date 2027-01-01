BEGIN;
SET search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(182);

CREATE FUNCTION pg_temp.hub_actor(p_actor uuid)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_actor::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_actor, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
END;
$$;
GRANT EXECUTE ON FUNCTION pg_temp.hub_actor(uuid) TO authenticated;

CREATE FUNCTION pg_temp.test_hub_pickup_handoff()
RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_foreign uuid := gen_random_uuid();
  v_branch uuid := gen_random_uuid();
  v_other_branch uuid := gen_random_uuid();
  v_foreign_branch uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_sender uuid := gen_random_uuid();
  v_recipient uuid := gen_random_uuid();
  v_counter uuid := gen_random_uuid();
  v_supervisor uuid := gen_random_uuid();
  v_recovery_challenge uuid;
  v_other_challenge uuid;
  v_other_attempts smallint;
  v_recovery_dispatch uuid;
  v_recovery_code text;
  v_peer uuid := gen_random_uuid();
  v_other_staff uuid := gen_random_uuid();
  v_foreign_staff uuid := gen_random_uuid();
  v_driver uuid := gen_random_uuid();
  v_customer uuid := gen_random_uuid();
  v_ungranted uuid := gen_random_uuid();
  v_inactive uuid := gen_random_uuid();
  v_expired uuid := gen_random_uuid();
  v_revoked uuid := gen_random_uuid();
  v_provider uuid := gen_random_uuid();
  v_mapping uuid := gen_random_uuid();
  v_shipments uuid[] := ARRAY[gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid()];
  v_box uuid := gen_random_uuid();
  v_retry_shipment uuid := gen_random_uuid();
  v_ungranted_shipment uuid := gen_random_uuid();
  v_ungranted_pickup uuid;
  v_dispatches uuid[] := ARRAY[]::uuid[];
  v_reissue record;
  v_previous_dispatch uuid;
  v_previous_attempts smallint;
  v_replacement_dispatch uuid;
  v_replacement_code text;
  v_retry_id uuid;
  v_retry_job uuid;
  v_ids uuid[];
  v_codes text[] := ARRAY[]::text[];
  v_phone text := concat('+1', '202', '555', '0100');
  v_request uuid := gen_random_uuid();
  v_other_request uuid := gen_random_uuid();
  v_receipt jsonb;
  v_latin_digits text := (SELECT string_agg(d::text, '' ORDER BY d) FROM generate_series(0, 9) AS d);
  v_arabic_digits text := (SELECT string_agg(chr(1632 + d), '' ORDER BY d) FROM generate_series(0, 9) AS d);
  v_extended_arabic_digits text := (SELECT string_agg(chr(1776 + d), '' ORDER BY d) FROM generate_series(0, 9) AS d);
  v_call public.outbound_calls%ROWTYPE;
  v_queue jsonb;
  v_job record;
  v_body jsonb;
  v_scan record;
  v_wrong text;
  v_count int;
BEGIN
  INSERT INTO public.organizations(id, name, slug)
  SELECT id, 'Hub fixture', 'hub-' || id FROM unnest(ARRAY[v_org, v_foreign]) AS t(id);
  INSERT INTO public.branches(id, organization_id, code, name, timezone, branch_type, metadata)
  SELECT id, org, left(id::text, 8), 'Hub fixture', 'UTC', 'warehouse', '{"pickup_enabled":true}'::jsonb
  FROM (VALUES (v_branch,v_org), (v_other_branch,v_org), (v_foreign_branch,v_foreign)) AS t(id,org);
  INSERT INTO public.clients(id, organization_id, name, slug)
  VALUES (v_client, v_org, 'Hub fixture', 'hub-' || v_client);
  INSERT INTO public.senders(id, client_id, name, brand_name, status)
  VALUES (v_sender, v_client, 'Hub fixture', 'Hub fixture', 'active');
  INSERT INTO public.recipients(id, organization_id, client_id, name, phone_number)
  VALUES (v_recipient, v_org, v_client, 'Hub fixture recipient', v_phone);
  INSERT INTO public.users(id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id)
  SELECT id, org, id || '@example.com', 'Hub fixture actor', kind, scope, scope_id
  FROM (VALUES (v_counter,v_org,'ops_admin','tenant',NULL::uuid), (v_peer,v_org,'ops_admin','tenant',NULL),
    (v_other_staff,v_org,'ops_admin','tenant',NULL), (v_foreign_staff,v_foreign,'ops_admin','tenant',NULL),
    (v_supervisor,v_org,'ops_admin','tenant',NULL), (v_driver,v_org,'driver','tenant',NULL), (v_customer,v_org,'client_admin','client',v_client),
    (v_ungranted,v_org,'ops_admin','tenant',NULL),
    (v_inactive,v_org,'ops_admin','tenant',NULL), (v_expired,v_org,'ops_admin','tenant',NULL),
    (v_revoked,v_org,'ops_admin','tenant',NULL)
  ) AS t(id,org,kind,scope,scope_id);

  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['warehouse_operator','ops_admin','driver','supervisor'], v_counter);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_foreign, ARRAY['warehouse_operator','supervisor'], v_foreign_staff);
  INSERT INTO public.rbac_user_role_assignments(organization_id,user_id,role_id)
  SELECT r.organization_id,a.user_id,r.id FROM public.rbac_roles r
  JOIN (VALUES (v_counter,v_org,'warehouse_operator'), (v_counter,v_org,'ops_admin'), (v_peer,v_org,'warehouse_operator'),
    (v_other_staff,v_org,'warehouse_operator'), (v_foreign_staff,v_foreign,'warehouse_operator'),
    (v_driver,v_org,'driver'), (v_driver,v_org,'warehouse_operator'), (v_ungranted,v_org,'ops_admin'),
    (v_inactive,v_org,'warehouse_operator'), (v_expired,v_org,'warehouse_operator'), (v_revoked,v_org,'warehouse_operator'),
    (v_supervisor,v_org,'supervisor'), (v_other_staff,v_org,'supervisor'), (v_foreign_staff,v_foreign,'supervisor'),
    (v_driver,v_org,'supervisor'), (v_inactive,v_org,'supervisor'), (v_expired,v_org,'supervisor'), (v_revoked,v_org,'supervisor')
  ) a(user_id,org,role_key) ON (r.organization_id,r.key) = (a.org,a.role_key);
  INSERT INTO public.branch_memberships(branch_id,user_id,role_key)
  VALUES (v_branch,v_counter,'warehouse_operator'), (v_branch,v_peer,'warehouse_operator'),
    (v_other_branch,v_other_staff,'warehouse_operator'), (v_foreign_branch,v_foreign_staff,'warehouse_operator'),
    (v_branch,v_driver,'driver'), (v_branch,v_driver,'warehouse_operator'), (v_branch,v_ungranted,'ops_admin'),
    (v_branch,v_inactive,'warehouse_operator'), (v_branch,v_expired,'warehouse_operator'),
    (v_branch,v_revoked,'warehouse_operator'),
    (v_branch,v_supervisor,'supervisor'), (v_other_branch,v_other_staff,'supervisor'),
    (v_foreign_branch,v_foreign_staff,'supervisor'), (v_branch,v_driver,'supervisor'),
    (v_branch,v_inactive,'supervisor'), (v_branch,v_expired,'supervisor'), (v_branch,v_revoked,'supervisor');
  UPDATE public.branch_memberships SET is_active = false WHERE user_id = v_inactive;
  UPDATE public.branch_memberships SET effective_from = now() - interval '2 days', effective_to = now() - interval '1 day'
  WHERE user_id = v_expired;
  UPDATE public.rbac_user_role_assignments SET revoked_at = now() WHERE user_id = v_revoked;

  INSERT INTO public.providers(id,organization_id,name,provider_type)
  VALUES (v_provider,v_org,'Synthetic SMS provider','comms');
  INSERT INTO public.mapping_configs(id,mapping_type,mapping_key,mapping_config,mapping_version)
  VALUES (v_mapping,'provider_response','hub-' || v_mapping,'{"success_path":"$.ok","field_mappings":{}}',1);
  INSERT INTO public.operation_templates(provider_id,handler_key,operation_name,method,url_template,mapping_config_id,call_type,body_template)
  VALUES (v_provider,'outbound_http','hub_sms','POST','https://example.invalid/send',v_mapping,'comms_sms',
    '{"to":"{{recipient_phone}}","message":"{{message_text}}"}');
  INSERT INTO public.shipments(id,organization_id,client_id,sender_id,recipient_id,tracking_number,service_type,status,metadata)
  SELECT id, v_org, v_client, v_sender, v_recipient, 'hub-' || id, 'delivery', 'pending',
    jsonb_build_object('recipient_delivery_option',jsonb_build_object('option','branch_pickup','branch_id',v_branch))
  FROM unnest(v_shipments) AS t(id);
  INSERT INTO public.shipment_boxes(id, shipment_id, organization_id, client_id, box_number, barcode, status)
  VALUES (v_box, v_shipments[1], v_org, v_client, 1, replace(upper(v_box::text), '-', '') || ':1', 'scanned');

  RETURN NEXT ok(NOT has_table_privilege('authenticated','public.fieldops_hub_pickups','SELECT'), 'Counter staff cannot read private verifier rows');
  RETURN NEXT ok(NOT has_function_privilege('authenticated','public.fieldops_hub_pickup_dispatch_body_v1(uuid,jsonb)','EXECUTE'), 'Counter staff cannot read dispatch codes');
  RETURN NEXT ok(NOT has_function_privilege('authenticated','public.fieldops_hub_pickup_key_v1()','EXECUTE'), 'Counter staff cannot read the signing key');
  RETURN NEXT ok(NOT has_function_privilege('anon','api.retry_fieldops_hub_pickup_code_v1(uuid)','EXECUTE'),
    'Anonymous callers cannot retry code delivery');
  RETURN NEXT ok(NOT has_function_privilege('anon','api.reissue_fieldops_hub_pickup_code_v1(uuid,uuid)','EXECUTE'),
    'Anonymous callers cannot reissue a code');
  RETURN NEXT ok(NOT has_function_privilege('service_role','api.reissue_fieldops_hub_pickup_code_v1(uuid,uuid)','EXECUTE'),
    'Service role has no client reissue grant');
  RETURN NEXT ok(NOT has_function_privilege('authenticated','public.fieldops_hub_pickup_retry_v1(uuid,uuid,boolean)','EXECUTE'),
    'Clients cannot call the internal retry helper');
  RETURN NEXT ok(NOT has_function_privilege('anon','api.recover_fieldops_hub_pickup_code_v1(uuid,uuid)','EXECUTE'),
    'Anonymous callers cannot recover a locked code');
  RETURN NEXT ok(NOT has_function_privilege('service_role','api.recover_fieldops_hub_pickup_code_v1(uuid,uuid)','EXECUTE'),
    'Service role has no client recovery grant');
  RETURN NEXT ok(NOT has_function_privilege('authenticated','public.fieldops_hub_pickup_manual_send_v1(uuid,uuid,text)','EXECUTE'),
    'Clients cannot call the internal manual send helper');
  RETURN NEXT ok(NOT has_function_privilege('authenticated','api.ui_apply_navigation_items_v1(jsonb,jsonb,text,uuid,uuid,text)','EXECUTE'),
    'Clients cannot call the internal navigation evaluator directly');

  PERFORM pg_temp.hub_actor(v_ungranted);
  v_body := '[{"capability":"hub_pickup.read"}]';
  RETURN NEXT is(public.ui_apply_navigation_items_v1(v_body, '{}', 'tenant', v_org, v_counter, 'ops_admin'),
    v_body, 'Navigation evaluates the requested counter user instead of the caller');
  PERFORM pg_temp.hub_actor(v_counter);
  -- The counter still has ops_admin, but only warehouse_operator holds the branch membership.
  UPDATE public.rbac_user_role_assignments a SET effective_from = now() + interval '1 microsecond'
  FROM public.rbac_roles r WHERE a.user_id = v_counter AND r.id = a.role_id AND r.key = 'warehouse_operator';
  RETURN NEXT is(ARRAY(SELECT public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.read', v_counter)),
    ARRAY[]::uuid[], 'a future warehouse assignment does not qualify the counter at any branch');
  UPDATE public.rbac_user_role_assignments a SET effective_from = now(), effective_to = now() + interval '1 microsecond'
  FROM public.rbac_roles r WHERE a.user_id = v_counter AND r.id = a.role_id AND r.key = 'warehouse_operator';
  RETURN NEXT is(ARRAY(SELECT public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.read', v_counter)),
    ARRAY[v_branch], 'at the inclusive start only the matching branch is visible');
  RETURN NEXT is(ARRAY(SELECT public.fieldops_hub_pickup_branches_v1(v_foreign, 'hub_pickup.read', v_counter)),
    ARRAY[]::uuid[], 'the effective assignment grants no branch in another tenant');
  UPDATE public.rbac_user_role_assignments a SET effective_from = now() - interval '1 hour', effective_to = now()
  FROM public.rbac_roles r WHERE a.user_id = v_counter AND r.id = a.role_id AND r.key = 'warehouse_operator';
  RETURN NEXT is(ARRAY(SELECT public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.read', v_counter)),
    ARRAY[]::uuid[], 'the branch disappears at the exclusive end before revocation');
  RETURN NEXT is(ARRAY(SELECT public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.read', v_peer)),
    ARRAY[v_branch], 'an indefinite assignment at the same branch remains eligible');
  UPDATE public.rbac_user_role_assignments a SET effective_from = now(), effective_to = NULL
  FROM public.rbac_roles r WHERE a.user_id = v_counter AND r.id = a.role_id AND r.key = 'warehouse_operator';
  RETURN NEXT is(public.ui_apply_navigation_items_v1(v_body, '{}', 'tenant', v_org, v_ungranted, 'ops_admin') #>> '{0,disabled_reason}',
    'missing_capability', 'An authorized caller cannot enable navigation for an ungranted subject');
  RETURN NEXT is(public.ui_apply_navigation_items_v1(v_body, '{}', 'client', v_org, v_counter, 'ops_admin') #>> '{0,disabled_reason}',
    'missing_capability', 'Navigation denies hub access outside tenant scope');

  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.hub_actor(v_counter);
  RETURN NEXT is(api.resolve_fieldops_hub_pickup_v1(), '[]'::jsonb, 'Recipient branch selection alone does not create a pickup');
  FOR i IN 1..cardinality(v_shipments) LOOP
    SELECT * INTO v_scan FROM api.record_scan_event_v1(jsonb_build_object('organization_id',v_org,'client_id',v_client,
      'branch_id',v_branch,'shipment_id',v_shipments[i],'scan_type','return_to_branch_intake',
      'barcode','hub-' || v_shipments[i],'idempotency_key','hub-' || v_shipments[i],
      'metadata',jsonb_build_object('source','console_v2.returned_to_branch.intake_scan')));
    RETURN NEXT ok(v_scan.created IS TRUE, 'Branch intake records shipment ' || i);
  END LOOP;
  v_queue := api.resolve_fieldops_hub_pickup_v1('loader');
  RETURN NEXT is(jsonb_array_length(v_queue), 4, 'Counter staff see their real branch queue');
  RETURN NEXT ok(v_queue->0 @> '{"hasReleasePermission":true,"canRelease":false}'::jsonb,
    'Counter staff have the branch release grant while code delivery is pending');
  RETURN NEXT is(jsonb_array_length(api.resolve_fieldops_hub_pickup_v1('loader','{"limit":2,"offset":2}')), 2, 'Queue slices support stable pagination');
  RETURN NEXT is(v_queue #>> '{0,customer}', 'Hub fixture recipient', 'Queue returns the shipment recipient');
  RETURN NEXT ok(v_queue #>> '{0,phone}' IS DISTINCT FROM v_phone, 'Queue masks the recipient phone');

  EXECUTE 'SET LOCAL ROLE postgres';
  SELECT array_agg(h.id ORDER BY t.ordinality) INTO v_ids FROM unnest(v_shipments) WITH ORDINALITY t(id,ordinality)
  JOIN public.fieldops_hub_pickups h ON h.shipment_id = t.id AND h.client_id = v_client;
  RETURN NEXT is(cardinality(v_ids), 4, 'Trusted intake issued one handoff per shipment');
  RETURN NEXT is((SELECT count(*)::int FROM vault.secrets WHERE name = 'fieldops_hub_pickup_v1'), 1, 'Handoffs share one database signing key');
  FOR i IN 1..cardinality(v_shipments) LOOP
    SELECT oc.* INTO v_call FROM public.outbound_calls oc
    JOIN public.fieldops_hub_pickups h ON h.outbound_call_id = oc.id WHERE h.id = v_ids[i];
    v_dispatches := array_append(v_dispatches, v_call.id);
    IF i = 1 THEN
      RETURN NEXT ok(v_call.body->>'message' LIKE '%__FIELDOPS_HUB_PICKUP_CODE__%', 'Durable dispatch carries an opaque marker');
      SELECT * INTO v_job FROM public.claim_edge_job_by_id_v1(v_call.id);
      PERFORM set_config('request.headers', '{}', true);
      RETURN NEXT is(public.get_claimed_edge_job_call_spec_v1(v_call.id, v_job.lease_token), NULL::jsonb, 'Older workers defer a protected dispatch');
      UPDATE public.outbound_calls SET scheduled_at = now() WHERE id = v_call.id;
      SELECT * INTO v_job FROM public.claim_edge_job_by_id_v1(v_call.id);
      PERFORM set_config('request.headers', '{"x-masarx-hub-pickup-transport":"1"}', true);
      v_body := public.get_claimed_edge_job_call_spec_v1(v_call.id, v_job.lease_token);
      RETURN NEXT ok((v_body->>'sensitive_recipient_message')::boolean, 'Leased dispatch marks the provider response as sensitive');
      v_body := v_body->'body';
    ELSE
      v_body := public.fieldops_hub_pickup_dispatch_body_v1(v_call.id, v_call.body);
    END IF;
    v_codes := array_append(v_codes, substring(v_body->>'message' FROM '([0-9]{6})$'));
    UPDATE public.outbound_calls SET status = 'completed', edge_lease_token = NULL, lease_expires_at = NULL WHERE id = v_call.id;
  END LOOP;
  RETURN NEXT is(cardinality(array_remove(v_codes,NULL)), 4, 'Dispatch renders the issued six-digit codes');
  UPDATE public.fieldops_hub_pickups SET expires_at = statement_timestamp() - interval '1 second' WHERE id = v_ids[3];
  UPDATE public.shipments SET status = 'cancelled' WHERE (id,client_id) = (v_shipments[4],v_client);
  RETURN NEXT ok(EXISTS (SELECT 1 FROM api.return_to_branch_shipments_v1
    WHERE shipment_id = v_shipments[1] AND client_id = v_client), 'Active pickup is present in the branch projection before release');

  EXECUTE 'SET LOCAL ROLE authenticated';
  FOR v_job IN SELECT * FROM (VALUES (v_other_staff, 'Different hub', '28000', 'invalid otp'),
    (v_foreign_staff, 'Different tenant', '28000', 'invalid otp'),
    (v_driver, 'Driver even with a warehouse role', '28000', 'invalid otp'),
    (v_customer, 'Customer', '42501', 'requires organization context'),
    (v_ungranted, 'Staff without a counter grant', '42501', 'requires an active warehouse assignment'),
    (v_inactive, 'Inactive branch member', '42501', 'requires an active warehouse assignment'),
    (v_expired, 'Expired branch member', '42501', 'requires an active warehouse assignment'),
    (v_revoked, 'Revoked role', '42501', 'requires tasks.complete permission')
    ) AS actors(actor,description,release_state,release_error)
  LOOP
    PERFORM pg_temp.hub_actor(v_job.actor);
    RETURN NEXT is(api.resolve_fieldops_hub_pickup_v1('supervisor'), '[]'::jsonb, v_job.description || ' cannot read the queue');
    RETURN NEXT throws_ok(format('SELECT api.release_fieldops_hub_pickup_v1(%L,%L,%L)', v_ids[1], v_codes[1], v_request),
      v_job.release_state, 'release_fieldops_hub_pickup_v1' || CASE WHEN v_job.release_state = '28000' THEN ': ' ELSE ' ' END
        || v_job.release_error, v_job.description || ' cannot release the pickup');
    RETURN NEXT throws_ok(format('SELECT api.retry_fieldops_hub_pickup_code_v1(%L)', v_ids[1]),
      '42501', 'hub_pickup_retry_denied', v_job.description || ' cannot retry code delivery');
    RETURN NEXT throws_ok(format('SELECT api.reissue_fieldops_hub_pickup_code_v1(%L,%L)', v_ids[1], v_dispatches[1]),
      '42501', 'hub_pickup_retry_denied', v_job.description || ' cannot reissue a completed code');
    RETURN NEXT throws_ok(format('SELECT api.recover_fieldops_hub_pickup_code_v1(%L,%L)', v_ids[1], v_dispatches[1]),
      '42501', 'hub_pickup_recovery_denied', v_job.description || ' cannot recover a code');
  END LOOP;

  PERFORM pg_temp.hub_actor(v_counter);
  RETURN NEXT throws_ok(format('SELECT api.release_fieldops_hub_pickup_v1(%L,%L,%L)', gen_random_uuid(), v_codes[1], v_request),
    '28000', 'release_fieldops_hub_pickup_v1: invalid otp', 'Unknown queue identifier receives the same refusal');
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_ids[3], v_codes[3], v_request)->>'code',
    'pickup_verification_denied', 'Expired verification refuses the correct code');
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_ids[4], v_codes[4], v_request)->>'code',
    'pickup_verification_denied', 'Canceled shipment refuses the correct code');

  v_wrong := lpad(((v_codes[2]::int + 1) % 1000000)::text, 6, '0');
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_ids[2], NULL, v_request)->>'code',
    'pickup_verification_denied', 'Absent code returns a counted typed denial');
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_ids[2], v_wrong, v_other_request)->>'code',
    'pickup_verification_denied', 'Wrong code returns a counted typed denial');
  EXECUTE 'SET LOCAL ROLE postgres';
  SELECT attempts, attempt_limit INTO v_job FROM public.fieldops_hub_pickups WHERE id = v_ids[2];
  RETURN NEXT is(v_job.attempts::integer, 2, 'Wrong and absent attempts persist across RPC calls');
  EXECUTE 'SET LOCAL ROLE authenticated';
  FOR i IN 3..v_job.attempt_limit LOOP
    PERFORM api.release_fieldops_hub_pickup_v1(v_ids[2], v_wrong, gen_random_uuid());
  END LOOP;
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_ids[2], v_codes[2], gen_random_uuid())->>'code',
    'pickup_verification_denied', 'Attempt limit refuses the correct code');

  v_receipt := api.release_fieldops_hub_pickup_v1(v_ids[1], translate(v_codes[1], v_latin_digits, v_arabic_digits), v_request);
  RETURN NEXT is(v_receipt->>'state', 'released', 'Assigned counter releases with the issued code in Arabic-Indic digits');
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_ids[1], translate(v_codes[1], v_latin_digits, v_extended_arabic_digits),
    v_request)->>'decision_log_id', v_receipt->>'decision_log_id',
    'Exact actor and request replay with extended Arabic-Indic digits returns the same decision');
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_ids[1], v_codes[1], v_other_request)->>'code',
    'pickup_verification_denied', 'Consumed code cannot release again under a new request');
  PERFORM pg_temp.hub_actor(v_peer);
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_ids[1], v_codes[1], v_request)->>'code',
    'pickup_verification_denied', 'Different authorized counter actor cannot replay the release');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) x WHERE x->>'id' = v_ids[1]::text),
    'Released pickup is absent from a fresh queue read');

  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.shipments s WHERE (s.id, s.client_id) = (v_shipments[1], v_client)
    AND s.status = 'delivered' AND s.delivered_at IS NOT NULL), 'The shared shipment shows delivered after release');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.shipment_boxes b WHERE b.id = v_box AND b.status = 'delivered'
    AND b.delivered_at IS NOT NULL), 'The released parcel shows delivered');
  RETURN NEXT is((SELECT count(*)::int FROM public.shipment_actions sa WHERE sa.shipment_id = v_shipments[1]
    AND sa.client_id = v_client AND sa.action_type = 'status_change' AND sa.canonical_status = 'delivered'
    AND sa.action_data->>'decision_log_id' = v_receipt->>'decision_log_id'), 1,
    'The shared shipment timeline has one delivered event linked to the release decision');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM api.return_to_branch_shipments_v1
    WHERE shipment_id = v_shipments[1] AND client_id = v_client), 'A delivered pickup leaves the active branch projection');
  SELECT count(*)::int INTO v_count FROM public.decision_log
  WHERE organization_id = v_org AND decision_category = 'fieldops_hub_pickup_release' AND resource_id = v_ids[1];
  RETURN NEXT is(v_count, 1, 'Release and replay persist one decision');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.fieldops_hub_pickups h WHERE h.id = v_ids[1]
    AND h.released_at IS NOT NULL AND h.released_by = v_counter AND h.release_key = v_request
    AND h.decision_log_id::text = v_receipt->>'decision_log_id'), 'Stored release is bound to its actor, item, request, and decision');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.fieldops_hub_pickups h WHERE h.id = v_ids[2] AND h.attempts = h.attempt_limit),
    'Locked verification holds its configured count');
  UPDATE public.fieldops_hub_pickups SET expires_at = statement_timestamp() + interval '1 hour' WHERE id = v_ids[3];
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.hub_actor(v_counter);
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_ids[3], v_codes[3], v_request)->>'code',
    'pickup_verification_denied', 'A successful request key cannot release another eligible pickup');
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_ids[3],
    lpad(((v_codes[3]::int + 1) % 1000000)::text, 6, '0'), gen_random_uuid())->>'code',
    'pickup_verification_denied', 'The next replacement starts with a failed verification already recorded');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) x
    WHERE x->>'id' = v_ids[2]::text AND x @> '{"codeIssue":"code_locked","canRetryCode":false,"codeReissueDispatchId":null,"codeRecoveryChallengeId":null}'),
    'The desk shows a locked pickup without offering another send');
  RETURN NEXT throws_ok(format('SELECT api.reissue_fieldops_hub_pickup_code_v1(%L,%L)', v_ids[2], v_dispatches[2]),
    'PT409', 'hub_pickup_code_locked', 'Reissue cannot reopen a locked pickup');
  RETURN NEXT throws_ok(format('SELECT api.retry_fieldops_hub_pickup_code_v1(%L)', v_ids[2]),
    'PT409', 'hub_pickup_code_locked', 'Delivery retry cannot reopen a locked pickup');

  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM public.fieldops_hub_pickup_enqueue_v1(s, h.branch_id, h.intake_scan_id)
  FROM public.shipments s JOIN public.fieldops_hub_pickups h ON (s.id,s.client_id) = (h.shipment_id,h.client_id)
  WHERE h.id = v_ids[2];
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.fieldops_hub_pickups
    WHERE id = v_ids[2] AND attempts = attempt_limit AND outbound_call_id = v_dispatches[2]),
    'Repeated intake cannot reset the locked count or replace the dispatch');

  UPDATE public.fieldops_hub_pickups SET issue_reason = 'intake_actor_not_authorized' WHERE id = v_ids[2];
  SELECT challenge_id INTO v_other_challenge FROM public.fieldops_hub_pickups WHERE id = v_ids[3];
  EXECUTE 'SET LOCAL ROLE authenticated';
  SELECT item INTO v_queue FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) AS q(item)
  WHERE item->>'id' = v_ids[2]::text;
  RETURN NEXT is((SELECT item->>'hub_pickup_intake_issue'
    FROM jsonb_array_elements(api.ui_list_resource_v1('return_to_branch_shipments')->'items') AS rows(item)
    WHERE item->>'id' = v_shipments[2]::text), v_queue->>'codeIssue',
    'The console and desk prefer lockout to an intake issue on the locked pickup');

  PERFORM pg_temp.hub_actor(v_supervisor);
  SELECT item INTO v_queue FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) AS q(item)
  WHERE item->>'id' = v_ids[2]::text;
  v_recovery_challenge := (v_queue->>'codeRecoveryChallengeId')::uuid;
  RETURN NEXT ok(v_recovery_challenge IS NOT NULL, 'The assigned supervisor sees the recovery action');
  RETURN NEXT ok(v_queue @> '{"hasReleasePermission":false,"canRelease":false,"canRetryCode":false,"codeReissueDispatchId":null}'::jsonb,
    'The recovery-only supervisor gets no counter actions');
  RETURN NEXT is(api.recover_fieldops_hub_pickup_code_v1(v_ids[3], v_other_challenge), false,
    'An assigned supervisor cannot reset a pickup that is still unlocked');
  RETURN NEXT throws_ok(format('SELECT api.release_fieldops_hub_pickup_v1(%L,%L,%L)', v_ids[3], v_codes[3], gen_random_uuid()),
    '42501', 'release_fieldops_hub_pickup_v1 requires tasks.complete permission', 'Recover permission does not grant pickup release');
  RETURN NEXT is(api.recover_fieldops_hub_pickup_code_v1(v_ids[2], gen_random_uuid()), false,
    'A recovery request must reference the current locked challenge');
  PERFORM pg_temp.hub_actor(v_peer);
  RETURN NEXT throws_ok(format('SELECT api.recover_fieldops_hub_pickup_code_v1(%L,%L)', v_ids[2], v_recovery_challenge),
    '42501', 'hub_pickup_recovery_denied', 'A same-hub warehouse operator cannot recover a locked code');

  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.providers SET enabled = false WHERE id = v_provider;
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.hub_actor(v_supervisor);
  RETURN NEXT is(api.recover_fieldops_hub_pickup_code_v1(v_ids[2], v_recovery_challenge), false,
    'An unavailable provider cannot queue a recovery');
  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.fieldops_hub_pickups
    WHERE id = v_ids[2] AND attempts = attempt_limit AND challenge_id = v_recovery_challenge
      AND outbound_call_id IS NULL), 'A failed send leaves the pickup locked and the challenge available for recovery');
  UPDATE public.providers SET enabled = true WHERE id = v_provider;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(api.recover_fieldops_hub_pickup_code_v1(v_ids[2], v_recovery_challenge),
    'The assigned supervisor queues a fresh code after confirming recipient identity');
  RETURN NEXT is(api.recover_fieldops_hub_pickup_code_v1(v_ids[2], v_recovery_challenge), false,
    'Replaying a recovery request cannot send a second code');
  EXECUTE 'SET LOCAL ROLE postgres';
  SELECT outbound_call_id, attempts INTO v_recovery_dispatch, v_previous_attempts
  FROM public.fieldops_hub_pickups WHERE id = v_ids[2] AND challenge_id <> v_recovery_challenge;
  RETURN NEXT is(v_previous_attempts::int, 0, 'A queued fresh challenge gets a new attempt budget');
  SELECT substring(public.fieldops_hub_pickup_dispatch_body_v1(oc.id, oc.body)->>'message' FROM '([0-9]{6})$')
  INTO v_recovery_code FROM public.outbound_calls oc WHERE id = v_recovery_dispatch;
  RETURN NEXT ok(v_recovery_code ~ '^[0-9]{6}$' AND v_recovery_code <> v_codes[2],
    'The recovery dispatch carries a new code');
  RETURN NEXT is((SELECT count(*)::int FROM public.decision_log d
    WHERE d.organization_id = v_org AND d.resource_id = v_ids[2] AND d.resource_type = 'hub_pickup'
      AND d.decision_category = 'fieldops_hub_pickup_code_reissue' AND d.decision_outcome = 'queued'
      AND d.decision_point = 'recover_locked_code' AND d.decision_reason = 'recipient_identity_confirmed'
      AND d.decision_inputs @> jsonb_build_object('actor_user_id', v_supervisor, 'branch_id', v_branch,
        'code_issue', 'code_locked', 'dispatch_id', v_recovery_dispatch)), 1,
    'Recovery records one rate-counted decision with the supervisor, reason and dispatch');
  UPDATE public.outbound_calls SET status = 'completed' WHERE id = v_recovery_dispatch;
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.hub_actor(v_counter);
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_ids[2], v_codes[2], gen_random_uuid())->>'code',
    'pickup_verification_denied', 'The old locked code cannot release after recovery');
  EXECUTE 'SET LOCAL ROLE postgres';

  INSERT INTO public.shipments(id, organization_id, client_id, sender_id, tracking_number, service_type, status, metadata)
  VALUES (v_retry_shipment, v_org, v_client, v_sender, 'hub-' || v_retry_shipment, 'delivery', 'pending',
    jsonb_build_object('recipient_delivery_option', jsonb_build_object('option', 'branch_pickup', 'branch_id', v_branch)));
  UPDATE public.providers SET enabled = false WHERE id = v_provider;
  EXECUTE 'SET LOCAL ROLE authenticated';
  SELECT * INTO v_scan FROM api.record_scan_event_v1(jsonb_build_object('organization_id', v_org, 'client_id', v_client,
    'branch_id', v_branch, 'shipment_id', v_retry_shipment, 'scan_type', 'return_to_branch_intake',
    'barcode', 'hub-' || v_retry_shipment, 'idempotency_key', 'hub-' || v_retry_shipment,
    'metadata', jsonb_build_object('source', 'console_v2.returned_to_branch.intake_scan')));
  RETURN NEXT ok(v_scan.created IS TRUE, 'Branch intake succeeds when a code cannot be issued');
  SELECT item INTO v_queue FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) AS q(item)
  WHERE item->>'codeIssue' = 'recipient_phone_invalid';
  v_retry_id := (v_queue->>'id')::uuid;
  RETURN NEXT ok(v_queue @> '{"canRetryCode":true,"canRelease":false}', 'Missing recipient phone leaves a visible retryable pickup');
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_retry_id, v_codes[3], v_other_request)->>'code',
    'pickup_verification_denied', 'Unissued pickup cannot be released');

  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.shipments SET recipient_id = v_recipient WHERE (id, client_id) = (v_retry_shipment, v_client);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(api.retry_fieldops_hub_pickup_code_v1(v_retry_id), false, 'Retry cannot send without an enabled SMS provider');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) x
    WHERE x->>'id' = v_retry_id::text AND x->>'codeIssue' = 'provider_unavailable'),
    'The same pickup shows the provider issue after retry');

  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.providers SET enabled = true WHERE id = v_provider;
  UPDATE public.operation_templates SET body_template = '{"to":"{{recipient_phone}}"}' WHERE provider_id = v_provider;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(api.retry_fieldops_hub_pickup_code_v1(v_retry_id), false, 'Retry cannot send a message without its code');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) x
    WHERE x->>'id' = v_retry_id::text AND x->>'codeIssue' = 'message_unavailable'),
    'The same pickup shows the template issue after retry');

  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.operation_templates SET body_template = '{"to":"{{recipient_phone}}","message":"{{message_text}}"}'
  WHERE provider_id = v_provider;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(api.retry_fieldops_hub_pickup_code_v1(v_retry_id), true, 'Repairing the configuration queues the code');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) x
    WHERE x->>'id' = v_retry_id::text AND x @> '{"codeIssue":null,"codePending":true,"canRelease":false,"canRetryCode":false}'),
    'Queue keeps the pickup visible while code delivery is pending');
  RETURN NEXT is(api.retry_fieldops_hub_pickup_code_v1(v_retry_id), false, 'Duplicate retry does not replace a pending delivery');

  EXECUTE 'SET LOCAL ROLE postgres';
  SELECT outbound_call_id INTO v_retry_job FROM public.fieldops_hub_pickups WHERE id = v_retry_id;
  UPDATE public.outbound_calls SET status = 'permanently_failed' WHERE id = v_retry_job;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) x
    WHERE x->>'id' = v_retry_id::text AND x @> '{"codeIssue":"dispatch_failed","canRetryCode":true,"canRelease":false}'),
    'A terminal delivery failure is visible and retryable');
  SELECT item INTO v_queue FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) AS q(item)
  WHERE item->>'id' = v_retry_id::text;
  RETURN NEXT is((SELECT item->>'hub_pickup_intake_issue'
    FROM jsonb_array_elements(api.ui_list_resource_v1('return_to_branch_shipments')->'items') AS rows(item)
    WHERE item->>'id' = v_retry_shipment::text), v_queue->>'codeIssue',
    'The console and desk agree when the SMS provider permanently fails delivery');
  RETURN NEXT is(api.retry_fieldops_hub_pickup_code_v1(v_retry_id), true, 'Retry after terminal failure queues another delivery');
  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.fieldops_hub_pickups WHERE id = v_retry_id
    AND outbound_call_id <> v_retry_job AND issue_reason IS NULL), 'Retry replaces the failed dispatch on the same pickup');
  SELECT outbound_call_id INTO v_retry_job FROM public.fieldops_hub_pickups WHERE id = v_retry_id;
  UPDATE public.outbound_calls SET status = 'completed' WHERE id = v_retry_job;
  UPDATE public.fieldops_hub_pickups SET expires_at = statement_timestamp() - interval '1 second' WHERE id = v_ids[3];

  FOR v_reissue IN SELECT * FROM (VALUES
    (v_ids[3], 'code_expired', v_codes[3]),
    (v_retry_id, NULL, (SELECT substring(public.fieldops_hub_pickup_dispatch_body_v1(oc.id, oc.body)->>'message'
      FROM '([0-9]{6})$') FROM public.outbound_calls oc WHERE oc.id = v_retry_job))
  ) AS cases(pickup_id, issue, previous_code)
  LOOP
    SELECT outbound_call_id, attempts INTO v_previous_dispatch, v_previous_attempts
    FROM public.fieldops_hub_pickups WHERE id = v_reissue.pickup_id;
    EXECUTE 'SET LOCAL ROLE authenticated';
    SELECT item INTO v_queue FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) AS q(item)
    WHERE item->>'id' = v_reissue.pickup_id::text;
    RETURN NEXT is(v_queue->>'codeIssue', v_reissue.issue, 'Queue projects the code lifecycle reason');
    IF v_reissue.issue = 'code_expired' THEN
      RETURN NEXT is((SELECT item->>'hub_pickup_intake_issue'
        FROM jsonb_array_elements(api.ui_list_resource_v1('return_to_branch_shipments')->'items') AS rows(item)
        WHERE item->>'id' = v_shipments[3]::text), v_queue->>'codeIssue',
        'The console and desk agree that an expired code needs replacement');
    END IF;
    RETURN NEXT is(v_queue->>'codeReissueDispatchId', v_previous_dispatch::text, 'Queue offers reissue for the current delivery');
    RETURN NEXT is(v_queue->>'canRelease', (v_reissue.issue IS NULL)::text, 'Only the usable code can release before reissue');
    RETURN NEXT is(api.reissue_fieldops_hub_pickup_code_v1(v_reissue.pickup_id, gen_random_uuid()), false,
      'Reissue rejects a dispatch from a stale queue read');
    RETURN NEXT ok(api.reissue_fieldops_hub_pickup_code_v1(v_reissue.pickup_id, v_previous_dispatch), 'Counter staff can reissue');
    RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) x
      WHERE x->>'id' = v_reissue.pickup_id::text AND x @> '{"codeIssue":null,"codePending":true,"canRelease":false,"codeReissueDispatchId":null}'),
      'Reissued dispatch waits for provider acceptance before release');
    EXECUTE 'SET LOCAL ROLE postgres';
    SELECT outbound_call_id INTO v_replacement_dispatch FROM public.fieldops_hub_pickups
    WHERE id = v_reissue.pickup_id AND attempts = v_previous_attempts;
    RETURN NEXT ok(v_replacement_dispatch IS NOT NULL AND v_replacement_dispatch <> v_previous_dispatch,
      'Reissue creates a new dispatch and preserves verification attempts');
    SELECT substring(public.fieldops_hub_pickup_dispatch_body_v1(oc.id, oc.body)->>'message' FROM '([0-9]{6})$')
      INTO v_replacement_code FROM public.outbound_calls oc WHERE id = v_replacement_dispatch;
    RETURN NEXT ok(v_replacement_code ~ '^[0-9]{6}$' AND v_replacement_code <> v_reissue.previous_code,
      'The generated replacement differs from the old code');
    RETURN NEXT is((SELECT public.fieldops_hub_pickup_dispatch_body_v1(oc.id, oc.body)
      FROM public.outbound_calls oc WHERE oc.id = v_previous_dispatch), NULL::jsonb,
      'The worker cannot materialize the replaced dispatch');
    RETURN NEXT is((SELECT count(*)::int FROM public.decision_log d
      WHERE d.organization_id = v_org AND d.resource_id = v_reissue.pickup_id
        AND d.decision_category = 'fieldops_hub_pickup_code_reissue' AND d.decision_outcome = 'queued'
        AND d.decision_reason = COALESCE(v_reissue.issue, 'recipient_did_not_receive_code')
        AND d.decision_inputs @> jsonb_build_object('actor_user_id', v_counter, 'branch_id', v_branch,
          'previous_dispatch_id', v_previous_dispatch, 'dispatch_id', v_replacement_dispatch)), 1,
      'Reissue audits the actor, branch, reason, and both dispatches');
    UPDATE public.outbound_calls SET status = 'completed' WHERE id = v_replacement_dispatch;
    EXECUTE 'SET LOCAL ROLE authenticated';
    RETURN NEXT is(api.reissue_fieldops_hub_pickup_code_v1(v_reissue.pickup_id, v_previous_dispatch), false,
      'Duplicate reissue cannot replace the newer accepted dispatch');
    RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_reissue.pickup_id, v_reissue.previous_code, gen_random_uuid())->>'code',
      'pickup_verification_denied', 'The replaced code cannot verify after the new code arrives');
    IF v_reissue.pickup_id = v_retry_id THEN
      RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_reissue.pickup_id, v_replacement_code, gen_random_uuid())->>'state',
        'released', 'The replacement code can release the pickup');
    END IF;
    EXECUTE 'SET LOCAL ROLE postgres';
  END LOOP;

  INSERT INTO public.shipments(id, organization_id, client_id, sender_id, recipient_id, tracking_number, service_type, status, metadata)
  VALUES (v_ungranted_shipment, v_org, v_client, v_sender, v_recipient, 'hub-' || v_ungranted_shipment, 'delivery', 'pending',
    jsonb_build_object('recipient_delivery_option', jsonb_build_object('option', 'branch_pickup', 'branch_id', v_branch)));
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.hub_actor(v_ungranted);
  SELECT * INTO v_scan FROM api.record_scan_event_v1(jsonb_build_object('organization_id', v_org, 'client_id', v_client,
    'branch_id', v_branch, 'shipment_id', v_ungranted_shipment, 'scan_type', 'return_to_branch_intake',
    'barcode', 'hub-' || v_ungranted_shipment, 'idempotency_key', 'hub-' || v_ungranted_shipment,
    'metadata', jsonb_build_object('source', 'console_v2.returned_to_branch.intake_scan')));
  RETURN NEXT ok(v_scan.created IS TRUE, 'An operator without the hub pickup grant can record eligible intake');
  RETURN NEXT is((SELECT item->>'hub_pickup_intake_issue'
    FROM jsonb_array_elements(api.ui_list_resource_v1('return_to_branch_shipments')->'items') AS rows(item)
    WHERE item->>'id' = v_ungranted_shipment::text), 'intake_actor_not_authorized',
    'The console resource tells the intake operator why no code was sent');
  PERFORM pg_temp.hub_actor(v_customer);
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM api.return_to_branch_shipments_v1
    WHERE shipment_id = v_ungranted_shipment AND hub_pickup_intake_issue IS NOT NULL),
    'The intake issue is visible only to tenant operators');
  RETURN NEXT is(public.fieldops_hub_pickup_intake_issue_v1(v_ungranted_shipment, v_client, v_branch), NULL::text,
    'Client-scoped callers cannot use the projection helper directly');
  PERFORM pg_temp.hub_actor(v_foreign_staff);
  RETURN NEXT is(public.fieldops_hub_pickup_intake_issue_v1(v_ungranted_shipment, v_client, v_branch), NULL::text,
    'Another tenant cannot use the projection helper to read the issue');
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.providers SET enabled = false WHERE id = v_provider;
  SELECT id INTO v_ungranted_pickup FROM public.fieldops_hub_pickups
    WHERE shipment_id = v_ungranted_shipment AND outbound_call_id IS NULL AND challenge_id IS NULL;
  RETURN NEXT ok(v_ungranted_pickup IS NOT NULL, 'Ungranted intake creates a pickup without delivering a code');
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.hub_actor(v_counter);
  RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) x
    WHERE x->>'id' = v_ungranted_pickup::text
      AND x @> '{"codeIssue":"intake_actor_not_authorized","canRetryCode":true,"canRelease":false}'),
    'The hub desk shows the intake refusal and an authorized recovery path');
  RETURN NEXT is(api.retry_fieldops_hub_pickup_code_v1(v_ungranted_pickup), false,
    'The first authorized send finds the SMS provider is disabled');
  PERFORM pg_temp.hub_actor(v_ungranted);
  RETURN NEXT is((SELECT item->>'hub_pickup_intake_issue'
    FROM jsonb_array_elements(api.ui_list_resource_v1('return_to_branch_shipments')->'items') AS rows(item)
    WHERE item->>'id' = v_ungranted_shipment::text), 'provider_unavailable',
    'The console replaces the intake permission reason with the actual send blocker');

  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM public.fieldops_hub_pickup_enqueue_v2(s, h.branch_id, h.intake_scan_id, false, false)
  FROM public.shipments s JOIN public.fieldops_hub_pickups h ON (s.id,s.client_id) = (h.shipment_id,h.client_id)
  WHERE h.id = v_ungranted_pickup;
  RETURN NEXT is((SELECT issue_reason FROM public.fieldops_hub_pickups WHERE id = v_ungranted_pickup),
    'provider_unavailable', 'Another ungranted intake preserves the specific send blocker');
  UPDATE public.providers SET enabled = true WHERE id = v_provider;
  PERFORM public.upsert_settings_value_v1('hub_pickup_verification_policy', 'tenant', v_org,
    policy.value || '{"manual_sends_per_pickup":1,"manual_sends_per_actor":1}'::jsonb, 1, 'Hub pickup test policy')
  FROM public.resolve_settings_row_from_context('hub_pickup_verification_policy',
    jsonb_build_object('organization_id', v_org)) policy;
  SELECT outbound_call_id INTO v_previous_dispatch FROM public.fieldops_hub_pickups WHERE id = v_ids[3];

  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.hub_actor(v_peer);
  RETURN NEXT throws_ok(format('SELECT api.reissue_fieldops_hub_pickup_code_v1(%L,%L)', v_ids[3], v_previous_dispatch),
    'PT429', 'hub_pickup_send_limit_per_pickup', 'Pickup limit applies even when another actor reissues');
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.outbound_calls SET status = 'permanently_failed' WHERE id = v_previous_dispatch;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(format('SELECT api.retry_fieldops_hub_pickup_code_v1(%L)', v_ids[3]),
    'PT429', 'hub_pickup_send_limit_per_pickup', 'Delivery retry shares the pickup limit');
  PERFORM pg_temp.hub_actor(v_counter);
  RETURN NEXT throws_ok(format('SELECT api.retry_fieldops_hub_pickup_code_v1(%L)', v_ungranted_pickup),
    'PT429', 'hub_pickup_send_limit_per_actor', 'Actor limit applies on a different pickup with no manual sends');
  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT is((SELECT outbound_call_id FROM public.fieldops_hub_pickups WHERE id = v_ids[3]), v_previous_dispatch,
    'The limit leaves the existing dispatch in place');
  RETURN NEXT is((SELECT outbound_call_id FROM public.fieldops_hub_pickups WHERE id = v_ungranted_pickup), NULL::uuid,
    'The actor limit queues no dispatch');
  UPDATE public.outbound_calls SET status = 'completed' WHERE id = v_previous_dispatch;
  SELECT challenge_id, attempts INTO v_recovery_challenge, v_previous_attempts
  FROM public.fieldops_hub_pickups WHERE id = v_ids[2];
  SELECT challenge_id, attempts INTO v_other_challenge, v_other_attempts
  FROM public.fieldops_hub_pickups WHERE id = v_ids[3];
  UPDATE public.fieldops_hub_pickups SET attempts = attempt_limit WHERE id = ANY (v_ids[2:3]);
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.hub_actor(v_supervisor);
  RETURN NEXT throws_ok(format('SELECT api.recover_fieldops_hub_pickup_code_v1(%L,%L)', v_ids[2], v_recovery_challenge),
    'PT429', 'hub_pickup_send_limit_per_pickup', 'A successful recovery counts toward the pickup send limit');
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.decision_log SET timestamp = statement_timestamp() - interval '2 hours'
  WHERE organization_id = v_org AND decision_category = 'fieldops_hub_pickup_code_reissue' AND resource_id = v_ids[3];
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(format('SELECT api.recover_fieldops_hub_pickup_code_v1(%L,%L)', v_ids[3], v_other_challenge),
    'PT429', 'hub_pickup_send_limit_per_actor', 'Recovery counts toward the supervisor send limit at another pickup');
  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.fieldops_hub_pickups
    WHERE id = v_ids[2] AND attempts = attempt_limit AND outbound_call_id = v_recovery_dispatch),
    'A rate-limited recovery preserves the lock and dispatch');
  UPDATE public.fieldops_hub_pickups SET attempts = v_previous_attempts WHERE id = v_ids[2];
  UPDATE public.fieldops_hub_pickups SET attempts = v_other_attempts WHERE id = v_ids[3];
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.hub_actor(v_counter);
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_ids[2], v_recovery_code, gen_random_uuid())->>'state',
    'released', 'Counter staff can complete the handoff with the recovery code');
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.decision_log SET timestamp = statement_timestamp() - interval '2 hours'
  WHERE organization_id = v_org AND decision_category = 'fieldops_hub_pickup_code_reissue';
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(api.retry_fieldops_hub_pickup_code_v1(v_ungranted_pickup),
    'The assigned counter can send the first code once the configured window passes');
  PERFORM pg_temp.hub_actor(v_ungranted);
  RETURN NEXT ok(EXISTS (
    SELECT 1 FROM jsonb_array_elements(api.ui_list_resource_v1('return_to_branch_shipments')->'items') AS rows(item)
    WHERE item->>'id' = v_ungranted_shipment::text AND item->'hub_pickup_intake_issue' = 'null'::jsonb
  ), 'The intake blocker clears when the code is queued');
  EXECUTE 'SET LOCAL ROLE postgres';

  DELETE FROM public.rbac_role_permissions rp USING public.rbac_roles r, public.lookup_values p
  WHERE rp.role_id = r.id AND rp.permission_id = p.id AND rp.organization_id = v_org
    AND r.key = 'warehouse_operator' AND p.value = 'hub_pickup.release';
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.hub_actor(v_counter);
  RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) x
    WHERE x->>'id' = v_ids[3]::text AND x @> '{"hasReleasePermission":false,"canRelease":false,"canRetryCode":false,"codeRecoveryChallengeId":null}'::jsonb),
    'Removing the release grant keeps read-only queue access without counter or recovery actions');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) x
    WHERE x->>'id' = v_ids[3]::text AND x->'codeReissueDispatchId' = 'null'::jsonb), 'Read-only staff see no reissue action');
  RETURN NEXT throws_ok(format('SELECT api.reissue_fieldops_hub_pickup_code_v1(%L,%L)', v_retry_id, v_replacement_dispatch),
    '42501', 'hub_pickup_retry_denied', 'Read-only staff cannot reissue after release grant removal');
  RETURN NEXT throws_ok(format('SELECT api.release_fieldops_hub_pickup_v1(%L,%L,%L)', v_ids[3], v_codes[3], v_other_request),
    '28000', 'release_fieldops_hub_pickup_v1: invalid otp', 'Tenant release grant removal takes effect on the next request');
  RETURN NEXT throws_ok(format('SELECT api.retry_fieldops_hub_pickup_code_v1(%L)', v_retry_id),
    '42501', 'hub_pickup_retry_denied', 'Read-only staff cannot retry deliveries after release grant removal');
  EXECUTE 'SET LOCAL ROLE postgres';
END;
$test$;

SELECT * FROM pg_temp.test_hub_pickup_handoff();
SELECT * FROM finish();
ROLLBACK;
