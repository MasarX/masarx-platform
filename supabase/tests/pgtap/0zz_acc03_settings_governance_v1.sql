BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp;
SELECT plan(11);

SELECT ok((SELECT attnotnull FROM pg_attribute WHERE attrelid = 'public.effective_settings_versions'::regclass AND attname = 'is_pinned'),
  'version pin state is required');
SELECT ok((SELECT attnotnull FROM pg_attribute WHERE attrelid = 'public.effective_settings'::regclass AND attname = 'is_pinned'),
  'projection pin state is required');
-- A missing signature fails the regprocedure cast. Check the full grant matrix for each RPC.
SELECT ok(has_function_privilege('authenticated', p.oid, 'EXECUTE')
  AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
  AND NOT has_function_privilege('service_role', p.oid, 'EXECUTE')
  AND NOT has_function_privilege('ui_rpc_executor', p.oid, 'EXECUTE')
  AND NOT EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner)))
                  WHERE grantee = 0 AND privilege_type = 'EXECUTE'), f.signature || ' is authenticated only')
FROM unnest(ARRAY[
  'api.organization_settings_hierarchy_read_v1(text[])',
  'api.effective_setting_override_v1(text,uuid,jsonb,integer,text,uuid)',
  'api.effective_setting_reset_v1(text,uuid,text,uuid)',
  'api.effective_setting_governance_v1(text,uuid,boolean,boolean,text,uuid)',
  'public.effective_setting_override_v1(text,uuid,jsonb,integer,text,uuid)',
  'public.effective_setting_reset_v1(text,uuid,text,uuid)',
  'public.effective_setting_governance_v1(text,uuid,boolean,boolean,text,uuid)'
]) f(signature) JOIN pg_proc p ON p.oid = f.signature::regprocedure;
SELECT ok(position('settings.governance_changed' in pg_get_functiondef('public.effective_setting_governance_v1(text,uuid,boolean,boolean,text,uuid)'::regprocedure)) > 0,
  'governance writes an audit event');

SELECT ok(NOT EXISTS (
  SELECT 1 FROM unnest(ARRAY['anon','authenticated','service_role','ui_rpc_executor']) AS r(role_name)
  WHERE has_function_privilege(r.role_name, 'public.append_effective_setting_v1(text,uuid,jsonb,integer,boolean,boolean)', 'EXECUTE')
     OR has_function_privilege(r.role_name, 'public.assert_effective_setting_change_v1(text,uuid,boolean,uuid)', 'EXECUTE')
), 'internal helpers are inaccessible to all client and executor roles');
SELECT * FROM finish();
ROLLBACK;
