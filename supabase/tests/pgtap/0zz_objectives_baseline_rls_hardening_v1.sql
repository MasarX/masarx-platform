-- pgTAP: verify RLS, explicit policies, and deny-by-default role boundaries
-- for all 15 live tables hardened in 20261229150000_harden_objectives_baseline_rls_v1.sql.
-- Uses synthetic generated fixtures and rolls back cleanly.

BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;

CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(108);

CREATE TEMP TABLE hardened_targets (
  schema_name TEXT NOT NULL,
  table_name TEXT NOT NULL,
  policy_name TEXT NOT NULL,
  boundary_kind TEXT NOT NULL, -- 'service_only' | 'tenant_read_service_all' | 'owner_private'
  PRIMARY KEY (schema_name, table_name)
);

INSERT INTO hardened_targets (schema_name, table_name, policy_name, boundary_kind)
VALUES
  ('public', 'campaign_enrollments', 'campaign_enrollments_service_policy', 'service_only'),
  ('public', 'message_templates', 'message_templates_service_policy', 'service_only'),
  ('public', 'provider_usage_tracking', 'provider_usage_tracking_service_policy', 'service_only'),
  ('public', 'recipient_preferences', 'recipient_preferences_service_policy', 'service_only'),
  ('public', 'circuit_breaker_state', 'circuit_breaker_state_service_policy', 'service_only'),
  ('public', 'cron_config', 'cron_config_service_policy', 'service_only'),
  ('public', 'partitioning_config', 'partitioning_config_service_policy', 'service_only'),
  ('public', 'request_contexts', 'request_contexts_service_policy', 'service_only'),
  ('public', 'worker_registry', 'worker_registry_service_policy', 'service_only'),
  ('public', 'settings_cache', 'settings_cache_service_policy', 'service_only'),
  ('public', 'label_jobs_p0', 'label_jobs_p0_service_policy', 'service_only'),
  ('public', 'label_template_specs_p0', 'label_template_specs_p0_service_policy', 'service_only'),
  ('public', 'settings_versions_p0', 'settings_versions_p0_service_policy', 'service_only'),
  ('public', 'geocoding_attempts', 'geocoding_attempts_service_role', 'tenant_read_service_all'),
  ('request_guard', 'revoked_sessions', 'revoked_sessions_service_private', 'owner_private');

CREATE TEMP TABLE fx_ids (
  label TEXT PRIMARY KEY,
  id UUID NOT NULL DEFAULT gen_random_uuid()
);

INSERT INTO fx_ids (label)
VALUES
  ('org_a'), ('org_b'),
  ('client_a'), ('client_b'),
  ('sender_a'), ('sender_b'),
  ('user_a'), ('user_b'),
  ('recipient_a'),
  ('address_a'), ('address_b'),
  ('shipment_a'),
  ('provider_a'),
  ('enrollment_a'),
  ('template_a'),
  ('usage_a'),
  ('pref_a'),
  ('geo_attempt_a'), ('geo_attempt_b'),
  ('revoked_session_id');

GRANT SELECT ON hardened_targets, fx_ids TO authenticated, service_role;

CREATE FUNCTION pg_temp.fid(p_label TEXT)
RETURNS UUID
LANGUAGE sql
AS $$
  SELECT id FROM pg_temp.fx_ids WHERE label = p_label;
$$;

CREATE FUNCTION pg_temp.act_as(p_user_id UUID)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', p_user_id::text, true);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', p_user_id, 'role', 'authenticated')::text,
    true
  );
END;
$$;

-- =============================================================================
-- 1. RLS enabled on all 15 hardened live tables (15 assertions)
-- =============================================================================
SELECT ok(
  COALESCE((
    SELECT c.relrowsecurity
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = t.schema_name
      AND c.relname = t.table_name
  ), FALSE),
  format('%I.%I has RLS enabled', t.schema_name, t.table_name)
)
FROM hardened_targets t
ORDER BY t.schema_name, t.table_name;

