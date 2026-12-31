-- SYS-07 Track 2 PR 2G. Connect SystemWork controls to canonical worker queues.
-- Source marker: 'migration:20261230112612_system_work_runtime_controls_v1.sql'
-- The queue table remains a redacted projection. source_kind/source_id bind each row to the
-- canonical queue record that the worker actually claims.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.system_work_queue_items
  ADD COLUMN IF NOT EXISTS source_kind TEXT,
  ADD COLUMN IF NOT EXISTS source_id UUID;

ALTER TABLE public.system_work_queue_items
  ADD CONSTRAINT system_work_queue_items_source_kind_ck CHECK (
    source_kind IS NULL OR source_kind IN ('domain_event', 'webhook_inbox', 'outbound_call', 'label_job', 'workflow_trigger_fire')
  );
CREATE UNIQUE INDEX IF NOT EXISTS system_work_queue_items_source_uidx
  ON public.system_work_queue_items (organization_id, source_kind, source_id)
  WHERE source_kind IS NOT NULL AND source_id IS NOT NULL;

COMMENT ON COLUMN public.system_work_queue_items.source_kind IS
  'Canonical queue type whose worker consumes this projection row.';
COMMENT ON COLUMN public.system_work_queue_items.source_id IS
  'Canonical queue row id. Controls refuse unbound projection rows.';

