BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(3);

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
    (dispatcher_user, own_org, dispatcher_user || '@example.test', 'Pickup Count Dispatcher', 'ops_admin', 'active', 'tenant');

  SELECT policy INTO STRICT access_policy FROM public.resolve_access_control_policy_v1('tenant', own_org, FALSE);
  SELECT version INTO STRICT policy_version FROM public.schema_registry
    WHERE category = 'access_control_policy' AND is_active ORDER BY version DESC LIMIT 1;
  access_policy := jsonb_set(access_policy, '{roles}', access_policy->'roles' ||
    '[{"key":"pickup_count_test_dispatcher","capability_keys":["shipments.read","route_plans.read","routes.read"]}]'::jsonb);
  access_policy := jsonb_set(access_policy, '{assignments}', COALESCE(access_policy->'assignments', '{}'::jsonb) ||
    jsonb_build_object('user_id', COALESCE(access_policy#>'{assignments,user_id}', '{}'::jsonb) ||
      jsonb_build_object(dispatcher_user::text, jsonb_build_array('pickup_count_test_dispatcher'))));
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
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.test_dashboard_dispatch_pickups();
SELECT * FROM finish();
ROLLBACK;
