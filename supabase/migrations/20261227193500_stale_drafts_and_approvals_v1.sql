-- Work that was waiting when something newer went live no longer replaces it silently.
--
-- Label designs: a draft holds the complete design of its level. Publishing one that was started before the design now
-- in use dropped the newer design without a word. Publishing now answers draft_out_of_date, and the draft list marks
-- those drafts with superseded_at so the screens can offer to continue in a new draft. The draft's own created_at is
-- compared, so drafts from before this release are covered without a backfill.
--
-- Settings: a request approved after a later request for the same setting had gone live put the older value back.
-- Approving it is now refused with settings_change_superseded, as settings_override_changed already does for removals,
-- and the apply step fails the same way when two approved requests run out of order. The request can still be refused.
--
-- Rollback: no table changes. The previous release shows the new refusals as an ordinary failed action and ignores
-- superseded_at.
--
-- Effective grants: EXECUTE on the two new functions to service_role alone. Grants on replaced functions are unchanged.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.label_design_live_since_v1(p_scope_type text, p_scope_id uuid)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path TO public, pg_temp
AS $function$
  -- effective_from can be set ahead of time although the row in settings already applies.
  SELECT LEAST(sv.effective_from, sv.approved_at)
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
   WHERE s.category = 'label_design' AND s.scope_type = p_scope_type AND s.scope_hash = p_scope_id;
$function$;
REVOKE ALL ON FUNCTION public.label_design_live_since_v1(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.label_design_live_since_v1(text, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.label_designer_list_drafts(
  p_scope_type TEXT,
  p_scope_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org UUID := current_user_org_id();
  v_scope_check JSONB;
  v_service_role BOOLEAN := public.label_designer_is_service_role_v1();
  v_drafts JSONB;
  v_label_types JSONB;
  v_live_since TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'auth_required', 'message', 'Authentication required'));
  END IF;

  IF v_org IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'org_required', 'message', 'Organization context required'));
  END IF;

  v_scope_check := public.label_designer_assert_scope(p_scope_type, p_scope_id);
  IF COALESCE((v_scope_check->>'ok')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', v_scope_check);
  END IF;

  IF NOT v_service_role
     AND NOT public.user_has_capability_v1('label_design.read', p_scope_type, p_scope_id) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','access_denied','message','label_design.read capability is required')
    );
  END IF;

  v_live_since := public.label_design_live_since_v1(p_scope_type, p_scope_id);

  -- superseded_at is set only on an open draft that publishing would refuse.
  SELECT COALESCE(jsonb_agg(to_jsonb(d) || jsonb_build_object('superseded_at',
      CASE WHEN d.status = 'draft' AND v_live_since > d.created_at THEN v_live_since END) ORDER BY d.updated_at DESC, d.created_at DESC), '[]'::jsonb)
    INTO v_drafts
    FROM public.label_design_drafts d
   WHERE d.organization_id = v_org
     AND d.scope_type = p_scope_type
     AND d.scope_id = p_scope_id;

  -- Global canonical lookup catalog: no tenant override columns exist here.
  SELECT COALESCE(jsonb_agg(jsonb_build_object('value', lv.value, 'label', lv.label)
    ORDER BY lv.sort_order NULLS LAST, lv.label, lv.value), '[]'::jsonb)
    INTO v_label_types
    FROM public.lookup_definitions ld
    JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
   WHERE ld.category = 'label_type'
     AND lv.status = 'active'
     AND (lv.effective_from IS NULL OR lv.effective_from <= now())
     AND (lv.effective_until IS NULL OR lv.effective_until > now());

  RETURN jsonb_build_object('ok', TRUE, 'drafts', COALESCE(v_drafts, '[]'::jsonb),
    'label_types', v_label_types);
