-- Test Suite: Address-code registry retention (#295)

BEGIN;

SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(12);

SELECT has_function(
  'public',
  'cleanup_expired_address_code_registry_v1',
  ARRAY['integer', 'timestamp with time zone'],
  'address-code registry retention function exists'
);

SELECT ok(
  has_function_privilege('service_role', 'public.cleanup_expired_address_code_registry_v1(integer,timestamptz)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.cleanup_expired_address_code_registry_v1(integer,timestamptz)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.cleanup_expired_address_code_registry_v1(integer,timestamptz)', 'EXECUTE'),
  'address-code registry retention is service-only'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'address_code_registry'
      AND indexname = 'idx_address_code_registry_expires_at_id_v1'
  ),
  'address-code registry retention has an expiry index'
);

SELECT throws_ok(
  $$SELECT public.cleanup_expired_address_code_registry_v1(0, '2026-12-17T12:00:00Z'::timestamptz)$$,
  '22023',
  'Address-code registry cleanup batch must be between 1 and 50000',
  'address-code registry retention rejects an empty batch'
);

SELECT lives_ok(
  $$SELECT public.cleanup_expired_address_code_registry_v1(50000, '2026-12-17T12:00:00Z'::timestamptz)$$,
  'address-code registry retention accepts the maximum bounded batch'
);

CREATE TEMP TABLE address_code_registry_retention_ids (
  kind TEXT PRIMARY KEY,
  id UUID NOT NULL
);

INSERT INTO public.address_code_registry (
  country_code,
  code_type,
  code_value,
  coordinates,
  provider_name,
  resolved_at,
  expires_at,
  created_at,
  updated_at
)
VALUES
  ('ZZ', 'retention', 'DUE', ST_SetSRID(ST_MakePoint(46.7, 24.7), 4326)::geography,
   'synthetic', '2026-12-01T12:00:00Z', '2026-12-16T12:00:00Z', '2026-12-01T12:00:00Z', '2026-12-01T12:00:00Z'),
  ('ZZ', 'retention', 'BOUNDARY', ST_SetSRID(ST_MakePoint(46.7, 24.7), 4326)::geography,
   'synthetic', '2026-12-01T12:00:00Z', '2026-12-17T12:00:00Z', '2026-12-01T12:00:00Z', '2026-12-01T12:00:00Z'),
  ('ZZ', 'retention', 'FRESH', ST_SetSRID(ST_MakePoint(46.7, 24.7), 4326)::geography,
   'synthetic', '2026-12-17T11:00:00Z', '2026-12-18T12:00:00Z', '2026-12-17T11:00:00Z', '2026-12-17T11:00:00Z'),
  ('ZZ', 'retention', 'NOEXPIRY', ST_SetSRID(ST_MakePoint(46.7, 24.7), 4326)::geography,
   'synthetic', '2026-01-01T12:00:00Z', NULL, '2026-01-01T12:00:00Z', '2026-01-01T12:00:00Z')
;

INSERT INTO address_code_registry_retention_ids (kind, id)
SELECT CASE code_value
  WHEN 'DUE' THEN 'due'
  WHEN 'BOUNDARY' THEN 'boundary'
  WHEN 'FRESH' THEN 'fresh'
  ELSE 'noexpiry'
END, id
FROM public.address_code_registry
WHERE country_code = 'ZZ' AND code_type = 'retention';

SELECT is(
  public.cleanup_expired_address_code_registry_v1(1, '2026-12-17T12:00:00Z'::timestamptz),
  1,
  'address-code registry cleanup respects its batch limit'
);

SELECT is(
  (SELECT count(*) FROM public.address_code_registry r
   JOIN address_code_registry_retention_ids i ON i.id = r.id
   WHERE i.kind = 'due'),
  0::bigint,
  'expired address-code registry row is deleted'
);

SELECT is(
  (SELECT count(*) FROM public.address_code_registry r
   JOIN address_code_registry_retention_ids i ON i.id = r.id
   WHERE i.kind = 'boundary'),
  1::bigint,
  'the next expired row remains after the bounded first pass'
);

SELECT is(
  public.cleanup_expired_address_code_registry_v1(50000, '2026-12-17T12:00:00Z'::timestamptz),
  1,
  'address-code registry cleanup removes the remaining due boundary row'
);

SELECT is(
  (SELECT count(*) FROM public.address_code_registry r
   JOIN address_code_registry_retention_ids i ON i.id = r.id
   WHERE i.kind IN ('fresh', 'noexpiry')),
  2::bigint,
  'fresh and non-expiring address-code registry rows remain'
);

UPDATE public.cron_config SET last_run_at = NULL WHERE worker_name = 'cache_cleanup_worker';

INSERT INTO public.address_code_registry (
  country_code, code_type, code_value, coordinates, provider_name, resolved_at, expires_at
)
VALUES (
  'ZZ', 'retention', 'WORKER', ST_SetSRID(ST_MakePoint(46.7, 24.7), 4326)::geography,
  'synthetic', '2026-12-01T12:00:00Z', '2026-12-16T12:00:00Z'
);

SELECT is(
  (SELECT (public.run_cache_cleanup_worker())->>'status'),
  'completed',
  'cache cleanup worker remains callable with address-code retention enabled'
);

SELECT is(
  (SELECT count(*) FROM public.address_code_registry
   WHERE country_code = 'ZZ' AND code_type = 'retention' AND code_value = 'WORKER'),
  0::bigint,
  'cache cleanup worker purges expired address-code registry rows'
);

SELECT * FROM finish();

ROLLBACK;
