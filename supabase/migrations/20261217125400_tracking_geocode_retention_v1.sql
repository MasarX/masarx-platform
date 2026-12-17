-- Migration: Phase 1 privacy retention enforcement for tracking records and geocode cache (#295)
-- Purpose:
--   - Extend versioned maintenance_cleanup_policy (schema v2) with approved 30-day public tracking
--     retention and 90-day geocode cache hard cap.
--   - Cap geocoding_policy.cache_ttl_minutes at 129600 minutes (90 days) in schema v6 and runtime
--     cache reads/writes.
--   - Add bounded, fixed-clock cleanup_expired_public_tracking_records_v1 and
--     cleanup_expired_geocodes_v2, update cleanup_expired_geocodes(integer) with prior-release
--     signature compatibility, wire tracking cleanup into run_cache_cleanup_worker and pg_cron,
--     and enforce deny-by-default EXECUTE grants (service_role / owner only).

BEGIN;

SET LOCAL lock_timeout = '30s';

-------------------------------------------------------------------------------
-- 1) Versioned policy schemas and settings (maintenance_cleanup_policy v2, geocoding_policy v6)
-------------------------------------------------------------------------------

INSERT INTO public.schema_registry (category, version, schema, description, examples, is_active)
VALUES (
  'maintenance_cleanup_policy',
  2,
  jsonb_build_object(
    '$schema', 'http://json-schema.org/draft-07/schema#',
    'type', 'object',
    'additionalProperties', TRUE,
    'required', jsonb_build_array(
      'version',
      'comms_reply_sessions_retention_days',
      'comms_reply_rate_limits_retention_days',
      'tracking_sessions_retention_days',
      'public_tracking_access_events_retention_days',
      'geocode_cache_max_retention_days'
    ),
    'properties', jsonb_build_object(
      'version', jsonb_build_object('type', 'integer', 'minimum', 1),
      'comms_reply_sessions_retention_days', jsonb_build_object('type', 'integer', 'minimum', 0),
      'comms_reply_rate_limits_retention_days', jsonb_build_object('type', 'integer', 'minimum', 0),
      'tracking_sessions_retention_days', jsonb_build_object('type', 'integer', 'minimum', 0, 'maximum', 30),
      'public_tracking_access_events_retention_days', jsonb_build_object('type', 'integer', 'minimum', 0, 'maximum', 30),
      'geocode_cache_max_retention_days', jsonb_build_object('type', 'integer', 'minimum', 1, 'maximum', 90)
    )
  ),
  'Maintenance cleanup retention policy (comms reply state, public tracking 30-day retention, and geocode 90-day hard cap).',
  jsonb_build_array(jsonb_build_object(
    'version', 2,
    'comms_reply_sessions_retention_days', 7,
    'comms_reply_rate_limits_retention_days', 30,
    'tracking_sessions_retention_days', 30,
    'public_tracking_access_events_retention_days', 30,
    'geocode_cache_max_retention_days', 90
  )),
  TRUE
)
ON CONFLICT (category, version) DO UPDATE
SET schema = EXCLUDED.schema,
    description = EXCLUDED.description,
    examples = EXCLUDED.examples,
    is_active = TRUE;

UPDATE public.schema_registry
SET is_active = (version = 2)
WHERE category = 'maintenance_cleanup_policy';

DO $maintenance_policy$
DECLARE
  v_current JSONB;
  v_next JSONB;
BEGIN
  SELECT s.cached_value
    INTO STRICT v_current
  FROM public.settings s
  JOIN public.settings_versions sv
    ON sv.id = s.settings_version_id
   AND sv.category = s.category
   AND sv.scope_hash = s.scope_hash
  WHERE s.category = 'maintenance_cleanup_policy'
    AND s.scope_type = 'global'
    AND s.scope_id IS NULL
    AND sv.effective_until IS NULL
  FOR UPDATE OF s, sv;

  v_next := COALESCE(v_current, '{}'::jsonb) || jsonb_build_object(
    'version', 2,
    'comms_reply_sessions_retention_days',
      GREATEST(COALESCE(NULLIF(btrim(v_current->>'comms_reply_sessions_retention_days'), '')::INT, 7), 0),
    'comms_reply_rate_limits_retention_days',
      GREATEST(COALESCE(NULLIF(btrim(v_current->>'comms_reply_rate_limits_retention_days'), '')::INT, 30), 0),
    'tracking_sessions_retention_days',
      LEAST(GREATEST(COALESCE(NULLIF(btrim(v_current->>'tracking_sessions_retention_days'), '')::INT, 30), 0), 30),
    'public_tracking_access_events_retention_days',
      LEAST(GREATEST(COALESCE(NULLIF(btrim(v_current->>'public_tracking_access_events_retention_days'), '')::INT, 30), 0), 30),
    'geocode_cache_max_retention_days',
      LEAST(GREATEST(COALESCE(NULLIF(btrim(v_current->>'geocode_cache_max_retention_days'), '')::INT, 90), 1), 90)
  );

  PERFORM public.upsert_settings_value_v1(
    'maintenance_cleanup_policy',
    'global',
    NULL::UUID,
    v_next,
    'migration:20261217125400_tracking_geocode_retention_v1.sql',
    2,
    'Enforce approved 30-day public tracking retention and 90-day geocode cache maximum (#295)'
  );

  DELETE FROM public.settings_cache
  WHERE cache_key LIKE 'maintenance_cleanup_policy:%';