END;
$function$;
REVOKE ALL ON FUNCTION public.label_designer_list_drafts(text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.label_designer_list_drafts(text, uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.label_designer_publish_label_design_draft(p_draft_id uuid, p_change_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org UUID := current_user_org_id();
  v_now TIMESTAMPTZ := workflow_now();
  v_draft public.label_design_drafts%ROWTYPE;
  v_validation JSONB;
  v_schema_version INT;
  v_scope_hash UUID;
  v_next_version INT;
  v_settings_version_id UUID;
  v_reason TEXT;
  v_service_role BOOLEAN := public.label_designer_is_service_role_v1();
  v_superseded_at TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','auth_required','message','Authentication required')
    );
  END IF;

  IF v_org IS NULL THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','org_required','message','Organization context required')
    );
  END IF;

  SELECT *
    INTO v_draft
    FROM public.label_design_drafts d
   WHERE d.id = p_draft_id
     AND d.organization_id = v_org
   LIMIT 1
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','draft_not_found','message','Draft not found')
    );
  END IF;

  IF NOT v_service_role
     AND NOT (public.label_design_scope_in_reach_v1(v_draft.scope_type, v_draft.scope_id)
       AND public.user_has_capability_v1('label_design.write', v_draft.scope_type, v_draft.scope_id)) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','access_denied','message','label_design.write capability is required')
    );
  END IF;

  IF v_draft.status IS DISTINCT FROM 'draft' THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object(
        'code','draft_not_publishable',
        'message','Draft status is not publishable',
        'status', v_draft.status
      )
    );
  END IF;

  -- Ensure the target scope belongs to the same org (write-time governance).
  IF v_draft.scope_type = 'tenant' THEN
    IF v_draft.scope_id IS DISTINCT FROM v_org THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', jsonb_build_object(
          'code','scope_invalid',
          'message','tenant scope_id must equal organization_id'
        )
      );
    END IF;
  ELSIF v_draft.scope_type = 'client' THEN
    PERFORM 1
    FROM public.clients c
    WHERE c.id = v_draft.scope_id
      AND c.organization_id = v_org;
    IF NOT FOUND THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', jsonb_build_object('code','scope_invalid','message','client not in organization')
      );
    END IF;
  ELSIF v_draft.scope_type = 'sender' THEN
    PERFORM 1
    FROM public.senders s
    JOIN public.clients c ON c.id = s.client_id
    WHERE s.id = v_draft.scope_id
      AND c.organization_id = v_org;
    IF NOT FOUND THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', jsonb_build_object('code','scope_invalid','message','sender not in organization')
      );
    END IF;
  ELSE
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','scope_type_invalid','message','Unsupported scope_type')
    );
  END IF;

  -- A design replaces the whole one in use, so a draft started before that one would undo it. The lock makes two
  -- publications for the same level wait for each other.
  PERFORM pg_advisory_xact_lock(hashtext(
    format('settings_versions:%s:%s:%s', 'label_design', v_draft.scope_type, v_draft.scope_id::text)));
  v_superseded_at := public.label_design_live_since_v1(v_draft.scope_type, v_draft.scope_id);
  IF v_superseded_at > v_draft.created_at THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object(
        'code','draft_out_of_date',
        'message','The label design in use changed after this draft was started. Review it, then continue in a new draft.',
        'superseded_at', v_superseded_at
      )
    );
  END IF;

  -- Publish gate: validate label_design templates via validate_label_renderer_config().
  v_validation := public.label_designer_validate_label_design(v_draft.draft_value);
  IF jsonb_typeof(v_validation) = 'array' AND jsonb_array_length(v_validation) > 0 THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','validation_failed','message','Draft validation failed'),
      'validation_errors', v_validation
    );
  END IF;

  SELECT sr.version
    INTO v_schema_version
    FROM public.schema_registry sr
   WHERE sr.category = 'label_design'
     AND sr.is_active = TRUE
   ORDER BY sr.version DESC
   LIMIT 1;

  v_schema_version := COALESCE(v_schema_version, 1);

  v_reason := NULLIF(btrim(p_change_reason), '');
  IF v_reason IS NULL THEN
    v_reason := format('Publish label_design draft %s', v_draft.id);
  END IF;

  v_scope_hash := COALESCE(v_draft.scope_id, '00000000-0000-0000-0000-000000000000'::uuid);

  -- Close any current approved row to satisfy uniqueness (category/scope_hash).
  UPDATE public.settings_versions
  SET effective_until = v_now
  WHERE category = 'label_design'
    AND scope_type = v_draft.scope_type
    AND scope_hash = v_scope_hash
    AND effective_until IS NULL
    AND approved_at IS NOT NULL;

  SELECT COALESCE(MAX(version), 0) + 1
    INTO v_next_version
    FROM public.settings_versions
   WHERE category = 'label_design'
     AND scope_type = v_draft.scope_type
     AND scope_hash = v_scope_hash;

  INSERT INTO public.settings_versions (
    id,
    category,
    scope_type,
    scope_id,
    scope_hash,
    version,
    value,
    schema_version,
    change_reason,
    requested_by,
    approved_by,
    approved_at,
    effective_from,
    effective_until
  )
  VALUES (
    gen_random_uuid(),
    'label_design',
    v_draft.scope_type,
    v_draft.scope_id,
    v_scope_hash,
    v_next_version,
    v_draft.draft_value,
    v_schema_version,
    v_reason,
    v_user,
    v_user,
    v_now,
    v_now,
    NULL
  )
  RETURNING id INTO v_settings_version_id;

  INSERT INTO public.settings (
    id,
    category,
    scope_type,
    scope_id,
    scope_hash,
    settings_version_id,
    cached_value,
    last_updated
  )
  VALUES (
    gen_random_uuid(),
    'label_design',
    v_draft.scope_type,
    v_draft.scope_id,
    v_scope_hash,
    v_settings_version_id,
    v_draft.draft_value,
    v_now
  )
  ON CONFLICT (category, scope_type, scope_hash) DO UPDATE
  SET
    settings_version_id = EXCLUDED.settings_version_id,
    cached_value = EXCLUDED.cached_value,
    last_updated = EXCLUDED.last_updated;

  UPDATE public.label_design_drafts
  SET
    status = 'published',
    published_settings_version_id = v_settings_version_id,
    published_at = v_now,
    updated_at = v_now
  WHERE id = v_draft.id
    AND organization_id = v_org;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'settings_version_id', v_settings_version_id,
    'scope_type', v_draft.scope_type,
    'scope_id', v_draft.scope_id,
    'schema_version', v_schema_version,
    'version', v_next_version
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.label_designer_publish_label_design_draft(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.label_designer_publish_label_design_draft(uuid, text) TO authenticated, service_role;

-- True when a later version of the same setting has already been approved. Waits for a change to it in progress.
CREATE FUNCTION public.settings_change_superseded_v1(p_request public.settings_versions)
RETURNS boolean LANGUAGE plpgsql SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF p_request.approved_at IS NOT NULL THEN
    RETURN FALSE;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext(
    format('settings_versions:%s:%s:%s', p_request.category, p_request.scope_type, p_request.scope_hash::text)));
  RETURN EXISTS (
    SELECT 1 FROM public.settings_versions sv
     WHERE sv.category = p_request.category AND sv.scope_type = p_request.scope_type
       AND sv.scope_hash = p_request.scope_hash
       AND sv.version > p_request.version AND sv.approved_at IS NOT NULL);
