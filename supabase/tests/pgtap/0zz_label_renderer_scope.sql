BEGIN;

SELECT plan(25);

SELECT ok(
    NOT has_function_privilege('anon', 'public.invoke_label_renderer(integer)', 'EXECUTE'),
    'anon cannot EXECUTE invoke_label_renderer(int)'
);

SELECT ok(
    NOT has_function_privilege('authenticated', 'public.invoke_label_renderer(integer)', 'EXECUTE'),
    'authenticated cannot EXECUTE invoke_label_renderer(int)'
);

SELECT ok(
    has_function_privilege('service_role', 'public.invoke_label_renderer(integer)', 'EXECUTE'),
    'service_role can EXECUTE invoke_label_renderer(int)'
);

SELECT ok(
    has_function_privilege('edge_label_renderer_role', 'public.lease_label_jobs(uuid, integer, integer)', 'EXECUTE'),
    'edge_label_renderer_role can EXECUTE lease_label_jobs(uuid,int,int)'
);

SELECT ok(
    has_function_privilege('edge_label_renderer_role', 'public.lease_label_jobs_by_ids(uuid[], integer, integer)', 'EXECUTE'),
    'edge_label_renderer_role can EXECUTE lease_label_jobs_by_ids(uuid[],int,int)'
);

SELECT ok(
    has_function_privilege('edge_label_renderer_role', 'public.lease_label_jobs_by_ids_compact(uuid[], integer, integer)', 'EXECUTE'),
    'edge_label_renderer_role can EXECUTE lease_label_jobs_by_ids_compact(uuid[],int,int)'
);

SELECT ok(
    has_function_privilege('edge_label_renderer_role', 'public.get_label_jobs_status(uuid[])', 'EXECUTE'),
    'edge_label_renderer_role can EXECUTE get_label_jobs_status(uuid[])'   
);

SELECT ok(
    has_function_privilege('edge_label_renderer_role', 'public.compose_label_payloads(uuid[])', 'EXECUTE'),
    'edge_label_renderer_role can EXECUTE compose_label_payloads(uuid[])'
);

SELECT ok(
    has_function_privilege('edge_label_renderer_role', 'public.complete_label_jobs(jsonb)', 'EXECUTE'),
    'edge_label_renderer_role can EXECUTE complete_label_jobs(jsonb)'
);

SELECT ok(
    has_function_privilege(
      'edge_label_renderer_role',
      'public.log_decision(uuid, text, text, uuid, text, text, text, uuid, jsonb, text, uuid)',
      'EXECUTE'
    ),
    'edge_label_renderer_role can EXECUTE log_decision(uuid,text,text,uuid,text,text,text,uuid,jsonb,text,uuid)'
);

SELECT ok(
    NOT EXISTS (
      SELECT 1
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname = 'log_decision'
        AND oidvectortypes(p.proargtypes) = 'uuid, text, text, uuid, text, text, text, uuid, jsonb, text'
    )
    OR has_function_privilege(
      'edge_label_renderer_role',
      'public.log_decision(uuid, text, text, uuid, text, text, text, uuid, jsonb, text)',
      'EXECUTE'
    ),
    'edge_label_renderer_role can EXECUTE legacy log_decision(uuid,text,text,uuid,text,text,text,uuid,jsonb,text) when present'
);

SELECT ok(
    NOT has_function_privilege('authenticated', 'public.lease_label_jobs_by_ids(uuid[], integer, integer)', 'EXECUTE'),
    'authenticated cannot EXECUTE lease_label_jobs_by_ids(uuid[],int,int)'
);

SELECT ok(
    NOT has_function_privilege('authenticated', 'public.lease_label_jobs_by_ids_compact(uuid[], integer, integer)', 'EXECUTE'),
    'authenticated cannot EXECUTE lease_label_jobs_by_ids_compact(uuid[],int,int)'
);

