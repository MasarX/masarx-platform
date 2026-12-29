BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT plan(10);

SELECT ok(to_regclass('public.tenant_support_access_requests') IS NOT NULL, 'JIT request ledger exists');
SELECT ok(to_regclass('public.tenant_support_sessions') IS NOT NULL, 'support sessions remain available');
SELECT has_function('public', 'support_access_request_v1', ARRAY['jsonb'], 'request RPC exists');
SELECT has_function('public', 'support_access_approve_v1', ARRAY['uuid'], 'approval RPC exists');
SELECT has_function('public', 'support_access_start_approved_v1', ARRAY['uuid'], 'approved start RPC exists');
SELECT has_function('public', 'support_access_revoke_v1', ARRAY['uuid'], 'tenant revoke RPC exists');
SELECT has_function('public', 'ui_tenant_support_alert_v1', ARRAY[]::text[], 'tenant alert read exists');
SELECT has_function('request_guard', 'support_session_allows_v1', ARRAY['text','text'], 'support request guard exists');
SELECT is((SELECT requested_resource_scopes FROM public.tenant_support_sessions LIMIT 0), NULL::jsonb, 'support scope column is typed');
SELECT ok(has_table_privilege('authenticated', 'public.tenant_support_access_requests', 'SELECT') IS FALSE, 'request ledger is not directly readable');

SELECT * FROM finish();
ROLLBACK;
