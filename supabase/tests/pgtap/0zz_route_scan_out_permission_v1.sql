BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp;

SELECT plan(14);

SELECT ok(
  to_regprocedure('public.route_run_scan_out_reconciliation_v1(uuid)') IS NOT NULL,
  'canonical route scan reconciliation function exists'
);
SELECT ok(
  to_regprocedure('api.route_run_scan_out_reconciliation_v1(uuid)') IS NOT NULL,
  'API route scan reconciliation wrapper exists'
);
SELECT ok(
  (SELECT prosecdef FROM pg_proc WHERE oid = to_regprocedure('public.route_run_scan_out_reconciliation_v1(uuid)')),
  'canonical route scan reconciliation remains SECURITY DEFINER'
);
SELECT ok(
  (SELECT prosecdef FROM pg_proc WHERE oid = to_regprocedure('api.route_run_scan_out_reconciliation_v1(uuid)')),
  'API route scan reconciliation remains SECURITY DEFINER'
);
SELECT ok(
  NOT has_function_privilege('authenticated', 'public.route_run_scan_out_reconciliation_v1(uuid)', 'EXECUTE'),
  'authenticated cannot execute the internal route scan reconciliation function directly'
);
SELECT ok(
  has_function_privilege('authenticated', 'api.route_run_scan_out_reconciliation_v1(uuid)', 'EXECUTE'),
  'authenticated can execute the API route scan reconciliation wrapper'
);
SELECT ok(
  has_function_privilege('service_role', 'public.route_run_scan_out_reconciliation_v1(uuid)', 'EXECUTE'),
  'service workflows retain execution of the internal route scan reconciliation function'
);
SELECT ok(
  NOT has_function_privilege('anon', 'public.route_run_scan_out_reconciliation_v1(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.route_run_scan_out_reconciliation_v1(uuid)', 'EXECUTE'),
  'anonymous callers cannot execute either route scan reconciliation function'
);
SELECT ok(
  position('route_run_actor_can_read_v1(' IN pg_get_functiondef(to_regprocedure('public.route_run_scan_out_reconciliation_v1(uuid)'))) > 0,
  'canonical route scan reconciliation checks the caller route permission'
);
SELECT ok(
  position('assert_capability_v1(' IN pg_get_functiondef(to_regprocedure('api.route_run_scan_out_reconciliation_v1(uuid)'))) > 0,
  'API route scan reconciliation retains its routes.read capability check'
);
SELECT is(
  public.route_run_scan_out_reconciliation_v1(gen_random_uuid()),
  NULL::jsonb,
  'a missing canonical route preserves the existing NULL result'
);

CREATE FUNCTION pg_temp.test_route_scan_permission_boundary_v1()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_route UUID := gen_random_uuid();
  v_result JSONB;
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Route scan permission fixture', 'route-scan-' || left(v_org::text, 8));
  INSERT INTO public.route_runs (id, organization_id, status)
  VALUES (v_route, v_org, 'planned');

  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(
    format('SELECT public.route_run_scan_out_reconciliation_v1(%L::uuid)', v_route),
    '42501', NULL,
    'an authenticated caller without route visibility is denied before route scans are read'
  );

  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  EXECUTE 'SET LOCAL ROLE service_role';
  v_result := public.route_run_scan_out_reconciliation_v1(v_route);
  RETURN NEXT ok(v_result IS NOT NULL AND v_result->>'route_run_id' = v_route::text,
    'service-role route reconciliation retains its existing bypass');

  RETURN NEXT is(
    public.route_run_scan_out_reconciliation_v1(gen_random_uuid()),
    NULL::jsonb,
    'a missing route remains NULL for the authorized service workflow'
  );

  EXECUTE 'SET LOCAL ROLE postgres';
END;
$test$;

SELECT * FROM pg_temp.test_route_scan_permission_boundary_v1();

SELECT * FROM finish();
ROLLBACK;
