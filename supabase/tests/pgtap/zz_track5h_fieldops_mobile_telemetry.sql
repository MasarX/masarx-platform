-- pgTAP: Track 5H FieldOps mobile telemetry ingestion and SLO contracts.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(21);

SELECT has_table('public', 'fieldops_mobile_telemetry_events', 'mobile telemetry event ledger exists');
SELECT has_table('public', 'fieldops_mobile_telemetry_rollups', 'mobile telemetry rollup ledger exists');
SELECT has_index('public', 'fieldops_mobile_telemetry_events', 'fieldops_mobile_telemetry_events_org_time_idx', 'event ledger has tenant time index');
SELECT has_index('public', 'fieldops_mobile_telemetry_rollups', 'fieldops_mobile_telemetry_rollups_org_time_idx', 'rollup ledger has tenant time index');
SELECT ok((SELECT rowsecurity FROM pg_tables WHERE schemaname = 'public' AND tablename = 'fieldops_mobile_telemetry_events'), 'event ledger has RLS enabled');
SELECT ok((SELECT rowsecurity FROM pg_tables WHERE schemaname = 'public' AND tablename = 'fieldops_mobile_telemetry_rollups'), 'rollup ledger has RLS enabled');
SELECT ok(EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'fieldops_mobile_telemetry_events' AND policyname = 'fieldops_mobile_telemetry_events_service'), 'event ledger is service-only');
SELECT ok(EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'fieldops_mobile_telemetry_rollups' AND policyname = 'fieldops_mobile_telemetry_rollups_service'), 'rollup ledger is service-only');
SELECT ok(EXISTS (SELECT 1 FROM public.table_contracts WHERE table_schema = 'public' AND table_name = 'fieldops_mobile_telemetry_events'), 'event ledger is registered');
SELECT ok(EXISTS (SELECT 1 FROM public.table_contracts WHERE table_schema = 'public' AND table_name = 'fieldops_mobile_telemetry_rollups'), 'rollup ledger is registered');
SELECT has_function('api', 'ingest_fieldops_mobile_telemetry_v1', ARRAY['jsonb'], 'ingestion RPC exists');
SELECT has_function('api', 'read_fieldops_mobile_telemetry_rollups_v1', ARRAY['jsonb'], 'rollup RPC exists');
SELECT ok(has_function_privilege('authenticated', 'api.ingest_fieldops_mobile_telemetry_v1(jsonb)', 'EXECUTE'), 'authenticated can ingest telemetry');
SELECT ok(has_function_privilege('authenticated', 'api.read_fieldops_mobile_telemetry_rollups_v1(jsonb)', 'EXECUTE'), 'authenticated can read own rollups');
SELECT ok(NOT has_function_privilege('anon', 'api.ingest_fieldops_mobile_telemetry_v1(jsonb)', 'EXECUTE'), 'anon cannot ingest telemetry');
SELECT ok(NOT has_function_privilege('anon', 'api.read_fieldops_mobile_telemetry_rollups_v1(jsonb)', 'EXECUTE'), 'anon cannot read rollups');
SELECT ok(NOT has_table_privilege('authenticated', 'public.fieldops_mobile_telemetry_events', 'SELECT'), 'authenticated has no direct event table read');
SELECT ok(NOT has_table_privilege('authenticated', 'public.fieldops_mobile_telemetry_rollups', 'SELECT'), 'authenticated has no direct rollup table read');
SELECT ok(EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'api' AND p.proname = 'ingest_fieldops_mobile_telemetry_v1' AND p.prosecdef), 'ingestion is a reviewed security definer');
SELECT ok(EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'api' AND p.proname = 'read_fieldops_mobile_telemetry_rollups_v1' AND p.prosecdef), 'rollup read is a reviewed security definer');
SELECT is(
  public.redact_fieldops_mobile_telemetry_metadata_v1(jsonb_build_object(
    'source', 'rpc',
    'status', 'queued',
    'reason', 'Synthetic Customer +966500000123',
    'email', 'customer@example.test',
    'nested', jsonb_build_object('phone', '+966500000123')
  )),
  '{"source":"rpc","status":"queued"}'::jsonb,
  'telemetry metadata drops arbitrary and PII-like values server-side'
);

SELECT * FROM finish();
ROLLBACK;
