BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp;
SELECT plan(14);

SELECT has_table('public', 'ops_metric_rollup_config', 'metric rollup config exists');
SELECT has_table('public', 'ops_metric_observations', 'metric observations exist');
SELECT has_table('public', 'ops_metric_rollups', 'metric rollups exist');
SELECT has_table('public', 'ops_metric_alerts', 'metric alerts exist');
SELECT has_function('public', 'record_ops_metric_observation_v1', ARRAY['text','numeric','uuid','text','jsonb','timestamp with time zone','text'], 'observation writer exists');
SELECT has_function('public', 'run_ops_metric_rollup_worker_v1', ARRAY[]::text[], 'rollup worker exists');
SELECT has_function('public', 'get_ops_metric_owner_rollups_v1', ARRAY['text','uuid','integer'], 'owner read function exists');

SELECT is((SELECT count(*)::integer FROM public.ops_metric_rollup_config WHERE organization_id IS NULL), 10, 'all Track 5 metric definitions are seeded');
SELECT ok((SELECT bool_and(enabled) FROM public.ops_metric_rollup_config WHERE organization_id IS NULL), 'seeded metrics are enabled');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.ops_metric_observations'::regclass), 'observations use RLS');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.ops_metric_rollups'::regclass), 'rollups use RLS');

SELECT results_eq(
  $$SELECT has_function_privilege('authenticated', 'public.run_ops_metric_rollup_worker_v1()', 'EXECUTE')$$,
  $$VALUES (false)$$,
  'authenticated cannot execute the worker'
);
SELECT results_eq(
  $$SELECT has_function_privilege('anon', 'public.get_ops_metric_owner_rollups_v1(text,uuid,integer)', 'EXECUTE')$$,
  $$VALUES (false)$$,
  'anon cannot execute owner drilldowns'
);
SELECT results_eq(
  $$SELECT has_function_privilege('authenticated', 'public.get_ops_metric_owner_rollups_v1(text,uuid,integer)', 'EXECUTE')$$,
  $$VALUES (true)$$,
  'authenticated can execute tenant-safe owner drilldowns'
);

SELECT finish();
ROLLBACK;
