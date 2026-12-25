-- FieldOps hub and loader functions: bay board, bay detail, seal, move, load
-- list marks, inbound receipt and day count. Each is limited to an active
-- loader at their own warehouse, and each write answers a retry with its first
-- result.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;

SELECT plan(61);

CREATE FUNCTION pg_temp.act_as(p_user UUID, p_org UUID)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', p_user, 'role', 'authenticated', 'organization_id', p_org)::text, true);
END;
$$;

CREATE FUNCTION pg_temp.bay(p_id TEXT)
RETURNS JSONB
LANGUAGE sql
AS $$
  SELECT b FROM jsonb_array_elements(api.resolve_fieldops_sortation_v1('loader', '{}'::jsonb)->'bays') b
  WHERE b->>'id' = p_id;
$$;

CREATE FUNCTION pg_temp.test_fieldops_hub_loader_v1()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  org_a UUID := gen_random_uuid();
  org_b UUID := gen_random_uuid();
  client_a UUID := gen_random_uuid();
  hub_one UUID := gen_random_uuid();
  hub_two UUID := gen_random_uuid();
  hub_b UUID := gen_random_uuid();
  driver UUID := gen_random_uuid();
  loader_one UUID := gen_random_uuid();
  loader_two UUID := gen_random_uuid();
  loader_none UUID := gen_random_uuid();
  loader_b UUID := gen_random_uuid();
  route_one UUID := gen_random_uuid();
  trip UUID := gen_random_uuid();
  ship_x UUID := gen_random_uuid();
  ship_y UUID := gen_random_uuid();
  stop_x UUID := gen_random_uuid();
  stop_y UUID := gen_random_uuid();
  box_x UUID;
  box_y UUID;
  role_a UUID;
  role_b UUID;
  pre TEXT := 'HUB' || upper(left(replace(gen_random_uuid()::text, '-', ''), 8));
  key_1 UUID := gen_random_uuid();
  key_2 UUID := gen_random_uuid();
  key_3 UUID := gen_random_uuid();
  key_4 UUID := gen_random_uuid();
  key_5 UUID := gen_random_uuid();
  v JSONB;
  w JSONB;
  v_parcel UUID;
  v_call TEXT;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'FieldOps hub fixture', 'pgt-hub-' || id FROM (VALUES (org_a), (org_b)) o(id);
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (client_a, org_a, 'Fixture client', 'pgt-hub-' || client_a, 'active');
  INSERT INTO public.branches (id, organization_id, name, code, timezone) VALUES
    (hub_one, org_a, 'Hub one', 'pgt-' || left(hub_one::text, 8), 'UTC'),
    (hub_two, org_a, 'Hub two', 'pgt-' || left(hub_two::text, 8), 'UTC'),
    (hub_b, org_b, 'Hub outside', 'pgt-' || left(hub_b::text, 8), 'UTC');
  INSERT INTO public.warehouse_locations (organization_id, branch_id, code, name, location_type, is_active, metadata) VALUES
    (org_a, hub_one, 'b', 'North bay', 'bay', TRUE, '{"capacity": 80}'),
    (org_a, hub_one, 'c', 'South bay', 'bay', TRUE, '{}'),
    (org_a, hub_one, 'z', 'Closed bay', 'bay', FALSE, '{}');

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, org, id || '@example.test', full_name, 'driver', 'active', 'tenant'
  FROM (VALUES
    (driver, org_a, 'Driver One'), (loader_one, org_a, 'Loader One'), (loader_two, org_a, 'Loader Two'),
    (loader_none, org_a, 'Loader Unplaced'), (loader_b, org_b, 'Loader Outside')
  ) actor(id, org, full_name);
  PERFORM public.provision_rbac_roles_from_templates_v1(org_a, ARRAY['driver'], driver);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT org_a, driver, r.id FROM public.rbac_roles r WHERE r.organization_id = org_a AND r.key = 'driver';
  SELECT role_id INTO STRICT role_a
  FROM public.provision_rbac_roles_from_templates_v1(org_a, ARRAY['warehouse_operator'], loader_one);
  SELECT role_id INTO STRICT role_b
  FROM public.provision_rbac_roles_from_templates_v1(org_b, ARRAY['warehouse_operator'], loader_b);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id) VALUES
    (org_a, loader_one, role_a), (org_a, loader_two, role_a), (org_a, loader_none, role_a), (org_b, loader_b, role_b);
  INSERT INTO public.branch_memberships (branch_id, user_id, role_key, effective_from, effective_to) VALUES
    (hub_one, loader_one, 'warehouse_operator', now(), NULL),
    (hub_two, loader_two, 'warehouse_operator', now(), NULL),
    (hub_b, loader_b, 'warehouse_operator', now(), NULL);
  INSERT INTO public.mobile_v2_active_role (user_id, organization_id, role_key) VALUES
    (driver, org_a, 'driver'), (loader_one, org_a, 'loader'), (loader_two, org_a, 'loader'),
    (loader_none, org_a, 'loader'), (loader_b, org_b, 'loader');

  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status, box_count) VALUES
    (ship_x, org_a, client_a, pre || 'X', 'delivery', 'pending', 1),
    (ship_y, org_a, client_a, pre || 'Y', 'delivery', 'pending', 1);
  INSERT INTO public.shipment_boxes (organization_id, client_id, shipment_id, box_number, barcode)
  VALUES (org_a, client_a, ship_x, 1, pre || 'X:1') RETURNING id INTO box_x;
  INSERT INTO public.shipment_boxes (organization_id, client_id, shipment_id, box_number, barcode)
  VALUES (org_a, client_a, ship_y, 1, pre || 'Y:1') RETURNING id INTO box_y;
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date, metadata) VALUES
    (route_one, org_a, hub_one, driver, 'planned', (now() AT TIME ZONE 'UTC')::date, '{}'),
    (trip, org_a, hub_two, driver, 'in_progress', NULL, jsonb_build_object(
      'kind', 'trip', 'stage', 'in-transit', 'dest_hub_id', hub_one, 'origin_hub_name', 'Hub two',
      'seal_no', 'SL-9', 'planned_arrive', '13:15'));
  INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order) VALUES
    (stop_x, org_a, route_one, client_a, ship_x, 'delivery', 1),
    (stop_y, org_a, route_one, client_a, ship_y, 'delivery', 2),
    (gen_random_uuid(), org_a, trip, client_a, ship_x, 'delivery', 1),
    (gen_random_uuid(), org_a, trip, client_a, ship_y, 'delivery', 2);

  EXECUTE 'SET LOCAL ROLE authenticated';

  -- Every function refuses a driver, a loader without a warehouse and anon.
  FOREACH v_call IN ARRAY ARRAY[
    'api.resolve_fieldops_bay_detail_v1(''B'')',
    format('api.seal_fieldops_bay_v1(''B'', %L)', key_1),
    format('api.move_fieldops_bay_parcels_v1(ARRAY[%L]::uuid[], ''C'', %L)', key_1, key_1),
    'api.resolve_fieldops_loader_manifest_v1()',
    format('api.mark_fieldops_load_parcel_v1(%L, %L, ''mark_missing'', NULL, %L)', stop_x, box_x, key_1),
    'api.resolve_fieldops_inbound_dock_v1()',
    format('api.receive_fieldops_inbound_trip_v1(%L, ''close'', NULL, %L)', trip, key_1),
    'api.resolve_fieldops_loader_day_count_v1()',
    format('api.submit_fieldops_loader_day_count_v1(%L)', key_1)
  ] LOOP
    PERFORM pg_temp.act_as(driver, org_a);
    RETURN NEXT throws_ok('SELECT ' || v_call, '42501', NULL, 'driver is refused: ' || split_part(v_call, '(', 1));
    PERFORM pg_temp.act_as(loader_none, org_a);
    RETURN NEXT throws_ok('SELECT ' || v_call, '42501', NULL, 'loader without a warehouse is refused: ' || split_part(v_call, '(', 1));
  END LOOP;
  EXECUTE 'SET LOCAL ROLE anon';
  RETURN NEXT throws_ok(format('SELECT api.seal_fieldops_bay_v1(''B'', %L)', key_1), '42501', NULL, 'anon cannot seal a bay');
  EXECUTE 'SET LOCAL ROLE authenticated';

  -- Bays.
  PERFORM pg_temp.act_as(loader_one, org_a);
  RETURN NEXT is(pg_temp.bay('B')->>'status', 'free', 'an empty registered bay is free');
  RETURN NEXT is(pg_temp.bay('Z')->>'status', 'maint', 'an inactive bay is closed');
  RETURN NEXT throws_ok(format('SELECT api.seal_fieldops_bay_v1(''B'', %L)', gen_random_uuid()), 'P0001', NULL,
    'an empty bay cannot be sealed');
  PERFORM api.induct_fieldops_parcel_v1('B', pre || 'X', gen_random_uuid());
  PERFORM api.induct_fieldops_parcel_v1('B', pre || 'Y', gen_random_uuid());
  v := pg_temp.bay('B');
  RETURN NEXT is(ARRAY[v->>'count', v->>'capacity', v->>'capacityKnown', v->>'status', v->>'label', v->>'driver'],
    ARRAY['2', '80', 'true', 'waiting', 'North bay', 'Driver One'], 'a filled bay shows its parcels, size, route driver and state');
  RETURN NEXT is(v->>'routeId', 'RT-' || left(route_one::text, 8), 'a bay shows the route its parcels leave on');
  v := api.resolve_fieldops_bay_detail_v1('b');
  RETURN NEXT is(v->>'count', '2', 'bay detail lists the parcels in the bay');
  SELECT (p->>'id')::uuid INTO v_parcel FROM jsonb_array_elements(v->'parcels') p WHERE p->>'parcel' = pre || 'X';

  -- Another warehouse and another tenant see and change nothing here.
  PERFORM pg_temp.act_as(loader_two, org_a);
  RETURN NEXT is(api.resolve_fieldops_bay_detail_v1('B')->>'count', '0', 'a loader at another warehouse sees no parcels of this bay');
  RETURN NEXT throws_ok(format('SELECT api.seal_fieldops_bay_v1(''B'', %L)', gen_random_uuid()), 'P0001', NULL,
    'a loader at another warehouse cannot seal this bay');
  PERFORM pg_temp.act_as(loader_b, org_b);
  RETURN NEXT is(api.resolve_fieldops_bay_detail_v1('B')->>'count', '0', 'another tenant sees no parcels of this bay');
  RETURN NEXT throws_ok(format('SELECT api.mark_fieldops_load_parcel_v1(%L, %L, ''mark_missing'', NULL, %L)', stop_x, box_x, gen_random_uuid()),
    '42501', NULL, 'another tenant cannot mark a parcel');

  -- Move.
  PERFORM pg_temp.act_as(loader_one, org_a);
  RETURN NEXT throws_ok(format('SELECT api.move_fieldops_bay_parcels_v1(ARRAY[%L]::uuid[], ''Z'', %L)', v_parcel, gen_random_uuid()),
    'P0001', NULL, 'parcels cannot move to a closed bay');
  v := api.move_fieldops_bay_parcels_v1(ARRAY[v_parcel], 'c', key_1);
  RETURN NEXT ok(v->>'state' = 'moved' AND pg_temp.bay('B')->>'count' = '1' AND pg_temp.bay('C')->>'count' = '1',
    'a moved parcel leaves its bay and is in the new one');
  w := api.move_fieldops_bay_parcels_v1(ARRAY[v_parcel], 'c', key_1);
  RETURN NEXT ok(w->>'decision_log_id' = v->>'decision_log_id' AND w->>'state' = 'moved' AND pg_temp.bay('C')->>'count' = '1',
    'a repeated move answers with the first result and moves nothing');
  RETURN NEXT throws_ok(format('SELECT api.move_fieldops_bay_parcels_v1(ARRAY[%L]::uuid[], ''B'', %L)', v_parcel, key_1),
    '22023', NULL, 'a key cannot be reused for a different move');
  RETURN NEXT throws_ok(format('SELECT api.move_fieldops_bay_parcels_v1(ARRAY[%L]::uuid[], ''B'', %L)', v_parcel, gen_random_uuid()),
    'P0001', NULL, 'a parcel that has left its bay cannot be moved from it');
  PERFORM api.induct_fieldops_parcel_v1('B', pre || 'X', gen_random_uuid());
  RETURN NEXT ok(pg_temp.bay('B')->>'count' = '2' AND pg_temp.bay('C')->>'count' = '0',
    'scanning a single parcel into another bay takes it out of the first');

  -- Seal.
  v := api.seal_fieldops_bay_v1('B', key_2);
  RETURN NEXT ok(v->>'state' = 'sealed' AND v->>'parcels' = '2' AND pg_temp.bay('B')->>'status' = 'free',
    'sealing closes the load and frees the bay');
  RETURN NEXT is(api.seal_fieldops_bay_v1('B', key_2)->>'decision_log_id', v->>'decision_log_id',
    'a repeated seal answers with the first result');

  -- Load list.
  v := api.resolve_fieldops_loader_manifest_v1();
  RETURN NEXT ok(v->>'routes' = '1' AND jsonb_array_length(v->'parcels') = 2 AND v#>>'{parcels,0,status}' = 'pending',
    'the load list holds every parcel of the planned routes at the warehouse');
  v := api.mark_fieldops_load_parcel_v1(stop_x, box_x, 'mark_missing', 'Not on the shelf', key_3);
  RETURN NEXT ok(v->>'state' = 'missing' AND api.resolve_fieldops_loader_manifest_v1()#>>'{parcels,0,status}' = 'missing',
    'a parcel marked missing reads missing');
  RETURN NEXT is(api.mark_fieldops_load_parcel_v1(stop_x, box_x, 'mark_missing', 'Not on the shelf', key_3)->>'decision_log_id',
    v->>'decision_log_id', 'a repeated mark answers with the first result');
  RETURN NEXT throws_ok(format('SELECT api.mark_fieldops_load_parcel_v1(%L, %L, ''mark_missing'', NULL, %L)', stop_x, box_x, gen_random_uuid()),
    'P0001', NULL, 'a missing parcel cannot be marked again');
  RETURN NEXT throws_ok(format('SELECT api.mark_fieldops_load_parcel_v1(%L, %L, ''mark_missing'', NULL, %L)', stop_x, box_y, gen_random_uuid()),
    '42501', NULL, 'a parcel of another stop is refused');
  PERFORM api.mark_fieldops_load_parcel_v1(stop_x, box_x, 'undo_missing', NULL, gen_random_uuid());
  RETURN NEXT is(api.resolve_fieldops_loader_manifest_v1()#>>'{parcels,0,status}', 'pending', 'a missing mark can be taken back');

  -- Inbound dock.
  PERFORM pg_temp.act_as(loader_two, org_a);
  RETURN NEXT is(jsonb_array_length(api.resolve_fieldops_inbound_dock_v1()->'trucks'), 0, 'the hub a trip left from does not list it');
  RETURN NEXT throws_ok(format('SELECT api.receive_fieldops_inbound_trip_v1(%L, ''check-seal'', ''SL-9'', %L)', trip, gen_random_uuid()),
    '42501', NULL, 'only the destination hub can receive a trip');
  PERFORM pg_temp.act_as(loader_one, org_a);
  v := api.resolve_fieldops_inbound_dock_v1();
  RETURN NEXT ok(v->>'hub' = 'Hub one' AND v#>>'{trucks,0,stage}' = 'in-transit' AND v#>>'{trucks,0,expected}' = '2',
    'the destination hub lists the trip with its parcels');
  RETURN NEXT throws_ok(format('SELECT api.receive_fieldops_inbound_trip_v1(%L, ''check-seal'', ''SL-9'', %L)', trip, gen_random_uuid()),
    'P0001', NULL, 'a trip that has not arrived cannot be received');
  EXECUTE 'SET LOCAL ROLE postgres';
  -- From here on the trip names its hub by code, as the trip list also accepts.
  UPDATE public.route_runs
     SET metadata = metadata || jsonb_build_object('stage', 'arrived', 'dest_hub_id', upper('pgt-' || left(hub_one::text, 8)))
   WHERE id = trip;
  -- now() is fixed inside the test, so put the earlier bay scans before the receipt.
  UPDATE public.fieldops_v2_inductions SET created_at = now() - INTERVAL '1 hour' WHERE organization_id = org_a;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(api.receive_fieldops_inbound_trip_v1(trip, 'check-seal', 'SL-8', gen_random_uuid())->>'state' = 'seal-mismatch'
      AND api.resolve_fieldops_inbound_dock_v1()#>>'{trucks,0,stage}' = 'arrived',
    'a different seal is recorded and the trip stays at the gate');
  RETURN NEXT is(api.receive_fieldops_inbound_trip_v1(trip, 'check-seal', ' sl-9 ', key_4)->>'state', 'gate-out',
    'the right seal lets unloading start');
  PERFORM api.induct_fieldops_parcel_v1('C', pre || 'Y', gen_random_uuid());
  RETURN NEXT is(api.resolve_fieldops_inbound_dock_v1()#>>'{trucks,0,received}', '1', 'parcels scanned into a bay count as received');
  v := api.receive_fieldops_inbound_trip_v1(trip, 'close', NULL, key_5);
  RETURN NEXT ok(v->>'state' = 'reconciled' AND v->>'missing' = '1'
      AND jsonb_array_length(api.resolve_fieldops_inbound_dock_v1()->'trucks') = 0,
    'closing records the missing parcels and clears the dock');
  RETURN NEXT is(api.receive_fieldops_inbound_trip_v1(trip, 'close', NULL, key_5)->>'missing', '1',
    'a repeated close answers with the first result');

  -- Day count.
  v := api.resolve_fieldops_loader_day_count_v1();
  RETURN NEXT ok(v#>>'{rows,0,count}' = '1' AND v#>>'{rows,0,expected}' = '2' AND v#>>'{rows,1,expected}' = '2',
    'the day count compares received and loaded parcels with what was due');
  RETURN NEXT is(api.submit_fieldops_loader_day_count_v1(gen_random_uuid())->>'state', 'with_variances',
    'the day count is recorded with its differences');

  -- Who may induct, and whose key it is.
  key_1 := gen_random_uuid();
  v := api.induct_fieldops_parcel_v1('B', pre || 'X', key_1);
  RETURN NEXT is(api.induct_fieldops_parcel_v1('B', pre || 'X', key_1)->>'decision_log_id', v->>'decision_log_id',
    'a repeated scan answers with the first result');
  RETURN NEXT throws_ok(format('SELECT api.induct_fieldops_parcel_v1(''C'', %L, %L)', pre || 'X', key_1),
    '23505', NULL, 'a scan key cannot be reused for another bay');
  PERFORM pg_temp.act_as(loader_two, org_a);
  RETURN NEXT throws_ok(format('SELECT api.induct_fieldops_parcel_v1(''B'', %L, %L)', pre || 'X', key_1),
    '23505', NULL, 'another loader cannot replay a scan key');
  PERFORM pg_temp.act_as(driver, org_a);
  RETURN NEXT throws_ok(format('SELECT api.induct_fieldops_parcel_v1(''B'', %L, %L)', pre || 'X', gen_random_uuid()),
    '42501', NULL, 'a driver cannot scan parcels into a bay');

  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.shipments SET status = 'delivered', status_updated_at = now() + INTERVAL '1 hour' WHERE id = ship_x;
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.act_as(loader_one, org_a);
  RETURN NEXT is(pg_temp.bay('B')->>'count', '0', 'a delivered parcel is no longer in its bay');

  -- A client user holds the same role but never sees or changes the warehouse.
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.users SET access_scope_type = 'client', access_scope_id = client_a WHERE id = loader_one;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok('SELECT api.resolve_fieldops_sortation_v1(''supervisor'')', '42501', NULL,
    'a client user cannot read the bay board');
  RETURN NEXT throws_ok(format('SELECT api.induct_fieldops_parcel_v1(''B'', %L, %L)', pre || 'Y', gen_random_uuid()),
    '42501', NULL, 'a client user cannot scan parcels into a bay');

  EXECUTE 'SET LOCAL ROLE postgres';
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_hub_loader_v1();
SELECT * FROM finish();
ROLLBACK;
