BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(23);
SELECT public.refresh_api_contract_views_v1();
SELECT has_schema('api', 'api schema exists');
SELECT has_view('api', 'notification_reads', 'notification_reads API view exists');
SELECT has_view('api', 'notification_read_all', 'notification_read_all API view exists');
SELECT has_view('api', 'route_runs', 'route_runs projection survives refresh');
SELECT has_view('api', 'route_stops', 'route_stops projection survives refresh');
SELECT ok(NOT has_table_privilege('service_role', 'api.route_stops', 'SELECT'), 'route_stops keeps service_role access revoked');
SELECT has_view('api', 'support_cases', 'support_cases scoped projection survives refresh');
SELECT has_view('api', 'marketplace_requests', 'marketplace_requests projection survives refresh');
SELECT has_view('public', 'v_route_run_directory', 'route run directory survives CASCADE refresh');
SELECT has_view('public', 'console_route_run_directory_read_v1', 'console route directory read view survives refresh');
SELECT ok(NOT has_table_privilege('authenticated', 'public.console_route_run_directory_read_v1', 'SELECT') AND NOT has_table_privilege('service_role', 'public.console_route_run_directory_read_v1', 'SELECT'), 'console route directory read view keeps executor-only access');
SELECT has_column('api', 'route_runs', 'route_execution_manifest', 'route_runs keeps execution manifest column');
SELECT has_column('api', 'route_stops', 'destination_address', 'route_stops keeps destination address column');
SELECT has_column('api', 'support_cases', 'requester_channel', 'support_cases keeps requester scope column');
SELECT has_column('api', 'marketplace_requests', 'private_pool', 'marketplace_requests keeps private-pool projection');
SELECT has_column('api', 'geocodes', 'latitude', 'geocodes keeps scalar latitude projection');
SELECT hasnt_column('api', 'webhook_sources', 'auth_token_digest', 'webhook API projection excludes token digest');
SELECT ok(
  has_schema_privilege('authenticated', 'api', 'USAGE')
  AND has_schema_privilege('service_role', 'api', 'USAGE')
  AND has_schema_privilege('anon', 'api', 'USAGE'),
  'api schema privileges preserve the public tracking facade'
);
SELECT ok(
  has_table_privilege('ui_rpc_executor', 'api.route_runs', 'SELECT')
  AND NOT has_table_privilege('ui_rpc_executor', 'api.route_runs', 'INSERT'),
  'ui_rpc_executor keeps read-only route view access'
);
SELECT ok(
  (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after')
    IS NOT DISTINCT FROM (SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name), '[]'::jsonb) FROM public.ui_rpc_executor_privilege_plan_v1() p),
  'marketplace receipt epoch matches the complete live executor plan after API view repair'
);
SELECT ok(
  (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before')
    IS NOT DISTINCT FROM (SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name), '[]'::jsonb) FROM public.ui_rpc_executor_privilege_plan_v1() p),
  'marketplace receipt baseline matches the complete live executor plan after API view repair'
);
SELECT ok(
  (SELECT value FROM public.webhook_followup_readback_state_v1 WHERE key = 'plan_after')
    IS NOT DISTINCT FROM (SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name), '[]'::jsonb) FROM public.ui_rpc_executor_privilege_plan_v1() p),
  'webhook receipt epoch matches the complete live executor plan after API view repair'
);
SELECT ok(
  (SELECT value FROM public.webhook_followup_readback_state_v1 WHERE key = 'plan_before')
    IS NOT DISTINCT FROM (SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name), '[]'::jsonb) FROM public.ui_rpc_executor_privilege_plan_v1() p),
  'webhook receipt baseline matches the complete live executor plan after API view repair'
);
SELECT * FROM finish();
ROLLBACK;
