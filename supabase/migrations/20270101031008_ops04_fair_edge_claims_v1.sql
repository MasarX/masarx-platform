-- OPS-04: admission and transport share one outbound tenant turn.
-- SQL and its Edge handoff are one admission even across a window rollover.
-- Spend the reservation once on transfer. A retry needs a fresh admission.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT pg_advisory_xact_lock(hashtext('20270101031008_ops04_fair_edge_claims_v1'));

-- PL/pgSQL defers resolution until the first claim. Reject a partial rollout
-- before replacing either live transport entrypoint.
SELECT 'public.outbound_queue_renderer_organization_v1(public.outbound_calls)'::regprocedure,
       'public.system_work_try_lock_v1(text,uuid)'::regprocedure,
       'public.system_work_capacity_v1(text,uuid,integer,integer)'::regprocedure,
       'public.system_work_charge_v1(text,uuid,integer)'::regprocedure;

ALTER TABLE public.outbound_calls ADD COLUMN IF NOT EXISTS queue_budget_window_started_at timestamptz;
CREATE INDEX IF NOT EXISTS outbound_calls_edge_due_by_tenant_idx
  ON public.outbound_calls (organization_id, priority DESC, scheduled_at, id)
  WHERE status IN ('pending_edge', 'failed') AND (status <> 'failed' OR retry_count < max_retries);
CREATE INDEX IF NOT EXISTS outbound_calls_active_lease_by_tenant_idx
  ON public.outbound_calls (organization_id, lease_expires_at)
  WHERE status IN ('pending', 'in_progress_edge') AND lease_expires_at IS NOT NULL;

-- Count workflow reservations even after ACK changes the inbox status.
-- reconcile-function: 20261231192008_webhook_workflow_fairness_v1.sql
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
     WHERE organization_id = p_organization_id AND status IN ('pending', 'in_progress_edge')
       AND lease_expires_at > now();
  ELSIF p_queue_name = 'webhook_inbox' THEN
    SELECT count(*) INTO v_count FROM public.webhook_inbox
     WHERE organization_id = p_organization_id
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

-- Called only while the scheduler owns the tenant state row. No spec, secret
-- or payload crosses the Edge claim boundary. A blocked head is never retried
-- during this invocation, so a contended tenant cannot stall the next tenant.
CREATE OR REPLACE FUNCTION public.lease_outbound_edge_turn_v1(
  p_org uuid, p_job_id uuid, p_window timestamptz, p_has_tokens boolean
)
RETURNS TABLE (job_id uuid, lease_token uuid, prepaid boolean)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_candidate record;
  v_effective_context jsonb;
  v_failover_candidate jsonb;
  v_optout jsonb;
  v_recipients uuid[];
