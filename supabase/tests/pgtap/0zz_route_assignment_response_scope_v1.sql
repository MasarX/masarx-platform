-- pgTAP: an assignment response reaches only route runs of the caller's organization.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(8);

CREATE FUNCTION pg_temp.act_as(p_user UUID) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', p_user::text, TRUE),
         set_config('request.jwt.claim.role', 'authenticated', TRUE),
         set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, TRUE);
$$;

CREATE FUNCTION pg_temp.test_route_assignment_response_scope()
RETURNS SETOF TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_org UUID := gen_random_uuid();
  v_other_org UUID := gen_random_uuid();
  v_branch UUID := gen_random_uuid();
  v_ops UUID := gen_random_uuid();
  v_driver UUID := gen_random_uuid();
  v_other_ops UUID := gen_random_uuid();
  v_run UUID := gen_random_uuid();
  v_missing UUID := gen_random_uuid();
  v_status TEXT;
BEGIN
  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'Response scope A', 'response-scope-a-' || v_org::text),
    (v_other_org, 'Response scope B', 'response-scope-b-' || v_other_org::text);
  INSERT INTO public.branches (id, organization_id, code, name)
  VALUES (v_branch, v_org, 'rsa-' || left(v_org::text, 6), 'Response scope branch');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type) VALUES
    (v_ops, v_org, v_ops::text || '@example.invalid', 'Dispatcher A', 'ops_admin', 'active', 'tenant'),
    (v_driver, v_org, v_driver::text || '@example.invalid', 'Driver A', 'driver', 'active', 'tenant'),
    (v_other_ops, v_other_org, v_other_ops::text || '@example.invalid', 'Dispatcher B', 'ops_admin', 'active', 'tenant');
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date)
  VALUES (v_run, v_org, v_branch, v_driver, 'planned', CURRENT_DATE);
  INSERT INTO public.route_run_assignments (
    organization_id, route_run_id, assignment_status, assignment_mode, assignment_version, driver_user_id, assigned_by_user_id, assigned_at
  ) VALUES (v_org, v_run, 'assigned', 'internal_driver', 1, v_driver, v_ops, now());

  PERFORM pg_temp.act_as(v_other_ops);
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(public.user_has_resource_capability_v1('routes', 'write', 'tenant', v_other_org),
    'the other organization''s dispatcher may change routes at home');
  RETURN NEXT throws_ok(
    format($q$SELECT * FROM api.respond_route_run_assignment_v1(jsonb_build_object('route_run_id', %L, 'response_status', 'refused', 'refusal_reason', 'x'))$q$, v_run),
    '23503', format('respond_route_run_assignment_v1 route_run %s not found', v_run),
    'a dispatcher cannot refuse an assignment of another organization');
  RETURN NEXT throws_ok(
    format($q$SELECT * FROM api.respond_route_run_assignment_v1(jsonb_build_object('route_run_id', %L, 'response_status', 'acknowledged'))$q$, v_missing),
    '23503', format('respond_route_run_assignment_v1 route_run %s not found', v_missing),
    'a run that does not exist gets the same answer');
  RESET ROLE;
  RETURN NEXT is(
    (SELECT assignment_status || ':' || assignment_version FROM public.route_run_assignments WHERE route_run_id = v_run),
    'assigned:1', 'the assignment did not change');

  PERFORM set_config('request.jwt.claim.sub', '', TRUE), set_config('request.jwt.claim.role', '', TRUE), set_config('request.jwt.claims', '{}', TRUE);
  RETURN NEXT throws_ok(
    format($q$SELECT * FROM public.respond_route_run_assignment_v1(jsonb_build_object('route_run_id', %L, 'response_status', 'acknowledged'))$q$, v_run),
    '42501', 'respond_route_run_assignment_v1 requires authenticated user',
    'a call without a signed-in person is refused before the run is looked up');

  PERFORM pg_temp.act_as(v_driver);
  SET LOCAL ROLE authenticated;
  SELECT r.assignment_status INTO v_status FROM api.respond_route_run_assignment_v1(
    jsonb_build_object('route_run_id', v_run, 'response_status', 'acknowledged')) r;
  RETURN NEXT is(v_status, 'acknowledged', 'the assigned driver still acknowledges');
  RESET ROLE;

  PERFORM pg_temp.act_as(v_ops);
  SET LOCAL ROLE authenticated;
  SELECT r.assignment_status INTO v_status FROM api.respond_route_run_assignment_v1(
    jsonb_build_object('route_run_id', v_run, 'response_status', 'accepted')) r;
  RETURN NEXT is(v_status, 'accepted', 'a dispatcher of the same organization still answers');
  RESET ROLE;
  RETURN NEXT is(
    (SELECT responded_by_user_id FROM public.route_run_assignments WHERE route_run_id = v_run),
    v_ops, 'the answer records who gave it');
END;
$$;

SELECT * FROM pg_temp.test_route_assignment_response_scope();
SELECT * FROM finish();
ROLLBACK;
