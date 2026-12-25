BEGIN;
SELECT plan(6);

SELECT ok(NOT has_function_privilege('anon', 'public.ui_list_workflow_events_v1()', 'EXECUTE'), 'signed-out visitors cannot call the public function');
SELECT ok(NOT has_function_privilege('anon', 'api.ui_list_workflow_events_v1()', 'EXECUTE'), 'signed-out visitors cannot call the api function');
SELECT ok(has_function_privilege('authenticated', 'api.ui_list_workflow_events_v1()', 'EXECUTE'), 'signed-in people can call the api function');
SELECT ok(NOT (SELECT bool_or(p.prosecdef) FROM pg_proc p WHERE p.proname = 'ui_list_workflow_events_v1'), 'both functions run with the caller''s own access');

SET LOCAL ROLE authenticated;
SELECT is(
  jsonb_array_length(api.ui_list_workflow_events_v1()),
  (SELECT count(*)::int FROM public.workflow_business_action_inventory_v1),
  'the list holds exactly what the caller may read'
);
RESET ROLE;
SELECT ok(
  (SELECT bool_and(e ?& ARRAY['binding_key', 'configurability_status', 'registered_stage_count'])
     FROM jsonb_array_elements(api.ui_list_workflow_events_v1()) e),
  'each event says whether it can be changed and how many places it runs'
);

SELECT * FROM finish();
ROLLBACK;
