-- Copying or resetting a workflow binding follows the same scope rule as registering one.
--
-- Only organization and platform accounts change the organization's binding. A client or sender account changes the
-- bindings of its own client or sender. The permission check, the rest of both bodies, the signatures and the grants
-- do not change, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.ui_workflow_binding_clone_override_v1(p_binding_key text, p_stage_key text, p_scope_type text DEFAULT NULL::text, p_scope_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope RECORD;
  v_effective RECORD;
  v_policy JSONB;
  v_stage JSONB;
  v_target_template_id UUID := NULL;
  v_row RECORD;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'ui_workflow_binding_clone_override_v1 requires authenticated user';
  END IF;

  SELECT *
    INTO v_scope
    FROM public.resolve_settings_scope_context_v1(p_scope_type, p_scope_id)
   LIMIT 1;

  IF v_scope.scope_type = 'tenant'
     AND public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     AND public.is_platform_user() IS NOT TRUE THEN
    RAISE EXCEPTION 'ui_workflow_binding_clone_override_v1 scope_id outside caller scope'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('workflow_runs.write', v_scope.scope_type, v_scope.scope_id);

  SELECT *
    INTO v_effective
    FROM public.resolve_workflow_binding_v1(p_binding_key, p_stage_key, jsonb_strip_nulls(
      jsonb_build_object(
        'organization_id', v_scope.organization_id,
        'client_id', v_scope.client_id,
        'sender_id', v_scope.sender_id
      )
    ))
   LIMIT 1;

  IF v_effective.binding_key IS NULL OR v_effective.workflow_template_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'binding_not_found'));
  END IF;

  v_target_template_id := public.clone_workflow_template_service_v1(
    v_effective.workflow_template_id,
    v_scope.scope_type,
    v_scope.scope_id,
    NULL,
    jsonb_build_object(
      'binding_key', lower(btrim(p_binding_key)),
      'stage_key', lower(btrim(p_stage_key)),
      'cloned_for_scope_type', v_scope.scope_type,
      'cloned_for_scope_id', v_scope.scope_id
    )
  );

  v_policy := COALESCE(
    public.resolve_settings('workflow_binding_policy', v_scope.scope_type, v_scope.scope_id),
    public.workflow_binding_policy_default_v1()
  );
  v_stage := COALESCE(v_effective.stage_value, '{}'::jsonb);
  v_stage := public.jsonb_deep_merge(
    COALESCE(v_stage, '{}'::jsonb),
    jsonb_build_object(
      'enabled', TRUE,
      'workflow_template_id', v_target_template_id
    )
  );
  v_policy := public.workflow_binding_stage_set_v1(v_policy, p_binding_key, p_stage_key, v_stage);

  SELECT *
    INTO v_row
    FROM public.upsert_settings_value_v1(
      'workflow_binding_policy',
      v_scope.scope_type,
      v_scope.scope_id,
      v_policy,
      1,
      format('Workflow binding override clone for %s/%s', lower(btrim(p_binding_key)), lower(btrim(p_stage_key)))
    )
   LIMIT 1;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'scope_type', v_scope.scope_type,
    'scope_id', v_scope.scope_id,
    'workflow_template_id', v_target_template_id,
    'settings_id', v_row.settings_id,
    'settings_version_id', v_row.settings_version_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_workflow_binding_reset_override_v1(p_binding_key text, p_stage_key text, p_scope_type text DEFAULT NULL::text, p_scope_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope RECORD;
  v_scope_path JSONB;
  v_item JSONB;
  v_parent_scope_type TEXT := NULL;
  v_parent_scope_id UUID := NULL;
  v_parent_policy JSONB := public.workflow_binding_policy_default_v1();
  v_target_policy JSONB := public.workflow_binding_policy_default_v1();
  v_parent_stage JSONB := NULL;
  v_row RECORD;
  v_seen_target BOOLEAN := FALSE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'ui_workflow_binding_reset_override_v1 requires authenticated user';
  END IF;

  SELECT *
    INTO v_scope
    FROM public.resolve_settings_scope_context_v1(p_scope_type, p_scope_id)
   LIMIT 1;

  IF v_scope.scope_type = 'tenant'
     AND public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     AND public.is_platform_user() IS NOT TRUE THEN
    RAISE EXCEPTION 'ui_workflow_binding_reset_override_v1 scope_id outside caller scope'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('workflow_runs.write', v_scope.scope_type, v_scope.scope_id);

  v_scope_path := public.resolve_scope_path_v1(v_scope.scope_type, v_scope.scope_id);

  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(v_scope_path) AS e(elem)
  LOOP
    IF NOT v_seen_target THEN
      IF (v_item->>'scope_type') = v_scope.scope_type
         AND ((v_item->>'scope_id')::UUID IS NOT DISTINCT FROM v_scope.scope_id) THEN
        v_seen_target := TRUE;
      END IF;
      CONTINUE;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.settings s
      WHERE s.category = 'workflow_binding_policy'
        AND s.scope_type = (v_item->>'scope_type')
        AND s.scope_id IS NOT DISTINCT FROM NULLIF(v_item->>'scope_id', '')::UUID
    ) THEN
      v_parent_scope_type := v_item->>'scope_type';
      BEGIN v_parent_scope_id := NULLIF(v_item->>'scope_id', '')::UUID; EXCEPTION WHEN others THEN v_parent_scope_id := NULL; END;
      EXIT;
    END IF;
  END LOOP;

  IF v_parent_scope_type IS NOT NULL THEN
    v_parent_policy := COALESCE(
      public.resolve_settings('workflow_binding_policy', v_parent_scope_type, v_parent_scope_id),
      public.workflow_binding_policy_default_v1()
    );
  END IF;

  v_parent_stage := COALESCE(
    public.workflow_binding_stage_value_v1(v_parent_policy, p_binding_key, p_stage_key),
    '{}'::jsonb
  );

  v_target_policy := COALESCE(
    public.resolve_settings('workflow_binding_policy', v_scope.scope_type, v_scope.scope_id),
    public.workflow_binding_policy_default_v1()
  );
  v_target_policy := public.workflow_binding_stage_set_v1(v_target_policy, p_binding_key, p_stage_key, v_parent_stage);

  SELECT *
    INTO v_row
    FROM public.upsert_settings_value_v1(
      'workflow_binding_policy',
      v_scope.scope_type,
      v_scope.scope_id,
      v_target_policy,
      1,
      format('Workflow binding reset to parent for %s/%s', lower(btrim(p_binding_key)), lower(btrim(p_stage_key)))
    )
   LIMIT 1;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'scope_type', v_scope.scope_type,
    'scope_id', v_scope.scope_id,
    'parent_scope_type', v_parent_scope_type,
    'parent_scope_id', v_parent_scope_id,
    'settings_id', v_row.settings_id,
    'settings_version_id', v_row.settings_version_id
  );
END;
$function$;

COMMIT;