CREATE OR REPLACE FUNCTION public.system_work_sync_queue_projection_v1()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  INSERT INTO public.system_work_queue_items (
    organization_id, queue_key, worker_name, status, reason_code, attempts, idempotency_key,
    available_at, created_at, updated_at, source_kind, source_id
  )
  SELECT e.organization_id, 'requests', 'domain_events_worker',
    CASE WHEN q.id IS NOT NULL THEN 'quarantined' ELSE CASE e.status WHEN 'failed' THEN 'failed' WHEN 'pending' THEN 'queued' ELSE 'cancelled' END END,
    CASE WHEN q.id IS NOT NULL THEN 'quarantined_by_operator' ELSE CASE WHEN e.status = 'failed' THEN 'domain_event_failed' END END,
    COALESCE(e.retry_count, 0), 'domain_event:' || e.id::text, e.created_at, e.created_at, now(), 'domain_event', e.id
  FROM public.domain_events e
  LEFT JOIN public.ops_quarantine q
    ON q.organization_id = e.organization_id AND q.resource_type = 'domain_event' AND q.resource_id = e.id AND q.status = 'open'
  WHERE e.status IN ('pending', 'failed')
  ON CONFLICT (organization_id, idempotency_key) DO UPDATE SET
    status = EXCLUDED.status, reason_code = EXCLUDED.reason_code, attempts = EXCLUDED.attempts,
    available_at = EXCLUDED.available_at, updated_at = now(), source_kind = EXCLUDED.source_kind, source_id = EXCLUDED.source_id;

  INSERT INTO public.system_work_queue_items (
    organization_id, queue_key, worker_name, status, reason_code, attempts, idempotency_key,
    available_at, created_at, updated_at, source_kind, source_id
  )
  SELECT ws.organization_id, 'events_received', 'webhook_processor_worker',
    CASE WHEN q.id IS NOT NULL THEN 'quarantined' ELSE CASE WHEN wi.processing_status = 'dead_letter' THEN 'dlq' WHEN wi.processing_status = 'failed' THEN 'failed' ELSE 'queued' END END,
    CASE WHEN q.id IS NOT NULL THEN 'quarantined_by_operator' ELSE CASE WHEN wi.processing_status = 'dead_letter' THEN 'webhook_dead_letter' ELSE 'webhook_failed' END END,
    0, 'webhook_inbox:' || wi.id::text, wi.created_at, wi.created_at, now(), 'webhook_inbox', wi.id
  FROM public.webhook_inbox wi
  JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
  LEFT JOIN public.ops_quarantine q
    ON q.organization_id = ws.organization_id AND q.resource_type = 'webhook_inbox' AND q.resource_id = wi.id AND q.status = 'open'
  WHERE wi.processing_status IN ('failed', 'dead_letter')
  ON CONFLICT (organization_id, idempotency_key) DO UPDATE SET
    status = EXCLUDED.status, reason_code = EXCLUDED.reason_code, attempts = EXCLUDED.attempts,
    available_at = EXCLUDED.available_at, updated_at = now(), source_kind = EXCLUDED.source_kind, source_id = EXCLUDED.source_id;

  INSERT INTO public.system_work_queue_items (
    organization_id, queue_key, worker_name, status, reason_code, attempts, idempotency_key,
    available_at, created_at, updated_at, source_kind, source_id
  )
  SELECT o.organization_id, 'messages_and_calls', 'outbound_worker',
    CASE WHEN q.id IS NOT NULL THEN 'quarantined' ELSE 'dlq' END,
    CASE WHEN q.id IS NOT NULL THEN 'quarantined_by_operator' ELSE 'outbound_failed' END,
    COALESCE(oc.retry_count, 0), 'outbound_call:' || oc.id::text, oc.created_at, oc.created_at, now(), 'outbound_call', oc.id
  FROM public.outbound_calls oc
  JOIN public.outbound_call_owner_v1 o ON o.id = oc.id
  LEFT JOIN public.ops_quarantine q
    ON q.organization_id = o.organization_id AND q.resource_type = 'outbound_call' AND q.resource_id = oc.id AND q.status = 'open'
  WHERE o.organization_id IS NOT NULL
    AND (oc.status = 'permanently_failed' OR (oc.status = 'failed' AND oc.retry_count >= oc.max_retries))
  ON CONFLICT (organization_id, idempotency_key) DO UPDATE SET
    status = EXCLUDED.status, reason_code = EXCLUDED.reason_code, attempts = EXCLUDED.attempts,
    available_at = EXCLUDED.available_at, updated_at = now(), source_kind = EXCLUDED.source_kind, source_id = EXCLUDED.source_id;

  INSERT INTO public.system_work_queue_items (
    organization_id, queue_key, worker_name, status, reason_code, attempts, idempotency_key,
    available_at, created_at, updated_at, source_kind, source_id
  )
  SELECT j.organization_id, 'labels', 'label_job_renderer',
    CASE WHEN q.id IS NOT NULL THEN 'quarantined' WHEN j.error_reason = 'cancelled_by_operator' THEN 'cancelled' ELSE 'failed' END,
    CASE WHEN q.id IS NOT NULL THEN 'quarantined_by_operator' WHEN j.error_reason = 'cancelled_by_operator' THEN 'cancelled_by_operator' ELSE 'label_job_failed' END,
    j.attempts, 'label_job:' || j.id::text, j.created_at, j.created_at, now(), 'label_job', j.id
  FROM public.label_jobs j
  LEFT JOIN public.ops_quarantine q
    ON q.organization_id = j.organization_id AND q.resource_type = 'label_job' AND q.resource_id = j.id AND q.status = 'open'
  WHERE j.status = 'failed'
  ON CONFLICT (organization_id, idempotency_key) DO UPDATE SET
    status = EXCLUDED.status, reason_code = EXCLUDED.reason_code, attempts = EXCLUDED.attempts,
    available_at = EXCLUDED.available_at, updated_at = now(), source_kind = EXCLUDED.source_kind, source_id = EXCLUDED.source_id;

  INSERT INTO public.system_work_queue_items (
    organization_id, queue_key, worker_name, status, reason_code, attempts, idempotency_key,
    available_at, created_at, updated_at, source_kind, source_id
  )
  SELECT f.organization_id, 'linked_runs', 'workflow_run_triggers_worker', 'failed', 'workflow_trigger_failed', f.attempts,
    'workflow_trigger_fire:' || f.id::text, f.created_at, f.created_at, now(), 'workflow_trigger_fire', f.id
  FROM public.workflow_trigger_fires f
  WHERE f.fire_status = 'error'
  ON CONFLICT (organization_id, idempotency_key) DO UPDATE SET
    status = EXCLUDED.status, reason_code = EXCLUDED.reason_code, attempts = EXCLUDED.attempts,
    available_at = EXCLUDED.available_at, updated_at = now(), source_kind = EXCLUDED.source_kind, source_id = EXCLUDED.source_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.system_work_apply_source_action_v1(
  p_source_kind TEXT,
  p_source_id UUID,
  p_organization_id UUID,
  p_action TEXT,
  p_reason TEXT
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID;
  v_status TEXT;
  v_projection_org UUID := p_organization_id;
  v_quarantine_id UUID;
BEGIN
  IF v_projection_org IS NULL THEN
    RAISE EXCEPTION 'Canonical work item organization is required' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.system_work_queue_items
    WHERE organization_id = v_projection_org
      AND source_kind = p_source_kind
      AND source_id = p_source_id
  ) THEN
    RAISE EXCEPTION 'Canonical work item not found' USING ERRCODE = '42501';
  END IF;
  IF p_source_kind = 'domain_event' THEN
    SELECT organization_id, status INTO v_org, v_status FROM public.domain_events WHERE id = p_source_id AND organization_id = v_projection_org FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Canonical work item not found' USING ERRCODE = '42501'; END IF;
    IF p_action = 'retry' AND v_status = 'failed' THEN
      UPDATE public.domain_events SET status = 'pending', error_reason = NULL, processed_at = NULL WHERE id = p_source_id AND organization_id = v_org;
    ELSIF p_action IN ('cancel', 'quarantine') AND v_status = 'failed' THEN
      UPDATE public.domain_events SET status = 'skipped', error_reason = CASE WHEN p_action = 'cancel' THEN 'cancelled_by_operator' ELSE 'quarantined_by_operator' END, processed_at = now() WHERE id = p_source_id AND organization_id = v_org;
    ELSE
      RAISE EXCEPTION 'Canonical work item is not actionable' USING ERRCODE = '22023';
    END IF;
  ELSIF p_source_kind = 'webhook_inbox' THEN
    SELECT ws.organization_id, wi.processing_status INTO v_org, v_status
    FROM public.webhook_inbox wi JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
    WHERE wi.id = p_source_id AND ws.organization_id = v_projection_org FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Canonical work item not found' USING ERRCODE = '42501'; END IF;
    IF p_action = 'retry' AND v_status IN ('failed', 'dead_letter') THEN
      UPDATE public.webhook_inbox wi SET processing_status = 'pending', lease_expires_at = NULL, processed_at = NULL, error_message = NULL
      WHERE wi.id = p_source_id AND EXISTS (SELECT 1 FROM public.webhook_sources ws WHERE ws.id = wi.webhook_source_id AND ws.organization_id = v_org);
    ELSIF p_action IN ('cancel', 'quarantine') AND v_status IN ('failed', 'dead_letter') THEN
      UPDATE public.webhook_inbox wi SET processing_status = 'cancelled', processed_at = now(), error_message = CASE WHEN p_action = 'cancel' THEN 'cancelled_by_operator' ELSE 'quarantined_by_operator' END
      WHERE wi.id = p_source_id AND EXISTS (SELECT 1 FROM public.webhook_sources ws WHERE ws.id = wi.webhook_source_id AND ws.organization_id = v_org);
    ELSE
      RAISE EXCEPTION 'Canonical work item is not actionable' USING ERRCODE = '22023';
    END IF;
  ELSIF p_source_kind = 'outbound_call' THEN
    SELECT o.organization_id, oc.status INTO v_org, v_status
    FROM public.outbound_calls oc JOIN public.outbound_call_owner_v1 o ON o.id = oc.id
    WHERE oc.id = p_source_id AND o.organization_id = v_projection_org FOR UPDATE OF oc;
    IF NOT FOUND THEN RAISE EXCEPTION 'Canonical work item not found' USING ERRCODE = '42501'; END IF;
    IF p_action = 'retry' AND v_status IN ('failed', 'permanently_failed') THEN
      UPDATE public.outbound_calls oc SET status = 'pending', scheduled_at = now(), lease_expires_at = NULL, completed_at = NULL, error_message = NULL
      WHERE oc.id = p_source_id AND EXISTS (SELECT 1 FROM public.outbound_call_owner_v1 o WHERE o.id = oc.id AND o.organization_id = v_org);
    ELSIF p_action IN ('cancel', 'quarantine') AND v_status IN ('failed', 'permanently_failed') THEN
      UPDATE public.outbound_calls oc SET status = 'skipped', completed_at = now(), error_message = CASE WHEN p_action = 'cancel' THEN 'cancelled_by_operator' ELSE 'quarantined_by_operator' END
      WHERE oc.id = p_source_id AND EXISTS (SELECT 1 FROM public.outbound_call_owner_v1 o WHERE o.id = oc.id AND o.organization_id = v_org);
    ELSE
      RAISE EXCEPTION 'Canonical work item is not actionable' USING ERRCODE = '22023';
    END IF;
  ELSIF p_source_kind = 'label_job' THEN
    SELECT organization_id, status INTO v_org, v_status FROM public.label_jobs WHERE id = p_source_id AND organization_id = v_projection_org FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Canonical work item not found' USING ERRCODE = '42501'; END IF;
    IF p_action = 'retry' AND v_status = 'failed' THEN
      UPDATE public.label_jobs SET status = 'pending', scheduled_at = now(), lease_expires_at = NULL, completed_at = NULL, error_reason = NULL WHERE id = p_source_id AND organization_id = v_org;
    ELSIF p_action IN ('cancel', 'quarantine') AND v_status = 'failed' THEN
      UPDATE public.label_jobs SET error_reason = CASE WHEN p_action = 'cancel' THEN 'cancelled_by_operator' ELSE 'quarantined_by_operator' END WHERE id = p_source_id AND organization_id = v_org;
    ELSE
      RAISE EXCEPTION 'Canonical work item is not actionable' USING ERRCODE = '22023';
    END IF;
  ELSIF p_source_kind = 'workflow_trigger_fire' THEN
    SELECT organization_id, fire_status INTO v_org, v_status FROM public.workflow_trigger_fires WHERE id = p_source_id AND organization_id = v_projection_org FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Canonical work item not found' USING ERRCODE = '42501'; END IF;
    IF p_action = 'retry' AND v_status = 'error' THEN
      UPDATE public.workflow_trigger_fires SET fire_status = 'pending', claimed_at = NULL, claimed_by = NULL, last_error = NULL WHERE id = p_source_id AND organization_id = v_org;
    ELSIF p_action IN ('cancel', 'quarantine') AND v_status = 'error' THEN
      UPDATE public.workflow_trigger_fires SET fire_status = 'skipped', last_error = CASE WHEN p_action = 'cancel' THEN 'cancelled_by_operator' ELSE 'quarantined_by_operator' END WHERE id = p_source_id AND organization_id = v_org;
    ELSE
      RAISE EXCEPTION 'Canonical work item is not actionable' USING ERRCODE = '22023';
    END IF;
  ELSE
    RAISE EXCEPTION 'Unbound system work item' USING ERRCODE = '22023';
  END IF;

  IF v_org <> v_projection_org THEN
    RAISE EXCEPTION 'Canonical work item tenant mismatch' USING ERRCODE = '42501';
  END IF;

  IF p_action = 'quarantine' THEN
    -- The shared ledger's open-entry key omits organization_id. Roll back a conflicting upsert.
    v_quarantine_id := public.enqueue_ops_quarantine(v_org, p_source_kind, p_source_id, p_reason,
      'manual_review', jsonb_build_object('actor_user_id', auth.uid()));
    IF NOT EXISTS (SELECT 1 FROM public.ops_quarantine WHERE id = v_quarantine_id AND organization_id = v_org) THEN
      RAISE EXCEPTION 'Quarantine ownership mismatch' USING ERRCODE = '42501';
    END IF;
  END IF;
