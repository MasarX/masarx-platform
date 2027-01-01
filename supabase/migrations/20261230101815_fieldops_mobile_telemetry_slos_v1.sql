-- Track 5H: authenticated FieldOps mobile telemetry ingestion and SLO rollups.
-- The event ledger keeps only bounded, redacted dimensions. Rollups are hourly
-- and keyed by organization, device cohort, and app version.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';
SELECT pg_advisory_xact_lock(hashtext('20261230101815_fieldops_mobile_telemetry_slos_v1'));

CREATE TABLE IF NOT EXISTS public.fieldops_mobile_telemetry_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id),
  user_id UUID NOT NULL REFERENCES public.users(id),
  idempotency_key TEXT NOT NULL CHECK (length(btrim(idempotency_key)) BETWEEN 1 AND 160),
  event_type TEXT NOT NULL CHECK (length(btrim(event_type)) BETWEEN 1 AND 120),
  captured_at TIMESTAMPTZ NOT NULL,
  device_cohort TEXT NOT NULL DEFAULT 'unknown' CHECK (length(btrim(device_cohort)) BETWEEN 1 AND 80),
  app_version TEXT NOT NULL DEFAULT 'unknown' CHECK (length(btrim(app_version)) BETWEEN 1 AND 80),
  network_state TEXT NOT NULL DEFAULT 'unknown' CHECK (network_state IN ('online', 'offline', 'unknown')),
  offline BOOLEAN NOT NULL DEFAULT FALSE,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count BETWEEN 0 AND 100),
  sync_state TEXT CHECK (sync_state IS NULL OR sync_state IN ('success', 'failure', 'pending')),
  outbox_state TEXT CHECK (outbox_state IS NULL OR outbox_state IN ('success', 'failure', 'pending')),
  sync_duration_ms INTEGER CHECK (sync_duration_ms IS NULL OR sync_duration_ms BETWEEN 0 AND 86400000),
  outbox_depth INTEGER NOT NULL DEFAULT 0 CHECK (outbox_depth BETWEEN 0 AND 100000),
  traceparent TEXT CHECK (traceparent IS NULL OR traceparent ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$'),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS fieldops_mobile_telemetry_events_org_time_idx
  ON public.fieldops_mobile_telemetry_events (organization_id, captured_at DESC);
CREATE INDEX IF NOT EXISTS fieldops_mobile_telemetry_events_dimensions_idx
  ON public.fieldops_mobile_telemetry_events (organization_id, device_cohort, app_version, captured_at DESC);

CREATE TABLE IF NOT EXISTS public.fieldops_mobile_telemetry_rollups (
  organization_id UUID NOT NULL REFERENCES public.organizations(id),
  bucket_start TIMESTAMPTZ NOT NULL,
  device_cohort TEXT NOT NULL,
  app_version TEXT NOT NULL,
  event_count INTEGER NOT NULL DEFAULT 0,
  offline_event_count INTEGER NOT NULL DEFAULT 0,
  retry_event_count INTEGER NOT NULL DEFAULT 0,
  retry_attempt_count INTEGER NOT NULL DEFAULT 0,
  sync_success_count INTEGER NOT NULL DEFAULT 0,
  sync_failure_count INTEGER NOT NULL DEFAULT 0,
  sync_pending_count INTEGER NOT NULL DEFAULT 0,
  sync_duration_sum_ms BIGINT NOT NULL DEFAULT 0,
  sync_duration_count INTEGER NOT NULL DEFAULT 0,
  outbox_success_count INTEGER NOT NULL DEFAULT 0,
  outbox_failure_count INTEGER NOT NULL DEFAULT 0,
  outbox_pending_count INTEGER NOT NULL DEFAULT 0,
  outbox_depth_max INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, bucket_start, device_cohort, app_version)
);

CREATE INDEX IF NOT EXISTS fieldops_mobile_telemetry_rollups_org_time_idx
  ON public.fieldops_mobile_telemetry_rollups (organization_id, bucket_start DESC);

