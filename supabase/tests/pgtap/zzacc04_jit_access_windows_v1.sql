-- pgTAP: ACC-04 JIT access windows, approval conversion, and expiry sweep.
SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(26);

SELECT ok(NOT has_table_privilege('anon', 'public.rbac_effective_assignments_v1', 'SELECT')
      AND NOT has_table_privilege('authenticated', 'public.rbac_effective_assignments_v1', 'SELECT')
      AND NOT has_table_privilege('service_role', 'public.rbac_effective_assignments_v1', 'SELECT'),
  'the assignment projection is internal to the permission checks');

DO $$
DECLARE
  v_org UUID := '00000064-0400-0000-0000-000000000001';
  v_user UUID := '00000064-0400-0000-0000-000000000002';
  v_ops UUID := '00000064-0400-0000-0000-000000000003';
  v_role UUID := '00000064-0400-0000-0000-000000000004';
  v_assignment UUID;
  v_permission UUID;
  v_other_org UUID := '00000064-0400-0000-0000-00000000000a';
  v_other_user UUID := '00000064-0400-0000-0000-00000000000b';
  v_other_role UUID := '00000064-0400-0000-0000-00000000000c';
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';

  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'ACC04 JIT Org', 'acc04-jit-' || left(v_org::text, 8))
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type)
  VALUES
    (v_user, v_org, 'acc04-user-' || left(v_user::text, 8) || '@example.com', 'ACC04 User', 'client_admin', 'tenant'),
    (v_ops, v_org, 'acc04-ops-' || left(v_ops::text, 8) || '@example.com', 'ACC04 Ops', 'ops_admin', 'tenant')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.rbac_roles (id, organization_id, key, name, is_active)
  VALUES (v_role, v_org, 'acc04_jit_role', 'ACC04 JIT Role', TRUE)
  ON CONFLICT (id) DO NOTHING;

  SELECT lv.id INTO v_permission
    FROM public.lookup_values lv
    JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
   WHERE ld.category = 'rbac_permission' AND lv.value = 'shipments.write'
   LIMIT 1;

  IF v_permission IS NULL THEN
    RAISE EXCEPTION 'shipments.write permission seed is required for ACC-04 test';
  END IF;

  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  VALUES (v_org, v_role, v_permission)
  ON CONFLICT (role_id, permission_id) DO NOTHING;

  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_other_org, 'ACC04 JIT Other Org', 'acc04-jit-other-' || left(v_other_org::text, 8))
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type)
  VALUES (v_other_user, v_other_org, 'acc04-other-' || left(v_other_user::text, 8) || '@example.com',
          'ACC04 Other User', 'client_admin', 'tenant')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.rbac_roles (id, organization_id, key, name, is_active)
  VALUES (v_other_role, v_other_org, 'acc04_jit_other_role', 'ACC04 Other Role', TRUE)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.rbac_user_role_assignments (id, organization_id, user_id, role_id)
  VALUES ('00000064-0400-0000-0000-00000000000d', v_other_org, v_other_user, v_other_role)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.rbac_user_role_assignments (id, organization_id, user_id, role_id)
  VALUES ('00000064-0400-0000-0000-000000000005', v_org, v_user, v_role)
  ON CONFLICT (id) DO NOTHING
  RETURNING id INTO v_assignment;

  IF v_assignment IS NULL THEN
    SELECT id INTO v_assignment
      FROM public.rbac_user_role_assignments
     WHERE organization_id = v_org AND user_id = v_user AND role_id = v_role
     ORDER BY created_at DESC LIMIT 1;
  END IF;

  INSERT INTO public.capability_grant_requests (
    id, organization_id, requested_by, target_user_id, capability_key,
    reason, status, metadata
  ) VALUES (
    '00000064-0400-0000-0000-000000000006', v_org, v_ops, v_user,
    'shipments.write', 'ACC04 duration conversion', 'pending',
    jsonb_build_object('duration_hours', 4)
  ) ON CONFLICT (id) DO NOTHING;

  PERFORM set_config('test.acc04_org', v_org::text, true);
  PERFORM set_config('test.acc04_user', v_user::text, true);
  PERFORM set_config('test.acc04_role', v_role::text, true);
  PERFORM set_config('test.acc04_assignment', v_assignment::text, true);
  EXECUTE 'RESET ROLE';
END $$;

-- 1) New assignment windows are present and default to an immediately effective window.
SELECT ok(
  (SELECT effective_from = assigned_at AND effective_to IS NULL
     FROM public.rbac_user_role_assignments
    WHERE id = current_setting('test.acc04_assignment')::uuid),
  'RBAC assignments have an effective_from default and open-ended effective_to'
);

-- 2) Approval metadata is converted into an assignment end instant.
SET LOCAL ROLE postgres;
UPDATE public.capability_grant_requests
   SET status = 'approved',
       metadata = metadata || jsonb_build_object(
         'approved_assignment_id', current_setting('test.acc04_assignment'))
 WHERE id = '00000064-0400-0000-0000-000000000006';
