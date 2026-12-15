BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(5);

-- Guard the expensive operations directly, without a machine-dependent time limit.
SELECT is((
  SELECT array_agg(proname::text ORDER BY proname)
    FROM pg_proc
   WHERE pronamespace = 'public'::regnamespace
     AND (proname LIKE 'ui_read_registry_%' OR proname = 'normalize_ui_read_registry_import_v1')
     AND prosrc ~* 'v_updated_resources\s*:=\s*v_updated_resources\s*\|\|'
), NULL::text[], 'registry passes never concatenate the growing JSONB resource array');

SELECT matches(pg_get_functiondef('public.list_lookup_values_v1(text)'::regprocedure),
  '(?is)as\s+materialized\s*\(\s*select\s+distinct\M.*lookup_category.*user_has_permission_v1',
  'only distinct capabilities for matching lookup fields reach the permission checks');

WITH input AS (
  SELECT '{"resources":[{"key":"b","columns":[{"key":"y"},{"key":"x"}]},
    {"key":"tabular_import_runs"},{"key":"a","columns":[]},{"key":"b"}]}'::jsonb AS registry
), normalized AS MATERIALIZED (
  SELECT public.normalize_ui_read_registry_import_v1(registry) AS registry FROM input
)
SELECT is(jsonb_path_query_array(registry, '$.resources[*].key'),
          '["b","tabular_import_runs","a","b"]'::jsonb,
          'normalization preserves order and duplicates and replaces import history in place')
FROM normalized;

SELECT is(public.ui_read_registry_preserve_import_policy_limits_v1(
  '{"resources":[{"key":"b","import":{"max_rows":"9"}},{"key":"b","import":{"max_rows":12}}]}',
  '{"resources":[{"key":"a"},{"key":"b"}]}'
)->'resources', '[{"key":"a","import":{}},{"key":"b","import":{"max_rows":9}}]'::jsonb,
  'policy limits still use the first raw resource with the same key');

SELECT is(jsonb_path_query_array(public.ui_read_registry_enrich_lookup_defaults_v1(
  '{"resources":[{"columns":[{"key":"y"},{"key":"x"}]},{"columns":[]}]}'
), '$.resources[*].columns[*].key'), '["y","x"]'::jsonb,
  'lookup enrichment preserves column order across empty resources');

SELECT * FROM finish();
ROLLBACK;
