BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

SELECT plan(21);

CREATE FUNCTION pg_temp.test_fieldops_trip_and_pickup_places_v1()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  fixture_org UUID := gen_random_uuid();
  other_org UUID := gen_random_uuid();
  fixture_client UUID := gen_random_uuid();
  origin_branch UUID := gen_random_uuid();
  dest_branch UUID := gen_random_uuid();
  foreign_branch UUID := gen_random_uuid();
  fixture_vehicle UUID := gen_random_uuid();
  fixture_driver UUID := gen_random_uuid();
  other_driver UUID := gen_random_uuid();
  known_trip UUID := gen_random_uuid();
  bare_trip UUID := gen_random_uuid();
  foreign_hub_trip UUID := gen_random_uuid();
  fixture_address UUID := gen_random_uuid();
  fixture_shipment UUID := gen_random_uuid();
  fixture_stop UUID := gen_random_uuid();
  dest_code TEXT := 'pgt-' || left(dest_branch::text, 8);
  trip JSONB;
  pickup JSONB;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'FieldOps places fixture', 'pgt-places-' || id
  FROM (VALUES (fixture_org), (other_org)) organization(id);
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (fixture_client, fixture_org, 'Fixture client', 'pgt-places-' || fixture_client, 'active');
  INSERT INTO public.branches (id, organization_id, name, code, timezone, coordinates)
  VALUES
    (origin_branch, fixture_org, 'Origin fixture', 'pgt-' || left(origin_branch::text, 8), 'UTC',
     ST_SetSRID(ST_MakePoint(46.5, 24.5), 4326)::geography),
    (dest_branch, fixture_org, 'Destination fixture', dest_code, 'UTC',
     ST_SetSRID(ST_MakePoint(50.1, 26.4), 4326)::geography),
    (foreign_branch, other_org, 'Foreign fixture', 'pgt-' || left(foreign_branch::text, 8), 'UTC',
     ST_SetSRID(ST_MakePoint(39.2, 21.5), 4326)::geography);
  INSERT INTO public.vehicles (id, organization_id, plate_number)
  VALUES (fixture_vehicle, fixture_org, 'PGT 4471');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, org, id || '@example.test', 'FieldOps fixture user', 'driver', 'active', 'tenant'
  FROM (VALUES (fixture_driver, fixture_org), (other_driver, other_org)) actor(id, org);
  PERFORM public.provision_rbac_roles_from_templates_v1(fixture_org, ARRAY['driver'], fixture_driver);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT fixture_org, fixture_driver, r.id FROM public.rbac_roles r
  WHERE r.organization_id = fixture_org AND r.key = 'driver';

  INSERT INTO public.route_runs
    (id, organization_id, branch_id, driver_user_id, vehicle_id, status, planned_date, metadata)
  VALUES
    (known_trip, fixture_org, origin_branch, fixture_driver, fixture_vehicle, 'in_progress', CURRENT_DATE,
     jsonb_build_object('kind', 'linehaul', 'stage', 'in-transit', 'origin_hub_id', origin_branch,
       'dest_hub_id', upper(dest_code), 'eta_min', 145, 'distance_km', 184, 'planned_arrive', '16:30')),
    (bare_trip, fixture_org, origin_branch, fixture_driver, NULL, 'in_progress', CURRENT_DATE,
     '{"kind":"linehaul"}'::jsonb),
    (foreign_hub_trip, fixture_org, origin_branch, fixture_driver, NULL, 'planned', CURRENT_DATE,
     jsonb_build_object('kind', 'linehaul', 'dest_hub_id', foreign_branch));

  INSERT INTO public.addresses
    (id, organization_id, client_id, raw_input, city, province, validation_status, coordinates)
  VALUES (fixture_address, fixture_org, fixture_client, 'Synthetic pickup address', 'Riyadh', 'Riyadh', 'valid',
    ST_SetSRID(ST_MakePoint(46.7, 24.7), 4326)::geography);
  INSERT INTO public.shipments
    (id, organization_id, client_id, tracking_number, service_type, status, origin_address_id)
  VALUES (fixture_shipment, fixture_org, fixture_client, 'PGT-' || left(fixture_shipment::text, 12),
    'pickup', 'pending', fixture_address);
  INSERT INTO public.route_stops
    (id, organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order)
  VALUES (fixture_stop, fixture_org, bare_trip, fixture_client, fixture_shipment, 'pickup', 1);

  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', fixture_driver::text, true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', fixture_driver, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';

  SELECT row_value INTO trip FROM jsonb_array_elements(api.resolve_fieldops_trips_v1('driver')) row_value
  WHERE row_value->>'id' = known_trip::text;
  RETURN NEXT is(trip->>'etaMin', '145', 'a recorded arrival estimate is returned');
  RETURN NEXT is(trip->>'distance', '184', 'a recorded distance is returned');
  RETURN NEXT is(trip->>'vehicle', 'PGT 4471', 'the vehicle falls back to the assigned plate');
  RETURN NEXT is(trip#>>'{dest,name}', 'Destination fixture', 'a hub code resolves to the branch name');
  RETURN NEXT is((trip#>>'{dest,latitude}')::numeric, 26.4, 'the destination carries its latitude');
  RETURN NEXT is((trip#>>'{dest,longitude}')::numeric, 50.1, 'the destination carries its longitude');
  RETURN NEXT is((trip#>>'{origin,latitude}')::numeric, 24.5, 'a hub id resolves to the branch place');

  SELECT row_value INTO trip FROM jsonb_array_elements(api.resolve_fieldops_trips_v1('driver')) row_value
  WHERE row_value->>'id' = bare_trip::text;
  RETURN NEXT is(jsonb_typeof(trip->'etaMin'), 'null', 'an unknown arrival estimate is null, never zero');
  RETURN NEXT is(jsonb_typeof(trip->'distance'), 'null', 'an unknown distance is null, never zero');
  RETURN NEXT is(jsonb_typeof(trip#>'{dest,latitude}'), 'null', 'an unnamed hub has no coordinates');
  RETURN NEXT is(trip->>'stage', 'in-transit', 'an in-progress trip with no stage reads in transit');

  SELECT row_value INTO trip FROM jsonb_array_elements(api.resolve_fieldops_trips_v1('driver')) row_value
  WHERE row_value->>'id' = foreign_hub_trip::text;
  RETURN NEXT is(trip#>>'{dest,name}', 'Dest hub', 'another tenant''s branch name is never shown');
  RETURN NEXT is(jsonb_typeof(trip#>'{dest,latitude}'), 'null', 'another tenant''s branch place is never shown');

  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.route_runs SET status = 'canceled' WHERE id = foreign_hub_trip;
  INSERT INTO public.route_runs (organization_id, branch_id, driver_user_id, status, planned_date, metadata, created_at)
  SELECT fixture_org, origin_branch, fixture_driver, 'completed', CURRENT_DATE, '{"kind":"linehaul"}'::jsonb, now() + INTERVAL '1 hour'
  FROM generate_series(1, 200);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok((
    SELECT count(*) = 200 AND count(*) FILTER (WHERE row_value->>'id' IN (known_trip::text, bare_trip::text)) = 2
    FROM jsonb_array_elements(api.resolve_fieldops_trips_v1('driver')) row_value),
    'the list is bounded and keeps open trips ahead of finished ones');
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{}'::text, true);
  EXECUTE 'SET LOCAL ROLE postgres';
  DELETE FROM public.route_runs WHERE organization_id = fixture_org AND status = 'completed';
  PERFORM set_config('request.jwt.claim.sub', fixture_driver::text, true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', fixture_driver, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  SELECT row_value INTO trip FROM jsonb_array_elements(api.resolve_fieldops_trips_v1('driver')) row_value
  WHERE row_value->>'id' = foreign_hub_trip::text;
  RETURN NEXT is(trip->>'stage', 'reconciled', 'a canceled trip reads finished');

  SELECT row_value.meta INTO pickup FROM public.resolve_fieldops_pickups_v1('driver') row_value
  WHERE row_value.task_id = 'pickup:' || fixture_stop;
  RETURN NEXT is((pickup->>'latitude')::numeric, 24.7, 'the pickup carries its address latitude');
  RETURN NEXT is((pickup->>'longitude')::numeric, 46.7, 'the pickup carries its address longitude');

  RETURN NEXT is(
    api.advance_fieldops_trip_stage_v1(bare_trip, 'arrived', NULL, gen_random_uuid())->>'state', 'arrived',
    'a trip shown in transit can arrive without a recorded stage');
  RETURN NEXT throws_ok(
    format('SELECT api.advance_fieldops_trip_stage_v1(%L, %L, NULL, gen_random_uuid())', known_trip, 'gate-out'),
    'P0001', NULL, 'a trip still cannot skip a step');

  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT ok(NOT has_function_privilege('anon', 'public.resolve_fieldops_trips_v1(text,jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.resolve_fieldops_pickups_v1(text,jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.advance_fieldops_trip_stage_v1(uuid,text,text,uuid)', 'EXECUTE'),
    'anon cannot execute the trip and pickup functions');

  PERFORM set_config('request.jwt.claim.sub', other_driver::text, true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', other_driver, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(api.resolve_fieldops_trips_v1('driver'), '[]'::jsonb, 'another tenant sees none of these trips');
  EXECUTE 'SET LOCAL ROLE postgres';
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_trip_and_pickup_places_v1();
SELECT * FROM finish();
ROLLBACK;
