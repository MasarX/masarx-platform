BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(9);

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

-- A correlated scan here repeats for every resource in every dashboard count.
SELECT ok(pg_get_functiondef('public.ui_rpc_registry_v1(text,uuid)'::regprocedure)
          !~* 'JOIN\s+LATERAL\s*\(',
          'RPC registry does not rescan global resources per scoped entry');

SELECT ok(split_part(pg_get_functiondef('public.workflow_template_scope_allowed(text,uuid)'::regprocedure),
                     'BEGIN', 1) !~* 'current_user_(scope_id|client_id)\(',
          'workflow counts do not resolve narrower caller IDs for every template');

SELECT is(public.ui_rpc_registry_v1(public.get_root_scope_type_key_v1(), NULL),
          public.resolve_settings_merged('ui_read_registry', public.get_root_scope_type_key_v1(), NULL),
          'the unmodified canonical registry retains every resource and field');

CREATE FUNCTION pg_temp.test_rpc_registry_merge() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  tenant_id uuid := gen_random_uuid();
  root_scope text := public.get_root_scope_type_key_v1();
  schema_version integer;
BEGIN
  INSERT INTO public.organizations(id, name, slug)
    VALUES (tenant_id, 'Registry fixture', 'registry-' || tenant_id);
  SELECT version INTO STRICT schema_version FROM public.schema_registry
    WHERE category = 'ui_read_registry' AND is_active ORDER BY version DESC LIMIT 1;
  PERFORM public.upsert_settings_value_v1('ui_read_registry', root_scope, NULL,
    '{"resources":[
      {"key":"a","relation":"public.first","capability_read":"first.read"},
      {"key":"a","relation":"public.other","capability_read":"other.read"},
      {"key":"b","relation":"public.second"}
    ]}'::jsonb, schema_version, 'Rollback-only global registry fixture');
  PERFORM public.upsert_settings_value_v1('ui_read_registry', 'tenant', tenant_id,
    '{"resources":[
      {"key":"b","relation":"public.other","label":"Second"},
      {"key":"unknown","relation":"public.extra"},
      {"key":"a","relation":"public.other","capability_read":"other.read","label":"A"},
      {"key":"a","label":"Again"}
    ]}'::jsonb, schema_version, 'Rollback-only scoped registry fixture');
  -- Registry normalization also adds import metadata and the import history resource.
  RETURN NEXT is((
    SELECT jsonb_agg(jsonb_build_array(resource->>'key', resource->>'relation',
             resource->>'capability_read', resource->>'label') ORDER BY ordinal)
      FROM jsonb_array_elements(public.ui_rpc_registry_v1('tenant', tenant_id)->'resources')
           WITH ORDINALITY AS scoped(resource, ordinal)
     WHERE resource->>'key' IN ('a', 'b', 'unknown')
  ), '[
      ["b","public.second",null,"Second"],
      ["a","public.first","first.read","A"],
      ["a","public.first","first.read","Again"]
    ]'::jsonb, 'first global authority wins, unknown keys drop, scoped order and labels survive');
END;
$test$;

SELECT * FROM pg_temp.test_rpc_registry_merge();

SELECT * FROM finish();
ROLLBACK;
