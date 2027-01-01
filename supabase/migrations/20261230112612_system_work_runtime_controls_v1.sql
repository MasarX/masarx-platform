-- SYS-07. Source marker: 'migration:20261230112612_system_work_runtime_controls_v1.sql'
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.system_work_queue_items
  ADD COLUMN source_kind TEXT NOT NULL CHECK (
    source_kind IN ('domain_event', 'webhook_inbox', 'outbound_call', 'label_job', 'workflow_trigger_fire')
  ),
  ADD COLUMN source_id UUID NOT NULL;
CREATE UNIQUE INDEX system_work_queue_items_source_uidx
  ON public.system_work_queue_items (organization_id, source_kind, source_id);

-- The handle is a stable identifier, never an authorization token. Neither reads nor
-- completions need to maintain a second copy of queue state.
CREATE FUNCTION public.system_work_live_queue_v1(p_org uuid, p_kind text DEFAULT NULL, p_id uuid DEFAULT NULL)
RETURNS TABLE (id uuid, organization_id uuid, queue_key text, worker_name text, status text,
  reason_code text, attempts integer, created_at timestamptz, updated_at timestamptz, source_kind text, source_id uuid)
LANGUAGE sql STABLE SET search_path TO public, pg_temp AS $function$
  WITH work(org, queue, worker, state, failure, tries, created, changed, kind, source) AS (
    SELECT e.organization_id, 'requests', 'domain_events_worker',
      CASE e.status WHEN 'pending' THEN 'queued' WHEN 'processing' THEN 'running' ELSE 'failed' END,
      'domain_event_failed', e.retry_count, e.created_at, e.updated_at, 'domain_event', e.id
    FROM public.domain_events e
    WHERE e.status IN ('pending','processing','failed')
      AND (p_org IS NULL OR e.organization_id = p_org) AND (p_id IS NULL OR e.id = p_id)
    UNION ALL
    SELECT s.organization_id, 'events_received', 'webhook_processor_worker',
      CASE w.processing_status WHEN 'pending' THEN 'queued' WHEN 'processing' THEN 'running'
        WHEN 'dead_letter' THEN 'dlq' ELSE 'failed' END,
      CASE WHEN w.processing_status = 'dead_letter' THEN 'webhook_dead_letter' ELSE 'webhook_failed' END,
      w.retry_count, w.created_at, w.processed_at, 'webhook_inbox', w.id
    FROM public.webhook_inbox w JOIN public.webhook_sources s ON s.id = w.webhook_source_id
    WHERE w.processing_status IN ('pending','processing','failed','dead_letter')
      AND (w.organization_id IS NULL OR w.organization_id = s.organization_id)
      AND (p_org IS NULL OR s.organization_id = p_org) AND (p_id IS NULL OR w.id = p_id)
    UNION ALL
    SELECT o.organization_id, 'messages_and_calls', 'outbound_worker',
      CASE WHEN c.status = 'permanently_failed' OR (c.status = 'failed' AND c.retry_count >= c.max_retries)
        THEN 'dlq' WHEN c.status IN ('in_progress','in_progress_edge') THEN 'running' ELSE 'queued' END,
      'outbound_failed', c.retry_count, c.created_at, c.completed_at, 'outbound_call', c.id
    FROM public.outbound_calls c JOIN public.outbound_call_owner_v1 o ON o.id = c.id
    WHERE c.status IN ('pending','pending_edge','in_progress','in_progress_edge','failed','permanently_failed')
      AND (p_org IS NULL OR o.organization_id = p_org) AND (p_id IS NULL OR c.id = p_id)
      AND NOT EXISTS (SELECT 1 FROM public.outbound_calls n
        WHERE n.shipment_id = c.shipment_id AND n.context->>'resend_of' = c.id::text
          AND EXISTS (SELECT FROM public.outbound_call_owner_v1 replacement WHERE replacement.id = n.id AND replacement.organization_id = o.organization_id))
    UNION ALL
    SELECT j.organization_id, 'labels', 'label_job_renderer',
      CASE j.status WHEN 'pending' THEN 'queued' WHEN 'in_progress' THEN 'running' ELSE 'failed' END,
      'label_job_failed', j.attempts, j.created_at, j.updated_at, 'label_job', j.id
    FROM public.label_jobs j
    WHERE j.status IN ('pending','in_progress','failed')
      AND (p_org IS NULL OR j.organization_id = p_org) AND (p_id IS NULL OR j.id = p_id)
    UNION ALL
    SELECT f.organization_id, 'linked_runs', 'workflow_run_triggers_worker',
      CASE f.fire_status WHEN 'pending' THEN 'queued' WHEN 'claimed' THEN 'running' ELSE 'failed' END,
      'workflow_trigger_failed', f.attempts, f.created_at, f.updated_at, 'workflow_trigger_fire', f.id
    FROM public.workflow_trigger_fires f
    WHERE f.fire_status IN ('pending','claimed','error')
      AND (p_org IS NULL OR f.organization_id = p_org) AND (p_id IS NULL OR f.id = p_id)
  )
  SELECT md5(w.org::text || ':' || w.kind || ':' || w.source::text)::uuid, w.org, w.queue, w.worker,
    CASE WHEN q.id IS NOT NULL THEN 'quarantined' ELSE w.state END,
    CASE WHEN q.id IS NOT NULL THEN 'quarantined' WHEN w.state IN ('dlq','failed') THEN w.failure END,
    COALESCE(w.tries, 0), w.created, GREATEST(w.created, w.changed, q.updated_at), w.kind, w.source
  FROM work w LEFT JOIN public.ops_quarantine q
    ON q.organization_id = w.org AND q.resource_type = w.kind AND q.resource_id = w.source
    AND q.status = 'open' AND w.state IN ('failed','dlq')
  WHERE w.org IS NOT NULL AND (p_kind IS NULL OR w.kind = p_kind);
