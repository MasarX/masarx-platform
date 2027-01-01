BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp;
SELECT no_plan();

-- Exercise the exact PostgREST surface, including inherited privileges. The
-- service-only functions need no exceptions in 045a or 045e.
SELECT is(array_agg(p.proname::text ORDER BY p.proname), ARRAY[
  'enterprise_scim_authenticate_token_v1','enterprise_scim_groups_v1','enterprise_scim_mutate_v1',
  'enterprise_scim_preprovisioned_user_v1','enterprise_scim_rotate_token_v1','enterprise_scim_users_v1'
], 'only the six provisioning RPCs are exposed in api')
FROM pg_proc p WHERE p.pronamespace = 'api'::regnamespace AND p.proname LIKE 'enterprise\_scim\_%';
SELECT ok(has_schema_privilege('service_role', 'api', 'USAGE'), 'service can reach api');
SELECT ok(bool_and(has_function_privilege(r, p.oid, 'EXECUTE') = (r = 'service_role')),
          r || ' has the expected SCIM api privileges')
FROM pg_proc p CROSS JOIN unnest(ARRAY['service_role','anon','authenticated','ui_rpc_executor']) r
WHERE p.pronamespace = 'api'::regnamespace AND p.proname LIKE 'enterprise\_scim\_%' GROUP BY r;
SELECT ok(bool_and(NOT has_function_privilege(r, p.oid, 'EXECUTE')), 'translation helpers are internal')
FROM pg_proc p CROSS JOIN unnest(ARRAY['service_role','anon','authenticated','ui_rpc_executor']) r
WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (
  'enterprise_scim_valid_token_v1','enterprise_scim_email_user_v1',
  'enterprise_scim_member_ids_v1','enterprise_scim_group_operations_v1','enterprise_scim_require_token_v1');
SELECT ok(NOT EXISTS (
  SELECT FROM pg_class c WHERE c.relnamespace = 'api'::regnamespace AND c.relname LIKE 'enterprise\_scim\_%'
), 'no direct SCIM relations are exposed');

CREATE TEMP TABLE fixture AS
SELECT gen_random_uuid() org, gen_random_uuid() other_org, gen_random_uuid() role_id,
       gen_random_uuid() first_user, gen_random_uuid() second_user, gen_random_uuid() other_user,
       gen_random_uuid() first_mapping, gen_random_uuid() other_mapping, gen_random_uuid() other_group,
       NULL::uuid second_mapping, NULL::uuid group_id, NULL::uuid token, NULL::uuid old_token,
       NULL::jsonb original, NULL::jsonb patched;
INSERT INTO public.organizations (id,name,slug)
SELECT id, 'SCIM service', 'scim-' || id FROM fixture, unnest(ARRAY[org,other_org]) id;
INSERT INTO public.users (id,organization_id,email,full_name,user_type,status,access_scope_type)
SELECT id, CASE WHEN id = other_user THEN other_org ELSE org END,
       id || CASE WHEN id = second_user THEN '@Example.Test' ELSE '@example.test' END,
       'Synthetic', 'ops_admin', 'active', 'tenant'
FROM fixture, unnest(ARRAY[first_user,second_user,other_user]) id;
INSERT INTO public.rbac_roles (id,organization_id,key,name)
SELECT role_id, org, 'scim_service', 'Synthetic' FROM fixture UNION ALL
SELECT gen_random_uuid(), other_org, 'scim_service', 'Synthetic' FROM fixture;
INSERT INTO public.enterprise_scim_users (id,organization_id,user_id,external_id)
SELECT first_mapping, org, first_user, 'first' FROM fixture UNION ALL
SELECT other_mapping, other_org, other_user, 'first' FROM fixture;
INSERT INTO public.enterprise_scim_groups (id,organization_id,external_id,display_name,role_id)
SELECT f.other_group, f.other_org, 'team', 'Other', r.id FROM fixture f JOIN public.rbac_roles r
  ON r.organization_id = f.other_org AND r.key = 'scim_service';
UPDATE fixture SET old_token = public.enterprise_scim_create_token_v1(org, repeat('1',64), 'scim_Original', 'Test');

CREATE FUNCTION pg_temp.mutate(k text, op text, target uuid, payload jsonb) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT api.enterprise_scim_mutate_v1(org, token, k,
    encode(sha256(convert_to(jsonb_build_array(op, target, payload)::text, 'UTF8')), 'hex'), op, target, payload)
  FROM fixture
