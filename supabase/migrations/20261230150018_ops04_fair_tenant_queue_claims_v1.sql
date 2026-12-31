-- Migration: OPS-04 fair multi-tenant queue claims
-- Purpose: weighted fair claims with tenant-scoped concurrency and token budgets.
-- A prior migration may materialize authoritative organization_id values. This
-- migration remains independently deployable by adding the scope columns when
-- absent, backfilling resolvable rows, and rejecting rows without validated scope.

BEGIN;
SELECT pg_advisory_lock(hashtext('20261230150018_ops04_fair_tenant_queue_claims_v1'));
SET search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- These additive lease columns make webhook and import claims idempotent across
-- worker retries. outbound_calls already has lease_expires_at.
ALTER TABLE public.outbound_calls
  ADD COLUMN IF NOT EXISTS organization_id UUID,
  ADD COLUMN IF NOT EXISTS queue_lease_token UUID,
  ADD COLUMN IF NOT EXISTS queue_claimed_by TEXT;
ALTER TABLE public.webhook_inbox
  ADD COLUMN IF NOT EXISTS organization_id UUID,
  ADD COLUMN IF NOT EXISTS queue_lease_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS queue_lease_token UUID,
  ADD COLUMN IF NOT EXISTS queue_claimed_by TEXT;
ALTER TABLE public.tabular_import_runs
  ADD COLUMN IF NOT EXISTS queue_lease_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS queue_lease_token UUID,
  ADD COLUMN IF NOT EXISTS queue_claimed_by TEXT;

-- With the materialization guard installed, unresolved history must stay
-- untouched. On standalone replay require the same target, context and shipment.
WITH candidates AS (
  SELECT oc.id, oc.shipment_id, s.organization_id AS shipment_org,
         NULLIF(btrim(oc.context->>'organization_id'), '') AS context_org,
         COALESCE(o.id, p.organization_id, c.organization_id, r.organization_id) AS target_org
  FROM public.outbound_calls oc
  LEFT JOIN public.organizations o ON oc.target_type = 'organization' AND o.id = oc.target_id
  LEFT JOIN public.providers p ON oc.target_type = 'provider' AND p.id = oc.target_id
  LEFT JOIN public.clients c ON oc.target_type = 'client' AND c.id = oc.target_id
  LEFT JOIN public.recipients r ON oc.target_type = 'recipient' AND r.id = oc.target_id
  LEFT JOIN public.shipments s ON s.id = oc.shipment_id
  WHERE oc.organization_id IS NULL
    AND NOT EXISTS (
      SELECT FROM pg_trigger WHERE tgrelid = 'public.outbound_calls'::regclass
        AND tgname = 'a000_materialize_organization_id'
    )
)
UPDATE public.outbound_calls oc
SET organization_id = c.target_org
FROM candidates c
WHERE oc.id = c.id AND c.target_org IS NOT NULL
  AND (c.shipment_id IS NULL OR c.shipment_org = c.target_org)
  AND (c.context_org IS NULL OR public.mapping_studio_try_uuid_v1(c.context_org) = c.target_org);

UPDATE public.webhook_inbox wi
SET organization_id = ws.organization_id
FROM public.webhook_sources ws
WHERE wi.webhook_source_id = ws.id
  AND wi.organization_id IS NULL;

CREATE INDEX IF NOT EXISTS outbound_calls_fair_queue_idx
  ON public.outbound_calls (organization_id, scheduled_at, priority DESC)
  WHERE status = 'pending' AND renderer_credential_ref IS NULL;
CREATE INDEX IF NOT EXISTS webhook_inbox_fair_queue_idx
  ON public.webhook_inbox (organization_id, created_at, id)
  WHERE processing_status = 'pending';
CREATE INDEX IF NOT EXISTS tabular_import_runs_fair_queue_idx
  ON public.tabular_import_runs (organization_id, created_at, id)
  WHERE status IN ('queued', 'processing');