-- =============================================================================
-- 2. Explicit policies exist with expected role/command boundaries (18 assertions)
-- =============================================================================
SELECT ok(
  EXISTS (
    SELECT 1
    FROM pg_policies p
    WHERE p.schemaname = t.schema_name
      AND p.tablename = t.table_name
      AND p.policyname = t.policy_name
      AND p.cmd = 'ALL'
      AND ('service_role' = ANY(p.roles))
  ),
  format('%I.%I has explicit service_role ALL policy %I', t.schema_name, t.table_name, t.policy_name)
)
FROM hardened_targets t
WHERE t.boundary_kind = 'service_only'
ORDER BY t.schema_name, t.table_name;

SELECT ok(
  EXISTS (
    SELECT 1
    FROM pg_policies p
    WHERE p.schemaname = 'public'
      AND p.tablename = 'geocoding_attempts'
      AND p.policyname = 'geocoding_attempts_service_role'
      AND p.cmd = 'ALL'
      AND ('service_role' = ANY(p.roles))
  ),
  'public.geocoding_attempts has explicit service_role ALL policy'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM pg_policies p
    WHERE p.schemaname = 'public'
      AND p.tablename = 'geocoding_attempts'
      AND p.policyname = 'geocoding_attempts_select_authenticated'
      AND p.cmd = 'SELECT'
      AND ('authenticated' = ANY(p.roles))
  ),
  'public.geocoding_attempts preserves authenticated tenant/client SELECT policy'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM pg_policies p
    WHERE p.schemaname = 'public'
      AND p.tablename = 'geocoding_attempts'
      AND p.policyname = 'ui_rpc_executor_trusted'
      AND ('ui_rpc_executor' = ANY(p.roles))
  ),
  'public.geocoding_attempts preserves ui_rpc_executor_trusted policy'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM pg_policies p
    WHERE p.schemaname = 'public'
      AND p.tablename = 'circuit_breaker_state'
      AND p.policyname = 'ui_rpc_executor_trusted'
      AND ('ui_rpc_executor' = ANY(p.roles))
  ),
  'public.circuit_breaker_state preserves ui_rpc_executor_trusted policy'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM pg_policies p
    WHERE p.schemaname = 'request_guard'
      AND p.tablename = 'revoked_sessions'
      AND p.policyname = 'revoked_sessions_service_private'
      AND p.cmd = 'ALL'
      AND ('service_role' = ANY(p.roles))
      AND lower(btrim(p.qual, '() ')) = 'false'
      AND lower(btrim(p.with_check, '() ')) = 'false'
  ),
  'request_guard.revoked_sessions has explicit deny-all service_private policy'
);

-- =============================================================================
-- 3. Table privilege boundaries (44 assertions)
-- =============================================================================
-- 3a. anon has zero privileges on all 15 tables (15 assertions)
SELECT ok(
  NOT has_table_privilege('anon', format('%I.%I', t.schema_name, t.table_name), 'SELECT')
  AND NOT has_table_privilege('anon', format('%I.%I', t.schema_name, t.table_name), 'INSERT')
  AND NOT has_table_privilege('anon', format('%I.%I', t.schema_name, t.table_name), 'UPDATE')
  AND NOT has_table_privilege('anon', format('%I.%I', t.schema_name, t.table_name), 'DELETE'),
  format('anon has no table privileges on %I.%I', t.schema_name, t.table_name)
)
FROM hardened_targets t
ORDER BY t.schema_name, t.table_name;

-- 3b. authenticated has zero privileges on service-only & owner-private tables (14 assertions)
SELECT ok(
  NOT has_table_privilege('authenticated', format('%I.%I', t.schema_name, t.table_name), 'SELECT')
  AND NOT has_table_privilege('authenticated', format('%I.%I', t.schema_name, t.table_name), 'INSERT')
  AND NOT has_table_privilege('authenticated', format('%I.%I', t.schema_name, t.table_name), 'UPDATE')
  AND NOT has_table_privilege('authenticated', format('%I.%I', t.schema_name, t.table_name), 'DELETE'),
  format('authenticated has no direct table privileges on %I.%I', t.schema_name, t.table_name)
)
FROM hardened_targets t
WHERE t.boundary_kind IN ('service_only', 'owner_private')
ORDER BY t.schema_name, t.table_name;

