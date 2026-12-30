BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp;

SELECT plan(27);

SELECT has_function('public', 'enterprise_scim_mutate_v1', ARRAY['uuid', 'uuid', 'text', 'text', 'text', 'uuid', 'jsonb'],
  'the SCIM mutation boundary exists');
SELECT is(has_function_privilege('service_role',
  'public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)', 'EXECUTE'), true,
  'service_role can execute the SCIM mutation boundary');
SELECT is(has_function_privilege('anon',
  'public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)', 'EXECUTE'), false,
  'anon cannot execute the SCIM mutation boundary');
SELECT is(has_function_privilege('authenticated',
  'public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)', 'EXECUTE'), false,
  'authenticated cannot execute the SCIM mutation boundary');

CREATE TEMP TABLE scim_fixture_ids AS
SELECT
  '6f4a0000-0000-4000-8000-000000000001'::uuid AS organization_id,
  '6f4a0000-0000-4000-8000-000000000011'::uuid AS active_user_id,
  '6f4a0000-0000-4000-8000-000000000012'::uuid AS later_deprovisioned_user_id,
  '6f4a0000-0000-4000-8000-000000000013'::uuid AS suspended_user_id,
  '6f4a0000-0000-4000-8000-000000000021'::uuid AS role_id,
  '6f4a0000-0000-4000-8000-000000000031'::uuid AS group_id;

INSERT INTO public.organizations (id, name, slug)
SELECT organization_id, 'SCIM behavioral fixture', 'pgt-scim-' || left(organization_id::text, 8)
FROM scim_fixture_ids;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT active_user_id, organization_id, 'scim-active@example.test', 'SCIM Active', 'ops_admin', 'active', 'tenant'
FROM scim_fixture_ids;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT later_deprovisioned_user_id, organization_id, 'scim-later@example.test', 'SCIM Later', 'ops_admin', 'active', 'tenant'
FROM scim_fixture_ids;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT suspended_user_id, organization_id, 'scim-suspended@example.test', 'SCIM Suspended', 'ops_admin', 'suspended', 'tenant'
FROM scim_fixture_ids;
INSERT INTO public.rbac_roles (id, organization_id, key, name)
SELECT role_id, organization_id, 'scim_behavior_role', 'SCIM behavior role'
FROM scim_fixture_ids;
INSERT INTO public.enterprise_scim_users (organization_id, user_id, external_id, active)
SELECT organization_id, active_user_id, 'scim-active-ext', true FROM scim_fixture_ids;
INSERT INTO public.enterprise_scim_users (organization_id, user_id, external_id, active)
SELECT organization_id, later_deprovisioned_user_id, 'scim-later-ext', true FROM scim_fixture_ids;
INSERT INTO public.enterprise_scim_users (organization_id, user_id, external_id, active)
SELECT organization_id, suspended_user_id, 'scim-suspended-ext', true FROM scim_fixture_ids;

-- A real group mutation creates its projection, RBAC assignment, audit row, and
-- idempotency response together.
SELECT is(
  (public.enterprise_scim_mutate_v1(
    (SELECT organization_id FROM scim_fixture_ids), NULL,
    'scim-group-create-1', repeat('1', 64), 'group.create', NULL,
    jsonb_build_object(
      'external_id', 'scim-group-ext', 'display_name', 'SCIM Group',
      'role_key', 'scim_behavior_role', 'active', true,
      'members', jsonb_build_array(
        jsonb_build_object('value', (SELECT active_user_id FROM scim_fixture_ids)),
        jsonb_build_object('value', (SELECT later_deprovisioned_user_id FROM scim_fixture_ids)),
        jsonb_build_object('value', (SELECT suspended_user_id FROM scim_fixture_ids))
      ), 'reason', 'fixture_group_create'
    )
  )->>'status'), '201', 'group creation executes the atomic mutation');
SELECT ok((SELECT count(*) = 2 FROM public.rbac_user_role_assignments a
  JOIN scim_fixture_ids f ON f.organization_id = a.organization_id
  WHERE a.role_id = f.role_id AND a.revoked_at IS NULL),
  'active mapped users receive canonical active assignments');