$$;
CREATE FUNCTION pg_temp.create_group(m jsonb) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('external_id','team','display_name','Team','role_key','scim_service','members',m)
$$;
CREATE FUNCTION pg_temp.change(op text, mapping uuid) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('op',op,'path','members','value',jsonb_build_array(jsonb_build_object('value',mapping)))
$$;
GRANT SELECT, UPDATE ON fixture TO service_role;
GRANT EXECUTE ON FUNCTION pg_temp.mutate(text,text,uuid,jsonb), pg_temp.create_group(jsonb),
  pg_temp.change(text,uuid) TO service_role;

SET LOCAL ROLE service_role;
SELECT is((SELECT token_id FROM api.enterprise_scim_authenticate_token_v1(repeat('1',64))), old_token,
  'authentication returns the original token ID') FROM fixture;
UPDATE fixture SET token = (SELECT token_id FROM api.enterprise_scim_rotate_token_v1(
  repeat('1',64),repeat('2',64),'scim_Replacement'));
SELECT is((SELECT count(*) FROM api.enterprise_scim_authenticate_token_v1(repeat('1',64))), 0::bigint,
  'rotation invalidates the old digest');
SELECT is((SELECT organization_id FROM api.enterprise_scim_authenticate_token_v1(repeat('2',64))), org,
  'replacement authenticates in the same tenant') FROM fixture;
SELECT throws_ok($q$SELECT api.enterprise_scim_users_v1(org,old_token,NULL,1,10,NULL) FROM fixture$q$,
  '42501', NULL, 'a stale token ID fails after rotation');
SELECT throws_ok($q$SELECT api.enterprise_scim_groups_v1(other_org,token,NULL,1,10) FROM fixture$q$,
  '42501', NULL, 'token and organization must match on reads');
SELECT throws_ok($q$SELECT api.enterprise_scim_mutate_v1(other_org,token,'wrong-tenant',repeat('3',64),
  'user.delete',other_mapping,'{}') FROM fixture$q$, '42501', NULL, 'token cannot mutate another tenant');
SELECT throws_ok($q$SELECT api.enterprise_scim_preprovisioned_user_v1(org,NULL,first_user || '@example.test')
  FROM fixture$q$, '42501', NULL, 'no lookup without a token');
SELECT is(api.enterprise_scim_preprovisioned_user_v1(org,token,other_user || '@example.test'), NULL::jsonb,
  'another tenant identity is invisible') FROM fixture;
SELECT is(api.enterprise_scim_preprovisioned_user_v1(org,token,second_user || '@example.test'),
  jsonb_build_object('id',second_user,'email',second_user || '@Example.Test','full_name','Synthetic'),
  'lowercase lookup finds a mixed-case stored address and preserves its spelling') FROM fixture;
SELECT throws_ok($q$SELECT pg_temp.mutate('bad-create','user.create',NULL,
  jsonb_build_object('user_id',other_user,'external_id','bad')) FROM fixture$q$,
  '42501', NULL, 'a foreign canonical identity cannot be mapped');

RESET ROLE;
-- A revoked token can be left active by an administrative write. Neither
-- authentication nor rotation may use it, even if its expiry is in the future.
UPDATE public.enterprise_scim_tokens t SET active = true, last_used_at = NULL, expires_at = now() + interval '1 day'
  FROM fixture f WHERE t.id = f.old_token;
SET LOCAL ROLE service_role;
SELECT is((SELECT count(*) FROM api.enterprise_scim_authenticate_token_v1(repeat('1',64))), 0::bigint,
  'revoked but active token cannot authenticate');
SELECT is((SELECT count(*) FROM api.enterprise_scim_rotate_token_v1(repeat('1',64),repeat('3',64),'scim_Invalid')),
  0::bigint, 'revoked but active token cannot rotate');
SELECT throws_ok($q$SELECT api.enterprise_scim_mutate_v1(org,old_token,'revoked-delete',repeat('4',64),
  'user.delete',first_mapping,'{}') FROM fixture$q$, '42501', NULL, 'revoked token ID cannot mutate');
RESET ROLE;
SELECT ok(t.active AND t.revoked_at IS NOT NULL AND t.last_used_at IS NULL,
  'denied authentication and rotation leave token state untouched')
  FROM public.enterprise_scim_tokens t JOIN fixture f ON f.old_token = t.id;
