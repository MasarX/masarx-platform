-- End a setting that one organization, client, sender or webhook source keeps for itself, so the level above
-- applies again. Until now a value at a level could only be replaced, never taken away.
--
-- A removal is one more row in settings_versions, marked removes_override and closed as soon as it takes effect. The
-- history keeps what was set, who took it away and why. The row in settings, which is what the server reads, goes.
-- Categories marked side_effecting go through the same approval as any other change: the request makes a review
-- task, the requester cannot approve it, and approving it removes the value. The request names the version it is about:
-- when somebody has set another value since, approving is refused with settings_override_changed.
--
-- An organization may give up its own currency, time zone and sign-in rules. New organizations start without them and
-- follow the platform default, and every amount is stored with the currency it was made in.
--
-- Who may: the capability the category asks for to change it. Without one, settings.write or system.write when it
-- applies at once, and write access to the organization when it needs approval, which are the rules of
-- ui_apply_settings_value_v1 and request_settings_change_v1. The scope is checked against the caller's own
-- organization. Platform defaults, access_control_policy and mobile_shell_policy cannot be removed. No role gains a capability.
--
-- Rollback: the previous release does not send removals and ignores the new columns.
--
-- Effective grants: EXECUTE on remove_settings_override_v1, in public and api, to authenticated and service_role.
-- settings_override_end_v1 to service_role alone; its two helpers to nobody but the executor of write triggers. execute_settings_apply_v1 keeps its grants.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.settings_versions ADD COLUMN removes_override boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN public.settings_versions.removes_override IS
  'This version ends the value kept at its level, so the level above applies.';
ALTER TABLE public.settings_versions ADD COLUMN removes_version_id uuid;
COMMENT ON COLUMN public.settings_versions.removes_version_id IS
  'For a removal: the version that was in force when it was asked for. Only that one may be taken away.';

-- Locks the value a removal is about and refuses when another one has been set since it was asked for.
CREATE FUNCTION public.settings_override_lock_target_v1(p_removal public.settings_versions)
RETURNS void LANGUAGE plpgsql SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(
    format('settings_versions:%s:%s:%s', p_removal.category, p_removal.scope_type, p_removal.scope_hash::text)));
  PERFORM 1 FROM public.settings s
   WHERE s.category = p_removal.category AND s.scope_type = p_removal.scope_type AND s.scope_hash = p_removal.scope_hash
     AND s.settings_version_id = p_removal.removes_version_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'settings_override_changed' USING ERRCODE = '40001';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.settings_override_lock_target_v1(public.settings_versions)
  FROM PUBLIC, anon, authenticated, service_role;

-- The workflow keeps its own errors, so the reviewer is told here, before the approval is stored. They can still refuse.
CREATE FUNCTION public.settings_override_guard_approval_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_removal public.settings_versions%ROWTYPE;
BEGIN
  SELECT * INTO v_removal FROM public.settings_versions sv WHERE sv.id = NEW.resource_id AND sv.removes_override;
  IF FOUND THEN
    PERFORM public.settings_override_lock_target_v1(v_removal);
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.settings_override_guard_approval_v1() FROM PUBLIC, anon, authenticated, service_role;
-- Every write trigger is in the executor privilege plan; it cannot be called directly.
GRANT EXECUTE ON FUNCTION public.settings_override_guard_approval_v1() TO ui_rpc_executor;
CREATE TRIGGER trg_settings_override_guard_approval_v1 BEFORE UPDATE OF status ON public.manual_review_tasks
  FOR EACH ROW WHEN (NEW.status = 'resolved' AND OLD.status IS DISTINCT FROM NEW.status
    AND NEW.resolution_outcome = 'approved' AND NEW.resource_type = 'settings_version')
  EXECUTE FUNCTION public.settings_override_guard_approval_v1();

