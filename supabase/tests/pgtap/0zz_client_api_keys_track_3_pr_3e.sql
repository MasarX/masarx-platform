-- Track 3 PR 3E contract and aggregate coverage.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT results_eq($$SELECT environment FROM public.client_api_environments ORDER BY environment$$,
  $$VALUES ('live'::text), ('sandbox'::text)$$, 'live and sandbox share one registry');
SELECT ok(EXISTS (SELECT 1 FROM public.lookup_column_contracts WHERE table_schema='public'
  AND table_name='client_api_key_scopes' AND column_name='http_method' AND lookup_category='http_method'
  AND NOT allow_inactive), 'scope methods require active HTTP lookup values');
SELECT ok(NOT EXISTS (SELECT 1 FROM public.security_rls_user_facing WHERE tablename=t)
  AND to_regclass('api.' || t) IS NULL AND EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename=t AND cmd='ALL'
    AND permissive='RESTRICTIVE' AND 'service_role'=ANY(roles) AND qual='false' AND with_check='false'
  ), t || ' stays private behind RPCs')
  FROM unnest(ARRAY['client_api_environments','client_api_key_scopes','client_api_key_usage_aggregates']) t;
SELECT ok(EXISTS (SELECT 1 FROM public.table_contracts WHERE table_schema='public' AND table_name=t
  AND audit_enabled AND updated_at_required), t || ' has an audited configuration contract')
  FROM unnest(ARRAY['client_api_environments','client_api_key_scopes']) t;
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
SELECT has_function('public', 'client_api_keys_usage_v1', 'usage read API exists');
SELECT has_function('public', 'client_api_keys_usage_projection_v1', 'quota projection exists');
SELECT has_function('public', 'client_api_keys_quota_problem_v1', 'quota classifier exists');
SELECT has_function('public', 'client_api_keys_request_ip_v1', 'CIDR request IP parser exists');
SELECT has_function('public', 'shipments_apply_client_api_environment_v1', 'shipment environment trigger exists');
SELECT is((SELECT count(*)::int FROM public.client_api_key_scopes WHERE enabled), 2,
  'the two shipped routes are registered as data');
SELECT ok(NOT has_table_privilege('authenticated', 'public.client_api_environments', 'INSERT,UPDATE,DELETE'),
  'callers cannot add or change environments');
SELECT throws_ok($$UPDATE public.client_api_key_scopes SET http_method='INVALID' WHERE scope_key='shipments.read'$$,
  '23514', NULL, 'only a registered method can be assigned');
UPDATE public.client_api_key_scopes SET enabled=FALSE WHERE scope_key='shipments.read';
SELECT is(public.client_api_keys_scope_v1('GET', '/api/v1/shipments/TRK-1'), NULL, 'disabled scopes do not match');
UPDATE public.client_api_key_scopes SET enabled=TRUE WHERE scope_key='shipments.read';
SELECT is(public.client_api_keys_scope_v1('POST', '/api/v1/shipments'), 'shipments.create', 'POST resolves from the registry');
SELECT is(public.client_api_keys_scope_v1('GET', '/api/v1/shipments/TRK-1'), 'shipments.read', 'GET resolves from the registry');
SELECT is(public.client_api_keys_scope_v1('DELETE', '/api/v1/shipments/TRK-1'), NULL, 'unregistered methods fail closed');
SELECT is(public.client_api_keys_request_ip_v1('{"x-forwarded-for":"198.51.100.7","cf-connecting-ip":"198.51.100.8","x-real-ip":"198.51.100.9"}'::jsonb), NULL::inet,
  'caller-controlled proxy headers never authorize an address');
SELECT is(public.client_api_keys_request_ip_v1('{"x-masarx-server-client-ip":"198.51.100.7","x-forwarded-for":"203.0.113.9"}'::jsonb), '198.51.100.7'::inet,
  'only the edge server-derived address is parsed');
SELECT is(public.client_api_keys_request_ip_v1('{"x-masarx-server-client-ip":"not-an-ip"}'::jsonb), NULL::inet,
  'malformed server-derived addresses fail closed');
SELECT is(public.client_api_keys_request_ip_v1('{"x-masarx-server-client-ip":"203.0.113.0/24"}'::jsonb), NULL::inet,
  'a network is not a server connection address');
SELECT is(public.client_api_keys_request_ip_v1('{"x-masarx-server-client-ip":"2001:db8::42"}'::jsonb), '2001:db8::42'::inet,
  'IPv6 connection addresses remain usable');
SELECT is(public.client_api_keys_usage_projection_v1('00000000-0000-0000-0000-000000000000'::uuid)->>'hour_used', '0',
  'a key with no history has a zero hourly projection');
SELECT ok(NOT has_function_privilege(r, f::regprocedure, 'EXECUTE'), r || ' cannot bypass policy via ' || f::regprocedure)
  FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'edge_api_gateway_role']) r,
    (SELECT oid AS f FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN (
      'client_api_gateway_intake_without_idempotency_v1', 'client_api_gateway_idempotent_v1',
      'client_api_keys_quota_problem_v1', 'client_api_keys_usage_record_v1')) p;
SELECT * FROM finish();
ROLLBACK;
