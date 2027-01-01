BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp;
SELECT plan(39);

SELECT has_function('public', 'enterprise_scim_mutate_v1', ARRAY['uuid','uuid','text','text','text','uuid','jsonb'],
  'the SCIM mutation boundary exists');
SELECT is(has_function_privilege(r, 'public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)', 'EXECUTE'),
  r = 'service_role', r || ' has the expected mutation privileges')
FROM unnest(ARRAY['service_role','anon','authenticated']) r;
SELECT ok(NOT EXISTS (
  SELECT FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'enterprise\_scim\_%'
    AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))
), 'SCIM functions are inaccessible to browser roles');
SELECT ok(NOT EXISTS (
  SELECT FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
    AND c.relname LIKE 'enterprise\_scim\_%' AND (NOT c.relrowsecurity
      OR has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('service_role', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE'))
), 'SCIM tables enforce RLS and prevent direct browser access and service mutations');

CREATE TEMP TABLE fixture AS SELECT gen_random_uuid() org, gen_random_uuid() role_id, NULL::uuid group_id;
CREATE TEMP TABLE members AS SELECT name, gen_random_uuid() user_id, gen_random_uuid() mapping
  FROM unnest(ARRAY['remaining','deleted','deactivated','suspended']) name;
INSERT INTO public.organizations (id, name, slug)
SELECT org, 'SCIM fixture', 'scim-' || org FROM fixture;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT user_id, org, user_id || '@example.test', name, 'ops_admin',
  CASE WHEN name = 'suspended' THEN 'suspended' ELSE 'active' END, 'tenant' FROM fixture CROSS JOIN members;
INSERT INTO public.rbac_roles (id, organization_id, key, name)
SELECT role_id, org, 'scim_behavior_role', 'SCIM behavior role' FROM fixture;
INSERT INTO public.enterprise_scim_users (id, organization_id, user_id, external_id)
SELECT mapping, org, user_id, name FROM fixture CROSS JOIN members;

CREATE TEMP VIEW assignments AS
SELECT m.name, a.id, a.revoked_at, a.metadata FROM public.rbac_user_role_assignments a
JOIN fixture f ON f.org = a.organization_id AND f.role_id = a.role_id JOIN members m USING (user_id);
CREATE TEMP VIEW audits AS SELECT a.* FROM public.enterprise_scim_audit a JOIN fixture f ON f.org = a.organization_id;
CREATE TEMP VIEW claims AS SELECT i.* FROM public.enterprise_scim_idempotency i JOIN fixture f ON f.org = i.organization_id;

CREATE FUNCTION pg_temp.mutate(key text, operation text, resource uuid, payload jsonb) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT public.enterprise_scim_mutate_v1(org, NULL, key, encode(extensions.digest(
    jsonb_build_array(operation, resource, payload)::text, 'sha256'), 'hex'), operation, resource, payload)
  FROM fixture
$$;
-- Rotation and its audit must commit together even without service table writes.
CREATE TEMP TABLE tokens AS SELECT public.enterprise_scim_create_token_v1(
  org, repeat('a', 64), 'scim_Original', 'SCIM fixture') AS original FROM fixture;
CREATE TEMP TABLE rotation_result (token_id uuid);
GRANT INSERT ON rotation_result TO service_role;
SET LOCAL ROLE service_role;
INSERT INTO rotation_result SELECT token_id FROM public.enterprise_scim_rotate_token_v1(
  repeat('a', 64), repeat('b', 64), 'scim_Rotated');
RESET ROLE;
SELECT is((SELECT count(*) FROM rotation_result), 1::bigint, 'service can rotate through the definer function');
SELECT is((SELECT count(*) FROM public.enterprise_scim_authenticate_token_v1(repeat('a', 64))),
  0::bigint, 'old token no longer authenticates');
SELECT is((SELECT count(*) FROM audits a JOIN tokens t ON t.original = a.token_id
  JOIN public.enterprise_scim_authenticate_token_v1(repeat('b', 64)) n ON n.token_id = a.resource_id
  WHERE a.operation = 'token.rotate' AND n.organization_id = a.organization_id),
  1::bigint, 'one rotation audit binds the original and replacement tokens in the same tenant');
SELECT throws_ok($sql$SELECT pg_temp.mutate('scim-unknown', 'user.create', NULL,
  jsonb_build_object('user_id', gen_random_uuid(), 'external_id', 'unknown', 'email', 'unknown@example.test'))$sql$,
  '42501', NULL, 'a mapping cannot provision an unknown canonical user');

CREATE TEMP VIEW group_request AS
SELECT jsonb_build_object('external_id', 'scim-group-ext', 'display_name', 'SCIM Group', 'role_key', 'scim_behavior_role',
  'members', jsonb_agg(jsonb_build_object('value', user_id) ORDER BY user_id)) payload FROM members;
UPDATE fixture SET group_id = (pg_temp.mutate('scim-create', 'group.create', NULL,
  (SELECT payload FROM group_request))->'body'->>'id')::uuid;
SELECT is((SELECT response_status FROM claims WHERE idempotency_key = 'scim-create'), 201, 'group created');
SELECT throws_ok($sql$SELECT pg_temp.mutate('scim-create', 'group.create', NULL, '{}')$sql$,
  '23505', NULL, 'a different request cannot reuse the group creation key');
SELECT is((SELECT count(*) FROM assignments WHERE revoked_at IS NULL), 3::bigint, 'active mapped users receive roles');
SELECT is((SELECT count(*) FROM audits WHERE operation = 'group.create' AND idempotency_key = 'scim-create'),
  1::bigint, 'group creation writes one audit row');
SELECT is(pg_temp.mutate('scim-create', 'group.create', NULL, payload)->>'status', '201', 'group creation replays') FROM group_request;
SELECT is((SELECT count(*) FROM audits WHERE idempotency_key = 'scim-create'), 1::bigint, 'retry writes no second audit');
SELECT is((SELECT count(*) FROM assignments WHERE revoked_at IS NULL), 3::bigint, 'retry adds no assignments');

SELECT is(pg_temp.mutate('scim-delete', 'user.delete', mapping, '{"reason":"user_deleted"}')->>'status',
  '204', 'user deletion returns no content') FROM members WHERE name = 'deleted';
SELECT is(pg_temp.mutate('scim-delete', 'user.delete', mapping, '{"reason":"user_deleted"}')->>'status',
  '204', 'user deletion replays no content') FROM members WHERE name = 'deleted';
SELECT is((SELECT count(*) FROM audits WHERE operation = 'user.delete' AND idempotency_key = 'scim-delete'),
  1::bigint, 'replayed user deletion writes one audit');
SELECT is((SELECT count(*) FROM claims WHERE idempotency_key = 'scim-delete'), 1::bigint, 'one deletion claim');
SELECT is((SELECT count(*) FROM assignments WHERE name = 'deleted' AND revoked_at IS NOT NULL
  AND metadata->>'idempotency_key' = 'scim-delete'), 1::bigint, 'one role revocation for the deleted user');

SELECT is(pg_temp.mutate('scim-disable', 'user.update', mapping, '{"active":false}')->>'status',
  '200', 'user deactivation succeeds') FROM members WHERE name = 'deactivated';
SELECT is((SELECT count(*) FROM assignments WHERE name = 'deactivated' AND revoked_at IS NULL),
  0::bigint, 'deactivation revokes the active role');
SELECT is((SELECT count(*) FROM assignments WHERE name = 'suspended'), 0::bigint, 'suspended user never received a role');
SELECT is(pg_temp.mutate('scim-rename', 'user.update', mapping, '{"display_name":"Renamed"}')->'body'->>'active',
  'false', 'an unrelated update preserves deactivation') FROM members WHERE name = 'deactivated';
SELECT is(pg_temp.mutate('scim-readd', 'group.update', group_id, jsonb_build_object('operations', jsonb_build_array(
  jsonb_build_object('op', 'add', 'path', 'members', 'value', jsonb_build_object('value', user_id)))))->>'status',
  '200', 'membership sync succeeds') FROM fixture CROSS JOIN members WHERE name = 'deactivated';
SELECT is((SELECT count(*) FROM assignments WHERE name = 'deactivated' AND revoked_at IS NULL),
  0::bigint, 'group sync cannot restore a deactivated user role');

CREATE TEMP TABLE remaining_role AS SELECT id FROM assignments WHERE name = 'remaining' AND revoked_at IS NULL;
SELECT is((SELECT count(*) FROM remaining_role), 1::bigint, 'one live assignment immediately before group deletion');
SELECT is(pg_temp.mutate('scim-remove', 'group.delete', group_id, '{"reason":"group_deleted"}')->>'status',
  '204', 'group deletion returns no content') FROM fixture;
SELECT is((SELECT count(*) FROM assignments JOIN remaining_role USING (id) WHERE revoked_at IS NOT NULL
  AND metadata->>'reason' = 'group_deleted' AND metadata->>'idempotency_key' = 'scim-remove'),
  1::bigint, 'group deletion revoked the same assignment');
SELECT is((SELECT count(*) FROM assignments WHERE revoked_at IS NULL), 0::bigint, 'no mapped assignment remains');
SELECT is((SELECT count(*) FROM audits WHERE operation = 'group.delete' AND metadata->>'reason' = 'group_deleted'),
  1::bigint, 'group deletion records its reason');

-- A separately granted role must survive a later SCIM group lifecycle.
INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
SELECT org, user_id, role_id FROM fixture CROSS JOIN members WHERE name = 'remaining';
UPDATE fixture SET group_id = (pg_temp.mutate('scim-create-again', 'group.create', NULL,
  (SELECT payload || '{"external_id":"second"}'::jsonb FROM group_request))->'body'->>'id')::uuid;
SELECT is(pg_temp.mutate('scim-remove-again', 'group.delete', group_id, '{}')->>'status',
  '204', 'second group deletion succeeds') FROM fixture;
SELECT is((SELECT count(*) FROM assignments WHERE name = 'remaining' AND revoked_at IS NULL),
  1::bigint, 'group deletion preserves independently granted roles');

SELECT throws_ok($sql$SELECT pg_temp.mutate('scim-invalid', 'group.create', NULL,
  jsonb_build_object('external_id', 'invalid', 'display_name', 'Invalid Group', 'role_key', 'scim_behavior_role',
    'members', jsonb_build_array(jsonb_build_object('value', gen_random_uuid()))))$sql$,
  '42501', NULL, 'an out-of-tenant member fails closed');
SELECT is((SELECT count(*) FROM public.enterprise_scim_groups JOIN fixture ON organization_id = org
  WHERE external_id = 'invalid'), 0::bigint, 'failed mutation leaves no group');
SELECT is((SELECT count(*) FROM claims WHERE idempotency_key = 'scim-invalid'), 0::bigint, 'failed mutation leaves no claim');
SELECT is((SELECT count(*) FROM audits WHERE idempotency_key = 'scim-invalid'), 0::bigint, 'failed mutation leaves no audit');
SELECT * FROM finish();
ROLLBACK;
