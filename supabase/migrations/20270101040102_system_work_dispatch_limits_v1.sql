-- SYS-07. Requires SystemWork controls and the shared claim limiter.
-- Keep each worker's FIFO order and batch ceiling. A denied row never uses a
-- slot. Refill only when needed, excluding whole denied tenants on the next
-- pass. Admission is cached per tenant while its transaction lock is held.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- 'claimed' is transient. A started fire occupies capacity until its target
-- leaves the active set. Support the join from live runs without scanning history.
CREATE INDEX IF NOT EXISTS workflow_trigger_fires_started_target_v1
  ON public.workflow_trigger_fires (organization_id, target_workflow_run_id)
  WHERE fire_status = 'started';

-- Match close_workflow_run, including stops which never fire the event finalizer.
CREATE FUNCTION public.system_work_terminal_v1(p_status text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, pg_temp AS $function$
  SELECT p_status IN ('completed', 'failed', 'cancelled', 'canceled', 'succeeded', 'timeout', 'timed_out', 'stopped', 'skipped');
$function$;

-- Inline approvals and queued events share exactly the same lock and count.
CREATE FUNCTION public.system_work_request_capacity_v1(p_org uuid, p_requested integer)
RETURNS integer LANGUAGE plpgsql VOLATILE SET search_path TO pg_catalog, pg_temp AS $function$
DECLARE
  active_count integer;
BEGIN
  IF public.system_work_try_lock_v1('requests', p_org) IS NOT TRUE THEN RETURN 0; END IF;
  -- Count a shared run only once. Unverified links still occupy a slot.
  SELECT count(DISTINCT r.id) + count(*) FILTER (WHERE r.id IS NULL) INTO active_count
  FROM public.domain_events e LEFT JOIN public.workflow_runs r ON r.id = e.workflow_run_id
    AND public.workflow_run_organization_v1(r.context, r.workflow_template_id) = p_org::text
  WHERE e.organization_id = p_org AND e.status = 'processing'
    AND public.system_work_terminal_v1(r.workflow_status) IS NOT TRUE;
  RETURN public.system_work_capacity_v1('requests', p_org, active_count, p_requested);
END;
$function$;

-- The engine can return an existing run even after losing a concurrent insert.
-- Only the winning insert persists this attempt ID. Never infer creation from
-- timestamps, a preflight lookup, or the event ID (which survives a retry).
CREATE FUNCTION public.system_work_start_v1(p_template uuid, p_context jsonb, OUT run_id uuid, OUT leased boolean)
LANGUAGE plpgsql SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  attempt uuid := gen_random_uuid();
BEGIN
  run_id := public.start_workflow_run(p_template, p_context || jsonb_build_object('system_work_claim_id', attempt));
  SELECT COALESCE(r.context->>'system_work_claim_id' = attempt::text, false)
         AND NOT public.system_work_terminal_v1(r.workflow_status) INTO STRICT leased
  FROM public.workflow_runs r WHERE r.id = run_id AND r.workflow_template_id = p_template
    AND public.workflow_run_organization_v1(r.context, r.workflow_template_id) = p_context->>'organization_id';
END;
$function$;
REVOKE ALL ON FUNCTION public.system_work_request_capacity_v1(uuid, integer),
  public.system_work_terminal_v1(text), public.system_work_start_v1(uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role, edge_api_caller_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.system_work_request_capacity_v1(uuid, integer),
  public.system_work_terminal_v1(text), public.system_work_start_v1(uuid, jsonb) TO postgres;

CREATE OR REPLACE FUNCTION public.run_domain_events_worker()
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_paused text[] := public.paused_organization_ids_v1();
    v_throttle RECORD;
    v_context UUID;
    v_processed INT := 0;
    v_error BOOLEAN := FALSE;
    v_event RECORD;
    v_policy JSONB;
    v_template UUID;
    v_inputs jsonb;
    v_leased boolean;
    v_workflow_context JSONB;
    v_run UUID;
    v_org UUID;
    v_resolved_org UUID;
    v_left integer;
    v_allow integer;
    v_count integer;
    v_budget jsonb := '{}'::jsonb;
    v_started jsonb := '{}'::jsonb;
    v_excluded uuid[] := '{}';
    v_refill boolean;
BEGIN
    SELECT * INTO v_throttle FROM public.check_throttle('domain_events_worker');
    IF NOT v_throttle.should_run THEN
        RETURN json_build_object('status', 'throttled', 'reason', v_throttle.reason);
    END IF;

    v_context := public.create_request_context('domain_events_worker');

    v_left := v_throttle.batch_size;
    WHILE v_left > 0 LOOP
        v_refill := false;
        FOR v_event IN
            SELECT *
            FROM public.domain_events
            WHERE status = 'pending'
              AND (v_paused IS NULL OR organization_id::text = ANY (v_paused) IS NOT TRUE)
              AND organization_id <> ALL (v_excluded)
            ORDER BY created_at, id
            LIMIT v_left
            FOR UPDATE SKIP LOCKED
        LOOP
            v_org := v_event.organization_id;

            IF v_org IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations WHERE id = v_org) THEN
                v_resolved_org := NULL;

                IF v_event.resource_type IS NOT NULL AND v_event.resource_id IS NOT NULL THEN
                    BEGIN
                        v_resolved_org := public.resolve_organization_id_strict(v_event.resource_type, v_event.resource_id);
                    EXCEPTION
                        WHEN others THEN
                            v_resolved_org := NULL;
                    END;
                END IF;

                IF v_resolved_org IS NULL THEN
                    UPDATE public.domain_events
                    SET status = 'failed',
                        error_reason = 'organization_not_found',
                        processed_at = now(),
                        updated_at = now()
                    WHERE id = v_event.id;

                    v_left := v_left - 1;
                    CONTINUE;
                END IF;

                UPDATE public.domain_events
                SET organization_id = v_resolved_org,
                    updated_at = now()
                WHERE id = v_event.id;

                v_org := v_resolved_org;
                v_event.organization_id := v_resolved_org;
            END IF;

            -- Recheck the canonical tenant after repairing a stale owner.
            IF v_org::text = ANY (v_paused) OR v_org = ANY (v_excluded) THEN
                v_refill := true;
                CONTINUE;
            END IF;
            v_allow := (v_budget->>v_org::text)::integer;
            IF v_allow IS NULL THEN
                v_allow := public.system_work_request_capacity_v1(v_org, v_left);
                v_budget := jsonb_set(v_budget, ARRAY[v_org::text], to_jsonb(COALESCE(v_allow, 0)));
            END IF;
            v_count := COALESCE((v_started->>v_org::text)::integer, 0);
            IF COALESCE(v_allow, 0) <= v_count THEN
                v_excluded := array_append(v_excluded, v_org);
                v_refill := true;
                CONTINUE;
            END IF;
            v_left := v_left - 1;
            BEGIN
                v_inputs := jsonb_build_object('event_type', v_event.event_type,
                    'resource_type', v_event.resource_type, 'resource_id', v_event.resource_id);
                v_policy := public.resolve_domain_event_policy(v_org, v_event.event_type);
                v_template := NULLIF(v_policy->>'workflow_template_id', '')::UUID;
                IF v_template IS NULL THEN
                    UPDATE public.domain_events SET status = 'skipped', error_reason = 'policy_not_found',
                        processed_at = now(), updated_at = now() WHERE id = v_event.id;
                    PERFORM public.log_decision(v_org, 'domain_event', 'domain_event', v_event.id,
                        'dispatch', 'skipped', 'domain_events_worker', v_event.correlation_id,
                        v_inputs || jsonb_build_object('reason', 'policy_not_found'), NULL);
                    CONTINUE;
                END IF;

                v_workflow_context := jsonb_strip_nulls(v_inputs || jsonb_build_object(
                    'organization_id', v_org, 'domain_event_id', v_event.id, 'payload', v_event.payload,
                    'trigger_source', 'domain_event', 'correlation_id', v_event.correlation_id
                )) || jsonb_strip_nulls(COALESCE(v_policy->'context_patch', '{}'::jsonb) - 'organization_id');
                SELECT run_id, leased INTO v_run, v_leased FROM public.system_work_start_v1(v_template, v_workflow_context);
                UPDATE public.domain_events SET status = CASE WHEN v_leased THEN 'processing' ELSE 'skipped' END,
                    error_reason = CASE WHEN NOT v_leased THEN 'workflow_run_reused' END,
                    workflow_run_id = v_run, processed_at = now(), updated_at = now() WHERE id = v_event.id;
                PERFORM public.log_decision(v_org, 'domain_event', 'domain_event', v_event.id,
                    'dispatch', CASE WHEN v_leased THEN 'enqueued' ELSE 'skipped' END,
                    'domain_events_worker', v_event.correlation_id, jsonb_strip_nulls(v_inputs || jsonb_build_object(
                        'workflow_run_id', v_run, 'workflow_template_id', v_template)),
                    CASE WHEN NOT v_leased THEN 'workflow_run_reused' END);
                IF NOT v_leased THEN CONTINUE; END IF;
                v_processed := v_processed + 1;
            EXCEPTION WHEN OTHERS THEN
                v_error := TRUE;
                UPDATE public.domain_events SET status = 'failed', error_reason = SQLERRM,
                    processed_at = now(), updated_at = now() WHERE id = v_event.id;
                PERFORM public.log_decision(v_org, 'domain_event', 'domain_event', v_event.id, 'dispatch', 'error',
                    'domain_events_worker', v_event.correlation_id, v_inputs, SQLERRM);
                CONTINUE;
            END;
            v_started := jsonb_set(v_started, ARRAY[v_org::text], to_jsonb(v_count + 1));
        END LOOP;
        EXIT WHEN NOT v_refill;
    END LOOP;

    -- Charge once per tenant. A failed debit rolls back the entire tick.
    PERFORM public.system_work_charge_v1('requests', key::uuid, value::integer)
    FROM jsonb_each_text(v_started);
    PERFORM public.complete_request_context(v_context, v_error, v_processed);
    PERFORM public.update_cron_config('domain_events_worker');

    RETURN json_build_object(
        'status', 'completed',
        'items_processed', v_processed,
        'error_occurred', v_error
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.run_domain_events_worker() FROM PUBLIC, anon, authenticated, edge_api_caller_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.run_domain_events_worker() TO service_role;

CREATE OR REPLACE FUNCTION public.run_workflow_run_triggers_worker()
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_paused text[] := public.paused_organization_ids_v1();
  v_throttle RECORD;
  v_context UUID;
  v_items_processed INT := 0;
  v_error BOOLEAN := FALSE;
  v_now TIMESTAMPTZ := public.workflow_now();
  v_trigger RECORD;
  v_fire RECORD;
  v_org uuid;
  v_left integer;
  v_active integer;
  v_allow integer;
  v_count integer;
  v_budget jsonb := '{}'::jsonb;
  v_started jsonb := '{}'::jsonb;
  v_excluded uuid[] := '{}';
  v_refill boolean;
  v_source_run RECORD;
  v_scan_from TIMESTAMPTZ;
  v_max_completed_at TIMESTAMPTZ;
  v_context_payload JSONB;
  v_target_run_id UUID;
  v_leased boolean;
  v_out_of_scope CONSTANT TEXT := 'source run is outside the trigger scope';
BEGIN
  SELECT * INTO v_throttle FROM public.check_throttle('workflow_run_triggers_worker');
  IF NOT v_throttle.should_run THEN
    RETURN json_build_object('status', 'throttled', 'reason', v_throttle.reason);
  END IF;

  v_context := public.create_request_context('workflow_run_triggers_worker');

  -- 1) Insert missing fires for eligible terminal runs (no backfill; scan from created_at/watermark).
  -- The scope check comes after the batch is read, so the watermark also moves past runs outside the trigger's scope.
  FOR v_trigger IN
    SELECT *
    FROM public.workflow_run_triggers
    WHERE enabled = TRUE
    ORDER BY updated_at ASC, id ASC
    LIMIT 50
    FOR UPDATE SKIP LOCKED
  LOOP
    v_scan_from := COALESCE(v_trigger.last_scanned_completed_at, v_trigger.created_at);
    v_max_completed_at := NULL;

    WITH eligible AS (
      SELECT wr.id, wr.completed_at, wr.context
      FROM public.workflow_runs wr
      WHERE wr.workflow_template_id = v_trigger.source_workflow_template_id
        AND wr.completed_at IS NOT NULL
        AND wr.completed_at > v_scan_from
        AND wr.workflow_status = ANY(v_trigger.source_statuses)
      ORDER BY wr.completed_at ASC, wr.id ASC
      LIMIT 250
    ),
    ins AS (
      INSERT INTO public.workflow_trigger_fires (
        organization_id, workflow_run_trigger_id, source_workflow_run_id, fire_status, created_at, updated_at
      )
      SELECT v_trigger.organization_id, v_trigger.id, e.id, 'pending', now(), now()
      FROM eligible e
      LEFT JOIN public.workflow_templates wt ON wt.id = v_trigger.source_workflow_template_id
      WHERE public.workflow_run_in_scope_v1(
        e.context, wt.scope_type, wt.scope_id, v_trigger.organization_id, v_trigger.scope_type, v_trigger.scope_id
      )
      ON CONFLICT (workflow_run_trigger_id, source_workflow_run_id) DO NOTHING
      RETURNING source_workflow_run_id
    )
    SELECT max(completed_at) INTO v_max_completed_at FROM eligible;

    IF v_max_completed_at IS NOT NULL THEN
      UPDATE public.workflow_run_triggers
      SET
        last_scanned_completed_at = v_max_completed_at,
        updated_at = now()
      WHERE id = v_trigger.id;
    END IF;
  END LOOP;

  -- 2) Claim and process pending fires.
  v_left := LEAST(v_throttle.batch_size, 200);
  WHILE v_left > 0 LOOP
    v_refill := false;
    FOR v_fire IN
      SELECT f.*
      FROM public.workflow_trigger_fires f
      JOIN public.workflow_run_triggers t ON t.id = f.workflow_run_trigger_id AND t.organization_id = f.organization_id
      WHERE f.fire_status = 'pending' AND t.enabled
        AND (v_paused IS NULL OR f.organization_id::text = ANY (v_paused) IS NOT TRUE)
        AND f.organization_id <> ALL (v_excluded)
      ORDER BY f.created_at, f.id
      LIMIT v_left
      FOR UPDATE OF f SKIP LOCKED
    LOOP
      v_org := v_fire.organization_id;
      IF v_org = ANY (v_excluded) THEN
        CONTINUE;
      END IF;
      v_allow := (v_budget->>v_org::text)::integer;
      IF v_allow IS NULL THEN
        v_allow := 0;
        IF public.system_work_try_lock_v1('linked_runs', v_org) THEN
          SELECT
            (SELECT count(*) FROM public.workflow_trigger_fires f
              WHERE f.organization_id = v_org AND f.fire_status = 'claimed')
            + (SELECT count(*) FROM public.workflow_trigger_fires f
                JOIN public.workflow_runs r ON r.id = f.target_workflow_run_id
                WHERE f.organization_id = v_org AND f.fire_status = 'started'
                  AND NOT public.system_work_terminal_v1(r.workflow_status)
                  AND public.workflow_run_organization_v1(r.context, r.workflow_template_id) = v_org::text)
          INTO v_active;
          v_allow := public.system_work_capacity_v1('linked_runs', v_org, v_active, v_left);
        END IF;
        v_budget := jsonb_set(v_budget, ARRAY[v_org::text], to_jsonb(COALESCE(v_allow, 0)));
      END IF;
      v_count := COALESCE((v_started->>v_org::text)::integer, 0);
      IF COALESCE(v_allow, 0) <= v_count THEN
        v_excluded := array_append(v_excluded, v_org);
        v_refill := true;
        CONTINUE;
      END IF;
      -- A cursor can prefetch rows. Re-read the scope and owner at dispatch.
      SELECT * INTO v_trigger FROM public.workflow_run_triggers
      WHERE id = v_fire.workflow_run_trigger_id AND organization_id = v_org AND enabled;
      IF NOT FOUND THEN
        v_refill := true;
        CONTINUE;
      END IF;

      v_left := v_left - 1;
      v_items_processed := v_items_processed + 1;
      BEGIN
        UPDATE public.workflow_trigger_fires
        SET
          fire_status = 'claimed',
          claimed_at = v_now,
          claimed_by = 'workflow_run_triggers_worker',
          attempts = attempts + 1,
          last_error = NULL,
          updated_at = now()
        WHERE id = v_fire.id;

        SELECT wr.workflow_status, wr.completed_at, wr.context,
               wt.scope_type AS template_scope_type, wt.scope_id AS template_scope_id
        INTO v_source_run
        FROM public.workflow_runs wr
        LEFT JOIN public.workflow_templates wt ON wt.id = wr.workflow_template_id
        WHERE wr.id = v_fire.source_workflow_run_id
        LIMIT 1;

        -- A fire can be older than the scope check above, or its trigger can have changed since.
        IF NOT public.workflow_run_in_scope_v1(
          v_source_run.context, v_source_run.template_scope_type, v_source_run.template_scope_id,
          v_trigger.organization_id, v_trigger.scope_type, v_trigger.scope_id
        ) THEN
          UPDATE public.workflow_trigger_fires
          SET
            fire_status = 'skipped',
            last_error = v_out_of_scope,
            updated_at = now()
          WHERE id = v_fire.id;

          PERFORM public.log_decision(
            v_trigger.organization_id, 'workflow_trigger', 'workflow_trigger_fire', v_fire.id,
            'fire', 'skipped', 'workflow_run_triggers_worker', v_context,
            jsonb_build_object(
              'workflow_run_trigger_id', v_trigger.id,
              'source_workflow_run_id', v_fire.source_workflow_run_id
            ),
            v_out_of_scope
          );
          CONTINUE;
        END IF;

        v_context_payload := COALESCE(v_trigger.context_patch, '{}'::jsonb) || jsonb_build_object(
          'trigger_source', 'workflow_run_trigger',
          'trigger_type', 'workflow_run_trigger',
          'idempotency_key', format('wrt:%s:src_run:%s', v_trigger.id, v_fire.source_workflow_run_id),
          'organization_id', v_trigger.organization_id,
          'workflow_run_trigger_id', v_trigger.id,
          'workflow_trigger_fire_id', v_fire.id,
          'scope_type', v_trigger.scope_type,
          'scope_id', v_trigger.scope_id,
          'performed_by_system', 'workflow_run_triggers_worker',
          'request_context_id', v_context,
          'source', jsonb_build_object(
            'workflow_run_id', v_fire.source_workflow_run_id,
            'workflow_template_id', v_trigger.source_workflow_template_id,
            'workflow_status', v_source_run.workflow_status,
            'completed_at', v_source_run.completed_at
          ),
          'source_context', COALESCE(v_source_run.context, '{}'::jsonb)
        );

        SELECT run_id, leased INTO v_target_run_id, v_leased
          FROM public.system_work_start_v1(v_trigger.target_workflow_template_id, v_context_payload);
        UPDATE public.workflow_trigger_fires
        SET fire_status = CASE WHEN v_leased THEN 'started' ELSE 'skipped' END,
            last_error = CASE WHEN NOT v_leased THEN 'workflow_run_reused' END,
            target_workflow_run_id = v_target_run_id, updated_at = now()
        WHERE id = v_fire.id;

        PERFORM public.log_decision(
          v_trigger.organization_id, 'workflow_trigger', 'workflow_trigger_fire', v_fire.id,
          'fire', CASE WHEN v_leased THEN 'started' ELSE 'skipped' END, 'workflow_run_triggers_worker', v_context,
          jsonb_build_object(
            'workflow_run_trigger_id', v_trigger.id,
            'source_workflow_run_id', v_fire.source_workflow_run_id,
            'target_workflow_run_id', v_target_run_id
          ),
          CASE WHEN NOT v_leased THEN 'workflow_run_reused' END
        );
        IF NOT v_leased THEN CONTINUE; END IF;
      EXCEPTION
        WHEN others THEN
          v_error := TRUE;
          UPDATE public.workflow_trigger_fires
          SET
            fire_status = 'error',
            last_error = SQLERRM,
            updated_at = now()
          WHERE id = v_fire.id;

          PERFORM public.log_decision(
            v_fire.organization_id, 'workflow_trigger', 'workflow_trigger_fire', v_fire.id,
            'fire', 'error', 'workflow_run_triggers_worker', v_context,
            jsonb_build_object(
              'workflow_run_trigger_id', v_fire.workflow_run_trigger_id,
              'source_workflow_run_id', v_fire.source_workflow_run_id
            ),
            SQLERRM
          );
          CONTINUE;
      END;
      v_started := jsonb_set(v_started, ARRAY[v_org::text], to_jsonb(v_count + 1));
    END LOOP;
    EXIT WHEN NOT v_refill;
  END LOOP;

  -- Charge once per tenant. A failed debit rolls back the entire tick.
  PERFORM public.system_work_charge_v1('linked_runs', key::uuid, value::integer)
  FROM jsonb_each_text(v_started);
  PERFORM public.complete_request_context(v_context, v_error, v_items_processed);
  PERFORM public.update_cron_config('workflow_run_triggers_worker');

  RETURN json_build_object(
    'status', 'completed',
    'items_processed', v_items_processed,
    'error', v_error
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.run_workflow_run_triggers_worker() FROM PUBLIC, anon, authenticated, edge_api_caller_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.run_workflow_run_triggers_worker() TO service_role;

-- This AFTER INSERT trigger must deliver a review task synchronously. A
-- retryable refusal rolls back the request, including its settings version.
CREATE OR REPLACE FUNCTION public.settings_change_requested_inline_approval_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, workflow_handlers, extensions, pg_temp AS $function$
DECLARE
  v_policy jsonb;
  v_template uuid;
  v_run_id uuid;
  v_progress jsonb;
  v_task_id uuid;
  v_org uuid;
  v_resolved_org uuid;
  v_existing_run uuid;
  v_existing_org uuid;
  v_leased boolean;
BEGIN
  IF TG_OP <> 'INSERT' OR NEW.event_type <> 'settings_change.requested'
     OR NEW.status IS DISTINCT FROM 'pending' THEN
    RETURN NEW;
  END IF;
  IF NEW.resource_type IS DISTINCT FROM 'settings_version' OR NEW.resource_id IS NULL THEN
    RAISE EXCEPTION 'settings_change.requested requires settings_version resource lineage';
  END IF;
  IF NOT EXISTS (SELECT FROM public.settings_versions WHERE id = NEW.resource_id) THEN
    RAISE EXCEPTION 'settings_change.requested referenced settings_version % was not found', NEW.resource_id;
  END IF;
  v_resolved_org := public.settings_version_resolved_organization_v1(NEW.resource_id);
  v_org := COALESCE(NEW.organization_id, v_resolved_org);
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'settings_change.requested could not resolve organization_id';
  END IF;
  IF v_resolved_org IS NOT NULL AND v_org IS DISTINCT FROM v_resolved_org THEN
    RAISE EXCEPTION 'settings_change.requested organization_id % does not match settings_version organization %',
      v_org, v_resolved_org;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('settings_change.requested:' || NEW.resource_id::text));
  SELECT de.workflow_run_id, de.organization_id INTO v_existing_run, v_existing_org FROM public.domain_events de
  WHERE de.id <> NEW.id AND de.event_type = NEW.event_type
    AND de.resource_type = NEW.resource_type AND de.resource_id = NEW.resource_id
    AND de.workflow_run_id IS NOT NULL AND de.status IN ('processing', 'completed', 'failed')
  ORDER BY de.created_at LIMIT 1;
  IF v_existing_run IS NOT NULL THEN
    IF v_existing_org IS DISTINCT FROM v_org THEN
      RAISE EXCEPTION 'settings_change.requested organization mismatch' USING ERRCODE = '42501';
    END IF;
    UPDATE public.domain_events SET status = 'skipped', workflow_run_id = v_existing_run,
      error_reason = 'duplicate settings_change.requested event for settings_version',
      processed_at = now(), updated_at = now() WHERE id = NEW.id;
    RETURN NEW;
  END IF;

  -- Inline approval has no cron interval, but both administrative pauses apply.
  IF v_org::text = ANY (public.paused_organization_ids_v1())
     OR EXISTS (SELECT FROM public.system_work_worker_state WHERE worker_name = 'domain_events_worker' AND paused)
     OR public.system_work_request_capacity_v1(v_org, 1) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'system_work_requests_busy' USING ERRCODE = 'PT429', HINT = 'Retry the settings request later.';
  END IF;
  v_policy := public.resolve_domain_event_policy(v_org, NEW.event_type);
  v_template := NULLIF(v_policy->>'workflow_template_id', '')::uuid;
  IF v_template IS NULL THEN
    RAISE EXCEPTION 'settings_change.requested missing workflow_template_id policy';
  END IF;

  SELECT run_id, leased INTO v_run_id, v_leased FROM public.system_work_start_v1(v_template, jsonb_strip_nulls(jsonb_build_object(
    'organization_id', v_org, 'domain_event_id', NEW.id, 'event_type', NEW.event_type,
    'resource_type', NEW.resource_type, 'resource_id', NEW.resource_id, 'payload', NEW.payload,
    'trigger_source', 'domain_event', 'correlation_id', NEW.correlation_id
  )) || jsonb_strip_nulls(COALESCE(v_policy->'context_patch', '{}'::jsonb) - 'organization_id'));
  -- A policy key collision must never advance or link a different approval.
  IF NOT v_leased THEN RAISE EXCEPTION 'settings_approval_workflow_reused' USING ERRCODE = '23505'; END IF;
  UPDATE public.domain_events SET status = 'processing', organization_id = v_org,
    workflow_run_id = v_run_id, processed_at = now(), updated_at = now() WHERE id = NEW.id;
  PERFORM public.system_work_charge_v1('requests', v_org, 1);
  PERFORM public.log_decision(
    p_organization_id := v_org, p_decision_category := 'domain_event',
    p_resource_type := 'domain_event', p_resource_id := NEW.id,
    p_decision_point := 'dispatch', p_decision_outcome := 'enqueued',
    p_performed_by_system := 'settings_change_requested_inline_approval_v1',
    p_correlation_id := NEW.correlation_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'workflow_run_id', v_run_id, 'workflow_template_id', v_template,
      'event_type', NEW.event_type, 'resource_type', NEW.resource_type, 'resource_id', NEW.resource_id
    )), p_decision_reason := NULL
  );

  v_progress := public.progress_workflow_run_until_wait_v1(v_run_id, '{}'::jsonb, 1000, 3);
  SELECT mrt.id INTO v_task_id FROM public.manual_review_tasks mrt
  WHERE mrt.task_type = 'settings_approval' AND mrt.resource_type = 'settings_version'
    AND mrt.resource_id = NEW.resource_id AND NULLIF(mrt.metadata->>'workflow_run_id', '')::uuid = v_run_id
  ORDER BY mrt.created_at DESC LIMIT 1;
  IF v_task_id IS NULL THEN
    RAISE EXCEPTION 'settings_change.requested did not create settings_approval manual review task (event_id=%, workflow_run_id=%, progress=%)',
      NEW.id, v_run_id, v_progress;
  END IF;
  IF public.settings_approval_review_queue_task_sync_v1(v_task_id) IS NULL THEN
    RAISE EXCEPTION 'settings_change.requested did not project settings_approval into Review Queue tasks (event_id=%, manual_review_task_id=%)',
      NEW.id, v_task_id;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.settings_change_requested_inline_approval_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settings_change_requested_inline_approval_v1() TO service_role;

COMMIT;
