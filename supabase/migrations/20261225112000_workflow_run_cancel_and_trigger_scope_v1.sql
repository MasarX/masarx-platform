-- Two writes trusted the organization, or nothing, where they had to ask whose run it is:
--   * a client admin who knew a run's id could close another client's run of the same organization;
--   * a run trigger started its workflow for every finished run of the source template, whoever the run belonged to,
--     and copied that run's context into its own workflow. Shared templates serve every organization.
--
-- One function now answers whose run it is, with the same rule as workflow_runs_isolation_policy. Closing a run and
-- firing a trigger both ask it. A trigger fires only for runs in its own scope: its organization, client or sender. A
-- waiting fire outside that scope ends as skipped and starts nothing.
--
-- No signature, data or existing grant changes, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.workflow_run_in_scope_v1(
  p_context jsonb,
  p_template_scope_type text,
  p_template_scope_id uuid,
  p_organization_id uuid,
  p_scope_type text,
  p_scope_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH run AS (
    SELECT
      -- A run whose context names no organization belongs to the one that owns its template. A run of a shared
      -- template that names none belongs to nobody.
      COALESCE(
        NULLIF(p_context->>'organization_id', ''),
        CASE p_template_scope_type
          WHEN 'tenant' THEN p_template_scope_id
          WHEN 'client' THEN (SELECT c.organization_id FROM public.clients c WHERE c.id = p_template_scope_id)
          WHEN 'sender' THEN (
            SELECT c.organization_id
              FROM public.senders s JOIN public.clients c ON c.id = s.client_id
             WHERE s.id = p_template_scope_id)
        END::text
      ) AS organization_id,
      CASE p_context->>'trigger_source'
        -- A run started by another run belongs to its trigger. Its client_id can come from the trigger's settings.
        WHEN 'workflow_run_trigger' THEN
          CASE WHEN p_context->>'scope_type' = 'client' THEN p_context->>'scope_id' END
        WHEN 'domain_event' THEN COALESCE(p_context->>'client_id', p_context#>>'{payload,client_id}')
        ELSE p_context->>'client_id'
      END AS client_id,
      CASE p_context->>'trigger_source'
        WHEN 'workflow_run_trigger' THEN
          CASE WHEN p_context->>'scope_type' = 'sender' THEN p_context->>'scope_id' END
        WHEN 'domain_event' THEN COALESCE(p_context->>'sender_id', p_context#>>'{payload,sender_id}')
        ELSE p_context->>'sender_id'
      END AS sender_id
  )
  SELECT COALESCE(
    run.organization_id = p_organization_id::text
    AND CASE p_scope_type
      WHEN 'tenant' THEN p_scope_id = p_organization_id
      WHEN 'client' THEN CASE
        WHEN run.client_id IS NOT NULL THEN run.client_id = p_scope_id::text
        ELSE EXISTS (
          SELECT 1 FROM public.senders s WHERE s.id::text = run.sender_id AND s.client_id = p_scope_id)
      END
      WHEN 'sender' THEN run.sender_id = p_scope_id::text
      ELSE false
    END,
    false)
  FROM run;
$function$;

REVOKE ALL ON FUNCTION public.workflow_run_in_scope_v1(jsonb, text, uuid, uuid, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_run_in_scope_v1(jsonb, text, uuid, uuid, text, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.close_workflow_run(p_workflow_run_id uuid, p_status text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_status TEXT := lower(NULLIF(btrim(COALESCE(p_status, '')), ''));
  v_claim_role TEXT := lower(NULLIF(btrim(COALESCE(current_setting('request.jwt.claim.role', true), '')), ''));
  v_claims JSONB := COALESCE(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
  v_effective_role TEXT := COALESCE(v_claim_role, lower(NULLIF(v_claims->>'role', '')), '');
  v_scope_type TEXT;
  v_scope_id UUID;
  v_org_id UUID;
  v_run RECORD;
  v_updated INTEGER;
  v_step_status TEXT;
BEGIN
  IF v_status IS NULL THEN
    RAISE EXCEPTION 'close_workflow_run requires a terminal status'
      USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public.lookup_values lv
      JOIN public.lookup_definitions ld
        ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'workflow_run_status'
       AND lv.value = v_status
       AND COALESCE(lv.status, 'active') = 'active'
  ) THEN
    RAISE EXCEPTION 'close_workflow_run invalid workflow status: %', v_status
      USING ERRCODE = '22023';
  END IF;

  SELECT
    wr.id,
    wr.workflow_status,
    wr.context,
    wt.scope_type AS template_scope_type,
    wt.scope_id AS template_scope_id
  INTO v_run
  FROM public.workflow_runs wr
  LEFT JOIN public.workflow_templates wt
    ON wt.id = wr.workflow_template_id
  WHERE wr.id = p_workflow_run_id
  FOR UPDATE OF wr;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'close_workflow_run workflow run not found: %', p_workflow_run_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_run.workflow_status IN ('completed', 'failed', 'cancelled', 'canceled', 'succeeded', 'timeout', 'timed_out', 'stopped', 'skipped') THEN
    IF v_run.workflow_status = v_status THEN
      RETURN;
    END IF;

    RAISE EXCEPTION 'close_workflow_run cannot change terminal workflow status % to %', v_run.workflow_status, v_status
      USING ERRCODE = '25006';
  END IF;

  IF v_effective_role <> 'service_role' THEN
    v_scope_type := public.current_user_scope_type();
    v_scope_id := public.current_user_scope_id();
    v_org_id := public.current_user_org_id();

    PERFORM public.assert_capability_v1('workflow_runs.write', v_scope_type, v_scope_id);

    IF v_scope_type IS DISTINCT FROM 'platform' THEN
      IF COALESCE(
           NULLIF(v_run.context->>'organization_id', '')::uuid,
           CASE WHEN v_run.template_scope_type = 'tenant' THEN v_run.template_scope_id END
         ) IS DISTINCT FROM v_org_id THEN
        RAISE EXCEPTION 'close_workflow_run workflow run not visible'
          USING ERRCODE = '42501';
      END IF;

      -- Client and sender accounts close only the runs the row policy shows them. They never see a run started by
      -- another run.
      IF v_scope_type IS DISTINCT FROM 'tenant'
         AND (
           v_run.context->>'trigger_source' IS NOT DISTINCT FROM 'workflow_run_trigger'
           OR NOT public.workflow_run_in_scope_v1(
             v_run.context, v_run.template_scope_type, v_run.template_scope_id, v_org_id, v_scope_type, v_scope_id
           )
         ) THEN
        RAISE EXCEPTION 'close_workflow_run workflow run not visible'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  UPDATE public.workflow_runs
     SET workflow_status = v_status,
         completed_at = COALESCE(completed_at, now()),
         updated_at = now(),
         version = COALESCE(version, 1) + 1
   WHERE id = p_workflow_run_id
     AND workflow_status NOT IN ('completed', 'failed', 'cancelled', 'canceled', 'succeeded', 'timeout', 'timed_out', 'stopped', 'skipped');

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> 1 THEN
    RAISE EXCEPTION 'close_workflow_run update failed for %', p_workflow_run_id
      USING ERRCODE = 'P0001';
  END IF;

  IF v_status IN ('cancelled', 'canceled', 'failed', 'timeout', 'timed_out', 'stopped') THEN
    SELECT lv.value
      INTO v_step_status
      FROM public.lookup_values lv
      JOIN public.lookup_definitions ld
        ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'workflow_step_status'
       AND lv.value = v_status
       AND COALESCE(lv.status, 'active') = 'active'
     LIMIT 1;

    IF v_step_status IS NULL AND v_status IN ('failed', 'timeout', 'timed_out') THEN
      v_step_status := 'failed';
    ELSIF v_step_status IS NULL THEN
      v_step_status := 'skipped';
    END IF;

    UPDATE public.workflow_run_steps
       SET step_status = v_step_status,
           operation_completed_at = CASE
             WHEN step_status IN ('pending', 'in_progress', 'running') THEN COALESCE(operation_completed_at, now())
             ELSE operation_completed_at
           END,
           updated_at = now(),
           metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
             'closed_by_workflow_run_status',
             v_status
           )
     WHERE workflow_run_id = p_workflow_run_id
       AND step_status IN ('pending', 'in_progress', 'running');
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.run_workflow_run_triggers_worker()
 RETURNS json
 LANGUAGE plpgsql
AS $function$
DECLARE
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

COMMIT;