ALTER TABLE public.fieldops_mobile_telemetry_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fieldops_mobile_telemetry_rollups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.fieldops_mobile_telemetry_events, public.fieldops_mobile_telemetry_rollups FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.fieldops_mobile_telemetry_events, public.fieldops_mobile_telemetry_rollups TO postgres;
CREATE POLICY fieldops_mobile_telemetry_events_service ON public.fieldops_mobile_telemetry_events
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY fieldops_mobile_telemetry_rollups_service ON public.fieldops_mobile_telemetry_rollups
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES
  ('public', 'fieldops_mobile_telemetry_events', TRUE, FALSE, FALSE, 'Redacted authenticated FieldOps mobile telemetry ledger, deduped by organization and idempotency key.'),
  ('public', 'fieldops_mobile_telemetry_rollups', FALSE, TRUE, FALSE, 'Hourly tenant-scoped FieldOps mobile sync and outbox SLO rollups.')
ON CONFLICT (table_schema, table_name) DO NOTHING;

-- Metadata is diagnostic-only. It is deliberately reduced to a closed set of
-- server-owned states here, because client-side redaction cannot be trusted at
-- this boundary. Unknown keys and every arbitrary value are dropped before the
-- event ledger is written, so a caller cannot smuggle PII under an allowed key.
CREATE OR REPLACE FUNCTION public.redact_fieldops_mobile_telemetry_metadata_v1(p_metadata JSONB)
RETURNS JSONB
LANGUAGE SQL
IMMUTABLE
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
    FROM jsonb_each(CASE WHEN jsonb_typeof(p_metadata) = 'object' THEN p_metadata ELSE '{}'::jsonb END)
   WHERE (key, value) IN (
     ('source', '"rpc"'::jsonb),
     ('source', '"drain"'::jsonb),
     ('status', '"queued"'::jsonb),
     ('status', '"complete"'::jsonb),
     ('status', '"error"'::jsonb),
     ('status', '"success"'::jsonb),
     ('status', '"failure"'::jsonb),
     ('status', '"pending"'::jsonb),
     ('transport', '"rpc"'::jsonb),
     ('transport', '"rest"'::jsonb)
   );
