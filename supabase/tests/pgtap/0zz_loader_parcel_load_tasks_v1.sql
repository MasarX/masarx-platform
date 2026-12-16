-- Test Suite: FieldOps loader parcel load tasks (#2161)
-- A loader with an active warehouse assignment and tasks.complete gets one
-- load task per parcel of each planned route at that warehouse (delivery,
-- pickup and transfer alike), keyed by the parcel barcode, and no other rows.
-- Departed (in_progress), completed and canceled routes get none. Loaders of
-- another warehouse, with no warehouse, without tasks.complete, or of another
-- organization get none. A parcel marked missing reads missing. Each parcel
-- task builds a load scan that record_scan_event_v1 accepts, and the route
-- then reads back every parcel scanned and ready for departure.
BEGIN;
SET search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(30);

CREATE FUNCTION pg_temp.test_loader_parcel_load_tasks_v1()
RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  v_org UUID := gen_random_uuid(); v_other_org UUID := gen_random_uuid();
  v_branch UUID := gen_random_uuid(); v_other_branch UUID := gen_random_uuid(); v_foreign_branch UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid(); v_foreign_client UUID := gen_random_uuid();
  v_driver UUID := gen_random_uuid(); v_loader UUID := gen_random_uuid();
  v_other_loader UUID := gen_random_uuid(); v_unassigned_loader UUID := gen_random_uuid();
  v_foreign_loader UUID := gen_random_uuid(); v_scan_only_loader UUID := gen_random_uuid();
  v_warehouse_role UUID; v_foreign_role UUID; v_scan_only_role UUID; v_device UUID;
  v_departed_route UUID := gen_random_uuid(); v_completed_route UUID := gen_random_uuid();
  v_canceled_route UUID := gen_random_uuid();
  v_delivery_route UUID := gen_random_uuid(); v_pickup_route UUID := gen_random_uuid();
  v_transfer_route UUID := gen_random_uuid(); v_other_route UUID := gen_random_uuid();
  v_foreign_route UUID := gen_random_uuid();
  v_pickup_stop UUID := gen_random_uuid(); v_transfer_stop UUID := gen_random_uuid();
  v_prefix TEXT := 'PT2161' || upper(left(replace(gen_random_uuid()::text, '-', ''), 8));
  v_delivery_barcodes TEXT[]; v_tracking_numbers TEXT[]; v_codes TEXT[];
  v_stop1 UUID; v_box_d1_2 UUID; v_task RECORD; v_parcel RECORD; v_created INT := 0; v_manifest JSONB;
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'PT2161 Loader Parcels', 'pt2161-' || v_org),
    (v_other_org, 'PT2161 Outside', 'pt2161-' || v_other_org);
  INSERT INTO public.branches (id, organization_id, code, name, timezone) VALUES
    (v_branch, v_org, 'pt2161-' || left(v_branch::text, 8), 'Assigned Warehouse', 'Asia/Riyadh'),
    (v_other_branch, v_org, 'pt2161-' || left(v_other_branch::text, 8), 'Other Warehouse', 'Asia/Riyadh'),
    (v_foreign_branch, v_other_org, 'pt2161-' || left(v_foreign_branch::text, 8), 'Foreign Warehouse', 'Asia/Riyadh');
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'PT2161', 'pt2161-' || v_client, 'active'),
    (v_foreign_client, v_other_org, 'PT2161 Outside', 'pt2161-' || v_foreign_client, 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type) VALUES
    (v_driver, v_org, 'pt2161-' || v_driver || '@example.com', 'Driver', 'driver', 'active', 'tenant'),
    (v_loader, v_org, 'pt2161-' || v_loader || '@example.com', 'Assigned loader', 'driver', 'active', 'tenant'),
    (v_other_loader, v_org, 'pt2161-' || v_other_loader || '@example.com', 'Other warehouse loader', 'driver', 'active', 'tenant'),
    (v_unassigned_loader, v_org, 'pt2161-' || v_unassigned_loader || '@example.com', 'Unassigned loader', 'driver', 'active', 'tenant'),
    (v_foreign_loader, v_other_org, 'pt2161-' || v_foreign_loader || '@example.com', 'Foreign loader', 'driver', 'active', 'tenant'),
    (v_scan_only_loader, v_org, 'pt2161-' || v_scan_only_loader || '@example.com', 'Loader without task completion', 'driver', 'active', 'tenant');

  SELECT role_id INTO STRICT v_warehouse_role
  FROM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['warehouse_operator'], v_loader);
  SELECT role_id INTO STRICT v_foreign_role
  FROM public.provision_rbac_roles_from_templates_v1(v_other_org, ARRAY['warehouse_operator'], v_foreign_loader);
  -- A loader role that may read tasks and the load manifest but not complete tasks.
  INSERT INTO public.rbac_roles (organization_id, key, name, metadata)
  VALUES (v_org, 'pt2161_scan_only', 'PT2161 scan-only loader', jsonb_build_object('mobile_v2_role', 'loader'))
  RETURNING id INTO v_scan_only_role;
  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  SELECT v_org, v_scan_only_role, permission.id
  FROM public.lookup_values permission
  JOIN public.lookup_definitions definition
    ON definition.id = permission.lookup_definition_id AND definition.category = 'rbac_permission'
  WHERE permission.organization_id IS NULL AND permission.value IN ('tasks.read', 'route_execution_manifest.load');
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id) VALUES
    (v_org, v_loader, v_warehouse_role), (v_org, v_other_loader, v_warehouse_role),
    (v_org, v_unassigned_loader, v_warehouse_role), (v_other_org, v_foreign_loader, v_foreign_role),
    (v_org, v_scan_only_loader, v_scan_only_role);
  INSERT INTO public.mobile_v2_active_role (user_id, organization_id, role_key) VALUES
    (v_loader, v_org, 'loader'), (v_other_loader, v_org, 'loader'),
    (v_unassigned_loader, v_org, 'loader'), (v_foreign_loader, v_other_org, 'loader'),
    (v_scan_only_loader, v_org, 'loader');
  INSERT INTO public.branch_memberships (branch_id, user_id, role_key, effective_from, effective_to) VALUES
    (v_branch, v_loader, 'warehouse_operator', now(), NULL),
    (v_other_branch, v_other_loader, 'warehouse_operator', now(), NULL),
    (v_foreign_branch, v_foreign_loader, 'warehouse_operator', now(), NULL),
    (v_branch, v_scan_only_loader, 'pt2161_scan_only', now(), NULL);
  INSERT INTO public.user_devices (organization_id, user_id, device_platform, device_identifier_sha256)
  VALUES (v_org, v_loader, 'scanner', encode(digest(v_loader::text, 'sha256'), 'hex'))
  RETURNING id INTO v_device;

  -- Shipments: D1 (two parcels) and D2 (one parcel) on the delivery route,
  -- P1 on the pickup route, T1 on the transfer route, O1 at the other warehouse,
  -- and X1, C1, N1 on departed, completed and canceled routes at the loader's warehouse.
  INSERT INTO public.shipments (organization_id, client_id, tracking_number, service_type, status)
  SELECT v_org, v_client, v_prefix || suffix, 'delivery', 'pending'
  FROM unnest(ARRAY['D1', 'D2', 'P1', 'T1', 'O1', 'X1', 'C1', 'N1']) suffix;
  INSERT INTO public.shipments (organization_id, client_id, tracking_number, service_type, status)
  VALUES (v_other_org, v_foreign_client, v_prefix || 'F1', 'delivery', 'pending');
  INSERT INTO public.shipment_boxes (organization_id, client_id, shipment_id, box_number, barcode)
  SELECT s.organization_id, s.client_id, s.id, box.n, s.tracking_number || ':' || box.n
  FROM public.shipments s
  CROSS JOIN LATERAL generate_series(1, CASE WHEN s.tracking_number = v_prefix || 'D1' THEN 2 ELSE 1 END) AS box(n)
  WHERE s.tracking_number LIKE v_prefix || '%';

  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date, planned_start_at) VALUES
    (v_delivery_route, v_org, v_branch, v_driver, 'planned', CURRENT_DATE, now() + interval '2 hours'),
    (v_pickup_route, v_org, v_branch, NULL, 'planned', CURRENT_DATE, now() + interval '3 hours'),
    (v_transfer_route, v_org, v_branch, NULL, 'planned', CURRENT_DATE, now() + interval '4 hours'),
    (v_other_route, v_org, v_other_branch, NULL, 'planned', CURRENT_DATE, now() + interval '2 hours'),
    (v_foreign_route, v_other_org, v_foreign_branch, NULL, 'planned', CURRENT_DATE, now() + interval '2 hours'),
    (v_departed_route, v_org, v_branch, v_driver, 'in_progress', CURRENT_DATE, now() - interval '1 hour'),
    (v_completed_route, v_org, v_branch, v_driver, 'completed', CURRENT_DATE, now() - interval '3 hours'),
    (v_canceled_route, v_org, v_branch, NULL, 'canceled', CURRENT_DATE, now() + interval '1 hour');
  INSERT INTO public.route_stops (organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order)
  SELECT s.organization_id, route.id, s.client_id, s.id, 'delivery', route.seq
  FROM public.shipments s
  JOIN (VALUES ('D1', v_delivery_route, 1), ('D2', v_delivery_route, 2), ('O1', v_other_route, 1), ('F1', v_foreign_route, 1),
               ('X1', v_departed_route, 1), ('C1', v_completed_route, 1), ('N1', v_canceled_route, 1))
    AS route(suffix, id, seq) ON s.tracking_number = v_prefix || route.suffix;
  INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order)
  SELECT route.stop_id, v_org, route.id, v_client, s.id, route.kind, 1
  FROM public.shipments s
  JOIN (VALUES ('P1', v_pickup_route, v_pickup_stop, 'pickup'), ('T1', v_transfer_route, v_transfer_stop, 'transfer'))
    AS route(suffix, id, stop_id, kind) ON s.tracking_number = v_prefix || route.suffix;

  SELECT array_agg(sb.barcode ORDER BY sb.barcode) INTO v_delivery_barcodes
  FROM public.shipment_boxes sb JOIN public.route_stops rs ON rs.shipment_id = sb.shipment_id
  WHERE rs.route_run_id = v_delivery_route;
  SELECT array_agg(s.tracking_number) INTO v_tracking_numbers
  FROM public.shipments s WHERE s.organization_id = v_org;
  SELECT rs.id INTO STRICT v_stop1 FROM public.route_stops rs WHERE rs.route_run_id = v_delivery_route AND rs.sequence_order = 1;
  SELECT sb.id INTO STRICT v_box_d1_2 FROM public.shipment_boxes sb WHERE sb.barcode = v_prefix || 'D1:2';
  -- The pickup parcel was marked missing on the load manifest.
  INSERT INTO public.route_load_manifest_actions
    (organization_id, route_run_id, route_stop_id, shipment_box_id, actor_user_id, action, note, idempotency_key)
  SELECT v_org, v_pickup_route, v_pickup_stop, sb.id, v_driver, 'mark_missing', 'Synthetic missing parcel', 'pt2161-missing-' || v_prefix
  FROM public.shipment_boxes sb WHERE sb.barcode = v_prefix || 'P1:1';

  -- Loader at the assigned warehouse: delivery route parcels by barcode.
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', v_loader::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_loader, 'role', 'authenticated', 'organization_id', v_org)::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  SELECT array_agg(t.code ORDER BY t.code) INTO v_codes
  FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t
  WHERE t.meta->>'route_run_id' = v_delivery_route::text AND t.task_id LIKE 'parcel:%';
  RETURN NEXT is(cardinality(v_codes), 3, 'loader gets one task per parcel on the assigned delivery route');
  RETURN NEXT is(v_codes, v_delivery_barcodes, 'each delivery parcel task code is the parcel barcode');
  RETURN NEXT ok(NOT (v_codes && v_tracking_numbers), 'no delivery parcel task uses a shipment tracking number as its code');
  SELECT t.* INTO STRICT v_task
  FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t
  WHERE t.code = v_prefix || 'D1:2';
  RETURN NEXT ok(
    v_task.action = 'load_scan' AND v_task.cta = 'Scan' AND v_task.type = 'delivery'
    AND v_task.meta->>'parcel_status' = 'pending'
    AND v_task.meta->>'branch_id' = v_branch::text
    AND v_task.meta->>'route_stop_id' = v_stop1::text
    AND v_task.meta->>'shipment_box_id' = v_box_d1_2::text
    AND v_task.meta->>'tracking_number' = v_prefix || 'D1'
    AND NOT (v_task.meta ?| ARRAY['client_reference_number', 'destination_address_id', 'short_address',
      'short_national_address', 'latitude', 'longitude', 'destination_latitude', 'destination_longitude']),
    'parcel task carries the route, stop, shipment and parcel the load scan needs, and no client reference or address'
  );
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t WHERE t.task_id NOT LIKE 'parcel:%'),
    0, 'the loader gets no per-stop rows on any route'
  );

  -- Pickup and transfer routes at the warehouse load by parcel barcode too.
  SELECT t.* INTO STRICT v_task FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t
  WHERE t.meta->>'route_run_id' = v_pickup_route::text;
  RETURN NEXT ok(v_task.code = v_prefix || 'P1:1' AND v_task.task_id LIKE 'parcel:' || v_pickup_stop::text || ':%'
      AND v_task.action = 'load_scan' AND v_task.type = 'pickup',
    'pickup route has one parcel task coded by the parcel barcode');
  RETURN NEXT ok(v_task.meta->>'parcel_status' = 'missing' AND v_task.tone = 'danger' AND v_task.cta = 'Scan',
    'a parcel marked missing on the load manifest reads missing and can still be scanned');
  SELECT t.* INTO STRICT v_task FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t
  WHERE t.meta->>'route_run_id' = v_transfer_route::text;
  RETURN NEXT ok(v_task.code = v_prefix || 'T1:1' AND v_task.task_id LIKE 'parcel:' || v_transfer_stop::text || ':%'
      AND v_task.action = 'load_scan' AND v_task.type = 'transfer' AND v_task.meta->>'parcel_status' = 'pending',
    'transfer route has one parcel task coded by the parcel barcode');
  RETURN NEXT ok(
    NOT ((SELECT array_agg(t.code) FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t) && v_tracking_numbers),
    'no loader task on any route uses a shipment tracking number as its code'
  );
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t
     WHERE t.meta->>'route_run_id' IN (v_other_route::text, v_foreign_route::text)),
    0, 'loader sees no parcels of another warehouse or organization'
  );

  -- Routes that have left, finished or been canceled get no load tasks.
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t
     WHERE t.meta->>'route_run_id' = v_departed_route::text),
    0, 'a departed (in_progress) route at the loader warehouse gets zero load tasks'
  );
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t
     WHERE t.meta->>'route_run_id' IN (v_completed_route::text, v_canceled_route::text)),
    0, 'completed and canceled routes at the loader warehouse get zero load tasks'
  );

  -- Loader of another warehouse in the same organization.
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', v_other_loader::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_other_loader, 'role', 'authenticated', 'organization_id', v_org)::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t
     WHERE t.meta->>'route_run_id' = v_delivery_route::text),
    0, 'loader of another warehouse gets zero rows for the delivery route'
  );
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t
     WHERE t.meta->>'route_run_id' = v_other_route::text AND t.code = v_prefix || 'O1:1'),
    1, 'loader of another warehouse gets the parcels of its own warehouse route'
  );

  -- Loader with no warehouse assignment.
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', v_unassigned_loader::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_unassigned_loader, 'role', 'authenticated', 'organization_id', v_org)::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t WHERE t.task_id LIKE 'parcel:%'),
    0, 'loader with no warehouse assignment gets zero parcel rows'
  );

  -- Loader of another organization.
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', v_foreign_loader::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_foreign_loader, 'role', 'authenticated', 'organization_id', v_other_org)::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t
     WHERE t.meta->>'route_run_id' IN (v_delivery_route::text, v_pickup_route::text, v_transfer_route::text, v_other_route::text)),
    0, 'loader of another organization gets zero rows for this organization'
  );
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t
     WHERE t.meta->>'route_run_id' = v_foreign_route::text AND t.code = v_prefix || 'F1:1'),
    1, 'loader of another organization gets only its own warehouse parcels'
  );
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', v_foreign_loader::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_foreign_loader, 'role', 'authenticated', 'organization_id', v_org)::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(
    'SELECT * FROM public.resolve_fieldops_tasks_v1(''loader'', ''{}''::jsonb)',
    '42501', NULL, 'a claimed foreign organization is denied'
  );

  -- Loader at the warehouse whose role cannot complete tasks: the scan writer would refuse every load.
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', v_scan_only_loader::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_scan_only_loader, 'role', 'authenticated', 'organization_id', v_org)::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t),
    0, 'loader without tasks.complete gets zero load tasks'
  );

  -- Driver role is not widened by the loader change.
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver, 'role', 'authenticated', 'organization_id', v_org)::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.resolve_fieldops_tasks_v1('driver', '{}'::jsonb) t WHERE t.task_id LIKE 'parcel:%'),
    0, 'driver role gets no loader parcel rows'
  );

  -- Load every parcel through the shared scan writer, using the task fields the app sends.
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', v_loader::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_loader, 'role', 'authenticated', 'organization_id', v_org)::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(
    format('SELECT * FROM api.record_scan_event_v1(%L::jsonb)', jsonb_build_object(
      'route_run_id', v_delivery_route,
      'route_stop_id', v_stop1,
      'scan_type', 'load', 'barcode', v_prefix || 'D1', 'device_id', v_device,
      'idempotency_key', 'pt2161-tracking-' || v_prefix)),
    '23514', 'Barcode does not match a parcel at this stop',
    'a shipment tracking number is not accepted as a delivery parcel load'
  );
  FOR v_parcel IN
    SELECT t.code, t.meta FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t
    WHERE t.meta->>'route_run_id' = v_delivery_route::text AND t.task_id LIKE 'parcel:%'
  LOOP
    v_created := v_created + (
      SELECT count(*)::int FROM api.record_scan_event_v1(jsonb_build_object(
        'route_run_id', v_parcel.meta->>'route_run_id',
        'route_stop_id', v_parcel.meta->>'route_stop_id',
        'shipment_id', v_parcel.meta->>'shipment_id',
        'client_id', v_parcel.meta->>'client_id',
        'branch_id', v_parcel.meta->>'branch_id',
        'barcode', v_parcel.code,
        'scan_type', 'load',
        'device_id', v_device,
        'idempotency_key', 'pt2161-load-' || v_parcel.code
      )) r WHERE r.created
    );
  END LOOP;
  RETURN NEXT is(v_created, 3, 'record_scan_event_v1 accepts a load scan for each parcel task');
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t
     WHERE t.meta->>'route_run_id' = v_delivery_route::text AND t.task_id LIKE 'parcel:%'
       AND t.meta->>'parcel_status' = 'scanned' AND t.cta = 'Done' AND t.tone = 'success'),
    3, 'loaded parcels read back as scanned in the loader tasks'
  );
  v_manifest := api.ui_route_run_execution_manifest_v1(v_delivery_route);
  RETURN NEXT is(
    (SELECT array_agg(DISTINCT p->>'status') FROM jsonb_array_elements(v_manifest#>'{load_manifest,parcels}') p),
    ARRAY['scanned'], 'the route load manifest marks every parcel scanned'
  );
  RETURN NEXT is(v_manifest#>>'{scan_out,ready_for_departure}', 'true', 'the route is ready for departure');

  -- A transfer route parcel loads through the same warehouse path.
  SELECT t.code, t.meta INTO STRICT v_parcel FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t
  WHERE t.meta->>'route_run_id' = v_transfer_route::text;
  RETURN NEXT is(
    (SELECT count(*)::int FROM api.record_scan_event_v1(jsonb_build_object(
      'route_run_id', v_parcel.meta->>'route_run_id',
      'route_stop_id', v_parcel.meta->>'route_stop_id',
      'shipment_id', v_parcel.meta->>'shipment_id',
      'client_id', v_parcel.meta->>'client_id',
      'branch_id', v_parcel.meta->>'branch_id',
      'barcode', v_parcel.code,
      'scan_type', 'load',
      'device_id', v_device,
      'idempotency_key', 'pt2161-load-' || v_parcel.code
    )) r WHERE r.created),
    1, 'record_scan_event_v1 accepts the transfer parcel load from its task'
  );
  RETURN NEXT is(
    (SELECT t.meta->>'parcel_status' FROM public.resolve_fieldops_tasks_v1('loader', '{}'::jsonb) t
     WHERE t.meta->>'route_run_id' = v_transfer_route::text),
    'scanned', 'the transfer parcel reads back as scanned'
  );

  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.scan_events se
     WHERE se.route_run_id = v_delivery_route AND se.scan_type = 'load'),
    3, 'three load scan events were written for the route'
  );
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.scan_events se
     WHERE se.route_run_id = v_delivery_route AND se.scan_type = 'load'
       AND se.actor_user_id = v_loader AND se.organization_id = v_org AND se.branch_id = v_branch
       AND se.route_stop_id IS NOT NULL AND se.metadata ? 'route_load_box_id'),
    3, 'each load scan has the loader as actor with the route organization, warehouse, stop and parcel'
  );
  RETURN NEXT is(
    (SELECT array_agg(se.barcode ORDER BY se.barcode) FROM public.scan_events se
     WHERE se.route_run_id = v_delivery_route AND se.scan_type = 'load'),
    v_delivery_barcodes, 'the load scans carry the parcel barcodes'
  );
END;
$test$;

SELECT * FROM pg_temp.test_loader_parcel_load_tasks_v1();
SELECT * FROM finish();
ROLLBACK;