BEGIN
  SELECT oc.id, oc.call_type, oc.url, oc.renderer_credential_ref, oc.shipment_id,
         oc.status = 'pending_edge' AND oc.queue_lease_token IS NOT NULL
           AND oc.queue_budget_window_started_at <= p_window AS paid
    INTO v_candidate
    FROM public.outbound_calls oc
   WHERE oc.organization_id = p_org
     AND (p_job_id IS NULL OR oc.id = p_job_id)
     AND oc.status IN ('pending_edge', 'failed')
     AND (oc.status <> 'failed' OR oc.retry_count < oc.max_retries)
     AND oc.scheduled_at <= now()
     AND (oc.lease_expires_at IS NULL OR oc.lease_expires_at < now())
     AND (p_has_tokens OR (oc.status = 'pending_edge' AND oc.queue_lease_token IS NOT NULL
          AND oc.queue_budget_window_started_at <= p_window))
     -- Match the materialization guard before locking. A partial renderer
     -- binding must never fall through to ordinary provider resolution.
     AND CASE WHEN oc.renderer_request_id IS NOT NULL OR oc.renderer_credential_ref IS NOT NULL THEN
           public.outbound_queue_renderer_organization_v1(oc) = oc.organization_id
         ELSE
           public.async_queue_outbound_scope_valid_v1(oc.organization_id, oc.target_type,
             oc.target_id, oc.shipment_id, oc.workflow_run_step_id)
           -- Preserve the workflow pause boundary without resolving a
           -- historical shipment UUID outside its tenant.
           AND COALESCE(public.outbound_call_organization_v1(oc.workflow_run_step_id, NULL),
                        p_org::text) = p_org::text
         END
   ORDER BY oc.priority DESC, oc.scheduled_at, oc.id
   LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;

  -- A targeted caller settles invalid URLs in get_claimed_edge_job_call_spec_v1.
  -- Raising "not claimable" here would roll back that terminal result.
  IF p_job_id IS NULL AND public.outbound_placeholder_url_v1(v_candidate.url) THEN
    PERFORM public.mark_outbound_url_invalid_v1(v_candidate.id, 'claim_pending_edge_job_ids_v1');
    RETURN;
  END IF;

  IF v_candidate.call_type = 'provider_api' AND v_candidate.renderer_credential_ref IS NULL THEN
    v_failover_candidate := public.resolve_outbound_failover_candidate_v1(
      v_candidate.id, 'claim_pending_edge_jobs', NULL, NULL);
    IF COALESCE((v_failover_candidate->>'applied')::boolean, false) THEN
      PERFORM public.apply_outbound_call_failover_v1(
        v_candidate.id, v_failover_candidate, 'claim_pending_edge_jobs', NULL);
    END IF;
  END IF;

  SELECT COALESCE(oc.context, '{}'::jsonb) INTO STRICT v_effective_context
    FROM public.outbound_calls oc WHERE oc.id = v_candidate.id AND oc.organization_id = p_org;
  -- The legacy opt-out fallback looks up a shipment by ID alone. Supply
  -- the tenant's recipient explicitly so old duplicate IDs cannot cross it.
  IF v_candidate.call_type = 'comms_whatsapp' AND v_candidate.shipment_id IS NOT NULL
     AND public.mapping_studio_try_uuid_v1(v_effective_context->>'recipient_id') IS NULL THEN
    SELECT array_agg(DISTINCT s.recipient_id) INTO v_recipients FROM public.shipments s
     WHERE s.id = v_candidate.shipment_id AND s.organization_id = p_org;
    IF cardinality(v_recipients) IS DISTINCT FROM 1 THEN RETURN; END IF;
    v_effective_context := v_effective_context || jsonb_build_object('recipient_id', v_recipients[1]);
  END IF;
  v_optout := public.should_skip_outbound_call_for_opt_out(
    v_candidate.call_type, CASE WHEN v_recipients IS NULL THEN v_candidate.shipment_id END,
    v_effective_context);
  IF COALESCE((v_optout->>'skip')::boolean, false) THEN
    UPDATE public.outbound_calls
       SET status = 'skipped', error_message = COALESCE(v_optout->>'reason', 'skipped'),
           completed_at = now(), lease_expires_at = NULL, edge_lease_token = NULL,
           queue_lease_token = NULL, queue_budget_window_started_at = NULL, queue_claimed_by = NULL
     WHERE id = v_candidate.id;
    PERFORM public.log_decision(
      p_organization_id := p_org,
      p_decision_category := 'outbound_call',
      p_resource_type := 'outbound_call',
      p_resource_id := v_candidate.id,
      p_decision_point := 'opt_out_enforcement',
      p_decision_outcome := 'skipped',
      p_performed_by_system := 'claim_pending_edge_job_ids_v1',
      p_correlation_id := NULL,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'reason', v_optout->>'reason', 'recipient_id', v_optout->>'recipient_id',
        'channel', v_optout->>'channel')),
      p_decision_reason := 'Outbound call suppressed by opt-out policy.');
    RETURN;
  END IF;

  UPDATE public.outbound_calls oc
     SET status = 'in_progress_edge', lease_expires_at = now() + interval '12 minutes',
         edge_lease_token = gen_random_uuid(), queue_lease_token = NULL,
         queue_claimed_by = NULL, queue_budget_window_started_at = NULL
   WHERE oc.id = v_candidate.id AND oc.organization_id = p_org
   RETURNING oc.id, oc.edge_lease_token INTO STRICT job_id, lease_token;
  prepaid := COALESCE(v_candidate.paid, false);
  RETURN NEXT;
