BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp;

SELECT plan(12);

SELECT has_function('public', 'enterprise_scim_mutate_v1', ARRAY['uuid', 'uuid', 'text', 'text', 'text', 'uuid', 'jsonb'], 'SCIM atomic mutation RPC exists');
SELECT function_returns('public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)', 'jsonb', 'SCIM mutation RPC returns a replayable response envelope');
SELECT volatility_is('public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)', 'volatile', 'SCIM mutation RPC is transactional');
SELECT is(
  has_function_privilege('service_role', 'public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)', 'EXECUTE'),
  true,
  'service_role can execute the SCIM mutation RPC'
);
SELECT is(
  has_function_privilege('anon', 'public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)', 'EXECUTE'),
  false,
  'anon cannot execute the SCIM mutation RPC'
);
SELECT is(
  has_function_privilege('authenticated', 'public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)', 'EXECUTE'),
  false,
  'authenticated cannot execute the SCIM mutation RPC'
);

SELECT ok(position('ON CONFLICT (organization_id, idempotency_key) DO NOTHING' IN pg_get_functiondef('public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)'::regprocedure)) > 0, 'mutation RPC atomically claims idempotency');
SELECT ok(position('FOR UPDATE' IN pg_get_functiondef('public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)'::regprocedure)) > 0, 'mutation RPC serializes concurrent retries');
SELECT ok(position('response_status = v_status' IN pg_get_functiondef('public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)'::regprocedure)) > 0, 'mutation RPC stores the committed response');
SELECT ok(position('source' IN pg_get_functiondef('public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)'::regprocedure)) > 0, 'RBAC changes carry SCIM source metadata');
SELECT ok(position('group_member_removed' IN pg_get_functiondef('public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)'::regprocedure)) > 0, 'member removal has an auditable reason');
SELECT ok(position('g.active AND g.role_id = v_role_id' IN pg_get_functiondef('public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)'::regprocedure)) > 0, 'group revocation is restricted to active mapped tenant roles');

SELECT * FROM finish();
ROLLBACK;