-- 3c. service_role has full privileges on service-only & operational tables (14 assertions)
SELECT ok(
  has_table_privilege('service_role', format('%I.%I', t.schema_name, t.table_name), 'SELECT')
  AND has_table_privilege('service_role', format('%I.%I', t.schema_name, t.table_name), 'INSERT')
  AND has_table_privilege('service_role', format('%I.%I', t.schema_name, t.table_name), 'UPDATE')
  AND has_table_privilege('service_role', format('%I.%I', t.schema_name, t.table_name), 'DELETE'),
  format('service_role retains table privileges on %I.%I', t.schema_name, t.table_name)
)
FROM hardened_targets t
WHERE t.boundary_kind IN ('service_only', 'tenant_read_service_all')
ORDER BY t.schema_name, t.table_name;

-- 3d. service_role has zero privileges on owner-private request_guard.revoked_sessions (1 assertion)
SELECT ok(
  NOT has_table_privilege('service_role', 'request_guard.revoked_sessions', 'SELECT')
  AND NOT has_table_privilege('service_role', 'request_guard.revoked_sessions', 'INSERT')
  AND NOT has_table_privilege('service_role', 'request_guard.revoked_sessions', 'UPDATE')
  AND NOT has_table_privilege('service_role', 'request_guard.revoked_sessions', 'DELETE'),
  'service_role has no direct table privileges on request_guard.revoked_sessions'
);

