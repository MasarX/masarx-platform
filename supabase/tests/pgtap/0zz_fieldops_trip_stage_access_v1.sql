-- advance_fieldops_trip_stage_v1: only the trip's own driver, or a tenant user
-- with routes.write, may move a trip; a request key answers only its first use.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

SELECT plan(18);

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

CREATE FUNCTION pg_temp.test_fieldops_trip_stage_access_v1()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  org_a UUID := gen_random_uuid();
  org_b UUID := gen_random_uuid();
  client_a UUID := gen_random_uuid();
  hub_a UUID := gen_random_uuid();
  own_driver UUID := gen_random_uuid();
  other_driver UUID := gen_random_uuid();
  dispatcher UUID := gen_random_uuid();
  loader UUID := gen_random_uuid();
  no_role UUID := gen_random_uuid();
  client_user UUID := gen_random_uuid();
  outside_dispatcher UUID := gen_random_uuid();
  trip UUID := gen_random_uuid();
  second_trip UUID := gen_random_uuid();
  unassigned_trip UUID := gen_random_uuid();
  key_1 UUID := gen_random_uuid();
  key_2 UUID := gen_random_uuid();
  first_answer JSONB;
  replay JSONB;
  v_call TEXT;
  v_actor RECORD;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'FieldOps trip access fixture', 'pgt-stage-' || id FROM (VALUES (org_a), (org_b)) o(id);
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (client_a, org_a, 'Fixture client', 'pgt-stage-' || client_a, 'active');
  INSERT INTO public.branches (id, organization_id, name, code, timezone)
  VALUES (hub_a, org_a, 'Fixture hub', 'pgt-' || left(hub_a::text, 8), 'UTC');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, org, id || '@example.test', 'FieldOps fixture user', 'driver', 'active', 'tenant'
  FROM (VALUES (own_driver, org_a), (other_driver, org_a), (dispatcher, org_a), (loader, org_a),
    (no_role, org_a), (client_user, org_a), (outside_dispatcher, org_b)) actor(id, org);
  PERFORM public.provision_rbac_roles_from_templates_v1(org_a, ARRAY['driver', 'ops_admin', 'warehouse_operator'], dispatcher);
  PERFORM public.provision_rbac_roles_from_templates_v1(org_b, ARRAY['ops_admin'], outside_dispatcher);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT r.organization_id, actor.id, r.id
  FROM (VALUES (own_driver, org_a, 'driver'), (other_driver, org_a, 'driver'), (dispatcher, org_a, 'ops_admin'),
    (loader, org_a, 'warehouse_operator'), (client_user, org_a, 'ops_admin'), (outside_dispatcher, org_b, 'ops_admin')
  ) actor(id, org, key)
  JOIN public.rbac_roles r ON r.organization_id = actor.org AND r.key = actor.key;
  UPDATE public.users SET access_scope_type = 'client', access_scope_id = client_a WHERE id = client_user;
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date, metadata) VALUES
    (trip, org_a, hub_a, own_driver, 'planned', CURRENT_DATE, '{"kind":"linehaul"}'),
    (second_trip, org_a, hub_a, own_driver, 'planned', CURRENT_DATE, '{"kind":"linehaul"}'),
    (unassigned_trip, org_a, hub_a, NULL, 'planned', CURRENT_DATE, '{"kind":"linehaul"}');

  EXECUTE 'SET LOCAL ROLE authenticated';
  v_call := format('SELECT api.advance_fieldops_trip_stage_v1(%L, ''gate-in'', NULL, gen_random_uuid())', trip);
  FOR v_actor IN SELECT * FROM (VALUES
    (other_driver, 'another driver of the tenant is refused'),
    (loader, 'a loader is refused'),
    (no_role, 'a tenant user without a role is refused'),
    (client_user, 'a client user is refused, whatever role they hold'),
    (outside_dispatcher, 'a dispatcher of another tenant is refused')
  ) a(id, label) LOOP
    PERFORM pg_temp.act_as(v_actor.id);
    RETURN NEXT throws_ok(v_call, '42501', NULL, v_actor.label);
  END LOOP;
  PERFORM pg_temp.act_as(own_driver);
  RETURN NEXT throws_ok(
    format('SELECT api.advance_fieldops_trip_stage_v1(%L, ''gate-in'', NULL, gen_random_uuid())', unassigned_trip),
    '42501', NULL, 'a trip without a driver belongs to no driver');
  EXECUTE 'SET LOCAL ROLE anon';
  RETURN NEXT throws_ok(v_call, '42501', NULL, 'anon is refused');
  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.route_runs WHERE organization_id = org_a AND metadata ? 'stage'),
    'a refused call changes nothing');
  EXECUTE 'SET LOCAL ROLE authenticated';

  PERFORM pg_temp.act_as(own_driver);
  first_answer := api.advance_fieldops_trip_stage_v1(trip, 'gate-in', NULL, key_1);
  RETURN NEXT is(first_answer->>'state', 'gate-in', 'the trip''s own driver advances it');
  PERFORM pg_temp.act_as(dispatcher);
  RETURN NEXT is(api.advance_fieldops_trip_stage_v1(trip, 'loading', NULL, key_2)->>'state', 'loading',
    'a dispatcher with routes.write advances it');
  RETURN NEXT is(api.advance_fieldops_trip_stage_v1(unassigned_trip, 'gate-in', NULL, gen_random_uuid())->>'state', 'gate-in',
    'a dispatcher advances a trip that has no driver');

  RETURN NEXT throws_ok(
    format('SELECT api.advance_fieldops_trip_stage_v1(%L, ''gate-in'', NULL, %L)', trip, key_1),
    '23505', NULL, 'another person cannot replay a key');
  PERFORM pg_temp.act_as(own_driver);
  RETURN NEXT throws_ok(
    format('SELECT api.advance_fieldops_trip_stage_v1(%L, ''gate-in'', NULL, %L)', second_trip, key_1),
    '23505', NULL, 'a key cannot be reused for another trip');
  RETURN NEXT throws_ok(
    format('SELECT api.advance_fieldops_trip_stage_v1(%L, ''sealed'', NULL, %L)', trip, key_1),
    '23505', NULL, 'a key cannot be reused for another stage');

  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.route_runs SET driver_user_id = other_driver WHERE id = trip;
  UPDATE public.route_runs SET status = 'canceled' WHERE id = second_trip;
  EXECUTE 'SET LOCAL ROLE authenticated';
  replay := api.advance_fieldops_trip_stage_v1(trip, 'gate-in', NULL, key_1);
  RETURN NEXT ok(replay->>'state' = 'replayed' AND replay->>'decision_log_id' = first_answer->>'decision_log_id',
    'a retry still gets its first answer after the trip changes driver');
  RETURN NEXT throws_ok(
    format('SELECT api.advance_fieldops_trip_stage_v1(%L, ''sealed'', NULL, gen_random_uuid())', trip),
    '42501', NULL, 'the former driver can no longer advance it');
  RETURN NEXT throws_ok(
    format('SELECT api.advance_fieldops_trip_stage_v1(%L, ''gate-in'', NULL, gen_random_uuid())', second_trip),
    'P0001', NULL, 'a canceled trip does not advance');

  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT is((SELECT metadata->>'stage' FROM public.route_runs WHERE id = trip), 'loading',
    'replays and refusals leave the stage where the last allowed call put it');
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_trip_stage_access_v1();
SELECT * FROM finish();
ROLLBACK;