END;
$function$;


CREATE OR REPLACE FUNCTION public.system_work_apply_source_action_v1(
  p_source_kind TEXT,
  p_source_id UUID,
  p_action TEXT,
  p_reason TEXT
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_organization_id UUID;
  v_match_count INTEGER;
BEGIN
  SELECT count(*)::integer, min(organization_id::text)::uuid
    INTO v_match_count, v_organization_id
  FROM public.system_work_queue_items
  WHERE source_kind = p_source_kind AND source_id = p_source_id;
  IF v_match_count = 0 THEN
    RAISE EXCEPTION 'Canonical work item not found' USING ERRCODE = '42501';
  ELSIF v_match_count > 1 THEN
    RAISE EXCEPTION 'Canonical work item is ambiguous' USING ERRCODE = '42501';
  END IF;
  PERFORM public.system_work_apply_source_action_v1(
    p_source_kind, p_source_id, v_organization_id, p_action, p_reason
  );
END;
$function$;

-- Lock and validate the projection, then apply each action to the canonical queue first.
CREATE OR REPLACE FUNCTION public.ui_system_work_action_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_action TEXT := lower(NULLIF(btrim(p_args->>'action'), ''));
  v_reason TEXT := NULLIF(btrim(p_args->>'reason'), '');
  v_key TEXT := NULLIF(btrim(p_args->>'idempotency_key'), '');
  v_item_id UUID := NULLIF(p_args->>'item_id', '')::uuid;
  v_requested_org UUID := NULLIF(p_args->>'organization_id', '')::uuid;
  v_source_kind TEXT := NULLIF(btrim(p_args->>'source_kind'), '');
  v_source_id UUID := NULLIF(p_args->>'source_id', '')::uuid;
  v_worker TEXT := NULLIF(btrim(p_args->>'worker_name'), '');
  v_scope_type TEXT := public.current_user_scope_type();
  v_org UUID := public.current_user_org_id();
  v_platform BOOLEAN := COALESCE(public.is_platform_user(), false);
  v_item public.system_work_queue_items%ROWTYPE;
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
    IF NOT EXISTS (SELECT 1 FROM public.cron_config WHERE worker_name = v_worker)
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
       OR (v_policy_scope_type = 'system' AND v_policy_scope_id IS NOT NULL)
       OR (v_policy_scope_type = 'tenant' AND v_policy_scope_id IS NULL) THEN
      RAISE EXCEPTION 'Valid policy scope and queue_key are required' USING ERRCODE = '22023';
    END IF;
    v_dedupe_scope := format('platform:policy:%s:%s:%s', v_policy_scope_type,
      COALESCE(v_policy_scope_id::text, ''), v_policy_queue_key);
  ELSE
    IF v_item_id IS NOT NULL THEN
      SELECT * INTO v_item FROM public.system_work_queue_items WHERE id = v_item_id FOR UPDATE;
      IF NOT FOUND OR (NOT v_platform AND (v_scope_type <> 'tenant' OR v_item.organization_id <> v_org)) THEN
        RAISE EXCEPTION 'System work item not found' USING ERRCODE = '42501';
      END IF;
      IF v_requested_org IS NOT NULL AND v_requested_org <> v_item.organization_id THEN
        RAISE EXCEPTION 'System work item organization mismatch' USING ERRCODE = '42501';
      END IF;
      IF (v_source_kind IS NOT NULL OR v_source_id IS NOT NULL)
         AND (v_source_kind IS DISTINCT FROM v_item.source_kind OR v_source_id IS DISTINCT FROM v_item.source_id) THEN
        RAISE EXCEPTION 'System work item source mismatch' USING ERRCODE = '42501';
      END IF;
      IF v_item.source_kind IS NULL OR v_item.source_id IS NULL THEN
        RAISE EXCEPTION 'System work item is not bound to a canonical worker queue' USING ERRCODE = '22023';
      END IF;
      v_org := v_item.organization_id;
      v_source_kind := v_item.source_kind;
      v_source_id := v_item.source_id;
      v_dedupe_scope := format('tenant:%s:source:%s:%s', v_org, v_source_kind, v_source_id);
    ELSIF v_source_kind IS NOT NULL OR v_source_id IS NOT NULL THEN
      IF v_source_kind IS NULL OR v_source_id IS NULL THEN RAISE EXCEPTION 'source_kind and source_id are required together' USING ERRCODE = '22023'; END IF;
      IF NOT v_platform AND v_requested_org IS NOT NULL AND v_requested_org <> public.current_user_org_id() THEN
        RAISE EXCEPTION 'System work item not found' USING ERRCODE = '42501';
      END IF;
      v_source_lookup_org := CASE
        WHEN v_platform THEN v_requested_org
        ELSE public.current_user_org_id()
      END;
      BEGIN
        SELECT * INTO STRICT v_item FROM public.system_work_queue_items
        WHERE source_kind = v_source_kind AND source_id = v_source_id
          AND (v_source_lookup_org IS NULL OR organization_id = v_source_lookup_org)
        FOR UPDATE;
      EXCEPTION
        WHEN no_data_found THEN RAISE EXCEPTION 'System work item not found' USING ERRCODE = '42501';
        WHEN too_many_rows THEN RAISE EXCEPTION 'System work item source is ambiguous' USING ERRCODE = '42501';
      END;
      v_org := v_item.organization_id;
      v_dedupe_scope := format('tenant:%s:source:%s:%s', v_org, v_source_kind, v_source_id);
    ELSE
      RAISE EXCEPTION 'item_id is required' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT action INTO v_existing_action FROM public.system_work_action_log
  WHERE dedupe_scope = v_dedupe_scope AND idempotency_key = v_key;
  IF FOUND THEN
    IF v_existing_action = v_action THEN RETURN jsonb_build_object('ok', true, 'status', 'already_applied'); END IF;
    RAISE EXCEPTION 'Idempotency key is already used for another action' USING ERRCODE = '23505';
  END IF;

  -- A repeated key returns its original result even after the item changes state.
  IF v_action = 'retry' AND v_item.status NOT IN ('failed', 'dlq') THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'item_not_retryable'));
  END IF;
  IF v_action IN ('cancel', 'quarantine') AND v_item.status NOT IN ('queued', 'failed', 'dlq') THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'item_not_actionable'));
  END IF;

  INSERT INTO public.system_work_action_log(organization_id, item_id, worker_name, dedupe_scope, action, reason, idempotency_key, actor_user_id)
  VALUES (CASE WHEN v_action IN ('pause_worker','resume_worker','policy_upsert') THEN NULL ELSE v_org END,
    v_item.id, v_worker, v_dedupe_scope, v_action, v_reason, v_key, auth.uid())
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
    INSERT INTO public.system_work_worker_state(worker_name, paused, reason, changed_by, changed_at)
    VALUES (v_worker, v_action = 'pause_worker', v_reason, auth.uid(), now())
    ON CONFLICT (worker_name) DO UPDATE SET paused = EXCLUDED.paused, reason = EXCLUDED.reason,
      changed_by = EXCLUDED.changed_by, changed_at = EXCLUDED.changed_at;
  ELSIF v_action = 'policy_upsert' THEN
    INSERT INTO public.system_work_noisy_neighbor_policy(scope_type, scope_id, queue_key, max_inflight, max_per_minute, enabled)
    VALUES (v_policy_scope_type, v_policy_scope_id, v_policy_queue_key, GREATEST(COALESCE((p_args->>'max_inflight')::int,100),1),
      GREATEST(COALESCE((p_args->>'max_per_minute')::int,600),1), COALESCE((p_args->>'enabled')::boolean,true))
    ON CONFLICT (scope_type, scope_id, queue_key) DO UPDATE SET max_inflight = EXCLUDED.max_inflight,
      max_per_minute = EXCLUDED.max_per_minute, enabled = EXCLUDED.enabled, updated_at = now();
  ELSE
    PERFORM public.system_work_apply_source_action_v1(v_source_kind, v_source_id, v_org, v_action, v_reason);
    UPDATE public.system_work_queue_items SET status = CASE v_action WHEN 'retry' THEN 'queued' WHEN 'cancel' THEN 'cancelled' ELSE 'quarantined' END,
      reason_code = CASE v_action WHEN 'cancel' THEN 'cancelled_by_operator' WHEN 'quarantine' THEN 'quarantined_by_operator' END,
      reason_detail = v_reason, available_at = now(), attempts = CASE WHEN v_action = 'retry' THEN attempts + 1 ELSE attempts END, updated_at = now()
    WHERE organization_id = v_org
      AND source_kind = v_source_kind
      AND source_id = v_source_id;
  END IF;
  RETURN jsonb_build_object('ok', true, 'status', v_action || '_applied', 'action_id', v_action_id);
