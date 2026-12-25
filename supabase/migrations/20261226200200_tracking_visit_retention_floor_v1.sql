-- The limits on wrong tracking codes, tracking requests and public forms count visits in public_tracking_access_events over
-- up to one day. A retention of 0 or 1 days could delete the visits they count, so the shortest retention is now 2 days,
-- in the settings schema and in the cleanup function. The longest stays 30 days. Saving a setting does not check its schema,
-- so the function treats a shorter value as 2 days. Refusing it would stop the whole cleanup.
--
-- Rollback: put back minimum 0 in the schema and the function from 20261225211000. Any value allowed here is valid there.
BEGIN;
SET LOCAL lock_timeout = '30s';

-- Stored values below the new minimum.
DO $raise_short_retention$
DECLARE
  v_row RECORD;
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, COALESCE(sv.schema_version, 2) AS schema_version, sv.value
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'maintenance_cleanup_policy'
       AND jsonb_typeof(sv.value->'public_tracking_access_events_retention_days') = 'number'
       AND (sv.value->>'public_tracking_access_events_retention_days')::numeric < 2
  LOOP
    PERFORM public.upsert_settings_value_v1(
      'maintenance_cleanup_policy', v_row.scope_type, v_row.scope_id,
      jsonb_set(v_row.value, '{public_tracking_access_events_retention_days}', '2'),
      'migration:20261226200200_tracking_visit_retention_floor_v1.sql', v_row.schema_version,
      'Keep tracking visits at least 2 days, because the tracking limits count them');
  END LOOP;
END;
$raise_short_retention$;

UPDATE public.schema_registry
   SET schema = jsonb_set(schema, '{properties,public_tracking_access_events_retention_days,minimum}', '2')
 WHERE category = 'maintenance_cleanup_policy' AND version = 2;

CREATE OR REPLACE FUNCTION public.cleanup_expired_public_tracking_records_v1(p_limit integer DEFAULT 1000, p_now timestamp with time zone DEFAULT now())
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_now TIMESTAMPTZ := COALESCE(p_now, pg_catalog.now());
  v_cleanup_policy JSONB;
  v_sessions_days INTEGER;
  v_events_days INTEGER;
  v_sessions_cutoff TIMESTAMPTZ;
  v_events_cutoff TIMESTAMPTZ;
  v_sessions_deleted INTEGER := 0;
  v_events_deleted INTEGER := 0;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50000 THEN
    RAISE EXCEPTION 'Public tracking retention cleanup batch must be between 1 and 50000'
      USING ERRCODE = '22023';
  END IF;

  v_cleanup_policy := public.resolve_settings('maintenance_cleanup_policy', 'global', NULL);
  IF v_cleanup_policy IS NULL THEN
    RAISE EXCEPTION 'maintenance_cleanup_policy_missing';
  END IF;

  v_sessions_days := NULLIF(pg_catalog.btrim(v_cleanup_policy->>'tracking_sessions_retention_days'), '')::INTEGER;
  v_events_days := NULLIF(pg_catalog.btrim(v_cleanup_policy->>'public_tracking_access_events_retention_days'), '')::INTEGER;

  IF v_sessions_days IS NULL OR v_sessions_days < 0 OR v_sessions_days > 30 THEN
    RAISE EXCEPTION 'maintenance_cleanup_policy_invalid_tracking_sessions_retention_days';
  END IF;

  IF v_events_days IS NULL OR v_events_days < 0 OR v_events_days > 30 THEN
    RAISE EXCEPTION 'maintenance_cleanup_policy_invalid_public_tracking_access_events_retention_days';
  END IF;

  v_events_days := GREATEST(v_events_days, 2);

  v_sessions_cutoff := v_now - pg_catalog.make_interval(days => v_sessions_days);
  v_events_cutoff := v_now - pg_catalog.make_interval(days => v_events_days);

  IF pg_catalog.to_regclass('public.tracking_sessions') IS NOT NULL THEN
    WITH doomed AS (
      SELECT ts.id
      FROM public.tracking_sessions ts
      WHERE ts.expires_at IS NOT NULL
        AND ts.expires_at <= v_sessions_cutoff
      ORDER BY ts.expires_at, ts.id
      LIMIT p_limit
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM public.tracking_sessions ts
    USING doomed d
    WHERE ts.id = d.id;

    GET DIAGNOSTICS v_sessions_deleted = ROW_COUNT;
  END IF;

  IF pg_catalog.to_regclass('public.public_tracking_access_events') IS NOT NULL THEN
    WITH doomed AS (
      SELECT e.id
      FROM public.public_tracking_access_events e
      WHERE e.created_at <= v_events_cutoff
      ORDER BY e.created_at, e.id
      LIMIT p_limit
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM public.public_tracking_access_events e
    USING doomed d
    WHERE e.id = d.id;

    GET DIAGNOSTICS v_events_deleted = ROW_COUNT;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'as_of', v_now,
    'batch_limit', p_limit,
    'tracking_sessions_retention_days', v_sessions_days,
    'public_tracking_access_events_retention_days', v_events_days,
    'tracking_sessions_deleted', COALESCE(v_sessions_deleted, 0),
    'public_tracking_access_events_deleted', COALESCE(v_events_deleted, 0),
    'total_deleted', COALESCE(v_sessions_deleted, 0) + COALESCE(v_events_deleted, 0)
  );
END;
$function$;

COMMENT ON FUNCTION public.cleanup_expired_public_tracking_records_v1(INTEGER, TIMESTAMPTZ) IS
  'Bounded retention purge for expired public.tracking_sessions and aged public.public_tracking_access_events using maintenance_cleanup_policy (max 30 days; visits at least 2 days).';

DELETE FROM public.settings_cache WHERE cache_key LIKE 'maintenance_cleanup_policy:%';

COMMIT;