-- =============================================================================
-- 4. Seed synthetic multi-tenant fixtures and verify runtime role boundaries (31 assertions)
-- =============================================================================
DO $seed$
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
  VALUES
    (pg_temp.fid('org_a'), 'RLS Baseline Org A', 'rls-base-a-' || left(pg_temp.fid('org_a')::text, 8)),
    (pg_temp.fid('org_b'), 'RLS Baseline Org B', 'rls-base-b-' || left(pg_temp.fid('org_b')::text, 8));
  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES
    (pg_temp.fid('client_a'), pg_temp.fid('org_a'), 'RLS Baseline Client A', 'rls-cli-a-' || left(pg_temp.fid('client_a')::text, 8), 'active'),
    (pg_temp.fid('client_b'), pg_temp.fid('org_b'), 'RLS Baseline Client B', 'rls-cli-b-' || left(pg_temp.fid('client_b')::text, 8), 'active');

  INSERT INTO public.senders (id, client_id, name, brand_name, status)
  VALUES
    (pg_temp.fid('sender_a'), pg_temp.fid('client_a'), 'RLS Baseline Sender A', 'RLS Baseline Sender A', 'active'),
    (pg_temp.fid('sender_b'), pg_temp.fid('client_b'), 'RLS Baseline Sender B', 'RLS Baseline Sender B', 'active');

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES
    (pg_temp.fid('user_a'), pg_temp.fid('org_a'), 'rls-base-a-' || left(pg_temp.fid('user_a')::text, 8) || '@example.test', 'RLS Ops A', 'ops_admin', 'active', 'tenant'),
    (pg_temp.fid('user_b'), pg_temp.fid('org_b'), 'rls-base-b-' || left(pg_temp.fid('user_b')::text, 8) || '@example.test', 'RLS Ops B', 'ops_admin', 'active', 'tenant');

  INSERT INTO public.recipients (id, organization_id, client_id, name, phone_number, preferred_comm_channel)
  VALUES (
    pg_temp.fid('recipient_a'), pg_temp.fid('org_a'), pg_temp.fid('client_a'),
    'RLS Baseline Recipient A', '+12025550199', 'sms'
  );

  INSERT INTO public.addresses (id, organization_id, client_id, raw_input, city, province, validation_status)
  VALUES
    (pg_temp.fid('address_a'), pg_temp.fid('org_a'), pg_temp.fid('client_a'), 'Synthetic Street A', 'Riyadh', 'Riyadh', 'pending'),
    (pg_temp.fid('address_b'), pg_temp.fid('org_b'), pg_temp.fid('client_b'), 'Synthetic Street B', 'Riyadh', 'Riyadh', 'pending');

  INSERT INTO public.shipments (
    id, organization_id, client_id, sender_id, recipient_id, destination_address_id,
    service_type, tracking_number, status
  )
  VALUES (
    pg_temp.fid('shipment_a'), pg_temp.fid('org_a'), pg_temp.fid('client_a'), pg_temp.fid('sender_a'),
    pg_temp.fid('recipient_a'), pg_temp.fid('address_a'),
    'delivery', 'RLSB' || upper(left(pg_temp.fid('shipment_a')::text, 8)), 'created'
  );

  INSERT INTO public.providers (id, organization_id, name, provider_type, enabled)
  VALUES (pg_temp.fid('provider_a'), pg_temp.fid('org_a'), 'rls-base-prov-' || left(pg_temp.fid('provider_a')::text, 8), 'comms', true);

  INSERT INTO public.campaign_enrollments (id, organization_id, client_id, sender_id, shipment_id, campaign_key, status)
  VALUES (
    pg_temp.fid('enrollment_a'), pg_temp.fid('org_a'), pg_temp.fid('client_a'), pg_temp.fid('sender_a'),
    pg_temp.fid('shipment_a'), 'rls-base-campaign', 'enrolled'
  );

  INSERT INTO public.message_templates (id, organization_id, template_name, event_type, channel, language, body_template, urgency_level)
  VALUES (
    pg_temp.fid('template_a'), pg_temp.fid('org_a'), 'rls_base_tpl_' || left(pg_temp.fid('template_a')::text, 8),
    'shipment_created', 'sms', 'en', 'Synthetic body', 'medium'
  );

  INSERT INTO public.provider_usage_tracking (
    id, organization_id, client_id, sender_id, provider_id,
    period_type, period_start, period_end, call_count
  )
  VALUES (
    pg_temp.fid('usage_a'), pg_temp.fid('org_a'), pg_temp.fid('client_a'), pg_temp.fid('sender_a'),
    pg_temp.fid('provider_a'), 'day', date_trunc('day', now()), date_trunc('day', now()) + interval '1 day', 1
  );

  INSERT INTO public.recipient_preferences (id, recipient_id, channel, is_primary, language, opted_out)
  VALUES (
    pg_temp.fid('pref_a'), pg_temp.fid('recipient_a'), 'sms', true, 'en', false
  );

  INSERT INTO public.geocoding_attempts (
    id, organization_id, client_id, address_id, provider_name, attempt_order, attempt_type, status
  )
  VALUES
    (pg_temp.fid('geo_attempt_a'), pg_temp.fid('org_a'), pg_temp.fid('client_a'), pg_temp.fid('address_a'), 'pgtap', 1, 'primary', 'failed'),
    (pg_temp.fid('geo_attempt_b'), pg_temp.fid('org_b'), pg_temp.fid('client_b'), pg_temp.fid('address_b'), 'pgtap', 1, 'primary', 'failed');

  INSERT INTO request_guard.revoked_sessions (session_id, expires_at)
  VALUES (pg_temp.fid('revoked_session_id')::text, now() + interval '1 day');
END;
$seed$;

