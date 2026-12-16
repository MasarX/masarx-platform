-- Per-role access to the FieldOps pickup and loader-today resolvers.
-- Pickups: only drivers and riders with tasks.read, on their own routes.
-- Loader-today: only the active loader role, with figures and driver names
-- for routes at the caller's own warehouses.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

SELECT plan(26);

CREATE FUNCTION pg_temp.act_as(p_user UUID)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
END;
$$;

CREATE FUNCTION pg_temp.pickup_ids(p_role TEXT)
RETURNS UUID[]
LANGUAGE sql
AS $$
  SELECT COALESCE(array_agg((t.meta->>'route_stop_id')::uuid), ARRAY[]::UUID[])
  FROM public.resolve_fieldops_pickups_v1(p_role, '{}'::jsonb) t;
$$;

CREATE FUNCTION pg_temp.driver_names(p_envelope JSONB)
RETURNS TEXT[]
LANGUAGE sql
AS $$
  SELECT COALESCE(array_agg(d->>'name' ORDER BY d->>'name'), ARRAY[]::TEXT[])
  FROM jsonb_array_elements(COALESCE(p_envelope->'drivers', '[]'::jsonb)) d;
$$;

CREATE FUNCTION pg_temp.test_fieldops_loader_resolver_scope_v1()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  org_a UUID := gen_random_uuid();
  org_b UUID := gen_random_uuid();
  client_a UUID := gen_random_uuid();
  client_b UUID := gen_random_uuid();
  warehouse_one UUID := gen_random_uuid();
  warehouse_two UUID := gen_random_uuid();
  warehouse_b UUID := gen_random_uuid();
  driver_one UUID := gen_random_uuid();
  driver_two UUID := gen_random_uuid();
  driver_b UUID := gen_random_uuid();
  loader_one UUID := gen_random_uuid();
  loader_two UUID := gen_random_uuid();
  loader_none UUID := gen_random_uuid();
  loader_b UUID := gen_random_uuid();
  dispatcher UUID := gen_random_uuid();
  route_one UUID := gen_random_uuid();
  route_two UUID := gen_random_uuid();
  route_b UUID := gen_random_uuid();
  ship_pickup_one UUID := gen_random_uuid();
  ship_delivery_one UUID := gen_random_uuid();
  ship_pickup_two UUID := gen_random_uuid();
  ship_pickup_b UUID := gen_random_uuid();
  stop_pickup_one UUID := gen_random_uuid();
  stop_delivery_one UUID := gen_random_uuid();
  stop_pickup_two UUID := gen_random_uuid();
  stop_pickup_b UUID := gen_random_uuid();
  warehouse_role_a UUID;
  warehouse_role_b UUID;
  dispatcher_role UUID;
  v_today JSONB;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'FieldOps loader scope fixture', 'pgt-lscope-' || id
  FROM (VALUES (org_a), (org_b)) organization(id);

  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (client_a, org_a, 'Fixture client A', 'pgt-lscope-' || client_a, 'active'),
    (client_b, org_b, 'Fixture client B', 'pgt-lscope-' || client_b, 'active');
  INSERT INTO public.branches (id, organization_id, name, code, timezone) VALUES
    (warehouse_one, org_a, 'Warehouse one', 'pgt-' || left(warehouse_one::text, 8), 'UTC'),
    (warehouse_two, org_a, 'Warehouse two', 'pgt-' || left(warehouse_two::text, 8), 'UTC'),
    (warehouse_b, org_b, 'Warehouse B', 'pgt-' || left(warehouse_b::text, 8), 'UTC');

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, org, id || '@example.test', full_name, user_type, 'active', 'tenant'
  FROM (VALUES
    (driver_one, org_a, 'Driver One', 'driver'),
    (driver_two, org_a, 'Driver Two', 'driver'),
    (driver_b, org_b, 'Driver Outside', 'driver'),
    (loader_one, org_a, 'Loader One', 'driver'),
    (loader_two, org_a, 'Loader Two', 'driver'),
    (loader_none, org_a, 'Loader Unplaced', 'driver'),
    (loader_b, org_b, 'Loader Outside', 'driver'),
    (dispatcher, org_a, 'Dispatcher', 'ops_admin')
  ) actor(id, org, full_name, user_type);

  -- driver_two holds no RBAC role, so no tasks.read.
  PERFORM public.provision_rbac_roles_from_templates_v1(org_a, ARRAY['driver'], driver_one);
  PERFORM public.provision_rbac_roles_from_templates_v1(org_b, ARRAY['driver'], driver_b);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT actor.org, actor.id, r.id
  FROM (VALUES (driver_one, org_a), (driver_b, org_b)) actor(id, org)
  JOIN public.rbac_roles r ON r.organization_id = actor.org AND r.key = 'driver';

  SELECT role_id INTO STRICT warehouse_role_a
  FROM public.provision_rbac_roles_from_templates_v1(org_a, ARRAY['warehouse_operator'], loader_one);
  SELECT role_id INTO STRICT warehouse_role_b
  FROM public.provision_rbac_roles_from_templates_v1(org_b, ARRAY['warehouse_operator'], loader_b);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id) VALUES
    (org_a, loader_one, warehouse_role_a),
    (org_a, loader_two, warehouse_role_a),
    (org_a, loader_none, warehouse_role_a),
    (org_b, loader_b, warehouse_role_b);
  INSERT INTO public.branch_memberships (branch_id, user_id, role_key, effective_from, effective_to) VALUES
    (warehouse_one, loader_one, 'warehouse_operator', now(), NULL),
    (warehouse_two, loader_two, 'warehouse_operator', now(), NULL),
    (warehouse_b, loader_b, 'warehouse_operator', now(), NULL);

  INSERT INTO public.rbac_roles (organization_id, key, name)
  VALUES (org_a, 'dispatcher', 'Dispatcher')
  RETURNING id INTO dispatcher_role;
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  VALUES (org_a, dispatcher, dispatcher_role);

  INSERT INTO public.mobile_v2_active_role (user_id, organization_id, role_key) VALUES
    (driver_one, org_a, 'driver'),
    (driver_two, org_a, 'driver'),
    (driver_b, org_b, 'driver'),
    (loader_one, org_a, 'loader'),
    (loader_two, org_a, 'loader'),
    (loader_none, org_a, 'loader'),
    (loader_b, org_b, 'loader'),
    (dispatcher, org_a, 'dispatcher');

  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status) VALUES
    (ship_pickup_one, org_a, client_a, 'PGT-' || left(ship_pickup_one::text, 12), 'pickup', 'pending'),
    (ship_delivery_one, org_a, client_a, 'PGT-' || left(ship_delivery_one::text, 12), 'delivery', 'pending'),
    (ship_pickup_two, org_a, client_a, 'PGT-' || left(ship_pickup_two::text, 12), 'pickup', 'pending'),
    (ship_pickup_b, org_b, client_b, 'PGT-' || left(ship_pickup_b::text, 12), 'pickup', 'pending');
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date) VALUES
    (route_one, org_a, warehouse_one, driver_one, 'planned', CURRENT_DATE),
    (route_two, org_a, warehouse_two, driver_two, 'planned', CURRENT_DATE),
    (route_b, org_b, warehouse_b, driver_b, 'planned', CURRENT_DATE);
  INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order) VALUES
    (stop_pickup_one, org_a, route_one, client_a, ship_pickup_one, 'pickup', 1),
    (stop_delivery_one, org_a, route_one, client_a, ship_delivery_one, 'delivery', 2),
    (stop_pickup_two, org_a, route_two, client_a, ship_pickup_two, 'pickup', 1),
    (stop_pickup_b, org_b, route_b, client_b, ship_pickup_b, 'pickup', 1);

  EXECUTE 'SET LOCAL ROLE authenticated';

  -- Pickups: driver with tasks.read reads only their own route.
  PERFORM pg_temp.act_as(driver_one);
  RETURN NEXT is(pg_temp.pickup_ids('driver'), ARRAY[stop_pickup_one],
    'pickups: driver reads only the pickup stop on their own route');

  -- Pickups: driver without tasks.read gets nothing, even on their own route.
  PERFORM pg_temp.act_as(driver_two);
  RETURN NEXT is(pg_temp.pickup_ids('driver'), ARRAY[]::UUID[],
    'pickups: driver without tasks.read gets no rows');

  -- Pickups: loaders get nothing, at their own or another warehouse.
  PERFORM pg_temp.act_as(loader_one);
  RETURN NEXT is(pg_temp.pickup_ids('loader'), ARRAY[]::UUID[],
    'pickups: loader gets no rows for routes at their own warehouse');
  PERFORM pg_temp.act_as(loader_two);
  RETURN NEXT is(pg_temp.pickup_ids('loader'), ARRAY[]::UUID[],
    'pickups: loader gets no rows for routes at another warehouse');
  PERFORM pg_temp.act_as(loader_none);
  RETURN NEXT is(pg_temp.pickup_ids('loader'), ARRAY[]::UUID[],
    'pickups: loader with no warehouse gets no rows');

  -- Pickups: dispatcher gets nothing.
  PERFORM pg_temp.act_as(dispatcher);
  RETURN NEXT is(pg_temp.pickup_ids('dispatcher'), ARRAY[]::UUID[],
    'pickups: dispatcher gets no rows');

  -- Pickups: a role the caller does not hold is refused.
  PERFORM pg_temp.act_as(driver_one);
  RETURN NEXT throws_ok('SELECT pg_temp.pickup_ids(''loader'')', '42501', NULL,
    'pickups: driver cannot claim the loader role');

  -- Pickups: another tenant's driver reads only their own tenant's route.
  PERFORM pg_temp.act_as(driver_b);
  RETURN NEXT is(pg_temp.pickup_ids('driver'), ARRAY[stop_pickup_b],
    'pickups: another tenant driver reads only their own pickup');

  -- Loader-today: loader at warehouse one.
  PERFORM pg_temp.act_as(loader_one);
  v_today := public.resolve_fieldops_loader_today_v1('loader', '{}'::jsonb);
  RETURN NEXT is((v_today->>'live_routes')::int, 1,
    'loader-today: loader counts only the route at their own warehouse');
  RETURN NEXT is((v_today->>'total_parcels')::int, 2,
    'loader-today: loader counts only stops on routes at their own warehouse');
  RETURN NEXT is(pg_temp.driver_names(v_today), ARRAY['Driver One'],
    'loader-today: loader sees only the driver of a route at their own warehouse');
  RETURN NEXT is(jsonb_array_length(v_today->'quick_actions'), 6,
    'loader-today: envelope keeps its quick actions');

  -- Loader-today: loader at warehouse two never sees warehouse one.
  PERFORM pg_temp.act_as(loader_two);
  v_today := public.resolve_fieldops_loader_today_v1('loader', '{}'::jsonb);
  RETURN NEXT is(pg_temp.driver_names(v_today), ARRAY['Driver Two'],
    'loader-today: loader at another warehouse sees only that warehouse driver');
  RETURN NEXT is((v_today->>'total_parcels')::int, 1,
    'loader-today: loader at another warehouse counts only that warehouse stops');

  -- Loader-today: loader with no warehouse sees no routes.
  PERFORM pg_temp.act_as(loader_none);
  v_today := public.resolve_fieldops_loader_today_v1('loader', '{}'::jsonb);
  RETURN NEXT ok((v_today->>'live_routes')::int = 0 AND pg_temp.driver_names(v_today) = ARRAY[]::TEXT[],
    'loader-today: loader with no warehouse sees no routes or drivers');

  -- Loader-today: driver gets the empty envelope and cannot claim loader.
  PERFORM pg_temp.act_as(driver_one);
  v_today := public.resolve_fieldops_loader_today_v1('driver', '{}'::jsonb);
  RETURN NEXT ok((v_today->>'live_routes')::int = 0 AND (v_today->>'total_parcels')::int = 0
      AND pg_temp.driver_names(v_today) = ARRAY[]::TEXT[] AND v_today->>'greeting_name' IS NULL,
    'loader-today: driver gets the empty envelope');
  RETURN NEXT throws_ok('SELECT public.resolve_fieldops_loader_today_v1(''loader'', ''{}''::jsonb)', '42501', NULL,
    'loader-today: driver cannot claim the loader role');

  -- Loader-today: dispatcher gets the empty envelope and cannot claim loader.
  PERFORM pg_temp.act_as(dispatcher);
  v_today := public.resolve_fieldops_loader_today_v1('dispatcher', '{}'::jsonb);
  RETURN NEXT ok((v_today->>'live_routes')::int = 0 AND pg_temp.driver_names(v_today) = ARRAY[]::TEXT[],
    'loader-today: dispatcher gets the empty envelope');
  RETURN NEXT throws_ok('SELECT public.resolve_fieldops_loader_today_v1(''loader'', ''{}''::jsonb)', '42501', NULL,
    'loader-today: dispatcher cannot claim the loader role');

  -- Loader-today: another tenant's loader sees only their own tenant.
  PERFORM pg_temp.act_as(loader_b);
  v_today := public.resolve_fieldops_loader_today_v1('loader', '{}'::jsonb);
  RETURN NEXT is(pg_temp.driver_names(v_today), ARRAY['Driver Outside'],
    'loader-today: another tenant loader sees only their own tenant driver');
  RETURN NEXT is((v_today->>'live_routes')::int, 1,
    'loader-today: another tenant loader counts only their own tenant route');

  -- Anonymous callers are refused by both resolvers.
  PERFORM set_config('request.jwt.claim.role', 'anon', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  EXECUTE 'SET LOCAL ROLE anon';
  RETURN NEXT throws_ok('SELECT * FROM public.resolve_fieldops_pickups_v1(''driver'', ''{}''::jsonb)', '42501', NULL,
    'pickups: anon is refused');
  RETURN NEXT throws_ok('SELECT public.resolve_fieldops_loader_today_v1(''loader'', ''{}''::jsonb)', '42501', NULL,
    'loader-today: anon is refused');
  EXECUTE 'SET LOCAL ROLE postgres';

  RETURN NEXT ok(NOT has_function_privilege('anon', 'public.resolve_fieldops_pickups_v1(text, jsonb)', 'EXECUTE'),
    'anon has no EXECUTE on resolve_fieldops_pickups_v1');
  RETURN NEXT ok(NOT has_function_privilege('anon', 'public.resolve_fieldops_loader_today_v1(text, jsonb)', 'EXECUTE'),
    'anon has no EXECUTE on resolve_fieldops_loader_today_v1');
  RETURN NEXT ok(
    position('v_active_role NOT IN (''driver'', ''rider'')' IN
      pg_get_functiondef('public.resolve_fieldops_pickups_v1(text,jsonb)'::regprocedure)) > 0,
    'pickups resolver denies every role other than driver and rider by default'
  );
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_loader_resolver_scope_v1();

SELECT * FROM finish();
ROLLBACK;