SELECT is((SELECT count(*) FROM public.enterprise_scim_tokens WHERE organization_id = f.org), 2::bigint,
  'no replacement token was issued') FROM fixture f;
SELECT is((SELECT count(*) FROM public.enterprise_scim_audit WHERE organization_id = f.org AND operation = 'token.rotate'),
  1::bigint, 'only the valid rotation was audited') FROM fixture f;

UPDATE public.users u SET access_scope_type = 'platform' FROM fixture f WHERE u.id = f.second_user;
SET LOCAL ROLE service_role;
SELECT is(api.enterprise_scim_preprovisioned_user_v1(org,token,second_user || '@Example.Test'), NULL::jsonb,
  'even same-organization platform accounts are invisible') FROM fixture;
SELECT throws_ok($q$SELECT pg_temp.mutate('platform-create','user.create',NULL,
  jsonb_build_object('user_id',second_user,'external_id','second','active',false,'full_name','Changed'))
  FROM fixture$q$, '42501', NULL, 'a known platform UUID cannot be provisioned');
RESET ROLE;
SELECT ok(u.status = 'active' AND u.full_name = 'Synthetic' AND NOT EXISTS (
  SELECT FROM public.enterprise_scim_users su WHERE su.user_id = u.id),
  'denied provisioning did not change the account or create a mapping')
  FROM public.users u JOIN fixture f ON f.second_user = u.id;
UPDATE public.users u SET access_scope_type = 'tenant' FROM fixture f WHERE u.id = f.second_user;

-- The raw email is unique, but its normalized form is not.
UPDATE public.users u SET email = f.second_user || '@example.test' FROM fixture f WHERE u.id = f.first_user;
SET LOCAL ROLE service_role;
SELECT is(api.enterprise_scim_preprovisioned_user_v1(org,token,second_user || '@example.test'), NULL::jsonb,
  'ambiguous normalized addresses cannot select an arbitrary identity') FROM fixture;
SELECT is(api.enterprise_scim_users_v1(org,token,NULL,1,1,second_user || '@example.test'),
  '{"total_results":0,"resources":[]}'::jsonb, 'ambiguous filter fails closed even when one account is mapped') FROM fixture;
SELECT throws_ok($q$SELECT pg_temp.mutate('ambiguous-create','user.create',NULL,
  jsonb_build_object('user_id',second_user,'external_id','second')) FROM fixture$q$,
  '42501', NULL, 'provisioning rechecks ambiguity after lookup');
