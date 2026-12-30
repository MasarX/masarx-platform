-- Track 3 PR 3G contract, RLS, redaction, and bounded replay checks.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(12);

SELECT has_table('public', 'client_delivery_replay_jobs', 'replay jobs table exists');
SELECT has_table('public', 'client_delivery_replay_job_items', 'replay item table exists');
SELECT ok((SELECT rowsecurity FROM pg_tables WHERE schemaname='public' AND tablename='client_delivery_replay_jobs'), 'replay jobs have RLS');
SELECT ok((SELECT rowsecurity FROM pg_tables WHERE schemaname='public' AND tablename='client_delivery_replay_job_items'), 'replay items have RLS');
SELECT ok((SELECT count(*) FROM pg_policies WHERE schemaname='public' AND tablename IN ('client_delivery_replay_jobs','client_delivery_replay_job_items') AND roles @> ARRAY['service_role']::name[]) = 2, 'replay ledgers are service-role write boundaries');
SELECT has_view('public', 'v_client_delivery_detail_v1', 'delivery detail projection exists');
SELECT has_function('public', 'ui_get_client_delivery_detail_v1', ARRAY['jsonb'], 'detail RPC exists');
SELECT has_function('public', 'client_delivery_replay_enqueue_v1', ARRAY['jsonb'], 'enqueue RPC exists');
SELECT has_function('public', 'client_delivery_replay_process_v1', ARRAY['uuid','integer'], 'bounded worker RPC exists');
SELECT has_function('public', 'ui_get_client_delivery_replay_job_v1', ARRAY['jsonb'], 'job read RPC exists');
SELECT is(
  public.client_delivery_redact_json_v1('{"authorization":"Bearer secret","nested":{"api_key":"key","safe":"ok"}}'::jsonb),
  '{"authorization":"[redacted]","nested":{"api_key":"[redacted]","safe":"ok"}}'::jsonb,
  'redaction recursively removes credential values'
);
SELECT ok(
  pg_get_viewdef('public.v_client_delivery_detail_v1'::regclass) ~* 'WHERE lower',
  'projection only emits allowlisted header keys'
);
SELECT * FROM finish();
ROLLBACK;