RESET ROLE;
SELECT ok(
  (SELECT effective_to = effective_from + interval '4 hours'
     FROM public.rbac_user_role_assignments
    WHERE id = current_setting('test.acc04_assignment')::uuid),
  'approved duration_hours becomes effective_to on the role assignment'
);
SELECT is(
  (SELECT metadata->>'duration_hours'
     FROM public.rbac_user_role_assignments
    WHERE id = current_setting('test.acc04_assignment')::uuid),
  '4',
  'assignment metadata preserves the approved duration for audit readback'
);

-- 3) Approval cannot cross the tenant boundary through an assignment UUID.
SET LOCAL ROLE postgres;
INSERT INTO public.capability_grant_requests (
  id, organization_id, requested_by, target_user_id, capability_key,
  reason, status, metadata
) VALUES (
  '00000064-0400-0000-0000-000000000008', current_setting('test.acc04_org')::uuid,
  current_setting('test.acc04_user')::uuid, '00000064-0400-0000-0000-00000000000b',
  'shipments.write', 'ACC04 cross-tenant assignment', 'pending',
  jsonb_build_object('duration_hours', 4,
    'approved_assignment_id', '00000064-0400-0000-0000-00000000000d')
) ON CONFLICT (id) DO NOTHING;
SELECT throws_ok(
  $$ UPDATE public.capability_grant_requests
        SET status = 'approved'
      WHERE id = '00000064-0400-0000-0000-000000000008' $$,
  '23503', NULL,
  'approval rejects an assignment UUID from another organization'
);
RESET ROLE;
SELECT is(
  (SELECT status FROM public.capability_grant_requests
    WHERE id = '00000064-0400-0000-0000-000000000008'),
  'pending',
  'cross-tenant approval leaves the request pending'
);

UPDATE public.capability_grant_requests
   SET target_user_id = '00000064-0400-0000-0000-000000000003',
       metadata = metadata || jsonb_build_object('approved_assignment_id', current_setting('test.acc04_assignment'))
 WHERE id = '00000064-0400-0000-0000-000000000008';
SELECT throws_ok(
  $$ UPDATE public.capability_grant_requests SET status = 'approved'
      WHERE id = '00000064-0400-0000-0000-000000000008' $$,
  '23503', NULL, 'approval cannot change another user’s assignment in the same tenant'
);
UPDATE public.capability_grant_requests SET target_user_id = NULL
 WHERE id = '00000064-0400-0000-0000-000000000008';
SELECT throws_ok(
  $$ UPDATE public.capability_grant_requests SET status = 'approved'
      WHERE id = '00000064-0400-0000-0000-000000000008' $$,
  '23503', NULL, 'a missing target is not a wildcard for assignments'
);

-- 4) Invalid duration is rejected at approval and cannot mutate the request.
SET LOCAL ROLE postgres;
INSERT INTO public.capability_grant_requests (
  id, organization_id, requested_by, target_user_id, capability_key,
  reason, status, metadata
) VALUES (
  '00000064-0400-0000-0000-000000000007', current_setting('test.acc04_org')::uuid,
  current_setting('test.acc04_user')::uuid, current_setting('test.acc04_user')::uuid,
  'shipments.write', 'ACC04 invalid duration', 'pending',
  jsonb_build_object('duration_hours', 721,
    'approved_assignment_id', current_setting('test.acc04_assignment'))
) ON CONFLICT (id) DO NOTHING;
SELECT throws_ok(
  $$ UPDATE public.capability_grant_requests
        SET status = 'approved'
      WHERE id = '00000064-0400-0000-0000-000000000007' $$,
  '22023', NULL,
  'approval rejects duration_hours above the bounded maximum'
);
RESET ROLE;
SELECT is(
  (SELECT status FROM public.capability_grant_requests
    WHERE id = '00000064-0400-0000-0000-000000000007'),
  'pending',
  'failed duration approval preserves the pending request history'
);

-- 5) The transaction clock stays fixed while we move the two boundaries around it.
SELECT set_config('request.jwt.claim.sub', current_setting('test.acc04_user'), true);
SET LOCAL ROLE authenticated;
SELECT ok(
  public.user_has_permission_v1('shipments.write', current_setting('test.acc04_org')::uuid),
  'permission starts at effective_from, inclusive'
);
SELECT is(
  public.user_has_permission_v1('shipments.write', '00000064-0400-0000-0000-00000000000a'),
  false, 'an active assignment cannot grant permission in another organization'
);
SELECT throws_ok(
  $$ SELECT public.expire_rbac_user_role_assignments_v1() $$,
  '42501', NULL, 'a tenant cannot run the cross-organization expiry sweep'
);
RESET ROLE;
SELECT throws_ok(
  $$ UPDATE public.rbac_user_role_assignments
        SET effective_to = effective_from
      WHERE id = current_setting('test.acc04_assignment')::uuid $$,
  '23514', NULL, 'an empty access window is rejected'
);
UPDATE public.rbac_user_role_assignments
   SET effective_from = now() + interval '1 microsecond'
 WHERE id = current_setting('test.acc04_assignment')::uuid;