END;
$maintenance_policy$;

-- geocoding_policy schema v6: cap cache_ttl_minutes at 90 days (129600 minutes).
WITH base AS (
  SELECT schema, description, examples
  FROM public.schema_registry
  WHERE category = 'geocoding_policy'
    AND is_active = TRUE
  ORDER BY version DESC
  LIMIT 1
),
patched AS (
  SELECT
    jsonb_set(
      base.schema,
      '{properties,cache_ttl_minutes}',
      jsonb_build_object('type', 'integer', 'minimum', 0, 'maximum', 129600),
      TRUE
    ) AS schema,
    base.description,
    base.examples
  FROM base
)
INSERT INTO public.schema_registry (category, version, schema, description, examples, is_active)
SELECT
  'geocoding_policy',
  6,
  patched.schema,
  COALESCE(patched.description, 'geocoding_policy schema') || ' (v6: 90-day cache_ttl_minutes hard cap)',
  patched.examples,
  TRUE
FROM patched
ON CONFLICT (category, version) DO UPDATE
SET schema = EXCLUDED.schema,
    description = EXCLUDED.description,
    examples = EXCLUDED.examples,
    is_active = TRUE;

UPDATE public.schema_registry
SET is_active = (version = 6)
WHERE category = 'geocoding_policy';

-- Clamp any active geocoding_policy setting whose cache_ttl_minutes exceeds 90 days (129600 minutes).
DO $geocoding_policy_cap$
DECLARE
  v_row RECORD;
  v_updated BOOLEAN := FALSE;
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.value
    FROM public.settings s
    JOIN public.settings_versions sv
      ON sv.id = s.settings_version_id
     AND sv.category = s.category
     AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'geocoding_policy'
      AND sv.effective_until IS NULL
      AND COALESCE(sv.value->>'cache_ttl_minutes', '') ~ '^[0-9]+$'
      AND (sv.value->>'cache_ttl_minutes')::BIGINT > 129600
    FOR UPDATE OF s, sv
  LOOP
    PERFORM public.upsert_settings_value_v1(
      'geocoding_policy',
      v_row.scope_type,
      v_row.scope_id,
      jsonb_set(v_row.value, '{cache_ttl_minutes}', to_jsonb(129600), TRUE),
      'migration:20261217125400_tracking_geocode_retention_v1.sql',
      6,
      'Cap geocoding_policy.cache_ttl_minutes at approved 90-day maximum (#295)'
    );
    v_updated := TRUE;
  END LOOP;

  IF v_updated THEN
    DELETE FROM public.settings_cache
    WHERE cache_key LIKE 'geocoding_policy:%';
  END IF;
END;
$geocoding_policy_cap$;

-------------------------------------------------------------------------------
-- 2) Cleanup supporting indexes
-------------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_tracking_sessions_expires_at_id_v1
  ON public.tracking_sessions (expires_at, id)
  WHERE expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_public_tracking_access_events_created_at_id_v1
  ON public.public_tracking_access_events (created_at, id);

CREATE INDEX IF NOT EXISTS idx_geocodes_geocoded_at_id_v1
  ON public.geocodes (geocoded_at, id, address_id);