END;
$function$;
REVOKE ALL ON FUNCTION public.lease_outbound_edge_turn_v1(uuid, uuid, timestamptz, boolean)
  FROM PUBLIC, anon, authenticated, service_role, edge_api_caller_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.lease_outbound_edge_turn_v1(uuid, uuid, timestamptz, boolean) TO postgres;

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
  -- outbound_edge is a transport selector only. Both paths MUST use the
  -- outbound_calls state key, row lock, policy and accounting below.
  v_edge boolean := p_queue_name IS NOT DISTINCT FROM 'outbound_edge';
  v_edge_job uuid;
  v_paused text[];
  v_candidates uuid[];
  v_ranked uuid[];
  v_turn integer := 0;
  v_prepaid boolean := false;
  v_system_key text;
  v_active integer;
  v_capacity integer := 1;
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
  IF v_edge THEN
    p_queue_name := 'outbound_calls';
    v_limit := 1;
    -- The Edge worker supplies the requested job UUID, or NULL for the next job.
    v_edge_job := p_worker_id::uuid;
    IF v_scope_to_caller THEN RETURN; END IF;
  END IF;
  v_system_key := CASE p_queue_name
    WHEN 'outbound_calls' THEN 'messages_and_calls'
    WHEN 'webhook_inbox' THEN 'events_received'
  END;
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

  IF v_edge THEN
    v_paused := public.paused_organization_ids_v1();
    SELECT array_agg(DISTINCT oc.organization_id) INTO v_candidates
      FROM public.outbound_calls oc JOIN public.organizations o ON o.id = oc.organization_id
     WHERE oc.status IN ('pending_edge', 'failed')
       AND (v_edge_job IS NULL OR oc.id = v_edge_job)
       AND (oc.status <> 'failed' OR oc.retry_count < oc.max_retries)
       AND oc.scheduled_at <= now()
       AND (oc.lease_expires_at IS NULL OR oc.lease_expires_at < now())
       AND (v_paused IS NULL OR oc.organization_id::text = ANY(v_paused) IS NOT TRUE);
  ELSIF p_queue_name = 'outbound_calls' THEN
    PERFORM public.resolve_edge_dispatch_enabled_v1();
    IF v_scope_to_caller AND v_caller_org IS NULL THEN RETURN; END IF;
    v_target_org := v_caller_org;
    FOR v_placeholder_id IN
      SELECT q.id FROM public.outbound_calls q
       WHERE q.status = 'pending' AND q.scheduled_at <= now()
         AND q.renderer_request_id IS NULL AND q.renderer_credential_ref IS NULL
         AND q.organization_id IS NOT NULL
         AND (q.lease_expires_at IS NULL OR q.lease_expires_at <= now())
         AND (NOT v_scope_to_caller OR (q.organization_id = v_caller_org
              AND public.outbound_job_matches_organization_v1(q.id, v_caller_org)))
         AND public.async_queue_outbound_scope_valid_v1(q.organization_id, q.target_type, q.target_id,
              q.shipment_id, q.workflow_run_step_id)
         AND public.outbound_placeholder_url_v1(q.url)
         AND NOT COALESCE(q.context ? 'async_request_id', FALSE)
       ORDER BY q.priority DESC, q.scheduled_at, q.id
       LIMIT v_limit FOR UPDATE SKIP LOCKED
    LOOP
      PERFORM public.mark_outbound_url_invalid_v1(v_placeholder_id, 'outbound_worker');
    END LOOP;
  END IF;

  IF v_system_key IS NULL THEN
    INSERT INTO public.async_queue_fairness_state (organization_id, queue_name)
    SELECT c.organization_id, p_queue_name
    FROM public.async_queue_claimable_organizations_v1(p_queue_name) c
    WHERE public.async_queue_policy_v1(c.organization_id, p_queue_name) IS NOT NULL
      AND (v_target_org IS NULL OR c.organization_id = v_target_org)
    ON CONFLICT (organization_id, queue_name) DO NOTHING;
  ELSIF NOT v_edge THEN
    SELECT array_agg(c.organization_id) INTO v_candidates
      FROM public.async_queue_claimable_organizations_v1(p_queue_name) c
     WHERE v_target_org IS NULL OR c.organization_id = v_target_org;
  END IF;

  WHILE v_i < v_limit LOOP
    v_org := NULL;
    IF v_system_key IS NOT NULL THEN
      -- Rank once per successful turn. A full, locked or empty tenant
      -- advances the cursor without rescanning or sorting the backlog.
      IF v_turn = 0 THEN
        SELECT array_agg(c.organization_id ORDER BY COALESCE(s.virtual_finish, 0),
                         s.last_claimed_at NULLS FIRST, c.organization_id) INTO v_ranked
          FROM unnest(v_candidates) c(organization_id)
          LEFT JOIN public.async_queue_fairness_state s
            ON s.organization_id = c.organization_id AND s.queue_name = p_queue_name
         WHERE NOT (c.organization_id = ANY(v_skipped_orgs));
      END IF;
      v_turn := v_turn + 1;
      v_org := v_ranked[v_turn];
      EXIT WHEN v_org IS NULL;
      IF public.system_work_try_lock_v1(v_system_key, v_org) IS NOT TRUE THEN
        v_skipped_orgs := array_append(v_skipped_orgs, v_org);
        CONTINUE;
      END IF;

      SELECT * INTO v_state FROM public.async_queue_fairness_state s
       WHERE s.organization_id = v_org AND s.queue_name = p_queue_name
       FOR UPDATE SKIP LOCKED;
      IF NOT FOUND THEN
        -- A bulk ON CONFLICT can wait on an uncommitted first claim. Only
        -- the worker winning the cold-start lock may create this state row.
        IF EXISTS (SELECT FROM public.async_queue_fairness_state s
                   WHERE s.organization_id = v_org AND s.queue_name = p_queue_name)
           OR NOT pg_try_advisory_xact_lock(hashtextextended(p_queue_name || ':' || v_org::text, 0))
        THEN CONTINUE; END IF;
        INSERT INTO public.async_queue_fairness_state (organization_id, queue_name)
        VALUES (v_org, p_queue_name)
        ON CONFLICT (organization_id, queue_name) DO NOTHING RETURNING * INTO v_state;
        IF NOT FOUND THEN CONTINUE; END IF;
      END IF;
    ELSE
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
    END IF;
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
       WHERE organization_id = v_org AND queue_name = p_queue_name RETURNING * INTO STRICT v_state;
    END IF;
    -- Count in a fresh statement after taking both tenant locks. Only live
    -- leases occupy slots. A waiting handoff retains a debit, never a slot.
    SELECT public.async_queue_active_count_v1(p_queue_name, v_org) INTO v_active;
    IF v_system_key IS NOT NULL THEN
      v_capacity := public.system_work_capacity_v1(v_system_key, v_org, v_active, 1);
    END IF;
    IF v_active >= (v_policy->>'max_concurrency')::integer
       OR v_capacity IS NULL
       OR (NOT v_edge AND (v_state.tokens_used >= v_token_limit OR v_capacity < 1))
       -- A prepaid transfer may use the last paid token, but never exceed
       -- the live system concurrency ceiling when minute capacity is zero.
       OR (v_edge AND v_capacity = 0 AND v_active >=
           (public.system_work_resolve_policy_v1(v_system_key, v_org)).max_inflight) THEN
      v_skipped_orgs := array_append(v_skipped_orgs, v_org);
      CONTINUE;
    END IF;

    v_claimed := FALSE;
    IF v_edge THEN
      SELECT jsonb_build_object('job_id', l.job_id, 'lease_token', l.lease_token), l.prepaid
        INTO v_payload, v_prepaid
        FROM public.lease_outbound_edge_turn_v1(v_org, v_edge_job, v_state.window_started_at,
          v_capacity = 1 AND v_state.tokens_used < v_token_limit) l;
      v_claimed := FOUND;
    ELSIF p_queue_name = 'outbound_calls' THEN
      WITH picked AS (
        SELECT oc.id FROM public.outbound_calls oc
         WHERE oc.organization_id = v_org AND oc.status = 'pending' AND oc.scheduled_at <= now()
           AND oc.renderer_request_id IS NULL AND oc.renderer_credential_ref IS NULL
           AND (NOT v_scope_to_caller OR public.outbound_job_matches_organization_v1(oc.id, v_caller_org))
           AND public.async_queue_outbound_scope_valid_v1(oc.organization_id, oc.target_type, oc.target_id,
                 oc.shipment_id, oc.workflow_run_step_id)
           AND (public.outbound_placeholder_url_v1(oc.url) IS NOT TRUE OR oc.context ? 'async_request_id')
           AND (oc.lease_expires_at IS NULL OR oc.lease_expires_at <= now())
         ORDER BY oc.priority DESC, oc.scheduled_at, oc.id FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE public.outbound_calls q SET lease_expires_at = now() + interval '30 seconds',
        queue_budget_window_started_at = v_state.window_started_at,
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
      IF v_edge AND v_prepaid THEN
        RETURN NEXT v_payload;
        RETURN;
      END IF;
      IF v_system_key IS NOT NULL THEN
        PERFORM public.system_work_charge_v1(v_system_key, v_org, 1);
      END IF;
      UPDATE public.async_queue_fairness_state
         SET virtual_finish = virtual_finish + (1 / v_weight),
             tokens_used = CASE WHEN now() >= window_started_at + make_interval(secs => v_window) THEN 1 ELSE tokens_used + 1 END,
             last_claimed_at = now(), updated_at = now()
       WHERE organization_id = v_org AND queue_name = p_queue_name;
      RETURN NEXT v_payload;
      v_i := v_i + 1;
      v_turn := 0;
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

CREATE OR REPLACE FUNCTION public.claim_pending_edge_job_ids_v1(p_batch integer DEFAULT 1)
RETURNS TABLE(job_id uuid, lease_token uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF COALESCE(p_batch, 1) < 1 THEN RETURN; END IF;
  RETURN QUERY
    SELECT (j->>'job_id')::uuid, (j->>'lease_token')::uuid
      FROM public.claim_fair_tenant_queue_v1('outbound_edge', 1, NULL) j;
END;
$function$;
REVOKE ALL ON FUNCTION public.claim_pending_edge_job_ids_v1(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_pending_edge_job_ids_v1(integer) TO service_role, edge_api_caller_role;

CREATE OR REPLACE FUNCTION public.claim_edge_job_by_id_v1(p_job_id uuid)
RETURNS TABLE(job_id uuid, lease_token uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF p_job_id IS NOT NULL THEN
    SELECT (j->>'job_id')::uuid, (j->>'lease_token')::uuid INTO job_id, lease_token
      FROM public.claim_fair_tenant_queue_v1('outbound_edge', 1, p_job_id::text) j;
  END IF;
  IF job_id IS DISTINCT FROM p_job_id OR lease_token IS NULL THEN
    RAISE EXCEPTION 'claim_edge_job_by_id_v1: outbound call % is not claimable', p_job_id;
  END IF;
  RETURN NEXT;
END;
$function$;
REVOKE ALL ON FUNCTION public.claim_edge_job_by_id_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_edge_job_by_id_v1(uuid) TO service_role, edge_api_caller_role;

COMMIT;