$function$;
REVOKE ALL ON FUNCTION public.redact_fieldops_mobile_telemetry_metadata_v1(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.redact_fieldops_mobile_telemetry_metadata_v1(JSONB) TO postgres;

CREATE OR REPLACE FUNCTION api.ingest_fieldops_mobile_telemetry_v1(p_events JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
VOLATILE
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org UUID := public.current_user_org_id();
  v_role TEXT := COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', TRUE), '');
  v_event JSONB;
  v_idempotency TEXT;
  v_event_type TEXT;
  v_captured_at TIMESTAMPTZ;
  v_device_cohort TEXT;
  v_app_version TEXT;
  v_network_state TEXT;
  v_offline BOOLEAN;
  v_retry_count INTEGER;
  v_sync_state TEXT;
  v_outbox_state TEXT;
  v_sync_duration INTEGER;
  v_outbox_depth INTEGER;
  v_traceparent TEXT;
  v_metadata JSONB;
  v_event_id UUID;
  v_bucket TIMESTAMPTZ;
  v_accepted INTEGER := 0;
  v_deduped INTEGER := 0;
  v_count INTEGER := 0;
BEGIN
  IF v_user IS NULL OR v_org IS NULL OR v_role <> 'authenticated' OR NOT EXISTS (
    SELECT 1 FROM public.users u WHERE u.id = v_user AND u.organization_id = v_org AND lower(u.status) = 'active'
  ) THEN
    RAISE EXCEPTION 'authenticated FieldOps identity required' USING ERRCODE = '42501';
  END IF;
  IF auth.jwt() ? 'organization_id' AND lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::TEXT THEN
    RAISE EXCEPTION 'FieldOps telemetry organization claim mismatch' USING ERRCODE = '42501';
  END IF;
  IF NOT public.is_platform_user() AND public.current_user_scope_type() IS DISTINCT FROM 'tenant' THEN
    RAISE EXCEPTION 'FieldOps telemetry requires tenant scope' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_events) IS DISTINCT FROM 'array' OR jsonb_array_length(p_events) = 0 OR jsonb_array_length(p_events) > 200 THEN
    RAISE EXCEPTION 'p_events must contain between 1 and 200 events' USING ERRCODE = '22023';
  END IF;

  FOR v_event IN SELECT value FROM jsonb_array_elements(p_events)
  LOOP
    IF jsonb_typeof(v_event) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'FieldOps telemetry event must be an object' USING ERRCODE = '22023';
    END IF;
    IF (v_event ? 'organization_id' AND v_event->>'organization_id' IS DISTINCT FROM v_org::TEXT)
      OR (v_event ? 'user_id' AND v_event->>'user_id' IS DISTINCT FROM v_user::TEXT) THEN
      RAISE EXCEPTION 'FieldOps telemetry queue owner changed' USING ERRCODE = '42501';
    END IF;
    v_idempotency := NULLIF(btrim(v_event->>'idempotency_key'), '');
    v_event_type := NULLIF(btrim(v_event->>'event_type'), '');
    IF v_idempotency IS NULL OR v_event_type IS NULL OR length(v_idempotency) > 160 OR length(v_event_type) > 120 THEN
      RAISE EXCEPTION 'FieldOps telemetry requires bounded event_type and idempotency_key' USING ERRCODE = '22023';
    END IF;
    BEGIN v_captured_at := COALESCE(NULLIF(v_event->>'captured_at', '')::timestamptz, now());
    EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'FieldOps telemetry captured_at is invalid' USING ERRCODE = '22023'; END;
    v_device_cohort := left(COALESCE(NULLIF(btrim(v_event->>'device_cohort'), ''), 'unknown'), 80);
    v_app_version := left(COALESCE(NULLIF(btrim(v_event->>'app_version'), ''), 'unknown'), 80);
    v_network_state := lower(COALESCE(NULLIF(btrim(v_event->>'network_state'), ''), 'unknown'));
    IF v_network_state NOT IN ('online', 'offline', 'unknown') THEN v_network_state := 'unknown'; END IF;
    v_offline := COALESCE((v_event->>'offline')::BOOLEAN, v_network_state = 'offline');
    v_retry_count := LEAST(GREATEST(COALESCE((v_event->>'retry_count')::INTEGER, 0), 0), 100);
    v_sync_state := NULLIF(lower(btrim(v_event->>'sync_state')), '');
    IF v_sync_state NOT IN ('success', 'failure', 'pending') THEN v_sync_state := NULL; END IF;
    v_outbox_state := NULLIF(lower(btrim(v_event->>'outbox_state')), '');
    IF v_outbox_state NOT IN ('success', 'failure', 'pending') THEN v_outbox_state := NULL; END IF;
    v_sync_duration := NULLIF(v_event->>'sync_duration_ms', '')::INTEGER;
    IF v_sync_duration IS NOT NULL THEN v_sync_duration := LEAST(GREATEST(v_sync_duration, 0), 86400000); END IF;
    v_outbox_depth := LEAST(GREATEST(COALESCE((v_event->>'outbox_depth')::INTEGER, 0), 0), 100000);
    v_traceparent := NULLIF(lower(btrim(v_event->>'traceparent')), '');
    IF v_traceparent IS NOT NULL AND (
      v_traceparent !~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$'
      OR split_part(v_traceparent, '-', 2) = repeat('0', 32)
      OR split_part(v_traceparent, '-', 3) = repeat('0', 16)
    ) THEN
      RAISE EXCEPTION 'FieldOps telemetry traceparent is invalid' USING ERRCODE = '22023';
    END IF;
    v_metadata := public.redact_fieldops_mobile_telemetry_metadata_v1(v_event->'metadata');

    v_event_id := NULL;
    INSERT INTO public.fieldops_mobile_telemetry_events (
      organization_id, user_id, idempotency_key, event_type, captured_at,
      device_cohort, app_version, network_state, offline, retry_count,
      sync_state, outbox_state, sync_duration_ms, outbox_depth, traceparent, metadata
    ) VALUES (
      v_org, v_user, v_idempotency, v_event_type, v_captured_at,
      v_device_cohort, v_app_version, v_network_state, v_offline, v_retry_count,
      v_sync_state, v_outbox_state, v_sync_duration, v_outbox_depth, v_traceparent, v_metadata
    ) ON CONFLICT (organization_id, idempotency_key) DO NOTHING
    RETURNING id INTO v_event_id;

    IF v_event_id IS NULL THEN
      v_deduped := v_deduped + 1;
      CONTINUE;
    END IF;
    v_accepted := v_accepted + 1;
    v_bucket := date_trunc('hour', v_captured_at);
    INSERT INTO public.fieldops_mobile_telemetry_rollups (
      organization_id, bucket_start, device_cohort, app_version, event_count,
      offline_event_count, retry_event_count, retry_attempt_count,
      sync_success_count, sync_failure_count, sync_pending_count,
      sync_duration_sum_ms, sync_duration_count,
      outbox_success_count, outbox_failure_count, outbox_pending_count, outbox_depth_max
    ) VALUES (
      v_org, v_bucket, v_device_cohort, v_app_version, 1,
      CASE WHEN v_offline THEN 1 ELSE 0 END,
      CASE WHEN v_retry_count > 0 THEN 1 ELSE 0 END, v_retry_count,
      CASE WHEN v_sync_state = 'success' THEN 1 ELSE 0 END,
      CASE WHEN v_sync_state = 'failure' THEN 1 ELSE 0 END,
      CASE WHEN v_sync_state = 'pending' THEN 1 ELSE 0 END,
      COALESCE(v_sync_duration, 0), CASE WHEN v_sync_duration IS NULL THEN 0 ELSE 1 END,
      CASE WHEN v_outbox_state = 'success' THEN 1 ELSE 0 END,
      CASE WHEN v_outbox_state = 'failure' THEN 1 ELSE 0 END,
      CASE WHEN v_outbox_state = 'pending' THEN 1 ELSE 0 END, v_outbox_depth
    ) ON CONFLICT (organization_id, bucket_start, device_cohort, app_version) DO UPDATE SET
      event_count = fieldops_mobile_telemetry_rollups.event_count + 1,
      offline_event_count = fieldops_mobile_telemetry_rollups.offline_event_count + EXCLUDED.offline_event_count,
      retry_event_count = fieldops_mobile_telemetry_rollups.retry_event_count + EXCLUDED.retry_event_count,
      retry_attempt_count = fieldops_mobile_telemetry_rollups.retry_attempt_count + EXCLUDED.retry_attempt_count,
      sync_success_count = fieldops_mobile_telemetry_rollups.sync_success_count + EXCLUDED.sync_success_count,
      sync_failure_count = fieldops_mobile_telemetry_rollups.sync_failure_count + EXCLUDED.sync_failure_count,
      sync_pending_count = fieldops_mobile_telemetry_rollups.sync_pending_count + EXCLUDED.sync_pending_count,
      sync_duration_sum_ms = fieldops_mobile_telemetry_rollups.sync_duration_sum_ms + EXCLUDED.sync_duration_sum_ms,
      sync_duration_count = fieldops_mobile_telemetry_rollups.sync_duration_count + EXCLUDED.sync_duration_count,
      outbox_success_count = fieldops_mobile_telemetry_rollups.outbox_success_count + EXCLUDED.outbox_success_count,
      outbox_failure_count = fieldops_mobile_telemetry_rollups.outbox_failure_count + EXCLUDED.outbox_failure_count,
      outbox_pending_count = fieldops_mobile_telemetry_rollups.outbox_pending_count + EXCLUDED.outbox_pending_count,
      outbox_depth_max = GREATEST(fieldops_mobile_telemetry_rollups.outbox_depth_max, EXCLUDED.outbox_depth_max),
      updated_at = now();
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('accepted', v_accepted, 'deduped', v_deduped, 'received', v_count + v_deduped);
END;
$function$;

CREATE OR REPLACE FUNCTION api.read_fieldops_mobile_telemetry_rollups_v1(p_args JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org UUID := public.current_user_org_id();
  v_role TEXT := COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', TRUE), '');
  v_since TIMESTAMPTZ := now() - INTERVAL '24 hours';
  v_until TIMESTAMPTZ := now();
  v_cohort TEXT := NULLIF(btrim(p_args->>'device_cohort'), '');
  v_version TEXT := NULLIF(btrim(p_args->>'app_version'), '');
  v_rollups JSONB;
BEGIN
  IF v_user IS NULL OR v_org IS NULL OR v_role <> 'authenticated' OR NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_user AND organization_id = v_org AND lower(status) = 'active') THEN
    RAISE EXCEPTION 'authenticated FieldOps identity required' USING ERRCODE = '42501';
  END IF;
  IF auth.jwt() ? 'organization_id' AND lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::TEXT THEN
    RAISE EXCEPTION 'FieldOps telemetry organization claim mismatch' USING ERRCODE = '42501';
  END IF;
  IF NOT public.is_platform_user() AND public.current_user_scope_type() IS DISTINCT FROM 'tenant' THEN
    RAISE EXCEPTION 'FieldOps telemetry requires tenant scope' USING ERRCODE = '42501';
  END IF;
  BEGIN v_since := COALESCE(NULLIF(p_args->>'since', '')::timestamptz, v_since); EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'since is invalid' USING ERRCODE = '22023'; END;
  BEGIN v_until := COALESCE(NULLIF(p_args->>'until', '')::timestamptz, v_until); EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'until is invalid' USING ERRCODE = '22023'; END;
  IF v_until <= v_since OR v_until - v_since > INTERVAL '31 days' THEN RAISE EXCEPTION 'rollup window must be between 0 and 31 days' USING ERRCODE = '22023'; END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'bucket_start', bucket_start, 'device_cohort', device_cohort, 'app_version', app_version,
    'event_count', event_count, 'offline_event_count', offline_event_count,
    'retry_event_count', retry_event_count, 'retry_attempt_count', retry_attempt_count,
    'sync_success_count', sync_success_count, 'sync_failure_count', sync_failure_count,
    'sync_success_rate', CASE WHEN sync_success_count + sync_failure_count = 0 THEN NULL ELSE round(sync_success_count::NUMERIC / (sync_success_count + sync_failure_count), 6) END,
    'sync_duration_count', sync_duration_count,
    'sync_avg_duration_ms', CASE WHEN sync_duration_count = 0 THEN NULL ELSE round(sync_duration_sum_ms::NUMERIC / sync_duration_count, 2) END,
    'outbox_success_count', outbox_success_count, 'outbox_failure_count', outbox_failure_count,
    'outbox_success_rate', CASE WHEN outbox_success_count + outbox_failure_count = 0 THEN NULL ELSE round(outbox_success_count::NUMERIC / (outbox_success_count + outbox_failure_count), 6) END,
    'outbox_depth_max', outbox_depth_max
  ) ORDER BY bucket_start DESC, device_cohort, app_version), '[]'::jsonb)
    INTO v_rollups
    FROM public.fieldops_mobile_telemetry_rollups
   WHERE organization_id = v_org AND bucket_start >= date_trunc('hour', v_since) AND bucket_start < v_until
     AND (v_cohort IS NULL OR device_cohort = v_cohort)
     AND (v_version IS NULL OR app_version = v_version);
  RETURN jsonb_build_object('since', v_since, 'until', v_until, 'rollups', v_rollups);
END;
$function$;

COMMENT ON FUNCTION api.ingest_fieldops_mobile_telemetry_v1(JSONB) IS 'Authenticated, tenant-scoped, idempotent and redacting FieldOps mobile telemetry ingestion with hourly sync/outbox rollups.';
COMMENT ON FUNCTION api.read_fieldops_mobile_telemetry_rollups_v1(JSONB) IS 'Authenticated tenant-scoped FieldOps mobile sync and outbox SLO rollups by device cohort and app version.';
REVOKE ALL ON FUNCTION api.ingest_fieldops_mobile_telemetry_v1(JSONB) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION api.read_fieldops_mobile_telemetry_rollups_v1(JSONB) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.ingest_fieldops_mobile_telemetry_v1(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION api.read_fieldops_mobile_telemetry_rollups_v1(JSONB) TO authenticated;

COMMIT;
