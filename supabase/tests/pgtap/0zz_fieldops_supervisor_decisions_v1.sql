BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

SELECT plan(63);

CREATE FUNCTION pg_temp.test_fieldops_supervisor_decisions()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_other_org UUID := gen_random_uuid();
  v_supervisor UUID := gen_random_uuid();
  v_other_role UUID := gen_random_uuid();
  v_external_supervisor UUID := gen_random_uuid();
  v_supervisor_role UUID;
  v_permission UUID;
  v_run UUID := gen_random_uuid();
  v_outside_queue UUID := gen_random_uuid();
  v_incident UUID := gen_random_uuid();
  v_cross_tenant_run UUID := gen_random_uuid();
  v_cross_tenant_incident UUID := gen_random_uuid();
  v_clarify_key UUID := gen_random_uuid();
  v_approve_key UUID := gen_random_uuid();
  v_attempt_key UUID := gen_random_uuid();
  v_approve JSONB;
  v_clarify JSONB;
  v_second_clarify JSONB;
  v_answer JSONB;
  v_reject JSONB;
  v_queue JSONB;
  v_statement TEXT := '  Synthetic incident 123' || chr(10) || 'Second line  ';
  v_planned_date DATE := DATE '2026-11-17';
  v_route_fields JSONB := jsonb_build_object(
    'id', 'run:' || v_run, 'kind', 'route_change', 'ref', 'RUN-' || substr(v_run::text, 1, 8),
    'routeStatus', 'pending_review', 'plannedDate', v_planned_date);
  v_incident_fields JSONB := jsonb_build_object(
    'id', 'incident:' || v_incident, 'kind', 'incident', 'incidentType', 'breakdown',
    'severity', 'low', 'statement', v_statement);
  v_read TEXT := 'SELECT api.resolve_fieldops_supervisor_queue_v1()';
  v_submit TEXT := 'SELECT api.submit_fieldops_supervisor_decision_v1(%L, %L, %L, %L)';
  v_approve_run TEXT;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'Supervisor review fixture', 'pgt-review-' || id
  FROM (VALUES (v_org), (v_other_org)) fixture(id);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, org, id || '@example.test', 'Review fixture user', 'driver', 'active', 'tenant'
  FROM (VALUES (v_supervisor, v_org), (v_other_role, v_org), (v_external_supervisor, v_other_org)) fixture(id, org);

  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['supervisor'], NULL);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_other_org, ARRAY['supervisor'], NULL);
  INSERT INTO public.rbac_roles (organization_id, key, name)
  VALUES (v_org, 'loader', 'Loader');

  SELECT id INTO STRICT v_supervisor_role
  FROM public.rbac_roles WHERE organization_id = v_org AND key = 'supervisor';
  SELECT lv.id INTO STRICT v_permission
  FROM public.lookup_values lv
  JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
  WHERE ld.category = 'rbac_permission' AND lv.value = 'fieldops_approvals.decide';

  -- Even an explicit capability on a different active FieldOps persona cannot bypass supervisor scope.
  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  SELECT v_org, id, v_permission FROM public.rbac_roles WHERE organization_id = v_org AND key = 'loader';

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT actor.org, actor.id, role.id
  FROM (VALUES (v_supervisor, v_org, 'supervisor'), (v_other_role, v_org, 'loader'),
               (v_external_supervisor, v_other_org, 'supervisor')) actor(id, org, role_key)
  JOIN public.rbac_roles role ON role.organization_id = actor.org AND role.key = actor.role_key;

  INSERT INTO public.mobile_v2_active_role (user_id, organization_id, role_key)
  VALUES (v_supervisor, v_org, 'supervisor'), (v_other_role, v_org, 'loader'),
         (v_external_supervisor, v_other_org, 'supervisor');

  INSERT INTO public.route_runs (id, organization_id, status, planned_date)
  VALUES (v_run, v_org, 'pending_review', v_planned_date),
         (v_outside_queue, v_org, 'planned', NULL),
         (v_cross_tenant_run, v_other_org, 'pending_review', NULL);

  INSERT INTO public.fieldops_v2_incidents (id, organization_id, reported_by_user_id, type_id, severity, statement)
  VALUES (v_incident, v_org, v_other_role, 'breakdown', 'low', v_statement),
         (v_cross_tenant_incident, v_other_org, v_external_supervisor, 'damage', 'low', NULL);

  v_approve_run := format(v_submit, 'run:' || v_run, 'approve', 'Reviewed', v_attempt_key);

  RETURN NEXT ok(has_function_privilege('authenticated', 'api.submit_fieldops_supervisor_decision_v1(text,text,text,uuid)', 'EXECUTE'),
    'authenticated can call the API wrapper');
  RETURN NEXT ok(NOT has_function_privilege('anon', 'api.submit_fieldops_supervisor_decision_v1(text,text,text,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.submit_fieldops_supervisor_decision_v1(text,text,text,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'api.submit_fieldops_supervisor_decision_v1(text,text,text,uuid)', 'EXECUTE')
    AND NOT has_table_privilege('authenticated', 'public.fieldops_supervisor_decisions', 'SELECT,INSERT,UPDATE,DELETE'),
    'anonymous and service callers lack the write grant and authenticated cannot access the table directly');

  RETURN NEXT ok(
    NOT has_function_privilege('anon', 'public.resolve_fieldops_supervisor_queue_v1(text,jsonb)', 'EXECUTE')
    AND has_function_privilege('authenticated', 'public.resolve_fieldops_supervisor_queue_v1(text,jsonb)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.resolve_fieldops_supervisor_queue_v1(text,jsonb)', 'EXECUTE'),
    'the public queue resolver denies anonymous execute and preserves authenticated and service grants');

  EXECUTE 'SET LOCAL ROLE anon';
  RETURN NEXT throws_ok(v_approve_run, '42501', NULL, 'anonymous cannot call the API wrapper');
  RETURN NEXT throws_ok(replace(v_approve_run, 'api.', 'public.'), '42501', NULL, 'anonymous cannot call the public RPC');
  EXECUTE 'SET LOCAL ROLE service_role';
  RETURN NEXT throws_ok(v_approve_run, '42501', NULL, 'service_role cannot call the API wrapper');
  RETURN NEXT throws_ok(replace(v_approve_run, 'api.', 'public.'), '42501', NULL, 'service_role cannot call the public RPC');

  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_other_role::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_other_role, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(v_approve_run, '42501', NULL, 'same-tenant loader with the decision permission cannot decide');
  RETURN NEXT throws_ok(v_read, '42501', NULL, 'same-tenant loader cannot read queue fields');

  PERFORM set_config('request.jwt.claim.sub', v_external_supervisor::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_external_supervisor, 'role', 'authenticated')::text, true);
  RETURN NEXT ok((api.resolve_fieldops_supervisor_queue_v1()->>'can_decide')::boolean,
    'the other tenant supervisor can decide within their own tenant');
  v_queue := api.resolve_fieldops_supervisor_queue_v1()->'queue';
  RETURN NEXT ok(v_queue @> jsonb_build_array(
    jsonb_build_object('id', 'run:' || v_cross_tenant_run),
    jsonb_build_object('id', 'incident:' || v_cross_tenant_incident)),
    'the other tenant supervisor can read their own pending route and incident');
  RETURN NEXT ok(NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_queue) AS item
    WHERE item->>'id' IN ('run:' || v_run, 'incident:' || v_incident)
       OR item->>'plannedDate' = v_planned_date::text
       OR item->>'incidentType' = v_incident_fields->>'incidentType'
       OR item->>'statement' = v_statement
  ), 'the other tenant queue contains none of the first tenant items, planned date, incident type or statement');
  RETURN NEXT throws_ok(v_approve_run, '42501', NULL, 'a supervisor from another tenant cannot decide this tenant route');

  PERFORM set_config('request.jwt.claim.sub', v_supervisor::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_supervisor, 'role', 'authenticated')::text, true);

  EXECUTE 'RESET ROLE';
  UPDATE public.rbac_user_role_assignments SET revoked_at = now() WHERE user_id = v_supervisor;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(v_approve_run, '42501', NULL, 'revoked supervisor assignment cannot decide');

  EXECUTE 'RESET ROLE';
  UPDATE public.rbac_user_role_assignments SET revoked_at = NULL WHERE user_id = v_supervisor;
  UPDATE public.rbac_roles SET is_active = FALSE WHERE id = v_supervisor_role;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(v_approve_run, '42501', NULL, 'inactive supervisor role cannot decide');

  EXECUTE 'RESET ROLE';
  UPDATE public.rbac_roles SET is_active = TRUE WHERE id = v_supervisor_role;
  UPDATE public.users SET status = 'suspended' WHERE id = v_supervisor;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(v_approve_run, '42501', NULL, 'inactive tenant member cannot decide');

  EXECUTE 'RESET ROLE';
  UPDATE public.users SET status = 'active' WHERE id = v_supervisor;
  UPDATE public.mobile_v2_active_role SET role_key = 'driver' WHERE user_id = v_supervisor;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(api.resolve_fieldops_supervisor_queue_v1()->>'can_decide', 'false',
    'supervisor role holder cannot decide in the active driver persona');
  RETURN NEXT throws_ok(v_approve_run, '42501', NULL, 'supervisor assignment does not bypass the active FieldOps persona');

  EXECUTE 'RESET ROLE';
  UPDATE public.mobile_v2_active_role SET role_key = 'supervisor' WHERE user_id = v_supervisor;
  DELETE FROM public.rbac_role_permissions WHERE role_id = v_supervisor_role AND permission_id = v_permission;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(api.resolve_fieldops_supervisor_queue_v1()->>'can_decide', 'false',
    'a tenant can remove decision access while preserving the supervisor queue');
  v_queue := api.resolve_fieldops_supervisor_queue_v1()->'queue';
  RETURN NEXT ok(v_queue @> jsonb_build_array(v_route_fields),
    'a supervisor without decision access reads the route kind, reference, status code and planned date');
  RETURN NEXT ok(v_queue @> jsonb_build_array(v_incident_fields),
    'a supervisor without decision access reads the incident type, severity code and exact statement');
  RETURN NEXT throws_ok(v_approve_run, '42501', NULL, 'an active supervisor without the decision capability cannot decide');

  EXECUTE 'RESET ROLE';
  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  VALUES (v_org, v_supervisor_role, v_permission);
  UPDATE public.users SET user_type = 'account_manager' WHERE id = v_supervisor;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(v_approve_run, '42501', NULL, 'a supervisor without routes read cannot decide');
  EXECUTE 'RESET ROLE';
  UPDATE public.users SET user_type = 'driver' WHERE id = v_supervisor;
  EXECUTE 'SET LOCAL ROLE authenticated';

  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', v_supervisor, 'role', 'authenticated', 'organization_id', v_other_org)::text, true);
  RETURN NEXT throws_ok(v_approve_run, '42501', NULL, 'a mismatched tenant claim cannot decide');
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_supervisor, 'role', 'authenticated')::text, true);

  RETURN NEXT is(api.resolve_fieldops_supervisor_queue_v1()->>'can_decide', 'true',
    'an active tenant supervisor with the decision capability can decide');
  RETURN NEXT ok(public.user_can_write() IS FALSE, 'fixture lacks broad system write');

  v_queue := api.resolve_fieldops_supervisor_queue_v1()->'queue';
  RETURN NEXT ok(v_queue @> jsonb_build_array(jsonb_build_object('id', 'run:' || v_run)),
    'pending route begins in the approvals queue');
  RETURN NEXT ok(v_queue @> jsonb_build_array(jsonb_build_object('id', 'incident:' || v_incident)),
    'incident begins in the approvals queue');

  RETURN NEXT ok(v_queue @> jsonb_build_array(v_route_fields),
    'route read returns kind, reference, status code and planned date');
  RETURN NEXT ok(v_queue @> jsonb_build_array(v_incident_fields),
    'incident read returns its type, severity code and exact statement');
  RETURN NEXT ok(v_queue @> jsonb_build_array(jsonb_build_object(
    'id', 'run:' || v_run,
    'detail', 'Route run awaiting review · pending_review · ' || v_planned_date::text)),
    'legacy route detail remains available to previous FieldOps releases');
  RETURN NEXT ok(v_queue @> jsonb_build_array(jsonb_build_object(
    'id', 'incident:' || v_incident,
    'detail', 'breakdown · severity low · ' || btrim(v_statement))),
    'legacy incident detail remains available to previous FieldOps releases');

  RETURN NEXT throws_ok(format(v_submit, 'run:' || v_cross_tenant_run, 'approve', 'Reviewed', v_attempt_key),
    '42501', NULL, 'supervisor cannot decide a route in another tenant');
  RETURN NEXT throws_ok(format(v_submit, 'incident:' || v_cross_tenant_incident, 'answer', 'Reply', v_attempt_key),
    '42501', NULL, 'supervisor cannot answer an incident in another tenant');
  RETURN NEXT throws_ok(format(v_submit, 'run:' || v_outside_queue, 'reject', 'Reviewed', v_attempt_key),
    '42501', NULL, 'supervisor cannot decide a non-pending route in their tenant');
  RETURN NEXT throws_ok(format(v_submit, 'incident:' || gen_random_uuid(), 'reject', 'Reviewed', v_attempt_key),
    '42501', NULL, 'supervisor cannot decide a missing queue item');
  RETURN NEXT throws_ok(format(v_submit, 'run:' || v_run, 'approve', chr(9) || ' ' || chr(10), v_attempt_key),
    '22023', NULL, 'whitespace alone is not a reason');
  RETURN NEXT throws_ok(format(v_submit, 'run:' || v_run, 'discard', 'Reviewed', v_attempt_key),
    '22023', NULL, 'holds actions cannot be used in the approvals queue');
  RETURN NEXT throws_ok(format(v_submit, 'incident:not-a-uuid', 'reject', 'Reviewed', v_attempt_key),
    '22023', NULL, 'invalid item references are rejected as input errors');
  RETURN NEXT throws_ok(format(v_submit, 'run:' || v_run, 'answer', 'Unexpected answer', v_attempt_key),
    '22023', NULL, 'answers require an open clarification request');
  RETURN NEXT throws_ok(format(v_submit, 'run:' || v_run, 'approve', 'Reviewed', NULL),
    '22023', NULL, 'each write requires a request key');

  v_clarify := api.submit_fieldops_supervisor_decision_v1('run:' || v_run, 'clarify', 'Need a departure time', v_clarify_key);
  RETURN NEXT is(v_clarify->>'action', 'clarify', 'supervisor can request clarification on a route');
  RETURN NEXT ok((api.resolve_fieldops_supervisor_queue_v1()->'queue') @> jsonb_build_array(
    jsonb_build_object('id', 'run:' || v_run, 'reviewState', 'clarify')),
    'a fresh Approvals read shows the route as clarification requested');
  RETURN NEXT ok(EXISTS (
    SELECT 1 FROM api.resolve_fieldops_tasks_v1('supervisor') task WHERE task.task_id = 'run:' || v_run
  ), 'a fresh Tasks read keeps the route in review while clarification is open');

  v_second_clarify := api.submit_fieldops_supervisor_decision_v1('run:' || v_run, 'clarify', 'Need a departure time', gen_random_uuid());
  RETURN NEXT isnt(v_second_clarify->>'decision_log_id', v_clarify->>'decision_log_id',
    'a second clarification request is recorded even with the same reason');
  RETURN NEXT ok((api.resolve_fieldops_supervisor_queue_v1()->'queue') @> jsonb_build_array(
    jsonb_build_object('id', 'run:' || v_run, 'reviewState', 'clarify')),
    'a fresh Approvals read keeps the item open after a second request');
  RETURN NEXT is(api.submit_fieldops_supervisor_decision_v1('run:' || v_run, 'clarify', 'Need a departure time', v_clarify_key),
    v_clarify, 'retrying the first request after the second request returns only the first receipt');

  v_answer := api.submit_fieldops_supervisor_decision_v1('run:' || v_run, 'answer', 'Departs on schedule', gen_random_uuid());
  RETURN NEXT ok((api.resolve_fieldops_supervisor_queue_v1()->'queue') @> jsonb_build_array(
    jsonb_build_object('id', 'run:' || v_run, 'reviewState', 'answer')),
    'a fresh Approvals read shows the recorded answer and keeps the route open');

  v_approve := api.submit_fieldops_supervisor_decision_v1('run:' || v_run, 'approve', '  Route verified  ', v_approve_key);
  RETURN NEXT is(v_approve->>'action', 'approve', 'supervisor can approve a route after clarification');
  RETURN NEXT is(api.submit_fieldops_supervisor_decision_v1('run:' || v_run, 'approve', 'Route verified', v_approve_key), v_approve,
    'same key, actor and payload replay the original receipt');
  RETURN NEXT throws_ok(format(v_submit, 'run:' || v_run, 'reject', 'Changed decision', v_attempt_key),
    '23505', NULL, 'a final disposition cannot be overwritten');
  RETURN NEXT throws_ok(format(v_submit, 'run:' || v_run, 'approve', 'Changed reason', v_approve_key),
    '23505', NULL, 'a request key cannot be reused with a changed reason');

  PERFORM api.submit_fieldops_supervisor_decision_v1('incident:' || v_incident, 'clarify', 'Need the incident time', gen_random_uuid());
  RETURN NEXT ok((api.resolve_fieldops_supervisor_queue_v1()->'queue') @> jsonb_build_array(
    jsonb_build_object('id', 'incident:' || v_incident, 'reviewState', 'clarify')),
    'a fresh Approvals read shows the incident as clarification requested');
  PERFORM api.submit_fieldops_supervisor_decision_v1('incident:' || v_incident, 'answer', 'Time confirmed', gen_random_uuid());
  v_reject := api.submit_fieldops_supervisor_decision_v1('incident:' || v_incident, 'reject', 'Repeated report', gen_random_uuid());
  RETURN NEXT is(v_reject->>'action', 'reject', 'supervisor can reject an incident after clarification');
  RETURN NEXT is(api.resolve_fieldops_supervisor_queue_v1()->'queue', '[]'::JSONB,
    'a fresh Approvals read omits both final dispositions and out-of-scope items');
  RETURN NEXT ok(NOT EXISTS (
    SELECT 1 FROM api.resolve_fieldops_tasks_v1('supervisor') task WHERE task.task_id = 'run:' || v_run
  ), 'a fresh Tasks read no longer offers a decided route for review');

  EXECUTE 'RESET ROLE';
  RETURN NEXT is((SELECT action FROM public.fieldops_supervisor_decisions
    WHERE organization_id = v_org AND resource_type = 'fieldops_incident' AND resource_id = v_incident),
    'reject', 'the final disposition replaces clarification in durable queue state');
  RETURN NEXT is((SELECT count(*)::INTEGER FROM public.decision_log
    WHERE organization_id = v_org AND decision_category = 'fieldops_supervisor_decision'), 7,
    'all seven steps produce exactly one audit row each');
  RETURN NEXT ok((SELECT bool_and(
      decision_inputs->>'actor_user_id' = v_supervisor::TEXT AND timestamp >= transaction_timestamp()
    ) FROM public.decision_log
    WHERE organization_id = v_org AND decision_category = 'fieldops_supervisor_decision'),
    'every audit row has the authenticated recorder and server time');
  RETURN NEXT ok(EXISTS (
    SELECT 1 FROM public.decision_log
    WHERE organization_id = v_org AND id = (v_approve->>'decision_log_id')::UUID
      AND resource_type = 'route_run' AND resource_id = v_run AND decision_outcome = 'approve'
      AND decision_reason = 'Route verified' AND decision_inputs->>'actor_user_id' = v_supervisor::TEXT
  ), 'route decision provenance binds the resource, trimmed reason and authenticated actor');
  RETURN NEXT is((SELECT count(*)::INTEGER FROM public.decision_log
    WHERE organization_id = v_org AND resource_type = 'route_run' AND resource_id = v_run
      AND decision_outcome = 'clarify' AND decision_reason = 'Need a departure time'
      AND id IN ((v_clarify->>'decision_log_id')::UUID, (v_second_clarify->>'decision_log_id')::UUID)),
    2, 'both clarification receipts have independent audit rows for the same resource and reason');
  RETURN NEXT ok(EXISTS (
    SELECT 1 FROM public.decision_log
    WHERE organization_id = v_org AND id = (v_answer->>'decision_log_id')::UUID
      AND resource_type = 'route_run' AND resource_id = v_run AND decision_outcome = 'answer'
      AND decision_reason = 'Departs on schedule' AND decision_inputs->>'actor_user_id' = v_supervisor::TEXT
  ), 'clarification answer retains the answer and authenticated recorder');
  RETURN NEXT ok(EXISTS (
    SELECT 1 FROM public.decision_log
    WHERE organization_id = v_org AND id = (v_reject->>'decision_log_id')::UUID
      AND resource_type = 'fieldops_incident' AND resource_id = v_incident AND decision_outcome = 'reject'
      AND decision_reason = 'Repeated report' AND decision_inputs->>'actor_user_id' = v_supervisor::TEXT
  ), 'rejection retains its reason and audit actor');
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_supervisor_decisions();
SELECT * FROM finish();
ROLLBACK;