-- Settings are the SSOT for budgets. A tenant row overrides the global row as a
-- whole, so a malformed or partial tenant override cannot silently inherit caps.
INSERT INTO public.settings_category_registry (
  category, description, requires_schema, requires_global_default,
  side_effecting, safe_missing_behavior, allowed_scopes
)
VALUES (
  'async_queue_fairness_policy',
  'Weighted fair scheduling, concurrency, and token budgets for tenant async queues.',
  TRUE, TRUE, FALSE, 'skip', '["global","tenant"]'::jsonb
)
ON CONFLICT (category) DO UPDATE SET
  description = EXCLUDED.description,
  requires_schema = EXCLUDED.requires_schema,
  requires_global_default = EXCLUDED.requires_global_default,
  side_effecting = EXCLUDED.side_effecting,
  safe_missing_behavior = EXCLUDED.safe_missing_behavior,
  allowed_scopes = EXCLUDED.allowed_scopes,
  updated_at = now();

INSERT INTO public.schema_registry (category, version, schema, description, examples, is_active)
VALUES (
  'async_queue_fairness_policy', 1,
  '{"type":"object","required":["queues"],"properties":{"queues":{"type":"object","additionalProperties":{"type":"object","required":["weight","max_concurrency","token_budget"],"properties":{"weight":{"type":"number","exclusiveMinimum":0},"max_concurrency":{"type":"integer","minimum":1},"token_budget":{"type":"object","required":["tokens","window_seconds"],"properties":{"tokens":{"type":"integer","minimum":1},"window_seconds":{"type":"integer","minimum":1}}}}}}}}'::jsonb,
  'Per-tenant weighted fair queue policy. Missing or invalid queue entries are fail-closed.',
  '[{"queues":{"outbound_calls":{"weight":1,"max_concurrency":4,"token_budget":{"tokens":100,"window_seconds":60}},"webhook_inbox":{"weight":1,"max_concurrency":4,"token_budget":{"tokens":100,"window_seconds":60}},"tabular_import":{"weight":1,"max_concurrency":1,"token_budget":{"tokens":20,"window_seconds":60}}}}]'::jsonb,
  TRUE
)
ON CONFLICT (category, version) DO UPDATE SET
  schema = EXCLUDED.schema,
  description = EXCLUDED.description,
  examples = EXCLUDED.examples,
  is_active = TRUE;

WITH default_policy AS (
  SELECT '{"queues":{"outbound_calls":{"weight":1,"max_concurrency":4,"token_budget":{"tokens":100,"window_seconds":60}},"webhook_inbox":{"weight":1,"max_concurrency":4,"token_budget":{"tokens":100,"window_seconds":60}},"tabular_import":{"weight":1,"max_concurrency":1,"token_budget":{"tokens":20,"window_seconds":60}}}}'::jsonb AS value
), inserted AS (
  INSERT INTO public.settings_versions (
    category, scope_type, scope_id, version, value, schema_version,
    change_reason, approved_at, effective_from
  )
  SELECT 'async_queue_fairness_policy', 'global', NULL, 1, value, 1,
         'Seed safe global async queue fairness budgets', now(), now()
  FROM default_policy
  WHERE NOT EXISTS (
    SELECT 1 FROM public.settings_versions
    WHERE category = 'async_queue_fairness_policy'
      AND scope_type = 'global' AND scope_id IS NULL
  )
  RETURNING id, value
)
INSERT INTO public.settings (
  category, scope_type, scope_id, settings_version_id, cached_value, last_updated
)
SELECT 'async_queue_fairness_policy', 'global', NULL, id, value, now()
FROM inserted
ON CONFLICT (category, scope_type, scope_hash) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.async_queue_fairness_state (
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  queue_name TEXT NOT NULL CHECK (queue_name IN ('outbound_calls', 'webhook_inbox', 'tabular_import')),
  virtual_finish NUMERIC(30, 12) NOT NULL DEFAULT 0,
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  tokens_used INTEGER NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
  last_claimed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, queue_name)
);
ALTER TABLE public.async_queue_fairness_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.async_queue_fairness_state FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.async_queue_fairness_state TO service_role;
CREATE POLICY async_queue_fairness_state_service ON public.async_queue_fairness_state
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);

