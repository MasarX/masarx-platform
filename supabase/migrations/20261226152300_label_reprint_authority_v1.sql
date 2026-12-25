-- A label reprint needs labels.reprint, the permission the Console already asks for before it shows the button.
--
-- request_label_reprint checked only the organization, so any signed-in account of it, senders and drivers included,
-- could queue a reprint of any label and name someone else as the person who asked. An account limited to a client or
-- sender that is granted labels.reprint reaches only labels of that client or sender, and the requester is always the
-- signed-in user. Service calls are unchanged. Grants are unchanged.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.request_label_reprint(p_label_id uuid, p_reprint_reason text, p_actor_id uuid DEFAULT NULL::uuid, p_requested_source text DEFAULT 'reprint'::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_label RECORD;
    v_template_snapshot JSONB;
    v_template_version INTEGER;
    v_template_id UUID;
    v_retry JSONB;
    v_max_attempts INTEGER;
    v_job_id UUID;
    v_context JSONB;
    v_workflow_run_id UUID;
    v_workflow_run_step_id UUID;
    v_created_wrapper BOOLEAN := FALSE;
    v_reprint_reason TEXT := NULLIF(btrim(COALESCE(p_reprint_reason, '')), '');
    v_source_label_version_id UUID := NULL;
    v_source_label_version_number INTEGER := NULL;
    v_claims JSONB := NULLIF(COALESCE(current_setting('request.jwt.claims', true), ''), '')::jsonb;
    v_claim_role TEXT := COALESCE(
      lower(NULLIF(btrim(COALESCE(auth.jwt() ->> 'role', '')), '')),
      lower(NULLIF(btrim(COALESCE(current_setting('request.jwt.claim.role', true), '')), '')),
      lower(NULLIF(btrim(COALESCE(v_claims ->> 'role', '')), ''))
    );
    v_sql_role TEXT := NULLIF(lower(NULLIF(btrim(COALESCE(current_setting('role', true), '')), '')), 'none');
    v_has_jwt_context BOOLEAN := v_claim_role IS NOT NULL
      OR COALESCE(v_claims, '{}'::jsonb) <> '{}'::jsonb
      OR NULLIF(btrim(COALESCE(current_setting('request.jwt.claim.sub', true), '')), '') IS NOT NULL;
    v_is_privileged BOOLEAN := CASE
      WHEN v_has_jwt_context THEN COALESCE(v_claim_role IN ('service_role'), FALSE)
      ELSE COALESCE(COALESCE(v_sql_role, lower(session_user)) IN ('service_role'), FALSE)
        OR (session_user IN ('postgres', 'supabase_admin')
          AND (v_sql_role IS NULL OR v_sql_role = lower(session_user)))
    END;
BEGIN
    SELECT
        l.*,
        s.organization_id,
        s.client_id,
        s.sender_id,
        sb.id AS matched_box_id
    INTO v_label
    FROM public.labels l
    JOIN public.shipments s ON s.id = l.shipment_id
    LEFT JOIN public.shipment_boxes sb ON sb.barcode = l.barcode
    WHERE l.id = p_label_id;

    IF NOT FOUND THEN
        RETURN public.request_label_artifact_reprint_v1(
            p_label_id, p_reprint_reason, p_actor_id, p_requested_source, v_is_privileged
        );
    END IF;

    IF NOT v_is_privileged THEN
        IF current_user_org_id() IS NULL OR current_user_org_id() <> v_label.organization_id THEN
            RAISE EXCEPTION 'Access denied for label %', p_label_id;
        END IF;
        IF NOT public.user_has_capability_v1('labels.reprint', 'tenant', v_label.organization_id)
           OR (CASE public.current_user_scope_type()
             WHEN 'client' THEN v_label.client_id IS DISTINCT FROM public.current_user_client_id()
             WHEN 'sender' THEN v_label.sender_id IS DISTINCT FROM public.current_user_sender_id()
             ELSE FALSE
           END) THEN
            RAISE EXCEPTION 'Access denied for label %', p_label_id USING ERRCODE = '42501';
        END IF;
        p_actor_id := auth.uid();
    END IF;

    SELECT label_version_id, version_number
    INTO v_source_label_version_id, v_source_label_version_number
    FROM public.ensure_label_active_version_v1(v_label.id, v_label.shipment_id);

    v_template_snapshot := COALESCE(v_label.metadata -> 'template', '{}'::jsonb);

    IF jsonb_typeof(v_template_snapshot) IS DISTINCT FROM 'object'
        OR v_template_snapshot = '{}'::jsonb THEN
        SELECT
            rt.template_snapshot,
            rt.template_version,
            rt.template_id,
            rt.max_attempts,
            rt.retry_backoff
        INTO v_template_snapshot,
             v_template_version,
             v_template_id,
             v_max_attempts,
             v_retry
        FROM public.resolve_label_template(
            v_label.organization_id,
            v_label.client_id,
            v_label.sender_id,
            v_label.label_type
        ) AS rt
        LIMIT 1;
    ELSE
        v_template_version := COALESCE((v_template_snapshot ->> 'template_version')::INTEGER, 1);
        v_template_id := COALESCE(v_label.layout_template_id, (v_template_snapshot ->> 'template_id')::UUID);
        v_retry := COALESCE(v_template_snapshot -> 'label_config' -> 'retry_backoff_seconds', '[]'::jsonb);
        v_max_attempts := COALESCE((v_template_snapshot -> 'label_config' ->> 'max_attempts')::INTEGER, 5);
    END IF;

    IF v_template_id IS NULL THEN
        RAISE EXCEPTION 'Template reference missing for label %', p_label_id;
    END IF;

    v_context := jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_label.organization_id,
        'client_id', v_label.client_id,
        'sender_id', v_label.sender_id,
        'shipment_id', v_label.shipment_id,
        'shipment_box_id', v_label.matched_box_id,
        'label_id', p_label_id,
        'label_type', v_label.label_type,
        'job_purpose', 'reprint',
        'requested_source', p_requested_source,
        'source_label_version_id', v_source_label_version_id
    ));

    SELECT workflow_run_id, workflow_run_step_id, created_wrapper
    INTO v_workflow_run_id, v_workflow_run_step_id, v_created_wrapper
    FROM public.ensure_label_job_workflow_context(v_context)
    LIMIT 1;

    INSERT INTO public.label_jobs (
        organization_id,
        client_id,
        shipment_id,
        shipment_box_id,
        label_id,
        label_type,
        template_id,
        template_version,
        template_snapshot,
        status,
        attempts,
        max_attempts,
        scheduled_at,
        job_purpose,
        idempotency_key,
        requested_by,
        requested_source,
        reprint_reason,
        source_label_version_id,
        renderer_hint,
        retry_state,
        workflow_run_step_id
    )
    VALUES (
        v_label.organization_id,
        v_label.client_id,
        v_label.shipment_id,
        v_label.matched_box_id,
        p_label_id,
        v_label.label_type,
        v_template_id,
        v_template_version,
        v_template_snapshot,
        'pending',
        0,
        COALESCE(v_max_attempts, 5),
        now(),
        'reprint',
        gen_random_uuid()::text,
        p_actor_id,
        p_requested_source,
        v_reprint_reason,
        v_source_label_version_id,
        v_template_snapshot -> 'label_config' ->> 'provider_hint',
        COALESCE(v_retry, '[]'::jsonb),
        v_workflow_run_step_id
    )
    RETURNING id INTO v_job_id;

    IF v_created_wrapper AND v_job_id IS NOT NULL THEN
      UPDATE public.workflow_run_steps
      SET operation_result = jsonb_strip_nulls(jsonb_build_object(
            'label_job_id', v_job_id,
            'label_type', v_label.label_type,
            'job_purpose', 'reprint',
            'source_label_version_id', v_source_label_version_id
          )),
          updated_at = now()
      WHERE id = v_workflow_run_step_id;

      UPDATE public.workflow_runs
      SET context = jsonb_strip_nulls(COALESCE(context, '{}'::jsonb) || jsonb_build_object(
            'label_job_id', v_job_id,
            'label_job_status', 'pending'
          )),
          updated_at = now()
      WHERE id = v_workflow_run_id;
    END IF;

    PERFORM public.log_decision(
        p_organization_id := v_label.organization_id,
        p_decision_category := 'label_job',
        p_resource_type := 'label_job',
        p_resource_id := v_job_id,
        p_decision_point := 'request_label_reprint',
        p_decision_outcome := 'enqueued',
        p_performed_by_system := 'workflow_engine',
        p_correlation_id := NULL,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
            'label_id', p_label_id,
            'label_type', v_label.label_type,
            'template_id', v_template_id,
            'template_version', v_template_version,
            'requested_source', p_requested_source,
            'source_label_version_id', v_source_label_version_id,
            'source_label_version_number', v_source_label_version_number
        )),
        p_decision_reason := v_reprint_reason
    );

    RETURN v_job_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.request_label_reprint(uuid, text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.request_label_reprint(uuid, text, uuid, text) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.request_label_artifact_reprint_v1(p_label_id uuid, p_reprint_reason text, p_actor_id uuid, p_requested_source text, p_is_privileged boolean)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_label public.label_artifacts%ROWTYPE;
    v_template_snapshot JSONB;
    v_template_version INTEGER;
    v_template_id UUID;
    v_retry JSONB;
    v_max_attempts INTEGER;
    v_job_id UUID;
    v_context JSONB;
    v_workflow_run_id UUID;
    v_workflow_run_step_id UUID;
    v_created_wrapper BOOLEAN := FALSE;
    v_reprint_reason TEXT := NULLIF(btrim(COALESCE(p_reprint_reason, '')), '');
    v_source_job public.label_jobs%ROWTYPE;
BEGIN
    SELECT * INTO v_label
    FROM public.label_artifacts
    WHERE id = p_label_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Label % not found', p_label_id;
    END IF;

    IF p_is_privileged IS NOT TRUE THEN
        IF public.current_user_org_id() IS DISTINCT FROM v_label.organization_id THEN
            RAISE EXCEPTION 'Access denied for label %', p_label_id;
        END IF;
        -- These labels name no sender.
        IF NOT public.user_has_capability_v1('labels.reprint', 'tenant', v_label.organization_id)
           OR (CASE public.current_user_scope_type()
             WHEN 'client' THEN v_label.client_id IS DISTINCT FROM public.current_user_client_id()
             WHEN 'sender' THEN TRUE
             ELSE FALSE
           END) THEN
            RAISE EXCEPTION 'Access denied for label %', p_label_id USING ERRCODE = '42501';
        END IF;
        p_actor_id := auth.uid();
    END IF;

    IF v_label.source_label_job_id IS NOT NULL THEN
        SELECT *
        INTO v_source_job
        FROM public.label_jobs
        WHERE id = v_label.source_label_job_id
        LIMIT 1;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Source label job % not found for label_artifact %', v_label.source_label_job_id, p_label_id;
        END IF;

        v_template_snapshot := COALESCE(v_source_job.template_snapshot, '{}'::jsonb);
        v_template_version := v_source_job.template_version;
        v_template_id := v_source_job.template_id;
        v_retry := COALESCE(v_source_job.retry_state, '[]'::jsonb);
        v_max_attempts := v_source_job.max_attempts;
    ELSE
        v_template_snapshot := COALESCE(v_label.metadata -> 'template', '{}'::jsonb);

        IF jsonb_typeof(v_template_snapshot) IS DISTINCT FROM 'object'
            OR v_template_snapshot = '{}'::jsonb THEN
            SELECT
                rt.template_snapshot,
                rt.template_version,
                rt.template_id,
                rt.max_attempts,
                rt.retry_backoff
            INTO v_template_snapshot,
                 v_template_version,
                 v_template_id,
                 v_max_attempts,
                 v_retry
            FROM public.resolve_label_template(
                v_label.organization_id,
                v_label.client_id,
                NULL::uuid,
                v_label.label_type
            ) AS rt
            LIMIT 1;
        ELSE
            v_template_version := COALESCE((v_template_snapshot ->> 'template_version')::INTEGER, 1);
            v_template_id := COALESCE(v_label.layout_template_id, (v_template_snapshot ->> 'template_id')::UUID);
            v_retry := COALESCE(v_template_snapshot -> 'label_config' -> 'retry_backoff_seconds', '[]'::jsonb);
            v_max_attempts := COALESCE((v_template_snapshot -> 'label_config' ->> 'max_attempts')::INTEGER, 5);
        END IF;
    END IF;

    IF v_template_id IS NULL THEN
        RAISE EXCEPTION 'Template reference missing for label %', p_label_id;
    END IF;

    v_context := jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_label.organization_id,
        'client_id', v_label.client_id,
        'label_artifact_id', p_label_id,
        'target_type', v_label.target_type,
        'target_id', v_label.target_id,
        'target_box_id', v_label.target_box_id,
        'label_type', v_label.label_type,
        'job_purpose', 'reprint',
        'requested_source', p_requested_source,
        'source_label_job_id', v_label.source_label_job_id
    ));

    SELECT workflow_run_id, workflow_run_step_id, created_wrapper
    INTO v_workflow_run_id, v_workflow_run_step_id, v_created_wrapper
    FROM public.ensure_label_job_workflow_context(v_context)
    LIMIT 1;

    INSERT INTO public.label_jobs (
        organization_id,
        client_id,
        target_type,
        target_id,
        target_box_id,
        target_metadata,
        label_type,
        template_id,
        template_version,
        template_snapshot,
        status,
        attempts,
        max_attempts,
        scheduled_at,
        job_purpose,
        idempotency_key,
        requested_by,
        requested_source,
        reprint_reason,
        renderer_hint,
        retry_state,
        workflow_run_step_id
    )
    VALUES (
        v_label.organization_id,
        COALESCE(v_label.client_id, v_source_job.client_id),
        v_label.target_type,
        v_label.target_id,
        v_label.target_box_id,
        jsonb_strip_nulls(COALESCE(v_label.metadata, '{}'::jsonb) || jsonb_build_object(
            'source_label_artifact_id', p_label_id,
            'source_label_job_id', v_label.source_label_job_id,
            'reprint_reason', v_reprint_reason
        )),
        v_label.label_type,
        v_template_id,
        COALESCE(v_template_version, 1),
        v_template_snapshot,
        'pending',
        0,
        COALESCE(v_max_attempts, 5),
        now(),
        'reprint',
        gen_random_uuid()::text,
        p_actor_id,
        p_requested_source,
        v_reprint_reason,
        v_template_snapshot -> 'label_config' ->> 'provider_hint',
        COALESCE(v_retry, '[]'::jsonb),
        v_workflow_run_step_id
    )
    RETURNING id INTO v_job_id;

    IF v_created_wrapper AND v_job_id IS NOT NULL THEN
      UPDATE public.workflow_run_steps
      SET operation_result = jsonb_strip_nulls(jsonb_build_object(
            'label_job_id', v_job_id,
            'label_type', v_label.label_type,
            'job_purpose', 'reprint',
            'source_label_artifact_id', p_label_id
          )),
          updated_at = now()
      WHERE id = v_workflow_run_step_id;

      UPDATE public.workflow_runs
      SET context = jsonb_strip_nulls(COALESCE(context, '{}'::jsonb) || jsonb_build_object(
            'label_job_id', v_job_id,
            'label_job_status', 'pending',
            'source_label_artifact_id', p_label_id
          )),
          updated_at = now()
      WHERE id = v_workflow_run_id;
    END IF;

    PERFORM public.log_decision(
        p_organization_id := v_label.organization_id,
        p_decision_category := 'label_job',
        p_resource_type := 'label_job',
        p_resource_id := v_job_id,
        p_decision_point := 'request_label_reprint',
        p_decision_outcome := 'enqueued',
        p_performed_by_system := 'workflow_engine',
        p_correlation_id := NULL,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
            'label_artifact_id', p_label_id,
            'label_type', v_label.label_type,
            'template_id', v_template_id,
            'template_version', v_template_version,
            'requested_source', p_requested_source,
            'source_label_job_id', v_label.source_label_job_id,
            'target_type', v_label.target_type,
            'target_id', v_label.target_id,
            'target_box_id', v_label.target_box_id
        )),
        p_decision_reason := v_reprint_reason
    );

    RETURN v_job_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.request_label_artifact_reprint_v1(uuid, text, uuid, text, boolean) FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
