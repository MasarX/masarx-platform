BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

SELECT plan(23);

CREATE FUNCTION pg_temp.test_fieldops_supervisor_decisions()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_other_org UUID := gen_random_uuid();
  v_supervisor UUID := gen_random_uuid();
  v_other_role UUID := gen_random_uuid();
  v_run UUID := gen_random_uuid();
  v_outside_queue UUID := gen_random_uuid();
  v_incident UUID := gen_random_uuid();
  v_second_incident UUID := gen_random_uuid();
  v_cross_tenant_run UUID := gen_random_uuid();
  v_approve JSONB;
  v_clarify JSONB;
  v_reject JSONB;
  v_queue JSONB;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'Supervisor review fixture', 'pgt-review-' || id
  FROM (VALUES (v_org), (v_other_org)) fixture(id);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, v_org, id || '@example.test', 'Review fixture user', 'ops_admin', 'active', 'tenant'
  FROM (VALUES (v_supervisor), (v_other_role)) fixture(id);

  INSERT INTO public.rbac_roles (organization_id, key, name)
  VALUES (v_org, 'supervisor', 'Supervisor'), (v_org, 'loader', 'Loader');
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT v_org, actor.id, role.id
  FROM (VALUES (v_supervisor, 'supervisor'), (v_other_role, 'loader')) actor(id, role_key)
  JOIN public.rbac_roles role ON role.organization_id = v_org AND role.key = actor.role_key;

  INSERT INTO public.mobile_v2_active_role (user_id, organization_id, role_key)
  VALUES (v_supervisor, v_org, 'supervisor'), (v_other_role, v_org, 'loader');

  INSERT INTO public.route_runs (id, organization_id, status)
  VALUES (v_run, v_org, 'pending_review'), (v_outside_queue, v_org, 'planned'),
         (v_cross_tenant_run, v_other_org, 'pending_review');

  INSERT INTO public.fieldops_v2_incidents (id, organization_id, reported_by_user_id, type_id, severity)
  VALUES (v_incident, v_org, v_other_role, 'breakdown', 'low'),
         (v_second_incident, v_org, v_other_role, 'breakdown', 'low');

  RETURN NEXT ok(has_function_privilege('authenticated', 'api.submit_fieldops_supervisor_decision_v1(text,text,text)', 'EXECUTE'),
    'authenticated can call the API wrapper');
  RETURN NEXT ok(NOT has_function_privilege('anon', 'api.submit_fieldops_supervisor_decision_v1(text,text,text)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.submit_fieldops_supervisor_decision_v1(text,text,text)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'api.submit_fieldops_supervisor_decision_v1(text,text,text)', 'EXECUTE')
    AND NOT has_table_privilege('authenticated', 'public.fieldops_supervisor_decisions', 'SELECT,INSERT,UPDATE,DELETE'),
    'anonymous and service callers lack the write grant and authenticated cannot read or write the decision table directly');

  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_other_role::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_other_role, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_supervisor_decision_v1(%L, %L, %L)', 'run:' || v_run, 'approve', 'Reviewed'),
    '42501', NULL, 'a loader with tenant access cannot decide a supervisor item');

  PERFORM set_config('request.jwt.claim.sub', v_supervisor::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_supervisor, 'role', 'authenticated')::text, true);

  v_queue := api.resolve_fieldops_supervisor_queue_v1()->'queue';
  RETURN NEXT ok(v_queue @> jsonb_build_array(jsonb_build_object('id', 'run:' || v_run)),
    'pending route begins in the approvals queue');
  RETURN NEXT ok(v_queue @> jsonb_build_array(jsonb_build_object('id', 'incident:' || v_incident)),
    'incident begins in the approvals queue');

  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_supervisor_decision_v1(%L, %L, %L)', 'run:' || v_cross_tenant_run, 'approve', 'Reviewed'),
    '42501', NULL, 'supervisor cannot decide a route in another tenant');
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_supervisor_decision_v1(%L, %L, %L)', 'run:' || v_outside_queue, 'reject', 'Reviewed'),
    '42501', NULL, 'supervisor cannot decide a non-pending route in their tenant');
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_supervisor_decision_v1(%L, %L, %L)', 'incident:' || gen_random_uuid(), 'reject', 'Reviewed'),
    '42501', NULL, 'supervisor cannot decide a missing queue item');
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_supervisor_decision_v1(%L, %L, %L)', 'run:' || v_run, 'approve', chr(9) || ' ' || chr(10)),
    '22023', NULL, 'whitespace alone is not a reason');
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_supervisor_decision_v1(%L, %L, %L)', 'run:' || v_run, 'discard', 'Reviewed'),
    '22023', NULL, 'holds actions cannot be used in the approvals queue');
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_supervisor_decision_v1(%L, %L, %L)', 'incident:not-a-uuid', 'reject', 'Reviewed'),
    '22023', NULL, 'invalid item references are rejected as input errors');

  v_approve := api.submit_fieldops_supervisor_decision_v1('run:' || v_run, 'approve', '  Route verified  ');
  v_clarify := api.submit_fieldops_supervisor_decision_v1('incident:' || v_incident, 'clarify', 'Need a departure time');
  v_reject := api.submit_fieldops_supervisor_decision_v1('incident:' || v_second_incident, 'reject', 'Repeated report');

  RETURN NEXT is(v_approve->>'action', 'approve', 'supervisor can approve a pending route');
  RETURN NEXT is(v_clarify->>'action', 'clarify', 'supervisor can request clarification on an incident');
  RETURN NEXT is(v_reject->>'action', 'reject', 'supervisor can reject an incident');
  RETURN NEXT is(api.submit_fieldops_supervisor_decision_v1('run:' || v_run, 'approve', 'Route verified'), v_approve,
    'same actor and payload replay the original receipt');
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_supervisor_decision_v1(%L, %L, %L)', 'run:' || v_run, 'reject', 'Changed decision'),
    '23505', NULL, 'different disposition cannot overwrite a committed one');

  v_queue := api.resolve_fieldops_supervisor_queue_v1()->'queue';
  RETURN NEXT is(v_queue, '[]'::JSONB, 'a fresh approvals read omits all decided items and out-of-scope items');
  RETURN NEXT ok(NOT EXISTS (
    SELECT 1 FROM api.resolve_fieldops_tasks_v1('supervisor') task WHERE task.task_id = 'run:' || v_run
  ), 'a fresh Tasks read no longer offers a decided route for review');

  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT is((SELECT action FROM public.fieldops_supervisor_decisions
    WHERE organization_id = v_org AND resource_type = 'fieldops_incident' AND resource_id = v_incident),
    'clarify', 'the exact disposition remains available in durable queue state');
  RETURN NEXT is((SELECT count(*)::INTEGER FROM public.decision_log
    WHERE organization_id = v_org AND decision_category = 'fieldops_supervisor_decision'), 3,
    'the three decisions produce exactly three audit rows');
  RETURN NEXT ok(EXISTS (
    SELECT 1 FROM public.decision_log
    WHERE organization_id = v_org AND id = (v_approve->>'decision_log_id')::UUID
      AND resource_type = 'route_run' AND resource_id = v_run AND decision_outcome = 'approve'
      AND decision_reason = 'Route verified' AND decision_inputs->>'actor_user_id' = v_supervisor::TEXT
  ), 'route decision provenance binds the resource, trimmed reason and authenticated actor');
  RETURN NEXT ok(EXISTS (
    SELECT 1 FROM public.decision_log
    WHERE organization_id = v_org AND id = (v_clarify->>'decision_log_id')::UUID
      AND resource_type = 'fieldops_incident' AND resource_id = v_incident AND decision_outcome = 'clarify'
      AND decision_reason = 'Need a departure time' AND decision_inputs->>'actor_user_id' = v_supervisor::TEXT
  ), 'incident decision retains its disposition and audit actor');
  RETURN NEXT ok(EXISTS (
    SELECT 1 FROM public.decision_log
    WHERE organization_id = v_org AND id = (v_reject->>'decision_log_id')::UUID
      AND resource_type = 'fieldops_incident' AND resource_id = v_second_incident AND decision_outcome = 'reject'
      AND decision_reason = 'Repeated report' AND decision_inputs->>'actor_user_id' = v_supervisor::TEXT
  ), 'rejection retains its reason and audit actor');
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_supervisor_decisions();
SELECT * FROM finish();
ROLLBACK;
