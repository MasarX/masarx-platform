-- FieldOps unload and receive scans: right role, wrong role, other tenant,
-- other hub, replay, undo, parcels that arrive in part, and finishing.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;

SELECT plan(67);

CREATE FUNCTION pg_temp.act_as(p_user UUID, p_org UUID, p_role TEXT DEFAULT 'authenticated')
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.role', p_role, true);
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', p_role,
    'organization_id', p_org, 'access_scope_type', 'tenant')::text, true);
END;
$$;

-- One phone per person, with an id made from theirs.
CREATE FUNCTION pg_temp.device(p_user UUID DEFAULT auth.uid())
RETURNS UUID
LANGUAGE sql
AS $$ SELECT md5(p_user::text)::uuid; $$;

CREATE FUNCTION pg_temp.scan(p_type TEXT, p_source UUID, p_code TEXT, p_key UUID DEFAULT gen_random_uuid())
RETURNS JSONB
LANGUAGE sql
AS $$
  SELECT jsonb_build_object('source_type', p_type, 'source_id', p_source, 'barcode', p_code, 'idempotency_key', p_key,
                            'device_id', pg_temp.device(), 'metadata', jsonb_build_object('source', 'fieldops_mobile_v2_receiving'),
                            'captured_at', now() - INTERVAL '5 minutes');
$$;

-- A refusal's DETAIL, which the app turns into words.
CREATE FUNCTION pg_temp.refusal(p_sql TEXT)
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  v_detail TEXT;
BEGIN
  EXECUTE p_sql;
  RETURN 'accepted';
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
  RETURN COALESCE(NULLIF(v_detail, ''), SQLSTATE);
END;
$$;

CREATE FUNCTION pg_temp.test_fieldops_piece_receiving_v1()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  org_a UUID := gen_random_uuid();
  org_b UUID := gen_random_uuid();
  client_a UUID := gen_random_uuid();
  client_b UUID := gen_random_uuid();
  hub_one UUID := gen_random_uuid();
  hub_two UUID := gen_random_uuid();
  hub_b UUID := gen_random_uuid();
  ops UUID := gen_random_uuid();
  driver UUID := gen_random_uuid();
  loader_one UUID := gen_random_uuid();
  loader_mate UUID := gen_random_uuid();
  loader_two UUID := gen_random_uuid();
  loader_none UUID := gen_random_uuid();
  loader_b UUID := gen_random_uuid();
  ship_x UUID := gen_random_uuid();
  ship_y UUID := gen_random_uuid();
  ship_z UUID := gen_random_uuid();
  ship_b UUID := gen_random_uuid();
  trip UUID := gen_random_uuid();
  transfer UUID;
  empty_transfer UUID;
  run UUID;
  pack_task UUID;
  role_a UUID;
  role_b UUID;
  pre TEXT := 'RCV' || upper(left(replace(gen_random_uuid()::text, '-', ''), 8));
  key_1 UUID := gen_random_uuid();
  key_2 UUID := gen_random_uuid();
  key_3 UUID := gen_random_uuid();
  key_undo UUID := gen_random_uuid();
  v JSONB;
  w JSONB;
  v_actor RECORD;
  v_call TEXT;
  v_status TEXT;