$function$;
REVOKE ALL ON FUNCTION public.system_work_live_queue_v1(uuid,text,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Composition consumes IDs alone. Even a terminal or locked sibling outside the
-- requested tenant makes an ID ambiguous, so exclude it before filling the batch.
CREATE OR REPLACE FUNCTION public.lease_label_jobs(
  p_organization_id UUID DEFAULT NULL,
  p_lease_seconds INTEGER DEFAULT 300,
  p_max_jobs INTEGER DEFAULT 10
)
RETURNS SETOF public.label_jobs LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp AS $$
DECLARE
  v_lease_interval INTERVAL := make_interval(secs => GREATEST(COALESCE(p_lease_seconds, 300), 60));
  v_max_jobs INTEGER := LEAST(GREATEST(COALESCE(p_max_jobs, 10), 1), 100);
BEGIN
  RETURN QUERY
  WITH candidate AS (
    SELECT lj.id, lj.organization_id
    FROM public.label_jobs lj
    WHERE lj.status = 'pending'
      AND lj.scheduled_at <= now()
      AND lj.attempts < lj.max_attempts
      AND (p_organization_id IS NULL OR lj.organization_id = p_organization_id)
      AND NOT EXISTS (
        SELECT FROM public.label_jobs sibling
        WHERE sibling.id = lj.id AND sibling.organization_id <> lj.organization_id
      )
      AND CASE WHEN lj.requested_source = 'label_print_sync' THEN COALESCE((
        SELECT grace.seconds <= 0 OR lj.created_at <= now() - make_interval(secs => grace.seconds)
        FROM public.resolve_settings_row_from_context('label_print_policy',
          jsonb_strip_nulls(jsonb_build_object('organization_id', lj.organization_id, 'client_id', lj.client_id))
        ) policy
        CROSS JOIN LATERAL (SELECT NULLIF(policy.value->>'print_sync_worker_grace_seconds', '')::integer) grace(seconds)
      ), true) ELSE true END
    ORDER BY lj.scheduled_at, lj.created_at
    LIMIT v_max_jobs
    FOR UPDATE OF lj SKIP LOCKED
  )
  UPDATE label_jobs lj
  SET status = 'in_progress',
      attempts = lj.attempts + 1,
      last_attempt_at = now(),
      lease_expires_at = now() + v_lease_interval
  FROM candidate
  WHERE lj.id = candidate.id AND lj.organization_id = candidate.organization_id
  RETURNING lj.*;
END;
$$;

-- Keep all delivery-family locks, current settings, authorization and manual retry
-- budgets in the existing per-type RPCs. Unsupported sources never fall back to a status edit.
CREATE OR REPLACE FUNCTION public.system_work_apply_source_action_v1(
  p_source_kind TEXT,
  p_source_id UUID,
  p_organization_id UUID,
  p_action TEXT,
  p_reason TEXT
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_status text;
  v_call_type text;
  v_result jsonb;
  v_quarantine_id uuid;
  v_target uuid := p_source_id;
BEGIN
  IF p_organization_id IS NULL OR p_source_id IS NULL OR p_source_kind IS NULL THEN
    RAISE EXCEPTION 'Canonical work item not found' USING ERRCODE = '42501';
  END IF;
  -- The legacy retry RPCs resolve open quarantine entries by kind and id alone.
  IF EXISTS (SELECT FROM public.ops_quarantine WHERE resource_type = p_source_kind
      AND resource_id = p_source_id AND status = 'open' AND organization_id <> p_organization_id FOR UPDATE) THEN
    RAISE EXCEPTION 'Quarantine ownership mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_source_kind = 'label_job' THEN
    PERFORM 1 FROM public.label_jobs WHERE id = p_source_id ORDER BY organization_id FOR UPDATE;
    IF EXISTS (SELECT FROM public.label_jobs WHERE id = p_source_id AND organization_id <> p_organization_id) THEN
      RAISE EXCEPTION 'Canonical work item is ambiguous' USING ERRCODE = '42501';
    END IF;
  ELSIF p_source_kind = 'domain_event' THEN
    PERFORM 1 FROM public.domain_events WHERE id = p_source_id AND organization_id = p_organization_id FOR UPDATE;
  ELSIF p_source_kind = 'outbound_call' THEN
    SELECT call_type INTO v_call_type FROM public.outbound_calls WHERE id = p_source_id;
    IF v_call_type = 'client_webhook' THEN
      PERFORM 1 FROM public.outbound_calls WHERE id IN (
        SELECT * FROM public.outbound_call_deliveries_v1(p_source_id)) ORDER BY id FOR UPDATE;
    ELSE
      PERFORM 1 FROM public.outbound_calls WHERE id = p_source_id FOR UPDATE;
    END IF;
  ELSIF p_source_kind = 'webhook_inbox' THEN
    PERFORM 1 FROM public.webhook_inbox w JOIN public.webhook_sources s ON s.id = w.webhook_source_id
      WHERE w.id = p_source_id AND s.organization_id = p_organization_id FOR UPDATE OF w, s;
  ELSE
    RETURN '{"ok":false,"error":{"code":"unsupported_source"}}';
  END IF;
  BEGIN
    SELECT status INTO STRICT v_status FROM public.system_work_live_queue_v1(p_organization_id, p_source_kind, p_source_id);
  EXCEPTION WHEN no_data_found OR too_many_rows THEN
    RAISE EXCEPTION 'Canonical work item not found' USING ERRCODE = '42501';
  END;

  IF p_action = 'cancel' AND p_source_kind = 'domain_event' AND v_status = 'queued' THEN
    v_result := public.ui_cancel_request_v1(jsonb_build_object('request_id', p_source_id, 'reason', p_reason));
    IF v_result->>'status' = 'cancelled' AND EXISTS (SELECT FROM public.domain_events
        WHERE organization_id = p_organization_id AND id = p_source_id AND status = 'skipped') THEN
      RETURN v_result;
    END IF;
  ELSIF p_action = 'quarantine' AND v_status IN ('failed','dlq') THEN
    v_quarantine_id := public.enqueue_ops_quarantine(p_organization_id, p_source_kind, p_source_id, p_reason,
      'manual_review', jsonb_build_object('actor_user_id', auth.uid()));
    IF NOT EXISTS (SELECT FROM public.ops_quarantine WHERE id = v_quarantine_id
        AND organization_id = p_organization_id AND status = 'open') THEN
      RAISE EXCEPTION 'Quarantine ownership mismatch' USING ERRCODE = '42501';
    END IF;
    RETURN '{"ok":true}';
  ELSIF p_action = 'retry' THEN
    IF v_status NOT IN ('failed','dlq','quarantined') THEN
      RETURN '{"ok":false,"error":{"code":"item_not_retryable"}}';
    END IF;
    CASE
      WHEN p_source_kind = 'domain_event' THEN
        v_result := public.ui_retry_request_v1(jsonb_build_object('request_id', p_source_id));
      WHEN p_source_kind = 'label_job' THEN
        v_result := public.ui_requeue_label_job_v1(jsonb_build_object('label_job_id', p_source_id));
      WHEN p_source_kind = 'webhook_inbox' THEN
        -- An inbox reset alone cannot be claimed. Only replay into a configured workflow.
        IF public.webhook_inbox_is_terminal_shipment_create_failure_v1(p_source_id) THEN
          RETURN '{"ok":false,"error":{"code":"terminal_failure"}}';
        END IF;
        IF NOT EXISTS (SELECT FROM public.workflow_templates t WHERE t.status = 'active'
          AND t.id = NULLIF(public.resolve_domain_event_policy(p_organization_id,
            'webhook_inbox.replay_requested')->>'workflow_template_id', '')::uuid
          AND public.workflow_template_available_v1(t.id, p_organization_id, NULL, NULL)) THEN
          RETURN '{"ok":false,"error":{"code":"unsupported_source"}}';
        END IF;
        v_result := public.webhook_inbox_replay_v1(jsonb_build_object('webhook_inbox_id', p_source_id));
        IF v_result->>'replay_queued' IS DISTINCT FROM 'true' OR NOT EXISTS (
          SELECT FROM public.domain_events WHERE organization_id = p_organization_id AND resource_id = p_source_id
            AND event_type = 'webhook_inbox.replay_requested' AND status = 'pending'
            AND correlation_id = (v_result->>'correlation_id')::uuid
        ) THEN RAISE EXCEPTION 'Replay was not queued' USING ERRCODE = '22023'; END IF;
      WHEN v_call_type = 'client_webhook' THEN
        v_result := public.ui_retry_webhook_delivery_v1(jsonb_build_object('delivery_id', p_source_id));
      WHEN v_call_type IN ('comms_sms','comms_whatsapp','comms_email','comms_voice') THEN
        v_result := public.ui_send_message_again_v1(jsonb_build_object('message_id', p_source_id));
        v_target := (v_result->>'message_id')::uuid;
      ELSE RETURN '{"ok":false,"error":{"code":"unsupported_source"}}';
    END CASE;
    IF v_result->>'ok' = 'true' AND v_result->>'status' IN ('waiting','queued','replay_queued') AND v_target IS NOT NULL AND EXISTS (
      SELECT FROM public.system_work_live_queue_v1(p_organization_id, p_source_kind, v_target) WHERE status = 'queued'
    ) THEN
      UPDATE public.ops_quarantine SET status = 'replayed', resolved_at = now(), resolved_by = auth.uid()
      WHERE resource_type = p_source_kind AND resource_id = p_source_id AND status = 'open'
        AND organization_id = p_organization_id;
      IF EXISTS (SELECT FROM public.ops_quarantine WHERE resource_type = p_source_kind AND resource_id = p_source_id
          AND organization_id <> p_organization_id AND status = 'replayed' AND resolved_at = now() AND resolved_by = auth.uid()) THEN
        RAISE EXCEPTION 'Quarantine ownership mismatch' USING ERRCODE = '42501';
      END IF;
      RETURN v_result;
    END IF;
  ELSE
    RETURN '{"ok":false,"error":{"code":"item_not_actionable"}}';
  END IF;
  IF v_result->>'ok' = 'false' THEN RETURN v_result; END IF;
  RAISE EXCEPTION 'Canonical transition was not applied' USING ERRCODE = '22023';
END;
$function$;

CREATE OR REPLACE FUNCTION public.system_work_apply_source_action_v1(
  p_source_kind TEXT,
  p_source_id UUID,
  p_action TEXT,
  p_reason TEXT
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_organization_id UUID;
BEGIN
  BEGIN
    SELECT organization_id INTO STRICT v_organization_id
    FROM public.system_work_live_queue_v1(NULL, p_source_kind, p_source_id);
  EXCEPTION
    WHEN no_data_found THEN RAISE EXCEPTION 'Canonical work item not found' USING ERRCODE = '42501';
    WHEN too_many_rows THEN RAISE EXCEPTION 'Canonical work item is ambiguous' USING ERRCODE = '42501';
  END;
  RETURN public.system_work_apply_source_action_v1(p_source_kind, p_source_id, v_organization_id, p_action, p_reason);
END;
$function$;

REVOKE ALL ON FUNCTION public.system_work_apply_source_action_v1(text, uuid, uuid, text, text),
  public.system_work_apply_source_action_v1(text, uuid, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.system_work_apply_source_action_v1(text, uuid, uuid, text, text),
  public.system_work_apply_source_action_v1(text, uuid, text, text) TO service_role;

-- Only workers whose dispatch calls check_throttle before taking work are controllable.
INSERT INTO public.system_work_worker_state(worker_name)
VALUES ('domain_events_worker'), ('webhook_processor_worker'), ('workflow_run_triggers_worker');

-- Serialize repeated intents on a stable binding, even after the source leaves the queue.
CREATE OR REPLACE FUNCTION public.ui_system_work_action_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_action TEXT := lower(NULLIF(btrim(p_args->>'action'), ''));
  v_reason TEXT := NULLIF(btrim(p_args->>'reason'), '');
  v_key BYTEA := digest(NULLIF(btrim(p_args->>'idempotency_key'), ''), 'sha256');
  v_item_id UUID := NULLIF(p_args->>'item_id', '')::uuid;
  v_requested_org UUID := NULLIF(p_args->>'organization_id', '')::uuid;
  v_source_kind TEXT := NULLIF(btrim(p_args->>'source_kind'), '');
  v_source_id UUID := NULLIF(p_args->>'source_id', '')::uuid;
  v_worker TEXT := NULLIF(btrim(p_args->>'worker_name'), '');
  v_scope_type TEXT := public.current_user_scope_type();
  v_org UUID := public.current_user_org_id();
  v_platform BOOLEAN := COALESCE(public.is_platform_user(), false);
  v_result jsonb;
  v_existing_action TEXT;
  v_action_id UUID;
  v_dedupe_scope TEXT;
  v_policy_scope_type TEXT;
  v_policy_scope_id UUID;
  v_policy_queue_key TEXT;
  v_source_lookup_org UUID;
BEGIN
  IF auth.uid() IS NULL OR public.user_has_capability_v1('system.write') IS NOT TRUE
     OR (NOT v_platform AND (v_scope_type IS DISTINCT FROM 'tenant' OR v_org IS NULL)) THEN
    RAISE EXCEPTION 'Capability denied: system.write' USING ERRCODE = '42501';
  END IF;
  IF v_action IS NULL OR v_action NOT IN ('retry','cancel','quarantine','pause_worker','resume_worker','policy_upsert')
     OR v_reason IS NULL OR v_key IS NULL THEN
    RAISE EXCEPTION 'action, reason and idempotency_key are required' USING ERRCODE = '22023';
  END IF;

  IF v_action IN ('pause_worker','resume_worker') THEN
    IF NOT v_platform OR v_worker IS NULL THEN
      RAISE EXCEPTION 'Only platform operators may control workers' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.system_work_worker_state WHERE worker_name = v_worker)
       OR NOT EXISTS (SELECT 1 FROM public.cron_config WHERE worker_name = v_worker)
       OR NOT EXISTS (SELECT 1 FROM public.worker_registry WHERE worker_name = v_worker) THEN
      RAISE EXCEPTION 'Worker is not registered' USING ERRCODE = '22023';
    END IF;
    v_dedupe_scope := 'platform:worker:' || v_worker;
  ELSIF v_action = 'policy_upsert' THEN
    IF NOT v_platform THEN RAISE EXCEPTION 'Only platform operators may update system work policy' USING ERRCODE = '42501'; END IF;
    v_policy_scope_type := lower(COALESCE(NULLIF(btrim(p_args->>'scope_type'), ''), 'tenant'));
    v_policy_scope_id := NULLIF(p_args->>'scope_id', '')::uuid;
    v_policy_queue_key := NULLIF(btrim(p_args->>'queue_key'), '');
    IF v_policy_scope_type NOT IN ('system', 'tenant') OR v_policy_queue_key IS NULL
       OR v_policy_queue_key NOT IN ('requests','events_received','messages_and_calls','labels','linked_runs')
       OR (v_policy_scope_type = 'system' AND v_policy_scope_id IS NOT NULL)
       OR (v_policy_scope_type = 'tenant' AND v_policy_scope_id IS NULL) THEN
      RAISE EXCEPTION 'Valid policy scope and queue_key are required' USING ERRCODE = '22023';
    END IF;
    v_dedupe_scope := format('platform:policy:%s:%s:%s', v_policy_scope_type,
      COALESCE(v_policy_scope_id::text, ''), v_policy_queue_key);
  ELSE
    IF (v_source_kind IS NULL) <> (v_source_id IS NULL) OR (v_item_id IS NULL AND v_source_id IS NULL) THEN
      RAISE EXCEPTION 'An item or a complete source is required' USING ERRCODE = '22023';
    END IF;
    IF NOT v_platform AND v_requested_org IS NOT NULL AND v_requested_org <> v_org THEN
      RAISE EXCEPTION 'System work item not found' USING ERRCODE = '42501';
    END IF;
    v_source_lookup_org := CASE WHEN v_platform THEN v_requested_org ELSE v_org END;
    BEGIN
      WITH candidates AS (
        SELECT id, organization_id, source_kind, source_id FROM public.system_work_queue_items
        WHERE (v_source_lookup_org IS NULL OR organization_id = v_source_lookup_org)
          AND (v_item_id IS NULL OR id = v_item_id)
          AND (v_source_id IS NULL OR (source_kind = v_source_kind AND source_id = v_source_id))
        UNION
        SELECT id, organization_id, source_kind, source_id
        FROM public.system_work_live_queue_v1(v_source_lookup_org, v_source_kind, v_source_id)
        WHERE (v_item_id IS NULL OR id = v_item_id)
      )
      SELECT * INTO STRICT v_item_id, v_org, v_source_kind, v_source_id FROM candidates;
    EXCEPTION
      WHEN no_data_found THEN RAISE EXCEPTION 'System work item not found' USING ERRCODE = '42501';
      WHEN too_many_rows THEN RAISE EXCEPTION 'System work item source is ambiguous' USING ERRCODE = '42501';
    END;
    INSERT INTO public.system_work_queue_items(id, organization_id, source_kind, source_id)
    VALUES (v_item_id, v_org, v_source_kind, v_source_id)
    ON CONFLICT (organization_id, source_kind, source_id) DO NOTHING;
    PERFORM 1 FROM public.system_work_queue_items WHERE organization_id = v_org
      AND source_kind = v_source_kind AND source_id = v_source_id AND id = v_item_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'System work item source mismatch' USING ERRCODE = '42501'; END IF;
    v_dedupe_scope := format('tenant:%s:source:%s:%s', v_org, v_source_kind, v_source_id);
  END IF;

  INSERT INTO public.system_work_action_log(organization_id, item_id, worker_name, dedupe_scope, action,
    reason_digest, idempotency_key, actor_user_id)
  VALUES (CASE WHEN v_source_id IS NOT NULL AND v_action IN ('retry','quarantine','cancel') THEN v_org END,
    CASE WHEN v_action IN ('retry','quarantine','cancel') THEN v_item_id END,
    CASE WHEN v_action IN ('pause_worker','resume_worker') THEN v_worker END,
    v_dedupe_scope, v_action, digest(v_reason, 'sha256'), v_key, auth.uid())
  ON CONFLICT (dedupe_scope, idempotency_key) DO NOTHING
  RETURNING id INTO v_action_id;
  IF NOT FOUND THEN
    SELECT action, id INTO v_existing_action, v_action_id
    FROM public.system_work_action_log
    WHERE dedupe_scope = v_dedupe_scope AND idempotency_key = v_key;
    IF v_existing_action = v_action THEN RETURN jsonb_build_object('ok', true, 'status', 'already_applied', 'action_id', v_action_id); END IF;
    RAISE EXCEPTION 'Idempotency key is already used for another action' USING ERRCODE = '23505';
  END IF;

  IF v_action IN ('pause_worker','resume_worker') THEN
    UPDATE public.system_work_worker_state SET paused = v_action = 'pause_worker',
      changed_by = auth.uid(), changed_at = now() WHERE worker_name = v_worker;
    IF NOT FOUND THEN RAISE EXCEPTION 'Unsupported worker' USING ERRCODE = '22023'; END IF;
  ELSIF v_action = 'policy_upsert' THEN
    INSERT INTO public.system_work_noisy_neighbor_policy(scope_type, scope_id, queue_key, max_inflight, max_per_minute, enabled)
    VALUES (v_policy_scope_type, v_policy_scope_id, v_policy_queue_key, COALESCE((p_args->>'max_inflight')::int,100),
      COALESCE((p_args->>'max_per_minute')::int,600), COALESCE((p_args->>'enabled')::boolean,true))
    ON CONFLICT (scope_type, scope_id, queue_key) DO UPDATE SET max_inflight = EXCLUDED.max_inflight,
      max_per_minute = EXCLUDED.max_per_minute, enabled = EXCLUDED.enabled, updated_at = now();
  ELSE
    v_result := public.system_work_apply_source_action_v1(v_source_kind, v_source_id, v_org, v_action, v_reason);
    -- Roll back the intent, its binding and any partial canonical work on a refused operation.
    IF (v_result->>'ok')::boolean IS NOT TRUE THEN RAISE SQLSTATE 'SW001'; END IF;
  END IF;
  RETURN jsonb_build_object('ok', true, 'status', v_action || '_applied', 'action_id', v_action_id);
EXCEPTION WHEN SQLSTATE 'SW001' THEN
  RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', v_result #>> '{error,code}'));
END;
$function$;

CREATE OR REPLACE FUNCTION public.check_throttle(p_worker_name TEXT)
RETURNS TABLE (should_run BOOLEAN, reason TEXT, batch_size INT, interval_seconds_config INT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_config RECORD;
  v_policy_row RECORD;
  v_policy JSONB := NULL;
  v_worker JSONB := NULL;
  v_override_interval INT;
  v_override_batch INT;
  v_policy_ctx JSONB := '{}'::jsonb;
  v_force TEXT;
BEGIN
  SELECT c.worker_name, c.interval_seconds, c.batch_size, c.last_run_at, c.enabled INTO v_config
  FROM public.cron_config c WHERE c.worker_name = p_worker_name;
  IF NOT FOUND THEN RETURN QUERY SELECT FALSE, 'Worker not registered in cron_config', 0, 0; RETURN; END IF;
  IF COALESCE((SELECT paused FROM public.system_work_worker_state WHERE worker_name = p_worker_name), false) THEN
    RETURN QUERY SELECT FALSE, 'Worker paused by SystemWork operator', 0, v_config.interval_seconds; RETURN;
  END IF;
  BEGIN
    v_policy_ctx := jsonb_strip_nulls(jsonb_build_object('organization_id', NULLIF(current_setting('app.organization_id', true), ''),
      'tenant_id', NULLIF(current_setting('app.tenant_id', true), ''), 'client_id', NULLIF(current_setting('app.client_id', true), ''),
      'sender_id', NULLIF(current_setting('app.sender_id', true), '')));
  EXCEPTION WHEN others THEN v_policy_ctx := '{}'::jsonb; END;
  IF v_policy_ctx <> '{}'::jsonb THEN
    SELECT * INTO v_policy_row FROM public.resolve_settings_row_from_context('worker_cadence', v_policy_ctx) LIMIT 1;
    v_policy := v_policy_row.value;
  END IF;
  IF v_policy IS NULL THEN v_policy := public.resolve_settings('worker_cadence', 'global', NULL); END IF;
  IF v_policy ? 'workers' AND (v_policy->'workers' ? p_worker_name) THEN v_worker := v_policy->'workers'->p_worker_name; END IF;
  IF v_worker IS NOT NULL THEN
    BEGIN v_override_interval := NULLIF(v_worker->>'interval_seconds', '')::INT; EXCEPTION WHEN others THEN v_override_interval := NULL; END;
    BEGIN v_override_batch := NULLIF(v_worker->>'batch_size', '')::INT; EXCEPTION WHEN others THEN v_override_batch := NULL; END;
    IF v_override_interval IS NOT NULL AND v_override_interval > 0 THEN v_config.interval_seconds := v_override_interval; END IF;
    IF v_override_batch IS NOT NULL AND v_override_batch > 0 THEN v_config.batch_size := v_override_batch; END IF;
  END IF;
  IF NOT v_config.enabled THEN RETURN QUERY SELECT FALSE, 'Worker disabled in cron_config', 0, v_config.interval_seconds; RETURN; END IF;
  BEGIN v_force := current_setting('app.force_worker', true); EXCEPTION WHEN others THEN v_force := NULL; END;
  IF v_force IS NOT NULL AND btrim(v_force) <> '' AND v_force = p_worker_name THEN
    RETURN QUERY SELECT TRUE, 'forced', v_config.batch_size, v_config.interval_seconds; RETURN;
  END IF;
  IF v_config.last_run_at IS NOT NULL AND v_config.last_run_at + make_interval(secs => v_config.interval_seconds) > now() THEN
    RETURN QUERY SELECT FALSE, 'Throttled: interval not elapsed', v_config.batch_size, v_config.interval_seconds; RETURN;
  END IF;
  RETURN QUERY SELECT TRUE, 'ready', v_config.batch_size, v_config.interval_seconds;
END;
$function$;

COMMENT ON FUNCTION public.check_throttle(TEXT) IS
  'Consult cron_config and SystemWork worker state for worker eligibility. Paused workers fail closed, including forced runs.';
CREATE OR REPLACE FUNCTION public.ui_system_work_v1(p_args jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_platform BOOLEAN := COALESCE(public.is_platform_user(), false);
  v_org UUID := public.current_user_org_id();
  v_queue TEXT := NULLIF(btrim(p_args->>'queue_key'), '');
  v_status TEXT := NULLIF(btrim(p_args->>'status'), '');
  v_result JSONB;
  v_jobs JSONB;
BEGIN
  IF auth.uid() IS NULL OR public.user_has_capability_v1('observability.read') IS NOT TRUE
     OR NOT (v_platform OR (v_org IS NOT NULL AND public.current_user_scope_type() IS NOT DISTINCT FROM 'tenant')) THEN
    RAISE EXCEPTION 'Capability denied: observability.read' USING ERRCODE = '42501';
  END IF;
  IF v_status IS NOT NULL AND v_status NOT IN ('queued','running','failed','dlq','cancelled','quarantined') THEN
    RAISE EXCEPTION 'Invalid system work status' USING ERRCODE = '22023';
  END IF;

  IF v_platform THEN
    v_org := NULLIF(btrim(p_args->>'organization_id'), '')::uuid;
    v_jobs := public.ui_background_work_v1()->'jobs';
  ELSIF NULLIF(btrim(p_args->>'organization_id'), '') IS NOT NULL THEN
    RAISE EXCEPTION 'Only platform operators may filter organizations' USING ERRCODE = '42501';
  END IF;

  WITH visible AS MATERIALIZED (
    SELECT q.id, q.organization_id, q.queue_key, q.worker_name, q.status, q.reason_code,
      q.attempts, q.created_at, q.updated_at, q.source_kind, q.source_id
    FROM public.system_work_live_queue_v1(v_org) q
    WHERE (v_org IS NULL OR q.organization_id = v_org)
      AND (v_queue IS NULL OR q.queue_key = v_queue)
      AND (v_status IS NULL OR q.status = v_status)
  ), recent AS (
    SELECT * FROM visible WHERE status IN ('dlq','quarantined','failed')
      OR (v_status = 'queued' AND source_kind = 'domain_event')
    ORDER BY created_at DESC, id DESC LIMIT 1000
  ), dlq AS (
    -- Only the bounded page needs a retry hint. The write RPC rechecks policy under lock.
    SELECT jsonb_agg(jsonb_build_object('id', r.id, 'queue_key', r.queue_key, 'worker_name', r.worker_name,
      'status', r.status, 'attempts', r.attempts, 'reason_code', r.reason_code,
      'created_at', r.created_at, 'updated_at', r.updated_at, 'source_kind', r.source_kind, 'source_id', r.source_id,
      'organization_id', CASE WHEN v_platform THEN r.organization_id END,
      'can_retry', CASE
        WHEN r.source_kind = 'outbound_call' AND NOT (SELECT public.user_has_capability_v1('system.write')) THEN false
        WHEN c.call_type = 'client_webhook' THEN (SELECT public.user_has_capability_v1('webhooks.write'))
          AND COALESCE(c.context->>'manual_retry_count', '0') IN ('0','1','2')
          AND (c.execution_url_vault_id IS NOT NULL OR c.url !~* 'redacted')
          AND NOT public.outbound_call_delivered_elsewhere_v1(c.id)
          AND (c.target_type <> 'client' OR NULLIF(c.context->>'operation_template_id','') IS NOT NULL
            OR public.client_update_current_policy_v1(c, r.organization_id) IS NOT NULL)
        WHEN c.call_type IN ('comms_sms','comms_whatsapp','comms_email','comms_voice') THEN
          (SELECT public.user_has_capability_v1('comms.write')) AND c.shipment_id IS NOT NULL
          AND public.outbound_message_repeatable_v1(c.context, c.body) AND COALESCE(c.context->>'resend_count', '0') IN ('0','1','2')
        WHEN r.source_kind = 'outbound_call' THEN false END)
      ORDER BY r.created_at DESC, r.id DESC) AS rows
    FROM recent r LEFT JOIN public.outbound_calls c ON r.source_kind = 'outbound_call' AND c.id = r.source_id
  ), queue_counts AS (
    SELECT queue_key,
      count(*) FILTER (WHERE status IN ('queued','running')) AS waiting,
      min(created_at) FILTER (WHERE status IN ('queued','running')) AS oldest_waiting_at,
      count(*) FILTER (WHERE status = 'failed') AS failed,
      count(*) FILTER (WHERE status IN ('dlq','quarantined')) AS set_aside
    FROM visible GROUP BY queue_key
  ), queues AS (
    SELECT jsonb_agg(jsonb_build_object('key', queue_key, 'waiting', waiting,
      'oldest_waiting_at', oldest_waiting_at, 'failed', failed, 'set_aside', set_aside)
      ORDER BY queue_key) AS rows FROM queue_counts
  ), workers AS (
    SELECT jsonb_agg(jsonb_build_object('worker_name', worker_name, 'paused', paused,
      'changed_at', changed_at) ORDER BY worker_name) AS rows
    FROM public.system_work_worker_state JOIN public.worker_registry USING (worker_name)
      JOIN public.cron_config USING (worker_name) WHERE v_platform
  ), policies AS (
    SELECT jsonb_agg(jsonb_build_object('scope_type', scope_type, 'scope_id',
      CASE WHEN v_platform THEN scope_id END, 'queue_key', queue_key,
      'max_inflight', max_inflight, 'max_per_minute', max_per_minute, 'enabled', enabled)
      ORDER BY scope_type, queue_key) AS rows
    FROM public.system_work_noisy_neighbor_policy
    WHERE scope_type = 'system' OR v_org IS NULL OR scope_id = v_org
  )
  SELECT jsonb_build_object('scope', CASE WHEN v_platform THEN 'platform' ELSE 'organization' END,
    'checked_at', now(), 'queues', COALESCE((SELECT rows FROM queues), '[]'::jsonb),
    'jobs', v_jobs,
    'dlq', COALESCE((SELECT rows FROM dlq), '[]'::jsonb),
    'workers', COALESCE((SELECT rows FROM workers), '[]'::jsonb),
    'policies', COALESCE((SELECT rows FROM policies), '[]'::jsonb)) INTO v_result;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION api.ui_system_work_v1(p_args jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.ui_system_work_v1(p_args); $function$;

CREATE FUNCTION api.ui_system_work_action_v1(p_args jsonb) RETURNS jsonb LANGUAGE sql SET search_path TO public, pg_temp AS $$ SELECT public.ui_system_work_action_v1(p_args); $$;
REVOKE ALL ON FUNCTION public.ui_system_work_v1(jsonb), api.ui_system_work_v1(jsonb), public.ui_system_work_action_v1(jsonb), api.ui_system_work_action_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_system_work_v1(jsonb), api.ui_system_work_v1(jsonb), public.ui_system_work_action_v1(jsonb), api.ui_system_work_action_v1(jsonb) TO authenticated;
COMMIT;
