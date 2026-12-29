BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT has_index(
  'public', 'organizations', 'organizations_tenant_directory_name_idx',
  'tenant directory has a stable lower-name/id ordering index');
SELECT has_index(
  'public', 'organizations', 'organizations_tenant_directory_search_idx',
  'tenant directory search has a trigram index');
SELECT has_index(
  'public', 'organization_lifecycle', 'organization_lifecycle_tenant_directory_status_idx',
  'tenant lifecycle status filtering is indexed');
SELECT has_function(
  'public', 'ui_platform_tenants_v1', ARRAY['text', 'text', 'text', 'jsonb', 'integer'],
  'tenant directory exposes the bounded search/filter/cursor contract');
SELECT has_function(
  'api', 'ui_platform_tenants_v1', ARRAY['text', 'text', 'text', 'jsonb', 'integer'],
  'tenant directory API wrapper exposes the same contract');
SELECT ok(
  pg_get_functiondef('public.ui_platform_tenants_v1(text,text,text,jsonb,integer)'::regprocedure)
    LIKE '%next_cursor%' AND pg_get_functiondef('public.ui_platform_tenants_v1(text,text,text,jsonb,integer)'::regprocedure)
    LIKE '%ORDER BY lower(o.name), o.id%',
  'tenant directory returns a cursor and stable ordering');
SELECT ok(
  has_function_privilege('authenticated', 'api.ui_platform_tenants_v1(text,text,text,jsonb,integer)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.ui_platform_tenants_v1(text,text,text,jsonb,integer)', 'EXECUTE'),
  'tenant directory API is authenticated-only');

SELECT * FROM finish();
ROLLBACK;