SET LOCAL ROLE authenticated;
SELECT is(
  public.user_has_permission_v1('shipments.write', current_setting('test.acc04_org')::uuid),
  false, 'permission is denied immediately before effective_from'
);
RESET ROLE;
UPDATE public.rbac_user_role_assignments
   SET effective_from = now() - interval '1 hour', effective_to = now() + interval '1 microsecond'
 WHERE id = current_setting('test.acc04_assignment')::uuid;
SET LOCAL ROLE authenticated;
SELECT ok(
  public.user_has_permission_v1('shipments.write', current_setting('test.acc04_org')::uuid),
  'permission is still allowed immediately before effective_to'
);
RESET ROLE;
UPDATE public.rbac_user_role_assignments SET effective_to = now()
 WHERE id = current_setting('test.acc04_assignment')::uuid;
SET LOCAL ROLE authenticated;
SELECT is(
  public.user_has_permission_v1('shipments.write', current_setting('test.acc04_org')::uuid),
  false, 'permission ends at effective_to before the sweep runs'
);
RESET ROLE;
SELECT is(
  (SELECT count(*) FROM cron.job
    WHERE jobname = 'rbac_assignment_expiry' AND active AND database = current_database()
      AND schedule = '* * * * *' AND command = 'SELECT public.expire_rbac_user_role_assignments_v1()'),
  1::bigint, 'one active cron job invokes the bounded expiry sweep every minute'
);
SAVEPOINT before_scheduled_sweep;
-- Run the registered command under the scheduling role without waiting for wall time.
SET LOCAL ROLE postgres;
DO $$
DECLARE
  job_command text;
BEGIN
  SELECT command INTO STRICT job_command FROM cron.job
   WHERE jobname = 'rbac_assignment_expiry' AND username = current_user AND database = current_database();
  EXECUTE job_command;
END $$;
SELECT is(
  (SELECT revoked_at FROM public.rbac_user_role_assignments
    WHERE id = current_setting('test.acc04_assignment')::uuid),
  now(), 'the scheduled command revokes at effective_to'
);
SELECT ok(
  EXISTS (SELECT 1 FROM public.rbac_user_role_assignments
           WHERE id = '00000064-0400-0000-0000-00000000000d'
             AND revoked_at IS NULL AND effective_to IS NULL),
  'another tenant’s indefinite assignment is unchanged'
);

ROLLBACK TO SAVEPOINT before_scheduled_sweep;
-- 6) The clock-controlled sweep revokes expired rows and is idempotent.
UPDATE public.rbac_user_role_assignments
   SET assigned_at = '2026-12-28 00:00:00+00',
       effective_from = '2026-12-28 00:00:00+00',
       effective_to = '2026-12-29 00:00:00+00'
 WHERE id = current_setting('test.acc04_assignment')::uuid;
SELECT is(
  (public.expire_rbac_user_role_assignments_v1('2026-12-29 01:00:00+00', 100)->>'revoked_count')::integer,
  1,
  'expiry sweep revokes an expired assignment at the supplied clock instant'
);
SELECT is(
  (SELECT revoked_at FROM public.rbac_user_role_assignments
    WHERE id = current_setting('test.acc04_assignment')::uuid),
  '2026-12-29 01:00:00+00'::timestamptz,
  'expiry sweep records the supplied clock instant for audit history'
);
SELECT ok(
  EXISTS (
    SELECT 1 FROM public.decision_log
     WHERE resource_type = 'rbac_user_role_assignment'
       AND resource_id = current_setting('test.acc04_assignment')::uuid
       AND decision_category = 'access_policy.rbac_revoke_role'
       AND decision_outcome = 'revoked'
       AND decision_point = 'expire_rbac_user_role_assignments_v1'
       AND organization_id = current_setting('test.acc04_org')::uuid
       AND (decision_inputs->>'expired_at')::timestamptz = '2026-12-29 01:00:00+00'
  ),
  'expiry sweep appends a decision-log audit record'
);
SELECT ok(
  EXISTS (
    SELECT 1 FROM public.domain_events
     WHERE resource_type = 'rbac_user_role_assignment'
       AND resource_id = current_setting('test.acc04_assignment')::uuid
       AND event_type = 'rbac_user_role_assignment.expired'
       AND organization_id = current_setting('test.acc04_org')::uuid
       AND (payload->>'expired_at')::timestamptz = '2026-12-29 01:00:00+00'
  ),
  'expiry sweep emits an auditable domain event'
);
SELECT is(
  (public.expire_rbac_user_role_assignments_v1('2026-12-29 01:00:00+00', 100)->>'revoked_count')::integer,
  0,
  'repeating the same expiry sweep is idempotent'
);
RESET ROLE;

SELECT is(
  (SELECT count(*)
     FROM public.decision_log d
     JOIN public.domain_events e ON e.correlation_id = d.correlation_id
      AND e.organization_id = d.organization_id AND e.resource_id = d.resource_id
    WHERE d.resource_id = current_setting('test.acc04_assignment')::uuid
      AND d.decision_point = 'expire_rbac_user_role_assignments_v1'
      AND e.event_type = 'rbac_user_role_assignment.expired'),
  1::bigint, 'the repeated sweep leaves exactly one correlated decision and event'
);

SELECT * FROM finish();
ROLLBACK;
