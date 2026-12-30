-- Track 3 PR 3E contract and aggregate coverage.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT has_table('public', 'client_api_key_scopes', 'the API scope registry exists');
SELECT has_table('public', 'client_api_key_usage_aggregates', 'historical key usage aggregates exist');
SELECT has_column('public', 'client_api_keys', 'environment', 'keys bind to an environment');
SELECT has_column('public', 'client_api_keys', 'allowed_cidrs', 'keys carry a CIDR allowlist');
SELECT has_column('public', 'client_api_keys', 'quota_per_hour', 'keys carry an hourly quota');
SELECT has_column('public', 'client_api_keys', 'quota_per_day', 'keys carry a daily quota');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.client_api_key_scopes'::regclass), 'scope registry has RLS');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.client_api_key_usage_aggregates'::regclass), 'usage aggregates have RLS');
SELECT ok(NOT has_table_privilege('authenticated', 'public.client_api_key_usage_aggregates', 'SELECT'), 'usage rows are never directly readable');
SELECT ok(has_function('public', 'client_api_keys_usage_v1'), 'usage read API exists');
SELECT ok(has_function('public', 'client_api_keys_usage_projection_v1'), 'quota projection exists');
SELECT ok(has_function('public', 'client_api_keys_request_ip_v1'), 'CIDR request IP parser exists');
SELECT is((SELECT count(*)::int FROM public.client_api_key_scopes WHERE status = 'active'), 2,
  'the two shipped routes are registered as data');
SELECT is(public.client_api_keys_scope_v1('POST', '/api/v1/shipments'), 'shipments.create', 'POST resolves from the registry');
SELECT is(public.client_api_keys_scope_v1('GET', '/api/v1/shipments/TRK-1'), 'shipments.read', 'GET resolves from the registry');
SELECT is(public.client_api_keys_scope_v1('DELETE', '/api/v1/shipments/TRK-1'), NULL, 'unregistered methods fail closed');
SELECT is(public.client_api_keys_request_ip_v1('{"x-forwarded-for":"198.51.100.7, 10.0.0.1"}'::jsonb), '198.51.100.7'::inet,
  'the first forwarded address is parsed');
SELECT is(public.client_api_keys_request_ip_v1('{"x-forwarded-for":"not-an-ip"}'::jsonb), NULL::inet,
  'malformed addresses fail closed');
SELECT is(public.client_api_keys_usage_projection_v1('00000000-0000-0000-0000-000000000000'::uuid)->>'hour_used', '0',
  'a key with no history has a zero hourly projection');
SELECT ok((SELECT pg_get_functiondef('public.client_api_gateway_intake_v1(text,text,text,jsonb,jsonb)'::regprocedure) LIKE '%environment_not_allowed%'
  AND pg_get_functiondef('public.client_api_gateway_intake_v1(text,text,text,jsonb,jsonb)'::regprocedure) LIKE '%ip_not_allowed%'
  AND pg_get_functiondef('public.client_api_gateway_intake_v1(text,text,text,jsonb,jsonb)'::regprocedure) LIKE '%quota_exceeded%'),
  'the public gateway enforces environment, IP and quota decisions');
SELECT * FROM finish();
ROLLBACK;
