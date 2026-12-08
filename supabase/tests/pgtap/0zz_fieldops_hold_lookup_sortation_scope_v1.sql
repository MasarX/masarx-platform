-- Per-role access to the FieldOps hold, lookup and sortation resolvers.
-- Hold: loaders with hold.read see open holds on routes at their own
-- warehouses, drivers with hold.read on their own routes.
-- Lookup: drivers with shipments.read search shipments on their own routes,
-- loaders on routes at their own warehouses.
-- Sortation: only the active loader role, with its own inductions and those
-- of shipments on routes at its own warehouses.
-- Every other role gets the empty envelope; a role the caller does not hold
-- and anonymous callers are refused.
BEGIN;
SET search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(29);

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

CREATE FUNCTION pg_temp.hold_ids(p_role TEXT)
RETURNS UUID[]
LANGUAGE sql
AS $$
  SELECT COALESCE(array_agg((item->>'id')::uuid ORDER BY item->>'id'), ARRAY[]::UUID[])
  FROM jsonb_array_elements(public.resolve_fieldops_hold_v1(p_role, '{}'::jsonb)) item;
$$;

CREATE FUNCTION pg_temp.lookup_ids(p_role TEXT, p_query TEXT)
RETURNS UUID[]
LANGUAGE sql
AS $$
  SELECT COALESCE(array_agg((item->>'id')::uuid ORDER BY item->>'id'), ARRAY[]::UUID[])
  FROM jsonb_array_elements(public.resolve_fieldops_lookup_v1(p_role, '{}'::jsonb, p_query)->'records') item;
$$;

CREATE FUNCTION pg_temp.sortation_parcels(p_envelope JSONB)
RETURNS TEXT[]
LANGUAGE sql
AS $$
  SELECT COALESCE(array_agg(item->>'parcel' ORDER BY item->>'parcel'), ARRAY[]::TEXT[])
  FROM jsonb_array_elements(COALESCE(p_envelope->'recent', '[]'::jsonb)) item;
$$;

CREATE FUNCTION pg_temp.is_empty_sortation(p_envelope JSONB)
RETURNS BOOLEAN
LANGUAGE sql
AS $$
  SELECT p_envelope->'recent' = '[]'::jsonb
     AND p_envelope->'bays' = '[]'::jsonb
     AND (p_envelope->>'inducted')::int = 0;
$$;

