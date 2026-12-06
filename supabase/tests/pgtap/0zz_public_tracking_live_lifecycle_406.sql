BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(9);

CREATE FUNCTION pg_temp.check_public_tracking_live_lifecycle()
RETURNS SETOF text
LANGUAGE plpgsql
AS $$
DECLARE
  v_org uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_driver uuid := gen_random_uuid();
  v_run uuid := gen_random_uuid();
  v_earlier_shipment uuid := gen_random_uuid();
  v_shipment uuid := gen_random_uuid();
  v_tracking_number text := 'LIFE-' || left(v_shipment::text, 8);
  v_stop uuid := gen_random_uuid();
  v_task_type uuid;
  v_token text := gen_random_uuid()::text;
  v_input jsonb := jsonb_build_object('session_token', v_token, 'ip_hash', gen_random_uuid());
  v_resp jsonb;
  v_tracking jsonb;
  v_live jsonb;
  v_cell jsonb;
  v_ping geometry := ST_SetSRID(ST_MakePoint(46.6753, 24.7136), 4326);
  v_south numeric;
  v_west numeric;
  v_north numeric;
  v_east numeric;
  v_policy jsonb;
  v_time timestamptz := date_trunc('month', now()) + interval '2 days' + interval '37 seconds';
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Tracking lifecycle test', 'tracking-life-' || left(v_org::text, 8));
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'Tracking lifecycle client', 'tracking-life-' || left(v_client::text, 8), 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, access_scope_type)
  VALUES (v_driver, v_org, 'driver-life-' || left(v_driver::text, 8) || '@example.com', 'Fixture', 'tenant');
  PERFORM set_config('app.organization_onboarding_source', '', true);
  PERFORM public.bootstrap_tenant_onboarding_v1(v_org, 'pgtap:tracking-live-lifecycle');

  PERFORM set_config('platform.now_override', v_time::text, true);
  v_policy := public.public_tracking_policy_v1(jsonb_build_object('organization_id', v_org, 'client_id', v_client));
  v_policy := v_policy || '{"live_delivery":{
    "eta_enabled":true,"area_enabled":true,"max_stops_ahead":2,
    "minutes_per_stop":8,"stale_after_seconds":120,"eta_window_minutes":20,"grid_m":500
  }}'::jsonb;
  PERFORM public.upsert_settings_value_v1('public_tracking_policy', 'tenant', v_org,
    v_policy, 1, 'pgtap lifecycle enable live delivery');

  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status)
  VALUES
    (v_earlier_shipment, v_org, v_client, 'LIFE-EARLY-' || left(v_earlier_shipment::text, 8), 'delivery', 'pending'),
    (v_shipment, v_org, v_client, v_tracking_number, 'delivery', 'pending');

  INSERT INTO public.route_runs (id, organization_id, driver_user_id, status, started_at)
  VALUES (v_run, v_org, v_driver, 'in_progress', v_time - interval '15 minutes');

  INSERT INTO public.route_stops
    (id, organization_id, route_run_id, client_id, shipment_id, sequence_order, planned_window_start_at, planned_window_end_at)
  VALUES
    (gen_random_uuid(), v_org, v_run, v_client, v_earlier_shipment, 1, v_time, v_time + interval '1 hour');

  INSERT INTO public.tracking_sessions (organization_id, client_id, shipment_id, token, expires_at)
  VALUES (v_org, v_client, v_shipment, v_token, v_time + interval '1 hour');

  INSERT INTO public.location_pings (organization_id, route_run_id, actor_user_id, coordinates, captured_at)
  VALUES (v_org, v_run, v_driver, v_ping::geography, v_time);

  -- Transition 1a: before dispatch (pending shipment, no delivery stop yet)
  EXECUTE 'SET LOCAL ROLE service_role';
  v_resp := api.public_tracking_live_session_v1(v_input);
  v_tracking := v_resp->'tracking';
  RETURN NEXT ok(
    v_resp->>'ok' = 'true'
    AND v_tracking #>> '{shipment,tracking_number}' = v_tracking_number
    AND v_tracking #>> '{shipment,status}' = 'pending'
    AND v_tracking->'live_delivery' = 'null'::jsonb
    AND v_tracking::text NOT LIKE '%46.6753%'
    AND v_tracking::text NOT LIKE '%24.7136%',
    'same verified shipment returns null live_delivery and no raw coordinates before dispatch'
  );
  RESET ROLE;

  RETURN NEXT is(
    (SELECT count(*) FROM public.public_tracking_live_cells
     WHERE client_id = v_client AND shipment_id = v_shipment),
    0::bigint,
    'no tracking cell is stored before dispatch'
  );

  -- Transition 1b: still pending even after a delivery stop exists on the active run
  INSERT INTO public.route_stops
    (id, organization_id, route_run_id, client_id, shipment_id, sequence_order, planned_window_start_at, planned_window_end_at)
  VALUES
    (v_stop, v_org, v_run, v_client, v_shipment, 2, v_time, v_time + interval '1 hour');

  EXECUTE 'SET LOCAL ROLE service_role';
  v_resp := api.public_tracking_live_session_v1(v_input);
  v_tracking := v_resp->'tracking';
  RETURN NEXT ok(
    v_resp->>'ok' = 'true'
    AND v_tracking #>> '{shipment,tracking_number}' = v_tracking_number
    AND v_tracking #>> '{shipment,status}' = 'pending'
    AND v_tracking->'live_delivery' = 'null'::jsonb
    AND v_tracking::text NOT LIKE '%46.6753%'
    AND v_tracking::text NOT LIKE '%24.7136%',
    'pending shipment still returns null live_delivery even when assigned to an active route stop'
  );
  RESET ROLE;

  -- Transition 2: dispatched (out_for_delivery) on the active delivery stop
  UPDATE public.shipments SET status = 'out_for_delivery'
  WHERE id = v_shipment AND client_id = v_client;

  EXECUTE 'SET LOCAL ROLE service_role';
  v_resp := api.public_tracking_live_session_v1(v_input);
  v_tracking := v_resp->'tracking';
  v_live := v_tracking->'live_delivery';
  v_cell := v_live->'area';
  RETURN NEXT ok(
    v_resp->>'ok' = 'true'
    AND v_tracking #>> '{shipment,tracking_number}' = v_tracking_number
    AND v_tracking #>> '{shipment,status}' = 'out_for_delivery'
    AND v_live IS NOT NULL AND v_live <> 'null'::jsonb
    AND v_live->>'status' = 'live'
    AND v_live->>'stops_ahead' = '1'
    AND (v_live->>'eta_window_start_at')::timestamptz = date_trunc('minute', v_time) + interval '8 minutes'
    AND (v_live->>'eta_window_end_at')::timestamptz = date_trunc('minute', v_time) + interval '28 minutes'
    AND (v_live->>'updated_at')::timestamptz = date_trunc('minute', v_time),
    'dispatched shipment on active delivery stop returns live status, stops_ahead, ETA window, and minute-rounded updated_at'
  );

  v_south := (v_cell->>'south')::numeric;
  v_west := (v_cell->>'west')::numeric;
  v_north := (v_cell->>'north')::numeric;
  v_east := (v_cell->>'east')::numeric;
  RETURN NEXT ok(
    v_cell IS NOT NULL AND v_cell <> 'null'::jsonb
    AND v_cell ?& ARRAY['south', 'west', 'north', 'east']
    AND (SELECT count(*) FROM jsonb_object_keys(v_cell)) = 4
    AND scale(v_south) <= 3 AND round(v_south, 3) = v_south
    AND scale(v_west) <= 3 AND round(v_west, 3) = v_west
    AND scale(v_north) <= 3 AND round(v_north, 3) = v_north
    AND scale(v_east) <= 3 AND round(v_east, 3) = v_east
    AND ST_Covers(ST_MakeEnvelope(v_west, v_south, v_east, v_north, 4326), v_ping)
    AND ST_DistanceSphere(ST_Point(v_west, v_south, 4326), ST_Point(v_west, v_north, 4326)) >= 500
    AND ST_DistanceSphere(ST_Point(v_west, v_north, 4326), ST_Point(v_east, v_north, 4326)) >= 500
    AND NOT (v_live ?| ARRAY['route_run_id', 'route_stop_id', 'actor_user_id', 'latitude', 'longitude', 'lat', 'lng', 'center', 'centre', 'radius'])
    AND NOT (v_cell ?| ARRAY['latitude', 'longitude', 'lat', 'lng', 'center', 'centre', 'radius'])
    AND v_tracking::text NOT LIKE '%46.6753%'
    AND v_tracking::text NOT LIKE '%24.7136%',
    'active delivery stop returns only a <=3-decimal coarse cell covering the ping without raw coordinates, center, or radius'
  );
  RESET ROLE;

  RETURN NEXT is(
    (SELECT count(*) FROM public.public_tracking_live_cells
     WHERE client_id = v_client AND shipment_id = v_shipment),
    1::bigint,
    'active delivery stop stores one coarse tracking cell'
  );

  -- Transition 3a: delivery stop completed
  SELECT id INTO v_task_type FROM public.task_types WHERE organization_id = v_org AND key = 'route_stop_execute';
  IF v_task_type IS NULL THEN
    INSERT INTO public.task_types (organization_id, key, name, enabled, default_priority, default_queue_key)
    VALUES (v_org, 'route_stop_execute', 'Fixture route stop', true, 50, 'default') RETURNING id INTO v_task_type;
  END IF;
  INSERT INTO public.tasks
    (organization_id, task_type_id, resource_type, resource_id, status, completed_at, priority)
  VALUES (v_org, v_task_type, 'route_stop', v_stop, 'completed', v_time, 50);

  EXECUTE 'SET LOCAL ROLE service_role';
  v_resp := api.public_tracking_live_session_v1(v_input);
  v_tracking := v_resp->'tracking';
  RETURN NEXT ok(
    v_resp->>'ok' = 'true'
    AND v_tracking #>> '{shipment,tracking_number}' = v_tracking_number
    AND v_tracking->'live_delivery' = 'null'::jsonb
    AND v_tracking::text NOT LIKE '%46.6753%'
    AND v_tracking::text NOT LIKE '%24.7136%',
    'completing the delivery stop removes live_delivery immediately'
  );
  RESET ROLE;

  -- Transition 3b: after completion (shipment marked delivered)
  UPDATE public.shipments SET status = 'delivered'
  WHERE id = v_shipment AND client_id = v_client;

  EXECUTE 'SET LOCAL ROLE service_role';
  v_resp := api.public_tracking_live_session_v1(v_input);
  v_tracking := v_resp->'tracking';
  RETURN NEXT ok(
    v_resp->>'ok' = 'true'
    AND v_tracking #>> '{shipment,tracking_number}' = v_tracking_number
    AND v_tracking #>> '{shipment,status}' = 'delivered'
    AND v_tracking->'live_delivery' = 'null'::jsonb
    AND v_tracking::text NOT LIKE '%46.6753%'
    AND v_tracking::text NOT LIKE '%24.7136%',
    'same verified shipment returns null live_delivery and no raw coordinates after completion'
  );
  RESET ROLE;

  RETURN NEXT is(
    (SELECT count(*) FROM public.public_tracking_live_cells
     WHERE client_id = v_client AND shipment_id = v_shipment),
    0::bigint,
    'stored tracking cell is removed after completion'
  );
END;
$$;

SELECT * FROM pg_temp.check_public_tracking_live_lifecycle();
SELECT * FROM finish();
ROLLBACK;