CREATE OR REPLACE FUNCTION public.async_queue_policy_v1(
  p_organization_id UUID,
  p_queue_name TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_value JSONB;
  v_queue JSONB;
  v_weight NUMERIC;
  v_concurrency INTEGER;
  v_tokens INTEGER;
  v_window INTEGER;
BEGIN
  IF p_organization_id IS NULL OR p_queue_name NOT IN ('outbound_calls', 'webhook_inbox', 'tabular_import') THEN
    RETURN NULL;
  END IF;
  SELECT s.cached_value INTO v_value
  FROM public.settings s
  WHERE s.category = 'async_queue_fairness_policy'
    AND s.scope_type = 'tenant' AND s.scope_id = p_organization_id
  ORDER BY s.last_updated DESC LIMIT 1;
  IF v_value IS NULL THEN
    SELECT s.cached_value INTO v_value
    FROM public.settings s
    WHERE s.category = 'async_queue_fairness_policy'
      AND s.scope_type = 'global' AND s.scope_id IS NULL
    ORDER BY s.last_updated DESC LIMIT 1;
  END IF;
  v_queue := v_value #> ARRAY['queues', p_queue_name];
  IF jsonb_typeof(v_queue) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
  BEGIN
    v_weight := (v_queue->>'weight')::NUMERIC;
    v_concurrency := (v_queue->>'max_concurrency')::INTEGER;
    v_tokens := (v_queue#>>'{token_budget,tokens}')::INTEGER;
    v_window := (v_queue#>>'{token_budget,window_seconds}')::INTEGER;
  EXCEPTION WHEN OTHERS THEN RETURN NULL;
  END;
  IF v_weight IS NULL OR v_weight <= 0 OR v_concurrency IS NULL OR v_concurrency < 1
     OR v_tokens IS NULL OR v_tokens < 1 OR v_window IS NULL OR v_window < 1 THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_build_object(
    'weight', v_weight, 'max_concurrency', v_concurrency,
    'tokens', v_tokens, 'window_seconds', v_window
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.async_queue_policy_v1(UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.async_queue_policy_v1(UUID, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.async_queue_active_count_v1(
  p_queue_name TEXT,
  p_organization_id UUID
)
RETURNS INTEGER
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_count INTEGER;
BEGIN
  IF p_queue_name = 'outbound_calls' THEN
    SELECT count(*) INTO v_count FROM public.outbound_calls
     WHERE organization_id = p_organization_id AND status = 'pending'
       AND renderer_credential_ref IS NULL
       AND lease_expires_at > now();
  ELSIF p_queue_name = 'webhook_inbox' THEN
    SELECT count(*) INTO v_count FROM public.webhook_inbox
     WHERE organization_id = p_organization_id AND processing_status = 'pending'
       AND queue_lease_expires_at > now();
  ELSIF p_queue_name = 'tabular_import' THEN
    SELECT count(*) INTO v_count FROM public.tabular_import_runs
     WHERE organization_id = p_organization_id AND status = 'processing'
       AND queue_lease_expires_at > now();
  ELSE
    RETURN 0;
  END IF;
  RETURN COALESCE(v_count, 0);
END;
$function$;

REVOKE ALL ON FUNCTION public.async_queue_active_count_v1(TEXT, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.async_queue_active_count_v1(TEXT, UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.async_queue_claimable_organizations_v1(p_queue_name TEXT)
RETURNS TABLE (organization_id UUID)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_paused TEXT[] := public.paused_organization_ids_v1();
BEGIN
  IF p_queue_name = 'outbound_calls' THEN
    RETURN QUERY SELECT DISTINCT q.organization_id FROM public.outbound_calls q
      WHERE q.organization_id IS NOT NULL AND q.status = 'pending'
        AND q.renderer_credential_ref IS NULL
        AND EXISTS (
          SELECT 1 FROM (
            SELECT o.id AS organization_id FROM public.organizations o
             WHERE q.target_type = 'organization' AND o.id = q.target_id
            UNION ALL
            SELECT p.organization_id FROM public.providers p
             WHERE q.target_type = 'provider' AND p.id = q.target_id
            UNION ALL
            SELECT c.organization_id FROM public.clients c
             WHERE q.target_type = 'client' AND c.id = q.target_id
            UNION ALL
            SELECT r.organization_id FROM public.recipients r
             WHERE q.target_type = 'recipient' AND r.id = q.target_id
          ) resolved
          WHERE resolved.organization_id = q.organization_id
        )
        AND (q.shipment_id IS NULL OR EXISTS (
          SELECT 1 FROM public.shipments s
          WHERE s.id = q.shipment_id AND s.organization_id = q.organization_id
        ))
        AND (v_paused IS NULL OR q.organization_id::TEXT = ANY(v_paused) IS NOT TRUE)
        AND (public.outbound_placeholder_url_v1(q.url) IS NOT TRUE OR q.context ? 'async_request_id')
        AND q.scheduled_at <= now() AND (q.lease_expires_at IS NULL OR q.lease_expires_at <= now());
  ELSIF p_queue_name = 'webhook_inbox' THEN
    RETURN QUERY SELECT DISTINCT q.organization_id FROM public.webhook_inbox q
      WHERE q.organization_id IS NOT NULL AND q.processing_status = 'pending'
        AND EXISTS (
          SELECT 1 FROM public.webhook_sources ws
          WHERE ws.id = q.webhook_source_id AND ws.organization_id = q.organization_id
        )
        AND (v_paused IS NULL OR q.organization_id::TEXT = ANY(v_paused) IS NOT TRUE)
        AND (q.queue_lease_expires_at IS NULL OR q.queue_lease_expires_at <= now());
  ELSIF p_queue_name = 'tabular_import' THEN
    RETURN QUERY SELECT DISTINCT t.organization_id
      FROM public.tasks t JOIN public.task_types tt ON tt.id = t.task_type_id
      JOIN public.tabular_import_runs r ON r.id = t.resource_id
      WHERE t.organization_id IS NOT NULL AND r.task_id = t.id
        AND r.organization_id = t.organization_id
        AND (v_paused IS NULL OR t.organization_id::TEXT = ANY(v_paused) IS NOT TRUE)
        AND tt.key = 'tabular_import.process' AND t.resource_type = 'tabular_import_run'
        AND (
          (r.status = 'queued' AND t.status IN ('open', 'queued')
           AND (r.queue_lease_expires_at IS NULL OR r.queue_lease_expires_at <= now()))
          OR (r.status = 'processing' AND (
            (t.status IN ('open', 'queued') AND r.queue_lease_expires_at IS NULL)
            OR (t.status IN ('open', 'queued', 'in_progress')
                AND r.queue_lease_expires_at IS NOT NULL
                AND r.queue_lease_expires_at <= now())
          ))
        );
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.async_queue_claimable_organizations_v1(TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.async_queue_claimable_organizations_v1(TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_fair_tenant_queue_v1(
  p_queue_name TEXT,
  p_batch_size INTEGER DEFAULT 1,
  p_worker_id TEXT DEFAULT NULL
)
RETURNS SETOF JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_limit INTEGER := GREATEST(COALESCE(p_batch_size, 1), 1);
  v_org UUID;
  v_state public.async_queue_fairness_state%ROWTYPE;
  v_policy JSONB;
  v_active INTEGER;
  v_token_limit INTEGER;
  v_window INTEGER;
  v_weight NUMERIC;
  v_payload JSONB;
  v_claimed BOOLEAN;
  v_placeholder_id UUID;
  v_scope_to_caller BOOLEAN := current_setting('role', TRUE) = 'authenticated'
    AND NOT COALESCE(public.is_platform_user(), FALSE);
  v_caller_org UUID := CASE WHEN v_scope_to_caller THEN public.current_user_org_id() END;
  v_import_task_id UUID;
  v_import_run_id UUID;
  v_import_transition JSONB;
  v_target_run_id UUID;
  v_target_org UUID;
  v_skipped_orgs UUID[] := ARRAY[]::UUID[];
  v_i INTEGER := 0;
BEGIN
  IF p_queue_name NOT IN ('outbound_calls', 'webhook_inbox', 'tabular_import') THEN
    RAISE EXCEPTION 'unknown async queue %', p_queue_name USING ERRCODE = '22023';
  END IF;
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 1000 THEN
    RAISE EXCEPTION 'batch size must be between 1 and 1000' USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_target_run_id := NULLIF(current_setting('ops.fair_target_run_id', TRUE), '')::UUID;
  EXCEPTION WHEN OTHERS THEN
    v_target_run_id := NULL;
  END;
  IF v_target_run_id IS NOT NULL THEN
    IF p_queue_name <> 'tabular_import' THEN
      RAISE EXCEPTION 'target run IDs are valid only for tabular_import' USING ERRCODE = '22023';
    END IF;
    SELECT r.organization_id INTO v_target_org
      FROM public.tabular_import_runs r
      JOIN public.tasks t ON t.id = r.task_id AND t.resource_id = r.id
     WHERE r.id = v_target_run_id
       AND r.task_id = t.id
       AND r.organization_id = t.organization_id
       AND (
         (r.status = 'queued' AND t.status IN ('open', 'queued')
          AND (r.queue_lease_expires_at IS NULL OR r.queue_lease_expires_at <= now()))
         OR (r.status = 'processing' AND (
           (t.status IN ('open', 'queued') AND r.queue_lease_expires_at IS NULL)
           OR (t.status IN ('open', 'queued', 'in_progress')
               AND r.queue_lease_expires_at IS NOT NULL
               AND r.queue_lease_expires_at <= now())
         ))
       );
    IF v_target_org IS NULL THEN
      RETURN;
    END IF;
  END IF;

  IF p_queue_name = 'outbound_calls' THEN
    PERFORM public.resolve_edge_dispatch_enabled_v1();
    IF v_scope_to_caller AND v_caller_org IS NULL THEN RETURN; END IF;
    v_target_org := v_caller_org;
    FOR v_placeholder_id IN
      SELECT q.id FROM public.outbound_calls q
       WHERE q.status = 'pending' AND q.scheduled_at <= now()
         AND q.renderer_credential_ref IS NULL
         AND q.organization_id IS NOT NULL
         AND (q.lease_expires_at IS NULL OR q.lease_expires_at <= now())
         AND (NOT v_scope_to_caller OR public.outbound_job_matches_organization_v1(q.id, v_caller_org))
         AND public.outbound_placeholder_url_v1(q.url)
         AND NOT COALESCE(q.context ? 'async_request_id', FALSE)
       ORDER BY q.priority DESC, q.scheduled_at, q.id
       LIMIT v_limit FOR UPDATE SKIP LOCKED
    LOOP
      PERFORM public.mark_outbound_url_invalid_v1(v_placeholder_id, 'outbound_worker');
    END LOOP;
  END IF;

  INSERT INTO public.async_queue_fairness_state (organization_id, queue_name)
  SELECT c.organization_id, p_queue_name
  FROM public.async_queue_claimable_organizations_v1(p_queue_name) c
  WHERE public.async_queue_policy_v1(c.organization_id, p_queue_name) IS NOT NULL
    AND (v_target_org IS NULL OR c.organization_id = v_target_org)
  ON CONFLICT (organization_id, queue_name) DO NOTHING;

  WHILE v_i < v_limit LOOP
    v_org := NULL;
    SELECT s.organization_id INTO v_org
    FROM public.async_queue_fairness_state s
    WHERE s.queue_name = p_queue_name
      AND NOT (s.organization_id = ANY(v_skipped_orgs))
      AND EXISTS (
        SELECT 1 FROM public.async_queue_claimable_organizations_v1(p_queue_name) c
        WHERE c.organization_id = s.organization_id
          AND (v_target_org IS NULL OR c.organization_id = v_target_org)
      )
      AND public.async_queue_policy_v1(s.organization_id, p_queue_name) IS NOT NULL
      AND public.async_queue_active_count_v1(p_queue_name, s.organization_id) <
          (public.async_queue_policy_v1(s.organization_id, p_queue_name)->>'max_concurrency')::INTEGER
      AND (CASE WHEN now() >= s.window_started_at + make_interval(secs =>
          (public.async_queue_policy_v1(s.organization_id, p_queue_name)->>'window_seconds')::INTEGER)
        THEN 0 ELSE s.tokens_used END) <
          (public.async_queue_policy_v1(s.organization_id, p_queue_name)->>'tokens')::INTEGER
    ORDER BY s.virtual_finish, s.last_claimed_at NULLS FIRST, s.organization_id
    FOR UPDATE SKIP LOCKED LIMIT 1;
    IF v_org IS NULL THEN EXIT; END IF;

    SELECT * INTO v_state FROM public.async_queue_fairness_state
     WHERE organization_id = v_org AND queue_name = p_queue_name FOR UPDATE;
    v_policy := public.async_queue_policy_v1(v_org, p_queue_name);
    IF v_policy IS NULL THEN
      v_skipped_orgs := array_append(v_skipped_orgs, v_org);
      CONTINUE;
    END IF;
    v_token_limit := (v_policy->>'tokens')::INTEGER;
    v_window := (v_policy->>'window_seconds')::INTEGER;
    v_weight := (v_policy->>'weight')::NUMERIC;
    IF now() >= v_state.window_started_at + make_interval(secs => v_window) THEN
      UPDATE public.async_queue_fairness_state SET window_started_at = now(), tokens_used = 0, updated_at = now()
       WHERE organization_id = v_org AND queue_name = p_queue_name;
      v_state.tokens_used := 0;
    END IF;
    IF v_state.tokens_used >= v_token_limit
       OR public.async_queue_active_count_v1(p_queue_name, v_org) >= (v_policy->>'max_concurrency')::INTEGER THEN
      v_skipped_orgs := array_append(v_skipped_orgs, v_org);
      CONTINUE;
    END IF;

    v_claimed := FALSE;
    IF p_queue_name = 'outbound_calls' THEN
      WITH picked AS (
        SELECT oc.id FROM public.outbound_calls oc
         WHERE oc.organization_id = v_org AND oc.status = 'pending' AND oc.scheduled_at <= now()
           AND oc.renderer_credential_ref IS NULL
           AND (NOT v_scope_to_caller OR public.outbound_job_matches_organization_v1(oc.id, v_caller_org))
           AND EXISTS (
             SELECT 1 FROM (
               SELECT o.id AS organization_id FROM public.organizations o
                WHERE oc.target_type = 'organization' AND o.id = oc.target_id
               UNION ALL
               SELECT p.organization_id FROM public.providers p
                WHERE oc.target_type = 'provider' AND p.id = oc.target_id
               UNION ALL
               SELECT c.organization_id FROM public.clients c
                WHERE oc.target_type = 'client' AND c.id = oc.target_id
               UNION ALL
               SELECT r.organization_id FROM public.recipients r
                WHERE oc.target_type = 'recipient' AND r.id = oc.target_id
             ) resolved
             WHERE resolved.organization_id = oc.organization_id
           )
           AND (oc.shipment_id IS NULL OR EXISTS (
             SELECT 1 FROM public.shipments s
             WHERE s.id = oc.shipment_id
               AND s.organization_id = oc.organization_id
           ))
           AND (public.outbound_placeholder_url_v1(oc.url) IS NOT TRUE OR oc.context ? 'async_request_id')
           AND (oc.lease_expires_at IS NULL OR oc.lease_expires_at <= now())
         ORDER BY oc.priority DESC, oc.scheduled_at, oc.id FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE public.outbound_calls q SET lease_expires_at = now() + interval '30 seconds',
        queue_lease_token = gen_random_uuid(), queue_claimed_by = NULLIF(btrim(p_worker_id), '')
       FROM picked WHERE q.id = picked.id
       RETURNING jsonb_build_object('queue_name', p_queue_name, 'organization_id', q.organization_id,
         'job_id', q.id, 'lease_token', q.queue_lease_token, 'call_type', q.call_type,
         'target_type', q.target_type, 'target_id', q.target_id, 'method', q.method,
         'url', q.url, 'headers', q.headers, 'body', q.body, 'priority', q.priority,
         'retry_count', q.retry_count, 'max_retries', q.max_retries, 'correlation_id', q.correlation_id,
         'shipment_id', q.shipment_id, 'context', q.context) INTO v_payload;
      v_claimed := v_payload IS NOT NULL;
    ELSIF p_queue_name = 'webhook_inbox' THEN
      WITH picked AS (
        SELECT wi.id FROM public.webhook_inbox wi
         WHERE wi.organization_id = v_org AND wi.processing_status = 'pending'
           AND EXISTS (
             SELECT 1 FROM public.webhook_sources ws
             WHERE ws.id = wi.webhook_source_id AND ws.organization_id = wi.organization_id
           )
           AND (wi.queue_lease_expires_at IS NULL OR wi.queue_lease_expires_at <= now())
         ORDER BY wi.created_at, wi.id FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE public.webhook_inbox q SET queue_lease_expires_at = now() + interval '30 seconds',
        queue_lease_token = gen_random_uuid(), queue_claimed_by = NULLIF(btrim(p_worker_id), '')
       FROM picked WHERE q.id = picked.id
       RETURNING jsonb_build_object('queue_name', p_queue_name, 'organization_id', q.organization_id,
         'webhook_id', q.id, 'lease_token', q.queue_lease_token, 'webhook_source_id', q.webhook_source_id,
         'processing_status', q.processing_status, 'correlation_id', q.correlation_id) INTO v_payload;
      v_claimed := v_payload IS NOT NULL;
    ELSE
      v_import_task_id := NULL;
      v_import_run_id := NULL;
      SELECT r.id, t.id
        INTO v_import_run_id, v_import_task_id
        FROM public.tabular_import_runs r
        JOIN public.tasks t ON t.id = r.task_id AND t.resource_id = r.id
        JOIN public.task_types tt ON tt.id = t.task_type_id
       WHERE r.organization_id = v_org AND t.organization_id = v_org
         AND tt.key = 'tabular_import.process' AND t.resource_type = 'tabular_import_run'
         AND r.task_id = t.id
         AND (
           (r.status = 'queued' AND t.status IN ('open', 'queued')
            AND (r.queue_lease_expires_at IS NULL OR r.queue_lease_expires_at <= now()))
           OR (r.status = 'processing' AND (
             (t.status IN ('open', 'queued') AND r.queue_lease_expires_at IS NULL)
             OR (t.status IN ('open', 'queued', 'in_progress')
                 AND r.queue_lease_expires_at IS NOT NULL
                 AND r.queue_lease_expires_at <= now())
           ))
         )
         AND (v_target_run_id IS NULL OR r.id = v_target_run_id)
       ORDER BY t.priority DESC, t.created_at, r.id
       FOR UPDATE OF r, t SKIP LOCKED
       LIMIT 1;

      IF v_import_task_id IS NOT NULL THEN
        v_import_transition := public.tabular_import_transition_task_system_v1(
          v_import_task_id,
          'in_progress',
          'tabular_import_claimed',
          jsonb_strip_nulls(jsonb_build_object('worker_id', NULLIF(btrim(p_worker_id), ''))),
          'tabular_import_worker'
        );
        UPDATE public.tabular_import_runs r
           SET queue_lease_expires_at = now() + interval '30 seconds',
               queue_lease_token = gen_random_uuid(),
               queue_claimed_by = NULLIF(btrim(p_worker_id), ''),
               status = 'processing',
               started_at = COALESCE(started_at, now()),
               updated_at = now()
         WHERE r.id = v_import_run_id;
        SELECT jsonb_build_object('queue_name', p_queue_name, 'organization_id', r.organization_id,
                 'run_id', r.id, 'task_id', r.task_id, 'lease_token', r.queue_lease_token,
                 'resource_key', r.resource_key, 'write_mode', r.write_mode, 'summary', COALESCE(r.summary, '{}'::jsonb),
                 'queue_key', t.queue_key, 'worker_id', r.queue_claimed_by)
          INTO v_payload
          FROM public.tabular_import_runs r JOIN public.tasks t ON t.id = r.task_id
         WHERE r.id = v_import_run_id;
        v_claimed := v_payload IS NOT NULL;
      ELSE
        v_claimed := FALSE;
      END IF;
    END IF;

    IF v_claimed THEN
      UPDATE public.async_queue_fairness_state
         SET virtual_finish = virtual_finish + (1 / v_weight),
             tokens_used = CASE WHEN now() >= window_started_at + make_interval(secs => v_window) THEN 1 ELSE tokens_used + 1 END,
             last_claimed_at = now(), updated_at = now()
       WHERE organization_id = v_org AND queue_name = p_queue_name;
      RETURN NEXT v_payload;
      v_i := v_i + 1;
    ELSE
      v_skipped_orgs := array_append(v_skipped_orgs, v_org);
      CONTINUE;
    END IF;
  END LOOP;
END;
$function$;

COMMENT ON FUNCTION public.claim_fair_tenant_queue_v1(TEXT, INTEGER, TEXT) IS
  'Service-only weighted fair tenant scheduler for outbound_calls, webhook_inbox, and tabular_import. Missing policy, tenant scope, budget, or concurrency cap is fail-closed.';
REVOKE ALL ON FUNCTION public.claim_fair_tenant_queue_v1(TEXT, INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_fair_tenant_queue_v1(TEXT, INTEGER, TEXT) TO service_role;

-- Targeted workers use the same fair scheduler while constraining selection to
-- the requested queued run. The transaction-local setting is typed at this
-- boundary and is consumed only by the worker-only three-argument claimant.
CREATE OR REPLACE FUNCTION public.claim_fair_tenant_queue_v1(
  p_queue_name TEXT,
  p_batch_size INTEGER,
  p_worker_id TEXT,
  p_target_run_id UUID
)
RETURNS SETOF JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_previous_target TEXT := current_setting('ops.fair_target_run_id', TRUE);
BEGIN
  IF p_target_run_id IS NULL THEN
    RETURN QUERY SELECT *
      FROM public.claim_fair_tenant_queue_v1(p_queue_name, p_batch_size, p_worker_id);
    RETURN;
  END IF;
  PERFORM set_config('ops.fair_target_run_id', p_target_run_id::TEXT, TRUE);
  BEGIN
    RETURN QUERY SELECT *
      FROM public.claim_fair_tenant_queue_v1(p_queue_name, p_batch_size, p_worker_id);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('ops.fair_target_run_id', COALESCE(v_previous_target, ''), TRUE);
    RAISE;
  END;
  PERFORM set_config('ops.fair_target_run_id', COALESCE(v_previous_target, ''), TRUE);
END;
$function$;

REVOKE ALL ON FUNCTION public.claim_fair_tenant_queue_v1(TEXT, INTEGER, TEXT, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_fair_tenant_queue_v1(TEXT, INTEGER, TEXT, UUID) TO service_role;

-- Preserve existing worker contracts while routing outbound claims through the
-- fair scheduler. The wrapper keeps its historical row shape.
CREATE OR REPLACE FUNCTION public.claim_pending_jobs(p_batch_size INT)
RETURNS TABLE (job_id UUID, call_type TEXT, target_type TEXT, target_id UUID, method TEXT, url TEXT,
  headers JSONB, body JSONB, priority INT, retry_count INT, max_retries INT, correlation_id UUID,
  shipment_id UUID, context JSONB)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_row JSONB;
BEGIN
  FOR v_row IN SELECT * FROM public.claim_fair_tenant_queue_v1('outbound_calls', p_batch_size, NULL) LOOP
    job_id := (v_row->>'job_id')::UUID; call_type := v_row->>'call_type'; target_type := v_row->>'target_type';
    target_id := (v_row->>'target_id')::UUID; method := v_row->>'method'; url := v_row->>'url';
    headers := v_row->'headers'; body := v_row->'body'; priority := (v_row->>'priority')::INT;
    retry_count := (v_row->>'retry_count')::INT; max_retries := (v_row->>'max_retries')::INT;
    correlation_id := NULLIF(v_row->>'correlation_id', '')::UUID; shipment_id := NULLIF(v_row->>'shipment_id', '')::UUID;
    context := v_row->'context'; RETURN NEXT;
  END LOOP;
END;
$function$;

REVOKE ALL ON FUNCTION public.claim_pending_jobs(INT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_pending_jobs(INT) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_next_tabular_import_task_v1(p_worker_id TEXT DEFAULT NULL)
RETURNS JSONB LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT q FROM public.claim_fair_tenant_queue_v1('tabular_import', 1, p_worker_id) q LIMIT 1;
$function$;
REVOKE ALL ON FUNCTION public.claim_next_tabular_import_task_v1(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_next_tabular_import_task_v1(TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_tabular_import_task_v1(p_run_id UUID, p_worker_id TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_claim JSONB;
BEGIN
  IF p_run_id IS NULL THEN
    RAISE EXCEPTION 'A run ID is required' USING ERRCODE = '22004';
  END IF;
  SELECT q INTO v_claim
    FROM public.claim_fair_tenant_queue_v1('tabular_import', 1, p_worker_id, p_run_id) q
   LIMIT 1;
  RETURN v_claim;
END;
$function$;

REVOKE ALL ON FUNCTION public.claim_tabular_import_task_v1(UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_tabular_import_task_v1(UUID, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_next_webhook_inbox_v1(p_worker_id TEXT DEFAULT NULL)
RETURNS JSONB LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT q FROM public.claim_fair_tenant_queue_v1('webhook_inbox', 1, p_worker_id) q LIMIT 1;
$function$;
REVOKE ALL ON FUNCTION public.claim_next_webhook_inbox_v1(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_next_webhook_inbox_v1(TEXT) TO service_role;

SELECT pg_advisory_unlock(hashtext('20261230150018_ops04_fair_tenant_queue_claims_v1'));
COMMIT;
