-- Per-role access to the FieldOps hold decision and parcel induction writers.
-- Who may act follows 20261225020000 and 20261225081000: hold.write decides any
-- hold of the tenant, and tasks.complete with route_execution_manifest.load or
-- routes.write inducts any shipment of the tenant, with no route or warehouse
-- limit. A stored result is returned before that permission is checked again.
-- This file adds the organization claim, the account scope and the binding of a
-- request key to one person and one request.
BEGIN;
SET search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(56);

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

CREATE FUNCTION pg_temp.decide_sql(
  p_hold UUID, p_key UUID DEFAULT gen_random_uuid(), p_action TEXT DEFAULT 'reinduct', p_note TEXT DEFAULT NULL
)
RETURNS TEXT
LANGUAGE sql
AS $$
  SELECT format('SELECT api.submit_fieldops_hold_decision_v1(%L::uuid, %L, %L, %L::uuid)',
                p_hold, p_action, p_note, p_key);
$$;

CREATE FUNCTION pg_temp.induct_sql(
  p_tracking TEXT, p_key UUID DEFAULT gen_random_uuid(), p_bay TEXT DEFAULT 'BAY-1'
)
RETURNS TEXT
LANGUAGE sql
AS $$
  SELECT format('SELECT api.induct_fieldops_parcel_v1(%L, %L, %L::uuid)',
                p_bay, p_tracking, p_key);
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
  client_other UUID := gen_random_uuid();
  warehouse_one UUID := gen_random_uuid();
  warehouse_two UUID := gen_random_uuid();
  warehouse_b UUID := gen_random_uuid();
  driver_one UUID := gen_random_uuid();
  driver_two UUID := gen_random_uuid();
  loader_one UUID := gen_random_uuid();
  loader_two UUID := gen_random_uuid();
  loader_none UUID := gen_random_uuid();
  loader_reader UUID := gen_random_uuid();
  loader_b UUID := gen_random_uuid();
  dispatcher UUID := gen_random_uuid();
  route_one UUID := gen_random_uuid();
  route_two UUID := gen_random_uuid();
  route_b UUID := gen_random_uuid();
  ship_one UUID := gen_random_uuid();
  ship_two UUID := gen_random_uuid();
  ship_unrouted UUID := gen_random_uuid();
  ship_b UUID := gen_random_uuid();
  ship_ambiguous UUID := gen_random_uuid();
  ship_eligible UUID := gen_random_uuid();
  box_two UUID := gen_random_uuid();
  hold_loader UUID := gen_random_uuid();
  hold_driver UUID := gen_random_uuid();
  hold_kept UUID := gen_random_uuid();
  hold_box UUID := gen_random_uuid();
  hold_unrouted UUID := gen_random_uuid();
  hold_b UUID := gen_random_uuid();
  hold_ambiguous UUID := gen_random_uuid();
  hold_other_warehouse UUID := gen_random_uuid();
  v_prefix TEXT := 'PGTWSCOPE' || upper(left(replace(gen_random_uuid()::text, '-', ''), 8));
  warehouse_role_a UUID;
  warehouse_role_b UUID;
  driver_role UUID;
  dispatcher_role UUID;
  reader_role UUID;
  manifest_reader_role UUID;
  loader_reader_role UUID;
  hold_key UUID := gen_random_uuid();
  hold_decision TEXT;
  induction_decision TEXT;
  v_queue JSONB;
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
    (client_other, org_a, 'Fixture client in tenant A', 'pgt-wscope-' || client_other, 'active'),
    (client_b, org_b, 'Fixture client B', 'pgt-wscope-' || client_b, 'active');

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, org, id || '@example.test', full_name, 'driver', 'active', 'tenant'
  FROM (VALUES
    (driver_one, org_a, 'Driver One'),
    (driver_two, org_a, 'Driver Two'),
    (loader_one, org_a, 'Loader One'),
    (loader_two, org_a, 'Loader Two'),
    (loader_none, org_a, 'Loader Unplaced'),
    (loader_reader, org_a, 'Loader Read-only'),
    (loader_b, org_b, 'Loader Outside'),
    (dispatcher, org_a, 'Dispatcher')
  ) actor(id, org, full_name);

  -- Loaders: the warehouse operator template (hold.write,
  -- route_execution_manifest.read and .load) with one branch membership each.
  SELECT role_id INTO STRICT warehouse_role_a
  FROM public.provision_rbac_roles_from_templates_v1(org_a, ARRAY['warehouse_operator'], loader_one);
  SELECT role_id INTO STRICT warehouse_role_b
  FROM public.provision_rbac_roles_from_templates_v1(org_b, ARRAY['warehouse_operator'], loader_b);

  -- Both drivers can read holds. Driver One also has hold.write.
  -- The dispatcher role reads holds and tasks but holds neither write.
  INSERT INTO public.rbac_roles (organization_id, key, name, metadata)
  VALUES (org_a, 'pgt_wscope_driver', 'Writer scope driver', jsonb_build_object('mobile_v2_role', 'driver'))
  RETURNING id INTO driver_role;
  INSERT INTO public.rbac_roles (organization_id, key, name, metadata)
  VALUES (org_a, 'pgt_wscope_reader', 'Read-only scope driver', jsonb_build_object('mobile_v2_role', 'driver'))
  RETURNING id INTO reader_role;
  INSERT INTO public.rbac_roles (organization_id, key, name)
  VALUES (org_a, 'pgt_wscope_dispatcher', 'Writer scope dispatcher')
  RETURNING id INTO dispatcher_role;
  INSERT INTO public.rbac_roles (organization_id, key, name)
  VALUES (org_a, 'pgt_wscope_manifest_reader', 'Read-only warehouse manifest role')
  RETURNING id INTO manifest_reader_role;
  INSERT INTO public.rbac_roles (organization_id, key, name, metadata)
  VALUES (org_a, 'pgt_wscope_loader_reader', 'Read-only scope loader', jsonb_build_object('mobile_v2_role', 'loader'))
  RETURNING id INTO loader_reader_role;
  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  SELECT org_a, grant_row.role_id, permission.id
  FROM (VALUES
    (driver_role, 'hold.write'),
    (driver_role, 'hold.read'),
    (reader_role, 'hold.read'),
    (dispatcher_role, 'hold.read'),
    (dispatcher_role, 'tasks.read'),
    (manifest_reader_role, 'route_execution_manifest.read'),
    (loader_reader_role, 'route_execution_manifest.read'),
    (loader_reader_role, 'hold.read'),
    (loader_reader_role, 'tasks.read')
  ) AS grant_row(role_id, permission_key)
  JOIN public.lookup_values permission
    ON permission.organization_id IS NULL AND permission.value = grant_row.permission_key
  JOIN public.lookup_definitions definition
    ON definition.id = permission.lookup_definition_id AND definition.category = 'rbac_permission';

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id) VALUES
    (org_a, loader_one, warehouse_role_a),
    (org_a, loader_two, warehouse_role_a),
    (org_a, loader_none, warehouse_role_a),
    (org_a, loader_reader, loader_reader_role),
    (org_b, loader_b, warehouse_role_b),
    (org_a, driver_one, driver_role),
    (org_a, driver_one, manifest_reader_role),
    (org_a, driver_two, reader_role),
    (org_a, dispatcher, dispatcher_role);
  INSERT INTO public.branch_memberships (branch_id, user_id, role_key, effective_from, effective_to) VALUES
    (warehouse_one, loader_one, 'warehouse_operator', now(), NULL),
    (warehouse_two, loader_two, 'warehouse_operator', now(), NULL),
    (warehouse_b, loader_b, 'warehouse_operator', now(), NULL),
    (warehouse_one, dispatcher, 'pgt_wscope_dispatcher', now(), NULL),
    (warehouse_two, driver_one, 'pgt_wscope_manifest_reader', now(), NULL),
    (warehouse_two, loader_reader, 'pgt_wscope_loader_reader', now(), NULL);

  -- ship_one: route at warehouse one driven by driver_one; ship_two: route at
  -- warehouse two driven by driver_two; ship_unrouted: on no route; ship_b:
  -- the other tenant's route.
  -- ship_eligible is the newest shipment with its tracking number.
  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status, updated_at)
  SELECT f.id, f.org, f.client, f.tracking, f.service, f.status,
    now() + CASE WHEN f.id = ship_eligible THEN interval '1 minute' ELSE interval '0' END
  FROM (VALUES
    (ship_one, org_a, client_a, v_prefix || 'A1', 'delivery', 'pending'),
    (ship_two, org_a, client_a, v_prefix || 'A2', 'delivery', 'pending'),
    (ship_unrouted, org_a, client_a, v_prefix || 'A3', 'delivery', 'pending'),
    (ship_b, org_b, client_b, v_prefix || 'B1', 'delivery', 'pending'),
    (ship_ambiguous, org_a, client_a, v_prefix || 'A4', 'delivery', 'pending'),
    (ship_ambiguous, org_a, client_other, v_prefix || 'A5', 'delivery', 'pending'),
    (ship_eligible, org_a, client_other, v_prefix || 'A2', 'delivery', 'pending')
  ) f(id, org, client, tracking, service, status);
  INSERT INTO public.shipment_boxes (id, organization_id, client_id, shipment_id, box_number, barcode)
  VALUES (box_two, org_a, client_a, ship_two, 1, v_prefix || 'A2:1');
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date) VALUES
    (route_one, org_a, warehouse_one, driver_one, 'planned', CURRENT_DATE),
    (route_two, org_a, warehouse_two, driver_two, 'planned', CURRENT_DATE),
    (route_b, org_b, warehouse_b, NULL, 'planned', CURRENT_DATE);
  INSERT INTO public.route_stops (organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order) VALUES
    (org_a, route_one, client_a, ship_one, 'delivery', 1),
    (org_a, route_two, client_a, ship_two, 'delivery', 1),
    (org_b, route_b, client_b, ship_b, 'delivery', 1),
    (org_a, route_one, client_a, ship_ambiguous, 'delivery', 2),
    (org_a, route_one, client_other, ship_eligible, 'delivery', 3);

  INSERT INTO public.shipment_holds (id, organization_id, parcel_id, reported_by_user_id, severity_id, status, note) VALUES
    (hold_loader, org_a, ship_one, loader_one, 'crushed', 'open', 'Synthetic hold for the loader'),
    (hold_driver, org_a, ship_one, driver_one, 'crushed', 'open', 'Synthetic hold for the driver'),
    (hold_kept, org_a, ship_one, loader_one, 'crushed', 'open', 'Synthetic hold left open'),
    (hold_box, org_a, box_two, loader_two, 'crushed', 'open', 'Synthetic hold on a box'),
    (hold_unrouted, org_a, ship_unrouted, loader_one, 'crushed', 'open', 'Synthetic unrouted hold'),
    (hold_b, org_b, ship_b, loader_b, 'crushed', 'open', 'Synthetic hold B'),
    (hold_ambiguous, org_a, ship_ambiguous, loader_one, 'crushed', 'open', 'Synthetic ambiguous parcel'),
    (hold_other_warehouse, org_a, box_two, loader_two, 'crushed', 'open', 'Synthetic hold at another warehouse');

  EXECUTE 'SET LOCAL ROLE authenticated';

  -- Hold decision: refused callers first, so each hold is still open.
  PERFORM pg_temp.act_as(loader_one, org_a);
  v_queue := api.resolve_fieldops_hold_v1('loader', '{}'::jsonb);
  RETURN NEXT ok(
    v_queue @> jsonb_build_array(jsonb_build_object('id', hold_loader, 'can_decide', TRUE)),
    'hold queue: loader with hold.write can act on a hold');
  RETURN NEXT ok(
    jsonb_array_length(v_queue) = 7
    AND NOT v_queue @> jsonb_build_array(jsonb_build_object('id', hold_b))
    AND NOT v_queue @> '[{"can_decide":false}]'::jsonb,
    'hold queue: hold.write offers actions on every hold of the tenant and no other');
  RETURN NEXT is(api.submit_fieldops_hold_decision_v1(hold_ambiguous, 'reinduct', NULL, gen_random_uuid())->>'hold_status',
    'resolved', 'hold decision: a parcel id shared by two clients does not block the decision');
  RETURN NEXT is(api.submit_fieldops_hold_decision_v1(hold_other_warehouse, 'reinduct', NULL, gen_random_uuid())->>'hold_status',
    'resolved', 'hold decision: hold.write covers a hold at another warehouse');
  PERFORM pg_temp.act_as(loader_none, org_a);
  RETURN NEXT is(api.submit_fieldops_hold_decision_v1(hold_unrouted, 'reinduct', NULL, gen_random_uuid())->>'hold_status',
    'resolved', 'hold decision: hold.write needs neither a route nor a warehouse');
  PERFORM pg_temp.act_as(loader_reader, org_a);
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_kept), '42501', NULL,
    'hold decision: a loader without hold.write cannot decide');
  PERFORM pg_temp.act_as(driver_one, org_b);
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_driver), '42501', NULL,
    'hold decision: an inconsistent organization claim cannot authorize an assigned route');
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', driver_one, 'role', 'authenticated', 'organization_id', NULL)::text, true);
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_driver), '42501', NULL,
    'hold decision: a non-string organization claim is refused');
  PERFORM pg_temp.act_as(driver_one, org_a);
  RETURN NEXT ok(
    api.resolve_fieldops_hold_v1('loader', '{}'::jsonb)
      @> jsonb_build_array(jsonb_build_object('id', hold_box, 'can_decide', TRUE)),
    'hold queue: access comes from the hold permissions, not from the role named in the request');
  PERFORM pg_temp.act_as(loader_reader, org_a);
  RETURN NEXT ok(
    api.resolve_fieldops_hold_v1('loader', '{}'::jsonb)
      @> jsonb_build_array(jsonb_build_object('id', hold_box, 'can_decide', FALSE)),
    'hold queue: read-only warehouse membership without hold.write does not enable actions');
  PERFORM pg_temp.act_as(driver_one, org_a);
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_b), '42501', NULL,
    'hold decision: hold.write does not reach another tenant');
  PERFORM pg_temp.act_as(driver_two, org_a);
  RETURN NEXT ok(
    api.resolve_fieldops_hold_v1('driver', '{}'::jsonb)
      @> jsonb_build_array(jsonb_build_object('id', hold_box, 'can_decide', FALSE)),
    'hold queue: a driver with hold.read can view a hold on their route without decision actions');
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
  v_resp := api.submit_fieldops_hold_decision_v1(hold_loader, 'reinduct', NULL, hold_key);
  hold_decision := v_resp->>'decision_log_id';
  RETURN NEXT is(v_resp->>'hold_status', 'resolved',
    'hold decision: loader decides a hold on a route at their own warehouse');
  v_resp := api.submit_fieldops_hold_decision_v1(hold_loader, ' REINDUCT ', '', hold_key);
  RETURN NEXT ok(v_resp->>'state' = 'replayed' AND v_resp->>'decision_log_id' = hold_decision,
    'hold decision: the same normalized request replays its original decision');
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_kept, hold_key), '22023', NULL,
    'hold decision: a retry key is bound to its original hold');
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_loader, hold_key, 'escalate'), '22023', NULL,
    'hold decision: a retry key is bound to its original action');
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_loader, hold_key, 'reinduct', 'Different note'), '22023', NULL,
    'hold decision: a retry key is bound to its original note');
  PERFORM pg_temp.act_as(loader_two, org_a);
  v_resp := public.submit_fieldops_hold_decision_v1(hold_box, 'escalate', NULL, gen_random_uuid());
  RETURN NEXT is(v_resp->>'hold_status', 'escalated',
    'hold decision: loader decides a box hold on a route at their own warehouse');
  PERFORM pg_temp.act_as(driver_one, org_a);
  v_resp := public.submit_fieldops_hold_decision_v1(hold_driver, 'reinduct', NULL, gen_random_uuid());
  RETURN NEXT is(v_resp->>'hold_status', 'resolved',
    'hold decision: driver with hold.write decides a hold on their own route');
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_loader, hold_key), '22023', NULL,
    'hold decision: a retry key is bound to the actor who made the decision');
  PERFORM pg_temp.act_as(loader_b, org_b);
  v_resp := public.submit_fieldops_hold_decision_v1(hold_b, 'reinduct', NULL, gen_random_uuid());
  RETURN NEXT is(v_resp->>'hold_status', 'resolved',
    'hold decision: another tenant loader decides their own tenant hold');

  -- Induction: refused callers.
  PERFORM pg_temp.act_as(loader_one, org_a);
  v_resp := api.induct_fieldops_parcel_v1('BAY-1', v_prefix || 'A5', gen_random_uuid());
  EXECUTE 'RESET ROLE';
  RETURN NEXT is(
    (SELECT i.client_id FROM public.fieldops_v2_inductions i WHERE i.id = (v_resp->>'induction_id')::uuid),
    client_other, 'induction: a shipment ID used by two clients is recorded for the client of the tracking number');
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(pg_temp.induct_sql(v_prefix || 'UNKNOWN'), 'P0001', NULL,
    'induction: an unknown tracking number is refused');
  PERFORM pg_temp.act_as(loader_none, org_a);
  RETURN NEXT is(api.induct_fieldops_parcel_v1('BAY-1', v_prefix || 'A3', gen_random_uuid())->>'state', 'inducted',
    'induction: a loader with no warehouse can induct a shipment on no route');
  RETURN NEXT throws_ok(pg_temp.induct_sql(v_prefix || 'UNKNOWN'), 'P0001', NULL,
    'induction: loader with no warehouse gets the same refusal for an unknown tracking number');
  PERFORM pg_temp.act_as(loader_reader, org_a);
  RETURN NEXT throws_ok(pg_temp.induct_sql(v_prefix || 'A1'), '42501', NULL,
    'induction: a loader without the loading permission cannot induct');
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
  induction_decision := v_resp->>'decision_log_id';
  RETURN NEXT is(v_resp->>'state', 'inducted',
    'induction: loader inducts a shipment on a route at their own warehouse');
  v_resp := public.induct_fieldops_parcel_v1('BAY-1', v_prefix || 'A1', v_idem);
  RETURN NEXT ok(v_resp->>'state' = 'replayed' AND v_resp->>'decision_log_id' = induction_decision,
    'induction: the same key and inputs replay the original decision');
  RETURN NEXT throws_ok(pg_temp.induct_sql(v_prefix || 'A1', v_idem, 'BAY-2'), '23505', NULL,
    'induction: a retry key is bound to its original bay');
  RETURN NEXT throws_ok(pg_temp.induct_sql(v_prefix || 'A2', v_idem), '23505', NULL,
    'induction: a retry key is bound to its original shipment and tracking number');
  v_resp := api.induct_fieldops_parcel_v1('BAY-1', v_prefix || 'A2', gen_random_uuid());
  RETURN NEXT is(v_resp->>'shipment_id', ship_eligible::text,
    'induction: a tracking number used by two clients resolves to the newest shipment');
  PERFORM pg_temp.act_as(loader_two, org_a);
  RETURN NEXT is(api.induct_fieldops_parcel_v1('BAY-1', v_prefix || 'A4', gen_random_uuid())->>'state', 'inducted',
    'induction: a loader at another warehouse can induct the shipment');
  PERFORM pg_temp.act_as(loader_b, org_b);
  v_resp := api.induct_fieldops_parcel_v1('BAY-1', v_prefix || 'B1', gen_random_uuid());
  RETURN NEXT is(v_resp->>'shipment_id', ship_b::text,
    'induction: a loader can induct at their warehouse in the other tenant');

  PERFORM pg_temp.act_as(loader_one, org_b);
  RETURN NEXT throws_ok(pg_temp.induct_sql(v_prefix || 'A1'), '42501', NULL,
    'induction: an inconsistent organization claim is refused');
  EXECUTE 'RESET ROLE';
  UPDATE public.users SET access_scope_type = 'platform' WHERE id = loader_one;
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.act_as(loader_one, org_a);
  RETURN NEXT throws_ok(pg_temp.induct_sql(v_prefix || 'A1', gen_random_uuid(), ''), '42501', NULL,
    'induction: a platform-scoped account is refused before input validation');
  EXECUTE 'RESET ROLE';
  UPDATE public.users SET access_scope_type = 'tenant' WHERE id = loader_one;
  INSERT INTO public.branch_memberships (branch_id, user_id, role_key, effective_from)
  VALUES (warehouse_two, loader_one, 'warehouse_operator', now());
  INSERT INTO public.branch_memberships (branch_id, user_id, role_key, effective_from)
  VALUES (warehouse_one, loader_two, 'warehouse_operator', now());
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.act_as(loader_two, org_a);
  RETURN NEXT throws_ok(pg_temp.induct_sql(v_prefix || 'A1', v_idem, 'BAY-1'), '23505', NULL,
    'induction: a retry key is bound to the actor who recorded the induction');
  PERFORM pg_temp.act_as(loader_one, org_a);
  RETURN NEXT is(api.induct_fieldops_parcel_v1('BAY-1', v_prefix || 'A2', gen_random_uuid())->>'shipment_id', ship_eligible::text,
    'induction: a second scan of that tracking number resolves to the same shipment');

  EXECUTE 'RESET ROLE';
  UPDATE public.branch_memberships SET is_active = FALSE
  WHERE branch_id = warehouse_one AND user_id = loader_one;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(api.submit_fieldops_hold_decision_v1(hold_loader, 'reinduct', NULL, hold_key)->>'decision_log_id', hold_decision,
    'hold decision: a retry still returns its result after the warehouse membership is lost');
  RETURN NEXT is(api.induct_fieldops_parcel_v1('BAY-1', v_prefix || 'A1', v_idem)->>'decision_log_id', induction_decision,
    'induction: a retry still returns its result after the warehouse membership is lost');

  EXECUTE 'RESET ROLE';
  INSERT INTO public.route_run_assignments (
    organization_id, route_run_id, assignment_mode, assignment_status, driver_user_id, responded_by_user_id
  ) VALUES (org_a, route_two, 'internal_driver', 'accepted', driver_one, driver_one);
  UPDATE public.route_runs SET driver_user_id = NULL WHERE id = route_two;
  INSERT INTO public.shipment_holds (id, organization_id, parcel_id, reported_by_user_id, severity_id)
  VALUES (gen_random_uuid(), org_a, box_two, driver_one, 'crushed') RETURNING id INTO hold_box;
  UPDATE public.users SET access_scope_type = 'platform' WHERE id = driver_one;
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.act_as(driver_one, org_a);
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_box), '42501', NULL,
    'hold decision: a platform-scoped account cannot decide a tenant hold');
  EXECUTE 'RESET ROLE';
  UPDATE public.users SET access_scope_type = 'tenant' WHERE id = driver_one;
  EXECUTE 'SET LOCAL ROLE authenticated';
  hold_key := gen_random_uuid();
  v_resp := api.submit_fieldops_hold_decision_v1(hold_box, 'reinduct', NULL, hold_key);
  RETURN NEXT is(v_resp->>'hold_status', 'resolved',
    'hold decision: a driver with hold.write decides a hold on a route they accepted');
  EXECUTE 'RESET ROLE';
  UPDATE public.rbac_user_role_assignments SET revoked_at = now()
  WHERE user_id = driver_one AND role_id = driver_role;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(api.submit_fieldops_hold_decision_v1(hold_box, 'reinduct', NULL, hold_key)->>'state', 'replayed',
    'hold decision: a retry still returns its result after the driver role is revoked');
  RETURN NEXT throws_ok(pg_temp.decide_sql(hold_kept), '42501', NULL,
    'hold decision: a new decision is denied after the driver role is revoked');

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
      WHERE h.id = hold_kept AND h.status = 'open' AND h.decision_log_id IS NULL),
    ARRAY[hold_kept],
    'hold decision: a hold refused to every caller stays open');
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.fieldops_v2_inductions i WHERE i.organization_id IN (org_a, org_b)),
    7,
    'induction: only the seven allowed inductions were recorded');
  RETURN NEXT is(
    (SELECT i.inducted_by_user_id FROM public.fieldops_v2_inductions i WHERE i.organization_id = org_a AND i.shipment_id = ship_one),
    loader_one,
    'induction: the recorded induction belongs to the allowed loader');

  RETURN NEXT ok(
    NOT has_function_privilege('anon', 'public.submit_fieldops_hold_decision_v1(uuid, text, text, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.induct_fieldops_parcel_v1(text, text, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.submit_fieldops_hold_decision_v1(uuid, text, text, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.induct_fieldops_parcel_v1(text, text, uuid)', 'EXECUTE'),
    'anon has no EXECUTE on the hold decision and induction writers');
  RETURN NEXT ok(
    NOT has_function_privilege('anon', 'api.resolve_fieldops_hold_v1(text, jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.fieldops_hold_access_v1(text, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.fieldops_evidence_photo_allowed_v1(uuid, text, text, uuid, uuid)', 'EXECUTE'),
    'hold access and photo ownership checks are internal and the queue requires authentication');
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_hold_decision_induction_scope_v1();

SELECT * FROM finish();
ROLLBACK;
