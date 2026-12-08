-- Per-role access to the FieldOps hold decision and parcel induction writers.
-- Hold decision: hold.write, and the hold's parcel is on a route at the
-- caller's warehouses or on a route assigned to the caller.
-- Induction: route_execution_manifest.load, and the shipment is on a route at
-- the caller's warehouses.
-- Every other caller is refused with 42501 and nothing is written.
BEGIN;
SET search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(26);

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

CREATE FUNCTION pg_temp.decide_sql(p_hold UUID)
RETURNS TEXT
LANGUAGE sql
AS $$
  SELECT format('SELECT public.submit_fieldops_hold_decision_v1(%L::uuid, %L, NULL, %L::uuid)',
                p_hold, 'reinduct', gen_random_uuid());
$$;

CREATE FUNCTION pg_temp.induct_sql(p_tracking TEXT)
RETURNS TEXT
LANGUAGE sql
AS $$
  SELECT format('SELECT public.induct_fieldops_parcel_v1(%L, %L, %L::uuid)',
                'BAY-1', p_tracking, gen_random_uuid());
$$;

CREATE FUNCTION pg_temp.test_fieldops_hold_decision_induction_scope_v1()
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
  hold_loader UUID := gen_random_uuid();
  hold_driver UUID := gen_random_uuid();
  hold_kept UUID := gen_random_uuid();
  hold_box UUID := gen_random_uuid();
  hold_unrouted UUID := gen_random_uuid();
  hold_b UUID := gen_random_uuid();
  v_prefix TEXT := 'PGTWSCOPE' || upper(left(replace(gen_random_uuid()::text, '-', ''), 8));
  warehouse_role_a UUID;
  warehouse_role_b UUID;
  driver_role UUID;
  dispatcher_role UUID;
  v_idem UUID := gen_random_uuid();
  v_resp JSONB;
  v_anon_decide TEXT;
  v_anon_induct TEXT;
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

  INSERT INTO public.organizations (id, name, slug) VALUES
    (org_a, 'FieldOps writer scope A', 'pgt-wscope-' || org_a),
    (org_b, 'FieldOps writer scope B', 'pgt-wscope-' || org_b);
  INSERT INTO public.branches (id, organization_id, code, name, timezone) VALUES
    (warehouse_one, org_a, 'pgt-' || left(warehouse_one::text, 8), 'Warehouse one', 'UTC'),
    (warehouse_two, org_a, 'pgt-' || left(warehouse_two::text, 8), 'Warehouse two', 'UTC'),
    (warehouse_b, org_b, 'pgt-' || left(warehouse_b::text, 8), 'Warehouse B', 'UTC');
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (client_a, org_a, 'Fixture client A', 'pgt-wscope-' || client_a, 'active'),
    (client_b, org_b, 'Fixture client B', 'pgt-wscope-' || client_b, 'active');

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

  -- Loaders: the warehouse operator template (hold.write,
  -- route_execution_manifest.read and .load) with one branch membership each.
  SELECT role_id INTO STRICT warehouse_role_a
  FROM public.provision_rbac_roles_from_templates_v1(org_a, ARRAY['warehouse_operator'], loader_one);
  SELECT role_id INTO STRICT warehouse_role_b
  FROM public.provision_rbac_roles_from_templates_v1(org_b, ARRAY['warehouse_operator'], loader_b);

  -- driver_one holds a driver role with hold.write; driver_two holds no role.
  -- The dispatcher role reads holds and tasks but holds neither write.
  INSERT INTO public.rbac_roles (organization_id, key, name, metadata)
  VALUES (org_a, 'pgt_wscope_driver', 'Writer scope driver', jsonb_build_object('mobile_v2_role', 'driver'))
  RETURNING id INTO driver_role;
  INSERT INTO public.rbac_roles (organization_id, key, name)
  VALUES (org_a, 'pgt_wscope_dispatcher', 'Writer scope dispatcher')
  RETURNING id INTO dispatcher_role;
  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  SELECT org_a, grant_row.role_id, permission.id
  FROM (VALUES
    (driver_role, 'hold.write'),
    (dispatcher_role, 'hold.read'),
    (dispatcher_role, 'tasks.read')
  ) AS grant_row(role_id, permission_key)
  JOIN public.lookup_values permission
    ON permission.organization_id IS NULL AND permission.value = grant_row.permission_key
  JOIN public.lookup_definitions definition
    ON definition.id = permission.lookup_definition_id AND definition.category = 'rbac_permission';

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
    (warehouse_b, loader_b, 'warehouse_operator', now(), NULL),
    (warehouse_one, dispatcher, 'pgt_wscope_dispatcher', now(), NULL);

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

  INSERT INTO public.shipment_holds (id, organization_id, parcel_id, reported_by_user_id, severity_id, status, note) VALUES
    (hold_loader, org_a, ship_one, loader_one, 'crushed', 'open', 'Synthetic hold for the loader'),
    (hold_driver, org_a, ship_one, driver_one, 'crushed', 'open', 'Synthetic hold for the driver'),
    (hold_kept, org_a, ship_one, loader_one, 'crushed', 'open', 'Synthetic hold left open'),
    (hold_box, org_a, box_two, loader_two, 'crushed', 'open', 'Synthetic hold on a box'),
    (hold_unrouted, org_a, ship_unrouted, loader_one, 'crushed', 'open', 'Synthetic unrouted hold'),
    (hold_b, org_b, ship_b, loader_b, 'crushed', 'open', 'Synthetic hold B');

  EXECUTE 'SET LOCAL ROLE authenticated';

  -- Hold decision: refused callers first, so each hold is still open.
  PERFORM pg_temp.act_as(loader_one, org_a);
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_box), '42501', NULL,
    'hold decision: loader cannot decide a hold at another warehouse');
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_unrouted), '42501', NULL,
    'hold decision: loader cannot decide a hold on no route');
  PERFORM pg_temp.act_as(loader_none, org_a);
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_kept), '42501', NULL,
    'hold decision: loader with no warehouse cannot decide');
  PERFORM pg_temp.act_as(driver_one, org_a);
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_box), '42501', NULL,
    'hold decision: driver cannot decide a hold on another driver route');
  PERFORM pg_temp.act_as(driver_two, org_a);
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_box), '42501', NULL,
    'hold decision: driver without hold.write cannot decide, even on their own route');
  PERFORM pg_temp.act_as(dispatcher, org_a);
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_kept), '42501', NULL,
    'hold decision: dispatcher with hold.read only cannot decide');
  PERFORM pg_temp.act_as(loader_b, org_b);
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_kept), '42501', NULL,
    'hold decision: another tenant loader cannot decide this tenant hold');

  -- Allowed callers.
  PERFORM pg_temp.act_as(loader_one, org_a);
  v_resp := public.submit_fieldops_hold_decision_v1(hold_loader, 'reinduct', NULL, gen_random_uuid());
  RETURN NEXT is(v_resp->>'hold_status', 'resolved',
    'hold decision: loader decides a hold on a route at their own warehouse');
  PERFORM pg_temp.act_as(loader_two, org_a);
  v_resp := public.submit_fieldops_hold_decision_v1(hold_box, 'escalate', NULL, gen_random_uuid());
  RETURN NEXT is(v_resp->>'hold_status', 'escalated',
    'hold decision: loader decides a box hold on a route at their own warehouse');
  PERFORM pg_temp.act_as(driver_one, org_a);
  v_resp := public.submit_fieldops_hold_decision_v1(hold_driver, 'reinduct', NULL, gen_random_uuid());
  RETURN NEXT is(v_resp->>'hold_status', 'resolved',
    'hold decision: driver with hold.write decides a hold on their own route');
  PERFORM pg_temp.act_as(loader_b, org_b);
  v_resp := public.submit_fieldops_hold_decision_v1(hold_b, 'reinduct', NULL, gen_random_uuid());
  RETURN NEXT is(v_resp->>'hold_status', 'resolved',
    'hold decision: another tenant loader decides their own tenant hold');

  -- Induction: refused callers.
  PERFORM pg_temp.act_as(loader_one, org_a);
  RETURN NEXT throws_ok(pg_temp.induct_sql(v_prefix || 'A2'), '42501', NULL,
    'induction: loader cannot induct a shipment routed at another warehouse');
  RETURN NEXT throws_ok(pg_temp.induct_sql(v_prefix || 'A3'), '42501', NULL,
    'induction: loader cannot induct a shipment on no route');
  RETURN NEXT throws_ok(pg_temp.induct_sql(v_prefix || 'UNKNOWN'), 'P0001', NULL,
    'induction: an unknown tracking number is still not found');
  PERFORM pg_temp.act_as(loader_none, org_a);
  RETURN NEXT throws_ok(pg_temp.induct_sql(v_prefix || 'A1'), '42501', NULL,
    'induction: loader with no warehouse cannot induct');
  PERFORM pg_temp.act_as(driver_one, org_a);
  RETURN NEXT throws_ok(pg_temp.induct_sql(v_prefix || 'A1'), '42501', NULL,
    'induction: driver cannot induct, even a shipment on their own route');
  PERFORM pg_temp.act_as(dispatcher, org_a);
  RETURN NEXT throws_ok(pg_temp.induct_sql(v_prefix || 'A1'), '42501', NULL,
    'induction: dispatcher without route_execution_manifest.load cannot induct');
  PERFORM pg_temp.act_as(loader_b, org_b);
  RETURN NEXT throws_ok(pg_temp.induct_sql(v_prefix || 'A1'), 'P0001', NULL,
    'induction: another tenant loader cannot find this tenant shipment');

  -- Allowed caller, then replay with the same key.
  PERFORM pg_temp.act_as(loader_one, org_a);
  v_resp := public.induct_fieldops_parcel_v1('BAY-1', v_prefix || 'A1', v_idem);
  RETURN NEXT is(v_resp->>'state', 'inducted',
    'induction: loader inducts a shipment on a route at their own warehouse');
  v_resp := public.induct_fieldops_parcel_v1('BAY-1', v_prefix || 'A1', v_idem);
  RETURN NEXT is(v_resp->>'state', 'replayed',
    'induction: the same idempotency key replays');

  -- Anonymous callers are refused.
  v_anon_decide := pg_temp.decide_sql(hold_kept);
  v_anon_induct := pg_temp.induct_sql(v_prefix || 'A1');
  PERFORM set_config('request.jwt.claim.role', 'anon', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  EXECUTE 'SET LOCAL ROLE anon';
  RETURN NEXT throws_ok(v_anon_decide, '42501', NULL,
    'hold decision: anon is refused');
  RETURN NEXT throws_ok(v_anon_induct, '42501', NULL,
    'induction: anon is refused');
  EXECUTE 'SET LOCAL ROLE postgres';

  -- Nothing was written for refused callers.
  RETURN NEXT is(
    (SELECT array_agg(h.id ORDER BY h.id) FROM public.shipment_holds h
      WHERE h.id IN (hold_kept, hold_unrouted) AND h.status = 'open' AND h.decision_log_id IS NULL),
    (SELECT array_agg(id ORDER BY id) FROM unnest(ARRAY[hold_kept, hold_unrouted]) id),
    'hold decision: holds refused to every caller stay open');
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.fieldops_v2_inductions i WHERE i.organization_id IN (org_a, org_b)),
    1,
    'induction: only the allowed induction was recorded');
  RETURN NEXT is(
    (SELECT i.inducted_by_user_id FROM public.fieldops_v2_inductions i WHERE i.organization_id = org_a),
    loader_one,
    'induction: the recorded induction belongs to the allowed loader');

  RETURN NEXT ok(
    NOT has_function_privilege('anon', 'public.submit_fieldops_hold_decision_v1(uuid, text, text, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.induct_fieldops_parcel_v1(text, text, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.submit_fieldops_hold_decision_v1(uuid, text, text, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.induct_fieldops_parcel_v1(text, text, uuid)', 'EXECUTE'),
    'anon has no EXECUTE on the hold decision and induction writers');
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_hold_decision_induction_scope_v1();

SELECT * FROM finish();
ROLLBACK;
