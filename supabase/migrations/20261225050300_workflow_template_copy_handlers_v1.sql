-- A copied workflow keeps the handler of each step.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.ui_create_workflow_template_v1(p_name text, p_description text DEFAULT NULL::text, p_clone_from uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_template_id UUID;
  v_clone_exists BOOLEAN := false;
BEGIN
  IF p_name IS NULL OR btrim(p_name) = '' THEN
    RAISE EXCEPTION 'ui_create_workflow_template_v1 requires name';
  END IF;

  IF v_scope_type = 'platform' THEN
    v_scope_type := public.get_root_scope_type_key_v1();
    v_scope_id := NULL;
  END IF;

  PERFORM public.assert_capability_v1('workflow_runs.write', v_scope_type, v_scope_id);

  IF p_clone_from IS NOT NULL THEN
    SELECT TRUE
      INTO v_clone_exists
      FROM public.workflow_templates wt
     WHERE wt.id = p_clone_from
     LIMIT 1;

    IF v_clone_exists IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'ui_create_workflow_template_v1 clone template not found';
    END IF;
  END IF;

  INSERT INTO public.workflow_templates (
    name,
    description,
    status,
    version,
    scope_type,
    scope_id,
    created_by
  )
  VALUES (
    btrim(p_name),
    NULLIF(btrim(COALESCE(p_description, '')), ''),
    'draft',
    1,
    v_scope_type,
    v_scope_id,
    auth.uid()
  )
  RETURNING id INTO v_template_id;

  IF p_clone_from IS NOT NULL THEN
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
    WHERE step.workflow_template_id = p_clone_from
    ORDER BY step.sequence_order ASC;
  END IF;

  RETURN jsonb_build_object(
    'status','ok',
    'workflow_template_id', v_template_id::text
  );
END;
$function$;

COMMIT;
