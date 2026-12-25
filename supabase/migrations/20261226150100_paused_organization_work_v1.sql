-- An organization without access (suspended, closed or erased) also gets no background work: its workflow runs,
-- schedules, triggers, events, imports and outgoing calls wait. They continue when it is reactivated.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

-- NULL when none is paused, which is the usual case, so that the workers skip every other check.
CREATE FUNCTION public.paused_organization_ids_v1()
RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT array_agg(o.id::text) FROM public.organizations o
  WHERE o.id <> '00000000-0000-0000-0000-000000000000' AND NOT public.organization_access_open_v1(o.id);
$function$;

-- The run comes first: the target of a call can be a provider that all organizations share.
CREATE FUNCTION public.outbound_call_organization_v1(p_workflow_run_step_id uuid, p_shipment_id uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT COALESCE(
    (SELECT public.workflow_run_organization_v1(r.context, r.workflow_template_id)
     FROM public.workflow_run_steps s JOIN public.workflow_runs r ON r.id = s.workflow_run_id
     WHERE s.id = p_workflow_run_step_id),
    (SELECT s.organization_id::text FROM public.shipments s WHERE s.id = p_shipment_id));
$function$;

-- Signed-in users learn this about their own organization only; platform staff about every run.
CREATE FUNCTION public.workflow_run_paused_v1(p_workflow_run_id uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_paused text[] := public.paused_organization_ids_v1();
  v_organization text;
BEGIN
  IF v_paused IS NULL THEN
    RETURN FALSE;
  END IF;
  SELECT public.workflow_run_organization_v1(r.context, r.workflow_template_id) INTO v_organization
  FROM public.workflow_runs r WHERE r.id = p_workflow_run_id;
  RETURN COALESCE(v_organization = ANY (v_paused)
    AND (auth.uid() IS NULL OR public.is_platform_user() OR v_organization = public.current_user_org_id()::text), FALSE);
END;
$function$;

-- The workers and the run functions below need these. Signed-in users also call progress_workflow_run,
-- which runs with their own rights.
REVOKE ALL ON FUNCTION public.paused_organization_ids_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.outbound_call_organization_v1(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.workflow_run_paused_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.paused_organization_ids_v1() TO postgres, service_role;
GRANT EXECUTE ON FUNCTION public.outbound_call_organization_v1(uuid, uuid) TO postgres;
GRANT EXECUTE ON FUNCTION public.workflow_run_paused_v1(uuid) TO postgres, authenticated, service_role;

-- The functions below are unchanged except for the check on paused organizations.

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
BEGIN
  SELECT wr.id
  INTO v_run_id
  FROM public.workflow_runs wr
  WHERE wr.workflow_status IN ('pending', 'in_progress', 'waiting')
    AND (p_workflow_run_id IS NULL OR wr.id = p_workflow_run_id)
    AND NOT (wr.id = ANY(COALESCE(p_excluded_run_ids, ARRAY[]::uuid[])))
    AND (v_paused IS NULL OR public.workflow_run_organization_v1(wr.context, wr.workflow_template_id) = ANY (v_paused) IS NOT TRUE)
    AND EXISTS (
      SELECT 1
      FROM public.workflow_run_steps wrs
      WHERE wrs.workflow_run_id = wr.id
        AND wrs.step_status = 'pending'
        AND wrs.run_at <= now()
    )
  ORDER BY
    CASE wr.workflow_status
      WHEN 'in_progress' THEN 0
      WHEN 'waiting' THEN 1
      WHEN 'pending' THEN 2
      ELSE 3
    END,
    wr.updated_at ASC,
    wr.created_at ASC
  LIMIT 1
  FOR UPDATE SKIP LOCKED;

  IF v_run_id IS NULL THEN
    RETURN jsonb_build_object(
      'status', 'idle',
      'items_processed', 0,
      'error_occurred', false
    );
  END IF;

  BEGIN
    v_progress := public.progress_workflow_run(v_run_id);
  EXCEPTION
    WHEN OTHERS THEN
      RETURN jsonb_build_object(
        'status', 'error',
        'workflow_run_id', v_run_id,
        'items_processed', 0,
        'error_occurred', true,
        'error', SQLERRM
      );
  END;

  RETURN jsonb_build_object(
    'status', 'completed',
    'workflow_run_id', v_run_id,
    'items_processed', CASE WHEN v_progress ? 'step_id' THEN 1 ELSE 0 END,
    'error_occurred', false,
    'progress', COALESCE(v_progress, '{}'::jsonb)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.run_webhook_processor_worker()
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_paused text[] := public.paused_organization_ids_v1();
    v_throttle RECORD;
    v_context UUID;
    v_items_processed INT := 0;
    v_error BOOLEAN := FALSE;
    v_pending_run RECORD;
BEGIN
    SELECT * INTO v_throttle FROM public.check_throttle('webhook_processor_worker');
    IF NOT v_throttle.should_run THEN
        RETURN json_build_object('status', 'throttled', 'reason', v_throttle.reason);
    END IF;

    v_context := create_request_context('webhook_processor_worker');

    FOR v_pending_run IN
        SELECT id
        FROM workflow_runs
        WHERE workflow_status IN ('pending', 'in_progress')
          AND (v_paused IS NULL OR public.workflow_run_organization_v1(context, workflow_template_id) = ANY (v_paused) IS NOT TRUE)
          AND (
                current_step_id IS NULL
                OR EXISTS (
                    SELECT 1
                    FROM workflow_run_steps wrs
                    WHERE wrs.workflow_run_id = workflow_runs.id
                      AND wrs.step_status = 'pending'
                      AND wrs.run_at <= now()
                )
                OR EXISTS (
                    SELECT 1
                    FROM workflow_run_steps wrs
                    WHERE wrs.workflow_run_id = workflow_runs.id
                      AND wrs.step_status = 'in_progress'
                      AND wrs.operation_completed_at IS NULL
                )
                OR (
                    workflow_status = 'in_progress'
                    AND completed_at IS NULL
                    AND NOT EXISTS (
                        SELECT 1
                        FROM workflow_run_steps wrs
                        WHERE wrs.workflow_run_id = workflow_runs.id
                          AND wrs.step_status = 'pending'
                    )
                    AND NOT EXISTS (
                        SELECT 1
                        FROM workflow_run_steps wrs
                        WHERE wrs.workflow_run_id = workflow_runs.id
                          AND wrs.step_status = 'in_progress'
                          AND wrs.operation_completed_at IS NULL
                    )
                )
          )
        ORDER BY created_at ASC
        LIMIT v_throttle.batch_size
        FOR UPDATE SKIP LOCKED
    LOOP
        BEGIN
            PERFORM progress_workflow_run(v_pending_run.id);
            v_items_processed := v_items_processed + 1;
        EXCEPTION
            WHEN OTHERS THEN
                v_error := TRUE;
        END;
    END LOOP;

    PERFORM complete_request_context(v_context, v_error, v_items_processed);
    PERFORM update_cron_config('webhook_processor_worker');

    RETURN json_build_object(
        'status', 'completed',
        'items_processed', v_items_processed,
        'error', v_error
    );
END;
$function$;

CREATE OR REPLACE FUNCTION public.run_workflow_schedule_triggers_worker()
 RETURNS json
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_paused text[] := public.paused_organization_ids_v1();
  v_throttle RECORD;
  v_context UUID;
  v_items_processed INT := 0;
  v_error BOOLEAN := FALSE;
  v_row public.workflow_schedule_triggers%ROWTYPE;
  v_now TIMESTAMPTZ := public.workflow_now();
  v_run_id UUID;
  v_context_payload JSONB;
  v_preflight JSONB;
  v_preflight_reason TEXT;
BEGIN
  SELECT * INTO v_throttle FROM public.check_throttle('workflow_schedule_triggers_worker');
  IF NOT v_throttle.should_run THEN
    RETURN json_build_object('status', 'throttled', 'reason', v_throttle.reason);
  END IF;

  v_context := public.create_request_context('workflow_schedule_triggers_worker');

  FOR v_row IN
    SELECT *
    FROM public.workflow_schedule_triggers
    WHERE enabled = TRUE
      AND next_run_at <= v_now
      AND (v_paused IS NULL OR organization_id::text = ANY (v_paused) IS NOT TRUE)
    ORDER BY next_run_at ASC, id ASC
    LIMIT LEAST(v_throttle.batch_size, 100)
    FOR UPDATE SKIP LOCKED
  LOOP
    v_items_processed := v_items_processed + 1;
    BEGIN
      v_context_payload := public.build_workflow_schedule_trigger_context_v1(
        v_row,
        'worker',
        v_context,
        v_row.next_run_at,
        NULL
      );

      v_preflight := public.workflow_schedule_trigger_preflight_v1(v_row, v_context_payload);
      IF COALESCE((v_preflight->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
        v_error := TRUE;
        v_preflight_reason := COALESCE(v_preflight->>'reason', 'workflow schedule preflight failed');

        UPDATE public.workflow_schedule_triggers
        SET
          last_run_at = v_now,
          last_run_id = NULL,
          last_error = v_preflight_reason,
          last_error_at = v_now,
          next_run_at = public.workflow_schedule_trigger_next_run_at(v_row.schedule, v_now),
          updated_at = now()
        WHERE id = v_row.id;

        CONTINUE;
      END IF;

      v_run_id := public.start_workflow_run(v_row.workflow_template_id, v_context_payload);

      UPDATE public.workflow_schedule_triggers
      SET
        last_run_at = v_now,
        last_run_id = v_run_id,
        last_error = NULL,
        last_error_at = NULL,
        next_run_at = public.workflow_schedule_trigger_next_run_at(v_row.schedule, v_now),
        updated_at = now()
      WHERE id = v_row.id;
    EXCEPTION
      WHEN others THEN
        v_error := TRUE;
        UPDATE public.workflow_schedule_triggers
        SET
          last_run_at = v_now,
          last_run_id = NULL,
          last_error = SQLERRM,
          last_error_at = v_now,
          next_run_at = public.workflow_schedule_trigger_next_run_at(v_row.schedule, v_now),
          updated_at = now()
        WHERE id = v_row.id;
    END;
  END LOOP;

  PERFORM public.complete_request_context(v_context, v_error, v_items_processed);
  PERFORM public.update_cron_config('workflow_schedule_triggers_worker');

  RETURN json_build_object(
    'status', 'completed',
    'items_processed', v_items_processed,
    'error', v_error
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.run_workflow_run_triggers_worker()
 RETURNS json
 LANGUAGE plpgsql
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
  v_source_run RECORD;
  v_scan_from TIMESTAMPTZ;
  v_max_completed_at TIMESTAMPTZ;
  v_context_payload JSONB;
  v_target_run_id UUID;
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
      SELECT
        wr.id,
        wr.completed_at,
        wr.context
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
        organization_id,
        workflow_run_trigger_id,
        source_workflow_run_id,
        fire_status,
        created_at,
        updated_at
      )
      SELECT
        v_trigger.organization_id,
        v_trigger.id,
        e.id,
        'pending',
        now(),
        now()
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
  FOR v_fire IN
    SELECT f.*
    FROM public.workflow_trigger_fires f
    JOIN public.workflow_run_triggers t ON t.id = f.workflow_run_trigger_id
    WHERE f.fire_status = 'pending'
      AND t.enabled = TRUE
      AND (v_paused IS NULL OR f.organization_id::text = ANY (v_paused) IS NOT TRUE)
    ORDER BY f.created_at ASC, f.id ASC
    LIMIT LEAST(v_throttle.batch_size, 200)
    FOR UPDATE OF f SKIP LOCKED
  LOOP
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

      SELECT * INTO v_trigger
      FROM public.workflow_run_triggers
      WHERE id = v_fire.workflow_run_trigger_id
      LIMIT 1;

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
          v_trigger.organization_id,
          'workflow_trigger',
          'workflow_trigger_fire',
          v_fire.id,
          'fire',
          'skipped',
          'workflow_run_triggers_worker',
          v_context,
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

      v_target_run_id := public.start_workflow_run(v_trigger.target_workflow_template_id, v_context_payload);

      UPDATE public.workflow_trigger_fires
      SET
        fire_status = 'started',
        target_workflow_run_id = v_target_run_id,
        updated_at = now()
      WHERE id = v_fire.id;

      PERFORM public.log_decision(
        v_trigger.organization_id,
        'workflow_trigger',
        'workflow_trigger_fire',
        v_fire.id,
        'fire',
        'started',
        'workflow_run_triggers_worker',
        v_context,
        jsonb_build_object(
          'workflow_run_trigger_id', v_trigger.id,
          'source_workflow_run_id', v_fire.source_workflow_run_id,
          'target_workflow_run_id', v_target_run_id
        ),
        NULL
      );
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
          v_fire.organization_id,
          'workflow_trigger',
          'workflow_trigger_fire',
          v_fire.id,
          'fire',
          'error',
          'workflow_run_triggers_worker',
          v_context,
          jsonb_build_object(
            'workflow_run_trigger_id', v_fire.workflow_run_trigger_id,
            'source_workflow_run_id', v_fire.source_workflow_run_id
          ),
          SQLERRM
        );
    END;
  END LOOP;

  PERFORM public.complete_request_context(v_context, v_error, v_items_processed);
  PERFORM public.update_cron_config('workflow_run_triggers_worker');

  RETURN json_build_object(
    'status', 'completed',
    'items_processed', v_items_processed,
    'error', v_error
  );
END;
$function$;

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
    v_context_patch JSONB;
    v_workflow_context JSONB;
    v_run UUID;
    v_org UUID;
    v_resolved_org UUID;
BEGIN
    SELECT * INTO v_throttle FROM public.check_throttle('domain_events_worker');
    IF NOT v_throttle.should_run THEN
        RETURN json_build_object('status', 'throttled', 'reason', v_throttle.reason);
    END IF;

    v_context := public.create_request_context('domain_events_worker');

    FOR v_event IN
        SELECT *
        FROM public.domain_events
        WHERE status = 'pending'
          AND (v_paused IS NULL OR organization_id::text = ANY (v_paused) IS NOT TRUE)
        ORDER BY created_at ASC
        LIMIT v_throttle.batch_size
        FOR UPDATE SKIP LOCKED
    LOOP
        BEGIN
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

                    CONTINUE;
                END IF;

                UPDATE public.domain_events
                SET organization_id = v_resolved_org,
                    updated_at = now()
                WHERE id = v_event.id;

                v_org := v_resolved_org;
                v_event.organization_id := v_resolved_org;
            END IF;

            v_policy := public.resolve_domain_event_policy(v_org, v_event.event_type);
            v_template := NULLIF(v_policy->>'workflow_template_id', '')::UUID;
            v_context_patch := COALESCE(v_policy->'context_patch', '{}'::jsonb);

            IF v_template IS NULL THEN
                UPDATE public.domain_events
                SET status = 'skipped',
                    error_reason = 'policy_not_found',
                    processed_at = now(),
                    updated_at = now()
                WHERE id = v_event.id;

                PERFORM public.log_decision(
                    p_organization_id := v_org,
                    p_decision_category := 'domain_event',
                    p_resource_type := 'domain_event',
                    p_resource_id := v_event.id,
                    p_decision_point := 'dispatch',
                    p_decision_outcome := 'skipped',
                    p_performed_by_system := 'domain_events_worker',
                    p_correlation_id := v_event.correlation_id,
                    p_decision_inputs := jsonb_build_object(
                        'event_type', v_event.event_type,
                        'resource_type', v_event.resource_type,
                        'resource_id', v_event.resource_id,
                        'reason', 'policy_not_found'
                    ),
                    p_decision_reason := NULL
                );

                CONTINUE;
            END IF;

            v_workflow_context := jsonb_strip_nulls(
                jsonb_build_object(
                    'organization_id', v_org,
                    'domain_event_id', v_event.id,
                    'event_type', v_event.event_type,
                    'resource_type', v_event.resource_type,
                    'resource_id', v_event.resource_id,
                    'payload', v_event.payload,
                    'trigger_source', 'domain_event',
                    'correlation_id', v_event.correlation_id
                )
            ) || jsonb_strip_nulls(COALESCE(v_context_patch, '{}'::jsonb));

            v_run := public.start_workflow_run(v_template, v_workflow_context);

            UPDATE public.domain_events
            SET status = 'processing',
                workflow_run_id = v_run,
                processed_at = now(),
                updated_at = now()
            WHERE id = v_event.id;

            PERFORM public.log_decision(
                p_organization_id := v_org,
                p_decision_category := 'domain_event',
                p_resource_type := 'domain_event',
                p_resource_id := v_event.id,
                p_decision_point := 'dispatch',
                p_decision_outcome := 'enqueued',
                p_performed_by_system := 'domain_events_worker',
                p_correlation_id := v_event.correlation_id,
                p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
                    'workflow_run_id', v_run,
                    'workflow_template_id', v_template,
                    'event_type', v_event.event_type,
                    'resource_type', v_event.resource_type,
                    'resource_id', v_event.resource_id
                )),
                p_decision_reason := NULL
            );

            v_processed := v_processed + 1;
        EXCEPTION
            WHEN OTHERS THEN
                v_error := TRUE;
                UPDATE public.domain_events
                SET status = 'failed',
                    error_reason = SQLERRM,
                    processed_at = now(),
                    updated_at = now()
                WHERE id = v_event.id;

                IF v_org IS NOT NULL THEN
                    PERFORM public.log_decision(
                        p_organization_id := v_org,
                        p_decision_category := 'domain_event',
                        p_resource_type := 'domain_event',
                        p_resource_id := v_event.id,
                        p_decision_point := 'dispatch',
                        p_decision_outcome := 'error',
                        p_performed_by_system := 'domain_events_worker',
                        p_correlation_id := v_event.correlation_id,
                        p_decision_reason := SQLERRM,
                        p_decision_inputs := jsonb_build_object(
                            'event_type', v_event.event_type,
                            'resource_type', v_event.resource_type,
                            'resource_id', v_event.resource_id
                        )
                    );
                END IF;
        END;
    END LOOP;

    PERFORM public.complete_request_context(v_context, v_error, v_processed);
    PERFORM public.update_cron_config('domain_events_worker');

    RETURN json_build_object(
        'status', 'completed',
        'items_processed', v_processed,
        'error_occurred', v_error
    );
END;
$function$;

CREATE OR REPLACE FUNCTION public.run_campaign_dispatcher_worker()
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_paused text[] := public.paused_organization_ids_v1();
    v_throttle RECORD;
    v_context UUID;
    v_items_processed INT := 0;
    v_enrollment RECORD;
BEGIN
    SELECT * INTO v_throttle FROM check_throttle('campaign_dispatcher_worker');
    IF NOT v_throttle.should_run THEN
        RETURN json_build_object('status', 'throttled', 'reason', v_throttle.reason);
    END IF;

    v_context := create_request_context('campaign_dispatcher_worker');

    FOR v_enrollment IN
        SELECT *
        FROM campaign_enrollments
        WHERE status = 'enrolled'
          AND (v_paused IS NULL OR organization_id::text = ANY (v_paused) IS NOT TRUE)
        ORDER BY enrolled_at
        LIMIT v_throttle.batch_size
    LOOP
        UPDATE campaign_enrollments
        SET status = 'dispatched',
            last_dispatch_at = now()
        WHERE id = v_enrollment.id;

        PERFORM log_decision(
            p_organization_id := v_enrollment.organization_id,
            p_decision_category := 'campaign_dispatch',
            p_resource_type := 'campaign_enrollment',
            p_resource_id := v_enrollment.id,
            p_decision_point := 'dispatch',
            p_decision_outcome := 'dispatched',
            p_performed_by_system := 'campaign_dispatcher_worker',
            p_correlation_id := v_context,
            p_decision_reason := 'Campaign enrollment dispatched for outreach.'
        );

        v_items_processed := v_items_processed + 1;
    END LOOP;

    PERFORM complete_request_context(v_context, FALSE, v_items_processed);
    PERFORM update_cron_config('campaign_dispatcher_worker');

    RETURN json_build_object(
        'status', 'completed',
        'items_processed', v_items_processed,
        'error_occurred', FALSE
    );
END;
$function$;

CREATE OR REPLACE FUNCTION public.claim_tabular_import_task_internal_v1(p_worker_id text, p_run_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_paused text[] := public.paused_organization_ids_v1();
  v_claims JSONB := NULL;
  v_role TEXT := NULL;
  v_task RECORD;
BEGIN
  BEGIN
    v_claims := current_setting('request.jwt.claims', true)::jsonb;
  EXCEPTION
    WHEN OTHERS THEN
      v_claims := NULL;
  END;
  v_role := NULLIF(btrim(COALESCE(v_claims->>'role', '')), '');

  IF COALESCE(v_role, '') NOT IN ('service_role', 'supabase_admin') AND current_user <> 'postgres' THEN
    RAISE EXCEPTION 'claim_tabular_import_task_internal_v1 requires service role context'
      USING ERRCODE = '42501';
  END IF;

  SELECT
    t.id AS task_id,
    t.organization_id,
    t.resource_id AS run_id,
    t.queue_key,
    r.resource_key,
    r.write_mode,
    r.summary
  INTO v_task
  FROM public.tasks t
  JOIN public.task_types tt ON tt.id = t.task_type_id
  JOIN public.tabular_import_runs r ON r.id = t.resource_id
  WHERE tt.key = 'tabular_import.process'
    AND t.resource_type = 'tabular_import_run'
    AND t.status IN ('open', 'queued')
    AND r.status IN ('queued', 'processing')
    AND (v_paused IS NULL OR t.organization_id::text = ANY (v_paused) IS NOT TRUE)
    AND (p_run_id IS NULL OR (
      r.id = p_run_id AND r.task_id = t.id AND r.organization_id = t.organization_id
    ))
  ORDER BY t.priority DESC, t.created_at ASC
  FOR UPDATE OF t, r SKIP LOCKED
  LIMIT 1;

  IF v_task.task_id IS NULL THEN
    RETURN NULL;
  END IF;

  PERFORM public.tabular_import_transition_task_system_v1(
    v_task.task_id,
    'in_progress',
    'tabular_import_claimed',
    jsonb_strip_nulls(jsonb_build_object('worker_id', NULLIF(btrim(COALESCE(p_worker_id, '')), ''))),
    'tabular_import_worker'
  );

  UPDATE public.tabular_import_runs
     SET status = 'processing',
         started_at = COALESCE(started_at, now()),
         updated_at = now()
   WHERE id = v_task.run_id;

  RETURN jsonb_build_object(
    'task_id', v_task.task_id,
    'run_id', v_task.run_id,
    'organization_id', v_task.organization_id,
    'resource_key', v_task.resource_key,
    'write_mode', v_task.write_mode,
    'queue_key', v_task.queue_key,
    'worker_id', NULLIF(btrim(COALESCE(p_worker_id, '')), ''),
    'summary', COALESCE(v_task.summary, '{}'::jsonb)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.claim_pending_jobs(p_batch_size integer)
 RETURNS TABLE(job_id uuid, call_type text, target_type text, target_id uuid, method text, url text, headers jsonb, body jsonb, priority integer, retry_count integer, max_retries integer, correlation_id uuid, shipment_id uuid, context jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_paused text[] := public.paused_organization_ids_v1();
    v_placeholder uuid;
    v_limit integer := GREATEST(COALESCE(p_batch_size, 10), 1);
    v_scope_to_caller boolean := current_setting('role', true) = 'authenticated'
        AND NOT COALESCE(public.is_platform_user(), FALSE);
    v_caller_org uuid := CASE WHEN v_scope_to_caller THEN public.current_user_org_id() END;
BEGIN
    -- Keep the fail-closed policy read. Either setting leaves pending_edge to the leased claimant.
    PERFORM public.resolve_edge_dispatch_enabled_v1();

    -- Retire unrendered channel rows before the generic worker takes a lease.
    FOR v_placeholder IN
        SELECT oc.id FROM public.outbound_calls oc
         WHERE oc.status = 'pending'
           AND (NOT v_scope_to_caller OR public.outbound_job_matches_organization_v1(oc.id, v_caller_org))
           AND oc.renderer_credential_ref IS NULL
           AND oc.scheduled_at <= now()
           AND (oc.lease_expires_at IS NULL OR oc.lease_expires_at < now())
           AND public.outbound_placeholder_url_v1(oc.url)
           AND NOT COALESCE(oc.context ? 'async_request_id', false)
         ORDER BY oc.priority DESC, oc.scheduled_at
         LIMIT v_limit
         FOR UPDATE SKIP LOCKED
    LOOP
        PERFORM public.mark_outbound_url_invalid_v1(v_placeholder, 'outbound_worker');
    END LOOP;

    RETURN QUERY
    UPDATE public.outbound_calls AS oc
       SET lease_expires_at = now() + interval '30 seconds'
     WHERE oc.id IN (
        SELECT oc2.id
          FROM public.outbound_calls oc2
         WHERE oc2.status = 'pending'
           AND (NOT v_scope_to_caller OR public.outbound_job_matches_organization_v1(oc2.id, v_caller_org))
           AND oc2.renderer_credential_ref IS NULL
           AND (v_paused IS NULL OR public.outbound_call_organization_v1(oc2.workflow_run_step_id, oc2.shipment_id) = ANY (v_paused) IS NOT TRUE)
           AND (public.outbound_placeholder_url_v1(oc2.url) IS NOT TRUE
                OR oc2.context ? 'async_request_id')
           AND oc2.scheduled_at <= now()
           AND (oc2.lease_expires_at IS NULL OR oc2.lease_expires_at < now())
         ORDER BY oc2.priority DESC, oc2.scheduled_at
         LIMIT v_limit
         FOR UPDATE SKIP LOCKED
     )
     RETURNING oc.id, oc.call_type, oc.target_type, oc.target_id, oc.method, oc.url, oc.headers, oc.body,
               oc.priority, oc.retry_count, oc.max_retries, oc.correlation_id, oc.shipment_id, oc.context;
END;
$function$;

CREATE OR REPLACE FUNCTION public.claim_pending_edge_job_ids_v1(p_batch integer DEFAULT 1)
 RETURNS TABLE(job_id uuid, lease_token uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_paused text[] := public.paused_organization_ids_v1();
  -- Runtime concurrency is one. Claiming more than one would start lease clocks for
  -- work that cannot execute yet, so the database enforces one claim per call.
  v_limit CONSTANT INT := 1;
  v_lease_interval CONSTANT INTERVAL := interval '12 minutes';
  v_candidate RECORD;
  v_optout JSONB;
  v_effective_context JSONB := '{}'::jsonb;
  v_org_text TEXT;
  v_failover_candidate JSONB;
  v_lease_token UUID;
BEGIN
  IF to_regclass('public.outbound_calls') IS NULL THEN
    RETURN;
  END IF;

  -- Retain p_batch in the signature for compatibility, but fail closed on nonsensical input.
  IF COALESCE(p_batch, 1) < 1 THEN
    RETURN;
  END IF;

  FOR v_candidate IN
    SELECT
      oc.id,
      oc.call_type,
      oc.url,
      oc.renderer_credential_ref,
      oc.shipment_id
    FROM public.outbound_calls oc
    WHERE oc.status IN ('pending_edge', 'failed')
      AND oc.scheduled_at <= now()
      AND (oc.lease_expires_at IS NULL OR oc.lease_expires_at < now())
      AND (oc.status <> 'failed' OR oc.retry_count < oc.max_retries)
      AND (v_paused IS NULL OR public.outbound_call_organization_v1(oc.workflow_run_step_id, oc.shipment_id) = ANY (v_paused) IS NOT TRUE)
    ORDER BY oc.priority DESC, oc.scheduled_at
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  LOOP
    IF public.outbound_placeholder_url_v1(v_candidate.url) THEN
      PERFORM public.mark_outbound_url_invalid_v1(v_candidate.id, 'claim_pending_edge_job_ids_v1');
      CONTINUE;
    END IF;

    IF v_candidate.call_type = 'provider_api' AND v_candidate.renderer_credential_ref IS NULL THEN
      v_failover_candidate := public.resolve_outbound_failover_candidate_v1(
        v_candidate.id,
        'claim_pending_edge_jobs',
        NULL,
        NULL
      );
      IF COALESCE((v_failover_candidate->>'applied')::BOOLEAN, FALSE) THEN
        PERFORM public.apply_outbound_call_failover_v1(
          v_candidate.id,
          v_failover_candidate,
          'claim_pending_edge_jobs',
          NULL
        );
      END IF;
    END IF;

    SELECT COALESCE(oc.context, '{}'::jsonb)
    INTO v_effective_context
    FROM public.outbound_calls oc
    WHERE oc.id = v_candidate.id;

    v_optout := public.should_skip_outbound_call_for_opt_out(
      v_candidate.call_type,
      v_candidate.shipment_id,
      v_effective_context
    );

    IF COALESCE((v_optout->>'skip')::BOOLEAN, FALSE) THEN
      UPDATE public.outbound_calls oc
      SET
        status = 'skipped',
        error_message = COALESCE(v_optout->>'reason', 'skipped'),
        completed_at = now(),
        lease_expires_at = NULL,
        edge_lease_token = NULL
      WHERE oc.id = v_candidate.id;

      v_org_text := COALESCE(v_effective_context->>'organization_id', '');
      IF v_org_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        PERFORM public.log_decision(
          p_organization_id := v_org_text::UUID,
          p_decision_category := 'outbound_call',
          p_resource_type := 'outbound_call',
          p_resource_id := v_candidate.id,
          p_decision_point := 'opt_out_enforcement',
          p_decision_outcome := 'skipped',
          p_performed_by_system := 'claim_pending_edge_job_ids_v1',
          p_correlation_id := NULL,
          p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
            'reason', v_optout->>'reason',
            'recipient_id', v_optout->>'recipient_id',
            'channel', v_optout->>'channel'
          )),
          p_decision_reason := 'Outbound call suppressed by opt-out policy.'
        );
      END IF;
      CONTINUE;
    END IF;

    v_lease_token := gen_random_uuid();
    UPDATE public.outbound_calls oc
    SET
      status = 'in_progress_edge',
      lease_expires_at = now() + v_lease_interval,
      edge_lease_token = v_lease_token
    WHERE oc.id = v_candidate.id;

    job_id := v_candidate.id;
    lease_token := v_lease_token;
    RETURN NEXT;
  END LOOP;
END;
$function$;

CREATE OR REPLACE FUNCTION public.claim_edge_job_by_id_v1(p_job_id uuid)
 RETURNS TABLE(job_id uuid, lease_token uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_paused text[] := public.paused_organization_ids_v1();
  v_lease_token UUID := gen_random_uuid();
BEGIN
  UPDATE public.outbound_calls oc
  SET
    status = 'in_progress_edge',
    lease_expires_at = now() + interval '12 minutes',
    edge_lease_token = v_lease_token
  WHERE oc.id = p_job_id
    AND oc.status IN ('pending_edge', 'failed')
    AND oc.scheduled_at <= now()
    AND (oc.lease_expires_at IS NULL OR oc.lease_expires_at < now())
    AND (oc.status <> 'failed' OR oc.retry_count < oc.max_retries)
    AND (v_paused IS NULL OR public.outbound_call_organization_v1(oc.workflow_run_step_id, oc.shipment_id) = ANY (v_paused) IS NOT TRUE)
  RETURNING oc.id, oc.edge_lease_token INTO job_id, lease_token;

  IF job_id IS NULL OR lease_token IS NULL THEN
    RAISE EXCEPTION 'claim_edge_job_by_id_v1: outbound call % is not claimable', p_job_id;
  END IF;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.progress_workflow_run(p_workflow_run_id uuid, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_in_progress_step_id UUID;
  v_in_progress_operation TEXT;
  v_defaults JSONB;
  v_poll_seconds INT := 60;
  v_run_status TEXT;
  v_has_pending BOOLEAN;
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  -- A paused organization starts no new step. The result of a call that was already sent is still recorded.
  IF COALESCE(p_operation_result, '{}'::jsonb) = '{}'::jsonb AND public.workflow_run_paused_v1(p_workflow_run_id) THEN
    RETURN jsonb_build_object('workflow_run_id', p_workflow_run_id, 'status', 'blocked', 'reason', 'organization_paused');
  END IF;

  SELECT wrs.id, wrs.operation_name
  INTO v_in_progress_step_id, v_in_progress_operation
  FROM public.workflow_run_steps wrs
  WHERE wrs.workflow_run_id = p_workflow_run_id
    AND wrs.step_status = 'in_progress'
    AND wrs.operation_completed_at IS NULL
  ORDER BY wrs.sequence_order
  LIMIT 1;

  IF v_in_progress_step_id IS NOT NULL THEN
    v_defaults := public.resolve_settings('workflow_defaults', 'global', NULL);
    BEGIN
      v_poll_seconds := COALESCE(NULLIF(v_defaults->>'poll_seconds', '')::INT, v_poll_seconds);
    EXCEPTION
      WHEN others THEN
        v_poll_seconds := 60;
    END;
    v_poll_seconds := LEAST(GREATEST(v_poll_seconds, 15), 300);

    RETURN jsonb_strip_nulls(jsonb_build_object(
      'workflow_run_id', p_workflow_run_id,
      'status', 'waiting',
      'reason', 'step_in_progress',
      'in_progress_step_id', v_in_progress_step_id,
      'in_progress_operation', v_in_progress_operation,
      'next_run_at', v_now + make_interval(secs => v_poll_seconds)
    ));
  END IF;

  SELECT workflow_status
  INTO v_run_status
  FROM public.workflow_runs
  WHERE id = p_workflow_run_id;

  IF v_run_status = 'completed' THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.workflow_run_steps
      WHERE workflow_run_id = p_workflow_run_id
        AND step_status = 'pending'
    )
    INTO v_has_pending;

    IF v_has_pending THEN
      UPDATE public.workflow_runs
      SET workflow_status = 'in_progress',
          completed_at = NULL,
          updated_at = v_now
      WHERE id = p_workflow_run_id;
    END IF;
  END IF;

  RETURN public.progress_workflow_run_base(p_workflow_run_id, p_operation_result);
END;
$function$;

COMMIT;
