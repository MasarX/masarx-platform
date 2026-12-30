-- Append-only RLS and policy hardening for all remaining live tables in
-- config/ci/objectives-lint-baseline.json (Issue #2995 Phase 2).
--
-- Scope and preserved runtime contracts:
--   1. Service-only tenant/recipient & communications tables (zero direct
--      anon/authenticated table grants; accessed through server-side RPCs and
--      workers, verified by 0zz_comms_rls.sql and 003a_verify_rls_service_only.sql):
--        - public.campaign_enrollments
--        - public.message_templates
--        - public.provider_usage_tracking
--        - public.recipient_preferences
--   2. Service-only internal infrastructure & cache tables (zero direct
--      anon/authenticated table grants; preserves ui_rpc_executor grants and
--      ui_rpc_executor_trusted policy on public.circuit_breaker_state):
--        - public.circuit_breaker_state
--        - public.cron_config
--        - public.partitioning_config
--        - public.request_contexts
--        - public.worker_registry
--        - public.settings_cache
--   3. Service-only hash partition leaves (matches sync_partition_security()):
--        - public.label_jobs_p0
--        - public.label_template_specs_p0
--        - public.settings_versions_p0 (target of renamed settings_versions_new_p0)
--   4. Operational partitioned table with existing scoped authenticated/executor
--      SELECT policies (preserves authenticated/ui_rpc_executor grants and policies):
--        - public.geocoding_attempts
--   5. Owner-only SECURITY DEFINER table (zero table grants to all caller roles
--      including service_role; explicit deny-all policy documents the boundary):
--        - request_guard.revoked_sessions
--
-- Every target is guarded with to_regclass(...) IS NOT NULL so the migration is
-- idempotent and rollback-safe across fresh and upgraded environments.

BEGIN;

SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

SELECT pg_advisory_xact_lock(hashtext('20261229150000_harden_objectives_baseline_rls_v1'));

DO $$
BEGIN
  -- ---------------------------------------------------------------------------
  -- 1. Service-only tenant/recipient runtime and communications tables
  -- ---------------------------------------------------------------------------
  IF to_regclass('public.campaign_enrollments') IS NOT NULL THEN
    ALTER TABLE public.campaign_enrollments ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.campaign_enrollments FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.campaign_enrollments TO service_role;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'campaign_enrollments'
        AND policyname = 'campaign_enrollments_service_policy'
    ) THEN
      CREATE POLICY campaign_enrollments_service_policy
        ON public.campaign_enrollments
        FOR ALL
        TO service_role
        USING (TRUE)
        WITH CHECK (TRUE);
    END IF;
  END IF;

  IF to_regclass('public.message_templates') IS NOT NULL THEN
    ALTER TABLE public.message_templates ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.message_templates FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.message_templates TO service_role;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'message_templates'
        AND policyname = 'message_templates_service_policy'
    ) THEN
      CREATE POLICY message_templates_service_policy
        ON public.message_templates
        FOR ALL
        TO service_role
        USING (TRUE)
        WITH CHECK (TRUE);
    END IF;
  END IF;

  IF to_regclass('public.provider_usage_tracking') IS NOT NULL THEN
    ALTER TABLE public.provider_usage_tracking ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.provider_usage_tracking FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.provider_usage_tracking TO service_role;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'provider_usage_tracking'
        AND policyname = 'provider_usage_tracking_service_policy'
    ) THEN
      CREATE POLICY provider_usage_tracking_service_policy
        ON public.provider_usage_tracking
        FOR ALL
        TO service_role
        USING (TRUE)
        WITH CHECK (TRUE);
    END IF;
  END IF;

  IF to_regclass('public.recipient_preferences') IS NOT NULL THEN
    ALTER TABLE public.recipient_preferences ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.recipient_preferences FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.recipient_preferences TO service_role;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'recipient_preferences'
        AND policyname = 'recipient_preferences_service_policy'
    ) THEN
      CREATE POLICY recipient_preferences_service_policy
        ON public.recipient_preferences
        FOR ALL
        TO service_role
        USING (TRUE)
        WITH CHECK (TRUE);
    END IF;
  END IF;

  -- ---------------------------------------------------------------------------
  -- 2. Service-only internal infrastructure and configuration cache tables
  -- ---------------------------------------------------------------------------
  IF to_regclass('public.circuit_breaker_state') IS NOT NULL THEN
    ALTER TABLE public.circuit_breaker_state ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.circuit_breaker_state FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.circuit_breaker_state TO service_role;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'circuit_breaker_state'
        AND policyname = 'circuit_breaker_state_service_policy'
    ) THEN
      CREATE POLICY circuit_breaker_state_service_policy
        ON public.circuit_breaker_state
        FOR ALL
        TO service_role
        USING (TRUE)
        WITH CHECK (TRUE);
    END IF;
  END IF;

  IF to_regclass('public.cron_config') IS NOT NULL THEN
    ALTER TABLE public.cron_config ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.cron_config FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.cron_config TO service_role;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'cron_config'
        AND policyname = 'cron_config_service_policy'
    ) THEN
      CREATE POLICY cron_config_service_policy
        ON public.cron_config
        FOR ALL
        TO service_role
        USING (TRUE)
        WITH CHECK (TRUE);
    END IF;
  END IF;

  IF to_regclass('public.partitioning_config') IS NOT NULL THEN
    ALTER TABLE public.partitioning_config ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.partitioning_config FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.partitioning_config TO service_role;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'partitioning_config'
        AND policyname = 'partitioning_config_service_policy'
    ) THEN
      CREATE POLICY partitioning_config_service_policy
        ON public.partitioning_config
        FOR ALL
        TO service_role
        USING (TRUE)
        WITH CHECK (TRUE);
    END IF;
  END IF;

  IF to_regclass('public.request_contexts') IS NOT NULL THEN
    ALTER TABLE public.request_contexts ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.request_contexts FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.request_contexts TO service_role;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'request_contexts'
        AND policyname = 'request_contexts_service_policy'
    ) THEN
      CREATE POLICY request_contexts_service_policy
        ON public.request_contexts
        FOR ALL
        TO service_role
        USING (TRUE)
        WITH CHECK (TRUE);
    END IF;
  END IF;

  IF to_regclass('public.worker_registry') IS NOT NULL THEN
    ALTER TABLE public.worker_registry ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.worker_registry FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.worker_registry TO service_role;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'worker_registry'
        AND policyname = 'worker_registry_service_policy'
    ) THEN
      CREATE POLICY worker_registry_service_policy
        ON public.worker_registry
        FOR ALL
        TO service_role
        USING (TRUE)
        WITH CHECK (TRUE);
    END IF;
  END IF;

  IF to_regclass('public.settings_cache') IS NOT NULL THEN
    ALTER TABLE public.settings_cache ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.settings_cache FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.settings_cache TO service_role;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'settings_cache'
        AND policyname = 'settings_cache_service_policy'
    ) THEN
      CREATE POLICY settings_cache_service_policy
        ON public.settings_cache
        FOR ALL
        TO service_role
        USING (TRUE)
        WITH CHECK (TRUE);
    END IF;
  END IF;

  -- ---------------------------------------------------------------------------
  -- 3. Service-only hash partition leaf tables
  -- ---------------------------------------------------------------------------
  IF to_regclass('public.label_jobs_p0') IS NOT NULL THEN
    ALTER TABLE public.label_jobs_p0 ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.label_jobs_p0 FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.label_jobs_p0 TO service_role;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'label_jobs_p0'
        AND policyname = 'label_jobs_p0_service_policy'
    ) THEN
      CREATE POLICY label_jobs_p0_service_policy
        ON public.label_jobs_p0
        FOR ALL
        TO service_role
        USING (TRUE)
        WITH CHECK (TRUE);
    END IF;
  END IF;

  IF to_regclass('public.label_template_specs_p0') IS NOT NULL THEN
    ALTER TABLE public.label_template_specs_p0 ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.label_template_specs_p0 FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.label_template_specs_p0 TO service_role;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'label_template_specs_p0'
        AND policyname = 'label_template_specs_p0_service_policy'
    ) THEN
      CREATE POLICY label_template_specs_p0_service_policy
        ON public.label_template_specs_p0
        FOR ALL
        TO service_role
        USING (TRUE)
        WITH CHECK (TRUE);
    END IF;
  END IF;

  IF to_regclass('public.settings_versions_p0') IS NOT NULL THEN
    ALTER TABLE public.settings_versions_p0 ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.settings_versions_p0 FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.settings_versions_p0 TO service_role;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'settings_versions_p0'
        AND policyname = 'settings_versions_p0_service_policy'
    ) THEN
      CREATE POLICY settings_versions_p0_service_policy
        ON public.settings_versions_p0
        FOR ALL
        TO service_role
        USING (TRUE)
        WITH CHECK (TRUE);
    END IF;
  END IF;

  -- ---------------------------------------------------------------------------
  -- 4. Operational partitioned table (preserve authenticated & executor policies)
  -- ---------------------------------------------------------------------------
  IF to_regclass('public.geocoding_attempts') IS NOT NULL THEN
    ALTER TABLE public.geocoding_attempts ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.geocoding_attempts FROM PUBLIC, anon;
    GRANT ALL ON TABLE public.geocoding_attempts TO service_role;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'geocoding_attempts'
        AND policyname = 'geocoding_attempts_service_role'
    ) THEN
      CREATE POLICY geocoding_attempts_service_role
        ON public.geocoding_attempts
        FOR ALL
        TO service_role
        USING (TRUE)
        WITH CHECK (TRUE);
    END IF;
  END IF;

  -- ---------------------------------------------------------------------------
  -- 5. Owner-only SECURITY DEFINER table (explicit deny-all policy; no grants)
  -- ---------------------------------------------------------------------------
  IF to_regclass('request_guard.revoked_sessions') IS NOT NULL THEN
    ALTER TABLE request_guard.revoked_sessions ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE request_guard.revoked_sessions FROM PUBLIC, anon, authenticated, service_role;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'request_guard'
        AND tablename = 'revoked_sessions'
        AND policyname = 'revoked_sessions_service_private'
    ) THEN
      CREATE POLICY revoked_sessions_service_private
        ON request_guard.revoked_sessions
        FOR ALL
        TO service_role
        USING (FALSE)
        WITH CHECK (FALSE);
    END IF;
  END IF;
END $$;

COMMIT;