-------------------------------------------------------------------------------
-- 3) Public tracking sessions & access events retention purge (30-day window)
-------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.cleanup_expired_public_tracking_records_v1(
  p_limit INTEGER DEFAULT 1000,
  p_now TIMESTAMPTZ DEFAULT now()
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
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
  'Bounded retention purge for expired public.tracking_sessions and aged public.public_tracking_access_events using maintenance_cleanup_policy (max 30 days).';

REVOKE ALL ON FUNCTION public.cleanup_expired_public_tracking_records_v1(INTEGER, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_public_tracking_records_v1(INTEGER, TIMESTAMPTZ)
  TO service_role;

-------------------------------------------------------------------------------
-- 4) Geocode cache cleanup (90-day hard cap) & cache read/write enforcement
-------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.cleanup_expired_geocodes_v2(
  p_limit INTEGER DEFAULT 1000,
  p_now TIMESTAMPTZ DEFAULT now()
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_now TIMESTAMPTZ := COALESCE(p_now, pg_catalog.now());
  v_cleanup_policy JSONB;
  v_max_retention_days INTEGER;
  v_max_age INTERVAL;
  v_hard_cap_cutoff TIMESTAMPTZ;
  v_deleted INTEGER := 0;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50000 THEN
    RAISE EXCEPTION 'Geocode cache cleanup batch must be between 1 and 50000'
      USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.to_regclass('public.geocodes') IS NULL THEN
    RETURN 0;
  END IF;

  v_cleanup_policy := public.resolve_settings('maintenance_cleanup_policy', 'global', NULL);
  IF v_cleanup_policy IS NULL THEN
    RAISE EXCEPTION 'maintenance_cleanup_policy_missing';
  END IF;

  v_max_retention_days := NULLIF(pg_catalog.btrim(v_cleanup_policy->>'geocode_cache_max_retention_days'), '')::INTEGER;
  IF v_max_retention_days IS NULL OR v_max_retention_days < 1 OR v_max_retention_days > 90 THEN
    RAISE EXCEPTION 'maintenance_cleanup_policy_invalid_geocode_cache_max_retention_days';
  END IF;

  v_max_age := pg_catalog.make_interval(days => v_max_retention_days);
  v_hard_cap_cutoff := v_now - v_max_age;

  WITH doomed AS (
    SELECT g.id, g.address_id
    FROM public.geocodes g
    WHERE (g.expires_at IS NOT NULL AND g.expires_at <= v_now)
       OR g.geocoded_at <= v_hard_cap_cutoff
    ORDER BY
      LEAST(
        COALESCE(g.expires_at, g.geocoded_at + v_max_age),
        g.geocoded_at + v_max_age
      ),
      g.id,
      g.address_id
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.geocodes g
  USING doomed d
  WHERE g.id = d.id
    AND g.address_id = d.address_id;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN COALESCE(v_deleted, 0);
END;
$function$;

COMMENT ON FUNCTION public.cleanup_expired_geocodes_v2(INTEGER, TIMESTAMPTZ) IS
  'Bounded, partition-safe geocode cache cleanup deleting rows at expires_at <= p_now or geocoded_at <= p_now - maintenance_cleanup_policy.geocode_cache_max_retention_days (hard ceiling 90 days).';

REVOKE ALL ON FUNCTION public.cleanup_expired_geocodes_v2(INTEGER, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_geocodes_v2(INTEGER, TIMESTAMPTZ)
  TO service_role;

-- Preserve prior-release 1-arg signature and return type for cron, ops_sweeper, and rollback safety.
CREATE OR REPLACE FUNCTION public.cleanup_expired_geocodes(
  p_limit INT DEFAULT 1000
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
SET lock_timeout TO '5s'
AS $function$
BEGIN
  RETURN public.cleanup_expired_geocodes_v2(p_limit, pg_catalog.now());
END;
$function$;

COMMENT ON FUNCTION public.cleanup_expired_geocodes(INT) IS
  'Remove expired geocodes (expires_at <= now() or older than configured max retention, capped at 90 days).';

REVOKE ALL ON FUNCTION public.cleanup_expired_geocodes(INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_geocodes(INTEGER)
  TO service_role;

-- Enforce the 90-day hard cap on geocode cache reads and newly written cache rows.
CREATE OR REPLACE FUNCTION workflow_handlers.execute_geocode_cache_v1_base(
    p_step workflow_run_steps,
    p_run workflow_runs,
    p_operation_result JSONB DEFAULT '{}'::jsonb
)
RETURNS workflow_handler_response
LANGUAGE plpgsql
SET search_path TO workflow_handlers, public, extensions, pg_temp
AS $$
DECLARE
    v_metadata JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
    v_action TEXT := lower(COALESCE(NULLIF(v_metadata->>'action', ''), 'read'));
    v_ctx RECORD;
    v_policy JSONB := '{}'::jsonb;
    v_cleanup_policy JSONB := NULL;
    v_max_retention_days INT := 90;
    v_max_ttl_minutes INT := 129600;
    v_logging JSONB := '{}'::jsonb;
    v_geocode RECORD;
    v_response workflow_handler_response;
    v_result JSONB;
    v_geocode_json JSONB;
    v_match JSONB := NULL;
    v_cache_ttl INT := 1440;
    v_geocoded_at TIMESTAMPTZ := NULL;
    v_expires_at TIMESTAMPTZ := NULL;
    v_lat NUMERIC;
    v_lon NUMERIC;

    -- short_code registry upsert/hydration (policy-driven)
    v_short_plugin JSONB := NULL;
    v_short_enabled BOOLEAN := FALSE;
    v_short_params JSONB := '{}'::jsonb;
    v_short_hydrate BOOLEAN := TRUE;
    v_code_type TEXT := 'sa_short_code';
    v_code_regex TEXT := '^[A-Z]{4}[0-9]{4}$';
    v_short_code TEXT := NULL;
    v_country_code TEXT := NULL;
    v_parsed JSONB := '{}'::jsonb;
    v_registry_id UUID := NULL;
    v_street TEXT := NULL;
    v_house_number TEXT := NULL;
    v_district TEXT := NULL;
    v_city TEXT := NULL;
    v_province TEXT := NULL;
    v_postal TEXT := NULL;
    v_country_from_parsed TEXT := NULL;
    v_formatted TEXT := NULL;
    v_address_line TEXT := NULL;

    -- registry overwrite guard: allow overriding reverse_local rows with non-reverse_local provider results
    v_existing_provider TEXT := NULL;
    v_incoming_provider TEXT := NULL;
    v_override_reverse_local BOOLEAN := FALSE;
    v_reverse_geocode_raw TEXT := NULL;
    v_reverse_geocode BOOLEAN := FALSE;
BEGIN
    PERFORM set_config('search_path', 'public, workflow_handlers, extensions, pg_temp', true);

    SELECT * INTO v_ctx FROM geocoding_extract_context(p_run);
    v_policy := workflow_handlers.geocoding_resolve_policy_for_run(p_run);
    v_logging := COALESCE(v_policy->'logging','{}'::jsonb);

    v_cleanup_policy := public.resolve_settings('maintenance_cleanup_policy', 'global', NULL);
    IF v_cleanup_policy IS NULL THEN
        RAISE EXCEPTION 'maintenance_cleanup_policy_missing';
    END IF;
    v_max_retention_days := NULLIF(btrim(v_cleanup_policy->>'geocode_cache_max_retention_days'), '')::INT;
    IF v_max_retention_days IS NULL OR v_max_retention_days < 1 OR v_max_retention_days > 90 THEN
        RAISE EXCEPTION 'maintenance_cleanup_policy_invalid_geocode_cache_max_retention_days';
    END IF;
    v_max_ttl_minutes := v_max_retention_days * 1440;

    IF v_ctx.address_id IS NULL THEN
        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object(
            'cache_hit', FALSE,
            'reason', 'address_missing'
        );
        RETURN v_response;
    END IF;

    IF v_action = 'read' THEN
        SELECT
            g.id,
            g.provider_name,
            g.confidence_score,
            g.accuracy_type,
            g.formatted_address,
            g.metadata,
            g.expires_at,
            ST_Y(g.coordinates::geometry) AS latitude,
            ST_X(g.coordinates::geometry) AS longitude,
            g.is_primary,
            g.geocoded_at
        INTO v_geocode
        FROM public.geocodes g
        WHERE g.address_id = v_ctx.address_id
          AND (g.expires_at IS NULL OR g.expires_at > now())
          AND g.geocoded_at > now() - make_interval(days => v_max_retention_days)
        ORDER BY g.is_primary DESC, g.geocoded_at DESC
        LIMIT 1;

        IF FOUND THEN
            v_geocode_json := jsonb_build_object(
                'id', v_geocode.id,
                'provider_name', v_geocode.provider_name,
                'confidence_score', v_geocode.confidence_score,
                'accuracy_type', v_geocode.accuracy_type,
                'formatted_address', v_geocode.formatted_address,
                'coordinates', jsonb_build_object(
                    'latitude', v_geocode.latitude,
                    'longitude', v_geocode.longitude
                ),
                'metadata', COALESCE(v_geocode.metadata, '{}'::jsonb),
                'is_primary', v_geocode.is_primary,
                'geocoded_at', v_geocode.geocoded_at,
                'expires_at', v_geocode.expires_at
            );

            v_result := jsonb_build_object(
                'cache_hit', TRUE,
                'geocode', v_geocode_json
            );
        ELSE
            v_result := jsonb_build_object('cache_hit', FALSE);
        END IF;

        v_match := jsonb_strip_nulls(jsonb_build_object(
            'plugin', 'cache',
            'match_type', CASE WHEN (v_result->>'cache_hit')::BOOLEAN THEN 'cache_hit' ELSE 'cache_miss' END,
            'routing_reason', CASE WHEN (v_result->>'cache_hit')::BOOLEAN THEN 'cache_short_circuit' ELSE 'cache_miss' END
        ));
        PERFORM geocoding_log_match(p_step.workflow_run_id, p_step.id, v_policy, v_match);

        v_response.status := 'completed';
        v_response.operation_result := v_result;
        v_response.context_patch := jsonb_build_object(
            'geocoding', jsonb_strip_nulls(jsonb_build_object(
                'cache_hit', v_result->>'cache_hit',
                'cache_geocode', v_result->'geocode',
                'cache_expires_at', v_geocode.expires_at
            ))
        );

        RETURN v_response;
    ELSIF v_action = 'write' THEN
        v_geocode_json := COALESCE(
            p_operation_result->'geocode',
            v_metadata->'geocode',
            p_run.context->'geocoding'->'selected_geocode'
        );

        IF v_geocode_json IS NULL THEN
            v_response.status := 'completed';
            v_response.operation_result := jsonb_build_object(
                'written', FALSE,
                'reason', 'geocode_payload_missing'
            );
            RETURN v_response;
        END IF;

        v_lat := COALESCE(
            (v_geocode_json->'coordinates'->>'latitude')::NUMERIC,
            (v_geocode_json->'coordinates'->>'lat')::NUMERIC
        );
        v_lon := COALESCE(
            (v_geocode_json->'coordinates'->>'longitude')::NUMERIC,
            (v_geocode_json->'coordinates'->>'lng')::NUMERIC
        );

        IF v_lat IS NULL OR v_lon IS NULL OR v_lat = 0 OR v_lon = 0
           OR v_lat NOT BETWEEN -90 AND 90
           OR v_lon NOT BETWEEN -180 AND 180 THEN
            v_response.status := 'completed';
            v_response.operation_result := jsonb_build_object(
                'written', FALSE,
                'reason', 'invalid_coordinates'
            );
            RETURN v_response;
        END IF;

        v_cache_ttl := COALESCE(
            (v_policy->>'cache_ttl_minutes')::INT,
            v_cache_ttl
        );
        v_cache_ttl := CASE
            WHEN v_cache_ttl IS NULL OR v_cache_ttl <= 0 THEN v_max_ttl_minutes
            ELSE LEAST(v_cache_ttl, v_max_ttl_minutes)
        END;
        v_geocoded_at := COALESCE((v_geocode_json->>'geocoded_at')::TIMESTAMPTZ, now());
        v_expires_at := LEAST(
            now() + make_interval(mins => v_cache_ttl),
            v_geocoded_at + make_interval(days => v_max_retention_days)
        );

        IF v_geocode_json ? 'is_primary' AND (v_geocode_json->>'is_primary')::BOOLEAN THEN
            UPDATE public.geocodes
            SET is_primary = FALSE,
                updated_at = now()
            WHERE address_id = v_ctx.address_id
              AND is_primary = TRUE;
        END IF;

        INSERT INTO public.geocodes (
            id,
            address_id,
            provider_name,
            coordinates,
            confidence_score,
            accuracy_type,
            formatted_address,
            metadata,
            is_primary,
            geocoded_at,
            organization_id,
            client_id,
            expires_at
        )
        VALUES (
            COALESCE((v_geocode_json->>'id')::UUID, gen_random_uuid()),
            v_ctx.address_id,
            COALESCE(v_geocode_json->>'provider_name', 'manual'),
            ST_SetSRID(
                ST_MakePoint(
                    COALESCE((v_geocode_json->'coordinates'->>'longitude')::DOUBLE PRECISION, v_lon),
                    COALESCE((v_geocode_json->'coordinates'->>'latitude')::DOUBLE PRECISION, v_lat)
                ),
                4326
            )::geography,
            (v_geocode_json->>'confidence_score')::NUMERIC,
            v_geocode_json->>'accuracy_type',
            v_geocode_json->>'formatted_address',
            jsonb_strip_nulls(COALESCE(v_geocode_json->'metadata', '{}'::jsonb) || jsonb_build_object(
                'cache_policy', jsonb_build_object('ttl_minutes', v_cache_ttl)
            )),
            COALESCE((v_geocode_json->>'is_primary')::BOOLEAN, TRUE),
            v_geocoded_at,
            v_ctx.organization_id,
            v_ctx.client_id,
            v_expires_at
        )
        ON CONFLICT (id, address_id) DO UPDATE
        SET provider_name = EXCLUDED.provider_name,
            coordinates = EXCLUDED.coordinates,
            confidence_score = EXCLUDED.confidence_score,
            accuracy_type = EXCLUDED.accuracy_type,
            formatted_address = EXCLUDED.formatted_address,
            metadata = EXCLUDED.metadata,
            is_primary = EXCLUDED.is_primary,
            geocoded_at = EXCLUDED.geocoded_at,
            expires_at = EXCLUDED.expires_at,
            updated_at = now();

        -- Short code SSOT cache: upsert into address_code_registry when enabled and address carries sa_short_code.
        v_short_plugin := workflow_handlers.geocoding_get_plugin(v_policy, 'short_code');
        v_short_enabled := COALESCE((v_short_plugin->>'enabled')::BOOLEAN, FALSE);
        v_short_params := COALESCE(v_short_plugin->'params', '{}'::jsonb);
        v_short_hydrate := COALESCE((v_short_params->>'hydrate_address')::BOOLEAN, TRUE);
        v_code_type := COALESCE(NULLIF(v_short_params->>'code_type', ''), v_code_type);
        v_code_regex := COALESCE(NULLIF(v_short_params->>'code_regex', ''), v_code_regex);

        IF v_short_enabled THEN
            SELECT
                upper(COALESCE(NULLIF(a.country, ''), NULLIF(v_short_params->>'country', ''))) AS country_code,
                NULLIF(a.sa_short_code, '') AS sa_short_code,
                COALESCE(NULLIF(a.normalized_line1, ''), NULLIF(a.line1, '')) AS address_line
            INTO v_country_code, v_short_code, v_address_line
            FROM public.addresses a
            WHERE a.id = v_ctx.address_id
              AND a.client_id = v_ctx.client_id
            LIMIT 1;

            v_short_code := public.geocoding_normalize_candidate_code(v_short_code, v_code_regex);

            IF v_short_code IS NOT NULL THEN
                v_reverse_geocode_raw := NULLIF(p_run.context->'geocoding'->>'reverse_geocode', '');
                BEGIN
                    v_reverse_geocode := COALESCE(v_reverse_geocode_raw::BOOLEAN, FALSE);
                EXCEPTION
                    WHEN OTHERS THEN
                        v_reverse_geocode := FALSE;
                END;

                -- Infer only when reverse_geocode is absent; explicit false must remain a hard stop.
                v_parsed := COALESCE(v_geocode_json->'metadata'->'parsed', '{}'::jsonb);
                IF v_reverse_geocode_raw IS NULL AND NOT v_reverse_geocode THEN
                    IF jsonb_typeof(v_parsed) = 'object' AND v_parsed <> '{}'::jsonb THEN
                        IF v_address_line IS NULL
                           OR v_address_line = ''
                           OR v_address_line = v_short_code
                           OR (
                                v_address_line ILIKE 'short address %'
                                AND v_address_line ILIKE ('%' || v_short_code || '%')
                           ) THEN
                            v_reverse_geocode := TRUE;
                        END IF;
                    END IF;
                END IF;

                IF NOT v_reverse_geocode THEN
                    v_match := jsonb_strip_nulls(jsonb_build_object(
                        'plugin', 'short_code',
                        'match_type', 'registry_skip',
                        'routing_reason', 'non_reverse_geocode',
                        'code_type', v_code_type,
                        'code_value', v_short_code
                    ));
                    PERFORM geocoding_log_match(p_step.workflow_run_id, p_step.id, v_policy, v_match);
                ELSE
                    v_formatted := NULLIF(v_geocode_json->>'formatted_address', '');
                    v_street := NULLIF(v_parsed->>'street', '');
                    v_house_number := NULLIF(v_parsed->>'house_number', '');
                    v_district := NULLIF(v_parsed->>'district', '');
                    v_city := NULLIF(v_parsed->>'city', '');
                    v_province := NULLIF(v_parsed->>'province', '');
                    v_postal := NULLIF(v_parsed->>'postal_code', '');
                    v_country_from_parsed := upper(NULLIF(v_parsed->>'country_code', ''));
                    v_country_from_parsed := COALESCE(v_country_from_parsed, v_country_code);

                    v_incoming_provider := COALESCE(NULLIF(v_geocode_json->>'provider_name', ''), 'manual');

                    -- Detect existing provider to decide if we should allow overwriting reverse_local rows.
                    SELECT NULLIF(r.provider_name, '')
                    INTO v_existing_provider
                    FROM public.address_code_registry r
                    WHERE r.country_code = v_country_from_parsed
                      AND r.code_type = v_code_type
                      AND r.code_value = v_short_code
                    LIMIT 1;

                    v_override_reverse_local := (v_existing_provider = 'reverse_local' AND v_incoming_provider <> 'reverse_local');

                    INSERT INTO public.address_code_registry (
                        country_code,
                        code_type,
                        code_value,
                        coordinates,
                        formatted_address,
                        street,
                        house_number,
                        district,
                        city,
                        province,
                        postal_code,
                        provider_name,
                        confidence_score,
                        accuracy_type,
                        provider_parsed,
                        resolved_at,
                        expires_at,
                        created_at,
                        updated_at
                    )
                    VALUES (
                        v_country_from_parsed,
                        v_code_type,
                        v_short_code,
                        ST_SetSRID(ST_MakePoint(v_lon::DOUBLE PRECISION, v_lat::DOUBLE PRECISION), 4326)::geography,
                        v_formatted,
                        v_street,
                        v_house_number,
                        v_district,
                        v_city,
                        v_province,
                        v_postal,
                        v_incoming_provider,
                        NULLIF(v_geocode_json->>'confidence_score', '')::NUMERIC,
                        NULLIF(v_geocode_json->>'accuracy_type', ''),
                        NULLIF(v_parsed, '{}'::jsonb),
                        now(),
                        v_expires_at,
                        now(),
                        now()
                    )
                    ON CONFLICT (country_code, code_type, code_value) DO UPDATE
                    SET
                        coordinates = EXCLUDED.coordinates,
                        formatted_address = CASE
                          WHEN v_override_reverse_local THEN COALESCE(EXCLUDED.formatted_address, address_code_registry.formatted_address)
                          ELSE COALESCE(EXCLUDED.formatted_address, address_code_registry.formatted_address)
                        END,
                        street = CASE
                          WHEN v_override_reverse_local THEN COALESCE(EXCLUDED.street, address_code_registry.street)
                          ELSE COALESCE(EXCLUDED.street, address_code_registry.street)
                        END,
                        house_number = CASE
                          WHEN v_override_reverse_local THEN COALESCE(EXCLUDED.house_number, address_code_registry.house_number)
                          ELSE COALESCE(EXCLUDED.house_number, address_code_registry.house_number)
                        END,
                        district = CASE
                          WHEN v_override_reverse_local THEN COALESCE(EXCLUDED.district, address_code_registry.district)
                          ELSE COALESCE(EXCLUDED.district, address_code_registry.district)
                        END,
                        city = CASE
                          WHEN v_override_reverse_local THEN COALESCE(EXCLUDED.city, address_code_registry.city)
                          ELSE COALESCE(EXCLUDED.city, address_code_registry.city)
                        END,
                        province = CASE
                          WHEN v_override_reverse_local THEN COALESCE(EXCLUDED.province, address_code_registry.province)
                          ELSE COALESCE(EXCLUDED.province, address_code_registry.province)
                        END,
                        postal_code = CASE
                          WHEN v_override_reverse_local THEN COALESCE(EXCLUDED.postal_code, address_code_registry.postal_code)
                          ELSE COALESCE(EXCLUDED.postal_code, address_code_registry.postal_code)
                        END,
                        provider_name = CASE
                          WHEN v_override_reverse_local THEN EXCLUDED.provider_name
                          ELSE COALESCE(EXCLUDED.provider_name, address_code_registry.provider_name)
                        END,
                        confidence_score = CASE
                          WHEN v_override_reverse_local THEN COALESCE(EXCLUDED.confidence_score, address_code_registry.confidence_score)
                          ELSE COALESCE(EXCLUDED.confidence_score, address_code_registry.confidence_score)
                        END,
                        accuracy_type = CASE
                          WHEN v_override_reverse_local THEN COALESCE(EXCLUDED.accuracy_type, address_code_registry.accuracy_type)
                          ELSE COALESCE(EXCLUDED.accuracy_type, address_code_registry.accuracy_type)
                        END,
                        provider_parsed = CASE
                          WHEN v_override_reverse_local THEN COALESCE(EXCLUDED.provider_parsed, address_code_registry.provider_parsed)
                          ELSE COALESCE(EXCLUDED.provider_parsed, address_code_registry.provider_parsed)
                        END,
                        resolved_at = now(),
                        expires_at = COALESCE(EXCLUDED.expires_at, address_code_registry.expires_at),
                        updated_at = now()
                    WHERE address_code_registry.provider_name IS DISTINCT FROM 'here_reference'
                        OR EXCLUDED.provider_name = 'here_reference'
                    RETURNING id INTO v_registry_id;

                    IF v_short_hydrate THEN
                        UPDATE public.addresses a
                        SET
                            district = COALESCE(NULLIF(a.district, ''), v_district),
                            city = CASE
                                WHEN a.city IS NULL OR a.city = '' OR lower(a.city) = 'unknown' THEN COALESCE(v_city, a.city)
                                ELSE a.city
                            END,
                            province = CASE
                                WHEN a.province IS NULL OR a.province = '' OR lower(a.province) = 'unknown' THEN COALESCE(v_province, a.province)
                                ELSE a.province
                            END,
                            postal_code = COALESCE(NULLIF(a.postal_code, ''), v_postal),
                            country = COALESCE(NULLIF(a.country, ''), v_country_from_parsed),
                            normalized_line1 = CASE
                                WHEN a.normalized_line1 IS NULL
                                OR a.normalized_line1 = ''
                                OR a.normalized_line1 = v_short_code
                                OR (
                                    a.normalized_line1 ILIKE 'short address %'
                                    AND a.normalized_line1 ILIKE ('%' || v_short_code || '%')
                                ) THEN
                                    COALESCE(
                                        NULLIF(trim(concat_ws(' ', NULLIF(v_house_number, ''), NULLIF(v_street, ''))), ''),
                                        v_formatted,
                                        a.normalized_line1
                                    )
                                ELSE a.normalized_line1
                            END,
                            updated_at = now()
                        WHERE a.id = v_ctx.address_id
                          AND a.client_id = v_ctx.client_id;
                    END IF;
                END IF;
            END IF;
        END IF;

        v_match := jsonb_strip_nulls(jsonb_build_object(
            'plugin', 'cache',
            'match_type', 'cache_write',
            'routing_reason', 'cache_write',
            'tokens', NULL,
            'short_code_registry_id', v_registry_id
        ));
        PERFORM geocoding_log_match(p_step.workflow_run_id, p_step.id, v_policy, v_match);

        v_response.status := 'completed';
        v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
            'written', TRUE,
            'geocode', v_geocode_json,
            'expires_at', v_expires_at,
            'ttl_minutes', v_cache_ttl,
            'short_code_registry_id', v_registry_id
        ));
        v_response.context_patch := jsonb_build_object(
            'geocoding', jsonb_strip_nulls(jsonb_build_object(
                'cache_written', TRUE,
                'cache_expires_at', v_expires_at,
                'selected_geocode', v_geocode_json
            ))
        );
        RETURN v_response;
    ELSE
        RAISE EXCEPTION 'execute_geocode_cache_v1_base: unsupported action % for step %', v_action, p_step.id;
    END IF;
END;
$$;

-------------------------------------------------------------------------------
-- 5) Wire public tracking cleanup into run_cache_cleanup_worker & pg_cron
-------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.run_cache_cleanup_worker()
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $$
DECLARE
    v_throttle RECORD;
    v_context UUID;
    v_deleted_count INT := 0;
    v_row_count INT := 0;
    v_cleanup_policy JSONB;
    v_sessions_days INT;
    v_rate_limits_days INT;
    v_tracking_cleanup JSONB;
    v_now TIMESTAMPTZ := pg_catalog.now();
BEGIN
    SELECT * INTO v_throttle FROM public.check_throttle('cache_cleanup_worker');
    IF NOT v_throttle.should_run THEN
        RETURN pg_catalog.json_build_object('status', 'throttled', 'reason', v_throttle.reason);
    END IF;

    v_context := public.create_request_context('cache_cleanup_worker');

    v_cleanup_policy := public.resolve_settings('maintenance_cleanup_policy', 'global', NULL);
    IF v_cleanup_policy IS NULL THEN
      RAISE EXCEPTION 'maintenance_cleanup_policy_missing';
    END IF;

    v_sessions_days := NULLIF(v_cleanup_policy->>'comms_reply_sessions_retention_days', '')::INT;
    v_rate_limits_days := NULLIF(v_cleanup_policy->>'comms_reply_rate_limits_retention_days', '')::INT;
    IF v_sessions_days IS NULL OR v_sessions_days < 0 THEN
      RAISE EXCEPTION 'maintenance_cleanup_policy_invalid_comms_reply_sessions_retention_days';
    END IF;
    IF v_rate_limits_days IS NULL OR v_rate_limits_days < 0 THEN
      RAISE EXCEPTION 'maintenance_cleanup_policy_invalid_comms_reply_rate_limits_retention_days';
    END IF;

    -- settings_cache (historical behavior)
    DELETE FROM public.settings_cache
    WHERE expires_at IS NOT NULL
      AND expires_at < v_now;
    GET DIAGNOSTICS v_deleted_count = ROW_COUNT;

    -- comms_reply_sessions: delete expired sessions once past retention window.
    IF pg_catalog.to_regclass('public.comms_reply_sessions') IS NOT NULL THEN
      DELETE FROM public.comms_reply_sessions
      WHERE expires_at IS NOT NULL
        AND expires_at < (v_now - pg_catalog.make_interval(days => v_sessions_days));
      GET DIAGNOSTICS v_row_count = ROW_COUNT;
      v_deleted_count := v_deleted_count + v_row_count;
    END IF;

    -- comms_reply_rate_limits: delete stale counters once past retention window.
    IF pg_catalog.to_regclass('public.comms_reply_rate_limits') IS NOT NULL THEN
      DELETE FROM public.comms_reply_rate_limits
      WHERE updated_at < (v_now - pg_catalog.make_interval(days => v_rate_limits_days));
      GET DIAGNOSTICS v_row_count = ROW_COUNT;
      v_deleted_count := v_deleted_count + v_row_count;
    END IF;

    -- webhook_nonce_dedupe: best-effort expiry cleanup (replay protection cache).
    IF pg_catalog.to_regprocedure('public.cleanup_expired_webhook_nonce_dedupe(integer)') IS NOT NULL THEN
      v_row_count := public.cleanup_expired_webhook_nonce_dedupe(GREATEST(COALESCE(v_throttle.batch_size, 500), 1));
      v_deleted_count := v_deleted_count + COALESCE(v_row_count, 0);
    END IF;

    -- public tracking sessions & access events (30-day retention).
    v_tracking_cleanup := public.cleanup_expired_public_tracking_records_v1(
      LEAST(GREATEST(COALESCE(v_throttle.batch_size, 1000), 1), 50000),
      v_now
    );
    v_deleted_count := v_deleted_count + COALESCE((v_tracking_cleanup->>'total_deleted')::INT, 0);

    PERFORM public.complete_request_context(v_context, FALSE, COALESCE(v_deleted_count, 0));
    PERFORM public.update_cron_config('cache_cleanup_worker');

    RETURN pg_catalog.json_build_object(
        'status', 'completed',
        'items_processed', COALESCE(v_deleted_count, 0),
        'error_occurred', FALSE
    );
END;
$$;

REVOKE ALL ON FUNCTION public.run_cache_cleanup_worker()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_cache_cleanup_worker()
  TO service_role;

-- Stagger starts with the other maintenance jobs. Each tick handles at most
-- five batches per table, even when one queue is much busier than the other.
SELECT cron.schedule(
  'public_tracking_retention_cleanup',
  '7-59/15 * * * *',
  $cron$
  DO $purge$
  DECLARE
    batch jsonb;
  BEGIN
    FOR pass IN 1..5 LOOP
      batch := public.cleanup_expired_public_tracking_records_v1();
      EXIT WHEN greatest(
        (batch->>'tracking_sessions_deleted')::integer,
        (batch->>'public_tracking_access_events_deleted')::integer
      ) < (batch->>'batch_limit')::integer;
    END LOOP;
  END;
  $purge$;
  $cron$
);

COMMIT;