SELECT ok(
    NOT has_function_privilege('authenticated', 'public.get_label_jobs_status(uuid[])', 'EXECUTE'),
    'authenticated cannot EXECUTE get_label_jobs_status(uuid[])'
);

SELECT ok(
    NOT has_function_privilege('authenticated', 'public.compose_label_payloads(uuid[])', 'EXECUTE'),
    'authenticated cannot EXECUTE compose_label_payloads(uuid[])'
);

SELECT ok(
    NOT has_function_privilege('authenticated', 'public.complete_label_jobs(jsonb)', 'EXECUTE'),
    'authenticated cannot EXECUTE complete_label_jobs(jsonb)'
);

SELECT ok(
    has_function_privilege('service_role', 'public.request_label_generation_batch(uuid, text, uuid, text, uuid[], text)', 'EXECUTE'),
    'service_role can EXECUTE request_label_generation_batch(uuid,text,uuid,text,uuid[],text)'
);

SELECT ok(
    has_function_privilege('service_role', 'public.compose_label_payloads(uuid[])', 'EXECUTE'),
    'service_role can EXECUTE compose_label_payloads(uuid[])'
);

SELECT ok(
    has_function_privilege('service_role', 'public.complete_label_jobs(jsonb)', 'EXECUTE'),
    'service_role can EXECUTE complete_label_jobs(jsonb)'
);

SELECT results_eq(
    $$SELECT count(*)::int FROM public.resolve_label_files_for_bundle(gen_random_uuid(), NULL, NULL, NULL, NULL)$$,
    ARRAY[0],
    'resolve_label_files_for_bundle accepts client/sender filters and returns empty when none match'
);

-- Use a fresh organization ID so the batch cannot claim another fixture's jobs.
CREATE FUNCTION pg_temp.check_renderer_calls() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  fixture_org uuid := gen_random_uuid();
  bundle_id uuid := gen_random_uuid();
  logged_id uuid;
  lease_sql text := format(
    'SELECT count(*)::integer FROM api.lease_label_jobs(p_organization_id => %L::uuid, p_lease_seconds => 60, p_max_jobs => 2)',
    fixture_org);
  leased integer;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (fixture_org, 'Renderer fixture', 'renderer-' || fixture_org);
  PERFORM set_config('request.jwt.claims', '{"sub":"edge-function","role":"edge_label_renderer_role"}', true);
  SET LOCAL ROLE edge_label_renderer_role;
  EXECUTE lease_sql INTO STRICT leased;
  logged_id := api.log_decision(fixture_org, 'label_print', 'label_bundle', bundle_id,
    'bundle_edge', 'completed', 'label_renderer');
  RESET ROLE;
  RETURN NEXT is(leased, 0, 'The renderer can request a batch from an empty organization through the generated API');
  RETURN NEXT ok(EXISTS (
    SELECT 1 FROM public.decision_log
    WHERE id = logged_id AND organization_id = fixture_org AND resource_id = bundle_id
      AND decision_point = 'bundle_edge' AND decision_outcome = 'completed'
  ), 'The renderer records the bundle decision through the generated API');
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  SET LOCAL ROLE anon;
  RETURN NEXT throws_ok(format(
    'SELECT api.log_decision(%L::uuid, %L, %L, %L::uuid, %L, %L, %L)',
    fixture_org, 'label_print', 'label_bundle', bundle_id, 'bundle_edge', 'completed', 'label_renderer'),
    '42501', 'permission denied for function log_decision', 'Anonymous calls cannot record renderer decisions');
  RETURN NEXT throws_ok(lease_sql, '42501', 'permission denied for function lease_label_jobs',
    'Anonymous calls cannot lease a renderer batch through the API');
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(lease_sql, '42501', 'permission denied for function lease_label_jobs',
    'Signed-in clients cannot lease a renderer batch through the API');
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.check_renderer_calls();
SELECT * FROM finish();

ROLLBACK;
