-- Ingress already started the entry (and sometimes a child) before committing
-- its ACK. Schedule ready runs, never dequeue an unrelated raw pending payload.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- Reject an incomplete deployment before replacing any production workers.
SELECT 'public.system_work_try_lock_v1(text,uuid)'::regprocedure,
       'public.system_work_capacity_v1(text,uuid,integer,integer)'::regprocedure,
       'public.system_work_charge_v1(text,uuid,integer)'::regprocedure;

-- start_workflow_run defaults entry_point to webhook even for ordinary jobs.
-- A claimed webhook identity must never fall through to the unrestricted lane.
CREATE FUNCTION public.workflow_is_ordinary_v1(p_run public.workflow_runs)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT NULLIF(p_run.context->>'webhook_id', '') IS NULL
     AND NULLIF(p_run.context#>>'{workflow,context_patch,webhook_id}', '') IS NULL
     AND NOT EXISTS (
       SELECT FROM public.webhook_inbox i
       WHERE i.workflow_run_id = p_run.id
          OR i.workflow_run_id = public.mapping_studio_try_uuid_v1(p_run.metadata->>'started_by_run_id')
     );
$function$;
REVOKE ALL ON FUNCTION public.workflow_is_ordinary_v1(public.workflow_runs)
  FROM PUBLIC, anon, authenticated, service_role;

-- The processor also polls outstanding operations and finalizes runs without
-- a next step. A future retry alone is never a reason to spend a token.
CREATE FUNCTION public.workflow_processor_ready_v1(p_run public.workflow_runs)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT p_run.workflow_status IN ('pending', 'in_progress') AND (
    EXISTS (
      SELECT FROM public.workflow_run_steps s WHERE s.workflow_run_id = p_run.id
        AND ((s.step_status = 'pending' AND s.run_at <= now())
          OR (s.step_status = 'in_progress' AND s.operation_completed_at IS NULL))
    ) OR (
      (p_run.current_step_id IS NULL OR (p_run.workflow_status = 'in_progress' AND p_run.completed_at IS NULL))
      AND NOT EXISTS (
        SELECT FROM public.workflow_run_steps s WHERE s.workflow_run_id = p_run.id
          AND s.step_status = 'pending'
      )
    )
  );
$function$;
REVOKE ALL ON FUNCTION public.workflow_processor_ready_v1(public.workflow_runs)
  FROM PUBLIC, anon, authenticated, service_role;

-- A workflow lease can cover an entry or child even after the ACK changed
-- processing_status. Count every unexpired reservation, including raw claims.
CREATE INDEX webhook_workflow_active_lease_idx
  ON public.webhook_inbox (organization_id, queue_lease_expires_at)
  WHERE queue_lease_expires_at IS NOT NULL;

CREATE OR REPLACE FUNCTION public.async_queue_active_count_v1(p_queue_name text, p_organization_id uuid)
RETURNS integer LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp AS $$
BEGIN
  IF p_queue_name = 'outbound_calls' THEN
    RETURN (SELECT count(*) FROM public.outbound_calls
      WHERE organization_id = p_organization_id AND status = 'pending'
        AND renderer_credential_ref IS NULL AND lease_expires_at > now());
  ELSIF p_queue_name = 'webhook_inbox' THEN
    RETURN (SELECT count(*) FROM public.webhook_inbox
      WHERE organization_id = p_organization_id AND queue_lease_expires_at > now());
  ELSIF p_queue_name = 'tabular_import' THEN
    RETURN (SELECT count(*) FROM public.tabular_import_runs
      WHERE organization_id = p_organization_id AND status = 'processing' AND queue_lease_expires_at > now());
  END IF;
  RETURN 0;
END;
$$;

REVOKE ALL ON FUNCTION public.async_queue_active_count_v1(TEXT, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.async_queue_active_count_v1(TEXT, UUID) TO service_role;

-- Walk persisted parent links back to this inbox. UNION terminates cycles.
-- Nested starts must be confirmed by the completed parent step, not a
-- workflow id copied through user-supplied context.
CREATE FUNCTION public.webhook_run_belongs_v1(p_run uuid, p_inbox public.webhook_inbox)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO pg_catalog, pg_temp AS $$
  WITH RECURSIVE lineage(id) AS (
    SELECT r.id FROM public.workflow_runs r WHERE r.id = p_run
      AND r.context->>'webhook_id' = p_inbox.id::text
      AND r.context->>'organization_id' = p_inbox.organization_id::text
    UNION
    SELECT parent.id FROM lineage l JOIN public.workflow_runs child ON child.id = l.id
    JOIN public.workflow_runs parent ON parent.id = public.mapping_studio_try_uuid_v1(child.metadata->>'started_by_run_id')
    WHERE child.id <> p_inbox.workflow_run_id
      AND parent.context->>'webhook_id' = p_inbox.id::text
      AND parent.context->>'organization_id' = p_inbox.organization_id::text
      AND ((parent.id = p_inbox.workflow_run_id AND parent.context->>'followup_workflow_run_id' = child.id::text)
        OR EXISTS (SELECT FROM public.workflow_run_steps s WHERE s.workflow_run_id = parent.id
          AND s.workflow_template_step_id::text = child.metadata->>'started_by_step_id'
          AND s.handler_key = 'start_workflow' AND s.step_status = 'completed'
          AND s.operation_result->>'child_workflow_run_id' = child.id::text))
  )
  SELECT EXISTS (SELECT FROM lineage WHERE id = p_inbox.workflow_run_id);
$$;
REVOKE ALL ON FUNCTION public.webhook_run_belongs_v1(uuid, public.webhook_inbox)
  FROM PUBLIC, anon, authenticated, service_role;

-- Both scheduled workers share the raw queue's tenant clock, policy, leases
-- and token account. A failed step that raises leaves its reservation to
-- expire. A successful fenced progression clears it in the same transaction.
CREATE FUNCTION public.claim_webhook_workflows_v1(
  p_limit integer, p_paused text[], p_engine boolean, p_target uuid, p_excluded uuid[]
)
RETURNS SETOF jsonb LANGUAGE plpgsql SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  candidate record;
  account public.async_queue_fairness_state%ROWTYPE;
  claim jsonb;
  skipped uuid[] := '{}';
  active_leases integer;
  due_step uuid;
  reset_window boolean;
  claimed integer := 0;
BEGIN
  IF COALESCE(p_limit, 0) <= 0 THEN RETURN; END IF;

  -- Project each tenant's successive turns at 1/weight intervals. Resolve
  -- settings once per eligible tenant, not once per row in a noisy backlog.
  FOR candidate IN
    WITH ready AS MATERIALIZED (
      SELECT r.id, i.id AS inbox_id, i.organization_id AS org, r.xmin AS run_version,
             i.xmin AS inbox_version, entry.xmin AS entry_version, i.webhook_source_id,
             i.created_at, r.created_at AS run_created, r.id <> entry.id AS child
      FROM public.workflow_runs r
      JOIN public.webhook_inbox i ON i.id = public.mapping_studio_try_uuid_v1(r.context->>'webhook_id')
      JOIN public.webhook_sources src ON src.id = i.webhook_source_id AND src.organization_id = i.organization_id
      JOIN public.workflow_runs entry ON entry.id = i.workflow_run_id
      WHERE r.workflow_status IN ('pending', 'in_progress', 'waiting')
        AND r.context->>'webhook_id' IS NOT NULL
        AND (p_target IS NULL OR r.id = p_target)
        AND NOT (r.id = ANY(COALESCE(p_excluded, '{}'::uuid[])))
        AND (i.lease_expires_at IS NULL OR i.lease_expires_at <= now())
        AND (i.queue_lease_expires_at IS NULL OR i.queue_lease_expires_at <= now())
        AND (p_paused IS NULL OR (i.organization_id::text = ANY(p_paused)) IS NOT TRUE)
        AND public.webhook_run_belongs_v1(r.id, i)
        -- Match progress_workflow_run_base's sequence gate. A later step
        -- may already be due behind a deferred first step. Never charge polls.
        AND NOT EXISTS (SELECT FROM public.workflow_run_steps s WHERE s.workflow_run_id = r.id
                        AND s.step_status = 'in_progress' AND s.operation_completed_at IS NULL)
        AND COALESCE((
          SELECT s.run_at <= now() FROM public.workflow_run_steps s
          WHERE s.workflow_run_id = r.id AND s.step_status = 'pending'
          ORDER BY s.sequence_order LIMIT 1
        ), NOT p_engine AND public.workflow_processor_ready_v1(r))
    ), tenants AS MATERIALIZED (
      SELECT org, public.async_queue_policy_v1(org, 'webhook_inbox') AS policy
      FROM (SELECT DISTINCT org FROM ready) t
    ), clocks AS (
      SELECT t.*, s.last_claimed_at, COALESCE(s.virtual_finish, 0) AS finish,
             round(1 / (t.policy->>'weight')::numeric, 12) AS quantum
      FROM tenants t LEFT JOIN public.async_queue_fairness_state s
        ON s.organization_id = t.org AND s.queue_name = 'webhook_inbox'
      WHERE t.policy IS NOT NULL
    ), starts AS (
      -- Continuously ready tenants cannot lag the latest service start.
      SELECT *, max(finish - quantum) OVER () AS latest_start FROM clocks
    ), ranked AS (
      -- Let a returning tenant start one turn before the next earned turn.
      SELECT *, min(finish) FILTER (WHERE finish >= latest_start) OVER () - min(quantum) OVER () AS floor
      FROM starts
    ), turns AS (
      SELECT r.*, c.policy, c.last_claimed_at, c.floor, c.quantum,
             greatest(c.finish, c.floor) + (row_number() OVER (
               PARTITION BY r.org ORDER BY r.created_at, r.inbox_id, r.child, r.run_created, r.id
             ) - 1) * c.quantum AS turn
      FROM ready r JOIN ranked c USING (org)
    )
    SELECT * FROM turns ORDER BY turn, last_claimed_at NULLS FIRST, org
  LOOP
    CONTINUE WHEN candidate.org = ANY(skipped);
    IF public.system_work_try_lock_v1('events_received', candidate.org) IS NOT TRUE THEN
      skipped := array_append(skipped, candidate.org);
      CONTINUE;
    END IF;
    IF NOT EXISTS (SELECT FROM public.async_queue_fairness_state
                   WHERE organization_id = candidate.org AND queue_name = 'webhook_inbox') THEN
      INSERT INTO public.async_queue_fairness_state (organization_id, queue_name)
      VALUES (candidate.org, 'webhook_inbox') ON CONFLICT DO NOTHING;
    END IF;
    SELECT * INTO account FROM public.async_queue_fairness_state
    WHERE organization_id = candidate.org AND queue_name = 'webhook_inbox'
    FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN
      skipped := array_append(skipped, candidate.org);
      CONTINUE;
    END IF;

    -- A new statement after the lock sees reservations committed by the prior holder.
    SELECT public.async_queue_active_count_v1('webhook_inbox', candidate.org) INTO active_leases;
    reset_window := now() >= account.window_started_at
      + make_interval(secs => (candidate.policy->>'window_seconds')::integer);
    IF (NOT reset_window AND account.tokens_used >= (candidate.policy->>'tokens')::integer)
       OR active_leases >= (candidate.policy->>'max_concurrency')::integer
       OR public.system_work_capacity_v1('events_received', candidate.org, active_leases, 1) IS DISTINCT FROM 1 THEN
      skipped := array_append(skipped, candidate.org);
      CONTINUE;
    END IF;

    -- Recheck versions after ranking. Never charge a locked, changed or
    -- externally leased job, or let it hide another ready job for this tenant.
    PERFORM 1 FROM public.workflow_runs r
    JOIN public.webhook_inbox i ON i.id = candidate.inbox_id
    JOIN public.workflow_runs entry ON entry.id = i.workflow_run_id
    JOIN public.webhook_sources src ON src.id = i.webhook_source_id AND src.organization_id = candidate.org
    WHERE r.id = candidate.id AND r.xmin = candidate.run_version AND i.xmin = candidate.inbox_version
      AND entry.xmin = candidate.entry_version AND i.organization_id = candidate.org
      AND i.webhook_source_id = candidate.webhook_source_id
      AND (i.queue_lease_expires_at IS NULL OR i.queue_lease_expires_at <= now())
    FOR UPDATE OF r, i, entry SKIP LOCKED FOR SHARE OF src SKIP LOCKED;
    IF NOT FOUND THEN CONTINUE; END IF;

    -- Lock exactly the canonical first step. SKIP LOCKED on the ordered
    -- query itself could select a later step and then block on the first.
    IF EXISTS (SELECT FROM public.workflow_run_steps s WHERE s.workflow_run_id = candidate.id
               AND s.step_status = 'in_progress' AND s.operation_completed_at IS NULL) THEN CONTINUE; END IF;
    SELECT s.id INTO due_step FROM public.workflow_run_steps s
    WHERE s.workflow_run_id = candidate.id AND s.step_status = 'pending' ORDER BY s.sequence_order LIMIT 1;
    IF FOUND THEN
      PERFORM 1 FROM public.workflow_run_steps s WHERE s.id = due_step AND s.step_status = 'pending'
        AND s.run_at <= now() FOR UPDATE SKIP LOCKED;
      IF NOT FOUND THEN CONTINUE; END IF;
    ELSIF p_engine THEN CONTINUE;
    END IF;
    UPDATE public.webhook_inbox i
    SET queue_lease_token = gen_random_uuid(), queue_claimed_by = 'workflow:' || candidate.id,
        queue_lease_expires_at = clock_timestamp() + interval '30 seconds'
    WHERE i.id = candidate.inbox_id
    RETURNING jsonb_build_object(
      'workflow_run_id', candidate.id, 'webhook_id', i.id, 'organization_id', i.organization_id,
      'webhook_source_id', i.webhook_source_id, 'lease_token', i.queue_lease_token
    ) INTO STRICT claim;

    PERFORM public.system_work_charge_v1('events_received', candidate.org, 1);
    UPDATE public.async_queue_fairness_state
    SET virtual_finish = greatest(virtual_finish, candidate.floor) + candidate.quantum,
        window_started_at = CASE WHEN reset_window THEN now() ELSE window_started_at END,
        tokens_used = CASE WHEN reset_window THEN 1 ELSE tokens_used + 1 END,
        last_claimed_at = now(), updated_at = now()
    WHERE queue_name = 'webhook_inbox' AND organization_id = candidate.org;
    RETURN NEXT claim;
    claimed := claimed + 1;
    EXIT WHEN claimed >= p_limit;
  END LOOP;
END;
$function$;
REVOKE ALL ON FUNCTION public.claim_webhook_workflows_v1(integer, text[], boolean, uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;

-- Check the same reservation on both sides of progression. A failed fence
-- raises inside the caller's subtransaction so no workflow result survives it.
CREATE FUNCTION public.webhook_workflow_lease_v1(p_claim jsonb, p_run uuid, p_release boolean)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  inbox uuid;
BEGIN
  SELECT i.id INTO inbox
  FROM public.webhook_inbox i
  JOIN public.webhook_sources src ON src.id = i.webhook_source_id AND src.organization_id = i.organization_id
  WHERE i.id = (p_claim->>'webhook_id')::uuid
    AND i.organization_id = (p_claim->>'organization_id')::uuid
    AND i.webhook_source_id = (p_claim->>'webhook_source_id')::uuid
    AND i.queue_lease_token = (p_claim->>'lease_token')::uuid
    AND i.queue_claimed_by = 'workflow:' || p_run
    AND i.queue_lease_expires_at > clock_timestamp()
    AND (i.lease_expires_at IS NULL OR i.lease_expires_at <= now())
    AND p_run = (p_claim->>'workflow_run_id')::uuid
    AND public.webhook_run_belongs_v1(p_run, i)
  FOR UPDATE OF i;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'webhook workflow lease lost' USING ERRCODE = '55000';
  END IF;
  IF p_release THEN
    UPDATE public.webhook_inbox
    SET queue_lease_expires_at = NULL, queue_lease_token = NULL, queue_claimed_by = NULL
    WHERE id = inbox;
    -- Reclaimed pending deliveries are now owned by the workflow. Do not
    -- re-offer the same payload to the raw queue or overwrite handler results.
    UPDATE public.webhook_inbox SET processing_status = 'in_progress'
    WHERE id = inbox AND processing_status = 'pending';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.webhook_workflow_lease_v1(jsonb, uuid, boolean)
  FROM PUBLIC, anon, authenticated, service_role;

-- Outbound completion has already persisted the response. Its passive kick
-- must leave the next webhook step to a worker with a fresh reservation.
CREATE OR REPLACE FUNCTION public.progress_workflow_run(p_workflow_run_id uuid, p_operation_result jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER
SET search_path TO public, workflow_handlers, extensions, pg_temp AS $$
DECLARE
  step_id uuid;
  operation text;
  poll_seconds integer;
  started timestamptz := clock_timestamp();
  passive boolean := COALESCE(p_operation_result, '{}') = '{}'::jsonb;
BEGIN
  IF passive AND public.workflow_run_paused_v1(p_workflow_run_id) THEN
    RETURN jsonb_build_object('workflow_run_id', p_workflow_run_id, 'status', 'blocked', 'reason', 'organization_paused');
  END IF;
  SELECT s.id, s.operation_name INTO step_id, operation FROM public.workflow_run_steps s
  WHERE s.workflow_run_id = p_workflow_run_id AND s.step_status = 'in_progress' AND s.operation_completed_at IS NULL
  ORDER BY s.sequence_order LIMIT 1;
  IF FOUND THEN
    BEGIN
      poll_seconds := (public.resolve_settings('workflow_defaults', 'global', NULL)->>'poll_seconds')::integer;
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN poll_seconds := 60;
    END;
    RETURN jsonb_strip_nulls(jsonb_build_object('workflow_run_id', p_workflow_run_id, 'status', 'waiting',
      'reason', 'step_in_progress', 'in_progress_step_id', step_id, 'in_progress_operation', operation,
      'next_run_at', started + make_interval(secs => least(greatest(COALESCE(poll_seconds, 60), 15), 300))));
  END IF;
  IF EXISTS (SELECT FROM public.workflow_run_steps s WHERE s.workflow_run_id = p_workflow_run_id AND s.step_status = 'pending') THEN
    IF EXISTS (SELECT FROM public.workflow_runs WHERE id = p_workflow_run_id AND workflow_status = 'completed') THEN
      UPDATE public.workflow_runs SET workflow_status = 'in_progress', completed_at = NULL, updated_at = started
      WHERE id = p_workflow_run_id AND workflow_status = 'completed';
    END IF;
    IF passive AND EXISTS (
      SELECT FROM public.workflow_runs r JOIN public.workflow_run_steps s ON s.workflow_run_id = r.id
      WHERE r.id = p_workflow_run_id AND r.workflow_status IN ('pending','in_progress','waiting')
        AND NULLIF(r.context->>'webhook_id','') IS NOT NULL
        AND s.operation_completed_at IS NOT NULL AND s.operation_result ?| ARRAY['outbound_call_id','response_status_code']
    ) THEN
      RETURN jsonb_build_object('workflow_run_id', p_workflow_run_id, 'status', 'waiting', 'reason', 'webhook_queue');
    END IF;
  END IF;
  RETURN public.progress_workflow_run_base(p_workflow_run_id, p_operation_result);
END;
$$;

-- Only the owner can consume a lease. Claiming already excluded polls, future
-- retries and terminal runs. Check pause and fencing again before dispatch.
CREATE FUNCTION public.progress_webhook_claim_v1(claim jsonb, run_id uuid, inline_ack boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE result jsonb;
BEGIN
  PERFORM public.webhook_workflow_lease_v1(claim, run_id, false);
  IF public.workflow_run_paused_v1(run_id) OR EXISTS (SELECT FROM public.workflow_run_steps s
      WHERE s.workflow_run_id = run_id AND s.step_status = 'in_progress' AND s.operation_completed_at IS NULL)
  THEN RAISE EXCEPTION 'webhook workflow no longer ready'; END IF;
  result := public.progress_workflow_run_base(run_id, '{}');
  IF inline_ack AND NOT EXISTS (SELECT FROM public.workflow_run_steps s
    WHERE s.workflow_run_id = run_id AND (s.step_status = 'pending'
      OR (s.step_status = 'in_progress' AND s.operation_completed_at IS NULL))) THEN
    PERFORM public.webhook_workflow_lease_v1(claim, run_id, false);
    PERFORM public.progress_workflow_run_base(run_id, '{}');
  END IF;
  PERFORM public.webhook_workflow_lease_v1(claim, run_id, true);
  RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION public.progress_webhook_claim_v1(jsonb, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;

-- Preserve replay and HTTP readback. The claim lives outside the handler
-- exception block so a lost fence cannot refund its debit or release its lock.
CREATE OR REPLACE FUNCTION public.workflow_intake_webhook(p_token text, p_headers jsonb, p_raw_body text, p_payload jsonb DEFAULT NULL::jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$
DECLARE
  v_result jsonb := public.workflow_intake_webhook_core_v1(p_token, p_headers, p_raw_body, p_payload);
  v_webhook_id uuid := public.mapping_studio_try_uuid_v1(v_result->>'webhook_id');
  v_followup_run_id uuid := public.mapping_studio_try_uuid_v1(v_result->>'followup_workflow_run_id');
  v_source_id uuid;
  v_original_workflow_run_id uuid;
  v_response_correlation_id text;
  v_organization_id uuid;
  v_terminal_shipment_id uuid;
  v_terminal_tracking_number text;
  v_response_body jsonb;
  claim jsonb;
BEGIN
  IF NULLIF(v_result->>'workflow_run_id', '') IS NULL AND v_result->>'ack_outcome' = 'ack_replayed' THEN
    SELECT workflow_run_id INTO v_original_workflow_run_id FROM public.webhook_inbox WHERE id = v_webhook_id;
    IF v_original_workflow_run_id IS NOT NULL THEN
      v_result := v_result || jsonb_build_object('workflow_run_id', v_original_workflow_run_id);
    END IF;
  END IF;
  IF v_followup_run_id IS NOT NULL THEN
    SELECT id INTO v_source_id FROM public.get_webhook_source_by_token(p_token) LIMIT 1;
    BEGIN
      IF v_source_id IS NOT NULL AND (SELECT policy#>>'{workflow,launch_mode}'
          FROM public.resolve_webhook_ingest_policy(v_source_id) LIMIT 1) = 'sync_only' THEN
        SELECT q INTO claim FROM public.claim_webhook_workflows_v1(
          1, public.paused_organization_ids_v1(), false, v_followup_run_id, '{}') q;
        v_result := v_result || jsonb_build_object('followup_sync', false);
        IF claim IS NOT NULL THEN
          BEGIN
            IF (claim->>'webhook_id')::uuid IS DISTINCT FROM v_webhook_id
               OR (claim->>'webhook_source_id')::uuid IS DISTINCT FROM v_source_id THEN
              RAISE EXCEPTION 'webhook follow-up ownership mismatch';
            END IF;
            PERFORM public.progress_webhook_claim_v1(claim, v_followup_run_id, true);
            v_result := v_result || jsonb_build_object('followup_sync', true);
          EXCEPTION WHEN others THEN
            v_result := v_result || jsonb_build_object('followup_sync_error', SQLERRM);
          END;
        END IF;
      END IF;
    EXCEPTION WHEN others THEN
      v_result := v_result || jsonb_build_object('followup_sync_error', SQLERRM);
    END;
  END IF;
  SELECT wi.correlation_id, wi.organization_id INTO v_response_correlation_id, v_organization_id
  FROM public.webhook_inbox wi WHERE wi.id = v_webhook_id;
  v_response_correlation_id := COALESCE(NULLIF(v_response_correlation_id, ''), NULLIF(v_result->>'correlation_id', ''),
    NULLIF(v_result#>>'{body,correlation_id}', ''), NULLIF(v_result#>>'{body,webhook,correlation_id}', ''));
  IF v_response_correlation_id IS NOT NULL THEN
    v_result := v_result || jsonb_build_object('correlation_id', v_response_correlation_id);
    IF jsonb_typeof(v_result->'body') = 'object' THEN
      v_result := jsonb_set(v_result, '{body,correlation_id}', to_jsonb(v_response_correlation_id));
    END IF;
    IF jsonb_typeof(v_result#>'{body,webhook}') = 'object' THEN
      v_result := jsonb_set(v_result, '{body,webhook,correlation_id}', to_jsonb(v_response_correlation_id));
    END IF;
  END IF;
  IF v_webhook_id IS NOT NULL AND jsonb_typeof(v_result->'body') = 'object' THEN
    SELECT wid.shipment_id, wid.tracking_number INTO v_terminal_shipment_id, v_terminal_tracking_number
    FROM public.v_webhook_inbox_directory wid WHERE wid.id = v_webhook_id AND wid.is_terminal IS TRUE AND wid.shipment_id IS NOT NULL LIMIT 1;
    IF v_terminal_shipment_id IS NOT NULL THEN
      v_response_body := (v_result->'body') - 'planned_resource';
      v_result := jsonb_set(v_result, '{body}', v_response_body || jsonb_build_object('resource', jsonb_strip_nulls(
        jsonb_build_object('type','shipment','id',v_terminal_shipment_id,'tracking_number',v_terminal_tracking_number))));
    ELSIF jsonb_typeof(v_result#>'{body,resource}') = 'object' AND v_result#>>'{body,status}' IN ('accepted','accepted_async') THEN
      v_result := jsonb_set(v_result, '{body,planned_resource}', v_result#>'{body,resource}');
      v_result := v_result #- '{body,resource}';
    END IF;
    UPDATE public.webhook_inbox
       SET ack_body = v_result->'body'
     WHERE id = v_webhook_id
       AND ack_body IS DISTINCT FROM v_result->'body';

    UPDATE public.decision_log
       SET decision_inputs = jsonb_set(COALESCE(decision_inputs, '{}'::jsonb), '{body}', v_result->'body', TRUE)
     WHERE resource_type = 'webhook_inbox'
       AND resource_id = v_webhook_id
       AND decision_category = 'http_response_emitted'
       AND COALESCE(decision_inputs->'body', 'null'::jsonb) IS DISTINCT FROM v_result->'body';
  END IF;

  IF v_webhook_id IS NOT NULL AND v_followup_run_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM public.decision_log dl WHERE dl.resource_type = 'webhook_inbox' AND dl.resource_id = v_webhook_id
      AND dl.decision_outcome = 'workflow_enqueued'
      AND COALESCE(dl.decision_inputs->>'followup_workflow_run_id', dl.decision_inputs->>'workflow_run_id') = v_followup_run_id::text
  ) THEN
    PERFORM public.log_decision(p_organization_id := v_organization_id, p_decision_category := 'webhook_processing',
      p_resource_type := 'webhook_inbox', p_resource_id := v_webhook_id, p_decision_point := 'workflow_start',
      p_decision_outcome := 'workflow_enqueued', p_performed_by_system := 'workflow_intake_webhook',
      p_correlation_id := NULLIF(v_response_correlation_id, '')::uuid, p_decision_reason := NULL,
      p_decision_inputs := jsonb_build_object('workflow_run_id', v_followup_run_id, 'followup_workflow_run_id', v_followup_run_id,
        'entry_workflow_run_id', NULLIF(v_result->>'workflow_run_id', ''), 'source', 'workflow_intake_webhook_wrapper'));
  END IF;
  RETURN v_result;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.workflow_intake_webhook(TEXT, JSONB, TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workflow_intake_webhook(TEXT, JSONB, TEXT, JSONB) TO edge_webhook_role;
GRANT EXECUTE ON FUNCTION public.workflow_intake_webhook(TEXT, JSONB, TEXT, JSONB) TO service_role;

CREATE OR REPLACE FUNCTION public.run_webhook_processor_worker()
RETURNS json LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, workflow_handlers, extensions, pg_temp
AS $function$
DECLARE
  v_paused text[] := public.paused_organization_ids_v1();
  v_throttle record;
  v_context uuid;
  v_items_processed integer := 0;
  v_error boolean := false;
  v_run uuid;
  v_batch jsonb[] := '{}';
  v_claim jsonb;
  v_reserved integer;
  ordinary CURSOR FOR
    SELECT r.id FROM public.workflow_runs r
    WHERE r.workflow_status IN ('pending', 'in_progress')
      AND public.workflow_is_ordinary_v1(r)
      AND (v_paused IS NULL OR (public.workflow_run_organization_v1(r.context, r.workflow_template_id)
           = ANY(v_paused)) IS NOT TRUE)
      AND public.workflow_processor_ready_v1(r)
    ORDER BY r.created_at, r.id FOR UPDATE SKIP LOCKED;
BEGIN
  SELECT * INTO v_throttle FROM public.check_throttle('webhook_processor_worker');
  IF NOT v_throttle.should_run THEN
    RETURN json_build_object('status', 'throttled', 'reason', v_throttle.reason);
  END IF;
  v_context := public.create_request_context('webhook_processor_worker');

  -- Split saturated ticks and give unused capacity back to either lane.
  -- For single-slot ticks yield after a webhook won the previous tick.
  v_reserved := v_throttle.batch_size / 2;
  IF v_throttle.batch_size = 1 AND EXISTS (
    SELECT FROM public.cron_config c JOIN public.async_queue_fairness_state a ON a.last_claimed_at = c.last_run_at
    WHERE c.worker_name = 'webhook_processor_worker' AND a.queue_name = 'webhook_inbox'
  ) THEN v_reserved := 1; END IF;
  OPEN ordinary;
  WHILE cardinality(v_batch) < v_reserved LOOP
    FETCH ordinary INTO v_run;
    EXIT WHEN NOT FOUND;
    v_batch := array_append(v_batch, jsonb_build_object('workflow_run_id', v_run));
  END LOOP;
  v_batch := v_batch || ARRAY(SELECT public.claim_webhook_workflows_v1(
    v_throttle.batch_size - cardinality(v_batch), v_paused, false, NULL, '{}'));
  WHILE cardinality(v_batch) < v_throttle.batch_size LOOP
    FETCH ordinary INTO v_run;
    EXIT WHEN NOT FOUND;
    v_batch := array_append(v_batch, jsonb_build_object('workflow_run_id', v_run));
  END LOOP;
  CLOSE ordinary;

  FOREACH v_claim IN ARRAY v_batch LOOP
    v_run := (v_claim->>'workflow_run_id')::uuid;
    BEGIN
      IF v_claim ? 'lease_token' THEN PERFORM public.progress_webhook_claim_v1(v_claim, v_run, false);
      ELSE PERFORM public.progress_workflow_run(v_run);
      END IF;
      v_items_processed := v_items_processed + 1;
    EXCEPTION WHEN OTHERS THEN
      v_error := true;
    END;
  END LOOP;
  PERFORM public.complete_request_context(v_context, v_error, v_items_processed);
  PERFORM public.update_cron_config('webhook_processor_worker');
  RETURN json_build_object('status', 'completed', 'items_processed', v_items_processed, 'error', v_error);
END;
$function$;

REVOKE ALL ON FUNCTION public.run_webhook_processor_worker() FROM PUBLIC, anon, authenticated;

-- The engine runs in a separate cron transaction per step. Preserve ordinary
-- priority and directed continuation without bypassing the tenant account.
CREATE OR REPLACE FUNCTION public.run_workflow_engine_worker_step_v1(p_workflow_run_id uuid DEFAULT NULL::uuid, p_excluded_run_ids uuid[] DEFAULT ARRAY[]::uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_paused text[] := public.paused_organization_ids_v1();
  v_run_id uuid;
  v_progress jsonb;
  v_claim jsonb;
BEGIN
  SELECT wr.id INTO v_run_id FROM public.workflow_runs wr
  WHERE wr.workflow_status IN ('pending', 'in_progress', 'waiting')
    AND public.workflow_is_ordinary_v1(wr)
    AND (p_workflow_run_id IS NULL OR wr.id = p_workflow_run_id)
    AND NOT (wr.id = ANY(COALESCE(p_excluded_run_ids, ARRAY[]::uuid[])))
    AND (v_paused IS NULL OR public.workflow_run_organization_v1(wr.context, wr.workflow_template_id) = ANY (v_paused) IS NOT TRUE)
    AND EXISTS (
      SELECT FROM public.workflow_run_steps wrs
      WHERE wrs.workflow_run_id = wr.id AND wrs.step_status = 'pending' AND wrs.run_at <= now()
    )
  ORDER BY CASE wr.workflow_status WHEN 'in_progress' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END,
           wr.updated_at ASC, wr.created_at ASC
  LIMIT 1 FOR UPDATE SKIP LOCKED;

  IF v_run_id IS NULL THEN
    SELECT q INTO v_claim
    FROM public.claim_webhook_workflows_v1(1, v_paused, true, p_workflow_run_id, p_excluded_run_ids) q;
    v_run_id := (v_claim->>'workflow_run_id')::uuid;
  END IF;
  IF v_run_id IS NULL THEN
    RETURN jsonb_build_object('status', 'idle', 'items_processed', 0, 'error_occurred', false);
  END IF;
  BEGIN
    v_progress := CASE WHEN v_claim IS NULL THEN public.progress_workflow_run(v_run_id)
                       ELSE public.progress_webhook_claim_v1(v_claim, v_run_id, false) END;
  EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object('status', 'error', 'workflow_run_id', v_run_id,
      'items_processed', 0, 'error_occurred', true, 'error', SQLERRM);
  END;
  RETURN jsonb_build_object('status', 'completed', 'workflow_run_id', v_run_id,
    'items_processed', CASE WHEN v_progress ? 'step_id' THEN 1 ELSE 0 END,
    'error_occurred', false, 'progress', COALESCE(v_progress, '{}'::jsonb));
END;
$function$;

REVOKE ALL ON FUNCTION public.run_workflow_engine_worker_step_v1(uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