UPDATE scim_fixture_ids
SET group_id = (SELECT id FROM public.enterprise_scim_groups WHERE external_id = 'scim-group-ext');
SELECT is((SELECT count(*)::int FROM public.enterprise_scim_audit a
  JOIN scim_fixture_ids f ON f.organization_id = a.organization_id
  WHERE a.operation = 'group.create' AND a.idempotency_key = 'scim-group-create-1'), 1,
  'the successful mutation writes one audit row');

-- Replaying the same request returns the committed response and does not repeat
-- the RBAC or audit side effects.
SELECT is(
  public.enterprise_scim_mutate_v1(
    (SELECT organization_id FROM scim_fixture_ids), NULL,
    'scim-group-create-1', repeat('1', 64), 'group.create', NULL,
    jsonb_build_object('external_id', 'scim-group-ext', 'display_name', 'SCIM Group',
      'role_key', 'scim_behavior_role', 'active', true, 'members', '[]'::jsonb)
  )->>'status', '201', 'an idempotent retry replays the committed response');
SELECT is((SELECT count(*)::int FROM public.enterprise_scim_audit a
  JOIN scim_fixture_ids f ON f.organization_id = a.organization_id
  WHERE a.idempotency_key = 'scim-group-create-1'), 1,
  'an idempotent retry does not duplicate the audit row');
SELECT is((SELECT count(*)::int FROM public.rbac_user_role_assignments a
  JOIN scim_fixture_ids f ON f.organization_id = a.organization_id
  WHERE a.role_id = f.role_id AND a.revoked_at IS NULL), 2,
  'an idempotent retry does not duplicate active assignments');

-- Replaying the same user.delete returns the stored 204 response and does not
-- repeat its role revocation or append a second audit record.
SELECT is(
  (public.enterprise_scim_mutate_v1(
    (SELECT organization_id FROM scim_fixture_ids), NULL,
    'scim-user-delete-replay-1', repeat('6', 64), 'user.delete',
    (SELECT id FROM public.enterprise_scim_users WHERE external_id = 'scim-active-ext'),
    jsonb_build_object('reason', 'user_deleted')
  )->>'status'), '204', 'user deletion returns the documented no-content result');
SELECT is(
  (public.enterprise_scim_mutate_v1(
    (SELECT organization_id FROM scim_fixture_ids), NULL,
    'scim-user-delete-replay-1', repeat('6', 64), 'user.delete',
    (SELECT id FROM public.enterprise_scim_users WHERE external_id = 'scim-active-ext'),
    jsonb_build_object('reason', 'user_deleted')
  )->>'status'), '204', 'replayed user deletion returns the stored no-content result');
SELECT is((SELECT count(*)::int FROM public.enterprise_scim_audit a
  JOIN scim_fixture_ids f ON f.organization_id = a.organization_id
  WHERE a.operation = 'user.delete' AND a.idempotency_key = 'scim-user-delete-replay-1'), 1,
  'a replayed user deletion does not duplicate its audit row');
SELECT is((SELECT count(*)::int FROM public.enterprise_scim_idempotency i
  JOIN scim_fixture_ids f ON f.organization_id = i.organization_id
  WHERE i.idempotency_key = 'scim-user-delete-replay-1'), 1,
  'a replayed user deletion keeps one idempotency claim');
SELECT is((SELECT count(*)::int FROM public.rbac_user_role_assignments a
  JOIN scim_fixture_ids f ON f.organization_id = a.organization_id
  WHERE a.user_id = f.active_user_id AND a.role_id = f.role_id
    AND a.revoked_at IS NOT NULL), 1,
  'a replayed user deletion does not duplicate role revocation');

-- Deprovisioning a user revokes its assignment. A later group membership sync
-- may retain the projection but cannot restore the active RBAC assignment.
SELECT is(
  (public.enterprise_scim_mutate_v1(
    (SELECT organization_id FROM scim_fixture_ids), NULL,
    'scim-user-deprovision-1', repeat('2', 64), 'user.update',
    (SELECT id FROM public.enterprise_scim_users WHERE external_id = 'scim-later-ext'),
    jsonb_build_object('active', false, 'reason', 'fixture_deprovision')
  )->>'status'), '200', 'user deprovisioning executes through the mutation boundary');
