BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(26);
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
WITH receipts AS (
  SELECT 'marketplace' AS name, jsonb_object_agg(key, value) AS data
  FROM public.marketplace_review_readback_state_v1 WHERE key IN ('plan_before', 'plan_after', 'plan_delta')
  UNION ALL
  SELECT 'webhook', jsonb_object_agg(key, value)
  FROM public.webhook_followup_readback_state_v1 WHERE key IN ('plan_before', 'plan_after', 'plan_delta')
)
SELECT ok(
  jsonb_array_length(data->'plan_delta') > 0
  AND NOT EXISTS (SELECT FROM jsonb_array_elements(data->'plan_delta') e
    WHERE data->'plan_before' @> jsonb_build_array(e))
  AND data->'plan_after' = (
    SELECT jsonb_agg(e ORDER BY e->>'object_kind', (e->>'object_id')::oid, e->>'privilege', e->>'column_name')
    FROM jsonb_array_elements((data->'plan_before') || (data->'plan_delta')) e
  ), name || ' repair preserves exactly the sealed additive grant delta'
) FROM receipts ORDER BY name;
WITH live AS (
  SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name) AS value
  FROM public.ui_rpc_executor_privilege_plan_v1() p
)
SELECT is((SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after'),
  live.value, 'marketplace receipt matches the complete repaired plan'),
  ok(live.value @> (SELECT value FROM public.webhook_followup_readback_state_v1 WHERE key = 'plan_after')
    AND NOT (SELECT value FROM public.webhook_followup_readback_state_v1 WHERE key = 'plan_after')
      @> (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_delta'),
    'webhook receipt remains a prior epoch without the later marketplace grant')
FROM live;
SELECT ok(NOT EXISTS (
  SELECT FROM (VALUES
    ('authenticated', ARRAY['label_design_drafts','zones','zone_districts','webhook_sources']),
    ('service_role', ARRAY['label_design_drafts','zones','zone_districts','webhook_sources','baskets',
      'basket_items','basket_transitions','workflow_binding_registry','workflow_binding_stage_registry',
      'workflow_binding_dispatches','inventory_balances_v1'])
  ) AS grants(role_name, views), unnest(views) AS view_name, unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS privilege
  WHERE NOT has_table_privilege(role_name, 'api.' || view_name, privilege)
), 'application roles retain all required API view grants');
SELECT ok(NOT EXISTS (
  SELECT FROM pg_roles, unnest(ARRAY['SELECT','INSERT']) AS privilege
  WHERE rolname IN ('service_role','edge_label_renderer_role')
    AND NOT has_table_privilege(rolname, 'api.metrics_webhook_events', privilege)
) AND has_function_privilege('anon', 'api.public_tracking_config_v1()', 'EXECUTE'),
  'webhook metrics writes and anonymous tracking access survive repair');
SELECT ok(NOT EXISTS (
  SELECT FROM unnest(ARRAY['api.list_notifications_v1(jsonb)', 'api.mark_notification_read_v1(text)',
    'api.mark_all_notifications_read_v1()']) AS routine
  WHERE NOT has_function_privilege('authenticated', routine, 'EXECUTE')
     OR has_function_privilege('anon', routine, 'EXECUTE')
     OR has_function_privilege('service_role', routine, 'EXECUTE')
), 'notification functions remain restricted to authenticated callers');
SELECT * FROM finish();
ROLLBACK;
