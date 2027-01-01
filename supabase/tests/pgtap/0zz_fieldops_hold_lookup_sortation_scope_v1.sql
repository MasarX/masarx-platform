-- Per-role access to the FieldOps hold, lookup and sortation resolvers.
-- Hold: follows 20261225020000. hold.read or hold.write reads the whole open
-- queue of the tenant, whatever role, route or warehouse; without them a user
-- sees the holds they reported. The organization claim check is added here.
-- Lookup: drivers and riders search current assignments with shipments.read.
-- Loaders search current planned routes at their own warehouses.
-- Sortation: follows 20261225081000. A loader reads parcels scanned at their
-- warehouses and those with no recorded warehouse, other roles read the tenant.
-- Added here: tasks.read, and only an active loader role opens the loader view.
-- For lookup, other roles get no records. Anonymous callers are refused.
BEGIN;
SET search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(90);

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
  FROM jsonb_array_elements(api.resolve_fieldops_hold_v1(p_role, '{}'::jsonb)) item;
$$;

CREATE FUNCTION pg_temp.lookup_ids(p_role TEXT, p_query TEXT)
RETURNS UUID[]
LANGUAGE sql
AS $$
  SELECT COALESCE(array_agg((item->>'id')::uuid ORDER BY item->>'id'), ARRAY[]::UUID[])
  FROM jsonb_array_elements(api.resolve_fieldops_lookup_v1(p_role, '{}'::jsonb, p_query)->'records') item;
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
  client_shadow UUID := gen_random_uuid();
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
  rider UUID := gen_random_uuid();
  loader_split UUID := gen_random_uuid();
  dispatcher UUID := gen_random_uuid();
  route_one UUID := gen_random_uuid();
  route_two UUID := gen_random_uuid();
  route_b UUID := gen_random_uuid();
  route_loader_assigned UUID := gen_random_uuid();
  route_rider UUID := gen_random_uuid();
  route_completed UUID := gen_random_uuid();
  route_canceled UUID := gen_random_uuid();
  ship_reassigned UUID := gen_random_uuid();
  ship_completed UUID := gen_random_uuid();
  ship_canceled UUID := gen_random_uuid();
  ship_closed_stop UUID := gen_random_uuid();
  ship_one UUID := gen_random_uuid();
  ship_two UUID := gen_random_uuid();
  ship_unrouted UUID := gen_random_uuid();
  ship_b UUID := gen_random_uuid();
  box_two UUID := gen_random_uuid();
  box_shadow UUID := gen_random_uuid();
  hold_shadow_box UUID := gen_random_uuid();
  hold_ambiguous UUID := gen_random_uuid();
  hold_reassigned UUID := gen_random_uuid();
  hold_one UUID := gen_random_uuid();
  hold_two UUID := gen_random_uuid();
  hold_unrouted UUID := gen_random_uuid();
  hold_b UUID := gen_random_uuid();
  v_prefix TEXT := 'PGTSCOPE' || upper(left(replace(gen_random_uuid()::text, '-', ''), 8));
  warehouse_role_a UUID;
  warehouse_role_b UUID;
  driver_role UUID;
  driver_without_screen_role UUID;
  padded_loader_alias UUID;
  padded_driver_key UUID;
  rider_role UUID;
  loader_split_role UUID;
  dispatcher_role UUID;
  supervisor_role UUID;
  closeout RECORD;
  closeout_shipment UUID;
  closeout_stop UUID;
  v_keys TEXT[];
  v_sortation JSONB;
  v_queue UUID[];
  v_all_parcels TEXT[];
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
    (client_shadow, org_a, 'Fixture client shadow', 'pgt-rscope-' || client_shadow, 'active'),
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
    (rider, org_a, 'Rider'),
    (loader_split, org_a, 'Loader Split'),
    (dispatcher, org_a, 'Dispatcher')
  ) actor(id, org, full_name);

  -- Loaders: the warehouse operator template (tasks.read, shipments.read,
  -- hold.read, route_execution_manifest.read) with one branch membership each.
  SELECT role_id INTO STRICT warehouse_role_a
  FROM public.provision_rbac_roles_from_templates_v1(org_a, ARRAY['warehouse_operator'], loader_one);
  SELECT role_id INTO STRICT warehouse_role_b
  FROM public.provision_rbac_roles_from_templates_v1(org_b, ARRAY['warehouse_operator'], loader_b);

  -- The second driver holds the persona, with screen permissions granted
  -- through a dispatcher assignment only.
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

  INSERT INTO public.rbac_roles (organization_id, key, name, metadata)
  VALUES (org_a, 'pgt_driver_without_screen', 'Driver without screen permissions', '{"mobile_v2_role":"driver"}')
  RETURNING id INTO driver_without_screen_role;
  -- Neither stored value is a selectable mobile persona. Give the padded
  -- key screen permissions so a mistaken match would also widen driver access.
  INSERT INTO public.rbac_roles (organization_id, key, name, metadata)
  VALUES (org_a, 'pgt_padded_loader', 'Padded loader alias', '{"mobile_v2_role":" loader "}')
  RETURNING id INTO padded_loader_alias;
  INSERT INTO public.rbac_roles (organization_id, key, name, metadata)
  VALUES (org_a, ' driver ', 'Padded driver key', '{"mobile_v2_role":""}')
  RETURNING id INTO padded_driver_key;
  INSERT INTO public.rbac_roles (organization_id, key, name)
  VALUES (org_a, 'rider', 'Rider')
  RETURNING id INTO rider_role;
  INSERT INTO public.rbac_roles (organization_id, key, name, metadata)
  VALUES (org_a, 'pgt_loader_split', 'Loader with split permissions', '{"mobile_v2_role":"loader"}')
  RETURNING id INTO loader_split_role;
  INSERT INTO public.rbac_roles (organization_id, key, name)
  VALUES (org_a, 'dispatcher', 'Dispatcher')
  RETURNING id INTO dispatcher_role;
  INSERT INTO public.rbac_roles (organization_id, key, name)
  VALUES (org_a, 'supervisor', 'Supervisor')
  RETURNING id INTO supervisor_role;

  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  SELECT org_a, grant_row.role_id, permission.id
  FROM (VALUES
    (rider_role, 'shipments.read'),
    (rider_role, 'hold.read'),
    (padded_driver_key, 'hold.read'),
    (padded_driver_key, 'shipments.read'),
    (supervisor_role, 'hold.read'),
    (supervisor_role, 'shipments.read'),
    (supervisor_role, 'tasks.read'),
    (dispatcher_role, 'tasks.read'),
    (dispatcher_role, 'hold.read'),
    (dispatcher_role, 'shipments.read'),
    (dispatcher_role, 'route_execution_manifest.read'),
    (loader_split_role, 'hold.read'),
    (loader_split_role, 'shipments.read')
  ) grant_row(role_id, permission_key)
  JOIN public.lookup_values permission
    ON permission.organization_id IS NULL AND permission.value = grant_row.permission_key
  JOIN public.lookup_definitions definition
    ON definition.id = permission.lookup_definition_id AND definition.category = 'rbac_permission';

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id) VALUES
    (org_a, loader_one, warehouse_role_a),
    (org_a, loader_one, dispatcher_role),
    (org_a, loader_one, padded_driver_key),
    (org_a, loader_two, warehouse_role_a),
    (org_a, loader_none, warehouse_role_a),
    (org_b, loader_b, warehouse_role_b),
    (org_a, driver_one, driver_role),
    (org_a, driver_one, dispatcher_role),
    (org_a, driver_one, padded_loader_alias),
    (org_a, driver_two, driver_without_screen_role),
    (org_a, driver_two, padded_driver_key),
    (org_a, driver_two, dispatcher_role),
    (org_a, rider, rider_role),
    (org_a, loader_split, loader_split_role),
    (org_a, loader_split, dispatcher_role),
    (org_a, dispatcher, dispatcher_role),
    (org_a, dispatcher, supervisor_role);
  INSERT INTO public.branch_memberships (branch_id, user_id, role_key, effective_from, effective_to) VALUES
    (warehouse_one, loader_one, 'warehouse_operator', now(), NULL),
    (warehouse_two, loader_two, 'warehouse_operator', now(), NULL),
    (warehouse_one, loader_split, 'dispatcher', now(), NULL),
    (warehouse_b, loader_b, 'warehouse_operator', now(), NULL);
  INSERT INTO public.mobile_v2_active_role (user_id, organization_id, role_key) VALUES
    (driver_two, org_a, 'driver'),
    (loader_two, org_a, 'loader'),
    (loader_none, org_a, 'loader'),
    (loader_b, org_b, 'loader'),
    (rider, org_a, 'rider'),
    (loader_split, org_a, 'loader'),
    (dispatcher, org_a, 'dispatcher');

  -- ship_one: route at warehouse one driven by driver_one; ship_two: route at
  -- warehouse two driven by driver_two; ship_unrouted: on no route; ship_b:
  -- the other tenant's route.
  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status) VALUES
    (ship_one, org_a, client_a, v_prefix || 'A1', 'delivery', 'pending'),
    (ship_two, org_a, client_a, v_prefix || 'A2', 'delivery', 'pending'),
    (ship_unrouted, org_a, client_a, v_prefix || 'A3', 'delivery', 'pending'),
    (ship_two, org_a, client_shadow, v_prefix || 'SHADOW', 'delivery', 'pending'),
    (ship_reassigned, org_a, client_a, v_prefix || 'MOVED', 'delivery', 'pending'),
    (ship_completed, org_a, client_a, v_prefix || 'COMPLETE', 'delivery', 'pending'),
    (ship_canceled, org_a, client_a, v_prefix || 'CANCELED', 'delivery', 'pending'),
    (ship_closed_stop, org_a, client_a, v_prefix || 'CLOSEDSTOP', 'delivery', 'pending'),
    (ship_b, org_b, client_b, v_prefix || 'B1', 'delivery', 'pending');
  INSERT INTO public.shipment_boxes (id, organization_id, client_id, shipment_id, box_number, barcode)
  VALUES
    (box_two, org_a, client_a, ship_two, 1, v_prefix || 'A2:1'),
    (box_shadow, org_a, client_shadow, ship_two, 2, v_prefix || 'SHADOW:2');
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date) VALUES
    (route_one, org_a, warehouse_one, driver_one, 'planned', CURRENT_DATE),
    (route_two, org_a, warehouse_two, driver_two, 'planned', CURRENT_DATE),
    (route_rider, org_a, warehouse_two, rider, 'planned', CURRENT_DATE),
    (route_completed, org_a, warehouse_one, driver_one, 'completed', CURRENT_DATE),
    (route_canceled, org_a, warehouse_one, driver_one, 'canceled', CURRENT_DATE),
    (route_b, org_b, warehouse_b, NULL, 'planned', CURRENT_DATE);
  INSERT INTO public.route_stops (organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order) VALUES
    (org_a, route_one, client_a, ship_one, 'delivery', 1),
    (org_a, route_two, client_a, ship_two, 'delivery', 1),
    (org_b, route_b, client_b, ship_b, 'delivery', 1);

  -- The old route still exists after a newer route takes over the shipment.
  INSERT INTO public.route_stops (organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order, created_at) VALUES
    (org_a, route_one, client_a, ship_reassigned, 'delivery', 2, now() - interval '2 days'),
    (org_a, route_rider, client_a, ship_reassigned, 'delivery', 1, now()),
    (org_a, route_completed, client_a, ship_completed, 'delivery', 1, now()),
    (org_a, route_canceled, client_a, ship_canceled, 'delivery', 1, now()),
    (org_a, route_one, client_a, ship_closed_stop, 'delivery', 3, now());
  UPDATE public.route_stops SET metadata = '{"status":"Done"}'
  WHERE route_run_id = route_one AND shipment_id = ship_closed_stop;

  -- Holds: on a shipment (one), on a box (two), on an unrouted shipment, and
  -- in the other tenant.
  INSERT INTO public.shipment_holds (id, organization_id, parcel_id, reported_by_user_id, severity_id, status, note) VALUES
    (hold_one, org_a, ship_one, loader_one, 'crushed', 'open', 'Synthetic hold one'),
    (hold_two, org_a, box_two, loader_two, 'crushed', 'open', 'Synthetic hold two'),
    (hold_unrouted, org_a, ship_unrouted, loader_none, 'crushed', 'open', 'Synthetic unrouted hold'),
    (hold_shadow_box, org_a, box_shadow, loader_two, 'crushed', 'open', 'Synthetic shadow box hold'),
    (hold_ambiguous, org_a, ship_two, loader_two, 'crushed', 'open', 'Synthetic ambiguous parcel hold'),
    (hold_reassigned, org_a, ship_reassigned, loader_one, 'crushed', 'open', 'Synthetic older hold'),
    (hold_b, org_b, ship_b, loader_b, 'crushed', 'open', 'Synthetic hold B');

  UPDATE public.shipment_holds SET created_at = now() - interval '3 days' WHERE id = hold_reassigned;
  UPDATE public.route_stops SET metadata = '{"status":"held"}'
  WHERE route_run_id = route_one AND shipment_id = ship_one;

  -- Console closeout records each completed stop independently of its run.
  -- Keep the other stop's open hold in the queue throughout.
  FOR closeout IN SELECT * FROM (VALUES
    (4, 'CONSOLEFULL', 'full'),
    (5, 'CONSOLEPARTIAL', 'partial'),
    (6, 'CONSOLEFAILED', NULL)
  ) AS cases(sequence_order, suffix, completion_kind)
  LOOP
    closeout_shipment := gen_random_uuid();
    INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status)
    VALUES (closeout_shipment, org_a, client_a, v_prefix || closeout.suffix, 'delivery', 'out_for_delivery');
    INSERT INTO public.route_stops (organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order, metadata)
    VALUES (org_a, route_one, client_a, closeout_shipment, 'delivery', closeout.sequence_order,
      CASE WHEN closeout.completion_kind IS NULL THEN '{}'::jsonb
        ELSE jsonb_build_object('delivery_completion',
          jsonb_build_object('completion_kind', closeout.completion_kind, 'completed_at', now())) END)
    RETURNING id INTO closeout_stop;
    IF closeout.completion_kind IS NULL THEN
      INSERT INTO public.shipment_actions (organization_id, client_id, shipment_id, action_type, action_category,
        canonical_status, action_data, timestamp)
      VALUES (org_a, client_a, closeout_shipment, 'exception', 'exception', 'delivery_failed',
        jsonb_build_object('route_stop_id', closeout_stop, 'outcome_reason', 'access_restricted'), now());
    END IF;
    INSERT INTO public.shipment_holds (organization_id, parcel_id, reported_by_user_id, severity_id, status, note)
    VALUES (org_a, closeout_shipment, loader_one, 'crushed', 'open', 'Synthetic closeout hold');
  END LOOP;

  SELECT array_agg(h.id ORDER BY h.id::text) INTO v_queue
  FROM public.shipment_holds h WHERE h.organization_id = org_a;

  -- Inductions, each with the warehouse it was scanned at. A3 has none.
  INSERT INTO public.fieldops_v2_inductions (organization_id, client_id, shipment_id, bay, tracking_number, inducted_by_user_id, branch_id) VALUES
    (org_a, client_a, ship_one, 'B1', v_prefix || 'A1', NULL, warehouse_one),
    (org_a, client_a, ship_two, 'B2', v_prefix || 'A2', NULL, warehouse_two),
    (org_a, client_a, ship_unrouted, 'B3', v_prefix || 'A3', loader_none, NULL),
    (org_a, client_shadow, ship_two, 'B4', v_prefix || 'SHADOW', NULL, warehouse_two),
    (org_a, client_a, ship_unrouted, 'B5', v_prefix || 'SPLIT', loader_split, warehouse_one),
    (org_a, client_a, ship_reassigned, 'B6', v_prefix || 'MOVED', NULL, warehouse_two),
    (org_a, client_a, ship_completed, 'B7', v_prefix || 'COMPLETE', NULL, warehouse_one),
    (org_a, client_a, ship_canceled, 'B8', v_prefix || 'CANCELED', NULL, warehouse_one),
    (org_b, client_b, ship_b, 'B9', v_prefix || 'B1', NULL, warehouse_b);

  SELECT array_agg(i.tracking_number ORDER BY i.tracking_number) INTO v_all_parcels
  FROM public.fieldops_v2_inductions i WHERE i.organization_id = org_a;

  PERFORM pg_temp.act_as(loader_one, org_a);
  INSERT INTO public.mobile_v2_active_role (user_id, organization_id, role_key) VALUES (loader_one, org_a, 'loader');
  RETURN NEXT is(public.fieldops_read_role_ids_v1(org_a, 'loader', ARRAY['tasks.read']), ARRAY[warehouse_role_a],
    'an active loader assignment supplies the screen role');
  RETURN NEXT is(public.fieldops_route_read_role_v1('loader', org_a, 'tasks'), 'loader',
    'an active loader can open the task route');
  RETURN NEXT is(ARRAY(SELECT public.warehouse_manifest_branch_ids_v1('route_execution_manifest.read')),
    ARRAY[warehouse_one], 'the loader sees exactly the assigned warehouse');
  UPDATE public.rbac_user_role_assignments SET effective_from = now() - interval '1 hour', effective_to = now()
  WHERE user_id = loader_one AND role_id = warehouse_role_a;
  RETURN NEXT ok(public.user_has_permission_v1('tasks.read', org_a), 'dispatcher still grants tasks.read');
  RETURN NEXT throws_ok(format('SELECT public.fieldops_read_role_ids_v1(%L, ''loader'', ARRAY[''tasks.read''])', org_a),
    '42501', NULL, 'the saved loader cannot borrow the dispatcher permission after expiry');
  RETURN NEXT throws_ok(format('SELECT public.fieldops_route_read_role_v1(''loader'', %L, ''tasks'')', org_a),
    '42501', NULL, 'the saved loader cannot open routes after expiry');
  RETURN NEXT is(ARRAY(SELECT public.warehouse_manifest_branch_ids_v1('route_execution_manifest.read')),
    ARRAY[]::uuid[], 'dispatcher cannot borrow the expired warehouse membership');
  UPDATE public.rbac_user_role_assignments SET effective_from = now(), effective_to = NULL
  WHERE user_id = loader_one AND role_id = warehouse_role_a;
  DELETE FROM public.mobile_v2_active_role WHERE user_id = loader_one;

  EXECUTE 'SET LOCAL ROLE authenticated';

  -- Hold queue.
  PERFORM pg_temp.act_as(loader_one, org_a);
  RETURN NEXT is(api.auth_get_active_role_v1() - ARRAY['organization_id', 'switched_at'],
    '{"active_role":null,"assigned_roles":["loader"]}'::jsonb,
    'active role: dispatcher and a padded driver key leave only loader on first use');
  RETURN NEXT throws_ok('SELECT api.auth_set_active_role_v1(''driver'')', '42501', NULL,
    'active role: a padded driver key does not allow selecting driver');
  RETURN NEXT is(pg_temp.hold_ids('loader'), v_queue,
    'hold: a loader with hold.read sees the open queue of the tenant');
  SELECT array_agg(k ORDER BY k) INTO v_keys
  FROM jsonb_object_keys(api.resolve_fieldops_hold_v1('loader', '{}'::jsonb)->0) k;
  RETURN NEXT is(v_keys, ARRAY['atMs', 'can_decide', 'decision_log_id', 'hold_id', 'id', 'note', 'parcel', 'parcel_id',
      'photo_storage_path', 'reason', 'severity_id', 'state', 'status', 'submitted_at'],
    'hold: each row keeps the published fields and adds can_decide');
  PERFORM pg_temp.act_as(loader_two, org_a);
  RETURN NEXT is(pg_temp.hold_ids('loader'), v_queue,
    'hold: a loader at another warehouse sees the same queue');
  PERFORM pg_temp.act_as(loader_none, org_a);
  RETURN NEXT is(pg_temp.hold_ids('loader'), v_queue,
    'hold: a loader with no warehouse sees the same queue');
  PERFORM pg_temp.act_as(driver_one, org_a);
  RETURN NEXT is(api.auth_get_active_role_v1() - ARRAY['organization_id', 'switched_at'],
    '{"active_role":null,"assigned_roles":["driver"]}'::jsonb,
    'active role: dispatcher and a padded loader alias leave only driver on first use');
  RETURN NEXT throws_ok('SELECT api.auth_set_active_role_v1(''loader'')', '42501', NULL,
    'active role: a padded loader alias does not allow selecting loader');
  RETURN NEXT is(pg_temp.hold_ids('driver'), v_queue,
    'hold: a driver with hold.read sees the same queue');
  RETURN NEXT is(pg_temp.hold_ids('loader'), v_queue,
    'hold: naming another role changes nothing, because hold.read decides');
  PERFORM pg_temp.act_as(driver_two, org_a);
  RETURN NEXT is(pg_temp.hold_ids('driver'), v_queue,
    'hold: hold.read from any assigned role opens the queue');
  PERFORM pg_temp.act_as(dispatcher, org_a);
  RETURN NEXT is(pg_temp.hold_ids('dispatcher'), v_queue,
    'hold: a dispatcher with hold.read sees the same queue');
  PERFORM pg_temp.act_as(loader_b, org_b);
  RETURN NEXT is(pg_temp.hold_ids('loader'), ARRAY[hold_b],
    'hold: another tenant loader sees only their own tenant hold');

  -- Lookup.
  PERFORM pg_temp.act_as(loader_one, org_a);
  RETURN NEXT is(pg_temp.lookup_ids('loader', v_prefix), ARRAY[ship_one],
    'lookup: loader finds only shipments on routes at their own warehouse');
  PERFORM pg_temp.act_as(loader_two, org_a);
  RETURN NEXT is(pg_temp.lookup_ids('loader', v_prefix), (SELECT array_agg(id ORDER BY id::text) FROM unnest(ARRAY[ship_two, ship_reassigned]) id),
    'lookup: current warehouse finds its shipments by full client and shipment key');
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
    'lookup: neither dispatcher nor a padded driver key grants the selected driver access');
  PERFORM pg_temp.act_as(dispatcher, org_a);
  RETURN NEXT is(pg_temp.lookup_ids('dispatcher', v_prefix), ARRAY[]::UUID[],
    'lookup: dispatcher finds nothing');
  PERFORM pg_temp.act_as(loader_b, org_b);
  RETURN NEXT is(pg_temp.lookup_ids('loader', v_prefix), ARRAY[ship_b],
    'lookup: another tenant loader finds only their own tenant shipment');

  -- Sortation.
  PERFORM pg_temp.act_as(loader_one, org_a);
  v_sortation := api.resolve_fieldops_sortation_v1('loader', '{}'::jsonb);
  RETURN NEXT is(pg_temp.sortation_parcels(v_sortation),
    ARRAY[v_prefix || 'A1', v_prefix || 'A3', v_prefix || 'CANCELED', v_prefix || 'COMPLETE', v_prefix || 'SPLIT'],
    'sortation: a loader sees parcels scanned at their warehouse or at no recorded one');
  RETURN NEXT ok(v_sortation->'bays' @> '[{"id":"B1","count":1}]'::jsonb
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_sortation->'bays') bay WHERE bay->>'id' IN ('B2', 'B4', 'B6', 'B9'))
      AND (v_sortation->>'inducted')::int = 5,
    'sortation: bay counts and throughput use the same scoped inductions');
  PERFORM pg_temp.act_as(loader_two, org_a);
  RETURN NEXT is(pg_temp.sortation_parcels(public.resolve_fieldops_sortation_v1('loader', '{}'::jsonb)),
    ARRAY[v_prefix || 'A2', v_prefix || 'A3', v_prefix || 'MOVED', v_prefix || 'SHADOW'],
    'sortation: another warehouse sees its own scans');
  PERFORM pg_temp.act_as(loader_none, org_a);
  RETURN NEXT is(pg_temp.sortation_parcels(public.resolve_fieldops_sortation_v1('loader', '{}'::jsonb)),
    ARRAY[v_prefix || 'A3'],
    'sortation: a loader with no warehouse sees only parcels with no recorded one');
  PERFORM pg_temp.act_as(driver_one, org_a);
  RETURN NEXT is(pg_temp.sortation_parcels(public.resolve_fieldops_sortation_v1('driver', '{}'::jsonb)), v_all_parcels,
    'sortation: another role with tasks.read reads the tenant');
  RETURN NEXT throws_ok('SELECT public.resolve_fieldops_sortation_v1(''loader'', ''{}''::jsonb)', '42501', NULL,
    'sortation: driver cannot claim the loader role');
  PERFORM pg_temp.act_as(dispatcher, org_a);
  RETURN NEXT is(pg_temp.sortation_parcels(public.resolve_fieldops_sortation_v1('dispatcher', '{}'::jsonb)), v_all_parcels,
    'sortation: a dispatcher with tasks.read reads the tenant');
  PERFORM pg_temp.act_as(loader_b, org_b);
  RETURN NEXT is(pg_temp.sortation_parcels(public.resolve_fieldops_sortation_v1('loader', '{}'::jsonb)),
    ARRAY[v_prefix || 'B1'],
    'sortation: another tenant loader sees only their own tenant inductions');

  PERFORM pg_temp.act_as(dispatcher, org_a);
  PERFORM api.auth_set_active_role_v1('supervisor');
  RETURN NEXT ok(
    pg_temp.hold_ids('supervisor') = v_queue
    AND pg_temp.lookup_ids('supervisor', v_prefix) = ARRAY[]::UUID[]
    AND pg_temp.sortation_parcels(public.resolve_fieldops_sortation_v1('supervisor', '{}')) = v_all_parcels,
    'hold, lookup and sortation: a supervisor reads the queue and the bays but finds no lookup records');

  -- Compound shipment identity, current assignments and inactive personas.
  PERFORM pg_temp.act_as(loader_two, org_a);
  RETURN NEXT is(pg_temp.lookup_ids('loader', v_prefix || 'SHADOW'), ARRAY[]::UUID[],
    'lookup: a same-tenant route stop cannot authorize another client shipment with the same ID');
  RETURN NEXT ok(pg_temp.hold_ids('loader') @> ARRAY[hold_shadow_box, hold_ambiguous] AND NOT hold_b = ANY(pg_temp.hold_ids('loader')),
    'hold: a parcel id shared by two clients stays in the queue, another tenant hold does not');
  RETURN NEXT ok(NOT (v_prefix || 'A1' = ANY(pg_temp.sortation_parcels(
    public.resolve_fieldops_sortation_v1('loader', '{}')))),
    'sortation: a loader does not see parcels scanned at another warehouse');
  PERFORM pg_temp.act_as(loader_one, org_a);
  RETURN NEXT is(pg_temp.lookup_ids('loader', v_prefix || 'MOVED'), ARRAY[]::UUID[],
    'lookup: the former warehouse cannot find a reassigned shipment');
  RETURN NEXT is(pg_temp.lookup_ids('loader', '%'), ARRAY[]::UUID[],
    'lookup: wildcard characters are matched literally instead of returning arbitrary shipments');
  RETURN NEXT ok(hold_reassigned = ANY(pg_temp.hold_ids('loader')),
    'hold: a reassigned parcel stays in the queue');
  RETURN NEXT ok(NOT (pg_temp.sortation_parcels(public.resolve_fieldops_sortation_v1('loader', '{}'))
      && ARRAY[v_prefix || 'A2', v_prefix || 'MOVED', v_prefix || 'SHADOW']),
    'sortation: a route does not open parcels scanned at another warehouse');
  PERFORM pg_temp.act_as(driver_one, org_a);
  RETURN NEXT is(pg_temp.lookup_ids('driver', v_prefix || 'MOVED'), ARRAY[]::UUID[],
    'lookup: the former driver cannot find a shipment after reassignment');
  RETURN NEXT is(pg_temp.lookup_ids('driver', v_prefix || 'COMPLETE'), ARRAY[]::UUID[],
    'lookup: a completed route does not authorize recipient lookup');
  RETURN NEXT is(pg_temp.lookup_ids('driver', v_prefix || 'CANCELED'), ARRAY[]::UUID[],
    'lookup: a canceled route does not authorize recipient lookup');
  RETURN NEXT is(pg_temp.lookup_ids('driver', v_prefix || 'CLOSEDSTOP'), ARRAY[]::UUID[],
    'lookup: a completed stop on an active route does not authorize recipient lookup');
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.route_runs SET status = 'in_progress', started_at = now() WHERE id = route_one;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(pg_temp.lookup_ids('driver', v_prefix || 'CONSOLEFULL'), ARRAY[]::UUID[],
    'lookup: Console full completion closes a stop on an in-progress route');
  RETURN NEXT is(pg_temp.lookup_ids('driver', v_prefix || 'CONSOLEPARTIAL'), ARRAY[]::UUID[],
    'lookup: Console partial completion closes a stop on an in-progress route');
  RETURN NEXT is(pg_temp.lookup_ids('driver', v_prefix || 'CONSOLEFAILED'), ARRAY[]::UUID[],
    'lookup: the canonical failure action closes a stop on an in-progress route');
  RETURN NEXT is(pg_temp.hold_ids('driver'), v_queue,
    'hold: starting a route and closing stops leaves the open queue as it was');
  PERFORM pg_temp.act_as(rider, org_a);
  RETURN NEXT is(pg_temp.lookup_ids('rider', v_prefix), ARRAY[ship_reassigned],
    'lookup: the assigned rider sees only the current shipment');
  RETURN NEXT is(pg_temp.hold_ids('rider'), v_queue,
    'hold: a rider with hold.read sees the same queue');
  RETURN NEXT ok(pg_temp.is_empty_sortation(public.resolve_fieldops_sortation_v1('rider', '{}')),
    'sortation: the rider persona has no Sortation access');
  RETURN NEXT is(pg_temp.hold_ids('driver'), v_queue,
    'hold: naming the driver role changes nothing for a rider');

  PERFORM pg_temp.act_as(loader_split, org_a);
  RETURN NEXT is(pg_temp.hold_ids('loader'), v_queue,
    'hold: the queue needs neither tasks.read nor a warehouse permission');
  RETURN NEXT is(pg_temp.lookup_ids('loader', v_prefix), ARRAY[]::UUID[],
    'lookup: a loader cannot borrow tasks or warehouse permissions from a dispatcher role');
  RETURN NEXT is(pg_temp.sortation_parcels(public.resolve_fieldops_sortation_v1('loader', '{}')), ARRAY[v_prefix || 'A3'],
    'sortation: a dispatcher membership does not open the warehouse to a loader');

  EXECUTE 'SET LOCAL ROLE postgres';
  INSERT INTO public.route_runs (id, organization_id, driver_user_id, status, planned_date)
  VALUES (route_loader_assigned, org_a, loader_none, 'planned', CURRENT_DATE);
  INSERT INTO public.route_stops (organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order)
  VALUES (org_a, route_loader_assigned, client_a, ship_unrouted, 'delivery', 1);
  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  SELECT org_a, loader_split_role, permission.id
  FROM public.lookup_values permission
  JOIN public.lookup_definitions definition
    ON definition.id = permission.lookup_definition_id AND definition.category = 'rbac_permission'
  WHERE permission.organization_id IS NULL AND permission.value = 'tasks.read';
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  VALUES (org_a, driver_one, warehouse_role_a);
  EXECUTE 'SET LOCAL ROLE authenticated';

  PERFORM pg_temp.act_as(loader_none, org_a);
  RETURN NEXT throws_ok(format('SELECT pg_temp.lookup_ids(%L, %L)', 'driver', v_prefix), '42501', NULL,
    'lookup: a loader with shipments.read and a route assignment cannot claim driver');
  RETURN NEXT is(pg_temp.hold_ids('driver'), v_queue,
    'hold: a route assignment changes nothing for a loader');
  PERFORM pg_temp.act_as(loader_split, org_a);
  RETURN NEXT is(pg_temp.hold_ids('loader'), v_queue,
    'hold: another role warehouse membership changes nothing');
  RETURN NEXT is(pg_temp.lookup_ids('loader', v_prefix), ARRAY[]::UUID[],
    'lookup: an authorized loader cannot borrow another role warehouse membership');
  RETURN NEXT is(pg_temp.sortation_parcels(public.resolve_fieldops_sortation_v1('loader', '{}')),
    ARRAY[v_prefix || 'A3'],
    'sortation: tasks.read on the loader role does not borrow another role warehouse membership');

  PERFORM pg_temp.act_as(driver_one, org_a);
  RETURN NEXT is(ARRAY(
    SELECT role_key FROM jsonb_array_elements_text(api.auth_get_active_role_v1()->'assigned_roles') AS roles(role_key)
    ORDER BY role_key
  ), ARRAY['driver', 'loader'], 'active role: a valid second assignment offers both mobile roles');
  RETURN NEXT is(pg_temp.hold_ids('driver'), v_queue,
    'hold: several mobile roles need no saved selection');
  RETURN NEXT throws_ok(format('SELECT pg_temp.lookup_ids(%L, %L)', 'driver', v_prefix), '42501', NULL,
    'lookup: a first-use account with multiple mobile roles needs a saved selection');
  RETURN NEXT throws_ok('SELECT api.resolve_fieldops_sortation_v1(''loader'', ''{}'')', '42501', NULL,
    'sortation: multiple mobile roles require a saved selection');
  RETURN NEXT is(api.auth_set_active_role_v1('loader')->>'active_role', 'loader',
    'active role: a valid loader assignment permits explicit selection');
  RETURN NEXT is(pg_temp.sortation_parcels(api.resolve_fieldops_sortation_v1('loader', '{}')), ARRAY[v_prefix || 'A3'],
    'sortation: selecting loader does not confer warehouse membership or driver route access');
  RETURN NEXT throws_ok(format('SELECT pg_temp.lookup_ids(%L, %L)', 'driver', v_prefix), '42501', NULL,
    'lookup: a held driver persona stops authorizing reads after switching to loader');
  RETURN NEXT is(pg_temp.hold_ids('driver'), v_queue,
    'hold: switching role leaves the queue as it was');
  PERFORM api.auth_set_active_role_v1('driver');
  RETURN NEXT throws_ok('SELECT public.resolve_fieldops_sortation_v1(''loader'', ''{}'')', '42501', NULL,
    'sortation: a held loader persona stops authorizing reads after switching to driver');
  RETURN NEXT is(pg_temp.lookup_ids('driver', v_prefix), ARRAY[ship_one],
    'lookup: switching back to driver restores the current assignment');

  -- Mid-execution reassignment moves the existing stop to the target run.
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.route_stops SET route_run_id = route_rider, sequence_order = 2
  WHERE route_run_id = route_one AND shipment_id = ship_one;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(pg_temp.lookup_ids('driver', v_prefix), ARRAY[]::UUID[],
    'lookup: source driver loses access when the existing stop moves');
  RETURN NEXT is(pg_temp.hold_ids('driver'), v_queue,
    'hold: moving a stop leaves the queue as it was');
  PERFORM pg_temp.act_as(rider, org_a);
  RETURN NEXT is(pg_temp.lookup_ids('rider', v_prefix || 'A1'), ARRAY[ship_one],
    'lookup: target rider sees the stop moved to their active route');

  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.rbac_user_role_assignments SET revoked_at = now()
  WHERE user_id = driver_one AND role_id = driver_role;
  INSERT INTO public.route_run_assignments (organization_id, route_run_id, assignment_mode, assignment_status, driver_user_id,
    responded_by_user_id, refusal_reason)
  VALUES (org_a, route_rider, 'internal_driver', 'refused', rider, rider, 'Synthetic refusal');
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.act_as(rider, org_a);
  RETURN NEXT is(pg_temp.lookup_ids('rider', v_prefix), ARRAY[]::UUID[],
    'lookup: a refused route does not authorize the rider even while the route retains their ID');
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.rbac_roles SET is_active = FALSE WHERE id = rider_role;
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.act_as(driver_one, org_a);
  RETURN NEXT throws_ok(format('SELECT pg_temp.lookup_ids(%L, %L)', 'driver', v_prefix), '42501', NULL,
    'lookup: a revoked driver assignment cannot use its saved selection');
  PERFORM pg_temp.act_as(rider, org_a);
  RETURN NEXT throws_ok(format('SELECT pg_temp.lookup_ids(%L, %L)', 'rider', v_prefix), '42501', NULL,
    'lookup: an inactive rider persona cannot use its saved selection');

  -- Cross-tenant JWT organization_id mismatch and non-tenant scope are refused.
  PERFORM pg_temp.act_as(loader_one, org_b);
  RETURN NEXT throws_ok('SELECT pg_temp.hold_ids(''loader'')', '42501', NULL,
    'hold: mismatched JWT organization_id claim is refused');
  RETURN NEXT throws_ok(format('SELECT pg_temp.lookup_ids(%L, %L)', 'loader', v_prefix), '42501', NULL,
    'lookup: mismatched JWT organization_id claim is refused');
  RETURN NEXT throws_ok('SELECT public.resolve_fieldops_sortation_v1(''loader'', ''{}''::jsonb)', '42501', NULL,
    'sortation: mismatched JWT organization_id claim is refused');

  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.users SET access_scope_type = 'client', access_scope_id = client_a WHERE id = loader_one;
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM pg_temp.act_as(loader_one, org_a);
  RETURN NEXT ok(
    cardinality(pg_temp.hold_ids('loader')) > 0
    AND NOT pg_temp.hold_ids('loader') && ARRAY[hold_two, hold_unrouted, hold_shadow_box, hold_ambiguous],
    'hold: a user outside tenant scope sees only the holds they reported');
  RETURN NEXT throws_ok(format('SELECT pg_temp.lookup_ids(%L, %L)', 'loader', v_prefix), '42501', NULL,
    'lookup: non-tenant user scope is refused');
  RETURN NEXT throws_ok('SELECT public.resolve_fieldops_sortation_v1(''loader'', ''{}''::jsonb)', '42501', NULL,
    'sortation: non-tenant user scope is refused');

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
