-- #2186: record_scan_event_v1 accepts a load scan only while its route is planned, on every role path.
BEGIN;
SET search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(50);

CREATE FUNCTION pg_temp.p2186_act(p_user UUID)
RETURNS VOID LANGUAGE plpgsql AS $act$
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END;
$act$;

CREATE FUNCTION pg_temp.test_route_load_scan_planned_only_v1()
RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  v_org UUID := gen_random_uuid(); v_other_org UUID := gen_random_uuid();
  v_branch UUID := gen_random_uuid(); v_client UUID := gen_random_uuid();
  v_driver UUID := gen_random_uuid(); v_loader UUID := gen_random_uuid(); v_dispatch UUID := gen_random_uuid();
  v_outside_driver UUID := gen_random_uuid(); v_outside_dispatch UUID := gen_random_uuid();
  v_platform UUID := gen_random_uuid(); v_unassigned UUID := gen_random_uuid();
  v_warehouse_role UUID; v_route UUID; v_shipments UUID[]; v_boxes UUID[]; v_stops UUID[]; v_barcodes TEXT[];
  v_device JSONB := '{}'::jsonb; v_actor RECORD; v_status TEXT; v_scan RECORD; v_loader_scan UUID; v_driver_scan UUID;
  v_scan_input JSONB; v_result JSONB; v_receipt JSONB;
  v_dispatch_scan UUID; v_platform_scan UUID;
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'P2186 Route Loading', 'p2186-' || v_org), (v_other_org, 'P2186 Outside', 'p2186-' || v_other_org);
  INSERT INTO public.branches (id, organization_id, code, name, timezone)
  VALUES (v_branch, v_org, 'p2186', 'P2186 Warehouse', 'Asia/Riyadh');
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'P2186', 'p2186-' || v_client, 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT actor.id, actor.org_id, 'p2186-' || actor.id || '@example.com', actor.label, actor.user_type, 'active', 'tenant'
  FROM (VALUES
    (v_driver, v_org, 'Driver', 'driver'),
    (v_loader, v_org, 'Warehouse loader', 'account_manager'),
    (v_dispatch, v_org, 'Dispatcher', 'ops_admin'),
    (v_unassigned, v_org, 'Unassigned account', 'account_manager'),
    (v_outside_driver, v_other_org, 'Outside driver', 'driver'),
    (v_outside_dispatch, v_other_org, 'Outside dispatcher', 'ops_admin')
  ) AS actor(id, org_id, label, user_type);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (v_platform, v_other_org, 'p2186-' || v_platform || '@example.com', 'Platform operator', 'super_admin', 'active', 'platform');

  INSERT INTO public.shipments (organization_id, client_id, tracking_number, service_type, status)
  SELECT v_org, v_client, 'P2186' || upper(left(v_org::text, 8)) || n, 'delivery', 'pending' FROM generate_series(1, 4) n;
  SELECT array_agg(id ORDER BY tracking_number) INTO v_shipments FROM public.shipments WHERE organization_id = v_org;
  INSERT INTO public.shipment_boxes (organization_id, client_id, shipment_id, box_number, barcode, weight_kg)
  SELECT v_org, v_client, id, 1, tracking_number || ':1', 1.0 FROM public.shipments WHERE organization_id = v_org;
  SELECT array_agg(sb.id ORDER BY s.tracking_number), array_agg(sb.barcode ORDER BY s.tracking_number)
    INTO v_boxes, v_barcodes
    FROM public.shipment_boxes sb JOIN public.shipments s ON s.id = sb.shipment_id AND s.client_id = sb.client_id
   WHERE sb.organization_id = v_org;
  SELECT route_run_id INTO v_route FROM public.create_route_run_v1(jsonb_build_object(
    'organization_id', v_org, 'branch_id', v_branch, 'driver_user_id', v_driver,
    'stops', (SELECT jsonb_agg(jsonb_build_object('shipment_id', id, 'client_id', v_client, 'stop_kind', 'delivery', 'sequence_order', n))
      FROM unnest(v_shipments) WITH ORDINALITY t(id, n))
  ));
  UPDATE public.route_runs SET driver_user_id = v_driver WHERE id = v_route;
  SELECT array_agg(id ORDER BY sequence_order) INTO v_stops FROM public.route_stops WHERE route_run_id = v_route;

  SELECT role_id INTO STRICT v_warehouse_role
  FROM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['warehouse_operator'], v_loader);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['driver', 'ops_admin'], v_dispatch);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_other_org, ARRAY['driver', 'ops_admin'], v_outside_dispatch);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  VALUES (v_org, v_loader, v_warehouse_role);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT r.organization_id, actor.user_id, r.id
  FROM (VALUES (v_org, v_driver, 'driver'), (v_org, v_dispatch, 'ops_admin'),
               (v_other_org, v_outside_driver, 'driver'), (v_other_org, v_outside_dispatch, 'ops_admin')
  ) AS actor(org_id, user_id, role_key)
  JOIN public.rbac_roles r ON r.organization_id = actor.org_id AND r.key = actor.role_key;
  INSERT INTO public.branch_memberships (branch_id, user_id, role_key, effective_from, effective_to)
  VALUES (v_branch, v_loader, 'warehouse_operator', now(), NULL);

  FOR v_actor IN
    SELECT actor.user_id, actor.org_id
    FROM (VALUES (v_loader, v_org), (v_driver, v_org), (v_dispatch, v_org),
                 (v_platform, v_org), (v_outside_driver, v_other_org), (v_outside_dispatch, v_other_org)) AS actor(user_id, org_id)
  LOOP
    INSERT INTO public.user_devices (organization_id, user_id, device_platform, device_identifier_sha256)
    VALUES (v_actor.org_id, v_actor.user_id, 'scanner', encode(digest('p2186:' || v_actor.user_id::text, 'sha256'), 'hex'))
    RETURNING jsonb_set(v_device, ARRAY[v_actor.user_id::text], to_jsonb(id)) INTO v_device;
  END LOOP;

  RETURN NEXT is((SELECT status FROM public.route_runs WHERE id = v_route), 'planned', 'a new route starts planned');
  PERFORM pg_temp.p2186_act(v_dispatch);
  RETURN NEXT ok(public.user_has_resource_capability_v1('routes', 'write', 'tenant', v_org),
    'the dispatcher reaches the writer through routes.write');

  -- Planned: every role path still records a real load.
  PERFORM pg_temp.p2186_act(v_loader);
  SELECT * INTO v_scan FROM public.record_scan_event_v1(jsonb_build_object(
    'organization_id', v_org, 'route_run_id', v_route, 'route_stop_id', v_stops[1], 'scan_type', 'load',
    'barcode', v_barcodes[1], 'device_id', v_device->>v_loader::text, 'idempotency_key', 'p2186-planned-loader'));
  v_loader_scan := v_scan.scan_event_id;
  RETURN NEXT ok(v_scan.created, 'warehouse loader can load a parcel on a planned route');
  PERFORM pg_temp.p2186_act(v_driver);
  SELECT * INTO v_scan FROM public.record_scan_event_v1(jsonb_build_object(
    'organization_id', v_org, 'route_run_id', v_route, 'route_stop_id', v_stops[2], 'scan_type', 'load',
    'barcode', v_barcodes[2], 'device_id', v_device->>v_driver::text, 'idempotency_key', 'p2186-planned-driver'));
  v_driver_scan := v_scan.scan_event_id;
  RETURN NEXT ok(v_scan.created, 'assigned driver can load a parcel on a planned route');

  -- The key remains locked through the transaction. The multi-session suite
  -- exercises the waiting retry and verifies the batch order.
  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT ok(EXISTS (
    SELECT 1
    FROM pg_catalog.pg_locks held
    CROSS JOIN LATERAL (
      SELECT hashtextextended('record_scan_event_v1:' || v_org::text || ':p2186-planned-driver', 0) AS h
    ) lock_key
    WHERE held.pid = pg_backend_pid() AND held.locktype = 'advisory'
      AND held.mode = 'ExclusiveLock' AND held.granted AND held.objsubid = 1
      AND held.classid = ((lock_key.h >> 32) & 4294967295)::oid
      AND held.objid = (lock_key.h & 4294967295)::oid
  ), 'a load scan holds its same-key lock until commit');

  PERFORM pg_temp.p2186_act(v_dispatch);
  SELECT * INTO v_scan FROM public.record_scan_event_v1(jsonb_build_object(
    'organization_id', v_org, 'route_run_id', v_route, 'route_stop_id', v_stops[3], 'scan_type', 'load',
    'barcode', v_barcodes[3], 'device_id', v_device->>v_dispatch::text, 'idempotency_key', 'p2186-planned-dispatch'));
  v_dispatch_scan := v_scan.scan_event_id;
  RETURN NEXT ok(v_scan.created, 'dispatcher can load a parcel on a planned route');
  v_scan_input := jsonb_build_object(
    'organization_id', v_org, 'route_stop_id', v_stops[3], 'scan_type', 'load',
    'barcode', v_barcodes[3], 'idempotency_key', 'p2186-planned-dispatch');
  RETURN NEXT is((
    SELECT array_agg(scan_event_id ORDER BY item_index)
    FROM api.record_scan_events_batch_v1(jsonb_build_array(v_scan_input, v_scan_input))
    WHERE NOT created
  ), ARRAY[v_dispatch_scan, v_dispatch_scan], 'the batch API returns receipt results in input order');

  PERFORM pg_temp.p2186_act(v_platform);
  SELECT * INTO v_scan FROM public.record_scan_event_v1(jsonb_build_object(
    'organization_id', v_org, 'route_run_id', v_route, 'route_stop_id', v_stops[3], 'scan_type', 'load',
    'barcode', v_barcodes[3], 'device_id', v_device->>v_platform::text, 'idempotency_key', 'p2186-planned-platform'));
  v_platform_scan := v_scan.scan_event_id;
  RETURN NEXT ok(v_scan.created, 'platform operator can load in the explicitly selected organization');

  -- Departure moves the route out of planned.
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.route_runs SET status = 'in_progress', started_at = now() WHERE id = v_route;

  PERFORM pg_temp.p2186_act(v_loader);
  RETURN NEXT is((SELECT scan_event_id FROM public.record_scan_event_v1(jsonb_build_object(
    'organization_id', v_org, 'route_run_id', v_route, 'route_stop_id', v_stops[1], 'scan_type', 'load',
    'barcode', v_barcodes[1], 'device_id', v_device->>v_loader::text, 'idempotency_key', 'p2186-planned-loader'))
    WHERE NOT created), v_loader_scan, 'an offline replay of a load recorded before departure returns the recorded scan');
  PERFORM pg_temp.p2186_act(v_driver);
  RETURN NEXT is((SELECT scan_event_id FROM public.record_scan_event_v1(jsonb_build_object(
    'organization_id', v_org, 'route_run_id', v_route, 'route_stop_id', v_stops[2], 'scan_type', 'load',
    'barcode', v_barcodes[2], 'device_id', v_device->>v_driver::text, 'idempotency_key', 'p2186-planned-driver'))
    WHERE NOT created), v_driver_scan, 'a driver same-key retry after departure returns the recorded receipt, not a refusal');

  -- All authorized role paths match the actor, kind, route, stop and parcel.
  FOR v_actor IN
    SELECT * FROM (VALUES
      (v_loader, 'loader', 1, v_loader_scan, 'driver', 2),
      (v_driver, 'driver', 2, v_driver_scan, 'dispatch', 3),
      (v_dispatch, 'dispatch', 3, v_dispatch_scan, 'platform', 3),
      (v_platform, 'platform', 3, v_platform_scan, 'loader', 1)
    ) AS actor(user_id, label, stop_index, receipt_id, other_label, other_stop_index)
  LOOP
    PERFORM pg_temp.p2186_act(v_actor.user_id);
    v_receipt := jsonb_build_object(
      'organization_id', v_org, 'route_stop_id', v_stops[v_actor.stop_index], 'scan_type', 'load',
      'barcode', ' ' || lower(v_barcodes[v_actor.stop_index]) || ' ',
      'idempotency_key', 'p2186-planned-' || v_actor.label);
    RETURN NEXT is((SELECT scan_event_id FROM public.record_scan_event_v1(v_receipt) WHERE NOT created),
      v_actor.receipt_id, format('%s can replay an owned receipt using the stop and normalized barcode', v_actor.label));

    v_scan_input := v_receipt || jsonb_build_object('idempotency_key', 'p2186-planned-' || v_actor.other_label,
      'route_stop_id', v_stops[v_actor.other_stop_index], 'barcode', v_barcodes[v_actor.other_stop_index]);
    RETURN NEXT throws_ok(format('SELECT * FROM public.record_scan_event_v1(%L::jsonb)', v_scan_input),
      '42501', 'Route load scan retry does not match the recorded scan', format('%s cannot replay a different actor''s receipt', v_actor.label));

    v_scan_input := v_receipt || jsonb_build_object('route_stop_id', v_stops[4], 'barcode', v_barcodes[4]);
    RETURN NEXT throws_ok(format('SELECT * FROM public.record_scan_event_v1(%L::jsonb)', v_scan_input),
      '42501', 'Route load scan retry does not match the recorded scan', format('%s cannot reuse a receipt for another parcel', v_actor.label));

    RETURN NEXT throws_ok(format('SELECT * FROM public.record_scan_event_v1(%L::jsonb)', v_receipt || '{"scan_type":"delivery"}'::jsonb),
      '42501', 'Route load scan retry does not match the recorded scan', format('%s cannot replay a load receipt as another scan type', v_actor.label));
  END LOOP;

  PERFORM pg_temp.p2186_act(v_dispatch);
  v_scan_input := jsonb_build_object('organization_id', v_org, 'scan_type', 'pickup', 'barcode', 'P2186-PICKUP',
    'device_id', v_device->>v_dispatch::text, 'idempotency_key', 'p2186-nonload');
  RETURN NEXT ok((SELECT created FROM public.record_scan_event_v1(v_scan_input)), 'dispatcher can still record a non-load scan');
  RETURN NEXT throws_ok(format('SELECT * FROM public.record_scan_event_v1(%L::jsonb)', jsonb_build_object(
    'organization_id', v_org, 'route_run_id', v_route, 'scan_type', 'load',
    'barcode', v_barcodes[3], 'idempotency_key', 'p2186-planned-dispatch')),
    '42501', 'Route load scan retry does not match the recorded scan', 'a route-only command cannot claim a stop-scoped load receipt');
  RETURN NEXT throws_ok(format('SELECT * FROM public.record_scan_event_v1(%L::jsonb)', v_scan_input || '{"scan_type":"load"}'::jsonb),
    '42501', 'Route load scan retry does not match the recorded scan', 'a non-load receipt cannot satisfy a load retry');

  PERFORM pg_temp.p2186_act(v_unassigned);
  v_scan_input := jsonb_build_object('organization_id', v_org, 'route_stop_id', v_stops[1], 'scan_type', 'load',
    'barcode', v_barcodes[1], 'idempotency_key', 'p2186-planned-loader');
  RETURN NEXT throws_ok(format('SELECT * FROM public.record_scan_event_v1(%L::jsonb)', v_scan_input),
    '42501', 'Route load scan requires an active warehouse assignment', 'an unassigned tenant actor cannot reach the receipt lookup');
  RETURN NEXT throws_ok(format('SELECT * FROM public.record_scan_events_batch_v1(%L::jsonb)', jsonb_build_array(v_scan_input)),
    '42501', 'Route load scan requires an active warehouse assignment', 'batch preflight denies the same unassigned actor');

  PERFORM pg_temp.p2186_act(v_outside_dispatch);
  RETURN NEXT throws_ok(format('SELECT * FROM public.record_scan_event_v1(%L::jsonb)',
    v_scan_input || jsonb_build_object('organization_id', gen_random_uuid())),
    '42501', 'record_scan_event_v1 organization_id is outside caller tenant',
    'a tenant actor receives the same refusal for an unknown external organization');

  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT ok(NOT has_function_privilege('anon', 'public.record_scan_event_v1(jsonb)', 'execute')
    AND NOT has_function_privilege('anon', 'public.record_scan_events_batch_v1(jsonb)', 'execute'),
    'anonymous callers cannot invoke either writer');
  RETURN NEXT ok(NOT has_function_privilege('authenticated', to_regprocedure('public.scan_event_write_scope_v1(jsonb)'), 'execute')
    AND NOT has_function_privilege('service_role', to_regprocedure('public.scan_event_write_scope_v1(jsonb)'), 'execute'),
    'the scope helper is private to the writers');

  FOREACH v_status IN ARRAY ARRAY['in_progress', 'completed', 'canceled'] LOOP
    EXECUTE 'SET LOCAL ROLE postgres';
    UPDATE public.route_runs SET status = v_status WHERE id = v_route;
    FOR v_actor IN
      SELECT actor.user_id, actor.label, actor.stop_index
      FROM (VALUES (v_loader, 'warehouse loader', 1), (v_driver, 'assigned driver', 2), (v_dispatch, 'dispatcher', 3))
        AS actor(user_id, label, stop_index)
    LOOP
      PERFORM pg_temp.p2186_act(v_actor.user_id);
      v_scan_input := jsonb_build_object(
        'organization_id', v_org, 'route_run_id', v_route, 'route_stop_id', v_stops[v_actor.stop_index],
        'scan_type', 'load', 'barcode', v_barcodes[v_actor.stop_index],
        'device_id', v_device->>v_actor.user_id::text,
        'idempotency_key', format('p2186-refused-%s-%s', v_status, v_actor.stop_index));
      RETURN NEXT throws_ok(format('SELECT * FROM public.record_scan_event_v1(%L::jsonb)', v_scan_input),
        '23514', 'route_load_not_planned', format('%s cannot load a parcel on a %s route', v_actor.label, v_status));
    END LOOP;

    IF v_status = 'in_progress' THEN
      PERFORM pg_temp.p2186_act(v_driver);
      RETURN NEXT throws_ok(format(
        'SELECT api.ui_execute_route_run_scanout_v1(%L, %L, ARRAY[%L], p_params => %L::jsonb)',
        'routes.scan_load', 'routes', v_route::text,
        jsonb_build_object('barcode', v_barcodes[4], 'route_stop_id', v_stops[4],
          'device_id', v_device->>v_driver::text, 'idempotency_key', 'p2186-refused-scanout')),
        '23514', 'route_load_not_planned', 'the FieldOps route scan-out command refuses a load after departure');

      PERFORM pg_temp.p2186_act(v_dispatch);
      RETURN NEXT throws_ok(format('SELECT * FROM public.record_scan_event_v1(%L::jsonb)', jsonb_build_object(
        'organization_id', v_org, 'route_run_id', v_route, 'scan_type', 'load', 'barcode', 'P2186-UNEXPECTED',
        'device_id', v_device->>v_dispatch::text, 'idempotency_key', 'p2186-refused-unexpected')),
        '23514', 'route_load_not_planned', 'an unexpected route-level load scan is refused after departure');

      -- Another tenant gets the existing denial and learns nothing about the route state.
      PERFORM pg_temp.p2186_act(v_outside_dispatch);
      RETURN NEXT throws_ok(format('SELECT * FROM public.record_scan_event_v1(%L::jsonb)', jsonb_build_object(
        'organization_id', v_org, 'route_run_id', v_route, 'route_stop_id', v_stops[4], 'scan_type', 'load',
        'barcode', v_barcodes[4], 'device_id', v_device->>v_outside_dispatch::text, 'idempotency_key', 'p2186-refused-cross-org-dispatch')),
        '42501', 'record_scan_event_v1 organization_id is outside caller tenant',
        'a dispatcher from another organization is denied before any route state check');
      PERFORM pg_temp.p2186_act(v_outside_driver);
      RETURN NEXT throws_ok(format('SELECT * FROM public.record_scan_event_v1(%L::jsonb)', jsonb_build_object(
        'route_run_id', v_route, 'route_stop_id', v_stops[4], 'scan_type', 'load',
        'barcode', v_barcodes[4], 'device_id', v_device->>v_outside_driver::text, 'idempotency_key', 'p2186-refused-cross-org-driver')),
        '42501', 'Route load scan requires an active warehouse assignment',
        'a driver from another organization is denied before any route state check');

      -- Post-departure corrections go through the route load action ledger.
      PERFORM pg_temp.p2186_act(v_driver);
      v_result := api.ui_record_route_load_action_v1(jsonb_build_object(
        'route_run_id', v_route, 'organization_id', v_org, 'actor_user_id', v_driver,
        'route_stop_id', v_stops[4], 'shipment_box_id', v_boxes[4], 'action', 'mark_missing',
        'idempotency_key', 'p2186-missing', 'note', 'Not in vehicle at departure'));
      RETURN NEXT is((SELECT p->>'status' FROM jsonb_array_elements(v_result#>'{load_manifest,parcels}') p
        WHERE p->>'shipment_box_id' = v_boxes[4]::text), 'missing', 'mark_missing still works after departure');
      v_result := api.ui_record_route_load_action_v1(jsonb_build_object(
        'route_run_id', v_route, 'organization_id', v_org, 'actor_user_id', v_driver,
        'action', 'report_discrepancy', 'idempotency_key', 'p2186-discrepancy', 'note', 'Wrong cage loaded'));
      RETURN NEXT is(v_result#>>'{load_manifest,last_discrepancy}', 'Wrong cage loaded',
        'a discrepancy with a reason still works after departure');
    END IF;
  END LOOP;

  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT ok(NOT EXISTS (
    SELECT 1 FROM public.scan_events WHERE organization_id IN (v_org, v_other_org) AND idempotency_key LIKE 'p2186-refused-%'
  ) AND NOT EXISTS (
    SELECT 1 FROM public.scan_event_dedupe WHERE organization_id IN (v_org, v_other_org) AND idempotency_key LIKE 'p2186-refused-%'
  ), 'refused load scans leave the scan and dedupe ledgers unchanged');
END;
$test$;

SELECT * FROM pg_temp.test_route_load_scan_planned_only_v1();
SELECT * FROM finish();
ROLLBACK;
