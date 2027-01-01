BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(13);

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

SELECT ok(NOT has_function_privilege('ui_rpc_executor', 'api.record_edge_invocation_metric_v1(text,text,integer,integer,text,uuid,boolean,uuid)', 'EXECUTE'), 'UI executor cannot inject observations');
SELECT ok(NOT has_table_privilege('ui_rpc_executor', 'public.edge_invocation_metrics', 'INSERT,UPDATE,DELETE'), 'UI executor cannot mutate observations');

SELECT ok(NOT has_table_privilege('ui_rpc_executor', 'public.edge_invocation_metrics', 'SELECT'), 'no direct executor grant outside the read registry');

CREATE FUNCTION pg_temp.verify_metric_visibility() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  own_org uuid := gen_random_uuid();
  other_org uuid := gen_random_uuid();
  viewer uuid := gen_random_uuid();
  driver uuid := gen_random_uuid();
  correlation uuid := gen_random_uuid();
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES
    (own_org, 'Metrics test', 'metrics-' || own_org),
    (other_org, 'Other metrics test', 'metrics-' || other_org);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (viewer, own_org, viewer || '@example.test', 'Metrics operator', 'ops_admin', 'active', 'tenant'),
         (driver, own_org, driver || '@example.test', 'Metrics driver', 'driver', 'active', 'tenant');

  SET LOCAL ROLE service_role;
  PERFORM api.record_edge_invocation_metric_v1('edge','GET',7,200,repeat('a',32),correlation,true,own_org);
  PERFORM api.record_edge_invocation_metric_v1('edge','GET',9,200,repeat('b',32),correlation,true,other_org);
  PERFORM api.record_edge_invocation_metric_v1('edge','GET',8,401,repeat('c',32),correlation,true,NULL);
  RESET ROLE;

  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', viewer::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', viewer, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is((SELECT array_agg(organization_id) FROM public.edge_invocation_metrics WHERE correlation_id = correlation),
    ARRAY[own_org], 'operators only see the matching organization');
  RESET ROLE;

  PERFORM set_config('request.jwt.claim.sub', driver::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', driver, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is((SELECT count(*) FROM public.edge_invocation_metrics WHERE correlation_id = correlation),
    0::bigint, 'organization membership without observability access grants no rows');
  RESET ROLE;
END;
$test$;
SELECT * FROM pg_temp.verify_metric_visibility();
SELECT * FROM finish();
ROLLBACK;
