-- The tracking limits count visits over up to one day, so visits are kept at least 2 days whatever the setting says.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(5);

CREATE FUNCTION pg_temp.set_days(p_days integer) RETURNS void LANGUAGE sql AS $$
  SELECT public.upsert_settings_value_v1('maintenance_cleanup_policy', 'global', NULL,
    (SELECT cached_value || jsonb_build_object('public_tracking_access_events_retention_days', p_days)
       FROM public.settings WHERE category = 'maintenance_cleanup_policy' AND scope_type = 'global'), 'pgtap', 2, 'fixture');
$$;
CREATE FUNCTION pg_temp.kept_days() RETURNS integer[] LANGUAGE sql AS $$
  SELECT array_agg(extract(day FROM now() - created_at)::integer ORDER BY created_at DESC)
    FROM public.public_tracking_access_events WHERE ip_hash = 'pgtap-floor';
$$;
INSERT INTO public.public_tracking_access_events (created_at, action_name, ip_hash, outcome)
  SELECT now() - days * interval '1 day' - interval '1 minute', 'verify', 'pgtap-floor', 'allowed' FROM unnest(ARRAY[0, 1, 2, 3]) days;

SELECT is((SELECT (schema #>> '{properties,public_tracking_access_events_retention_days,minimum}')::integer
  FROM public.schema_registry WHERE category = 'maintenance_cleanup_policy' AND is_active), 2, 'the settings schema starts at 2 days');

SELECT pg_temp.set_days(3);
SELECT public.cleanup_expired_public_tracking_records_v1(50000);
SELECT is(pg_temp.kept_days(), ARRAY[0, 1, 2], 'a longer retention is followed');

SELECT pg_temp.set_days(0);
SELECT is(public.cleanup_expired_public_tracking_records_v1(50000) ->> 'public_tracking_access_events_retention_days', '2',
  'a retention of 0 days counts as 2');
SELECT is(pg_temp.kept_days(), ARRAY[0, 1], 'and the last 2 days stay');

SELECT pg_temp.set_days(-1);
SELECT throws_ok('SELECT public.cleanup_expired_public_tracking_records_v1(50000)',
  'maintenance_cleanup_policy_invalid_public_tracking_access_events_retention_days', 'a negative retention is still refused');

SELECT * FROM finish();
ROLLBACK;
