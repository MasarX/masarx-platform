-- Within one organization, a client or sender account reaches only its own rows and settings. Until now several label,
-- geocode and settings reads compared the organization alone, so a client could read or change another client's data
-- and a sender could read another sender's.
--
-- Organization and platform accounts keep the access they have. A client also reaches its senders. A sender also
-- reaches its parent client's settings and templates, because it inherits them. No column, signature or return shape
-- changes, and no existing grant changes, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- One shipment, for functions that read with the owner's rights. It repeats the shipments_select row policy.
CREATE FUNCTION public.shipment_scope_visible_to_caller_v1(
  p_organization_id uuid,
  p_client_id uuid,
  p_sender_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT COALESCE(
    public.is_platform_user()
    OR (
      public.user_has_resource_capability_v1('shipments', 'read')
      AND CASE public.current_user_scope_type()
        WHEN 'tenant' THEN p_organization_id = public.current_user_org_id()
        WHEN 'client' THEN p_client_id = public.current_user_client_id()
        WHEN 'sender' THEN p_sender_id = public.current_user_sender_id()
      END
    ), FALSE);
$function$;

REVOKE ALL ON FUNCTION public.shipment_scope_visible_to_caller_v1(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.shipment_scope_visible_to_caller_v1(uuid, uuid, uuid)
  IS 'Whether the signed-in caller may read a shipment with this organization, client and sender. Same rule as the shipments_select policy.';

CREATE OR REPLACE FUNCTION public.label_designer_get_sample_payload(p_shipment_id uuid, p_shipment_box_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_actor_org UUID := public.current_user_org_id();
  v_shipment_org UUID;
  v_visible BOOLEAN;
  v_payload JSONB;
  v_service_role BOOLEAN := public.label_designer_is_service_role_v1();
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code','auth_required','message','Authentication required'));
  END IF;

  IF v_actor_org IS NULL AND NOT v_service_role THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code','org_required','message','Organization context required'));
  END IF;

  IF p_shipment_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code','shipment_id_required','message','shipment_id is required'));
  END IF;

  SELECT s.organization_id,
         public.shipment_scope_visible_to_caller_v1(s.organization_id, s.client_id, s.sender_id)
    INTO v_shipment_org, v_visible
    FROM public.shipments s
   WHERE s.id = p_shipment_id
   LIMIT 1;

  -- A shipment the caller may not read answers the same as one that does not exist.
  IF v_shipment_org IS NULL
     OR (NOT v_service_role AND NOT v_visible) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code','shipment_not_found','message','Shipment not accessible'));
  END IF;

  IF NOT v_service_role
     AND NOT public.user_has_capability_v1('label_design.read', 'tenant', v_shipment_org) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','access_denied','message','label_design.read capability is required')
    );
  END IF;

  SELECT to_jsonb(payload)
    INTO v_payload
    FROM public.shipment_label_payload_v payload
   WHERE payload.shipment_id = p_shipment_id
     AND (
       p_shipment_box_id IS NULL
       OR payload.shipment_box_id = p_shipment_box_id
     )
   ORDER BY payload.box_number NULLS FIRST
   LIMIT 1;

  IF v_payload IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code','payload_not_found','message','Label payload not found'));
  END IF;

  RETURN jsonb_build_object('ok', TRUE, 'payload', v_payload);
END;
$function$;

REVOKE ALL ON FUNCTION public.label_designer_get_sample_payload(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.label_designer_get_sample_payload(uuid, uuid) TO anon, authenticated, service_role;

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
        IF current_user_org_id() IS NULL OR current_user_org_id() <> v_label.organization_id
           OR NOT public.shipment_scope_visible_to_caller_v1(
             v_label.organization_id, v_label.client_id, v_label.sender_id
           ) THEN
            RAISE EXCEPTION 'Access denied for label %', p_label_id;
        END IF;
        IF NOT public.user_has_capability_v1('labels.reprint', 'tenant', v_label.organization_id) THEN
            RAISE EXCEPTION 'labels.reprint capability is required';
        END IF;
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
        IF p_is_privileged IS NOT TRUE THEN
            RAISE EXCEPTION 'Access denied for label %', p_label_id;
        END IF;
        RAISE EXCEPTION 'Label % not found', p_label_id;
    END IF;

    IF p_is_privileged IS NOT TRUE THEN
        IF public.current_user_org_id() IS DISTINCT FROM v_label.organization_id
           OR NOT public.shipment_scope_visible_to_caller_v1(
             v_label.organization_id, v_label.client_id, NULL
           ) THEN
            RAISE EXCEPTION 'Access denied for label %', p_label_id;
        END IF;
        IF NOT public.user_has_capability_v1('labels.reprint', 'tenant', v_label.organization_id) THEN
            RAISE EXCEPTION 'labels.reprint capability is required';
        END IF;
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

REVOKE ALL ON FUNCTION public.request_label_artifact_reprint_v1(uuid, text, uuid, text, boolean)
  FROM PUBLIC, anon, authenticated, service_role;

-- Settings lookups. Every scope a client or sender names must be its own, or one it inherits from.
CREATE OR REPLACE FUNCTION public.settings_policy_assert_context_scope_v1(p_category text, p_context jsonb, p_scope_path jsonb DEFAULT NULL::jsonb, p_bound_org uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_context JSONB := COALESCE(p_context, '{}'::jsonb);
  v_map_context BOOLEAN := p_category = 'map_policy' AND p_scope_path IS NULL;
  v_claims JSONB := COALESCE(auth.jwt(), '{}'::jsonb);
  v_subject TEXT := COALESCE(NULLIF(current_setting('request.jwt.claim.sub', TRUE), ''),
                             NULLIF(v_claims ->> 'sub', ''));
  v_claim_role TEXT := COALESCE(NULLIF(v_claims ->> 'role', ''),
                                NULLIF(current_setting('request.jwt.claim.role', TRUE), ''));
  v_sql_role TEXT := COALESCE(NULLIF(current_setting('role', TRUE), 'none'), session_user);
  v_has_jwt BOOLEAN := v_claim_role IS NOT NULL OR v_subject IS NOT NULL OR v_claims <> '{}'::jsonb;
  v_role TEXT := CASE WHEN v_has_jwt THEN v_claim_role ELSE v_sql_role END;
  v_has_uuid_subject BOOLEAN := public.mapping_studio_try_uuid_v1(v_subject) IS NOT NULL
    AND (v_claims ->> 'sub' IS NULL OR public.mapping_studio_try_uuid_v1(v_claims ->> 'sub') IS NOT NULL);
  v_has_privileged_scope BOOLEAN := FALSE;
  v_target_org UUID;
  v_scope_org UUID;
  v_allowed_org UUID;
  v_resource_rel REGCLASS;
  v_scope RECORD;
  v_caller_scope_type TEXT;
  v_caller_scope_id UUID;
  v_caller_client_id UUID;
  v_check_caller BOOLEAN := FALSE;
BEGIN
  IF jsonb_typeof(v_context) IS DISTINCT FROM 'object' THEN
    IF v_map_context THEN
      RAISE EXCEPTION 'map_policy context must be a JSON object' USING ERRCODE = '22023';
    END IF;
    v_context := '{}'::jsonb;
  END IF;

  -- A request retains its SQL role inside a definer. Edge lookups are limited to their workflow categories.
  v_has_privileged_scope := COALESCE(v_role = 'service_role', FALSE);
  IF v_role = v_sql_role THEN
    IF p_scope_path IS NOT NULL THEN
      v_has_privileged_scope := v_has_privileged_scope OR COALESCE(
        (v_role IN ('edge_api_gateway_role', 'edge_webhook_role', 'edge_api_caller_role', 'edge_label_renderer_role')
          AND p_category IN ('workflow_defaults', 'worker_cadence', 'outbound_retry_policy',
                             'provider_failover_policy', 'provider_usage_policy'))
        OR (v_role = 'edge_label_renderer_role'
          AND p_category IN ('label_design', 'label_print_policy', 'shipment_reference_policy'))
        OR (v_role = 'edge_api_caller_role' AND p_category = 'outbound_egress_policy')
        OR (v_role IN ('edge_api_gateway_role', 'edge_webhook_role') AND p_category = 'shipment_operation_policy'),
        FALSE
      );
      IF p_bound_org IS NULL AND NOT v_has_privileged_scope AND v_role = 'edge_api_gateway_role'
          AND v_context ? 'webhook_source_id' THEN
        -- Bind configured account lookups to the source's organization.
        SELECT s.organization_id INTO p_bound_org
        FROM public.webhook_sources s
        WHERE s.id = public.mapping_studio_try_uuid_v1(v_context ->> 'webhook_source_id')
          AND s.enabled
          AND EXISTS (
            SELECT 1 FROM public.api_routes r
            JOIN public.api_route_packs p ON p.id = r.pack_id
            WHERE r.enabled AND p.enabled
              AND COALESCE(NULLIF(r.policy #>> '{provider_account,category}', ''),
                           NULLIF(r.policy #>> '{auth,binding_category}', '')) = p_category
          );
      END IF;
    ELSIF v_role = 'edge_api_gateway_role' THEN
      v_has_privileged_scope := COALESCE(p_category IN ('public_tracking_policy', 'shipment_promise_policy'), FALSE);
    END IF;
  END IF;
  IF NOT v_has_privileged_scope AND v_has_uuid_subject THEN
    v_has_privileged_scope := COALESCE(public.is_platform_user(), FALSE);
  END IF;

  IF p_bound_org IS NULL AND NOT v_map_context AND (v_has_privileged_scope
      OR (NOT v_has_jwt AND session_user IN ('postgres', 'supabase_admin') AND v_sql_role = session_user)) THEN
    RETURN;
  END IF;

  -- A signed-in user names only clients, senders and sources it may see, also inside a definer. Edge roles keep the
  -- organization rule below.
  IF v_has_uuid_subject AND NOT v_has_privileged_scope
     AND COALESCE(v_role, '') NOT LIKE 'edge\_%' THEN
    v_check_caller := TRUE;
    SELECT u.access_scope_type, u.access_scope_id,
           CASE u.access_scope_type WHEN 'client' THEN u.access_scope_id WHEN 'sender' THEN s.client_id END
      INTO v_caller_scope_type, v_caller_scope_id, v_caller_client_id
      FROM public.users u
      LEFT JOIN public.senders s ON u.access_scope_type = 'sender' AND s.id = u.access_scope_id
     WHERE u.id = public.mapping_studio_try_uuid_v1(v_subject);
  END IF;

  FOR v_scope IN
    SELECT selector.scope_type,
           CASE WHEN v_map_context THEN public.map_policy_context_uuid_v1(v_context, selector.context_key)
                ELSE public.mapping_studio_try_uuid_v1(v_context ->> selector.context_key)
           END AS scope_id
      FROM (VALUES ('tenant', 'organization_id'), ('client', 'client_id'), ('sender', 'sender_id'),
                   ('source', 'webhook_source_id'), ('resource', 'resource_id')) selector(scope_type, context_key)
     WHERE p_scope_path IS NULL AND v_context ? selector.context_key
    UNION
    SELECT r.scope_type, public.mapping_studio_try_uuid_v1(v_context ->> k.context_key)
      FROM public.scope_type_registry r
      CROSS JOIN LATERAL jsonb_array_elements_text(r.context_keys) k(context_key)
     WHERE p_scope_path IS NOT NULL AND r.is_enabled AND r.entity_table IS NOT NULL
       AND v_context ? k.context_key
    UNION
    SELECT entry ->> 'scope_type', public.mapping_studio_try_uuid_v1(entry ->> 'scope_id')
      FROM jsonb_array_elements(p_scope_path) AS path(entry)
  LOOP
    CONTINUE WHEN v_scope.scope_id IS NULL;

    IF v_scope.scope_type = 'tenant' THEN
      SELECT id INTO v_scope_org FROM public.organizations WHERE id = v_scope.scope_id;
    ELSIF p_scope_path IS NOT NULL THEN
      v_scope_org := public.resolve_organization_id_for_scope_v1(v_scope.scope_type, v_scope.scope_id);
    ELSIF v_scope.scope_type = 'client' THEN
      SELECT organization_id INTO v_scope_org FROM public.clients WHERE id = v_scope.scope_id;
    ELSIF v_scope.scope_type = 'sender' THEN
      SELECT c.organization_id INTO v_scope_org
        FROM public.senders s JOIN public.clients c ON c.id = s.client_id
       WHERE s.id = v_scope.scope_id;
    ELSIF v_scope.scope_type = 'source' THEN
      SELECT ws.organization_id INTO v_scope_org
        FROM public.webhook_sources ws
        LEFT JOIN public.senders s ON s.id = ws.sender_id
        LEFT JOIN public.clients c ON c.id = s.client_id
       WHERE ws.id = v_scope.scope_id
         AND (ws.sender_id IS NULL OR c.organization_id = ws.organization_id);
    ELSE
      SELECT resource_scope_rel INTO v_resource_rel
        FROM public.settings_category_registry WHERE category = p_category;
      v_scope_org := NULL;
      IF v_resource_rel IS NOT NULL THEN
        BEGIN
          EXECUTE format('SELECT organization_id FROM %s WHERE id = $1', v_resource_rel)
            INTO v_scope_org USING v_scope.scope_id;
        EXCEPTION WHEN undefined_column OR undefined_table THEN
          v_scope_org := NULL;
        END;
      END IF;
    END IF;

    IF v_scope_org IS NULL OR (v_target_org IS NOT NULL AND v_target_org <> v_scope_org) THEN
      RAISE EXCEPTION 'Policy context is outside the permitted organization scope' USING ERRCODE = '42501';
    END IF;
    v_target_org := v_scope_org;

    -- A client reaches itself and its senders. A sender reaches itself and its parent client. A source without a
    -- sender belongs to the organization.
    IF v_check_caller AND v_caller_scope_type IS DISTINCT FROM 'tenant'
       AND (CASE v_scope.scope_type
         WHEN 'client' THEN v_scope.scope_id IS DISTINCT FROM v_caller_client_id
         WHEN 'sender' THEN NOT EXISTS (
           SELECT 1 FROM public.senders s
            WHERE s.id = v_scope.scope_id AND s.client_id = v_caller_client_id
              AND (v_caller_scope_type = 'client' OR s.id = v_caller_scope_id))
         WHEN 'source' THEN EXISTS (
           SELECT 1 FROM public.webhook_sources ws
             JOIN public.senders s ON s.id = ws.sender_id
            WHERE ws.id = v_scope.scope_id
              AND (s.client_id IS DISTINCT FROM v_caller_client_id
                OR (v_caller_scope_type IS DISTINCT FROM 'client' AND s.id IS DISTINCT FROM v_caller_scope_id)))
         ELSE FALSE
       END) THEN
      RAISE EXCEPTION 'Policy context is outside the permitted organization scope' USING ERRCODE = '42501';
    END IF;
  END LOOP;

  IF v_target_org IS NULL OR (p_bound_org IS NULL AND v_has_privileged_scope) THEN
    RETURN;
  END IF;

  IF p_bound_org IS NOT NULL THEN
    v_allowed_org := p_bound_org;
  ELSIF v_has_uuid_subject THEN
    v_allowed_org := public.current_user_org_id();
  END IF;
  IF v_allowed_org IS DISTINCT FROM v_target_org THEN
    RAISE EXCEPTION 'Policy context is outside the permitted organization scope' USING ERRCODE = '42501';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.settings_policy_assert_context_scope_v1(text, jsonb, jsonb, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- A geocode follows its address. api.ui_geocodes_with_latlng_v1 reads with the caller's rights, so this covers it.
ALTER POLICY geocodes_select_authenticated ON public.geocodes
USING (
  organization_id = (SELECT public.current_user_org_id())
  AND (
    (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
    OR (
      client_id = (SELECT public.current_user_client_id())
      AND EXISTS (SELECT 1 FROM public.addresses a WHERE a.id = geocodes.address_id AND a.client_id = geocodes.client_id)
    )
  )
);

-- Labels. A sender's label is the label of one of its shipments.
ALTER POLICY label_jobs_select_authenticated ON public.label_jobs
USING (
  organization_id = (SELECT public.current_user_org_id())
  AND (
    (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
    OR (
      client_id = (SELECT public.current_user_client_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'client'
        OR EXISTS (
          SELECT 1 FROM public.shipments s
          WHERE s.id = label_jobs.shipment_id AND s.sender_id = (SELECT public.current_user_sender_id())
        )
      )
    )
  )
);

ALTER POLICY label_versions_tenant_select ON public.label_versions
USING (
  organization_id = (SELECT public.current_user_org_id())
  AND (
    (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
    OR (
      client_id = (SELECT public.current_user_client_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'client'
        OR EXISTS (
          SELECT 1 FROM public.shipments s
          WHERE s.id = label_versions.shipment_id AND s.sender_id = (SELECT public.current_user_sender_id())
        )
      )
    )
  )
);

-- An artifact is the label of a route, a handling unit or a warehouse transfer. None of them belongs to a sender.
ALTER POLICY label_artifacts_select_authenticated ON public.label_artifacts
USING (
  organization_id = (SELECT public.current_user_org_id())
  AND (
    (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
    OR (
      (SELECT public.current_user_scope_type()) = 'client'
      AND client_id = (SELECT public.current_user_client_id())
    )
  )
);

-- Label templates. The template carries the scope; its sections, tokens, validation and directory row follow it.
ALTER POLICY label_template_specs_select_authenticated ON public.label_template_specs
USING (
  organization_id = (SELECT public.current_user_org_id())
  AND (
    (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
    OR template_scope_type IN ('global', 'tenant')
    OR (template_scope_type = 'client' AND template_scope_id = (SELECT public.current_user_client_id()))
    OR (
      template_scope_type = 'sender'
      AND CASE (SELECT public.current_user_scope_type())
        WHEN 'sender' THEN template_scope_id = (SELECT public.current_user_sender_id())
        WHEN 'client' THEN template_scope_id IN (
          SELECT s.id FROM public.senders s WHERE s.client_id = (SELECT public.current_user_client_id()))
      END
    )
  )
);

ALTER POLICY label_template_validation_select ON public.label_template_validation
USING (
  (SELECT public.user_has_resource_capability_v1('label_template_validation', 'read'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_template_validation.template_id AND t.organization_id = label_template_validation.organization_id
        )
      )
    )
  )
);

ALTER POLICY label_sections_select ON public.label_sections
USING (
  (SELECT public.user_has_resource_capability_v1('label_sections', 'read'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_sections.template_id AND t.organization_id = label_sections.organization_id
        )
      )
    )
  )
);

-- An inherited template is read-only: only its own client or sender changes it.
ALTER POLICY label_sections_insert ON public.label_sections
WITH CHECK (
  (SELECT public.user_has_resource_capability_v1('label_sections', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_sections.template_id AND t.organization_id = label_sections.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
);

ALTER POLICY label_sections_update ON public.label_sections
USING (
  (SELECT public.user_has_resource_capability_v1('label_sections', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_sections.template_id AND t.organization_id = label_sections.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
)
WITH CHECK (
  (SELECT public.user_has_resource_capability_v1('label_sections', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_sections.template_id AND t.organization_id = label_sections.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
);

ALTER POLICY label_sections_delete ON public.label_sections
USING (
  (SELECT public.user_has_resource_capability_v1('label_sections', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_sections.template_id AND t.organization_id = label_sections.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
);

ALTER POLICY label_design_tokens_select ON public.label_design_tokens
USING (
  (SELECT public.user_has_resource_capability_v1('label_design_tokens', 'read'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_design_tokens.template_id AND t.organization_id = label_design_tokens.organization_id
        )
      )
    )
  )
);

-- An inherited template is read-only: only its own client or sender changes it.
ALTER POLICY label_design_tokens_insert ON public.label_design_tokens
WITH CHECK (
  (SELECT public.user_has_resource_capability_v1('label_design_tokens', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_design_tokens.template_id AND t.organization_id = label_design_tokens.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
);

ALTER POLICY label_design_tokens_update ON public.label_design_tokens
USING (
  (SELECT public.user_has_resource_capability_v1('label_design_tokens', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_design_tokens.template_id AND t.organization_id = label_design_tokens.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
)
WITH CHECK (
  (SELECT public.user_has_resource_capability_v1('label_design_tokens', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_design_tokens.template_id AND t.organization_id = label_design_tokens.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
);

ALTER POLICY label_design_tokens_delete ON public.label_design_tokens
USING (
  (SELECT public.user_has_resource_capability_v1('label_design_tokens', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_design_tokens.template_id AND t.organization_id = label_design_tokens.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
);

-- Decision logs. A row belongs to the client or sender the decision was made for.
ALTER POLICY settings_resolution_log_authenticated_read ON public.settings_resolution_log
USING (
  (SELECT public.user_has_capability_v1('settings.read'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND CASE (SELECT public.current_user_scope_type())
        WHEN 'tenant' THEN TRUE
        WHEN 'client' THEN
          scope_path @> (SELECT jsonb_build_array(jsonb_build_object('scope_type', 'client', 'scope_id', public.current_user_client_id())))
          OR inputs ->> 'client_id' = (SELECT public.current_user_client_id())::text
        WHEN 'sender' THEN
          scope_path @> (SELECT jsonb_build_array(jsonb_build_object('scope_type', 'sender', 'scope_id', public.current_user_sender_id())))
          OR inputs ->> 'sender_id' = (SELECT public.current_user_sender_id())::text
        ELSE FALSE
      END
    )
  )
);

ALTER POLICY workflow_binding_dispatches_authenticated_select ON public.workflow_binding_dispatches
USING (
  (SELECT public.is_platform_user())
  OR (
    organization_id = (SELECT public.current_user_org_id())
    AND CASE (SELECT public.current_user_scope_type())
      WHEN 'tenant' THEN TRUE
      WHEN 'client' THEN
        client_id = (SELECT public.current_user_client_id())
        OR (client_id IS NULL AND sender_id IN (
          SELECT s.id FROM public.senders s WHERE s.client_id = (SELECT public.current_user_client_id())))
      WHEN 'sender' THEN sender_id = (SELECT public.current_user_sender_id())
      ELSE FALSE
    END
  )
);

COMMIT;