-- 4a. anon cannot SELECT any representative hardened table (7 assertions)
SET LOCAL ROLE anon;
SELECT throws_ok('SELECT 1 FROM public.campaign_enrollments LIMIT 1', '42501', NULL, 'anon is denied SELECT on public.campaign_enrollments');
SELECT throws_ok('SELECT 1 FROM public.message_templates LIMIT 1', '42501', NULL, 'anon is denied SELECT on public.message_templates');
SELECT throws_ok('SELECT 1 FROM public.provider_usage_tracking LIMIT 1', '42501', NULL, 'anon is denied SELECT on public.provider_usage_tracking');
SELECT throws_ok('SELECT 1 FROM public.recipient_preferences LIMIT 1', '42501', NULL, 'anon is denied SELECT on public.recipient_preferences');
SELECT throws_ok('SELECT 1 FROM public.cron_config LIMIT 1', '42501', NULL, 'anon is denied SELECT on public.cron_config');
SELECT throws_ok('SELECT 1 FROM public.geocoding_attempts LIMIT 1', '42501', NULL, 'anon is denied SELECT on public.geocoding_attempts');
SELECT throws_ok('SELECT 1 FROM request_guard.revoked_sessions LIMIT 1', '42501', NULL, 'anon is denied SELECT on request_guard.revoked_sessions');
RESET ROLE;

-- 4b. authenticated is denied direct SELECT on all 13 service-only tables and revoked_sessions (14 assertions)
SELECT pg_temp.act_as(pg_temp.fid('user_a'));
SET LOCAL ROLE authenticated;
SELECT throws_ok(
  format('SELECT 1 FROM %I.%I LIMIT 1', t.schema_name, t.table_name),
  '42501',
  NULL,
  format('authenticated is denied direct SELECT on %I.%I', t.schema_name, t.table_name)
)
FROM hardened_targets t
WHERE t.boundary_kind IN ('service_only', 'owner_private')
ORDER BY t.schema_name, t.table_name;

-- 4c. authenticated tenant-scoped read on public.geocoding_attempts isolates tenants (2 assertions)
SELECT is(
  (SELECT count(*)::int FROM public.geocoding_attempts WHERE id = pg_temp.fid('geo_attempt_a')),
  1,
  'authenticated org A ops_admin reads own-tenant geocoding_attempts row'
);
SELECT is(
  (SELECT count(*)::int FROM public.geocoding_attempts WHERE id = pg_temp.fid('geo_attempt_b')),
  0,
  'authenticated org A ops_admin cannot read org B geocoding_attempts row'
);

-- 4d. owner-only SECURITY DEFINER lookup on request_guard.revoked_sessions keeps working (1 assertion)
SELECT ok(
  request_guard.session_revoked_v1(pg_temp.fid('revoked_session_id')::text),
  'authenticated request_guard.session_revoked_v1 continues working via SECURITY DEFINER'
);
RESET ROLE;

-- 4e. service_role reads service-only and operational tables, and is denied revoked_sessions (7 assertions)
SET LOCAL ROLE service_role;
SELECT is(
  (SELECT count(*)::int FROM public.campaign_enrollments WHERE id = pg_temp.fid('enrollment_a')),
  1,
  'service_role reads public.campaign_enrollments'
);
SELECT is(
  (SELECT count(*)::int FROM public.message_templates WHERE id = pg_temp.fid('template_a')),
  1,
  'service_role reads public.message_templates'
);
SELECT is(
  (SELECT count(*)::int FROM public.provider_usage_tracking WHERE id = pg_temp.fid('usage_a')),
  1,
  'service_role reads public.provider_usage_tracking'
);
SELECT is(
  (SELECT count(*)::int FROM public.recipient_preferences WHERE id = pg_temp.fid('pref_a')),
  1,
  'service_role reads public.recipient_preferences'
);
SELECT is(
  (SELECT count(*)::int FROM public.geocoding_attempts WHERE id IN (pg_temp.fid('geo_attempt_a'), pg_temp.fid('geo_attempt_b'))),
  2,
  'service_role reads public.geocoding_attempts across tenants'
);
SELECT lives_ok(
  'SELECT count(*) FROM public.cron_config',
  'service_role reads public.cron_config'
);
SELECT throws_ok(
  'SELECT 1 FROM request_guard.revoked_sessions LIMIT 1',
  '42501',
  NULL,
  'service_role is denied direct SELECT on request_guard.revoked_sessions'
);
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
