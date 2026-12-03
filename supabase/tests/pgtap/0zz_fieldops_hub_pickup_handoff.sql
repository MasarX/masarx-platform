BEGIN;
SET search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(44);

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
  v_peer uuid := gen_random_uuid();
  v_other_staff uuid := gen_random_uuid();
  v_foreign_staff uuid := gen_random_uuid();
  v_driver uuid := gen_random_uuid();
  v_customer uuid := gen_random_uuid();
  v_ungranted uuid := gen_random_uuid();
  v_provider uuid := gen_random_uuid();
  v_mapping uuid := gen_random_uuid();
  v_shipments uuid[] := ARRAY[gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid()];
  v_ids uuid[];
  v_codes text[] := ARRAY[]::text[];
  v_phone text := concat('+1', '202', '555', '0100');
  v_request uuid := gen_random_uuid();
  v_other_request uuid := gen_random_uuid();
  v_receipt jsonb;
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
    (v_driver,v_org,'driver','tenant',NULL), (v_customer,v_org,'client_admin','client',v_client),
    (v_ungranted,v_org,'ops_admin','tenant',NULL)
  ) AS t(id,org,kind,scope,scope_id);

  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['warehouse_operator','ops_admin','driver'], v_counter);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_foreign, ARRAY['warehouse_operator'], v_foreign_staff);
  INSERT INTO public.rbac_user_role_assignments(organization_id,user_id,role_id)
  SELECT r.organization_id,a.user_id,r.id FROM public.rbac_roles r
  JOIN (VALUES (v_counter,v_org,'warehouse_operator'), (v_counter,v_org,'ops_admin'), (v_peer,v_org,'warehouse_operator'),
    (v_other_staff,v_org,'warehouse_operator'), (v_foreign_staff,v_foreign,'warehouse_operator'),
    (v_driver,v_org,'driver'), (v_ungranted,v_org,'ops_admin')
  ) a(user_id,org,role_key) ON (r.organization_id,r.key) = (a.org,a.role_key);
  INSERT INTO public.branch_memberships(branch_id,user_id,role_key)
  VALUES (v_branch,v_counter,'warehouse_operator'), (v_branch,v_peer,'warehouse_operator'),
    (v_other_branch,v_other_staff,'warehouse_operator'), (v_foreign_branch,v_foreign_staff,'warehouse_operator'),
    (v_branch,v_driver,'driver'), (v_branch,v_ungranted,'ops_admin');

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

  RETURN NEXT ok(NOT has_table_privilege('authenticated','public.fieldops_hub_pickups','SELECT'), 'Counter staff cannot read private verifier rows');
  RETURN NEXT ok(NOT has_function_privilege('authenticated','public.fieldops_hub_pickup_dispatch_body_v1(uuid,jsonb)','EXECUTE'), 'Counter staff cannot read dispatch codes');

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
  RETURN NEXT is(jsonb_array_length(api.resolve_fieldops_hub_pickup_v1('loader','{"limit":2,"offset":2}')), 2, 'Queue slices support stable pagination');
  RETURN NEXT is(v_queue #>> '{0,customer}', 'Hub fixture recipient', 'Queue returns the shipment recipient');
  RETURN NEXT ok(v_queue #>> '{0,phone}' IS DISTINCT FROM v_phone, 'Queue masks the recipient phone');

  EXECUTE 'SET LOCAL ROLE postgres';
  SELECT array_agg(h.id ORDER BY t.ordinality) INTO v_ids FROM unnest(v_shipments) WITH ORDINALITY t(id,ordinality)
  JOIN public.fieldops_hub_pickups h ON h.shipment_id = t.id AND h.client_id = v_client;
  RETURN NEXT is(cardinality(v_ids), 4, 'Trusted intake issued one handoff per shipment');
  FOR i IN 1..cardinality(v_shipments) LOOP
    SELECT oc.* INTO v_call FROM public.outbound_calls oc
    JOIN public.fieldops_hub_pickups h ON h.outbound_call_id = oc.id WHERE h.id = v_ids[i];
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
  UPDATE public.shipments SET status = 'canceled' WHERE (id,client_id) = (v_shipments[4],v_client);

  EXECUTE 'SET LOCAL ROLE authenticated';
  FOR v_job IN SELECT * FROM (VALUES (v_other_staff, 'Different hub'), (v_foreign_staff, 'Different tenant'),
    (v_driver, 'Driver'), (v_customer, 'Customer'), (v_ungranted, 'Staff without a counter grant')) AS actors(actor,description)
  LOOP
    PERFORM pg_temp.hub_actor(v_job.actor);
    RETURN NEXT is(api.resolve_fieldops_hub_pickup_v1('supervisor'), '[]'::jsonb, v_job.description || ' cannot read the queue');
    RETURN NEXT throws_ok(format('SELECT api.release_fieldops_hub_pickup_v1(%L,%L,%L)', v_ids[1], v_codes[1], v_request),
      '28000', 'release_fieldops_hub_pickup_v1: invalid otp', v_job.description || ' cannot release the pickup');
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

  v_receipt := api.release_fieldops_hub_pickup_v1(v_ids[1], v_codes[1], v_request);
  RETURN NEXT is(v_receipt->>'state', 'released', 'Assigned counter role releases with its issued code');
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_ids[1], v_codes[1], v_request)->>'decision_log_id',
    v_receipt->>'decision_log_id', 'Exact actor and request replay returns the same decision');
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_ids[1], v_codes[1], v_other_request)->>'code',
    'pickup_verification_denied', 'Consumed code cannot release again under a new request');
  PERFORM pg_temp.hub_actor(v_peer);
  RETURN NEXT is(api.release_fieldops_hub_pickup_v1(v_ids[1], v_codes[1], v_request)->>'code',
    'pickup_verification_denied', 'Different authorized counter actor cannot replay the release');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) x WHERE x->>'id' = v_ids[1]::text),
    'Released pickup is absent from a fresh queue read');

  EXECUTE 'SET LOCAL ROLE postgres';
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

  EXECUTE 'SET LOCAL ROLE postgres';
  DELETE FROM public.rbac_role_permissions rp USING public.rbac_roles r, public.lookup_values p
  WHERE rp.role_id = r.id AND rp.permission_id = p.id AND rp.organization_id = v_org
    AND r.key = 'warehouse_operator' AND p.value = 'hub_pickup.release';
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(api.resolve_fieldops_hub_pickup_v1()) x
    WHERE x->>'id' = v_ids[3]::text AND x->'canRelease' = 'false'::jsonb), 'Removing the release grant keeps read-only queue access');
  RETURN NEXT throws_ok(format('SELECT api.release_fieldops_hub_pickup_v1(%L,%L,%L)', v_ids[3], v_codes[3], v_other_request),
    '28000', 'release_fieldops_hub_pickup_v1: invalid otp', 'Tenant release grant removal takes effect on the next request');
  EXECUTE 'SET LOCAL ROLE postgres';
END;
$test$;

SELECT * FROM pg_temp.test_hub_pickup_handoff();
SELECT * FROM finish();
ROLLBACK;