SELECT ok((SELECT count(*) = 0 FROM public.rbac_user_role_assignments a
  JOIN scim_fixture_ids f ON f.organization_id = a.organization_id
  WHERE a.user_id = f.later_deprovisioned_user_id AND a.revoked_at IS NULL),
  'deprovisioning removes the user''s active assignment');
SELECT ok((SELECT count(*) = 0 FROM public.rbac_user_role_assignments a
  JOIN scim_fixture_ids f ON f.organization_id = a.organization_id
  WHERE a.user_id = f.suspended_user_id AND a.revoked_at IS NULL),
  'a suspended user receives no active assignment during group creation');
SELECT is(
  (public.enterprise_scim_mutate_v1(
    (SELECT organization_id FROM scim_fixture_ids), NULL,
    'scim-group-readd-1', repeat('3', 64), 'group.update',
    (SELECT group_id FROM scim_fixture_ids),
    jsonb_build_object('operations', jsonb_build_array(jsonb_build_object(
      'op', 'add', 'path', 'members',
      'value', jsonb_build_object('value', (SELECT later_deprovisioned_user_id FROM scim_fixture_ids))
    )))
  )->>'status'), '200', 'group membership sync executes for a deprovisioned user');
SELECT ok((SELECT count(*) = 0 FROM public.rbac_user_role_assignments a
  JOIN scim_fixture_ids f ON f.organization_id = a.organization_id
  WHERE a.user_id = f.later_deprovisioned_user_id AND a.revoked_at IS NULL),
  'a suspended SCIM user cannot regain an active role from group sync');

-- Group deprovisioning revokes the remaining mapped assignment and records why.
SELECT is(
  (public.enterprise_scim_mutate_v1(
    (SELECT organization_id FROM scim_fixture_ids), NULL,
    'scim-group-delete-1', repeat('4', 64), 'group.delete',
    (SELECT group_id FROM scim_fixture_ids), '{}'::jsonb
  )->>'status'), '204', 'group deletion executes through the mutation boundary');
SELECT ok((SELECT count(*) = 0 FROM rbac_user_role_assignments a
  JOIN scim_fixture_ids f ON f.organization_id = a.organization_id
  WHERE a.role_id = f.role_id AND a.revoked_at IS NULL),
  'group deprovisioning leaves no mapped active assignment');
SELECT is((SELECT count(*)::int FROM enterprise_scim_audit a
  JOIN scim_fixture_ids f ON f.organization_id = a.organization_id
  WHERE a.operation = 'group.delete' AND a.metadata->>'reason' = 'group_deleted'), 1,
  'group deprovisioning records its audit reason');

-- A failed mutation rolls back the projection and its idempotency claim. This
-- proves the boundary is transactional rather than a source-text convention.
SELECT throws_ok(
  format($sql$
    SELECT public.enterprise_scim_mutate_v1(%L::uuid, NULL, 'scim-invalid-1', repeat('5', 64),
      'group.create', NULL, jsonb_build_object('external_id', 'scim-invalid-ext',
      'display_name', 'Invalid Group', 'role_key', 'scim_behavior_role', 'active', true,
      'members', jsonb_build_array(jsonb_build_object('value', '6f4a0000-0000-4000-8000-000000000099'))))
  $sql$, (SELECT organization_id FROM scim_fixture_ids)),
  '42501', NULL, 'an out-of-tenant member fails closed');
SELECT is((SELECT count(*)::int FROM enterprise_scim_groups
  WHERE external_id = 'scim-invalid-ext'), 0,
  'a failed group mutation leaves no projection');
SELECT is((SELECT count(*)::int FROM enterprise_scim_idempotency
  WHERE idempotency_key = 'scim-invalid-1'), 0,
  'a failed group mutation leaves no idempotency claim');
SELECT is((SELECT count(*)::int FROM enterprise_scim_audit
  WHERE idempotency_key = 'scim-invalid-1'), 0,
  'a failed group mutation leaves no audit row');

SELECT * FROM finish();
ROLLBACK;
