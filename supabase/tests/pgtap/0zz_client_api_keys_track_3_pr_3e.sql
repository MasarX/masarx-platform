-- Track 3 PR 3E contract and aggregate coverage.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT has_table('public', 'client_api_key_scopes', 'the API scope registry exists');
SELECT has_table('public', 'client_api_key_usage_aggregates', 'historical key usage aggregates exist');
SELECT has_column('public', 'client_api_keys', 'environment', 'keys bind to an environment');
SELECT has_column('public', 'shipments', 'environment', 'shipments bind to an environment');
SELECT has_column('public', 'client_api_keys', 'allowed_cidrs', 'keys carry a CIDR allowlist');
SELECT has_column('public', 'client_api_keys', 'quota_per_hour', 'keys carry an hourly quota');
SELECT has_column('public', 'client_api_keys', 'quota_per_day', 'keys carry a daily quota');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.client_api_key_scopes'::regclass), 'scope registry has RLS');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.client_api_key_usage_aggregates'::regclass), 'usage aggregates have RLS');
SELECT ok(NOT has_table_privilege('authenticated', 'public.client_api_key_usage_aggregates', 'SELECT'), 'usage rows are never directly readable');
SELECT ok(has_function('public', 'client_api_keys_usage_v1'), 'usage read API exists');
SELECT ok(has_function('public', 'client_api_keys_usage_projection_v1'), 'quota projection exists');
SELECT ok(has_function('public', 'client_api_keys_quota_reserve_v1'), 'atomic quota reservation exists');
SELECT ok(has_function('public', 'client_api_keys_request_ip_v1'), 'CIDR request IP parser exists');
SELECT ok(has_function('public', 'shipments_apply_client_api_environment_v1'), 'shipment environment trigger exists');
SELECT is((SELECT count(*)::int FROM public.client_api_key_scopes WHERE status = 'active'), 2,
  'the two shipped routes are registered as data');
SELECT is(public.client_api_keys_scope_v1('POST', '/api/v1/shipments'), 'shipments.create', 'POST resolves from the registry');
SELECT is(public.client_api_keys_scope_v1('GET', '/api/v1/shipments/TRK-1'), 'shipments.read', 'GET resolves from the registry');
SELECT is(public.client_api_keys_scope_v1('DELETE', '/api/v1/shipments/TRK-1'), NULL, 'unregistered methods fail closed');
SELECT is(public.client_api_keys_request_ip_v1('{"x-forwarded-for":"198.51.100.7","cf-connecting-ip":"198.51.100.8","x-real-ip":"198.51.100.9"}'::jsonb), NULL::inet,
  'caller-controlled proxy headers never authorize an address');
SELECT is(public.client_api_keys_request_ip_v1('{"x-masarx-server-client-ip":"198.51.100.7","x-forwarded-for":"203.0.113.9"}'::jsonb), '198.51.100.7'::inet,
  'only the edge server-derived address is parsed');
SELECT is(public.client_api_keys_request_ip_v1('{"x-masarx-server-client-ip":"not-an-ip"}'::jsonb), NULL::inet,
  'malformed server-derived addresses fail closed');
SELECT is(public.client_api_keys_usage_projection_v1('00000000-0000-0000-0000-000000000000'::uuid)->>'hour_used', '0',
  'a key with no history has a zero hourly projection');
SELECT ok((SELECT pg_get_functiondef('public.client_api_gateway_intake_v1(text,text,text,jsonb,jsonb)'::regprocedure) LIKE '%environment_not_allowed%'
  AND pg_get_functiondef('public.client_api_gateway_intake_v1(text,text,text,jsonb,jsonb)'::regprocedure) LIKE '%ip_not_allowed%'
  AND pg_get_functiondef('public.client_api_gateway_intake_v1(text,text,text,jsonb,jsonb)'::regprocedure) LIKE '%quota_exceeded%'
  AND pg_get_functiondef('public.client_api_gateway_intake_v1(text,text,text,jsonb,jsonb)'::regprocedure) LIKE '%client_api_keys_quota_reserve_v1%'
  AND pg_get_functiondef('public.client_api_gateway_intake_v1(text,text,text,jsonb,jsonb)'::regprocedure) LIKE '%s.environment=v_key.environment%'
  AND pg_get_functiondef('public.client_api_gateway_intake_v1(text,text,text,jsonb,jsonb)'::regprocedure) LIKE '%request.client_api_key_environment%'),
  'the public gateway enforces environment, IP and atomic quota decisions');
SELECT like(pg_get_functiondef('public.find_shipment_by_client_reference_v1(uuid,text)'::regprocedure), '%request.client_api_key_environment%',
  'shared client-reference lookup honors the gateway environment boundary');
SELECT like(pg_get_functiondef('public.client_api_keys_quota_reserve_v1(public.client_api_keys)'::regprocedure), '%pg_advisory_xact_lock%',
  'quota reservation serializes concurrent requests per key');
SELECT * FROM finish();
ROLLBACK;
