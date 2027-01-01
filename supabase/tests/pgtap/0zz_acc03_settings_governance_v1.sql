BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp;
SELECT plan(18);

SELECT ok(to_regprocedure('public.effective_setting_override_v1(text,uuid,jsonb,integer,text)') IS NOT NULL,
  'hierarchy override RPC exists');
SELECT ok(to_regprocedure('public.effective_setting_reset_v1(text,uuid,text)') IS NOT NULL,
  'hierarchy reset RPC exists');
SELECT ok(to_regprocedure('public.effective_setting_governance_v1(text,uuid,boolean,boolean,text)') IS NOT NULL,
  'hierarchy lock and pin RPC exists');
SELECT ok(to_regprocedure('api.organization_settings_hierarchy_read_v1(text[])') IS NOT NULL,
  'hierarchy read RPC exists');
SELECT ok((SELECT attnotnull FROM pg_attribute WHERE attrelid = 'public.effective_settings_versions'::regclass AND attname = 'is_pinned'),
  'version pin state is required');
SELECT ok((SELECT attnotnull FROM pg_attribute WHERE attrelid = 'public.effective_settings'::regclass AND attname = 'is_pinned'),
  'projection pin state is required');
SELECT ok(has_function_privilege('authenticated', 'public.effective_setting_override_v1(text,uuid,jsonb,integer,text)', 'EXECUTE'),
  'authenticated can request a lower-level override');
SELECT ok(has_function_privilege('authenticated', 'public.effective_setting_reset_v1(text,uuid,text)', 'EXECUTE'),
  'authenticated can request a lower-level reset');
SELECT ok(has_function_privilege('authenticated', 'public.effective_setting_governance_v1(text,uuid,boolean,boolean,text)', 'EXECUTE'),
  'authenticated can govern a parent lock and pin');
SELECT ok(NOT has_function_privilege('anon', 'public.effective_setting_override_v1(text,uuid,jsonb,integer,text)', 'EXECUTE'),
  'anonymous users cannot override settings');
SELECT ok(NOT has_function_privilege('anon', 'public.effective_setting_reset_v1(text,uuid,text)', 'EXECUTE'),
  'anonymous users cannot reset settings');
SELECT ok(NOT has_function_privilege('anon', 'public.effective_setting_governance_v1(text,uuid,boolean,boolean,text)', 'EXECUTE'),
  'anonymous users cannot govern settings');
SELECT ok((SELECT NOT EXISTS (SELECT 1 FROM aclexplode(COALESCE(proacl, acldefault('f', proowner))) WHERE grantee = 0 AND privilege_type = 'EXECUTE')
  FROM pg_proc WHERE oid = 'public.effective_setting_override_v1(text,uuid,jsonb,integer,text)'::regprocedure),
  'PUBLIC cannot execute the override function');
SELECT ok((SELECT NOT EXISTS (SELECT 1 FROM aclexplode(COALESCE(proacl, acldefault('f', proowner))) WHERE grantee = 0 AND privilege_type = 'EXECUTE')
  FROM pg_proc WHERE oid = 'public.effective_setting_reset_v1(text,uuid,text)'::regprocedure),
  'PUBLIC cannot execute the reset function');
SELECT ok((SELECT NOT EXISTS (SELECT 1 FROM aclexplode(COALESCE(proacl, acldefault('f', proowner))) WHERE grantee = 0 AND privilege_type = 'EXECUTE')
  FROM pg_proc WHERE oid = 'public.effective_setting_governance_v1(text,uuid,boolean,boolean,text)'::regprocedure),
  'PUBLIC cannot execute the governance function');
SELECT ok(position('settings.governance_changed' in pg_get_functiondef('public.effective_setting_governance_v1(text,uuid,boolean,boolean,text)'::regprocedure)) > 0,
  'governance writes an audit event');

SELECT ok(NOT EXISTS (
  SELECT 1 FROM unnest(ARRAY['anon','authenticated','service_role','ui_rpc_executor']) AS r(role_name)
  WHERE has_function_privilege(r.role_name, 'public.append_effective_setting_v1(text,uuid,jsonb,integer,boolean,boolean)', 'EXECUTE')
     OR has_function_privilege(r.role_name, 'public.assert_effective_setting_change_v1(text,uuid,boolean)', 'EXECUTE')
), 'internal helpers are inaccessible to all client and executor roles');
SELECT ok(NOT EXISTS (
  SELECT 1 FROM unnest(ARRAY[
    'api.effective_setting_override_v1(text,uuid,jsonb,integer,text)',
    'api.effective_setting_reset_v1(text,uuid,text)',
    'api.effective_setting_governance_v1(text,uuid,boolean,boolean,text)',
    'api.organization_settings_hierarchy_read_v1(text[])'
  ]) AS f(signature)
  WHERE NOT has_function_privilege('authenticated', f.signature, 'EXECUTE')
     OR has_function_privilege('anon', f.signature, 'EXECUTE')
     OR has_function_privilege('ui_rpc_executor', f.signature, 'EXECUTE')
     OR has_function_privilege('service_role', f.signature, 'EXECUTE')
), 'only authenticated callers have the public API grants');

SELECT * FROM finish();
ROLLBACK;