END;
$function$;
REVOKE ALL ON FUNCTION public.settings_change_superseded_v1(public.settings_versions) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settings_change_superseded_v1(public.settings_versions) TO service_role;

CREATE OR REPLACE FUNCTION public.settings_override_guard_approval_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_request public.settings_versions%ROWTYPE;
BEGIN
  SELECT * INTO v_request FROM public.settings_versions sv WHERE sv.id = NEW.resource_id;
  IF v_request.removes_override THEN
    PERFORM public.settings_override_lock_target_v1(v_request);
  ELSIF NEW.task_type = 'settings_approval' AND v_request.id IS NOT NULL
      AND public.settings_change_superseded_v1(v_request) THEN
    RAISE EXCEPTION 'settings_change_superseded' USING ERRCODE = '40001';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.settings_override_guard_approval_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.settings_override_guard_approval_v1() TO ui_rpc_executor;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_settings_apply_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_task_id UUID := COALESCE(
      NULLIF(v_ctx->>'manual_review_task_id', ''),
      NULLIF(p_step.operation_result->>'manual_review_task_id', ''),
      NULLIF(v_ctx#>>'{manual_review,task_id}', ''),
      NULLIF(p_operation_result->>'manual_review_task_id', '')
    )::UUID;

    v_task public.manual_review_tasks%ROWTYPE;
    v_settings_version_id UUID;
    v_sv public.settings_versions%ROWTYPE;

    v_org UUID;
    v_now TIMESTAMPTZ := public.workflow_now();
    v_resp workflow_handler_response;
BEGIN
    IF v_task_id IS NULL THEN
        RAISE EXCEPTION 'settings_apply: manual_review_task_id missing from workflow context (workflow_run_id=%)', p_run.id;
    END IF;

    SELECT * INTO v_task FROM public.manual_review_tasks mrt WHERE mrt.id = v_task_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'settings_apply: manual_review_task_id % not found', v_task_id;
    END IF;

    -- Older runs linked the task directly in context before tasks recorded the run ID.
    IF (v_task.metadata ? 'workflow_run_id' OR NULLIF(v_ctx->>'manual_review_task_id', '') IS NULL)
       AND v_task.metadata->>'workflow_run_id' IS DISTINCT FROM p_run.id::text THEN
        RAISE EXCEPTION 'settings_apply: manual review does not belong to this workflow run'
          USING ERRCODE = '42501';
    END IF;

    IF v_task.status <> 'resolved' OR v_task.resolution_outcome IS DISTINCT FROM 'approved' THEN
        v_resp.status := 'failed';
        v_resp.last_error := 'settings_apply: approval missing or rejected';
        v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
          'manual_review_task_id', v_task_id,
          'resolution_outcome', v_task.resolution_outcome,
          'resolution_notes', v_task.resolution_notes
        ));
        RETURN v_resp;
    END IF;

    IF v_task.resource_type = 'settings_version' AND v_task.resource_id IS NOT NULL THEN
      v_settings_version_id := v_task.resource_id;
    ELSE
      v_settings_version_id := NULLIF(v_ctx->>'resource_id', '')::UUID;
    END IF;

    IF v_settings_version_id IS NULL THEN
      RAISE EXCEPTION 'settings_apply: settings_version_id missing (manual_review_task_id=%)', v_task_id;
    END IF;

    SELECT *
      INTO v_sv
      FROM public.settings_versions sv
     WHERE sv.id = v_settings_version_id
     LIMIT 1;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'settings_apply: settings_versions row not found for id=%', v_settings_version_id;
    END IF;

    v_org := COALESCE(v_task.organization_id, NULLIF(v_ctx->'payload'->>'organization_id', '')::UUID, public.current_user_org_id());
    IF v_org IS NULL THEN
      RAISE EXCEPTION 'settings_apply: organization_id missing for decision log (settings_version_id=%)', v_settings_version_id;
    END IF;

    -- An approved removal ends the value kept at this level, so the level above applies again.
    IF v_sv.removes_override THEN
        PERFORM public.settings_override_end_v1(v_settings_version_id, v_task.resolved_by);

        PERFORM public.log_decision(
            p_organization_id := v_org,
            p_decision_category := 'settings',
            p_resource_type := 'settings_version',
            p_resource_id := v_settings_version_id,
            p_decision_point := 'remove_override',
            p_decision_outcome := 'removed',
            p_performed_by_system := 'workflow_engine',
            p_correlation_id := NULL,
            p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
              'category', v_sv.category,
              'scope_type', v_sv.scope_type,
              'scope_id', v_sv.scope_id,
              'manual_review_task_id', v_task_id,
              'approved_by', v_task.resolved_by
            )),
            p_decision_reason := v_sv.change_reason
        );

        v_resp.status := 'completed';
        v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
          'settings_version_id', v_settings_version_id,
          'category', v_sv.category,
          'scope_type', v_sv.scope_type,
          'scope_id', v_sv.scope_id,
          'override_removed', TRUE
        ));
        v_resp.context_patch := jsonb_build_object('settings_applied', v_resp.operation_result || jsonb_build_object('applied_at', v_now));
        RETURN v_resp;
    END IF;

    -- Two approved requests can be applied out of order. The older one must not undo the newer one.
    IF public.settings_change_superseded_v1(v_sv) THEN
        v_resp.status := 'failed';
        v_resp.last_error := 'settings_apply: settings_change_superseded';
        v_resp.operation_result := jsonb_build_object(
          'manual_review_task_id', v_task_id,
          'settings_version_id', v_settings_version_id,
          'reason', 'settings_change_superseded'
        );
        RETURN v_resp;
    END IF;

    -- Keep append-only history monotonic even when the previous row was future-dated.
    UPDATE public.settings_versions
       SET effective_until = GREATEST(
             v_now,
             effective_from + INTERVAL '1 microsecond'
           )
     WHERE category = v_sv.category
       AND scope_type = v_sv.scope_type
       AND scope_hash = v_sv.scope_hash
       AND approved_at IS NOT NULL
       AND effective_until IS NULL
       AND id <> v_settings_version_id;

    UPDATE public.settings_versions
       SET approved_at = COALESCE(approved_at, v_task.resolved_at, v_now),
           approved_by = COALESCE(approved_by, v_task.resolved_by),
           effective_from = CASE WHEN approved_at IS NULL THEN v_now ELSE effective_from END
     WHERE id = v_settings_version_id
       AND scope_hash = v_sv.scope_hash;

    INSERT INTO public.settings (
      id,
      category,
      scope_type,
      scope_id,
      scope_hash,
      settings_version_id,
      cached_value,
      last_updated
    ) VALUES (
      gen_random_uuid(),
      v_sv.category,
      v_sv.scope_type,
      v_sv.scope_id,
      v_sv.scope_hash,
      v_settings_version_id,
      v_sv.value,
      v_now
    )
    ON CONFLICT (category, scope_type, scope_hash) DO UPDATE
    SET scope_id = EXCLUDED.scope_id,
        settings_version_id = EXCLUDED.settings_version_id,
        cached_value = EXCLUDED.cached_value,
        last_updated = EXCLUDED.last_updated;

    PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'settings',
        p_resource_type := 'settings_version',
        p_resource_id := v_settings_version_id,
        p_decision_point := 'apply',
        p_decision_outcome := 'applied',
        p_performed_by_system := 'workflow_engine',
        p_correlation_id := NULL,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'category', v_sv.category,
          'scope_type', v_sv.scope_type,
          'scope_id', v_sv.scope_id,
          'manual_review_task_id', v_task_id,
          'approved_by', v_task.resolved_by
        )),
        p_decision_reason := NULL
    );

    v_resp.status := 'completed';
    v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'settings_version_id', v_settings_version_id,
      'category', v_sv.category,
      'scope_type', v_sv.scope_type,
      'scope_id', v_sv.scope_id
    ));
    v_resp.context_patch := jsonb_strip_nulls(jsonb_build_object(
      'settings_applied', jsonb_build_object(
        'settings_version_id', v_settings_version_id,
        'category', v_sv.category,
        'scope_type', v_sv.scope_type,
        'scope_id', v_sv.scope_id,
        'applied_at', v_now
      )
    ));
    RETURN v_resp;
END;
$function$;
REVOKE ALL ON FUNCTION workflow_handlers.execute_settings_apply_v1(public.workflow_run_steps, public.workflow_runs, jsonb)
  FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION workflow_handlers.execute_settings_apply_v1(public.workflow_run_steps, public.workflow_runs, jsonb)
  TO service_role;

COMMIT;
