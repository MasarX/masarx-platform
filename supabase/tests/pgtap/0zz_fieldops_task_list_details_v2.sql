BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL TIME ZONE 'UTC';
SELECT plan(14);

SELECT results_eq(
  $$ SELECT role_name, function_schema, has_function_privilege(
      role_name::name, function_schema || '.resolve_fieldops_tasks_v2(text,jsonb)', 'EXECUTE')
    FROM (VALUES ('anon'), ('authenticated'), ('service_role')) roles(role_name)
    CROSS JOIN (VALUES ('api'), ('public')) schemas(function_schema)
    ORDER BY 1, 2 $$,
  $$ SELECT role_name, function_schema, has_function_privilege(
      role_name::name, function_schema || '.resolve_fieldops_tasks_v1(text,jsonb)', 'EXECUTE')
    FROM (VALUES ('anon'), ('authenticated'), ('service_role')) roles(role_name)
    CROSS JOIN (VALUES ('api'), ('public')) schemas(function_schema)
    ORDER BY 1, 2 $$,
  'v2 matches the effective v1 grants in both schemas'
);

CREATE FUNCTION pg_temp.test_task_list_details() RETURNS SETOF TEXT
LANGUAGE plpgsql AS $test$
DECLARE
  org UUID := gen_random_uuid();
  foreign_org UUID := gen_random_uuid();
  client UUID := gen_random_uuid();
  foreign_client UUID := gen_random_uuid();
  branch UUID := gen_random_uuid();
  foreign_branch UUID := gen_random_uuid();
  driver UUID := gen_random_uuid();
  other_driver UUID := gen_random_uuid();
  foreign_driver UUID := gen_random_uuid();
  run UUID := gen_random_uuid();
  other_run UUID := gen_random_uuid();
  foreign_run UUID := gen_random_uuid();
  delivery UUID := gen_random_uuid();
  pickup UUID := gen_random_uuid();
  other_stop UUID := gen_random_uuid();
  foreign_stop UUID := gen_random_uuid();
  shipment UUID := gen_random_uuid();
  other_shipment UUID := gen_random_uuid();
  foreign_shipment UUID := gen_random_uuid();
  recipient UUID := gen_random_uuid();
  origin_address UUID := gen_random_uuid();
  destination_address UUID := gen_random_uuid();
  window_start CONSTANT TIMESTAMPTZ := '2026-06-01 10:00:00+00';
  window_end CONSTANT TIMESTAMPTZ := '2026-06-01 11:00:00+00';
  fixture_name CONSTANT TEXT := 'Fixture Recipient';
  new_keys CONSTANT TEXT[] := ARRAY['window_end_at', 'district', 'street', 'customer_name'];
  delivery_meta JSONB;
  pickup_meta JSONB;
  detail JSONB;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'FieldOps test organization', 'pgt-tasks-v2-' || id
  FROM (VALUES (org), (foreign_org)) fixture(id);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, tenant, id || '@example.test', 'FieldOps fixture', 'driver', 'active', 'tenant'
  FROM (VALUES (driver, org), (other_driver, org), (foreign_driver, foreign_org)) fixture(id, tenant);

  INSERT INTO public.clients (id, organization_id, name, slug, status)
  SELECT id, tenant, 'Fixture client', 'pgt-tasks-v2-' || id, 'active'
  FROM (VALUES (client, org), (foreign_client, foreign_org)) fixture(id, tenant);

  INSERT INTO public.branches (id, organization_id, name, code, timezone)
  SELECT id, tenant, 'Fixture branch', 'pgt-' || left(id::text, 8), 'UTC'
  FROM (VALUES (branch, org), (foreign_branch, foreign_org)) fixture(id, tenant);

  INSERT INTO public.addresses (
    id, organization_id, client_id, raw_input, normalized_line1, district, city, province, validation_status
  ) VALUES
    (origin_address, org, client, 'Pickup Street', 'Pickup Street', 'Pickup District', 'Fixture City', 'Fixture Province', 'valid'),
    (destination_address, org, client, 'Delivery Street', 'Delivery Street', 'Delivery District', 'Fixture City', 'Fixture Province', 'valid');

  INSERT INTO public.recipients (id, organization_id, client_id, name, phone_number)
  VALUES (recipient, org, client, fixture_name, '+1' || '2025550100');

  INSERT INTO public.shipments (
    id, organization_id, client_id, tracking_number, service_type, status,
    recipient_id, origin_address_id, destination_address_id
  ) VALUES
    (shipment, org, client, 'PGT-' || shipment, 'delivery', 'pending', recipient, origin_address, destination_address),
    (other_shipment, org, client, 'PGT-' || other_shipment, 'delivery', 'pending', NULL, NULL, NULL),
    (foreign_shipment, foreign_org, foreign_client, 'PGT-' || foreign_shipment, 'delivery', 'pending', NULL, NULL, NULL);

  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date)
  VALUES (run, org, branch, driver, 'in_progress', window_start::date),
    (other_run, org, branch, other_driver, 'in_progress', window_start::date),
    (foreign_run, foreign_org, foreign_branch, foreign_driver, 'in_progress', window_start::date);

  INSERT INTO public.route_stops (
    id, organization_id, route_run_id, client_id, shipment_id,
    stop_kind, sequence_order, planned_window_start_at, planned_window_end_at
  ) VALUES
    (delivery, org, run, client, shipment, 'delivery', 1, window_start, window_end),
    (pickup, org, run, client, shipment, 'pickup', 2, window_start, NULL),
    (other_stop, org, other_run, client, other_shipment, 'delivery', 1, NULL, NULL),
    (foreign_stop, foreign_org, foreign_run, foreign_client, foreign_shipment, 'delivery', 1, NULL, NULL);

  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', driver::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', driver, 'role', 'authenticated')::text, true);

  SELECT t.meta INTO delivery_meta FROM api.resolve_fieldops_tasks_v2() t WHERE t.task_id = 'stop:' || delivery;
  SELECT t.meta INTO pickup_meta FROM api.resolve_fieldops_tasks_v2('  RIDER  ') t WHERE t.task_id = 'stop:' || pickup;
  detail := api.resolve_fieldops_stop_detail_v1(delivery);

  RETURN NEXT is((delivery_meta->>'window_end_at')::timestamptz, window_end, 'driver gets the planned end');
  RETURN NEXT is(delivery_meta->>'district', 'Delivery District', 'delivery gets the destination district');
  RETURN NEXT ok(delivery_meta->>'street' IS NOT DISTINCT FROM detail->'addressLines'->>0
    AND delivery_meta->>'street' = 'Delivery Street', 'delivery street matches stop detail');
  RETURN NEXT ok(delivery_meta->>'customer_name' IS NOT DISTINCT FROM detail->>'customerName'
    AND delivery_meta->>'customer_name' = fixture_name, 'driver gets the name already on stop detail');
  RETURN NEXT is(pickup_meta->>'district', 'Pickup District', 'rider pickup uses the origin district');
  RETURN NEXT is(pickup_meta->>'street', 'Pickup Street', 'rider pickup uses the origin street');
  RETURN NEXT is(pickup_meta->>'customer_name', fixture_name, 'rider sees the assigned pickup recipient');
  RETURN NEXT ok(pickup_meta IS NOT NULL AND NOT pickup_meta ? 'window_end_at', 'missing end is omitted');
  RETURN NEXT results_eq(
    'SELECT task_id FROM api.resolve_fieldops_tasks_v2()',
    format('VALUES (%L::text), (%L::text)', 'stop:' || delivery, 'stop:' || pickup),
    'the list preserves order and excludes other drivers and organizations'
  );
  RETURN NEXT results_eq(
    format(
      'SELECT to_jsonb(t) - ''meta'' || jsonb_build_object(''meta'', t.meta - %L::text[])
       FROM api.resolve_fieldops_tasks_v2() t', new_keys
    ),
    'SELECT to_jsonb(t) FROM api.resolve_fieldops_tasks_v1() t',
    'only the four new meta keys differ from v1, including the original closeout'
  );
  RETURN NEXT throws_ok(
    $$ SELECT * FROM api.resolve_fieldops_tasks_v2('supervisor') $$,
    '42501', NULL, 'v2 rejects a role the caller does not hold'
  );

  PERFORM set_config('request.jwt.claim.sub', other_driver::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', other_driver, 'role', 'authenticated')::text, true);
  RETURN NEXT results_eq(
    'SELECT task_id FROM api.resolve_fieldops_tasks_v2()',
    format('VALUES (%L::text)', 'stop:' || other_stop),
    'another driver in the same organization sees only their stop'
  );

  PERFORM set_config('request.jwt.claim.sub', foreign_driver::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', foreign_driver, 'role', 'authenticated')::text, true);
  RETURN NEXT results_eq(
    'SELECT task_id FROM api.resolve_fieldops_tasks_v2()',
    format('VALUES (%L::text)', 'stop:' || foreign_stop),
    'a driver in the other organization sees only their stop'
  );
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.test_task_list_details();
SELECT * FROM finish();
ROLLBACK;