CREATE FUNCTION pg_temp.test_fieldops_hold_lookup_sortation_scope_v1()
RETURNS SETOF TEXT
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
  loader_one UUID := gen_random_uuid();
  loader_two UUID := gen_random_uuid();
  loader_none UUID := gen_random_uuid();
  loader_b UUID := gen_random_uuid();
  dispatcher UUID := gen_random_uuid();
  route_one UUID := gen_random_uuid();
  route_two UUID := gen_random_uuid();
  route_b UUID := gen_random_uuid();
  ship_one UUID := gen_random_uuid();
  ship_two UUID := gen_random_uuid();
  ship_unrouted UUID := gen_random_uuid();
  ship_b UUID := gen_random_uuid();
  box_two UUID := gen_random_uuid();
  hold_one UUID := gen_random_uuid();
  hold_two UUID := gen_random_uuid();
  hold_unrouted UUID := gen_random_uuid();
  hold_b UUID := gen_random_uuid();
  v_prefix TEXT := 'PGTSCOPE' || upper(left(replace(gen_random_uuid()::text, '-', ''), 8));
  warehouse_role_a UUID;
  warehouse_role_b UUID;
  driver_role UUID;
  dispatcher_role UUID;
  v_keys TEXT[];
  v_sortation JSONB;
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

  INSERT INTO public.organizations (id, name, slug) VALUES
    (org_a, 'FieldOps resolver scope A', 'pgt-rscope-' || org_a),
    (org_b, 'FieldOps resolver scope B', 'pgt-rscope-' || org_b);
  INSERT INTO public.branches (id, organization_id, code, name, timezone) VALUES
    (warehouse_one, org_a, 'pgt-' || left(warehouse_one::text, 8), 'Warehouse one', 'UTC'),
    (warehouse_two, org_a, 'pgt-' || left(warehouse_two::text, 8), 'Warehouse two', 'UTC'),
    (warehouse_b, org_b, 'pgt-' || left(warehouse_b::text, 8), 'Warehouse B', 'UTC');
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (client_a, org_a, 'Fixture client A', 'pgt-rscope-' || client_a, 'active'),
    (client_b, org_b, 'Fixture client B', 'pgt-rscope-' || client_b, 'active');

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, org, id || '@example.test', full_name, 'driver', 'active', 'tenant'
  FROM (VALUES
    (driver_one, org_a, 'Driver One'),
    (driver_two, org_a, 'Driver Two'),
    (loader_one, org_a, 'Loader One'),
    (loader_two, org_a, 'Loader Two'),
    (loader_none, org_a, 'Loader Unplaced'),
    (loader_b, org_b, 'Loader Outside'),
    (dispatcher, org_a, 'Dispatcher')
  ) actor(id, org, full_name);

  -- Loaders: the warehouse operator template (tasks.read, shipments.read,
  -- hold.read, route_execution_manifest.read) with one branch membership each.
  SELECT role_id INTO STRICT warehouse_role_a
  FROM public.provision_rbac_roles_from_templates_v1(org_a, ARRAY['warehouse_operator'], loader_one);
  SELECT role_id INTO STRICT warehouse_role_b
  FROM public.provision_rbac_roles_from_templates_v1(org_b, ARRAY['warehouse_operator'], loader_b);

  -- driver_one holds a driver role with the screens' read permissions;
  -- driver_two holds no RBAC role.
  INSERT INTO public.rbac_roles (organization_id, key, name, metadata)
  VALUES (org_a, 'pgt_scope_driver', 'Scope fixture driver', jsonb_build_object('mobile_v2_role', 'driver'))
  RETURNING id INTO driver_role;
  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  SELECT org_a, driver_role, permission.id
  FROM public.lookup_values permission
  JOIN public.lookup_definitions definition
    ON definition.id = permission.lookup_definition_id AND definition.category = 'rbac_permission'
  WHERE permission.organization_id IS NULL
    AND permission.value IN ('tasks.read', 'shipments.read', 'hold.read');

  INSERT INTO public.rbac_roles (organization_id, key, name)
  VALUES (org_a, 'dispatcher', 'Dispatcher')
  RETURNING id INTO dispatcher_role;

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id) VALUES
    (org_a, loader_one, warehouse_role_a),
    (org_a, loader_two, warehouse_role_a),
    (org_a, loader_none, warehouse_role_a),
    (org_b, loader_b, warehouse_role_b),
    (org_a, driver_one, driver_role),
    (org_a, dispatcher, dispatcher_role);
  INSERT INTO public.branch_memberships (branch_id, user_id, role_key, effective_from, effective_to) VALUES
    (warehouse_one, loader_one, 'warehouse_operator', now(), NULL),
    (warehouse_two, loader_two, 'warehouse_operator', now(), NULL),
    (warehouse_b, loader_b, 'warehouse_operator', now(), NULL);
  INSERT INTO public.mobile_v2_active_role (user_id, organization_id, role_key) VALUES
    (driver_one, org_a, 'driver'),
    (driver_two, org_a, 'driver'),
    (loader_one, org_a, 'loader'),
    (loader_two, org_a, 'loader'),
    (loader_none, org_a, 'loader'),
    (loader_b, org_b, 'loader'),
    (dispatcher, org_a, 'dispatcher');

  -- ship_one: route at warehouse one driven by driver_one; ship_two: route at
  -- warehouse two driven by driver_two; ship_unrouted: on no route; ship_b:
  -- the other tenant's route.
  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status) VALUES
    (ship_one, org_a, client_a, v_prefix || 'A1', 'delivery', 'pending'),
    (ship_two, org_a, client_a, v_prefix || 'A2', 'delivery', 'pending'),
    (ship_unrouted, org_a, client_a, v_prefix || 'A3', 'delivery', 'pending'),
    (ship_b, org_b, client_b, v_prefix || 'B1', 'delivery', 'pending');
  INSERT INTO public.shipment_boxes (id, organization_id, client_id, shipment_id, box_number, barcode)
  VALUES (box_two, org_a, client_a, ship_two, 1, v_prefix || 'A2:1');
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date) VALUES
    (route_one, org_a, warehouse_one, driver_one, 'planned', CURRENT_DATE),
    (route_two, org_a, warehouse_two, driver_two, 'planned', CURRENT_DATE),
    (route_b, org_b, warehouse_b, NULL, 'planned', CURRENT_DATE);
  INSERT INTO public.route_stops (organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order) VALUES
    (org_a, route_one, client_a, ship_one, 'delivery', 1),
    (org_a, route_two, client_a, ship_two, 'delivery', 1),
    (org_b, route_b, client_b, ship_b, 'delivery', 1);

  -- Holds: on a shipment (one), on a box (two), on an unrouted shipment, and
  -- in the other tenant.
  INSERT INTO public.shipment_holds (id, organization_id, parcel_id, reported_by_user_id, severity_id, status, note) VALUES
    (hold_one, org_a, ship_one, loader_one, 'crushed', 'open', 'Synthetic hold one'),
    (hold_two, org_a, box_two, loader_two, 'crushed', 'open', 'Synthetic hold two'),
    (hold_unrouted, org_a, ship_unrouted, loader_none, 'crushed', 'open', 'Synthetic unrouted hold'),
    (hold_b, org_b, ship_b, loader_b, 'crushed', 'open', 'Synthetic hold B');

  -- Inductions: one per routed shipment, and loader_none's own induction of
  -- the unrouted shipment.
  INSERT INTO public.fieldops_v2_inductions (organization_id, client_id, shipment_id, bay, tracking_number, inducted_by_user_id) VALUES
    (org_a, client_a, ship_one, 'B1', v_prefix || 'A1', NULL),
    (org_a, client_a, ship_two, 'B2', v_prefix || 'A2', NULL),
    (org_a, client_a, ship_unrouted, 'B3', v_prefix || 'A3', loader_none),
    (org_b, client_b, ship_b, 'B9', v_prefix || 'B1', NULL);

  EXECUTE 'SET LOCAL ROLE authenticated';

  -- Hold queue.
  PERFORM pg_temp.act_as(loader_one, org_a);
  RETURN NEXT is(pg_temp.hold_ids('loader'), ARRAY[hold_one],
    'hold: loader sees only the hold on a route at their own warehouse');
  SELECT array_agg(k ORDER BY k) INTO v_keys
  FROM jsonb_object_keys(public.resolve_fieldops_hold_v1('loader', '{}'::jsonb)->0) k;
  RETURN NEXT is(v_keys, ARRAY['atMs', 'id', 'note', 'parcel', 'reason'],
    'hold: each row carries only the fields the Hold queue screen shows');
  PERFORM pg_temp.act_as(loader_two, org_a);
  RETURN NEXT is(pg_temp.hold_ids('loader'), ARRAY[hold_two],
    'hold: loader at another warehouse sees only that warehouse hold, matched by box');
  PERFORM pg_temp.act_as(loader_none, org_a);
  RETURN NEXT is(pg_temp.hold_ids('loader'), ARRAY[]::UUID[],
    'hold: loader with no warehouse sees no holds');
  PERFORM pg_temp.act_as(driver_one, org_a);
  RETURN NEXT is(pg_temp.hold_ids('driver'), ARRAY[hold_one],
    'hold: driver with hold.read sees only the hold on their own route');
  RETURN NEXT throws_ok('SELECT pg_temp.hold_ids(''loader'')', '42501', NULL,
    'hold: driver cannot claim the loader role');
  PERFORM pg_temp.act_as(driver_two, org_a);
  RETURN NEXT is(pg_temp.hold_ids('driver'), ARRAY[]::UUID[],
    'hold: driver without hold.read sees no holds, even on their own route');
  PERFORM pg_temp.act_as(dispatcher, org_a);
  RETURN NEXT is(pg_temp.hold_ids('dispatcher'), ARRAY[]::UUID[],
    'hold: dispatcher gets no holds');
  PERFORM pg_temp.act_as(loader_b, org_b);
  RETURN NEXT is(pg_temp.hold_ids('loader'), ARRAY[hold_b],
    'hold: another tenant loader sees only their own tenant hold');

  -- Lookup.
  PERFORM pg_temp.act_as(loader_one, org_a);
  RETURN NEXT is(pg_temp.lookup_ids('loader', v_prefix), ARRAY[ship_one],
    'lookup: loader finds only shipments on routes at their own warehouse');
  PERFORM pg_temp.act_as(loader_two, org_a);
  RETURN NEXT is(pg_temp.lookup_ids('loader', v_prefix), ARRAY[ship_two],
    'lookup: loader at another warehouse finds only that warehouse shipments');
  PERFORM pg_temp.act_as(loader_none, org_a);
  RETURN NEXT is(pg_temp.lookup_ids('loader', v_prefix), ARRAY[]::UUID[],
    'lookup: loader with no warehouse finds nothing');
  PERFORM pg_temp.act_as(driver_one, org_a);
  RETURN NEXT is(pg_temp.lookup_ids('driver', v_prefix), ARRAY[ship_one],
    'lookup: driver finds only shipments on their own route');
  RETURN NEXT throws_ok(format('SELECT pg_temp.lookup_ids(%L, %L)', 'loader', v_prefix), '42501', NULL,
    'lookup: driver cannot claim the loader role');
  PERFORM pg_temp.act_as(driver_two, org_a);
  RETURN NEXT is(pg_temp.lookup_ids('driver', v_prefix), ARRAY[]::UUID[],
    'lookup: driver without shipments.read finds nothing, even on their own route');
  PERFORM pg_temp.act_as(dispatcher, org_a);
  RETURN NEXT is(pg_temp.lookup_ids('dispatcher', v_prefix), ARRAY[]::UUID[],
    'lookup: dispatcher finds nothing');
  PERFORM pg_temp.act_as(loader_b, org_b);
  RETURN NEXT is(pg_temp.lookup_ids('loader', v_prefix), ARRAY[ship_b],
    'lookup: another tenant loader finds only their own tenant shipment');

  -- Sortation.
  PERFORM pg_temp.act_as(loader_one, org_a);
  v_sortation := public.resolve_fieldops_sortation_v1('loader', '{}'::jsonb);
  RETURN NEXT is(pg_temp.sortation_parcels(v_sortation), ARRAY[v_prefix || 'A1'],
    'sortation: loader sees only inductions on routes at their own warehouse');
  RETURN NEXT ok(v_sortation->'bays' @> '[{"id":"B1","count":1}]'::jsonb
      AND jsonb_array_length(v_sortation->'bays') = 1
      AND (v_sortation->>'inducted')::int = 1,
    'sortation: bay counts and throughput use the same scoped inductions');
  PERFORM pg_temp.act_as(loader_two, org_a);
  RETURN NEXT is(pg_temp.sortation_parcels(public.resolve_fieldops_sortation_v1('loader', '{}'::jsonb)),
    ARRAY[v_prefix || 'A2'],
    'sortation: loader at another warehouse sees only that warehouse inductions');
  PERFORM pg_temp.act_as(loader_none, org_a);
  RETURN NEXT is(pg_temp.sortation_parcels(public.resolve_fieldops_sortation_v1('loader', '{}'::jsonb)),
    ARRAY[v_prefix || 'A3'],
    'sortation: loader with no warehouse sees only their own induction');
  PERFORM pg_temp.act_as(driver_one, org_a);
  RETURN NEXT ok(pg_temp.is_empty_sortation(public.resolve_fieldops_sortation_v1('driver', '{}'::jsonb)),
    'sortation: driver gets the empty envelope');
  RETURN NEXT throws_ok('SELECT public.resolve_fieldops_sortation_v1(''loader'', ''{}''::jsonb)', '42501', NULL,
    'sortation: driver cannot claim the loader role');
  PERFORM pg_temp.act_as(dispatcher, org_a);
  RETURN NEXT ok(pg_temp.is_empty_sortation(public.resolve_fieldops_sortation_v1('dispatcher', '{}'::jsonb)),
    'sortation: dispatcher gets the empty envelope');
  PERFORM pg_temp.act_as(loader_b, org_b);
  RETURN NEXT is(pg_temp.sortation_parcels(public.resolve_fieldops_sortation_v1('loader', '{}'::jsonb)),
    ARRAY[v_prefix || 'B1'],
    'sortation: another tenant loader sees only their own tenant inductions');

  -- Anonymous callers are refused.
  PERFORM set_config('request.jwt.claim.role', 'anon', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  EXECUTE 'SET LOCAL ROLE anon';
  RETURN NEXT throws_ok('SELECT public.resolve_fieldops_hold_v1(''loader'', ''{}''::jsonb)', '42501', NULL,
    'hold: anon is refused');
  RETURN NEXT throws_ok(format('SELECT public.resolve_fieldops_lookup_v1(%L, %L::jsonb, %L)', 'driver', '{}', v_prefix),
    '42501', NULL, 'lookup: anon is refused');
  RETURN NEXT throws_ok('SELECT public.resolve_fieldops_sortation_v1(''loader'', ''{}''::jsonb)', '42501', NULL,
    'sortation: anon is refused');
  EXECUTE 'SET LOCAL ROLE postgres';

  RETURN NEXT ok(
    NOT has_function_privilege('anon', 'public.resolve_fieldops_hold_v1(text, jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.resolve_fieldops_lookup_v1(text, jsonb, text)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.resolve_fieldops_sortation_v1(text, jsonb)', 'EXECUTE'),
    'anon has no EXECUTE on the hold, lookup and sortation resolvers');
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_hold_lookup_sortation_scope_v1();

SELECT * FROM finish();
ROLLBACK;
