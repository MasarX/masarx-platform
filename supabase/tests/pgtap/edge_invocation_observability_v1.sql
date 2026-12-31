BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(8);

SELECT ok(NOT has_function_privilege('anon', 'api.record_edge_invocation_metric_v1(text,text,integer,integer,text,uuid,boolean,uuid)', 'EXECUTE'), 'anonymous callers cannot write');
SELECT ok(NOT has_function_privilege('authenticated', 'api.record_edge_invocation_metric_v1(text,text,integer,integer,text,uuid,boolean,uuid)', 'EXECUTE'), 'authenticated callers cannot spoof observations');
SELECT ok(NOT has_table_privilege('authenticated', 'public.edge_invocation_metrics', 'INSERT,UPDATE,DELETE'), 'authenticated users cannot mutate the underlying table');
SELECT ok(NOT has_table_privilege('service_role', 'public.edge_invocation_metrics', 'UPDATE,DELETE'), 'writer cannot alter history');

SET LOCAL ROLE service_role;
SELECT lives_ok($test$
  SELECT api.record_edge_invocation_metric_v1('edge','POST',17,503,repeat('c',32),gen_random_uuid(),false,null)
$test$, 'service can append an unscoped failure');
SELECT is((SELECT outcome FROM public.edge_invocation_metrics WHERE trace_id = repeat('c',32) LIMIT 1), 'error', 'outcome follows the status code');
SELECT throws_ok($test$
  SELECT api.record_edge_invocation_metric_v1('edge','GET',1,200,repeat('0',32),gen_random_uuid(),true,null)
$test$, '23514', NULL, 'reject invalid trace ID');
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*) FROM public.edge_invocation_metrics WHERE trace_id = repeat('c',32)), 0::bigint, 'unscoped rows are invisible to end users');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
