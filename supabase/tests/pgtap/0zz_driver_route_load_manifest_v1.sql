BEGIN;
SET search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(79);

CREATE FUNCTION pg_temp.test_driver_route_load_manifest_v1()
RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  v_org UUID := gen_random_uuid(); v_branch UUID := gen_random_uuid(); v_client UUID := gen_random_uuid();
  v_driver UUID := gen_random_uuid(); v_other UUID := gen_random_uuid(); v_route UUID;
  v_other_org UUID := gen_random_uuid(); v_outside UUID := gen_random_uuid(); v_policy_before JSONB;
  v_loader UUID := gen_random_uuid(); v_dispatch UUID := gen_random_uuid();
  v_other_loader UUID := gen_random_uuid();
  v_warehouse_role UUID;
  v_other_branch UUID := gen_random_uuid(); v_foreign_branch UUID := gen_random_uuid();
  v_other_branch_route UUID := gen_random_uuid(); v_foreign_route UUID := gen_random_uuid();
  v_no_branch_route UUID := gen_random_uuid();
  v_shipments UUID[]; v_boxes UUID[]; v_stops UUID[]; v_input JSONB; v_result JSONB; v_before JSONB;
  v_load_input JSONB; v_load_event UUID; v_loader_device UUID; v_barcode TEXT; v_second_barcode TEXT;
  v_driver_device UUID; v_driver_scan JSONB;
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  INSERT INTO public.organizations (id, name, slug) VALUES (v_org, 'SG52 Route Loading', 'sg52-' || v_org);
  INSERT INTO public.organizations (id, name, slug) VALUES (v_other_org, 'SG52 Outside', 'sg52-' || v_other_org);
  INSERT INTO public.branches (id, organization_id, code, name, timezone)
    VALUES (v_branch, v_org, 'sg52', 'Route Loading', 'Asia/Riyadh'),
           (v_other_branch, v_org, 'sg52-other', 'Other Warehouse', 'Asia/Riyadh'),
           (v_foreign_branch, v_other_org, 'sg52-foreign', 'Foreign Warehouse', 'Asia/Riyadh');
  INSERT INTO public.clients (id, organization_id, name, slug, status)
    VALUES (v_client, v_org, 'SG52', 'sg52-' || v_client, 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type) VALUES
    (v_driver, v_org, 'sg52-' || v_driver || '@example.com', 'Driver', 'driver', 'active', 'tenant'),
    (v_other, v_org, 'sg52-' || v_other || '@example.com', 'Other driver', 'driver', 'active', 'tenant'),
    (v_loader, v_org, 'sg52-' || v_loader || '@example.com', 'Warehouse loader', 'account_manager', 'active', 'tenant'),
    (v_other_loader, v_org, 'sg52-' || v_other_loader || '@example.com', 'Other warehouse loader', 'account_manager', 'active', 'tenant'),
    (v_dispatch, v_org, 'sg52-' || v_dispatch || '@example.com', 'Dispatch operator', 'ops_admin', 'active', 'tenant'),
    (v_outside, v_other_org, 'sg52-' || v_outside || '@example.com', 'Outside driver', 'driver', 'active', 'tenant');
  INSERT INTO public.shipments (organization_id, client_id, tracking_number, service_type, status)
    SELECT v_org, v_client, 'SG52' || upper(left(v_org::text, 8)) || n, 'delivery', 'pending' FROM generate_series(1, 3) n;
  SELECT array_agg(id ORDER BY tracking_number) INTO v_shipments FROM public.shipments WHERE organization_id = v_org;
  INSERT INTO public.shipment_boxes (organization_id, client_id, shipment_id, box_number, barcode, weight_kg, cold_chain)
    SELECT v_org, v_client, id, 1, tracking_number || ':1', 1.2, CASE WHEN id = v_shipments[1] THEN TRUE ELSE NULL END
    FROM public.shipments WHERE organization_id = v_org;
  SELECT array_agg(sb.id ORDER BY s.tracking_number) INTO v_boxes
    FROM public.shipment_boxes sb JOIN public.shipments s ON s.id = sb.shipment_id AND s.client_id = sb.client_id WHERE sb.organization_id = v_org;
  SELECT route_run_id INTO v_route FROM public.create_route_run_v1(jsonb_build_object(
    'organization_id', v_org, 'branch_id', v_branch, 'driver_user_id', v_driver,
    'stops', (SELECT jsonb_agg(jsonb_build_object('shipment_id', id, 'client_id', v_client, 'stop_kind', 'delivery', 'sequence_order', n))
      FROM unnest(v_shipments) WITH ORDINALITY t(id, n))
  ));
  UPDATE public.route_runs SET driver_user_id = v_driver WHERE id = v_route;
  SELECT array_agg(id ORDER BY sequence_order) INTO v_stops FROM public.route_stops WHERE route_run_id = v_route;
  INSERT INTO public.route_runs (id, organization_id, branch_id)
  VALUES (v_other_branch_route, v_org, v_other_branch),
         (v_foreign_route, v_other_org, v_foreign_branch),
         (v_no_branch_route, v_org, NULL);
  SELECT role_id INTO STRICT v_warehouse_role
  FROM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['warehouse_operator'], v_loader);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['driver'], v_loader);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  VALUES (v_org, v_loader, v_warehouse_role), (v_org, v_other_loader, v_warehouse_role);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT v_org, actor.user_id, r.id FROM public.rbac_roles r
  CROSS JOIN (VALUES (v_driver), (v_other)) AS actor(user_id)
  WHERE organization_id = v_org AND key = 'driver';
  INSERT INTO public.branch_memberships (branch_id, user_id, role_key, effective_from, effective_to)
  VALUES (v_branch, v_loader, 'warehouse_operator', now(), NULL),
         (v_other_branch, v_loader, 'warehouse_operator', now() - interval '2 days', now()),
         (v_other_branch, v_loader, 'other_warehouse_role', now(), NULL),
         (v_branch, v_other, 'driver', now(), NULL),
         (v_other_branch, v_other_loader, 'warehouse_operator', now(), NULL);
  INSERT INTO public.user_devices (organization_id, user_id, device_platform, device_identifier_sha256)
  VALUES (v_org, v_loader, 'scanner', encode(digest(v_loader::text, 'sha256'), 'hex'))
  RETURNING id INTO v_loader_device;
  INSERT INTO public.user_devices (organization_id, user_id, device_platform, device_identifier_sha256)
  VALUES (v_org, v_driver, 'scanner', encode(digest(v_driver::text, 'sha256'), 'hex'))
  RETURNING id INTO v_driver_device;
  SELECT barcode INTO STRICT v_barcode FROM public.shipment_boxes WHERE id = v_boxes[1];
  v_load_input := jsonb_build_object(
    'organization_id', v_org, 'route_run_id', v_route, 'route_stop_id', v_stops[1],
    'scan_type', 'load', 'barcode', v_barcode, 'device_id', v_loader_device,
    'idempotency_key', 'sg52-loader-scanned'
  );
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';

  v_result := api.ui_route_run_execution_manifest_v1(v_route);
  v_before := v_result->'scan_out';
  RETURN NEXT ok(public.route_run_scan_out_reconciliation_v1(v_route) IS NOT NULL,
    'assigned driver can call the guarded canonical route reconciliation function');
  RETURN NEXT is(jsonb_array_length(v_result#>'{load_manifest,parcels}'), 3, 'canonical route readback contains three real parcels');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_result#>'{load_manifest,parcels}') p WHERE p->>'status' <> 'pending'), 'unscanned parcels default to pending, not driver-declared missing');
  RETURN NEXT is(v_result#>>'{scan_out,missing_stop_count}', '3', 'legacy unscanned stop aggregate is preserved');
  RETURN NEXT is((SELECT p->'cold_chain' FROM jsonb_array_elements(v_result#>'{load_manifest,parcels}') p WHERE p->>'shipment_box_id' = v_boxes[2]::text), 'null'::jsonb, 'unrecorded cold-chain stays unknown');
  RETURN NEXT ok((v_result#>>'{load_manifest,can_record_actions}')::boolean, 'assigned driver can request route loading actions');
  v_input := jsonb_build_object('route_run_id', v_route, 'organization_id', v_org, 'actor_user_id', v_driver,
    'route_stop_id', v_stops[1], 'shipment_box_id', v_boxes[1], 'action', 'mark_missing', 'idempotency_key', 'missing-1', 'note', 'Not in vehicle');
  v_result := api.ui_record_route_load_action_v1(v_input);
  RETURN NEXT is((SELECT p->>'status' FROM jsonb_array_elements(v_result#>'{load_manifest,parcels}') p WHERE p->>'shipment_box_id' = v_boxes[1]::text), 'missing', 'server readback confirms declared missing');
  RETURN NEXT is((SELECT p->>'reason' FROM jsonb_array_elements(v_result#>'{load_manifest,parcels}') p WHERE p->>'shipment_box_id' = v_boxes[1]::text), 'Not in vehicle', 'server readback preserves optional reason');
  RETURN NEXT is(api.ui_route_run_execution_manifest_v1(v_route)->'scan_out', v_before, 'declaring missing does not relax legacy departure/scan-out contract');
  RETURN NEXT is(api.ui_route_run_execution_manifest_v1(v_route)->>'manifest_hash',
    (SELECT route_execution_manifest->>'manifest_hash' FROM api.route_runs WHERE id = v_route), 'legacy manifest hash stays equal across existing route read surfaces');
  RETURN NEXT is(api.ui_record_route_load_action_v1(v_input)->>'event_id', v_result->>'event_id', 'same offline intent replays idempotently');
  RETURN NEXT throws_ok(format('SELECT api.ui_record_route_load_action_v1(%L::jsonb)', v_input || '{"note":"different"}'::jsonb), '23514', 'route_load_idempotency_conflict', 'changed payload cannot reuse an intent key');
  v_result := api.ui_record_route_load_action_v1(v_input || '{"action":"undo_missing","idempotency_key":"undo-1","note":null}'::jsonb);
  RETURN NEXT is((SELECT p->>'status' FROM jsonb_array_elements(v_result#>'{load_manifest,parcels}') p WHERE p->>'shipment_box_id' = v_boxes[1]::text), 'pending', 'undo restores pending, not scanned');
  RETURN NEXT throws_ok(format('SELECT api.ui_record_route_load_action_v1(%L::jsonb)', v_input || '{"action":"report_discrepancy","route_stop_id":null,"shipment_box_id":null,"note":null,"idempotency_key":"bad-report"}'::jsonb), '22023', 'route_load_discrepancy_note_required', 'discrepancy requires a note');
  v_result := api.ui_record_route_load_action_v1(v_input || '{"action":"report_discrepancy","route_stop_id":null,"shipment_box_id":null,"note":"Wrong cage","idempotency_key":"report-1"}'::jsonb);
  RETURN NEXT is(v_result#>>'{load_manifest,last_discrepancy}', 'Wrong cage', 'discrepancy is recorded by the server');
  RETURN NEXT throws_ok(format('SELECT api.ui_record_route_load_action_v1(%L::jsonb)', v_input || jsonb_build_object('route_stop_id', gen_random_uuid(), 'idempotency_key', 'outside')), '42501', 'route_load_parcel_outside_route', 'foreign or nonexistent stop cannot target a parcel');
  RETURN NEXT throws_ok(format('SELECT api.ui_record_route_load_action_v1(%L::jsonb)', v_input || jsonb_build_object('actor_user_id', v_other)), '42501', 'route_load_actor_mismatch', 'old offline actor identity cannot execute as the new actor');
  RETURN NEXT throws_ok(format('SELECT api.ui_record_route_load_action_v1(%L::jsonb)', v_input || jsonb_build_object('organization_id', gen_random_uuid())), '42501', 'route_load_scope_denied', 'client-supplied foreign organization is rejected');

  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT is((SELECT count(*)::int FROM public.route_load_manifest_actions WHERE route_run_id = v_route), 3, 'only mark, undo and report were written; replay did not append');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.audit_table_changes WHERE table_name = 'route_load_manifest_actions' AND organization_id = v_org AND op = 'INSERT'), 'canonical audit trigger records loading actions');
  EXECUTE 'SET LOCAL ROLE service_role';
  RETURN NEXT ok(NOT has_table_privilege('service_role', 'public.route_load_manifest_actions', 'UPDATE,DELETE,TRUNCATE'), 'service role cannot rewrite or erase the action ledger despite default grants');
  RETURN NEXT throws_ok('UPDATE public.route_load_manifest_actions SET note = note WHERE FALSE', '42501', 'permission denied for table route_load_manifest_actions', 'service role update is actually denied');
  RETURN NEXT throws_ok('DELETE FROM public.route_load_manifest_actions WHERE FALSE', '42501', 'permission denied for table route_load_manifest_actions', 'service role delete is actually denied');
  RETURN NEXT throws_ok('TRUNCATE public.route_load_manifest_actions', '42501', 'permission denied for table route_load_manifest_actions', 'service role truncate is actually denied');
  EXECUTE 'SET LOCAL ROLE postgres';
  INSERT INTO public.scan_events (organization_id, route_run_id, route_stop_id, shipment_id, client_id, scan_type, barcode, captured_at)
    SELECT v_org, v_route, v_stops[2], sb.shipment_id, v_client, 'load', sb.barcode, now() FROM public.shipment_boxes sb WHERE id = v_boxes[2];
  INSERT INTO public.scan_events (organization_id, route_run_id, scan_type, barcode, captured_at)
    VALUES (v_org, v_route, 'load', 'SG52EXTRA:1', now());
  EXECUTE 'SET LOCAL ROLE authenticated';
  v_result := api.ui_route_run_execution_manifest_v1(v_route);
  RETURN NEXT is((SELECT p->>'status' FROM jsonb_array_elements(v_result#>'{load_manifest,parcels}') p WHERE p->>'shipment_box_id' = v_boxes[2]::text), 'scanned', 'exact parcel load scan confirms scanned state');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(v_result#>'{load_manifest,parcels}') p WHERE p->>'status' = 'extra' AND p->>'barcode' = 'SG52EXTRA:1'), 'unexpected route barcode is rendered as extra without foreign parcel data');
  RETURN NEXT throws_ok(format('SELECT api.ui_record_route_load_action_v1(%L::jsonb)', v_input || jsonb_build_object('route_stop_id', v_stops[2], 'shipment_box_id', v_boxes[2], 'idempotency_key', 'scanned-missing')), '23514', 'route_load_parcel_already_scanned', 'scanned parcel cannot be marked missing');
  RETURN NEXT ok(NOT has_table_privilege('authenticated', 'public.route_load_manifest_actions', 'INSERT,UPDATE,DELETE'), 'authenticated users cannot write around the guarded RPC');
  RETURN NEXT ok(NOT has_function_privilege('anon', 'api.ui_record_route_load_action_v1(jsonb)', 'EXECUTE'), 'anonymous action calls are denied');
  PERFORM set_config('request.jwt.claim.sub', v_other::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_other, 'role', 'authenticated')::text, true);
  RETURN NEXT throws_ok(format('SELECT api.ui_record_route_load_action_v1(%L::jsonb)', v_input || jsonb_build_object('actor_user_id', v_other)), '42501', format('route_run %s is not visible to the current actor', v_route), 'another driver cannot change the route');
  RETURN NEXT throws_ok(format('SELECT api.ui_route_run_execution_manifest_v1(%L::uuid)', v_route), '42501', NULL, 'an unassigned driver with an active membership at the warehouse cannot read its manifest');
  RETURN NEXT throws_ok(format('SELECT public.route_run_scan_out_reconciliation_v1(%L::uuid)', v_route), '42501', NULL,
    'an unassigned same-tenant driver cannot call the guarded canonical route reconciliation function');
  PERFORM set_config('request.jwt.claim.sub', v_outside::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_outside, 'role', 'authenticated')::text, true);
  RETURN NEXT throws_ok(format('SELECT api.ui_route_run_execution_manifest_v1(%L::uuid)', v_route), '42501', format('route_run %s is outside the current organization', v_route), 'foreign organization cannot read parcel data');
  RETURN NEXT throws_ok(format('SELECT public.route_run_scan_out_reconciliation_v1(%L::uuid)', v_route), '42501', NULL,
    'a cross-tenant caller cannot call the guarded canonical route reconciliation function');
  RETURN NEXT throws_ok(format('SELECT api.ui_record_route_load_action_v1(%L::jsonb)', v_input || jsonb_build_object('actor_user_id', v_outside, 'organization_id', v_other_org)), '42501', format('route_run %s is outside the current organization', v_route), 'foreign organization cannot append loading actions');
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  PERFORM set_config('request.jwt.claim.sub', v_loader::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_loader, 'role', 'authenticated', 'organization_id', v_org)::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(public.user_has_permission_v1('route_execution_manifest.read', v_org), 'loader provisioned from the warehouse template has the manifest permission');
  RETURN NEXT ok(public.route_run_scan_out_reconciliation_v1(v_route) IS NOT NULL,
    'warehouse operator with manifest read permission can call the guarded canonical route reconciliation function');
  RETURN NEXT is(api.ui_route_run_execution_manifest_v1(v_route)->>'manifest_hash', v_result->>'manifest_hash', 'loader can read the canonical manifest at their warehouse');
  RETURN NEXT is(
    (SELECT p->>'status' FROM jsonb_array_elements(api.ui_route_run_execution_manifest_v1(v_route)#>'{load_manifest,parcels}') p
     WHERE p->>'shipment_box_id' = v_boxes[2]::text),
    'scanned', 'loader can read saved parcel scan state at their warehouse'
  );
  RETURN NEXT is((api.ui_route_run_execution_manifest_v1(v_route)#>>'{load_manifest,can_record_actions}')::boolean, FALSE, 'loader manifest leaves route load action permissions disabled');
  RETURN NEXT throws_ok(format('SELECT api.ui_route_run_execution_manifest_v1(%L::uuid)', v_other_branch_route), '42501', NULL, 'expired or unrelated role memberships cannot read another warehouse manifest');
  RETURN NEXT throws_ok(format('SELECT api.ui_route_run_execution_manifest_v1(%L::uuid)', v_foreign_route), '42501', NULL, 'loader cannot read another organization manifest');
  RETURN NEXT throws_ok(format('SELECT api.ui_route_run_execution_manifest_v1(%L::uuid)', v_no_branch_route), '42501', NULL, 'loader cannot read a route with no warehouse assignment');
  RETURN NEXT is(public.route_run_execution_manifest_current_v1(v_other_branch_route), NULL::jsonb, 'direct manifest projection also denies another warehouse');
  RETURN NEXT ok(NOT public.user_has_capability_v1('routes.write', 'tenant', v_org), 'loader is not granted routes.write');
  RETURN NEXT throws_ok(format('SELECT api.ui_record_route_load_action_v1(%L::jsonb)', v_input || jsonb_build_object('actor_user_id', v_loader)), '42501', NULL, 'manifest permission does not allow route load actions');
  RETURN NEXT ok(NOT has_function_privilege('authenticated', 'public.warehouse_route_manifest_visible_v1(uuid,text)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.route_run_assignment_projection_current_v1(uuid,boolean)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.route_stop_load_scan_readback_v1(uuid,uuid,uuid,uuid,uuid,boolean)', 'EXECUTE'),
    'authorization and projection helpers stay private');

  EXECUTE 'SET LOCAL ROLE postgres';
  INSERT INTO public.shipment_boxes (organization_id, client_id, shipment_id, box_number, barcode)
  SELECT v_org, v_client, id, 2, tracking_number || ':2'
  FROM public.shipments WHERE id = v_shipments[1]
  RETURNING barcode INTO STRICT v_second_barcode;
  EXECUTE 'SET LOCAL ROLE authenticated';
  SELECT scan_event_id INTO STRICT v_load_event FROM api.record_scan_event_v1(v_load_input) WHERE created;
  RETURN NEXT is(
    (SELECT scan_event_id FROM api.record_scan_event_v1(v_load_input) WHERE NOT created),
    v_load_event, 'warehouse parcel load scan replays the same event'
  );
  RETURN NEXT is(
    (SELECT p->>'status' FROM jsonb_array_elements(api.ui_route_run_execution_manifest_v1(v_route)#>'{load_manifest,parcels}') p
     WHERE p->>'shipment_box_id' = v_boxes[1]::text),
    'scanned', 'warehouse load scan appears in the re-read manifest'
  );
  RETURN NEXT is(api.ui_route_run_execution_manifest_v1(v_route)#>>'{scan_out,missing_stop_count}',
    '2', 'a stop with an unscanned parcel stays incomplete');
  RETURN NEXT ok((SELECT created FROM api.record_scan_event_v1(v_load_input || jsonb_build_object(
    'barcode', v_second_barcode, 'idempotency_key', 'sg52-loader-second-box'
  ))), 'warehouse operator can scan the second parcel on the same stop');
  RETURN NEXT is(api.ui_route_run_execution_manifest_v1(v_route)->'scan_out'->>'duplicate_scan_count',
    '0', 'different parcels on the same stop do not count as duplicate scans');
  RETURN NEXT throws_ok(format('SELECT * FROM api.record_scan_event_v1(%L::jsonb)',
    v_load_input || jsonb_build_object('organization_id', v_other_org, 'idempotency_key', 'sg52-denied-org')),
    '42501', NULL, 'warehouse operator cannot scan for another organization');

  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.branch_memberships SET is_active = FALSE
  WHERE branch_id = v_branch AND user_id = v_loader AND role_key = 'warehouse_operator';
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(format('SELECT api.ui_route_run_execution_manifest_v1(%L::uuid)', v_route), '42501', NULL, 'an in-date but inactive warehouse membership cannot read the manifest');
  RETURN NEXT throws_ok(format('SELECT * FROM api.record_scan_event_v1(%L::jsonb)',
    v_load_input || '{"idempotency_key":"sg52-denied-inactive"}'), '42501',
    'Route load scan requires an active warehouse assignment', 'inactive warehouse membership cannot scan a parcel');

  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.branch_memberships SET is_active = TRUE
  WHERE branch_id = v_branch AND user_id = v_loader AND role_key = 'warehouse_operator';
  UPDATE public.rbac_user_role_assignments SET revoked_at = now()
  WHERE organization_id = v_org AND user_id = v_loader AND role_id = v_warehouse_role;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(format('SELECT api.ui_route_run_execution_manifest_v1(%L::uuid)', v_route), '42501', NULL, 'a revoked warehouse role assignment cannot read the manifest');
  RETURN NEXT throws_ok(format('SELECT * FROM public.record_scan_event_v1(%L::jsonb)',
    v_load_input || '{"idempotency_key":"sg52-denied-revoked"}'), '42501',
    'Route load scan requires an active warehouse assignment', 'revoked role cannot scan through the shared writer');

  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.rbac_user_role_assignments SET revoked_at = NULL
  WHERE organization_id = v_org AND user_id = v_loader AND role_id = v_warehouse_role;
  UPDATE public.rbac_roles SET is_active = FALSE WHERE id = v_warehouse_role;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(format('SELECT api.ui_route_run_execution_manifest_v1(%L::uuid)', v_route), '42501', NULL, 'an active assignment to an inactive warehouse role cannot read the manifest');
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.rbac_roles SET is_active = TRUE WHERE id = v_warehouse_role;
  EXECUTE 'SET LOCAL ROLE authenticated';

  PERFORM set_config('request.jwt.claim.sub', v_other_loader::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_other_loader, 'role', 'authenticated')::text, true);
  RETURN NEXT throws_ok(format('SELECT * FROM api.record_scan_event_v1(%L::jsonb)',
    v_load_input || '{"idempotency_key":"sg52-denied-warehouse"}'), '42501',
    'Route load scan requires an active warehouse assignment', 'an active operator from another warehouse cannot scan the route parcel');
  PERFORM set_config('request.jwt.claim.sub', v_other::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_other, 'role', 'authenticated')::text, true);
  RETURN NEXT throws_ok(format('SELECT * FROM api.record_scan_event_v1(%L::jsonb)',
    v_load_input || '{"idempotency_key":"sg52-denied-driver-stop"}'), '42501',
    'Route load scan requires an active warehouse assignment', 'an unassigned driver cannot load a parcel on the route');
  RETURN NEXT throws_ok(format('SELECT * FROM api.record_scan_event_v1(%L::jsonb)',
    (v_load_input - 'route_stop_id') || '{"idempotency_key":"sg52-denied-driver-run"}'), '42501',
    'Route load scan requires an active warehouse assignment', 'an unassigned driver cannot scan the route load without a stop');
  PERFORM set_config('request.jwt.claim.sub', v_loader::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_loader, 'role', 'authenticated')::text, true);
  RETURN NEXT throws_ok(format('SELECT * FROM api.record_scan_event_v1(%L::jsonb)',
    v_load_input || '{"barcode":"SG52EXTRA:1","idempotency_key":"sg52-denied-parcel"}'), '23514',
    'Barcode does not match a parcel at this stop', 'warehouse load confirmation requires a parcel on the route stop');

  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_loader, 'role', 'authenticated', 'organization_id', v_other_org)::text, true);
  RETURN NEXT throws_ok(format('SELECT api.ui_route_run_execution_manifest_v1(%L::uuid)', v_route), '42501', NULL, 'loader cannot read with a contradictory organization claim');
  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT ok(EXISTS (
    SELECT 1 FROM public.scan_events se WHERE se.id = v_load_event AND se.organization_id = v_org
      AND se.branch_id = v_branch AND se.actor_user_id = v_loader
      AND se.scan_type = 'load' AND se.barcode = v_barcode AND se.route_stop_id = v_stops[1]
  ), 'persisted warehouse scan keeps parcel, actor, organization and branch');
  RETURN NEXT ok(NOT EXISTS (
    SELECT 1 FROM public.scan_events WHERE organization_id IN (v_org, v_other_org) AND idempotency_key LIKE 'sg52-denied-%'
  ) AND NOT EXISTS (
    SELECT 1 FROM public.scan_event_dedupe WHERE organization_id IN (v_org, v_other_org) AND idempotency_key LIKE 'sg52-denied-%'
  ), 'denied attempts leave the scan and dedupe ledgers empty');

  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  v_driver_scan := jsonb_build_object('barcode', v_barcode, 'device_id', v_driver_device);
  v_result := api.ui_execute_route_run_scanout_v1('routes.scan_load', 'routes', ARRAY[v_route::text],
    p_params => v_driver_scan || '{"idempotency_key":"sg52-driver-run"}');
  RETURN NEXT ok((v_result->>'scan_created')::boolean, 'the assigned driver can scan the route load without a stop');
  v_result := api.ui_execute_route_run_scanout_v1('routes.scan_load', 'routes', ARRAY[v_route::text],
    p_params => v_driver_scan || jsonb_build_object('route_stop_id', v_stops[1], 'idempotency_key', 'sg52-driver-stop'));
  RETURN NEXT ok((v_result->>'scan_created')::boolean, 'the assigned driver can scan the route load at a stop');

  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT is((
    SELECT count(*)::int FROM public.scan_events
    WHERE organization_id = v_org AND route_run_id = v_route AND actor_user_id = v_driver
      AND scan_type = 'load' AND barcode = v_barcode
      AND ((idempotency_key = 'sg52-driver-run' AND route_stop_id IS NULL)
        OR (idempotency_key = 'sg52-driver-stop' AND route_stop_id = v_stops[1]))
  ), 2, 'both driver scan paths persist the expected route and stop');
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  SELECT policy INTO v_policy_before FROM public.resolve_access_control_policy_v1('tenant', v_org, FALSE) LIMIT 1;
  PERFORM 1 FROM public.upsert_settings_value_v1('access_control_policy', 'tenant', v_org,
    v_policy_before || jsonb_build_object('denies', jsonb_build_array(jsonb_build_object('capability_key', 'tasks.complete', 'scope_type', 'tenant', 'scope_id', v_org))), 1, 'SG52 deny test');
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'access_control_policy:%';
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(NOT (api.ui_route_run_execution_manifest_v1(v_route)#>>'{load_manifest,can_record_actions}')::boolean, 'readback disables actions after capability revocation');
  RETURN NEXT throws_ok(format('SELECT api.ui_record_route_load_action_v1(%L::jsonb)', v_input || '{"idempotency_key":"denied-new"}'::jsonb), '42501', 'Capability denied: tasks.complete', 'queued intent is reauthorized against current capability policy');
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  PERFORM 1 FROM public.upsert_settings_value_v1('access_control_policy', 'tenant', v_org, v_policy_before, 1, 'SG52 restore fixture policy');
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'access_control_policy:%';
  UPDATE public.route_runs SET status = 'completed' WHERE id = v_route;
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(format('SELECT api.ui_record_route_load_action_v1(%L::jsonb)', v_input || '{"idempotency_key":"terminal-new"}'::jsonb), '23514', 'route_load_terminal', 'terminal route cannot receive new loading mutations');

  -- PostgREST executes GET and STABLE RPC reads in a read-only transaction.
  SET LOCAL transaction_read_only = on;
  RETURN NEXT is(api.ui_route_run_execution_manifest_v1(v_route)->>'route_run_id', v_route::text, 'assigned driver reads the manifest RPC in a read-only transaction');
  RETURN NEXT is((SELECT route_execution_manifest->>'route_run_id' FROM api.route_runs WHERE id = v_route), v_route::text, 'assigned driver reads the route view manifest in a read-only transaction');

  PERFORM set_config('request.jwt.claim.sub', v_dispatch::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_dispatch, 'role', 'authenticated')::text, true);
  RETURN NEXT ok(public.route_run_scan_out_reconciliation_v1(v_route) IS NOT NULL,
    'tenant operator with route visibility can call the guarded canonical route reconciliation function');
  RETURN NEXT is(api.ui_route_run_execution_manifest_v1(v_route)->>'route_run_id', v_route::text, 'dispatch operator reads the manifest RPC in a read-only transaction');
  RETURN NEXT is((SELECT route_execution_manifest->>'route_run_id' FROM api.route_runs WHERE id = v_route), v_route::text, 'dispatch operator reads the route view manifest in a read-only transaction');

  PERFORM set_config('request.jwt.claim.sub', v_loader::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_loader, 'role', 'authenticated', 'organization_id', v_org)::text, true);
  RETURN NEXT is(api.ui_route_run_execution_manifest_v1(v_route)->>'route_run_id', v_route::text, 'warehouse operator reads the manifest RPC in a read-only transaction');
  RETURN NEXT is((SELECT id FROM api.route_runs WHERE id = v_route), NULL::uuid, 'warehouse operator is still denied general route view access in a read-only transaction');
END;
$test$;
SELECT * FROM pg_temp.test_driver_route_load_manifest_v1();
SET LOCAL ROLE postgres;
SELECT is(
  (SELECT array_agg(ARRAY[template.key, permission.value] ORDER BY template.key, permission.value)
    FROM public.rbac_role_template_permissions grant_row
    JOIN public.rbac_role_templates template ON template.id = grant_row.role_template_id
    JOIN public.lookup_values permission ON permission.id = grant_row.permission_id
    JOIN public.lookup_definitions definition ON definition.id = permission.lookup_definition_id
    WHERE definition.category = 'rbac_permission' AND permission.organization_id IS NULL
      AND permission.value IN ('route_execution_manifest.read', 'route_execution_manifest.load')),
  ARRAY[
    ['super_admin', 'route_execution_manifest.load'],
    ['super_admin', 'route_execution_manifest.read'],
    ['warehouse_operator', 'route_execution_manifest.load'],
    ['warehouse_operator', 'route_execution_manifest.read']
  ],
  'only the warehouse operator and super admin templates include both manifest permissions'
);
SELECT * FROM finish();
ROLLBACK;
