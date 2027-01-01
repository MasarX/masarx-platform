-- ACC-04. Use one transaction clock for grant, renewal, and both expiry paths.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(38);

CREATE FUNCTION pg_temp.test_jit_windows() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  org_id uuid := gen_random_uuid();
  other_org uuid := gen_random_uuid();
  target uuid := gen_random_uuid();
  approver uuid := gen_random_uuid();
  other_user uuid := gen_random_uuid();
  other_role uuid := gen_random_uuid();
  indefinite uuid := gen_random_uuid();
  original uuid;
  renewed uuid;
  scheduled uuid;
  first_request uuid := gen_random_uuid();
  renewal uuid := gen_random_uuid();
  invalid uuid := gen_random_uuid();
  review jsonb := jsonb_build_object('request_id', renewal, 'decision', 'approved');
  apply_invalid text := format('UPDATE public.capability_grant_requests SET status = ''approved'' WHERE id = %L', invalid);
  result jsonb;
  sweep text;
  cutoff timestamptz := now() + interval '7 hours';
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT ok(NOT EXISTS (SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) AS roles(name)
    WHERE has_table_privilege(name, 'public.rbac_effective_assignments_v1', 'SELECT')
       OR has_function_privilege(name, 'public.rbac_expire_locked_assignments_v1(uuid[],timestamptz)', 'EXECUTE')),
    'the assignment projection and locked expiry helper are internal');
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'JIT fixture', 'jit-' || id FROM (VALUES (org_id), (other_org)) o(id);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type)
  SELECT id, org, id || '@example.test', 'JIT fixture', kind, 'tenant' FROM (VALUES
    (target, org_id, 'client_admin'), (approver, org_id, 'ops_admin'), (other_user, other_org, 'client_admin')
  ) u(id, org, kind);
  INSERT INTO public.rbac_roles (id, organization_id, key, name) VALUES (other_role, other_org, 'jit_other', 'Other');
  INSERT INTO public.rbac_user_role_assignments (id, organization_id, user_id, role_id)
  VALUES (indefinite, other_org, other_user, other_role);
  RETURN NEXT ok((SELECT effective_from = assigned_at AND effective_to IS NULL
    FROM public.rbac_user_role_assignments WHERE id = indefinite), 'legacy grants default to immediate indefinite access');

  RETURN NEXT throws_ok(format('UPDATE public.rbac_user_role_assignments SET scope_node_id = gen_random_uuid() WHERE id = %L',
    indefinite), '23514', NULL, 'unvalidated scope cannot be attached to an assignment');
  INSERT INTO public.capability_grant_requests
    (id, organization_id, requested_by, target_user_id, capability_key, reason, status, metadata)
  VALUES (first_request, org_id, target, target, 'shipments.write', 'Original', 'pending', '{"duration_hours":4}'),
         (invalid, org_id, target, other_user, 'shipments.write', 'Invalid', 'pending',
          jsonb_build_object('duration_hours', 4, 'approved_assignment_id', indefinite));
  RETURN NEXT throws_ok(apply_invalid, '23503', NULL, 'approval rejects a foreign assignment');
  RETURN NEXT is((SELECT status FROM public.capability_grant_requests WHERE id = invalid), 'pending',
    'cross-tenant approval leaves the request pending');

  PERFORM set_config('request.jwt.claim.sub', approver::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  result := public.ui_review_capability_grant_request_v1(review || jsonb_build_object('request_id', first_request));
  original := (result->>'rbac_user_role_assignment_id')::uuid;
  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT is((SELECT effective_to FROM public.rbac_user_role_assignments WHERE id = original),
    now() + interval '4 hours', 'approval applies the full duration');
  RETURN NEXT is((SELECT metadata->>'duration_hours' FROM public.rbac_user_role_assignments WHERE id = original),
    '4', 'assignment metadata retains the approved duration');
  UPDATE public.capability_grant_requests SET target_user_id = approver,
    metadata = metadata || jsonb_build_object('approved_assignment_id', original) WHERE id = invalid;
  RETURN NEXT throws_ok(apply_invalid, '23503', NULL, 'approval cannot change another user’s assignment');
  UPDATE public.capability_grant_requests SET target_user_id = NULL WHERE id = invalid;
  RETURN NEXT throws_ok(apply_invalid, '23503', NULL, 'a missing target is not a wildcard');
  RETURN NEXT throws_ok(format('UPDATE public.rbac_user_role_assignments SET effective_to = effective_from WHERE id = %L',
    original), '23514', NULL, 'an empty window is rejected');

  PERFORM set_config('request.jwt.claim.sub', target::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(public.user_has_permission_v1('shipments.write', org_id), 'permission starts at effective_from');
  RETURN NEXT is(public.user_has_permission_v1('shipments.write', other_org), false, 'permission cannot cross tenants');
  RETURN NEXT throws_ok('SELECT public.expire_rbac_user_role_assignments_v1()', '42501', NULL, 'tenant cannot sweep');
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.rbac_user_role_assignments SET effective_from = now() + interval '1 microsecond' WHERE id = original;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(public.user_has_permission_v1('shipments.write', org_id), false, 'denied immediately before start');
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.rbac_user_role_assignments SET effective_from = now() - interval '1 hour',
    effective_to = now() + interval '1 microsecond' WHERE id = original;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(public.user_has_permission_v1('shipments.write', org_id), 'allowed immediately before end');
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.rbac_user_role_assignments SET effective_to = now() WHERE id = original;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(public.user_has_permission_v1('shipments.write', org_id), false, 'denied at end before sweep');

  -- Fail after materializing the grant, then retry the same request with a valid duration.
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.capability_grant_requests SET target_user_id = target WHERE id = invalid;
  RETURN NEXT throws_ok(apply_invalid, '23503', NULL, 'a direct approval cannot revive the elapsed row');
  INSERT INTO public.capability_grant_requests
    (id, organization_id, requested_by, target_user_id, capability_key, reason, status, metadata)
  VALUES (renewal, org_id, target, target, 'shipments.write', 'Renewal', 'pending', '{"duration_hours":721}');
  PERFORM set_config('request.jwt.claim.sub', approver::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(format('SELECT public.ui_review_capability_grant_request_v1(%L)', review),
    '22023', 'capability_grant_requests: duration_hours must be between 1 and 720 hours', 'invalid renewal fails');
  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT ok((SELECT status = 'pending' FROM public.capability_grant_requests WHERE id = renewal)
    AND (SELECT revoked_at IS NULL FROM public.rbac_user_role_assignments WHERE id = original)
    AND NOT EXISTS (SELECT FROM public.domain_events WHERE resource_id = original
      AND event_type = 'rbac_user_role_assignment.expired'), 'failed renewal rolls back expiry, audit and approval');
  UPDATE public.capability_grant_requests SET metadata = '{"duration_hours":6}' WHERE id = renewal;
  EXECUTE 'SET LOCAL ROLE authenticated';
  result := public.ui_review_capability_grant_request_v1(review);
  renewed := (result->>'rbac_user_role_assignment_id')::uuid;
  RETURN NEXT is(result #>> '{request_readback,approved_assignment_id}', renewed::text, 'readback points to renewal');
  RETURN NEXT throws_ok(format('SELECT public.ui_review_capability_grant_request_v1(%L)', review),
    '22023', NULL, 'terminal approval replay is rejected');
  RETURN NEXT throws_ok(format('SELECT public.rbac_grant_role_v1(%L)', jsonb_build_object(
    'user_id', target, 'role_id', result->>'rbac_role_id', 'scope_node_id', gen_random_uuid())),
    '42501', 'rbac_grant_role_v1 requires an unscoped assignment', 'tenant grant cannot ignore requested node scope');
  result := public.rbac_grant_role_v1(jsonb_build_object('user_id', target, 'role_id', result->>'rbac_role_id'));
  RETURN NEXT ok(result->>'action' = 'noop' AND result->>'rbac_user_role_assignment_id' = renewed::text,
    'a grant replay reuses the healthy assignment');
  PERFORM set_config('request.jwt.claim.sub', target::text, true);
  RETURN NEXT ok(public.user_has_permission_v1('shipments.write', org_id), 'renewed permission is usable immediately');
  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT ok((SELECT revoked_at = now() AND effective_to = now() AND metadata->>'request_id' = first_request::text
    FROM public.rbac_user_role_assignments WHERE id = original), 'renewal preserves original end and request');
  RETURN NEXT ok(renewed <> original AND (SELECT revoked_at IS NULL AND effective_from = now()
    AND effective_to = now() + interval '6 hours' AND metadata->>'request_id' = renewal::text
    FROM public.rbac_user_role_assignments WHERE id = renewed), 'renewal starts a distinct bounded assignment');

  RETURN NEXT is((SELECT approved_assignment_id FROM public.v_capability_grant_request_directory WHERE id = first_request),
    original, 'the original approval still points to the retired assignment');
  RETURN NEXT is((SELECT count(*) FROM public.decision_log WHERE resource_id = original
    AND decision_point = 'expire_rbac_user_role_assignments_v1'), 1::bigint, 'renewal audits expiry before cron runs');
  RETURN NEXT is((SELECT count(*) FROM public.domain_events WHERE resource_id = original
    AND event_type = 'rbac_user_role_assignment.expired'), 1::bigint, 'renewal emits one expiry event before cron runs');

  SELECT command INTO STRICT sweep FROM cron.job WHERE jobname = 'rbac_assignment_expiry'
    AND active AND database = current_database() AND username = current_user AND schedule = '* * * * *';
  RETURN NEXT is(sweep, 'SELECT public.expire_rbac_user_role_assignments_v1()', 'one active scheduled sweep');
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, effective_from, effective_to)
    SELECT org_id, approver, role_id, now() - interval '1 hour', now()
    FROM public.rbac_user_role_assignments WHERE id = original RETURNING id INTO scheduled;
  EXECUTE sweep;
  RETURN NEXT is((SELECT revoked_at FROM public.rbac_user_role_assignments WHERE id = scheduled),
    now(), 'scheduled command revokes an elapsed assignment at its exclusive end');
  RETURN NEXT ok((SELECT revoked_at IS NULL FROM public.rbac_user_role_assignments WHERE id = renewed),
    'scheduled replay leaves the healthy grant active');
  RETURN NEXT is((SELECT count(*) FROM public.decision_log d JOIN public.domain_events e USING (correlation_id)
    WHERE d.resource_id = original AND e.resource_id = original AND d.organization_id = org_id AND e.organization_id = org_id
      AND d.decision_category = 'access_policy.rbac_revoke_role' AND d.decision_outcome = 'revoked'
      AND d.decision_point = 'expire_rbac_user_role_assignments_v1' AND e.event_type = 'rbac_user_role_assignment.expired'
      AND d.decision_inputs = e.payload AND (e.payload->>'expired_at')::timestamptz = now()),
    1::bigint, 'renewal, replay and sweep emit exactly one correlated expiry decision and event');

  RETURN NEXT is(public.expire_rbac_user_role_assignments_v1(cutoff, 100)->'assignment_ids',
    jsonb_build_array(renewed), 'clock-controlled sweep revokes only the renewed grant');
  RETURN NEXT is((SELECT revoked_at FROM public.rbac_user_role_assignments WHERE id = renewed), cutoff,
    'sweep records the supplied clock');
  RETURN NEXT is(public.expire_rbac_user_role_assignments_v1(cutoff, 100)->>'revoked_count', '0', 'sweep is idempotent');
  RETURN NEXT is((SELECT count(*) FROM public.decision_log d JOIN public.domain_events e USING (correlation_id)
    WHERE d.resource_id = renewed AND e.resource_id = renewed AND d.organization_id = org_id AND e.organization_id = org_id
      AND d.decision_category = 'access_policy.rbac_revoke_role' AND d.decision_outcome = 'revoked'
      AND d.decision_point = 'expire_rbac_user_role_assignments_v1' AND e.event_type = 'rbac_user_role_assignment.expired'
      AND d.resource_type = 'rbac_user_role_assignment' AND e.resource_type = d.resource_type
      AND d.decision_inputs = e.payload AND (e.payload->>'expired_at')::timestamptz = cutoff),
    1::bigint, 'the repeated sweep leaves one correlated audit pair at the supplied clock');
  RETURN NEXT ok((SELECT revoked_at IS NULL AND effective_to IS NULL FROM public.rbac_user_role_assignments
    WHERE id = indefinite), 'the other tenant’s indefinite assignment is unchanged');
  EXECUTE 'RESET ROLE';
END;
$test$;

SELECT * FROM pg_temp.test_jit_windows();
SELECT * FROM finish();
ROLLBACK;