BEGIN
  INSERT INTO public.organizations (id, name, slug, billing_status)
  SELECT id, 'Receiving fixture', 'pgt-rcv-' || id, 'active' FROM (VALUES (org_a), (org_b)) o(id);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (client_a, org_a, 'Fixture client', 'pgt-rcv-' || client_a, 'active'),
    (client_b, org_b, 'Outside client', 'pgt-rcv-' || client_b, 'active');
  INSERT INTO public.branches (id, organization_id, name, code, timezone) VALUES
    (hub_one, org_a, 'Hub one', 'pgt-' || left(hub_one::text, 8), 'UTC'),
    (hub_two, org_a, 'Hub two', 'pgt-' || left(hub_two::text, 8), 'UTC'),
    (hub_b, org_b, 'Hub outside', 'pgt-' || left(hub_b::text, 8), 'UTC');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, org, id || '@example.test', full_name, kind, 'active', 'tenant'
  FROM (VALUES
    (ops, org_a, 'Operations One', 'ops_admin'), (driver, org_a, 'Driver One', 'driver'),
    (loader_one, org_a, 'Loader One', 'driver'), (loader_mate, org_a, 'Loader Mate', 'driver'),
    (loader_two, org_a, 'Loader Two', 'driver'), (loader_none, org_a, 'Loader Unplaced', 'driver'),
    (loader_b, org_b, 'Loader Outside', 'driver')
  ) actor(id, org, full_name, kind);
  PERFORM public.provision_rbac_roles_from_templates_v1(org_a, ARRAY['driver', 'ops_admin'], ops);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT org_a, CASE r.key WHEN 'driver' THEN driver ELSE ops END, r.id
  FROM public.rbac_roles r WHERE r.organization_id = org_a AND r.key IN ('driver', 'ops_admin');
  SELECT role_id INTO STRICT role_a
  FROM public.provision_rbac_roles_from_templates_v1(org_a, ARRAY['warehouse_operator'], loader_one);
  SELECT role_id INTO STRICT role_b
  FROM public.provision_rbac_roles_from_templates_v1(org_b, ARRAY['warehouse_operator'], loader_b);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id) VALUES
    (org_a, loader_one, role_a), (org_a, loader_mate, role_a), (org_a, loader_two, role_a),
    (org_a, loader_none, role_a), (org_b, loader_b, role_b);
  INSERT INTO public.branch_memberships (branch_id, user_id, role_key, effective_from) VALUES
    (hub_one, loader_one, 'warehouse_operator', now()), (hub_one, loader_mate, 'warehouse_operator', now()),
    (hub_two, loader_two, 'warehouse_operator', now()), (hub_b, loader_b, 'warehouse_operator', now());
  INSERT INTO public.mobile_v2_active_role (user_id, organization_id, role_key) VALUES
    (driver, org_a, 'driver'), (loader_one, org_a, 'loader'), (loader_mate, org_a, 'loader'),
    (loader_two, org_a, 'loader'), (loader_none, org_a, 'loader'), (loader_b, org_b, 'loader');

  INSERT INTO public.user_devices (id, organization_id, user_id, device_platform, device_identifier_sha256)
  SELECT pg_temp.device(u.id), u.organization_id, u.id, 'android', encode(digest(u.id::text, 'sha256'), 'hex')
  FROM public.users u WHERE u.organization_id IN (org_a, org_b);

  -- X is one shipment of two parcels, Y one parcel, Z has no boxes and is on no manifest.
  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status, box_count) VALUES
    (ship_x, org_a, client_a, pre || 'X', 'delivery', 'in_transit', 2),
    (ship_y, org_a, client_a, pre || 'Y', 'delivery', 'in_transit', 1),
    (ship_z, org_a, client_a, pre || 'Z', 'delivery', 'in_transit', 1),
    (ship_b, org_b, client_b, pre || 'B', 'delivery', 'in_transit', 1);
  INSERT INTO public.shipment_boxes (organization_id, client_id, shipment_id, box_number, barcode) VALUES
    (org_a, client_a, ship_x, 1, pre || 'X:1'), (org_a, client_a, ship_x, 2, pre || 'X:2'),
    (org_a, client_a, ship_y, 1, pre || 'Y:1'), (org_b, client_b, ship_b, 1, pre || 'B:1');

  -- A transfer from hub two to hub one, dispatched the way Console does it.
  PERFORM pg_temp.act_as(ops, org_a, 'service_role');
  transfer := (public.create_warehouse_transfer_manifest_v1(jsonb_build_object(
    'organization_id', org_a, 'transfer_code', pre || '-T1', 'from_branch_id', hub_two, 'to_branch_id', hub_one,
    'shipment_ids', jsonb_build_array(ship_x, ship_y)))->>'transfer_id')::uuid;
  empty_transfer := (public.create_warehouse_transfer_manifest_v1(jsonb_build_object(
    'organization_id', org_a, 'transfer_code', pre || '-T2', 'from_branch_id', hub_two, 'to_branch_id', hub_one,
    'shipment_ids', jsonb_build_array(ship_z)))->>'transfer_id')::uuid;
  PERFORM pg_temp.act_as(ops, org_a);
  SET LOCAL ROLE authenticated;
  run := (api.ui_execute_warehouse_transfer_dispatch_v1(
    'warehouse_transfers.dispatch', 'warehouse_transfers', NULL, transfer::text, 1, '{}')->>'workflow_run_id')::uuid;
  SET LOCAL ROLE postgres;
  SELECT t.id INTO STRICT pack_task
    FROM public.tasks t JOIN public.task_types tt ON tt.id = t.task_type_id
   WHERE t.organization_id = org_a AND t.resource_id = transfer AND tt.key = 'warehouse_transfer_pack';
  SET LOCAL ROLE authenticated;
  PERFORM public.transition_task_v1(pack_task, 'completed', NULL, '{}', gen_random_uuid()::text);
  SET LOCAL ROLE postgres;
  PERFORM pg_temp.act_as(ops, org_a, 'service_role');
  FOR step IN 1..40 LOOP
    v := public.progress_workflow_run(run);
    EXIT WHEN v->>'status' IN ('pending', 'failed');
    IF v->>'status' = 'waiting' THEN
      UPDATE public.workflow_run_steps SET run_at = now() - INTERVAL '1 second'
       WHERE id = (SELECT id FROM public.workflow_run_steps
                    WHERE workflow_run_id = run AND step_status = 'pending' ORDER BY sequence_order LIMIT 1);
    END IF;
  END LOOP;

  -- A truck trip to hub one that is still waiting for its seal check.
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, metadata) VALUES
    (trip, org_a, hub_two, driver, 'in_progress', jsonb_build_object(
      'kind', 'trip', 'stage', 'arrived', 'dest_hub_id', upper('pgt-' || left(hub_one::text, 8)), 'origin_hub_name', 'Hub two'));
  INSERT INTO public.route_stops (organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order) VALUES
    (org_a, trip, client_a, ship_x, 'delivery', 1), (org_a, trip, client_a, ship_y, 'delivery', 2);

  SET LOCAL ROLE authenticated;

  -- A driver, a loader with no warehouse, another hub, another tenant and anon are refused.
  PERFORM pg_temp.act_as(loader_one, org_a);
  RETURN NEXT is(pg_temp.refusal(format('SELECT api.resolve_fieldops_receiving_detail_v1(''transfer'', %L)', transfer)),
    'accepted', 'a loader at the destination opens the transfer');
  RETURN NEXT is(pg_temp.refusal(format('SELECT api.receive_fieldops_piece_v1(%L)', pg_temp.scan('transfer', transfer, pre || 'X:1'))),
    'receiving_not_ready', 'a transfer that has not left cannot be received');
  PERFORM pg_temp.act_as(ops, org_a);
  PERFORM api.ui_execute_warehouse_transfer_checkpoint_v1('warehouse_transfers.scan_departure', 'warehouse_transfers',
    NULL, transfer::text, 1, jsonb_build_object('barcode', pre || '-T1', 'device_id', pg_temp.device()));

  FOR v_actor IN SELECT * FROM (VALUES
    ('driver', driver, org_a), ('operations user', ops, org_a), ('loader without a warehouse', loader_none, org_a),
    ('loader at another hub', loader_two, org_a), ('loader of another tenant', loader_b, org_b)
  ) actor(label, id, org) LOOP
    PERFORM pg_temp.act_as(v_actor.id, v_actor.org);
    FOREACH v_call IN ARRAY ARRAY[
      format('api.resolve_fieldops_receiving_detail_v1(''transfer'', %L)', transfer),
      format('api.receive_fieldops_piece_v1(%L)', pg_temp.scan('transfer', transfer, pre || 'X:1')),
      format('api.receive_fieldops_piece_v1(%L)', pg_temp.scan('trip', trip, pre || 'X:1')),
      format('api.finish_fieldops_receiving_v1(''transfer'', %L, 3, ''No parcels'', %L, %L)', transfer, pg_temp.device(), gen_random_uuid()),
      format('api.undo_fieldops_piece_receipt_v1(%L, %L)', key_1, gen_random_uuid())
    ] LOOP
      RETURN NEXT throws_ok('SELECT ' || v_call, '42501', NULL, v_actor.label || ' is refused: ' || split_part(v_call, '(', 1));
    END LOOP;
  END LOOP;
  PERFORM pg_temp.act_as(driver, org_a);
  RETURN NEXT throws_ok('SELECT api.resolve_fieldops_receiving_v1()', '42501', NULL, 'a driver cannot list incoming work');
  PERFORM pg_temp.act_as(loader_two, org_a);
  RETURN NEXT is(jsonb_array_length(api.resolve_fieldops_receiving_v1()->'sources'), 0, 'the hub it left from does not list the work');
  PERFORM pg_temp.act_as(loader_b, org_b);
  RETURN NEXT is(jsonb_array_length(api.resolve_fieldops_receiving_v1()->'sources'), 0, 'another tenant sees none of it');
  SET LOCAL ROLE anon;
  RETURN NEXT throws_ok('SELECT api.resolve_fieldops_receiving_v1()', '42501', NULL, 'anon cannot list incoming work');
  RETURN NEXT throws_ok(format('SELECT api.receive_fieldops_piece_v1(%L)', pg_temp.scan('transfer', transfer, pre || 'X:1')),
    '42501', NULL, 'anon cannot receive a parcel');
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(loader_one, org_a);
  RETURN NEXT throws_ok('SELECT 1 FROM public.fieldops_piece_receipts', '42501', NULL, 'the receipts are not readable directly');

  -- The four answers.
  v := api.resolve_fieldops_receiving_v1()->'sources';
  RETURN NEXT ok(jsonb_array_length(v) = 2 AND v->0 @> jsonb_build_object('type', 'transfer', 'id', transfer, 'ready', TRUE,
      'code', pre || '-T1', 'origin', 'Hub two', 'expected', 3, 'received', 0) AND v->1 @> jsonb_build_object('type', 'trip', 'ready', FALSE),
    'the hub lists the transfer with its parcels and the trip that waits for a seal check');
  v := api.receive_fieldops_piece_v1(pg_temp.scan('transfer', transfer, lower(pre || 'X:1'), key_1));
  RETURN NEXT ok(v @> jsonb_build_object('state', 'accepted', 'barcode', pre || 'X:1', 'expected', 3, 'received', 1),
    'an expected parcel is accepted and counted');
  RETURN NEXT is(pg_temp.refusal(format('SELECT api.receive_fieldops_piece_v1(%L)', pg_temp.scan('transfer', transfer, pre || 'X:1'))),
    'receiving_already_received', 'the same parcel a second time is already scanned');
  RETURN NEXT is(pg_temp.refusal(format('SELECT api.receive_fieldops_piece_v1(%L)', pg_temp.scan('transfer', transfer, pre || 'Z'))),
    'receiving_not_expected', 'a parcel of another manifest is not expected here');
  RETURN NEXT is(pg_temp.refusal(format('SELECT api.receive_fieldops_piece_v1(%L)', pg_temp.scan('transfer', transfer, pre || 'X'))),
    'receiving_not_expected', 'a tracking number does not say which of two parcels it is');
  RETURN NEXT is(pg_temp.refusal(format('SELECT api.receive_fieldops_piece_v1(%L)', pg_temp.scan('transfer', transfer, pre || 'Q:1'))),
    'receiving_unknown', 'an unknown code is unknown');
  RETURN NEXT is(pg_temp.refusal(format('SELECT api.receive_fieldops_piece_v1(%L)', pg_temp.scan('transfer', transfer, pre || 'B:1'))),
    'receiving_unknown', 'a parcel of another tenant is unknown, not expected elsewhere');
  RETURN NEXT is(pg_temp.refusal(format('SELECT api.receive_fieldops_piece_v1(%L)', pg_temp.scan('trip', trip, pre || 'X:1'))),
    'receiving_not_ready', 'a trip is not unloaded before its seal check');
  RETURN NEXT throws_ok(format('SELECT api.receive_fieldops_piece_v1(%L)',
      pg_temp.scan('transfer', transfer, pre || 'X:2') || jsonb_build_object('device_id', pg_temp.device(loader_mate))),
    '42501', NULL, 'a scan cannot name another person''s phone');
  RETURN NEXT throws_ok('SELECT api.receive_fieldops_piece_v1(''{"source_type":"transfer","source_id":"x"}'')', '22023', NULL,
    'a malformed scan is refused');

  -- Replay.
  w := api.receive_fieldops_piece_v1(pg_temp.scan('transfer', transfer, pre || 'X:1', key_1));
  RETURN NEXT ok(w->>'scan_event_id' = v->>'scan_event_id' AND w->>'replayed' = 'true',
    'a scan sent twice answers with the first result');
  RETURN NEXT throws_ok(format('SELECT api.receive_fieldops_piece_v1(%L)', pg_temp.scan('transfer', transfer, pre || 'Y:1', key_1)),
    '22023', NULL, 'a scan key cannot carry another parcel');
  PERFORM pg_temp.act_as(loader_mate, org_a);
  RETURN NEXT throws_ok(format('SELECT api.receive_fieldops_piece_v1(%L)', pg_temp.scan('transfer', transfer, pre || 'X:1', key_1)),
    '22023', NULL, 'another loader cannot replay the key');
  RETURN NEXT throws_ok(format('SELECT api.undo_fieldops_piece_receipt_v1(%L, %L)', key_1, gen_random_uuid()),
    '42501', NULL, 'another loader cannot undo the scan');
  RETURN NEXT ok(NOT jsonb_path_exists(api.resolve_fieldops_receiving_detail_v1('transfer', transfer), '$.pieces[*].undo_key ? (@ != null)'),
    'another loader is not offered the undo');
  SET LOCAL ROLE postgres;
  RETURN NEXT ok((SELECT count(*) = 1 AND bool_and(se.scan_type = 'unload' AND se.branch_id = hub_one AND se.shipment_id = ship_x
        AND se.actor_user_id = loader_one AND se.checkpoint_key IS NULL AND se.captured_at < se.received_at)
      FROM public.scan_events se WHERE se.warehouse_transfer_id = transfer AND se.scan_type = 'unload'),
    'one scan is on record, at the hub, by the loader, at the time it was made');
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(loader_one, org_a);

  -- Undo, then scan again.
  v := api.undo_fieldops_piece_receipt_v1(key_1, key_undo);
  RETURN NEXT ok(v @> '{"state": "undone", "received": 0, "expected": 3}', 'the loader takes back their own scan');
  RETURN NEXT is(api.undo_fieldops_piece_receipt_v1(key_1, key_undo)->>'decision_log_id', v->>'decision_log_id',
    'a repeated undo answers with the first result');
  RETURN NEXT is(pg_temp.refusal(format('SELECT api.undo_fieldops_piece_receipt_v1(%L, %L)', key_1, gen_random_uuid())),
    'receiving_closed', 'a scan is undone once');
  PERFORM api.receive_fieldops_piece_v1(pg_temp.scan('transfer', transfer, pre || 'X:1', key_1));
  RETURN NEXT is(api.resolve_fieldops_receiving_v1()#>>'{sources,0,received}', '0', 'a late replay of an undone scan does not bring it back');
  PERFORM api.receive_fieldops_piece_v1(pg_temp.scan('transfer', transfer, pre || 'X:1', key_2));
  RETURN NEXT is(api.receive_fieldops_piece_v1(pg_temp.scan('transfer', transfer, pre || 'Y'))->>'barcode', pre || 'Y:1',
    'the tracking number stands for the only parcel of a shipment');

  -- Finish with one of two parcels of X still missing.
  RETURN NEXT is(pg_temp.refusal(format('SELECT api.finish_fieldops_receiving_v1(''transfer'', %L, 1, ''  '', %L, %L)', transfer, pg_temp.device(), gen_random_uuid())),
    'receiving_reason_required', 'missing parcels need a reason');
  RETURN NEXT is(pg_temp.refusal(format('SELECT api.finish_fieldops_receiving_v1(''transfer'', %L, 0, NULL, %L, %L)', transfer, pg_temp.device(), gen_random_uuid())),
    'receiving_changed', 'a count that is no longer true closes nothing');
  v := api.finish_fieldops_receiving_v1('transfer', transfer, 1, 'Not on the truck', pg_temp.device(), key_3);
  RETURN NEXT ok(v @> '{"state": "finished_short", "status": "received", "expected": 3, "received": 2, "missing": 1}',
    'finishing receives the transfer and says what is missing');
  RETURN NEXT is(auth.jwt()->>'role', 'authenticated', 'the caller''s own identity is back after the checkpoint');
  RETURN NEXT is(api.finish_fieldops_receiving_v1('transfer', transfer, 1, 'Not on the truck', pg_temp.device(), key_3)->>'decision_log_id',
    v->>'decision_log_id', 'a repeated finish answers with the first result');
  RETURN NEXT is(pg_temp.refusal(format('SELECT api.receive_fieldops_piece_v1(%L)', pg_temp.scan('transfer', transfer, pre || 'X:2'))),
    'receiving_closed', 'a scan that arrives after the finish is refused');
  RETURN NEXT is(pg_temp.refusal(format('SELECT api.undo_fieldops_piece_receipt_v1(%L, %L)', key_2, gen_random_uuid())),
    'receiving_closed', 'a scan cannot be undone after the finish');
  SET LOCAL ROLE postgres;
  RETURN NEXT ok((SELECT wt.status = 'received' AND wt.received_at IS NOT NULL AND wt.received_shipment_count = 1
        AND wt.missing_shipment_count = 1 AND wt.metadata#>>'{receive,reason}' = 'Not on the truck'
        AND wt.metadata#>>'{receive,missing_pieces,0,barcode}' = pre || 'X:2'
      FROM public.warehouse_transfers wt WHERE wt.id = transfer),
    'a shipment that came in part is not counted as received, and its missing parcel is named');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.tasks t JOIN public.task_types tt ON tt.id = t.task_type_id
      WHERE t.resource_id = transfer AND tt.key = 'warehouse_transfer_receive' AND t.status = 'completed')
    AND EXISTS (SELECT 1 FROM public.tasks t JOIN public.task_types tt ON tt.id = t.task_type_id
      WHERE t.resource_id = transfer AND tt.key = 'warehouse_transfer_reconcile' AND t.status <> 'completed'),
    'the receive task is done and the difference waits for Console to reconcile');
  RETURN NEXT is((SELECT string_agg(DISTINCT s.status, ',') FROM public.shipments s WHERE s.id IN (ship_x, ship_y)), 'in_transit',
    'receiving never changes the shipment status');

  -- A trip: after the seal check, parcels scanned off the truck count on the dock.
  UPDATE public.route_runs SET metadata = metadata || jsonb_build_object('stage', 'gate-out', 'hub_received_at', now()) WHERE id = trip;
  SET LOCAL ROLE authenticated;
  PERFORM api.receive_fieldops_piece_v1(pg_temp.scan('trip', trip, pre || 'X:1'));
  RETURN NEXT is(api.resolve_fieldops_inbound_dock_v1()#>>'{trucks,0,received}', '0', 'one of two parcels is not the shipment');
  PERFORM api.receive_fieldops_piece_v1(pg_temp.scan('trip', trip, pre || 'X:2'));
  RETURN NEXT is(api.resolve_fieldops_inbound_dock_v1()#>>'{trucks,0,received}', '1', 'both parcels are');
  v := api.finish_fieldops_receiving_v1('trip', trip, 1, 'Left behind', NULL, gen_random_uuid());
  SET LOCAL ROLE postgres;
  SELECT rr.metadata#>>'{hub_receipt,reason}' INTO v_status FROM public.route_runs rr WHERE rr.id = trip AND rr.metadata->>'stage' = 'reconciled';
  RETURN NEXT ok(v->>'status' = 'reconciled' AND v_status = 'Left behind', 'finishing a trip closes it with the reason');
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_piece_receiving_v1();
SELECT * FROM finish();
ROLLBACK;
