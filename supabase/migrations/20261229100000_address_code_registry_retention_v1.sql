-- Migration: Expire address-code registry rows (#295)
-- Purpose:
--   - Remove resolved address-code cache rows after their explicit expiry.
--   - Run the bounded purge with the existing service-only cache worker.

BEGIN;

SET LOCAL lock_timeout = '30s';

CREATE INDEX IF NOT EXISTS idx_address_code_registry_expires_at_id_v1
  ON public.address_code_registry (expires_at, id)
  WHERE expires_at IS NOT NULL;

CREATE OR REPLACE FUNCTION public.cleanup_expired_address_code_registry_v1(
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
  v_deleted INTEGER := 0;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50000 THEN
    RAISE EXCEPTION 'Address-code registry cleanup batch must be between 1 and 50000'
      USING ERRCODE = '22023';
  END IF;

  WITH doomed AS (
    SELECT r.id
    FROM public.address_code_registry r
    WHERE r.expires_at IS NOT NULL
      AND r.expires_at <= v_now
    ORDER BY r.expires_at, r.id
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.address_code_registry r
  USING doomed d
  WHERE r.id = d.id;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN COALESCE(v_deleted, 0);
END;
$function$;

COMMENT ON FUNCTION public.cleanup_expired_address_code_registry_v1(INTEGER, TIMESTAMPTZ) IS
  'Bounded service-only purge of address-code registry cache rows whose explicit expires_at has passed.';

REVOKE ALL ON FUNCTION public.cleanup_expired_address_code_registry_v1(INTEGER, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_address_code_registry_v1(INTEGER, TIMESTAMPTZ)
  TO service_role;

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

    DELETE FROM public.settings_cache
    WHERE expires_at IS NOT NULL
      AND expires_at < v_now;
    GET DIAGNOSTICS v_deleted_count = ROW_COUNT;

    IF pg_catalog.to_regclass('public.comms_reply_sessions') IS NOT NULL THEN
      DELETE FROM public.comms_reply_sessions
      WHERE expires_at IS NOT NULL
        AND expires_at < (v_now - pg_catalog.make_interval(days => v_sessions_days));
      GET DIAGNOSTICS v_row_count = ROW_COUNT;
      v_deleted_count := v_deleted_count + v_row_count;
    END IF;

    IF pg_catalog.to_regclass('public.comms_reply_rate_limits') IS NOT NULL THEN
      DELETE FROM public.comms_reply_rate_limits
      WHERE updated_at < (v_now - pg_catalog.make_interval(days => v_rate_limits_days));
      GET DIAGNOSTICS v_row_count = ROW_COUNT;
      v_deleted_count := v_deleted_count + v_row_count;
    END IF;

    IF pg_catalog.to_regprocedure('public.cleanup_expired_webhook_nonce_dedupe(integer)') IS NOT NULL THEN
      v_row_count := public.cleanup_expired_webhook_nonce_dedupe(GREATEST(COALESCE(v_throttle.batch_size, 500), 1));
      v_deleted_count := v_deleted_count + COALESCE(v_row_count, 0);
    END IF;

    v_row_count := public.cleanup_expired_address_code_registry_v1(
      LEAST(GREATEST(COALESCE(v_throttle.batch_size, 1000), 1), 50000),
      v_now
    );
    v_deleted_count := v_deleted_count + COALESCE(v_row_count, 0);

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

COMMIT;