RESET ROLE;
UPDATE public.users u SET email = f.first_user || '@example.test' FROM fixture f WHERE u.id = f.first_user;
SET LOCAL ROLE service_role;
UPDATE fixture SET second_mapping = (pg_temp.mutate('user-create','user.create',NULL,
  jsonb_build_object('user_id',second_user,'external_id','second')) #>> '{body,id}')::uuid;
SELECT isnt(second_mapping, second_user, 'User creation returns a SCIM mapping') FROM fixture;
SELECT is(api.enterprise_scim_users_v1(org,token,NULL,1,0,NULL),
  '{"total_results":2,"resources":[]}'::jsonb, 'count-only reports tenant total') FROM fixture;
SELECT is(api.enterprise_scim_users_v1(org,token,NULL,3,1,NULL),
  '{"total_results":2,"resources":[]}'::jsonb, 'out-of-range pages preserve total') FROM fixture;
SELECT is(api.enterprise_scim_users_v1(org,token,NULL,2,1,NULL) #>> '{resources,0,id}',
  greatest(first_mapping,second_mapping)::text, 'equal creation instants use a stable ID tiebreaker') FROM fixture;
SELECT is(api.enterprise_scim_users_v1(org,token,NULL,1,100,'  ' || upper(second_user || '@example.test') || '  ')
    #>> '{resources,0,id}', second_mapping::text, 'email filter selects the mapped identity') FROM fixture;
SELECT is(api.enterprise_scim_users_v1(org,token,other_mapping,1,1,NULL),
  '{"total_results":0,"resources":[]}'::jsonb, 'no foreign user details') FROM fixture;
SELECT is((SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(
    api.enterprise_scim_users_v1(org,token,first_mapping,1,1,NULL) #> '{resources,0}') k),
  ARRAY['active','created_at','email','external_id','full_name','id','updated_at'],
  'the user projection excludes canonical and administrative fields') FROM fixture;
SELECT is(api.enterprise_scim_groups_v1(org,token,other_group,1,1),
  '{"total_results":0,"resources":[]}'::jsonb, 'no foreign group details') FROM fixture;
SELECT throws_ok($q$SELECT api.enterprise_scim_groups_v1(org,token,NULL,1,101) FROM fixture$q$,
  '22023', NULL, 'an oversized page fails closed');
SELECT throws_ok($q$SELECT pg_temp.mutate('user-missing','user.update',other_mapping,'{"active":false}')
  FROM fixture$q$, 'P0002', NULL, 'foreign user update is indistinguishable from missing');
SELECT throws_ok($q$SELECT pg_temp.mutate('group-missing','group.delete',other_group,'{}') FROM fixture$q$,
  'P0002', NULL, 'foreign group deletion is indistinguishable from missing');
SELECT throws_ok($q$SELECT pg_temp.mutate('invalid-create','group.create',NULL,pg_temp.create_group(
  jsonb_build_array(jsonb_build_object('value',first_mapping),jsonb_build_object('value',other_mapping))))
  FROM fixture$q$, '22023', NULL, 'one foreign member rejects the entire create batch');
SELECT throws_ok($q$SELECT pg_temp.mutate('canonical-id','group.create',NULL,pg_temp.create_group(
  jsonb_build_array(jsonb_build_object('value',first_user)))) FROM fixture$q$,
  '22023', NULL, 'a canonical user ID cannot be submitted as a mapping');
SELECT throws_ok($q$SELECT pg_temp.mutate('invalid-uuid','group.create',NULL,
  pg_temp.create_group('[{"value":"invalid"}]'))$q$, '22023', NULL, 'malformed UUID rejected');

UPDATE fixture SET original = pg_temp.mutate('group-create','group.create',NULL,
  pg_temp.create_group(jsonb_build_array(jsonb_build_object('value',first_mapping))));
UPDATE fixture SET group_id = (original #>> '{body,id}')::uuid;
SELECT is(original->>'status','201','same external ID in a different tenant is allowed') FROM fixture;
SELECT is(original #> '{body,members}',
  jsonb_build_array(jsonb_build_object('value',first_mapping,'display',first_user || '@example.test')),
  'Group creation returns mapping IDs') FROM fixture;
SELECT is(api.enterprise_scim_groups_v1(org,token,NULL,1,100) #> '{resources,0,members}',
  jsonb_build_array(jsonb_build_object('id',first_mapping,'email',first_user || '@example.test')),
  'Group GET and creation agree on the mapping') FROM fixture;
SELECT is(api.enterprise_scim_groups_v1(org,token,group_id,1,1) #>> '{resources,0,role_key}',
  'scim_service', 'tenant role projected by key') FROM fixture;
SELECT throws_ok($q$SELECT pg_temp.mutate('group-create','group.create',NULL,pg_temp.create_group('[]'))$q$,
  '23505', NULL, 'same key and different digest conflict');
SELECT throws_ok($q$SELECT pg_temp.mutate('invalid-patch','group.update',group_id,
  jsonb_build_object('operations',jsonb_build_array(pg_temp.change('remove',first_mapping),
    pg_temp.change('add',other_mapping)))) FROM fixture$q$, '22023', NULL,
  'foreign member after a valid removal rejects the complete patch');
SELECT throws_ok($q$SELECT pg_temp.mutate('invalid-remove','group.update',group_id,
  jsonb_build_object('operations',jsonb_build_array(pg_temp.change('remove',gen_random_uuid()))))
  FROM fixture$q$, '22023', NULL, 'an unknown mapping cannot target a removal');
SELECT throws_ok($q$SELECT pg_temp.mutate('missing-value','group.update',group_id,
  '{"operations":[{"op":"remove","path":"members","value":[{}]}]}') FROM fixture$q$,
  '22023', NULL, 'missing value cannot clear a group');
SELECT throws_ok($q$SELECT pg_temp.mutate('unknown-path','group.update',group_id,
  '{"operations":[{"op":"remove","path":"unrecognized"}]}') FROM fixture$q$,
  '22023', NULL, 'an unsupported operation is never a silent success');
RESET ROLE;

CREATE TEMP VIEW grants_now AS
  SELECT a.user_id FROM public.rbac_user_role_assignments a JOIN fixture f
    ON f.org = a.organization_id AND a.role_id = f.role_id WHERE a.revoked_at IS NULL;
CREATE TEMP VIEW claims AS SELECT i.* FROM public.enterprise_scim_idempotency i JOIN fixture f ON f.org = i.organization_id;
CREATE TEMP VIEW audits AS SELECT a.* FROM public.enterprise_scim_audit a JOIN fixture f ON f.org = a.organization_id;
SELECT is((SELECT array_agg(user_id) FROM grants_now), ARRAY[first_user], 'failed patch preserves the canonical grant')
FROM fixture;
SELECT is((SELECT count(*) FROM claims), 2::bigint, 'only successful creates claimed keys');
SELECT is((SELECT count(*) FROM audits WHERE operation <> 'token.rotate'), 2::bigint, 'no failed request was audited');
SELECT is((SELECT response_body FROM claims WHERE idempotency_key = 'group-create'), original->'body',
  'the stored response has wire IDs') FROM fixture;

-- Simulate an existing mapped user being promoted outside the SCIM flow.
UPDATE public.users u SET access_scope_type = 'platform' FROM fixture f WHERE u.id = f.first_user;
SET LOCAL ROLE service_role;
SELECT is(api.enterprise_scim_preprovisioned_user_v1(org,token,first_user || '@example.test'), NULL::jsonb,
  'platform account with an exact email match stays hidden') FROM fixture;
SELECT is(api.enterprise_scim_users_v1(org,token,first_mapping,1,1,NULL),
  '{"total_results":0,"resources":[]}'::jsonb, 'platform mapping is hidden by ID') FROM fixture;
SELECT is(api.enterprise_scim_users_v1(org,token,NULL,1,10,NULL) #>> '{resources,0,id}',
  second_mapping::text, 'eligible tenant mapping remains visible') FROM fixture;
SELECT is(api.enterprise_scim_users_v1(org,token,NULL,1,10,NULL)->>'total_results',
  '1','platform mapping is excluded from totals') FROM fixture;
SELECT is(api.enterprise_scim_groups_v1(org,token,group_id,1,1) #> '{resources,0,members}', '[]'::jsonb,
  'a platform member and its address are hidden') FROM fixture;
SELECT throws_ok($q$SELECT pg_temp.mutate('platform-edit','user.update',first_mapping,
  '{"display_name":"Changed","active":false}') FROM fixture$q$, 'P0002', NULL, 'platform mapping is not editable');
SELECT throws_ok($q$SELECT pg_temp.mutate('platform-delete','user.delete',first_mapping,'{}') FROM fixture$q$,
  'P0002', NULL, 'platform mapping is not deletable');
SELECT throws_ok($q$SELECT pg_temp.mutate('group-create','group.create',NULL,
  pg_temp.create_group(jsonb_build_array(jsonb_build_object('value',first_mapping)))) FROM fixture$q$,
  '42501', NULL, 'retry cannot reveal a promoted member from an old receipt');
SELECT throws_ok($q$SELECT pg_temp.mutate('platform-group','group.create',NULL,
  pg_temp.create_group(jsonb_build_array(jsonb_build_object('value',second_mapping),
    jsonb_build_object('value',first_mapping))) || '{"external_id":"other"}') FROM fixture$q$,
  '22023', NULL, 'a platform mapping rejects a mixed group create');
SELECT throws_ok($q$SELECT pg_temp.mutate('platform-remove','group.update',group_id,
  jsonb_build_object('operations',jsonb_build_array(pg_temp.change('remove',first_mapping)))) FROM fixture$q$,
  '22023', NULL, 'cannot remove a platform member');
SELECT throws_ok($q$SELECT pg_temp.mutate('platform-clear','group.update',group_id,
  '{"operations":[{"op":"remove","path":"members"}]}') FROM fixture$q$,
  '22023', NULL, 'remove-all cannot bypass scope checks');
SELECT throws_ok($q$SELECT pg_temp.mutate('platform-disable','group.update',group_id,
  '{"operations":[{"op":"replace","path":"active","value":false}]}') FROM fixture$q$,
  '22023', NULL, 'group deactivation cannot revoke a platform grant');
SELECT throws_ok($q$SELECT pg_temp.mutate('platform-drop','group.delete',group_id,'{}') FROM fixture$q$,
  '22023', NULL, 'group deletion cannot revoke a platform grant');
RESET ROLE;
SELECT ok(EXISTS (
  SELECT FROM fixture f JOIN public.users u ON u.id = f.first_user
  JOIN public.enterprise_scim_users su ON su.id = f.first_mapping AND su.user_id = u.id
  JOIN public.enterprise_scim_groups g ON g.id = f.group_id
  JOIN public.enterprise_scim_group_members gm ON gm.group_id = g.id AND gm.user_id = u.id
  WHERE u.full_name = 'Synthetic' AND u.status = 'active' AND su.active AND g.active
), 'platform account, mapping, group and membership are intact');
SELECT is((SELECT array_agg(user_id) FROM grants_now), ARRAY[first_user], 'platform grant preserved') FROM fixture;
SELECT is((SELECT count(*) FROM claims), 2::bigint, 'no denied platform claim was committed');
SELECT is((SELECT count(*) FROM audits), 3::bigint, 'no denied platform operation was audited');
UPDATE public.users u SET access_scope_type = 'tenant' FROM fixture f WHERE u.id = f.first_user;
UPDATE public.users u SET access_scope_type = 'platform' FROM fixture f WHERE u.id = f.second_user;
SET LOCAL ROLE service_role;
SELECT throws_ok($q$SELECT pg_temp.mutate('platform-add','group.update',group_id,
  jsonb_build_object('operations',jsonb_build_array(pg_temp.change('add',second_mapping)))) FROM fixture$q$,
  '22023', NULL, 'cannot add a platform mapping to a healthy group');
RESET ROLE;
SELECT is((SELECT array_agg(user_id) FROM grants_now), ARRAY[first_user], 'no platform grant created') FROM fixture;
SELECT is((SELECT array_agg(gm.user_id) FROM public.enterprise_scim_group_members gm WHERE gm.group_id = f.group_id),
  ARRAY[first_user], 'denied add did not change membership') FROM fixture f;
SELECT is((SELECT count(*) FROM claims), 2::bigint, 'denied add wrote no receipt');
SELECT is((SELECT count(*) FROM audits), 3::bigint, 'denied add wrote no audit');
UPDATE public.users u SET access_scope_type = 'tenant' FROM fixture f WHERE u.id = f.second_user;

SET LOCAL ROLE service_role;
UPDATE fixture SET patched = pg_temp.mutate('patch-ordered','group.update',group_id,
  jsonb_build_object('operations',jsonb_build_array(
    pg_temp.change('remove',first_mapping),pg_temp.change('add',second_mapping),
    '{"op":"remove","path":"members"}'::jsonb,pg_temp.change('add',first_mapping))));
SELECT is(patched #>> '{body,members,0,value}', first_mapping::text,
  're-add after remove-all is retained') FROM fixture;
SELECT is(jsonb_array_length(patched #> '{body,members}'), 1, 'remove-all includes the preceding add') FROM fixture;
RESET ROLE;
SELECT is((SELECT array_agg(user_id) FROM grants_now), ARRAY[first_user],
  'canonical grants track ordered removals and re-add') FROM fixture;
SELECT is((SELECT count(*) FROM audits WHERE idempotency_key = 'patch-ordered'), 1::bigint,
  'one audit covers the patch');

SET LOCAL ROLE service_role;
SELECT is(pg_temp.mutate('member-remove','group.update',group_id,
  jsonb_build_object('operations',jsonb_build_array(pg_temp.change('remove',first_mapping))))
  #> '{body,members}', '[]'::jsonb, 'targeted mapping removal removes the canonical member') FROM fixture;
SELECT is(api.enterprise_scim_groups_v1(org,token,group_id,1,1) #> '{resources,0,members}', '[]'::jsonb,
  'empty groups project an empty array') FROM fixture;
SELECT is(pg_temp.mutate('member-absent','group.update',group_id,
  jsonb_build_object('operations',jsonb_build_array(pg_temp.change('remove',first_mapping))))
  #> '{body,members}', '[]'::jsonb, 'removing a known non-member is a successful no-op per RFC 7644') FROM fixture;
RESET ROLE;
SELECT is((SELECT count(*) FROM grants_now), 0::bigint, 'last removal revokes the grant');

-- The mapping and group contents have changed since the first receipt.
UPDATE public.enterprise_scim_users SET id = gen_random_uuid() FROM fixture f
 WHERE organization_id = f.org AND id = f.first_mapping;
SET LOCAL ROLE service_role;
SELECT is(pg_temp.mutate('group-create','group.create',NULL,
  pg_temp.create_group(jsonb_build_array(jsonb_build_object('value',first_mapping)))), original,
  'retry returns the exact committed response even when the input mapping no longer exists') FROM fixture;
SELECT is(pg_temp.mutate('patch-ordered','group.update',group_id,
  jsonb_build_object('operations',jsonb_build_array(
    pg_temp.change('remove',first_mapping),pg_temp.change('add',second_mapping),
    '{"op":"remove","path":"members"}'::jsonb,pg_temp.change('add',first_mapping)))), patched,
  'patch retries preserve the original response') FROM fixture;
SELECT is(pg_temp.mutate('active-changes','group.update',group_id,
  '{"operations":[{"op":"replace","path":"active","value":true},{"op":"replace","path":"active","value":false}]}')
  #>> '{body,active}', 'false', 'active operations preserve order') FROM fixture;
SELECT is(pg_temp.mutate('delete-group','group.delete',group_id,'{}'),
  '{"status":204,"body":{}}'::jsonb, 'group deletion returns no content') FROM fixture;
SELECT is(pg_temp.mutate('rename-user','user.update',second_mapping,'{"display_name":"Renamed"}')
  #>> '{body,displayName}', 'Renamed', 'ordinary user updates still pass through') FROM fixture;
SELECT is(pg_temp.mutate('delete-user','user.delete',second_mapping,'{}'),
  '{"status":204,"body":{}}'::jsonb, 'user deletion returns no content') FROM fixture;
RESET ROLE;
SELECT is((SELECT count(*) FROM audits WHERE idempotency_key IN ('patch-ordered','group-create')), 2::bigint,
  'replay writes no duplicate audit');
SELECT is((SELECT count(*) FROM grants_now), 0::bigint, 'replay restores no grants');

-- A direct canonical receipt must never be returned as a wire receipt.
INSERT INTO public.enterprise_scim_idempotency
  (organization_id,idempotency_key,request_digest,response_status,response_body)
SELECT org,'direct-create',repeat('a',64),201,
       jsonb_build_object('members',jsonb_build_array(jsonb_build_object('value',first_user))) FROM fixture;
SELECT throws_ok($q$SELECT api.enterprise_scim_mutate_v1(org,token,'direct-create',repeat('a',64),
  'group.create',NULL,'{}') FROM fixture$q$, '23505', NULL, 'legacy canonical receipt fails closed');
DELETE FROM public.enterprise_scim_users su USING fixture f WHERE su.id = f.second_mapping;
INSERT INTO public.enterprise_scim_group_members (organization_id,group_id,user_id)
SELECT org,group_id,second_user FROM fixture;
SELECT throws_ok($q$SELECT api.enterprise_scim_groups_v1(org,token,group_id,1,1) FROM fixture$q$,
  '22023', NULL, 'unmapped membership never falls back to a canonical ID');
UPDATE public.enterprise_scim_tokens t SET expires_at = now() - interval '1 day' FROM fixture f WHERE t.id = f.token;
SELECT throws_ok($q$SELECT api.enterprise_scim_users_v1(org,token,NULL,1,10,NULL) FROM fixture$q$,
  '42501', NULL, 'expired token ID cannot read the directory');

SELECT is((SELECT count(*) FROM api.enterprise_scim_authenticate_token_v1(repeat('2',64))), 0::bigint,
  'expired token cannot authenticate');
SELECT is((SELECT count(*) FROM api.enterprise_scim_rotate_token_v1(repeat('2',64),repeat('4',64),'scim_Expired')),
  0::bigint, 'expired token cannot rotate');
UPDATE public.enterprise_scim_tokens t SET expires_at = NULL, active = false FROM fixture f WHERE t.id = f.token;
SELECT is((SELECT count(*) FROM api.enterprise_scim_authenticate_token_v1(repeat('2',64))), 0::bigint,
  'inactive unrevoked token cannot authenticate');
SELECT is((SELECT count(*) FROM api.enterprise_scim_rotate_token_v1(repeat('2',64),repeat('5',64),'scim_Inactive')),
  0::bigint, 'inactive unrevoked token cannot rotate');

SELECT * FROM finish();
ROLLBACK;