END;
$function$;

-- Every database worker calls check_throttle. This is the shared eligibility gate for the operator pause state.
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
REVOKE ALL ON FUNCTION public.system_work_sync_queue_projection_v1(), public.system_work_apply_source_action_v1(text, uuid, uuid, text, text), public.system_work_apply_source_action_v1(text, uuid, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.system_work_sync_queue_projection_v1(), public.system_work_apply_source_action_v1(text, uuid, uuid, text, text), public.system_work_apply_source_action_v1(text, uuid, text, text) TO service_role;

-- Tenant reads are side-effect-free. Platform operators retain the explicit
-- on-demand refresh behavior, while the worker-only sync remains unreachable
-- from tenant scope.
CREATE OR REPLACE FUNCTION public.ui_system_work_v1(p_args jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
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
    PERFORM public.system_work_sync_queue_projection_v1();

    -- Preserve the platform-only scheduled-job contract from ui_background_work_v1.
    WITH runs AS (
      SELECT DISTINCT ON (d.jobid) d.jobid, d.status, d.start_time, d.end_time
      FROM (SELECT * FROM cron.job_run_details ORDER BY runid DESC LIMIT 2000) d
      ORDER BY d.jobid, d.runid DESC
    ), workers AS (
      SELECT wr.worker_name, wr.is_active AND COALESCE(cc.enabled, true) AS enabled,
        cc.interval_seconds, cc.last_run_at, wr.schedule
      FROM public.worker_registry wr
      LEFT JOIN public.cron_config cc ON cc.worker_name = wr.worker_name
    ), jobs AS (
      SELECT COALESCE(w.worker_name, j.jobname) AS name,
        COALESCE(j.schedule, w.schedule) AS schedule,
        COALESCE(w.enabled, true) AND COALESCE(j.active, true) AS enabled,
        w.interval_seconds, GREATEST(w.last_run_at, r.start_time) AS last_run_at,
        r.status AS last_status,
        round(extract(epoch FROM r.end_time - r.start_time) * 1000)::integer AS last_duration_ms
      FROM cron.job j
      FULL JOIN workers w
        ON regexp_replace(j.jobname, '(_worker)?(_tick)?$', '') = regexp_replace(w.worker_name, '_worker$', '')
      LEFT JOIN runs r ON r.jobid = j.jobid
    )
    SELECT jsonb_agg(jsonb_build_object(
      'id', name, 'schedule', schedule, 'interval_seconds', interval_seconds,
      'last_run_at', last_run_at, 'last_duration_ms', last_duration_ms,
      'status', CASE
        WHEN NOT enabled THEN 'off'
        WHEN last_status = 'failed' THEN 'failed'
        WHEN last_run_at < now() - make_interval(secs => GREATEST(interval_seconds * 3, 600)) THEN 'late'
        WHEN last_run_at IS NULL THEN 'unknown'
        ELSE 'ok'
      END
    ) ORDER BY name) INTO v_jobs
    FROM jobs;
  END IF;

  WITH visible AS MATERIALIZED (
    SELECT q.id, q.organization_id, q.queue_key, q.worker_name, q.status, q.reason_code,
      q.attempts, q.created_at, q.updated_at, q.source_kind, q.source_id
    FROM public.system_work_queue_items q
    WHERE (v_platform OR q.organization_id = v_org)
      AND (v_queue IS NULL OR q.queue_key = v_queue)
      AND (v_status IS NULL OR q.status = v_status)
    ORDER BY q.created_at DESC, q.id DESC LIMIT 1000
  ), dlq AS (
    SELECT jsonb_agg(jsonb_build_object('id', id, 'queue_key', queue_key, 'worker_name', worker_name,
      'status', status, 'attempts', attempts, 'reason_code', reason_code,
      'created_at', created_at, 'updated_at', updated_at,
      'source_kind', source_kind, 'source_id', source_id,
      'organization_id', CASE WHEN v_platform THEN organization_id END)
      ORDER BY created_at DESC, id DESC) AS rows
    FROM visible WHERE status IN ('dlq','quarantined','failed') AND source_kind IS NOT NULL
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
      'reason', reason, 'changed_at', changed_at) ORDER BY worker_name) AS rows
    FROM public.system_work_worker_state WHERE v_platform
  ), policies AS (
    SELECT jsonb_agg(jsonb_build_object('scope_type', scope_type, 'scope_id',
      CASE WHEN v_platform THEN scope_id END, 'queue_key', queue_key,
      'max_inflight', max_inflight, 'max_per_minute', max_per_minute, 'enabled', enabled)
      ORDER BY scope_type, queue_key) AS rows
    FROM public.system_work_noisy_neighbor_policy
    WHERE v_platform OR (scope_type = 'tenant' AND scope_id = v_org) OR scope_type = 'system'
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
