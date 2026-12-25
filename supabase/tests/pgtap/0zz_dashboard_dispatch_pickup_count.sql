BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(21);

CREATE FUNCTION pg_temp.test_dashboard_dispatch_pickups()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  own_org UUID := gen_random_uuid();
  own_client UUID := gen_random_uuid();
  other_org UUID := gen_random_uuid();
  other_client UUID := gen_random_uuid();
  dispatcher_user UUID := gen_random_uuid();
  route_user UUID := gen_random_uuid();
  finance_user UUID := gen_random_uuid();
  driver_user UUID := gen_random_uuid();
  departure UUID := gen_random_uuid();
  arrival UUID := gen_random_uuid();
  cutoff CONSTANT TIMESTAMPTZ := '2026-03-08 05:00:00+00';
  zone_name CONSTANT TEXT := 'America/New_York';
  page JSONB;
  access_policy JSONB;
  policy_version INTEGER;
  day_start CONSTANT TIMESTAMPTZ := '2026-03-01 21:00:00+00';
  day_end CONSTANT TIMESTAMPTZ := '2026-03-02 21:00:00+00';
  request_ids UUID[];
  projection_ids UUID[];
BEGIN
  INSERT INTO public.organizations (id, name, slug) VALUES
    (own_org, 'Pickup Count Test Tenant', 'pickup-count-' || own_org),
    (other_org, 'Other Pickup Count Test Tenant', 'pickup-count-' || other_org);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (own_client, own_org, 'Pickup Count Test Client', 'pickup-count-' || own_client, 'active'),
    (other_client, other_org, 'Other Pickup Count Test Client', 'pickup-count-' || other_client, 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type) VALUES
    (dispatcher_user, own_org, dispatcher_user || '@example.test', 'Pickup Count Dispatcher', 'ops_admin', 'active', 'tenant'),
    (route_user, own_org, route_user || '@example.test', 'Route Dispatcher', 'ops_admin', 'active', 'tenant'),
    (finance_user, own_org, finance_user || '@example.test', 'Finance Viewer', 'finance_viewer', 'active', 'tenant'),
    (driver_user, own_org, driver_user || '@example.test', 'Route Reader', 'driver', 'active', 'tenant');

  SELECT policy INTO STRICT access_policy FROM public.resolve_access_control_policy_v1('tenant', own_org, FALSE);
  SELECT version INTO STRICT policy_version FROM public.schema_registry
    WHERE category = 'access_control_policy' AND is_active ORDER BY version DESC LIMIT 1;
  access_policy := jsonb_set(access_policy, '{roles}', access_policy->'roles' ||
    '[{"key":"pickup_count_test_dispatcher","capability_keys":["shipments.read","route_plans.read","routes.read"]},
      {"key":"dispatch_test_writer","capability_keys":["routes.write"]},
      {"key":"dispatch_test_reader","capability_keys":["routes.read"]}]'::jsonb);
  access_policy := jsonb_set(access_policy, '{assignments}', COALESCE(access_policy->'assignments', '{}'::jsonb) ||
    jsonb_build_object('user_id', COALESCE(access_policy#>'{assignments,user_id}', '{}'::jsonb) ||
      jsonb_build_object(dispatcher_user::text, jsonb_build_array('pickup_count_test_dispatcher'),
        route_user::text, jsonb_build_array('dispatch_test_reader', 'dispatch_test_writer'),
        driver_user::text, jsonb_build_array('dispatch_test_reader'),
        finance_user::text, jsonb_build_array('finance_viewer'))));
  PERFORM public.upsert_settings_value_v1(
    'access_control_policy', 'tenant', own_org, access_policy, policy_version, 'Rollback-only pickup count fixture');

  INSERT INTO public.shipments (
    organization_id, client_id, service_type, tracking_number, status, box_count, promised_window_start_at, promised_window_end_at
  ) VALUES
    (own_org, own_client, 'pickup', 'PICKUP-COUNT-START-' || own_org, 'pending', 1, day_start, day_start + interval '1 hour'),
    (own_org, own_client, 'pickup', 'PICKUP-COUNT-END-' || own_org, 'pending', 1, day_end, day_end + interval '1 hour'),
    (other_org, other_client, 'pickup', 'PICKUP-COUNT-OTHER-' || other_org, 'pending', 1, day_start, day_start + interval '1 hour');

  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  PERFORM set_config('request.jwt.claim.sub', dispatcher_user::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', dispatcher_user, 'role', 'authenticated')::text, TRUE);
  SET LOCAL ROLE authenticated;

  SELECT array_agg(shipment_id ORDER BY shipment_id) INTO request_ids
  FROM api.pickup_requests_list_v1(p_limit => 100)
  WHERE requested_window_start_at >= day_start AND requested_window_start_at < day_end
    AND status IN ('pending', 'pickup_requested', 'scheduled', 'pickup_scheduled', 'assigned');
  SELECT array_agg(shipment_id ORDER BY shipment_id) INTO projection_ids
  FROM api.pickup_requests
  WHERE requested_window_start_at >= day_start AND requested_window_start_at < day_end
    AND status IN ('pending', 'pickup_requested', 'scheduled', 'pickup_scheduled', 'assigned');
  RETURN NEXT is(cardinality(request_ids), 1, 'pickup list includes the start and excludes the end of the local day and other tenant');
  RETURN NEXT is(projection_ids, request_ids, 'the count projection selects the same pickup IDs as the dispatcher list');
  RETURN NEXT is((SELECT count(*) FROM api.pickup_requests WHERE organization_id = other_org), 0::bigint,
    'the pickup count projection cannot read the other tenant');
  RETURN NEXT is((api.ui_dispatch_queue_v1('pickups_due_today', day_start, 'Asia/Riyadh', 1)
    #>> '{items,0,id}')::uuid, request_ids[1], 'pickup drilldown matches the dispatcher list');
  RETURN NEXT is(api.ui_dispatch_queue_v1('pickups_due_today', day_start, 'Asia/Riyadh'),
    '{"total":1,"items":[]}'::jsonb, 'count excludes next midnight and other tenant');
  RESET ROLE;

  -- A 23-hour local day with more matches than one pickup list page.
  INSERT INTO public.shipments (
    organization_id, client_id, service_type, tracking_number, status, box_count, promised_window_start_at
  )
  SELECT own_org, own_client, 'pickup', 'DST-' || own_org || '-' || n,
    CASE WHEN n = 101 THEN 'delivered' ELSE 'pending' END, 1,
    CASE WHEN n = 102 THEN cutoff + interval '23 hours' ELSE cutoff + n * interval '1 minute' END
  FROM generate_series(-1, 102) n;

  INSERT INTO public.route_runs (
    id, organization_id, driver_user_id, status, planned_start_at, planned_end_at, started_at, ended_at
  ) VALUES
    (departure, own_org, NULL, 'planned', cutoff - interval '2 hours', NULL, NULL, NULL),
    (arrival, own_org, driver_user, 'in_progress', NULL, cutoff - interval '1 hour', cutoff - interval '2 hours', NULL),
    (gen_random_uuid(), own_org, NULL, 'planned', cutoff, NULL, NULL, NULL),
    (gen_random_uuid(), own_org, NULL, 'in_progress', NULL, cutoff, cutoff, NULL),
    (gen_random_uuid(), own_org, NULL, 'planned', day_start, NULL, day_start, NULL),
    (gen_random_uuid(), own_org, NULL, 'in_progress', NULL, day_start, day_start, day_end),
    (gen_random_uuid(), other_org, NULL, 'planned', day_start, NULL, NULL, NULL);
  SET LOCAL ROLE authenticated;
  page := api.ui_dispatch_queue_v1('pickups_due_today', cutoff, zone_name, 100, 100);
  RETURN NEXT is(page->>'total', '101', 'all due pickups counted before paging, excluding closed and outside-day rows');
  RETURN NEXT is(jsonb_array_length(page->'items'), 1, 'one pickup on the second page');
  RETURN NEXT is(page#>>'{items,0,tracking_number}', 'DST-' || own_org || '-100', 'last matching pickup');
  RETURN NEXT throws_ok($$SELECT api.ui_dispatch_queue_v1('pickups_due_today', '2026-03-08 05:00:00+00')$$, '22023', NULL, 'zone required');

  PERFORM set_config('request.jwt.claim.sub', route_user::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', route_user, 'role', 'authenticated')::text, TRUE);
  RETURN NEXT throws_ok($$SELECT api.ui_dispatch_queue_v1('pickups_due_today', '2026-03-08 05:00:00+00')$$, '42501', NULL, 'route-only user denied before pickup zone validation');
  RETURN NEXT is(api.ui_dispatch_queue_v1('late_routes', cutoff),
    '{"total":2,"items":[]}'::jsonb, 'only overdue, unfinished tenant routes count');
  RETURN NEXT is((api.ui_dispatch_queue_v1('late_routes', cutoff, NULL, 1, 0)#>>'{items,0,id}')::uuid,
    departure, 'first page has missed departure');
  RETURN NEXT is((api.ui_dispatch_queue_v1('late_routes', cutoff, NULL, 1, 1)#>>'{items,0,id}')::uuid,
    arrival, 'second page has missed finish');
  RETURN NEXT is(api.ui_dispatch_queue_v1('late_routes', cutoff, NULL, 1, 2),
    '{"total":2,"items":[]}'::jsonb, 'empty page keeps the exact count');
  RETURN NEXT throws_ok($$SELECT api.ui_dispatch_queue_v1('unknown', '2026-03-08 05:00:00+00')$$, '22023', NULL, 'unknown queue denied');
  RETURN NEXT throws_ok($$SELECT api.ui_dispatch_queue_v1('late_routes', '2026-03-08 05:00:00+00', NULL, 101)$$, '22023', NULL, 'page bounded');

  PERFORM set_config('request.jwt.claim.sub', driver_user::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', driver_user, 'role', 'authenticated')::text, TRUE);
  page := api.ui_dispatch_queue_v1('late_routes', cutoff, NULL, 10);
  RETURN NEXT is(page->>'total', '1', 'route reader counts assigned work only');
  RETURN NEXT is((page#>>'{items,0,id}')::uuid, arrival, 'route reader sees only the assigned late run');

  PERFORM set_config('request.jwt.claim.sub', finance_user::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', finance_user, 'role', 'authenticated')::text, TRUE);
  RETURN NEXT throws_ok($$SELECT api.ui_dispatch_queue_v1('late_routes', '2026-03-08 05:00:00+00')$$,
    '42501', NULL, 'finance viewer cannot count routes');
  RETURN NEXT throws_ok($$SELECT api.ui_dispatch_queue_v1('pickups_due_today', '2026-03-08 05:00:00+00', 'UTC', 1)$$,
    '42501', NULL, 'finance viewer cannot list pickups');
  RESET ROLE;
  RETURN NEXT ok(NOT has_function_privilege('anon',
    'api.ui_dispatch_queue_v1(text,timestamptz,text,integer,integer)', 'EXECUTE'), 'anonymous access denied');
END;
$test$;

SELECT * FROM pg_temp.test_dashboard_dispatch_pickups();
SELECT * FROM finish();
ROLLBACK;
