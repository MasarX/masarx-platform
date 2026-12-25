-- The write RPCs of a workflow template asked the read rule. That rule admits every signed-in member to a shared
-- (root-scope) template, so a client administrator could rewrite, delete the steps of, activate or archive a template
-- that every tenant runs. The jsonb status RPC compared only the organization of a tenant-scope template, so the client
-- and sender templates of any tenant were reachable by id. system.write inside one tenant also opened shared rows.
--
-- One write rule now decides all of them: a shared template needs a platform user, any other template needs a caller
-- whose own scope contains it. Creating, copying and scheduling a template follow the same scopes.
--
-- No signature or data changes. The prior release keeps working; it sees 42501 where it could write out of scope.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.workflow_template_write_allowed_v1(p_scope_type text, p_scope_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT COALESCE(
    public.is_platform_user()
    OR (p_scope_type IS DISTINCT FROM public.get_root_scope_type_key_v1()
        AND public.workflow_template_scope_allowed(p_scope_type, p_scope_id)),
    false);
$function$;
REVOKE ALL ON FUNCTION public.workflow_template_write_allowed_v1(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_template_write_allowed_v1(text, uuid)
  TO authenticated, service_role, ui_rpc_executor;
-- The executor of the resource RPCs evaluates the policies, and the helper runs with its rights.
GRANT EXECUTE ON FUNCTION public.get_root_scope_type_key_v1() TO ui_rpc_executor;
COMMENT ON FUNCTION public.workflow_template_write_allowed_v1(text, uuid) IS
  'Write rule for workflow templates: a shared template needs a platform user, any other one a caller whose scope contains it.';

ALTER POLICY workflow_templates_authenticated_insert ON public.workflow_templates
  WITH CHECK (user_has_capability_v1('workflow_runs.write'::text) AND workflow_template_write_allowed_v1(scope_type, scope_id));

ALTER POLICY workflow_templates_authenticated_update ON public.workflow_templates
  USING (user_has_capability_v1('workflow_runs.write'::text) AND workflow_template_write_allowed_v1(scope_type, scope_id) AND ((status IS DISTINCT FROM 'active'::text) OR user_has_capability_v1('system.write'::text)))
  WITH CHECK (user_has_capability_v1('workflow_runs.write'::text) AND workflow_template_write_allowed_v1(scope_type, scope_id) AND ((status IS DISTINCT FROM 'active'::text) OR user_has_capability_v1('system.write'::text)));

ALTER POLICY workflow_templates_authenticated_delete ON public.workflow_templates
  USING (user_has_capability_v1('workflow_runs.write'::text) AND workflow_template_write_allowed_v1(scope_type, scope_id) AND ((status IS DISTINCT FROM 'active'::text) OR user_has_capability_v1('system.write'::text)));

ALTER POLICY workflow_template_steps_authenticated_insert ON public.workflow_template_steps
  WITH CHECK (user_has_capability_v1('workflow_runs.write'::text) AND (EXISTS ( SELECT 1
   FROM workflow_templates wt
  WHERE ((wt.id = workflow_template_steps.workflow_template_id) AND workflow_template_write_allowed_v1(wt.scope_type, wt.scope_id) AND ((wt.status IS DISTINCT FROM 'active'::text) OR user_has_capability_v1('system.write'::text))))));

ALTER POLICY workflow_template_steps_authenticated_update ON public.workflow_template_steps
  USING (user_has_capability_v1('workflow_runs.write'::text) AND (EXISTS ( SELECT 1
   FROM workflow_templates wt
  WHERE ((wt.id = workflow_template_steps.workflow_template_id) AND workflow_template_write_allowed_v1(wt.scope_type, wt.scope_id) AND ((wt.status IS DISTINCT FROM 'active'::text) OR user_has_capability_v1('system.write'::text))))))
  WITH CHECK (user_has_capability_v1('workflow_runs.write'::text) AND (EXISTS ( SELECT 1
   FROM workflow_templates wt
  WHERE ((wt.id = workflow_template_steps.workflow_template_id) AND workflow_template_write_allowed_v1(wt.scope_type, wt.scope_id) AND ((wt.status IS DISTINCT FROM 'active'::text) OR user_has_capability_v1('system.write'::text))))));

ALTER POLICY workflow_template_steps_authenticated_delete ON public.workflow_template_steps
  USING (user_has_capability_v1('workflow_runs.write'::text) AND (EXISTS ( SELECT 1
   FROM workflow_templates wt
  WHERE ((wt.id = workflow_template_steps.workflow_template_id) AND workflow_template_write_allowed_v1(wt.scope_type, wt.scope_id) AND ((wt.status IS DISTINCT FROM 'active'::text) OR user_has_capability_v1('system.write'::text))))));

-- A schedule already had to reference a template in scope when it was added. The same holds when it is changed.
ALTER POLICY workflow_schedule_triggers_authenticated_update ON public.workflow_schedule_triggers
  WITH CHECK (
    user_has_capability_v1('workflows.write'::text)
    AND workflow_template_scope_allowed(scope_type, scope_id)
    AND EXISTS (
      SELECT 1 FROM public.workflow_templates wt
       WHERE wt.id = workflow_schedule_triggers.workflow_template_id
         AND workflow_template_scope_allowed(wt.scope_type, wt.scope_id)));

CREATE OR REPLACE FUNCTION public.ui_create_workflow_template_step_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_org_id uuid := public.current_user_org_id();
  v_args jsonb := COALESCE(p_args, '{}'::jsonb);
  v_step jsonb;
  v_template_id uuid;
  v_template public.workflow_templates%ROWTYPE;
  v_template_org uuid;
  v_step_id uuid;
  v_operation_name text;
  v_operation_handler_key text;
  v_operation_handler_version text;
  v_transition_condition text;
  v_sequence_order integer;
  v_requested_order integer;
  v_enabled boolean;
  v_manual_action_required boolean;
  v_metadata jsonb;
  v_correlation_id uuid := gen_random_uuid();
  v_decision_id uuid := gen_random_uuid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_create_workflow_template_step_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('workflows.write');

  v_step := CASE
    WHEN jsonb_typeof(v_args->'step') = 'object' THEN v_args->'step'
    ELSE v_args
  END;
  v_template_id := NULLIF(COALESCE(v_args->>'workflow_template_id', v_args->>'template_id', v_step->>'workflow_template_id'), '')::uuid;
  IF v_template_id IS NULL THEN
    RAISE EXCEPTION 'ui_create_workflow_template_step_v1 requires workflow_template_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_template
    FROM public.workflow_templates
   WHERE id = v_template_id
   FOR UPDATE;
  IF v_template.id IS NULL THEN
    RAISE EXCEPTION 'ui_create_workflow_template_step_v1 workflow_template % not found', v_template_id
      USING ERRCODE = '23503';
  END IF;
  IF NOT public.workflow_template_write_allowed_v1(v_template.scope_type, v_template.scope_id) THEN
    RAISE EXCEPTION 'ui_create_workflow_template_step_v1 workflow_template % outside caller scope', v_template_id
      USING ERRCODE = '42501';
  END IF;

  v_operation_name := COALESCE(NULLIF(btrim(v_step->>'operation_name'), ''), NULLIF(btrim(v_step->>'op'), ''));
  IF v_operation_name IS NULL THEN
    RAISE EXCEPTION 'ui_create_workflow_template_step_v1 requires operation_name'
      USING ERRCODE = '23502';
  END IF;

  SELECT ot.handler_key, ot.handler_version
    INTO v_operation_handler_key, v_operation_handler_version
    FROM public.operation_templates ot
   WHERE ot.operation_name = v_operation_name
   ORDER BY
     CASE WHEN ot.provider_id = '99990000-0000-0000-0000-000000460000'::uuid THEN 0 ELSE 1 END,
     ot.updated_at DESC NULLS LAST,
     ot.id
   LIMIT 1;

  v_operation_handler_key := COALESCE(NULLIF(btrim(v_step->>'handler_key'), ''), v_operation_handler_key);
  v_operation_handler_version := COALESCE(NULLIF(btrim(v_step->>'handler_version'), ''), v_operation_handler_version, 'v1');

  IF v_operation_handler_key IS NULL THEN
    RAISE EXCEPTION 'ui_create_workflow_template_step_v1 operation % has no handler_key in operation_templates', v_operation_name
      USING ERRCODE = '23502';
  END IF;

  v_transition_condition := NULLIF(btrim(v_step->>'transition_condition'), '');
  IF v_transition_condition IS NULL THEN
    SELECT lv.value
      INTO v_transition_condition
      FROM public.lookup_definitions ld
      JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
     WHERE ld.category = 'workflow_transition'
       AND lv.status = 'active'
       AND (lv.is_default = TRUE OR COALESCE(lv.metadata->>'is_default', 'false') = 'true')
     ORDER BY lv.sort_order NULLS LAST, lv.value
     LIMIT 1;
  END IF;
  IF v_transition_condition IS NULL THEN
    RAISE EXCEPTION 'ui_create_workflow_template_step_v1 requires transition_condition or a default workflow_transition lookup'
      USING ERRCODE = '23502';
  END IF;

  v_requested_order := NULLIF(v_step->>'sequence_order', '')::integer;
  IF v_requested_order IS NULL THEN
    SELECT COALESCE(MAX(sequence_order), 0) + 1
      INTO v_sequence_order
      FROM public.workflow_template_steps
     WHERE workflow_template_id = v_template_id;
  ELSE
    v_sequence_order := GREATEST(1, v_requested_order);
    UPDATE public.workflow_template_steps
       SET sequence_order = sequence_order + 1,
           updated_at = now()
     WHERE workflow_template_id = v_template_id
       AND sequence_order >= v_sequence_order;
  END IF;

  v_enabled := COALESCE(NULLIF(v_step->>'enabled', '')::boolean, TRUE);
  v_manual_action_required := COALESCE(NULLIF(v_step->>'manual_action_required', '')::boolean, FALSE);
  v_metadata :=
    COALESCE(
      CASE WHEN jsonb_typeof(v_step->'metadata') = 'object' THEN v_step->'metadata' ELSE '{}'::jsonb END,
      '{}'::jsonb
    )
    || jsonb_strip_nulls(jsonb_build_object(
      'kind', NULLIF(btrim(v_step->>'kind'), ''),
      'label', NULLIF(btrim(v_step->>'label'), ''),
      'sub', NULLIF(btrim(v_step->>'sub'), ''),
      'icon', NULLIF(btrim(v_step->>'icon'), ''),
      'branch', NULLIF(btrim(v_step->>'branch'), ''),
      'error_path', NULLIF(btrim(v_step->>'error_path'), ''),
      'manual_path', NULLIF(btrim(v_step->>'manual_path'), '')
    ));

  INSERT INTO public.workflow_template_steps (
    workflow_template_id,
    sequence_order,
    operation_name,
    operation_settings_category,
    transition_condition,
    condition_jsonlogic,
    next_operation_name,
    next_operation_priority,
    next_operation_delay_seconds,
    manual_action_required,
    metadata,
    enabled,
    handler_key,
    handler_version
  )
  VALUES (
    v_template_id,
    v_sequence_order,
    v_operation_name,
    NULLIF(btrim(v_step->>'operation_settings_category'), ''),
    v_transition_condition,
    CASE WHEN jsonb_typeof(v_step->'condition_jsonlogic') = 'object' THEN v_step->'condition_jsonlogic' ELSE NULL END,
    NULLIF(btrim(v_step->>'next_operation_name'), ''),
    NULLIF(v_step->>'next_operation_priority', '')::integer,
    NULLIF(v_step->>'next_operation_delay_seconds', '')::integer,
    v_manual_action_required,
    NULLIF(v_metadata, '{}'::jsonb),
    v_enabled,
    v_operation_handler_key,
    v_operation_handler_version
  )
  RETURNING id INTO v_step_id;

  PERFORM public.workflow_template_step_recompute_checksum_v1(v_template_id);

  v_template_org := CASE WHEN v_template.scope_type = 'tenant' THEN v_template.scope_id ELSE NULL END;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, COALESCE(v_template_org, v_org_id, '00000000-0000-0000-0000-000000000000'::uuid),
    'workflows.template_step_create', 'workflow_template_step', v_step_id,
    'ui_create_workflow_template_step_v1', 'created',
    jsonb_build_object(
      'workflow_template_id', v_template_id,
      'sequence_order', v_sequence_order,
      'operation_name', v_operation_name,
      'handler_key', v_operation_handler_key,
      'handler_version', v_operation_handler_version
    ),
    'ui_create_workflow_template_step_v1', v_correlation_id
  );

  IF COALESCE(v_template_org, v_org_id) IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      COALESCE(v_template_org, v_org_id),
      'workflow_template_step.created', 'workflow_template_step', v_step_id,
      jsonb_build_object('workflow_template_id', v_template_id, 'sequence_order', v_sequence_order),
      v_correlation_id, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'workflow_template_id', v_template_id,
    'workflow_template_step_id', v_step_id,
    'sequence_order', v_sequence_order,
    'handler_key', v_operation_handler_key,
    'handler_version', v_operation_handler_version,
    'action', 'created',
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_create_workflow_template_step_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_create_workflow_template_step_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_update_workflow_template_step_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_org_id uuid := public.current_user_org_id();
  v_args jsonb := COALESCE(p_args, '{}'::jsonb);
  v_patch jsonb;
  v_step_id uuid := NULLIF(COALESCE(v_args->>'workflow_template_step_id', v_args->>'step_id'), '')::uuid;
  v_expected_template_id uuid := NULLIF(COALESCE(v_args->>'workflow_template_id', v_args->>'template_id'), '')::uuid;
  v_before public.workflow_template_steps%ROWTYPE;
  v_template public.workflow_templates%ROWTYPE;
  v_template_org uuid;
  v_metadata jsonb;
  v_metadata_patch jsonb;
  v_operation_name text;
  v_transition_condition text;
  v_after jsonb;
  v_correlation_id uuid := gen_random_uuid();
  v_decision_id uuid := gen_random_uuid();
  v_remove_key text;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_update_workflow_template_step_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('workflows.write');

  IF v_step_id IS NULL THEN
    RAISE EXCEPTION 'ui_update_workflow_template_step_v1 requires step_id'
      USING ERRCODE = '23502';
  END IF;

  v_patch := CASE
    WHEN jsonb_typeof(v_args->'patch') = 'object' THEN v_args->'patch'
    ELSE v_args - 'workflow_template_step_id' - 'step_id' - 'workflow_template_id' - 'template_id' - 'reason'
  END;
  IF jsonb_typeof(v_patch) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'ui_update_workflow_template_step_v1 requires patch object'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_before
    FROM public.workflow_template_steps
   WHERE id = v_step_id
   FOR UPDATE;
  IF v_before.id IS NULL THEN
    RAISE EXCEPTION 'ui_update_workflow_template_step_v1 step % not found', v_step_id
      USING ERRCODE = '23503';
  END IF;
  IF v_expected_template_id IS NOT NULL AND v_expected_template_id <> v_before.workflow_template_id THEN
    RAISE EXCEPTION 'ui_update_workflow_template_step_v1 step % is not in template %', v_step_id, v_expected_template_id
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_template
    FROM public.workflow_templates
   WHERE id = v_before.workflow_template_id
   FOR UPDATE;
  IF NOT public.workflow_template_write_allowed_v1(v_template.scope_type, v_template.scope_id) THEN
    RAISE EXCEPTION 'ui_update_workflow_template_step_v1 workflow_template % outside caller scope', v_before.workflow_template_id
      USING ERRCODE = '42501';
  END IF;

  v_operation_name := COALESCE(NULLIF(btrim(v_patch->>'operation_name'), ''), NULLIF(btrim(v_patch->>'op'), ''));
  v_transition_condition := NULLIF(btrim(v_patch->>'transition_condition'), '');
  v_metadata_patch := COALESCE(
    CASE WHEN jsonb_typeof(v_patch->'metadata') = 'object' THEN v_patch->'metadata' ELSE '{}'::jsonb END,
    '{}'::jsonb
  );
  v_metadata :=
    COALESCE(v_before.metadata, '{}'::jsonb)
    || v_metadata_patch
    || jsonb_strip_nulls(jsonb_build_object(
      'kind', NULLIF(btrim(v_patch->>'kind'), ''),
      'label', NULLIF(btrim(v_patch->>'label'), ''),
      'sub', NULLIF(btrim(v_patch->>'sub'), ''),
      'icon', NULLIF(btrim(v_patch->>'icon'), ''),
      'branch', NULLIF(btrim(v_patch->>'branch'), ''),
      'error_path', NULLIF(btrim(v_patch->>'error_path'), ''),
      'manual_path', NULLIF(btrim(v_patch->>'manual_path'), '')
    ));

  FOREACH v_remove_key IN ARRAY ARRAY['kind','label','sub','icon','branch','error_path','manual_path']
  LOOP
    IF v_patch ? v_remove_key AND v_patch->v_remove_key = 'null'::jsonb THEN
      v_metadata := v_metadata - v_remove_key;
    END IF;
  END LOOP;

  UPDATE public.workflow_template_steps AS s
     SET operation_name = COALESCE(v_operation_name, s.operation_name),
         operation_settings_category = CASE
           WHEN v_patch ? 'operation_settings_category' THEN NULLIF(btrim(v_patch->>'operation_settings_category'), '')
           ELSE s.operation_settings_category
         END,
         transition_condition = COALESCE(v_transition_condition, s.transition_condition),
         condition_jsonlogic = CASE
           WHEN v_patch ? 'condition_jsonlogic' AND jsonb_typeof(v_patch->'condition_jsonlogic') = 'object' THEN v_patch->'condition_jsonlogic'
           WHEN v_patch ? 'condition_jsonlogic' THEN NULL
           ELSE s.condition_jsonlogic
         END,
         next_operation_name = CASE
           WHEN v_patch ? 'next_operation_name' THEN NULLIF(btrim(v_patch->>'next_operation_name'), '')
           ELSE s.next_operation_name
         END,
         next_operation_priority = CASE
           WHEN v_patch ? 'next_operation_priority' AND v_patch->>'next_operation_priority' IS NOT NULL THEN (v_patch->>'next_operation_priority')::integer
           WHEN v_patch ? 'next_operation_priority' THEN NULL
           ELSE s.next_operation_priority
         END,
         next_operation_delay_seconds = CASE
           WHEN v_patch ? 'next_operation_delay_seconds' AND v_patch->>'next_operation_delay_seconds' IS NOT NULL THEN (v_patch->>'next_operation_delay_seconds')::integer
           WHEN v_patch ? 'next_operation_delay_seconds' THEN NULL
           ELSE s.next_operation_delay_seconds
         END,
         manual_action_required = CASE
           WHEN v_patch ? 'manual_action_required' THEN COALESCE(NULLIF(v_patch->>'manual_action_required', '')::boolean, FALSE)
           ELSE s.manual_action_required
         END,
         enabled = CASE
           WHEN v_patch ? 'enabled' THEN COALESCE(NULLIF(v_patch->>'enabled', '')::boolean, TRUE)
           ELSE s.enabled
         END,
         metadata = NULLIF(v_metadata, '{}'::jsonb),
         handler_key = CASE
           WHEN v_patch ? 'handler_key' THEN NULLIF(btrim(v_patch->>'handler_key'), '')
           ELSE s.handler_key
         END,
         handler_version = CASE
           WHEN v_patch ? 'handler_version' AND NULLIF(btrim(v_patch->>'handler_version'), '') IS NOT NULL THEN NULLIF(btrim(v_patch->>'handler_version'), '')
           ELSE s.handler_version
         END,
         updated_at = now()
   WHERE s.id = v_step_id
  RETURNING to_jsonb(s.*) INTO v_after;

  PERFORM public.workflow_template_step_recompute_checksum_v1(v_before.workflow_template_id);
  v_template_org := CASE WHEN v_template.scope_type = 'tenant' THEN v_template.scope_id ELSE NULL END;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, COALESCE(v_template_org, v_org_id, '00000000-0000-0000-0000-000000000000'::uuid),
    'workflows.template_step_update', 'workflow_template_step', v_step_id,
    'ui_update_workflow_template_step_v1', 'updated',
    jsonb_build_object(
      'workflow_template_id', v_before.workflow_template_id,
      'patch', v_patch,
      'before', to_jsonb(v_before),
      'after', v_after,
      'reason', NULLIF(btrim(v_args->>'reason'), '')
    ),
    'ui_update_workflow_template_step_v1', v_correlation_id
  );

  IF COALESCE(v_template_org, v_org_id) IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      COALESCE(v_template_org, v_org_id),
      'workflow_template_step.updated', 'workflow_template_step', v_step_id,
      jsonb_build_object('workflow_template_id', v_before.workflow_template_id, 'patch', v_patch),
      v_correlation_id, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'workflow_template_id', v_before.workflow_template_id,
    'workflow_template_step_id', v_step_id,
    'action', 'updated',
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_update_workflow_template_step_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_update_workflow_template_step_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_duplicate_workflow_template_step_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_org_id uuid := public.current_user_org_id();
  v_args jsonb := COALESCE(p_args, '{}'::jsonb);
  v_step_id uuid := NULLIF(COALESCE(v_args->>'workflow_template_step_id', v_args->>'step_id'), '')::uuid;
  v_expected_template_id uuid := NULLIF(COALESCE(v_args->>'workflow_template_id', v_args->>'template_id'), '')::uuid;
  v_before public.workflow_template_steps%ROWTYPE;
  v_template public.workflow_templates%ROWTYPE;
  v_template_org uuid;
  v_new_step_id uuid;
  v_sequence_order integer;
  v_correlation_id uuid := gen_random_uuid();
  v_decision_id uuid := gen_random_uuid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_duplicate_workflow_template_step_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('workflows.write');

  IF v_step_id IS NULL THEN
    RAISE EXCEPTION 'ui_duplicate_workflow_template_step_v1 requires step_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_before
    FROM public.workflow_template_steps
   WHERE id = v_step_id
   FOR UPDATE;
  IF v_before.id IS NULL THEN
    RAISE EXCEPTION 'ui_duplicate_workflow_template_step_v1 step % not found', v_step_id
      USING ERRCODE = '23503';
  END IF;
  IF v_expected_template_id IS NOT NULL AND v_expected_template_id <> v_before.workflow_template_id THEN
    RAISE EXCEPTION 'ui_duplicate_workflow_template_step_v1 step % is not in template %', v_step_id, v_expected_template_id
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_template
    FROM public.workflow_templates
   WHERE id = v_before.workflow_template_id
   FOR UPDATE;
  IF NOT public.workflow_template_write_allowed_v1(v_template.scope_type, v_template.scope_id) THEN
    RAISE EXCEPTION 'ui_duplicate_workflow_template_step_v1 workflow_template % outside caller scope', v_before.workflow_template_id
      USING ERRCODE = '42501';
  END IF;

  v_sequence_order := v_before.sequence_order + 1;
  UPDATE public.workflow_template_steps
     SET sequence_order = sequence_order + 1,
         updated_at = now()
   WHERE workflow_template_id = v_before.workflow_template_id
     AND sequence_order >= v_sequence_order;

  INSERT INTO public.workflow_template_steps (
    workflow_template_id,
    sequence_order,
    operation_name,
    operation_settings_category,
    transition_condition,
    condition_jsonlogic,
    next_operation_name,
    next_operation_priority,
    next_operation_delay_seconds,
    manual_action_required,
    metadata,
    enabled,
    handler_key,
    handler_version
  )
  VALUES (
    v_before.workflow_template_id,
    v_sequence_order,
    v_before.operation_name,
    v_before.operation_settings_category,
    v_before.transition_condition,
    v_before.condition_jsonlogic,
    v_before.next_operation_name,
    v_before.next_operation_priority,
    v_before.next_operation_delay_seconds,
    v_before.manual_action_required,
    jsonb_strip_nulls(COALESCE(v_before.metadata, '{}'::jsonb) || jsonb_build_object('duplicated_from_step_id', v_before.id)),
    v_before.enabled,
    v_before.handler_key,
    v_before.handler_version
  )
  RETURNING id INTO v_new_step_id;

  PERFORM public.workflow_template_step_recompute_checksum_v1(v_before.workflow_template_id);
  v_template_org := CASE WHEN v_template.scope_type = 'tenant' THEN v_template.scope_id ELSE NULL END;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, COALESCE(v_template_org, v_org_id, '00000000-0000-0000-0000-000000000000'::uuid),
    'workflows.template_step_duplicate', 'workflow_template_step', v_new_step_id,
    'ui_duplicate_workflow_template_step_v1', 'duplicated',
    jsonb_build_object('workflow_template_id', v_before.workflow_template_id, 'source_step_id', v_before.id, 'sequence_order', v_sequence_order),
    'ui_duplicate_workflow_template_step_v1', v_correlation_id
  );

  IF COALESCE(v_template_org, v_org_id) IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      COALESCE(v_template_org, v_org_id),
      'workflow_template_step.duplicated', 'workflow_template_step', v_new_step_id,
      jsonb_build_object('workflow_template_id', v_before.workflow_template_id, 'source_step_id', v_before.id),
      v_correlation_id, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'workflow_template_id', v_before.workflow_template_id,
    'workflow_template_step_id', v_new_step_id,
    'source_workflow_template_step_id', v_before.id,
    'sequence_order', v_sequence_order,
    'action', 'duplicated',
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_duplicate_workflow_template_step_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_duplicate_workflow_template_step_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_delete_workflow_template_step_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_org_id uuid := public.current_user_org_id();
  v_args jsonb := COALESCE(p_args, '{}'::jsonb);
  v_step_id uuid := NULLIF(COALESCE(v_args->>'workflow_template_step_id', v_args->>'step_id'), '')::uuid;
  v_expected_template_id uuid := NULLIF(COALESCE(v_args->>'workflow_template_id', v_args->>'template_id'), '')::uuid;
  v_before public.workflow_template_steps%ROWTYPE;
  v_template public.workflow_templates%ROWTYPE;
  v_template_org uuid;
  v_has_references boolean;
  v_action text;
  v_correlation_id uuid := gen_random_uuid();
  v_decision_id uuid := gen_random_uuid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_delete_workflow_template_step_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('workflows.write');

  IF v_step_id IS NULL THEN
    RAISE EXCEPTION 'ui_delete_workflow_template_step_v1 requires step_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_before
    FROM public.workflow_template_steps
   WHERE id = v_step_id
   FOR UPDATE;
  IF v_before.id IS NULL THEN
    RAISE EXCEPTION 'ui_delete_workflow_template_step_v1 step % not found', v_step_id
      USING ERRCODE = '23503';
  END IF;
  IF v_expected_template_id IS NOT NULL AND v_expected_template_id <> v_before.workflow_template_id THEN
    RAISE EXCEPTION 'ui_delete_workflow_template_step_v1 step % is not in template %', v_step_id, v_expected_template_id
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_template
    FROM public.workflow_templates
   WHERE id = v_before.workflow_template_id
   FOR UPDATE;
  IF NOT public.workflow_template_write_allowed_v1(v_template.scope_type, v_template.scope_id) THEN
    RAISE EXCEPTION 'ui_delete_workflow_template_step_v1 workflow_template % outside caller scope', v_before.workflow_template_id
      USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
           SELECT 1 FROM public.workflow_run_steps wrs
            WHERE wrs.workflow_template_step_id = v_step_id
         )
         OR EXISTS (
           SELECT 1 FROM public.workflow_runs wr
            WHERE wr.current_step_id = v_step_id
         )
    INTO v_has_references;

  IF v_has_references THEN
    UPDATE public.workflow_template_steps
       SET enabled = FALSE,
           metadata = jsonb_strip_nulls(
             COALESCE(metadata, '{}'::jsonb)
             || jsonb_build_object(
               'lifecycle', 'deleted',
               'deleted_at', now(),
               'deleted_by', v_user_id,
               'delete_reason', NULLIF(btrim(v_args->>'reason'), '')
             )
           ),
           updated_at = now()
     WHERE id = v_step_id;
    v_action := 'soft_deleted';
  ELSE
    DELETE FROM public.workflow_template_steps
     WHERE id = v_step_id;

    WITH ordered AS (
      SELECT id, row_number() OVER (ORDER BY sequence_order, created_at, id)::integer AS next_order
        FROM public.workflow_template_steps
       WHERE workflow_template_id = v_before.workflow_template_id
    )
    UPDATE public.workflow_template_steps s
       SET sequence_order = ordered.next_order,
           updated_at = now()
      FROM ordered
     WHERE s.id = ordered.id
       AND s.sequence_order IS DISTINCT FROM ordered.next_order;

    v_action := 'deleted';
  END IF;

  PERFORM public.workflow_template_step_recompute_checksum_v1(v_before.workflow_template_id);
  v_template_org := CASE WHEN v_template.scope_type = 'tenant' THEN v_template.scope_id ELSE NULL END;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, COALESCE(v_template_org, v_org_id, '00000000-0000-0000-0000-000000000000'::uuid),
    'workflows.template_step_delete', 'workflow_template_step', v_step_id,
    'ui_delete_workflow_template_step_v1', v_action,
    jsonb_build_object(
      'workflow_template_id', v_before.workflow_template_id,
      'had_runtime_references', v_has_references,
      'before', to_jsonb(v_before),
      'reason', NULLIF(btrim(v_args->>'reason'), '')
    ),
    'ui_delete_workflow_template_step_v1', v_correlation_id
  );

  IF COALESCE(v_template_org, v_org_id) IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      COALESCE(v_template_org, v_org_id),
      CASE WHEN v_action = 'soft_deleted' THEN 'workflow_template_step.soft_deleted' ELSE 'workflow_template_step.deleted' END,
      'workflow_template_step', v_step_id,
      jsonb_build_object('workflow_template_id', v_before.workflow_template_id, 'had_runtime_references', v_has_references),
      v_correlation_id, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'workflow_template_id', v_before.workflow_template_id,
    'workflow_template_step_id', v_step_id,
    'deleted', NOT v_has_references,
    'soft_deleted', v_has_references,
    'action', v_action,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_delete_workflow_template_step_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_delete_workflow_template_step_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_create_workflow_template_step_v1(p_workflow_template_id uuid, p_step jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_operation_name TEXT;
  v_transition_condition TEXT;
  v_handler_key TEXT;
  v_enabled BOOLEAN := TRUE;
  v_manual_action_required BOOLEAN := FALSE;
  v_sequence_order INT;
  v_step_id UUID;
  v_template public.workflow_templates%ROWTYPE;
BEGIN
  IF p_workflow_template_id IS NULL THEN
    RAISE EXCEPTION 'ui_create_workflow_template_step_v1 requires workflow_template_id';
  END IF;
  IF p_step IS NULL OR jsonb_typeof(p_step) <> 'object' THEN
    RAISE EXCEPTION 'ui_create_workflow_template_step_v1 requires step object';
  END IF;

  PERFORM public.assert_capability_v1('workflow_runs.write', v_scope_type, v_scope_id);

  SELECT * INTO v_template FROM public.workflow_templates WHERE id = p_workflow_template_id FOR UPDATE;
  IF v_template.id IS NULL THEN
    RAISE EXCEPTION 'ui_create_workflow_template_step_v1 workflow_template % not found', p_workflow_template_id
      USING ERRCODE = '23503';
  END IF;
  IF NOT public.request_role_is_service_v1()
     AND NOT public.workflow_template_write_allowed_v1(v_template.scope_type, v_template.scope_id) THEN
    RAISE EXCEPTION 'ui_create_workflow_template_step_v1 workflow_template % outside caller scope', p_workflow_template_id
      USING ERRCODE = '42501';
  END IF;

  v_operation_name := NULLIF(btrim(p_step->>'operation_name'), '');
  v_transition_condition := NULLIF(btrim(p_step->>'transition_condition'), '');
  v_handler_key := NULLIF(btrim(p_step->>'handler_key'), '');

  IF p_step ? 'enabled' THEN
    v_enabled := COALESCE((p_step->>'enabled')::boolean, TRUE);
  END IF;
  IF p_step ? 'manual_action_required' THEN
    v_manual_action_required := COALESCE((p_step->>'manual_action_required')::boolean, FALSE);
  END IF;

  IF v_operation_name IS NULL THEN
    RAISE EXCEPTION 'ui_create_workflow_template_step_v1 requires operation_name';
  END IF;
  IF v_transition_condition IS NULL THEN
    RAISE EXCEPTION 'ui_create_workflow_template_step_v1 requires transition_condition';
  END IF;

  SELECT COALESCE(MAX(step.sequence_order), 0) + 1
    INTO v_sequence_order
    FROM public.workflow_template_steps step
   WHERE step.workflow_template_id = p_workflow_template_id;

  INSERT INTO public.workflow_template_steps (
    workflow_template_id,
    sequence_order,
    operation_name,
    transition_condition,
    handler_key,
    enabled,
    manual_action_required
  )
  VALUES (
    p_workflow_template_id,
    v_sequence_order,
    v_operation_name,
    v_transition_condition,
    v_handler_key,
    v_enabled,
    v_manual_action_required
  )
  RETURNING id INTO v_step_id;

  RETURN jsonb_build_object(
    'status','ok',
    'workflow_template_step_id', v_step_id::text
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_create_workflow_template_step_v1(uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_create_workflow_template_step_v1(uuid,jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_set_workflow_template_status_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_template_id UUID := NULLIF(p_args->>'template_id', '')::uuid;
  v_target_status TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'status', '')), ''));
  v_reason TEXT := NULLIF(btrim(COALESCE(p_args->>'reason', '')), '');
  v_before public.workflow_templates%ROWTYPE;
  v_template_org UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('workflows.write');

  IF v_template_id IS NULL THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 requires template_id'
      USING ERRCODE = '23502';
  END IF;
  IF v_target_status IS NULL OR v_target_status NOT IN ('draft', 'active', 'inactive', 'retired') THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 invalid status %', v_target_status
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_before
    FROM public.workflow_templates
   WHERE id = v_template_id
   FOR UPDATE;
  IF v_before.id IS NULL THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 workflow_template % not found', v_template_id
      USING ERRCODE = '23503';
  END IF;

  -- A shared template needs a platform user. Any other one needs a caller whose own scope contains it.
  v_template_org := CASE WHEN v_before.scope_type = 'tenant' THEN v_before.scope_id ELSE NULL END;
  IF NOT public.workflow_template_write_allowed_v1(v_before.scope_type, v_before.scope_id) THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 workflow_template % outside caller scope', v_template_id
      USING ERRCODE = '42501';
  END IF;

  -- Apply the status transition. published_at / retired_at are tracked on
  -- the canonical workflow_templates table (see 202510110005_communications.sql).
  UPDATE public.workflow_templates
     SET status = v_target_status,
         published_at = CASE
           WHEN v_target_status = 'active' AND published_at IS NULL THEN now()
           ELSE published_at
         END,
         retired_at = CASE
           WHEN v_target_status = 'retired' THEN now()
           ELSE retired_at
         END
   WHERE id = v_template_id;

  -- Audit ledger row.
  INSERT INTO public.workflow_template_status_changes (
    organization_id, workflow_template_id, prior_status, next_status,
    reason, changed_by, correlation_id, decision_log_id
  ) VALUES (
    COALESCE(v_template_org, v_org_id), v_template_id, v_before.status, v_target_status,
    v_reason, v_user_id, v_correlation_id, v_decision_id
  );

  -- Decision-log entry for the lifecycle transition.
  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, COALESCE(v_template_org, v_org_id, '00000000-0000-0000-0000-000000000000'::uuid),
    'workflows.template_status', 'workflow_template', v_template_id,
    'ui_set_workflow_template_status_v1', v_target_status,
    jsonb_strip_nulls(jsonb_build_object(
      'prior_status', v_before.status,
      'next_status', v_target_status,
      'reason', v_reason
    )),
    'ui_set_workflow_template_status_v1', v_correlation_id::uuid
  );

  -- Surface the change to downstream observers via domain_events (when the
  -- template carries an org scope so the event is tenant-attributable).
  IF COALESCE(v_template_org, v_org_id) IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      COALESCE(v_template_org, v_org_id),
      'workflow_template.status_changed', 'workflow_template', v_template_id,
      jsonb_build_object(
        'prior_status', v_before.status,
        'next_status', v_target_status
      ),
      v_correlation_id::uuid, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'workflow_template_id', v_template_id,
    'prior_status', v_before.status,
    'next_status', v_target_status,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_set_workflow_template_status_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_set_workflow_template_status_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_set_workflow_template_status_v1(p_workflow_template_id uuid, p_status text, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_actor_id UUID := auth.uid();
  v_actor_org_id UUID := public.current_user_org_id();
  v_next_status TEXT := lower(btrim(COALESCE(p_status, '')));
  v_reason TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_template public.workflow_templates%ROWTYPE;
  v_now TIMESTAMPTZ := statement_timestamp();
  v_correlation_id UUID := gen_random_uuid();
  v_previous_correlation TEXT := current_setting('request.correlation_id', TRUE);
  v_decision_id UUID;
BEGIN
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;
  IF p_workflow_template_id IS NULL THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 requires workflow_template_id'
      USING ERRCODE = '23502';
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 requires reason'
      USING ERRCODE = '23502';
  END IF;
  IF v_next_status NOT IN ('draft', 'active', 'archived')
     OR NOT public.is_active_lookup_value_v1('workflow_status', v_next_status, TRUE) THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 invalid status %', v_next_status
      USING ERRCODE = '22023';
  END IF;

  PERFORM public.assert_capability_v1('workflow_runs.write');

  SELECT * INTO v_template
    FROM public.workflow_templates
   WHERE id = p_workflow_template_id
     AND public.workflow_template_scope_allowed(scope_type, scope_id)
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 template unavailable'
      USING ERRCODE = 'P0002';
  END IF;
  -- The caller can read it. Writing a shared template needs a platform user.
  IF NOT public.workflow_template_write_allowed_v1(v_template.scope_type, v_template.scope_id) THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 shared template requires platform user'
      USING ERRCODE = '42501';
  END IF;
  IF v_template.scope_type = public.get_root_scope_type_key_v1()
     OR v_template.status = 'active'
     OR v_next_status = 'active' THEN
    PERFORM public.assert_capability_v1('system.write');
  END IF;
  IF v_actor_org_id IS NULL THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 requires actor organization for audit'
      USING ERRCODE = '42501';
  END IF;

  IF v_template.status = v_next_status THEN
    RETURN jsonb_build_object(
      'status', 'ok', 'changed', FALSE, 'workflow_template_id', v_template.id,
      'previous_status', v_template.status, 'next_status', v_next_status
    );
  END IF;

  BEGIN
    PERFORM set_config('request.correlation_id', v_correlation_id::TEXT, TRUE);
    UPDATE public.workflow_templates
       SET status = v_next_status,
           published_at = CASE WHEN v_next_status = 'active' THEN COALESCE(published_at, v_now) ELSE published_at END,
           retired_at = CASE WHEN v_next_status = 'archived' THEN v_now WHEN status = 'archived' THEN NULL ELSE retired_at END
     WHERE id = v_template.id;

    v_decision_id := public.log_decision(
      p_organization_id := v_actor_org_id,
      p_decision_category := 'workflow_binding',
      p_resource_type := 'workflow_template',
      p_resource_id := v_template.id,
      p_decision_point := 'workflow_template.status_transition',
      p_decision_outcome := v_next_status,
      p_performed_by_system := 'ui_set_workflow_template_status_v1',
      p_correlation_id := v_correlation_id,
      p_decision_inputs := jsonb_build_object(
        'actor_user_id', v_actor_id, 'reason', v_reason,
        'previous_status', v_template.status, 'next_status', v_next_status,
        'occurred_at', v_now
      ),
      p_decision_reason := v_reason
    );
    PERFORM public.enqueue_domain_event(
      v_actor_org_id, 'workflow_template.status_changed', 'workflow_template', v_template.id,
      jsonb_build_object(
        'actor_user_id', v_actor_id, 'reason', v_reason,
        'previous_status', v_template.status, 'next_status', v_next_status,
        'occurred_at', v_now, 'decision_log_id', v_decision_id
      ),
      v_correlation_id
    );
    PERFORM set_config('request.correlation_id', COALESCE(v_previous_correlation, ''), TRUE);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('request.correlation_id', COALESCE(v_previous_correlation, ''), TRUE);
    RAISE;
  END;

  RETURN jsonb_build_object(
    'status', 'ok', 'changed', TRUE, 'workflow_template_id', v_template.id,
    'previous_status', v_template.status, 'next_status', v_next_status,
    'correlation_id', v_correlation_id, 'decision_log_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_set_workflow_template_status_v1(uuid,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_set_workflow_template_status_v1(uuid,text,text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_create_workflow_template_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_args jsonb := COALESCE(p_args, '{}'::jsonb);
  v_name text := NULLIF(btrim(COALESCE(v_args->>'name', v_args->>'template_name', '')), '');
  v_description text := NULLIF(btrim(COALESCE(v_args->>'description', v_args->>'template_description', '')), '');
  v_clone_from uuid := NULLIF(COALESCE(v_args->>'clone_from', v_args->>'clone_from_template_id', v_args->>'source_template_id'), '')::uuid;
  v_trigger_event text := NULLIF(btrim(COALESCE(v_args->>'trigger', v_args->>'trigger_event', '')), '');
  v_requested_scope_type text := lower(NULLIF(btrim(COALESCE(v_args->>'scope_type', v_args->>'target_scope_type', '')), ''));
  v_requested_scope_id uuid := NULLIF(COALESCE(v_args->>'scope_id', v_args->>'target_scope_id', ''), '')::uuid;
  v_scope_type text := lower(COALESCE(v_requested_scope_type, public.current_user_scope_type(), 'global'));
  v_scope_id uuid := COALESCE(v_requested_scope_id, public.current_user_scope_id());
  v_current_org_id uuid := public.current_user_org_id();
  v_template_id uuid;
  v_decision_id uuid := gen_random_uuid();
  v_correlation_id uuid := gen_random_uuid();
  v_copied_step_count integer := 0;
  v_metadata jsonb := '{}'::jsonb;
  v_clone_metadata jsonb;
  v_clone_scope_type text;
  v_clone_scope_id uuid;
BEGIN
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'ui_create_workflow_template_v1 requires name'
      USING ERRCODE = '23502';
  END IF;

  PERFORM public.assert_capability_v1('workflows.write');

  IF v_scope_type = 'platform' THEN
    v_scope_type := 'tenant';
    v_scope_id := COALESCE(v_scope_id, v_current_org_id);
  END IF;

  IF v_scope_type NOT IN ('global', 'tenant', 'client', 'sender') THEN
    RAISE EXCEPTION 'ui_create_workflow_template_v1 invalid scope_type %', v_scope_type
      USING ERRCODE = '22023';
  END IF;

  IF v_scope_type = 'global' THEN
    v_scope_id := NULL;
    IF NOT public.is_platform_user() THEN
      RAISE EXCEPTION 'ui_create_workflow_template_v1 global scope requires platform user'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_scope_type = 'tenant' THEN
    v_scope_id := COALESCE(v_scope_id, v_current_org_id);
    IF v_scope_id IS NULL THEN
      RAISE EXCEPTION 'ui_create_workflow_template_v1 tenant scope requires scope_id'
        USING ERRCODE = '23502';
    END IF;
    IF NOT public.is_platform_user() AND v_current_org_id IS DISTINCT FROM v_scope_id THEN
      RAISE EXCEPTION 'ui_create_workflow_template_v1 tenant scope outside caller organization'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_scope_type = 'client' THEN
    IF v_scope_id IS NULL THEN
      RAISE EXCEPTION 'ui_create_workflow_template_v1 client scope requires scope_id'
        USING ERRCODE = '23502';
    END IF;
    IF NOT public.is_platform_user() AND NOT EXISTS (
      SELECT 1 FROM public.clients c
       WHERE c.id = v_scope_id
         AND c.organization_id = v_current_org_id
    ) THEN
      RAISE EXCEPTION 'ui_create_workflow_template_v1 client scope outside caller organization'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_scope_type = 'sender' THEN
    IF v_scope_id IS NULL THEN
      RAISE EXCEPTION 'ui_create_workflow_template_v1 sender scope requires scope_id'
        USING ERRCODE = '23502';
    END IF;
    IF NOT public.is_platform_user() AND NOT EXISTS (
      SELECT 1
        FROM public.senders s
        JOIN public.clients c ON c.id = s.client_id
       WHERE s.id = v_scope_id
         AND c.organization_id = v_current_org_id
    ) THEN
      RAISE EXCEPTION 'ui_create_workflow_template_v1 sender scope outside caller organization'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- The checks above compare organizations. A client or sender user stays within its own scope as well.
  IF NOT public.workflow_template_write_allowed_v1(v_scope_type, v_scope_id) THEN
    RAISE EXCEPTION 'ui_create_workflow_template_v1 target scope outside caller scope'
      USING ERRCODE = '42501';
  END IF;

  IF v_clone_from IS NOT NULL THEN
    SELECT
      COALESCE(wt.metadata, '{}'::jsonb),
      lower(COALESCE(wt.scope_type, 'global')),
      wt.scope_id
      INTO v_clone_metadata, v_clone_scope_type, v_clone_scope_id
      FROM public.workflow_templates wt
     WHERE wt.id = v_clone_from
     LIMIT 1;

    IF v_clone_metadata IS NULL THEN
      RAISE EXCEPTION 'ui_create_workflow_template_v1 clone template not found'
        USING ERRCODE = '23503';
    END IF;

    IF NOT public.is_platform_user()
       AND NOT public.workflow_template_scope_allowed(v_clone_scope_type, v_clone_scope_id) THEN
      RAISE EXCEPTION 'ui_create_workflow_template_v1 clone template outside caller organization'
        USING ERRCODE = '42501';
    END IF;

    v_metadata := v_clone_metadata || jsonb_build_object('source_template_id', v_clone_from::text);
  END IF;

  IF v_trigger_event IS NOT NULL THEN
    v_metadata := v_metadata || jsonb_build_object('trigger_event', v_trigger_event);
  END IF;

  INSERT INTO public.workflow_templates (
    name,
    description,
    status,
    version,
    scope_type,
    scope_id,
    created_by,
    metadata
  )
  VALUES (
    v_name,
    v_description,
    'draft',
    1,
    v_scope_type,
    v_scope_id,
    auth.uid(),
    v_metadata
  )
  RETURNING id INTO v_template_id;

  IF v_clone_from IS NOT NULL THEN
    INSERT INTO public.workflow_template_steps (
      workflow_template_id,
      sequence_order,
      operation_name,
      operation_settings_category,
      transition_condition,
      condition_jsonlogic,
      next_operation_name,
      next_operation_priority,
      next_operation_delay_seconds,
      manual_action_required,
      metadata,
      enabled,
      handler_key,
      handler_version
    )
    SELECT
      v_template_id,
      step.sequence_order,
      step.operation_name,
      step.operation_settings_category,
      step.transition_condition,
      step.condition_jsonlogic,
      step.next_operation_name,
      step.next_operation_priority,
      step.next_operation_delay_seconds,
      step.manual_action_required,
      step.metadata,
      step.enabled,
      step.handler_key,
      step.handler_version
    FROM public.workflow_template_steps step
    WHERE step.workflow_template_id = v_clone_from
    ORDER BY step.sequence_order ASC;

    GET DIAGNOSTICS v_copied_step_count = ROW_COUNT;
  END IF;

  INSERT INTO public.decision_log (
    id,
    organization_id,
    decision_category,
    resource_type,
    resource_id,
    decision_point,
    decision_outcome,
    decision_inputs,
    performed_by_system,
    correlation_id
  ) VALUES (
    v_decision_id,
    COALESCE(
      CASE WHEN v_scope_type = 'tenant' THEN v_scope_id ELSE v_current_org_id END,
      '00000000-0000-0000-0000-000000000000'::uuid
    ),
    CASE WHEN v_clone_from IS NOT NULL THEN 'workflows.template_clone' ELSE 'workflows.template_create' END,
    'workflow_template',
    v_template_id,
    'ui_create_workflow_template_v1',
    CASE WHEN v_clone_from IS NOT NULL THEN 'cloned' ELSE 'created' END,
    jsonb_build_object(
      'workflow_template_id', v_template_id,
      'source_template_id', v_clone_from,
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'copied_step_count', v_copied_step_count
    ),
    'ui_create_workflow_template_v1',
    v_correlation_id
  );

  IF COALESCE(CASE WHEN v_scope_type = 'tenant' THEN v_scope_id ELSE v_current_org_id END, NULL) IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id,
      event_type,
      resource_type,
      resource_id,
      payload,
      correlation_id,
      status
    ) VALUES (
      CASE WHEN v_scope_type = 'tenant' THEN v_scope_id ELSE v_current_org_id END,
      CASE WHEN v_clone_from IS NOT NULL THEN 'workflow_template.cloned' ELSE 'workflow_template.created' END,
      'workflow_template',
      v_template_id,
      jsonb_build_object(
        'source_template_id', v_clone_from,
        'scope_type', v_scope_type,
        'scope_id', v_scope_id,
        'copied_step_count', v_copied_step_count
      ),
      v_correlation_id,
      'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'workflow_template_id', v_template_id::text,
    'scope_type', v_scope_type,
    'scope_id', v_scope_id::text,
    'correlation_id', v_correlation_id::text,
    'settings_resolution_id', v_decision_id::text
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_create_workflow_template_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_create_workflow_template_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.clone_workflow_template_service_v1(p_source_template_id uuid, p_target_scope_type text, p_target_scope_id uuid, p_name text DEFAULT NULL::text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope_type TEXT := public.normalize_scope_type_v1(p_target_scope_type, FALSE);
  v_source public.workflow_templates%ROWTYPE;
  v_target_id UUID := NULL;
  v_name TEXT;
  v_existing_steps INT := 0;
BEGIN
  IF p_source_template_id IS NULL THEN
    RAISE EXCEPTION 'clone_workflow_template_service_v1 requires source template id';
  END IF;

  SELECT *
    INTO v_source
    FROM public.workflow_templates wt
   WHERE wt.id = p_source_template_id
   LIMIT 1;

  IF v_source.id IS NULL THEN
    RAISE EXCEPTION 'clone_workflow_template_service_v1 source template not found: %', p_source_template_id;
  END IF;

  v_name := NULLIF(btrim(COALESCE(p_name, '')), '');
  IF v_name IS NULL THEN
    v_name := format(
      '%s__%s__%s',
      v_source.name,
      v_scope_type,
      COALESCE(replace(p_target_scope_id::text, '-', ''), 'global')
    );
  END IF;

  INSERT INTO public.workflow_templates (
    name,
    description,
    version,
    status,
    scope_type,
    scope_id,
    created_by,
    published_at,
    retired_at,
    notes,
    metadata
  )
  VALUES (
    v_name,
    v_source.description,
    v_source.version,
    v_source.status,
    v_scope_type,
    p_target_scope_id,
    NULL,
    v_source.published_at,
    NULL,
    COALESCE(v_source.notes, 'Cloned by workflow binding bootstrap'),
    public.jsonb_deep_merge(
      COALESCE(v_source.metadata, '{}'::jsonb),
      jsonb_strip_nulls(
        jsonb_build_object(
          'source_template_id', v_source.id,
          'source_template_name', v_source.name,
          'source_scope_type', v_source.scope_type,
          'source_scope_id', v_source.scope_id,
          'source_version', v_source.version
        )
      ) || COALESCE(p_metadata, '{}'::jsonb)
    )
  )
  ON CONFLICT (name) DO UPDATE
  SET
    description = EXCLUDED.description,
    status = EXCLUDED.status,
    scope_type = EXCLUDED.scope_type,
    scope_id = EXCLUDED.scope_id,
    notes = EXCLUDED.notes,
    metadata = EXCLUDED.metadata
  -- The name is predictable and unique across tenants. Never take over a template that another scope named first.
  WHERE workflow_templates.scope_type = EXCLUDED.scope_type
    AND workflow_templates.scope_id IS NOT DISTINCT FROM EXCLUDED.scope_id
  RETURNING id INTO v_target_id;

  IF v_target_id IS NULL THEN
    RAISE EXCEPTION 'clone_workflow_template_service_v1 template name % belongs to another scope', v_name
      USING ERRCODE = '42501';
  END IF;

  SELECT COUNT(*)
    INTO v_existing_steps
    FROM public.workflow_template_steps step
   WHERE step.workflow_template_id = v_target_id;

  IF v_existing_steps = 0 THEN
    INSERT INTO public.workflow_template_steps (
      workflow_template_id,
      sequence_order,
      operation_name,
      operation_settings_category,
      transition_condition,
      condition_jsonlogic,
      next_operation_name,
      next_operation_priority,
      next_operation_delay_seconds,
      manual_action_required,
      metadata,
      enabled,
      handler_key,
      handler_version
    )
    SELECT
      v_target_id,
      step.sequence_order,
      step.operation_name,
      step.operation_settings_category,
      step.transition_condition,
      step.condition_jsonlogic,
      step.next_operation_name,
      step.next_operation_priority,
      step.next_operation_delay_seconds,
      step.manual_action_required,
      step.metadata,
      step.enabled,
      step.handler_key,
      step.handler_version
    FROM public.workflow_template_steps step
    WHERE step.workflow_template_id = v_source.id
    ORDER BY step.sequence_order ASC;
  END IF;

  RETURN v_target_id;
END;
$function$;
-- Its callers are SECURITY DEFINER and authorize first. It checks nobody, so no signed-in user calls it directly.
REVOKE ALL ON FUNCTION public.clone_workflow_template_service_v1(uuid,text,uuid,text,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.clone_workflow_template_service_v1(uuid,text,uuid,text,jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.ui_create_workflow_schedule_trigger_v1(p_workflow_template_id uuid, p_schedule jsonb, p_context_patch jsonb DEFAULT '{}'::jsonb, p_enabled boolean DEFAULT true, p_notes text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_trigger_id UUID;
BEGIN
  IF p_workflow_template_id IS NULL THEN
    RAISE EXCEPTION 'ui_create_workflow_schedule_trigger_v1 requires workflow_template_id';
  END IF;

  PERFORM public.assert_capability_v1('workflows.write', v_scope_type, v_scope_id);

  IF NOT public.request_role_is_service_v1() AND NOT public.is_platform_user() AND NOT EXISTS (
    SELECT 1 FROM public.workflow_templates wt
     WHERE wt.id = p_workflow_template_id
       AND public.workflow_template_scope_allowed(wt.scope_type, wt.scope_id)
  ) THEN
    RAISE EXCEPTION 'ui_create_workflow_schedule_trigger_v1 workflow_template % outside caller scope', p_workflow_template_id
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.workflow_schedule_triggers (
    scope_type,
    scope_id,
    workflow_template_id,
    schedule,
    context_patch,
    enabled,
    created_by,
    notes
  )
  VALUES (
    v_scope_type,
    v_scope_id,
    p_workflow_template_id,
    COALESCE(p_schedule, '{}'::jsonb),
    COALESCE(p_context_patch, '{}'::jsonb),
    COALESCE(p_enabled, TRUE),
    auth.uid(),
    NULLIF(btrim(COALESCE(p_notes, '')), '')
  )
  RETURNING id INTO v_trigger_id;

  RETURN jsonb_build_object(
    'status', 'ok',
    'workflow_schedule_trigger_id', v_trigger_id::text
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_create_workflow_schedule_trigger_v1(uuid,jsonb,jsonb,boolean,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_create_workflow_schedule_trigger_v1(uuid,jsonb,jsonb,boolean,text) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_run_workflow_schedule_trigger_v1(p_workflow_schedule_trigger_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_row public.workflow_schedule_triggers%ROWTYPE;
  v_context JSONB;
  v_preflight JSONB;
  v_preflight_reason TEXT;
  v_run_id UUID;
  v_now TIMESTAMPTZ := public.workflow_now();
BEGIN
  IF p_workflow_schedule_trigger_id IS NULL THEN
    RAISE EXCEPTION 'ui_run_workflow_schedule_trigger_v1 requires workflow_schedule_trigger_id';
  END IF;

  PERFORM public.assert_capability_v1('workflows.write', v_scope_type, v_scope_id);

  SELECT *
  INTO v_row
  FROM public.workflow_schedule_triggers
  WHERE id = p_workflow_schedule_trigger_id
  FOR UPDATE;

  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'ui_run_workflow_schedule_trigger_v1 schedule trigger not found';
  END IF;
  IF NOT public.request_role_is_service_v1() AND NOT public.is_platform_user()
     AND NOT public.workflow_template_scope_allowed(v_row.scope_type, v_row.scope_id) THEN
    RAISE EXCEPTION 'ui_run_workflow_schedule_trigger_v1 schedule trigger outside caller scope'
      USING ERRCODE = '42501';
  END IF;

  v_context := public.build_workflow_schedule_trigger_context_v1(
    v_row,
    'manual',
    NULL,
    NULL,
    auth.uid()
  );

  v_preflight := public.workflow_schedule_trigger_preflight_v1(v_row, v_context);
  IF COALESCE((v_preflight->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    v_preflight_reason := COALESCE(v_preflight->>'reason', 'workflow schedule preflight failed');

    UPDATE public.workflow_schedule_triggers
    SET
      last_error = v_preflight_reason,
      last_error_at = v_now,
      updated_at = now()
    WHERE id = v_row.id;

    RETURN jsonb_build_object(
      'status', 'preflight_failed',
      'workflow_schedule_trigger_id', v_row.id,
      'workflow_template_id', v_row.workflow_template_id,
      'workflow_run_id', NULL,
      'last_error', v_preflight_reason,
      'last_error_at', v_now,
      'preflight', v_preflight
    );
  END IF;

  v_run_id := public.start_workflow_run(v_row.workflow_template_id, v_context);

  UPDATE public.workflow_schedule_triggers
  SET
    last_run_at = v_now,
    last_run_id = v_run_id,
    last_error = NULL,
    last_error_at = NULL,
    updated_at = now()
  WHERE id = v_row.id;

  RETURN jsonb_build_object(
    'status', 'workflow_started',
    'workflow_schedule_trigger_id', v_row.id,
    'workflow_template_id', v_row.workflow_template_id,
    'workflow_run_id', v_run_id,
    'last_run_at', v_now
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_run_workflow_schedule_trigger_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_run_workflow_schedule_trigger_v1(uuid) TO anon, authenticated, service_role;

COMMIT;