-- Does the removal a version row stands for. The caller has checked who asked and who approved.
CREATE FUNCTION public.settings_override_end_v1(p_settings_version_id uuid, p_approved_by uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_sv public.settings_versions%ROWTYPE;
  v_now timestamptz := clock_timestamp();
BEGIN
  SELECT * INTO v_sv FROM public.settings_versions sv WHERE sv.id = p_settings_version_id;
  IF NOT FOUND OR NOT v_sv.removes_override OR v_sv.scope_type = public.get_root_scope_type_key_v1() THEN
    RAISE EXCEPTION 'settings_override_not_removable' USING ERRCODE = '23514';
  END IF;
  PERFORM public.settings_override_lock_target_v1(v_sv);

  UPDATE public.settings_versions
     SET effective_until = GREATEST(v_now, effective_from + interval '1 microsecond')
   WHERE category = v_sv.category AND scope_type = v_sv.scope_type AND scope_hash = v_sv.scope_hash
     AND approved_at IS NOT NULL AND effective_until IS NULL AND id <> v_sv.id;

  -- The value is emptied because register_workflow_binding_v1 builds on the newest version of a level. These three
  -- keep it: validate_organization_setting_v1 accepts no empty value, and nothing builds on their closed versions.
  UPDATE public.settings_versions
     SET value = CASE WHEN category IN ('tenant_currency', 'tenant_default_timezone', 'organization_sign_in_policy') THEN value
           WHEN value ? 'version' THEN jsonb_build_object('version', value->'version') ELSE '{}' END,
         approved_by = COALESCE(approved_by, p_approved_by),
         approved_at = COALESCE(approved_at, v_now),
         effective_from = v_now,
         effective_until = v_now + interval '1 microsecond'
   WHERE id = v_sv.id AND scope_hash = v_sv.scope_hash;

  BEGIN
    DELETE FROM public.settings s
     WHERE s.category = v_sv.category AND s.scope_type = v_sv.scope_type AND s.scope_hash = v_sv.scope_hash;
  EXCEPTION WHEN foreign_key_violation THEN
    -- Received webhooks name the policy row they were answered with.
    RAISE EXCEPTION 'settings_override_in_use' USING ERRCODE = '23503';
  END;

  -- A category that must have a value refuses here when no level above has one.
  PERFORM 1 FROM public.resolve_settings_row(v_sv.category, v_sv.scope_type, v_sv.scope_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.settings_override_end_v1(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.settings_override_end_v1(uuid, uuid) TO service_role;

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
-- Not reachable from the browser: workflow_handlers is not an exposed schema and lets in only service_role.
REVOKE ALL ON FUNCTION workflow_handlers.execute_settings_apply_v1(public.workflow_run_steps, public.workflow_runs, jsonb)
  FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION workflow_handlers.execute_settings_apply_v1(public.workflow_run_steps, public.workflow_runs, jsonb)
  TO service_role;

-- p_args: category, scope_type, scope_id, reason, expected_version_id (optional, the version the caller saw).
CREATE FUNCTION public.remove_settings_override_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user uuid := auth.uid();
  v_args jsonb := COALESCE(p_args, '{}'::jsonb);
  v_category text := NULLIF(btrim(v_args->>'category'), '');
  v_reason text := NULLIF(btrim(v_args->>'reason'), '');
  v_scope record;
  v_registry public.settings_category_registry%ROWTYPE;
  v_current public.settings%ROWTYPE;
  v_version_id uuid;
  v_event_id uuid;
  v_event text;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'remove_settings_override_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  IF v_category IS NULL OR NULLIF(v_args->>'scope_type', '') IS NULL THEN
    RAISE EXCEPTION 'remove_settings_override_v1 requires category and scope_type' USING ERRCODE = '22023';
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'settings_override_reason_required' USING ERRCODE = '22023';
  END IF;
  IF lower(v_args->>'scope_type') NOT IN ('tenant', 'organization', 'client', 'sender', 'source') THEN
    RAISE EXCEPTION 'settings_override_not_removable' USING ERRCODE = '23514';
  END IF;

  -- Refuses a scope outside the caller's organization.
  SELECT * INTO v_scope
    FROM public.resolve_settings_scope_context_v1(v_args->>'scope_type', NULLIF(v_args->>'scope_id', '')::uuid) LIMIT 1;

  SELECT * INTO v_registry FROM public.settings_category_registry r WHERE r.category = v_category;
  -- Access rules and the driver app rollout are kept per organization on purpose. Taking one away would change who
  -- may do what with no second person to approve it.
  IF NOT FOUND OR v_category IN ('access_control_policy', 'mobile_shell_policy') THEN
    RAISE EXCEPTION 'settings_override_not_removable' USING ERRCODE = '23514';
  END IF;

  IF NULLIF(btrim(v_registry.request_capability), '') IS NOT NULL THEN
    PERFORM public.assert_capability_v1(v_registry.request_capability, v_scope.scope_type, v_scope.scope_id);
  ELSIF v_registry.side_effecting THEN
    IF NOT public.user_can_write() THEN
      RAISE EXCEPTION 'Capability denied: settings.write' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (public.user_has_capability_v1('settings.write', v_scope.scope_type, v_scope.scope_id)
      OR public.user_has_capability_v1('system.write', v_scope.scope_type, v_scope.scope_id)
      OR public.user_can_write()) THEN
    RAISE EXCEPTION 'Capability denied: settings.write' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(
    format('settings_versions:%s:%s:%s', v_category, v_scope.scope_type, v_scope.scope_id::text)));
  SELECT * INTO v_current FROM public.settings s
   WHERE s.category = v_category AND s.scope_type = v_scope.scope_type AND s.scope_hash = v_scope.scope_id
     FOR UPDATE;
  IF NOT FOUND THEN
    -- Nothing is kept at this level. A repeated request ends here too.
    RETURN jsonb_build_object('ok', TRUE, 'outcome', 'not_set', 'category', v_category,
      'scope_type', v_scope.scope_type, 'scope_id', v_scope.scope_id);
  END IF;
  IF NULLIF(v_args->>'expected_version_id', '') IS NOT NULL
     AND v_current.settings_version_id::text <> v_args->>'expected_version_id' THEN
    RAISE EXCEPTION 'settings_override_changed' USING ERRCODE = '40001';
  END IF;

  -- One open removal of this value is enough.
  SELECT sv.id INTO v_version_id FROM public.settings_versions sv
    JOIN public.manual_review_tasks t ON t.resource_type = 'settings_version' AND t.resource_id = sv.id
     AND t.task_type = 'settings_approval' AND t.status <> 'resolved'
   WHERE sv.category = v_category AND sv.scope_type = v_scope.scope_type AND sv.scope_hash = v_scope.scope_id
     AND sv.removes_version_id = v_current.settings_version_id AND sv.approved_at IS NULL
   LIMIT 1;
  IF v_version_id IS NOT NULL THEN
    RETURN jsonb_build_object('ok', TRUE, 'outcome', 'requested', 'already_requested', TRUE, 'category', v_category,
      'scope_type', v_scope.scope_type, 'scope_id', v_scope.scope_id, 'settings_version_id', v_version_id);
  END IF;

  v_version_id := gen_random_uuid();
  INSERT INTO public.settings_versions (
    id, category, scope_type, scope_id, scope_hash, version, value, schema_version,
    change_reason, requested_by, effective_from, removes_override, removes_version_id
  )
  SELECT v_version_id, v_category, v_scope.scope_type, v_scope.scope_id, v_scope.scope_id,
    COALESCE(max(sv.version), 0) + 1, v_current.cached_value,
    (SELECT cur.schema_version FROM public.settings_versions cur WHERE cur.id = v_current.settings_version_id),
    v_reason, v_user, now(), TRUE, v_current.settings_version_id
    FROM public.settings_versions sv
   WHERE sv.category = v_category AND sv.scope_type = v_scope.scope_type AND sv.scope_hash = v_scope.scope_id;

  IF v_registry.side_effecting THEN
    v_event := 'settings_change.requested';
  ELSE
    v_event := 'settings_change.applied';
    PERFORM public.settings_override_end_v1(v_version_id);
  END IF;

  v_event_id := public.enqueue_domain_event(
    p_organization_id := v_scope.organization_id,
    p_event_type := v_event,
    p_resource_type := 'settings_version',
    p_resource_id := v_version_id,
    p_payload := jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_scope.organization_id,
      'client_id', v_scope.client_id,
      'sender_id', v_scope.sender_id,
      'settings_version_id', v_version_id,
      'category', v_category,
      'scope_type', v_scope.scope_type,
      'scope_id', v_scope.scope_id,
      'removes_override', TRUE,
      'reason', v_reason
    ))
  );
  IF v_registry.side_effecting THEN
    -- Tells the reviewer that approving takes the value away.
    UPDATE public.tasks t
       SET metadata = COALESCE(t.metadata, '{}'::jsonb) || jsonb_build_object('removes_override', TRUE)
     WHERE t.resource_type = 'settings_version' AND t.resource_id = v_version_id;
  END IF;

  PERFORM public.log_decision(
    p_organization_id := v_scope.organization_id,
    p_decision_category := 'settings',
    p_resource_type := 'settings_version',
    p_resource_id := v_version_id,
    p_decision_point := 'remove_override',
    p_decision_outcome := CASE WHEN v_registry.side_effecting THEN 'enqueued' ELSE 'removed' END,
    p_performed_by_system := 'remove_settings_override_v1',
    p_correlation_id := v_event_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'category', v_category,
      'scope_type', v_scope.scope_type,
      'scope_id', v_scope.scope_id,
      'removed_version_id', v_current.settings_version_id,
      'requested_by_user_id', v_user
    )),
    p_decision_reason := v_reason
  );

  RETURN jsonb_build_object('ok', TRUE,
    'outcome', CASE WHEN v_registry.side_effecting THEN 'requested' ELSE 'removed' END,
    'category', v_category, 'scope_type', v_scope.scope_type, 'scope_id', v_scope.scope_id,
    'settings_version_id', v_version_id, 'domain_event_id', v_event_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.remove_settings_override_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.remove_settings_override_v1(jsonb) TO authenticated, service_role;

CREATE FUNCTION api.remove_settings_override_v1(p_args jsonb)
RETURNS jsonb LANGUAGE sql SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.remove_settings_override_v1($1); $function$;
REVOKE ALL ON FUNCTION api.remove_settings_override_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.remove_settings_override_v1(jsonb) TO authenticated, service_role;

-- The sealed list of what ui_rpc_executor may do names the trigger function granted above.
DO $receipt$
DECLARE
  v_seal text := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  v_digest text;
  v_before jsonb;
  v_after jsonb;
  v_added jsonb;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_digest IS NULL OR v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Privilege receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_agg(jsonb_build_object('object_kind', 'function', 'object_id', signature::regprocedure::oid,
      'privilege', 'EXECUTE', 'column_name', NULL) ORDER BY signature::regprocedure::oid)
    INTO v_added
    FROM unnest(ARRAY['public.settings_override_guard_approval_v1()']) signature;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('settings_override_removal_v1', jsonb_build_object('predecessor_seal', v_seal,
    'plan_before', v_before, 'plan_after', v_after, 'added', v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for the settings removal trigger';
  END IF;

  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;
