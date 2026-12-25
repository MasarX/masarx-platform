-- Workflow configuration and workflow runs stay inside the tenant, client or sender they belong to.
--
-- Bindings, schedules, copies, webhook rules and plugins accepted ids that belong to another scope, and a run whose
-- context names no organization was visible to every tenant. Each function below is the live body with the scope check
-- added. An id outside the caller's scope answers like an id that does not exist.
--
-- One registry of binding keys is shared by all tenants. Only a global registration (platform accounts) writes its
-- values there. A tenant, client or sender registration keeps its values in its own workflow_binding_policy, which is
-- what the dispatcher reads, and only makes sure the key exists. The Console list shows the caller's own values.
--
-- Effective grants: unchanged for every existing function. The one new function, workflow_binding_own_stages_v1(),
-- is executable by authenticated, service_role and ui_rpc_executor.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- The stages the caller's own scope registered. A signed-in user cannot read settings directly, and the Console view
-- runs with the caller's rights. Same capability as that list.
CREATE OR REPLACE FUNCTION public.workflow_binding_own_stages_v1()
 RETURNS TABLE(binding_key text, stage_key text, is_enabled boolean, workflow_template_id uuid, condition jsonb, sequence_order integer)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH own AS MATERIALIZED (
    SELECT CASE WHEN jsonb_typeof(s.cached_value->'bindings') = 'object' THEN s.cached_value->'bindings' END AS bindings
      FROM public.settings s
     WHERE s.category = 'workflow_binding_policy'
       AND public.user_has_capability_v1('workflows.read')
       AND (s.scope_type, s.scope_id) = (
         SELECT CASE WHEN c.scope_type = 'platform' THEN 'tenant' ELSE c.scope_type END,
                CASE WHEN c.scope_type IN ('platform', 'tenant') THEN public.current_user_org_id()
                     ELSE public.current_user_scope_id() END
           FROM (SELECT public.current_user_scope_type() AS scope_type) c)
  )
  SELECT b.key,
         st.key,
         CASE WHEN jsonb_typeof(st.value->'enabled') = 'boolean' THEN (st.value->>'enabled')::boolean ELSE true END,
         public.workflow_binding_stage_template_id_v1(st.value),
         CASE WHEN jsonb_typeof(st.value->'condition') = 'object' THEN st.value->'condition' ELSE '{}'::jsonb END,
         CASE WHEN pg_input_is_valid(st.value->>'priority', 'integer') THEN (st.value->>'priority')::integer END
    FROM own
    CROSS JOIN LATERAL jsonb_each(own.bindings) b
    CROSS JOIN LATERAL jsonb_each(
      CASE WHEN jsonb_typeof(b.value->'stages') = 'object' THEN b.value->'stages' ELSE '{}'::jsonb END) st
   WHERE jsonb_typeof(st.value) = 'object';
$function$;
REVOKE ALL ON FUNCTION public.workflow_binding_own_stages_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.workflow_binding_own_stages_v1() TO authenticated, service_role, ui_rpc_executor;

-- The Console list keeps its columns. The caller's own values win over the shared ones.
CREATE OR REPLACE VIEW public.workflow_bindings_console_v1 WITH (security_invoker = true) AS
 WITH own_stage AS MATERIALIZED (
         SELECT o.binding_key,
            o.stage_key,
            o.is_enabled,
            o.workflow_template_id,
            o.condition,
            o.sequence_order
           FROM public.workflow_binding_own_stages_v1() o
        ), first_stage AS (
         SELECT DISTINCT ON (wbsr.binding_key) wbsr.binding_key,
            wbsr.stage_key,
            COALESCE(os.sequence_order, wbsr.sequence_order) AS sequence_order,
            wbsr.is_enabled AND COALESCE(os.is_enabled, true) AS is_enabled,
            COALESCE(os.workflow_template_id, wbsr.workflow_template_id) AS workflow_template_id,
            COALESCE(os.condition, wbsr.condition) AS condition
           FROM public.workflow_binding_stage_registry wbsr
             LEFT JOIN own_stage os ON os.binding_key = wbsr.binding_key AND os.stage_key = wbsr.stage_key
          ORDER BY wbsr.binding_key, wbsr.sequence_order, wbsr.stage_key
        ), latest_dispatch AS (
         SELECT DISTINCT ON (wbd.binding_key) wbd.binding_key,
            wbd.workflow_template_id,
            wbd.outcome,
            wbd.created_at
           FROM public.workflow_binding_dispatches wbd
          ORDER BY wbd.binding_key, wbd.created_at DESC
        )
 SELECT wbr.binding_key AS id,
    wbr.binding_key,
    regexp_replace(wbr.binding_key, '\.[^.]+$'::text, ''::text) AS event,
    COALESCE(ld.workflow_template_id, fs.workflow_template_id)::text AS template_id,
    COALESCE(ld.workflow_template_id, fs.workflow_template_id) AS workflow_template_id,
    fs.stage_key,
    COALESCE(fs.condition, '{}'::jsonb) AS condition,
    COALESCE(fs.sequence_order, 0) AS priority,
        CASE
            WHEN COALESCE(fs.is_enabled, true) THEN 'active'::text
            ELSE 'disabled'::text
        END AS status,
    COALESCE(fs.is_enabled, true) AS enabled,
    wbr.label,
    wbr.description,
    wbr.resource_type,
    wbr.actor_surface,
    wbr.entrypoint_type,
    wbr.current_execution_kind,
    wbr.configurability_status,
    wbr.owner,
    wbr.migration_phase,
    wbr.is_business_affecting,
    ld.outcome AS last_dispatch_outcome,
    ld.created_at AS last_dispatch_at,
    wbr.created_at,
    wbr.updated_at
   FROM public.workflow_binding_registry wbr
     LEFT JOIN first_stage fs ON fs.binding_key = wbr.binding_key
     LEFT JOIN latest_dispatch ld ON ld.binding_key = wbr.binding_key;

-- The target scope must be visible to the caller, and only an organization account writes the organization's binding.
-- The settings upsert targets scope_hash: on (category, scope_type, scope_id) a global registration always failed, because
-- its scope_id is null.
CREATE OR REPLACE FUNCTION public.register_workflow_binding_v1(p_args jsonb)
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
  v_resource_id UUID;
  v_binding_key TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'binding_key', '')), ''));
  v_stage_key TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'stage_key', '')), ''));
  v_workflow_template_id UUID := NULLIF(p_args->>'workflow_template_id', '')::uuid;
  v_scope_type TEXT := lower(COALESCE(NULLIF(btrim(p_args->>'scope_type'), ''), 'tenant'));
  v_scope_id UUID := NULLIF(p_args->>'scope_id', '')::uuid;
  v_enabled BOOLEAN := COALESCE((p_args->>'enabled')::boolean, TRUE);
  v_inline_steps INTEGER := NULLIF(p_args->>'inline_progress_steps', '')::int;
  v_sequence_order INTEGER := NULLIF(p_args->>'priority', '')::int;
  v_notes TEXT := NULLIF(btrim(COALESCE(p_args->>'notes', '')), '');
  v_current JSONB;
  v_existing_stage JSONB;
  v_condition JSONB;
  v_next JSONB;
  v_next_version INT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('workflows.write');

  IF v_binding_key IS NULL OR v_stage_key IS NULL THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 requires binding_key and stage_key'
      USING ERRCODE = '23502';
  END IF;
  IF v_scope_type NOT IN ('global', 'tenant', 'client', 'sender') THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 invalid scope_type %', v_scope_type
      USING ERRCODE = '22023';
  END IF;
  IF v_scope_type = 'global' AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 scope=global requires platform user'
      USING ERRCODE = '42501';
  END IF;
  IF v_scope_type = 'tenant' AND v_scope_id IS NULL THEN
    v_scope_id := v_org_id;
  END IF;
  IF v_scope_type = 'tenant'
     AND v_org_id IS NOT NULL
     AND v_scope_id <> v_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 scope_id outside tenant scope'
      USING ERRCODE = '42501';
  END IF;

  IF v_scope_type <> 'global'
     AND (
       NOT public.access_policy_scope_is_visible_to_current_user_v1(v_scope_type, v_scope_id)
       OR (v_scope_type = 'tenant' AND public.current_user_scope_type() NOT IN ('tenant', 'platform'))
     ) THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 scope_id outside caller scope'
      USING ERRCODE = '42501';
  END IF;
  IF v_workflow_template_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
         FROM public.workflow_templates wt
        WHERE wt.id = v_workflow_template_id
          AND public.workflow_template_scope_allowed(wt.scope_type, wt.scope_id)
     ) THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 workflow template is outside caller scope'
      USING ERRCODE = '42501';
  END IF;

  SELECT value INTO v_current
    FROM public.settings_versions
   WHERE category = 'workflow_binding_policy'
     AND scope_type = v_scope_type
     AND scope_id IS NOT DISTINCT FROM v_scope_id
   ORDER BY version DESC
   LIMIT 1;

  v_current := COALESCE(v_current, jsonb_build_object('version', 1, 'bindings', '{}'::jsonb));
  IF jsonb_typeof(v_current->'bindings') IS DISTINCT FROM 'object' THEN
    v_current := jsonb_set(v_current, ARRAY['bindings'], '{}'::jsonb, TRUE);
  END IF;

  v_existing_stage := COALESCE(v_current #> ARRAY['bindings', v_binding_key, 'stages', v_stage_key], '{}'::jsonb);
  v_condition :=
    CASE
      WHEN p_args ? 'condition' THEN COALESCE(NULLIF(p_args->'condition', 'null'::jsonb), '{}'::jsonb)
      ELSE COALESCE(v_existing_stage->'condition', '{}'::jsonb)
    END;

  IF jsonb_typeof(v_condition) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 condition must be a JSON object'
      USING ERRCODE = '22023';
  END IF;

  v_next := jsonb_set(
    v_current,
    ARRAY['bindings', v_binding_key],
    jsonb_set(
      jsonb_set(
        COALESCE(v_current #> ARRAY['bindings', v_binding_key], '{}'::jsonb),
        ARRAY['stages'],
        COALESCE(v_current #> ARRAY['bindings', v_binding_key, 'stages'], '{}'::jsonb),
        TRUE
      ),
      ARRAY['stages', v_stage_key],
      jsonb_strip_nulls(jsonb_build_object(
        'enabled', v_enabled,
        'workflow_template_id', COALESCE(v_workflow_template_id::text, NULL),
        'condition', v_condition,
        'inline_progress_steps', v_inline_steps,
        'priority', v_sequence_order,
        'notes', v_notes
      )),
      TRUE
    ),
    TRUE
  );

  SELECT COALESCE(MAX(version), 0) + 1
    INTO v_next_version
    FROM public.settings_versions
   WHERE category = 'workflow_binding_policy'
     AND scope_type = v_scope_type
     AND scope_id IS NOT DISTINCT FROM v_scope_id;

  UPDATE public.settings_versions
     SET effective_until = GREATEST(now(), effective_from + interval '1 millisecond')
   WHERE category = 'workflow_binding_policy'
     AND scope_type = v_scope_type
     AND scope_id IS NOT DISTINCT FROM v_scope_id
     AND approved_at IS NOT NULL
     AND effective_until IS NULL;

  INSERT INTO public.settings_versions (
    category, scope_type, scope_id, version, value, schema_version,
    change_reason, approved_at, effective_from
  ) VALUES (
    'workflow_binding_policy', v_scope_type, v_scope_id, v_next_version, v_next, 1,
    COALESCE('register_workflow_binding_v1: ' || v_binding_key || '/' || v_stage_key, 'register_workflow_binding_v1'),
    now(), now()
  );

  INSERT INTO public.settings (category, scope_type, scope_id, settings_version_id, cached_value, last_updated)
  SELECT sv.category, sv.scope_type, sv.scope_id, sv.id, sv.value, now()
    FROM public.settings_versions sv
   WHERE sv.category = 'workflow_binding_policy'
     AND sv.scope_type = v_scope_type
     AND sv.scope_id IS NOT DISTINCT FROM v_scope_id
     AND sv.version = v_next_version
  ON CONFLICT (category, scope_type, scope_hash)
  DO UPDATE SET
    settings_version_id = EXCLUDED.settings_version_id,
    cached_value = EXCLUDED.cached_value,
    last_updated = EXCLUDED.last_updated;

  IF v_scope_type = 'global' THEN
    INSERT INTO public.workflow_binding_registry (
      binding_key,
      label,
      description,
      resource_type,
      actor_surface,
      entrypoint_type,
      current_execution_kind,
      configurability_status,
      owner,
      migration_phase,
      is_business_affecting
    ) VALUES (
      v_binding_key,
      COALESCE(NULLIF(p_args->>'label', ''), replace(v_binding_key, '.', ' ')),
      COALESCE(v_notes, 'Console-registered workflow binding'),
      NULLIF(p_args->>'resource_type', ''),
      'console',
      'rpc',
      'workflow_native',
      'workflow_configurable',
      COALESCE(NULLIF(p_args->>'owner', ''), 'ops'),
      'console_registered',
      COALESCE((p_args->>'is_business_affecting')::boolean, TRUE)
    )
    ON CONFLICT (binding_key) DO UPDATE
    SET
      label = EXCLUDED.label,
      description = EXCLUDED.description,
      resource_type = COALESCE(EXCLUDED.resource_type, public.workflow_binding_registry.resource_type),
      actor_surface = EXCLUDED.actor_surface,
      entrypoint_type = EXCLUDED.entrypoint_type,
      current_execution_kind = EXCLUDED.current_execution_kind,
      configurability_status = EXCLUDED.configurability_status,
      owner = EXCLUDED.owner,
      migration_phase = EXCLUDED.migration_phase,
      is_business_affecting = EXCLUDED.is_business_affecting,
      updated_at = now();

    INSERT INTO public.workflow_binding_stage_registry (
      binding_key,
      stage_key,
      label,
      description,
      sequence_order,
      is_enabled,
      workflow_template_id,
      condition
    ) VALUES (
      v_binding_key,
      v_stage_key,
      COALESCE(NULLIF(p_args->>'stage_label', ''), v_stage_key),
      COALESCE(v_notes, 'Console-registered workflow binding stage'),
      COALESCE(v_sequence_order, 10),
      v_enabled,
      v_workflow_template_id,
      v_condition
    )
    ON CONFLICT (binding_key, stage_key) DO UPDATE
    SET
      label = EXCLUDED.label,
      description = EXCLUDED.description,
      sequence_order = EXCLUDED.sequence_order,
      is_enabled = EXCLUDED.is_enabled,
      workflow_template_id = EXCLUDED.workflow_template_id,
      condition = EXCLUDED.condition,
      updated_at = now();
  ELSE
    -- The registry is shared by every tenant: a scoped registration adds a missing key and nothing of its own values.
    INSERT INTO public.workflow_binding_registry (
      binding_key, label, description, resource_type, actor_surface, entrypoint_type,
      current_execution_kind, configurability_status, owner, migration_phase, is_business_affecting
    ) VALUES (
      v_binding_key, replace(v_binding_key, '.', ' '), 'Console-registered workflow binding',
      NULLIF(p_args->>'resource_type', ''), 'console', 'rpc',
      'workflow_native', 'workflow_configurable', 'ops', 'console_registered',
      COALESCE((p_args->>'is_business_affecting')::boolean, TRUE)
    )
    ON CONFLICT (binding_key) DO NOTHING;

    INSERT INTO public.workflow_binding_stage_registry (binding_key, stage_key, label, description, sequence_order)
    SELECT v_binding_key, v_stage_key, v_stage_key, 'Console-registered workflow binding stage',
           -- A stage added to a known key goes last, so it does not become the first stage other tenants see.
           COALESCE(MAX(s.sequence_order) + 10, v_sequence_order, 10)
      FROM public.workflow_binding_stage_registry s
     WHERE s.binding_key = v_binding_key
    ON CONFLICT (binding_key, stage_key) DO NOTHING;
  END IF;

  INSERT INTO public.workflow_binding_registrations (
    organization_id, binding_key, stage_key, workflow_template_id,
    scope_type, scope_id, binding_payload, changed_by,
    correlation_id, decision_log_id
  ) VALUES (
    v_org_id, v_binding_key, v_stage_key, v_workflow_template_id,
    v_scope_type, v_scope_id, p_args, v_user_id,
    v_correlation_id, v_decision_id
  )
  RETURNING id INTO v_resource_id;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, COALESCE(v_org_id, '00000000-0000-0000-0000-000000000000'::uuid),
    'workflows.binding_register', 'workflow_binding', v_resource_id,
    'register_workflow_binding_v1', 'registered',
    jsonb_strip_nulls(jsonb_build_object(
      'binding_key', v_binding_key,
      'stage_key', v_stage_key,
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'condition', v_condition
    )),
    'register_workflow_binding_v1', v_correlation_id::uuid
  );

  IF v_org_id IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_org_id, 'workflow_binding.registered', 'workflow_binding', v_resource_id,
      jsonb_build_object(
        'binding_key', v_binding_key,
        'stage_key', v_stage_key,
        'scope_type', v_scope_type,
        'condition', v_condition
      ),
      v_correlation_id::uuid, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'workflow_binding_registration_id', v_resource_id,
    'binding_key', v_binding_key,
    'stage_key', v_stage_key,
    'workflow_template_id', v_workflow_template_id,
    'condition', v_condition,
    'settings_version', v_next_version,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.register_workflow_binding_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.register_workflow_binding_v1(jsonb) TO anon, authenticated, service_role;

-- Clear the values that earlier scoped registrations left in the shared registry. Each scope keeps its own copy in its
-- workflow_binding_policy, so a stage it switched off stays off for it.
UPDATE public.workflow_binding_stage_registry s
   SET is_enabled = TRUE,
       workflow_template_id = NULL,
       condition = '{}'::jsonb,
       description = 'Console-registered workflow binding stage',
       updated_at = now()
  FROM (
    SELECT DISTINCT ON (r.binding_key, r.stage_key) r.binding_key, r.stage_key, r.scope_type
      FROM public.workflow_binding_registrations r
     ORDER BY r.binding_key, r.stage_key, r.created_at DESC, r.id
  ) latest
 WHERE latest.binding_key = s.binding_key
   AND latest.stage_key = s.stage_key
   AND latest.scope_type <> 'global';

UPDATE public.workflow_binding_registry b
   SET description = 'Console-registered workflow binding',
       updated_at = now()
  FROM (
    SELECT DISTINCT ON (r.binding_key) r.binding_key, r.scope_type
      FROM public.workflow_binding_registrations r
     ORDER BY r.binding_key, r.created_at DESC, r.id
  ) latest
 WHERE latest.binding_key = b.binding_key
   AND latest.scope_type <> 'global';

-- Same visibility rule. Any account with the capability may still simulate the global default.
CREATE OR REPLACE FUNCTION public.simulate_binding_dispatch_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_resource_id UUID;
  v_binding_key TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'binding_key', '')), ''));
  v_stage_key TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'stage_key', '')), ''));
  v_scope_type TEXT := lower(COALESCE(NULLIF(btrim(p_args->>'scope_type'), ''), 'tenant'));
  v_scope_id UUID := COALESCE(NULLIF(p_args->>'scope_id', '')::uuid, v_org_id);
  v_inputs JSONB := COALESCE(p_args->'inputs', '{}'::jsonb);
  v_resolved JSONB;
  v_stage_payload JSONB;
  v_resolved_template_id UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'simulate_binding_dispatch_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('workflows.write');

  IF v_binding_key IS NULL OR v_stage_key IS NULL THEN
    RAISE EXCEPTION 'simulate_binding_dispatch_v1 requires binding_key and stage_key'
      USING ERRCODE = '23502';
  END IF;
  IF v_scope_type NOT IN ('global', 'tenant', 'client', 'sender') THEN
    RAISE EXCEPTION 'simulate_binding_dispatch_v1 invalid scope_type %', v_scope_type
      USING ERRCODE = '22023';
  END IF;
  IF v_scope_type = 'tenant'
     AND v_org_id IS NOT NULL
     AND v_scope_id <> v_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'simulate_binding_dispatch_v1 scope_id outside tenant scope'
      USING ERRCODE = '42501';
  END IF;

  IF v_scope_type <> 'global'
     AND NOT public.access_policy_scope_is_visible_to_current_user_v1(v_scope_type, v_scope_id) THEN
    RAISE EXCEPTION 'simulate_binding_dispatch_v1 scope_id outside caller scope'
      USING ERRCODE = '42501';
  END IF;

  -- Resolve workflow_binding_policy across the ladder.
  v_resolved := public.resolve_settings_merged('workflow_binding_policy', v_scope_type, v_scope_id);

  v_stage_payload := v_resolved
    #> ARRAY['bindings', v_binding_key, 'stages', v_stage_key];

  IF v_stage_payload IS NOT NULL THEN
    v_resolved_template_id := NULLIF(v_stage_payload->>'workflow_template_id', '')::uuid;
  END IF;

  INSERT INTO public.workflow_binding_simulations (
    organization_id, binding_key, stage_key, scope_type, scope_id,
    inputs, outputs, resolved_template_id, triggered_by, correlation_id
  ) VALUES (
    v_org_id, v_binding_key, v_stage_key, v_scope_type, v_scope_id,
    v_inputs,
    jsonb_build_object('stage_payload', COALESCE(v_stage_payload, 'null'::jsonb)),
    v_resolved_template_id, v_user_id, v_correlation_id
  )
  RETURNING id INTO v_resource_id;

  RETURN jsonb_build_object(
    'ok', true,
    'workflow_binding_simulation_id', v_resource_id,
    'binding_key', v_binding_key,
    'stage_key', v_stage_key,
    'resolved_template_id', v_resolved_template_id,
    'stage_payload', v_stage_payload,
    'correlation_id', v_correlation_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.simulate_binding_dispatch_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.simulate_binding_dispatch_v1(jsonb) TO anon, authenticated, service_role;

-- A schedule starts only a template its creator may see, as run triggers already require.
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

  IF NOT EXISTS (
    SELECT 1
      FROM public.workflow_templates wt
     WHERE wt.id = p_workflow_template_id
       AND public.workflow_template_scope_allowed(wt.scope_type, wt.scope_id)
  ) THEN
    RAISE EXCEPTION 'ui_create_workflow_schedule_trigger_v1 workflow template is outside caller scope'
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
REVOKE ALL ON FUNCTION public.ui_create_workflow_schedule_trigger_v1(uuid,jsonb,jsonb,boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ui_create_workflow_schedule_trigger_v1(uuid,jsonb,jsonb,boolean,text) TO anon, authenticated, service_role;

-- Running a schedule by id did not check whose schedule it is.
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

  IF v_row.id IS NULL
     OR NOT public.workflow_template_scope_allowed(v_row.scope_type, v_row.scope_id) THEN
    RAISE EXCEPTION 'ui_run_workflow_schedule_trigger_v1 schedule trigger not found';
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
REVOKE ALL ON FUNCTION public.ui_run_workflow_schedule_trigger_v1(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ui_run_workflow_schedule_trigger_v1(uuid) TO anon, authenticated, service_role;

-- The update path of the table itself: the insert policy already checks the template.
ALTER POLICY workflow_schedule_triggers_authenticated_update ON public.workflow_schedule_triggers
WITH CHECK (
  public.user_has_capability_v1('workflows.write'::text)
  AND public.workflow_template_scope_allowed(scope_type, scope_id)
  AND EXISTS (
    SELECT 1
      FROM public.workflow_templates wt
     WHERE wt.id = workflow_schedule_triggers.workflow_template_id
       AND public.workflow_template_scope_allowed(wt.scope_type, wt.scope_id)
  )
);

-- The copied template and the target scope follow the rule every other template read and write uses.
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

  -- A client or sender account creates templates for its own scope, not for the organization or a sibling.
  IF v_scope_type <> 'global' AND NOT public.workflow_template_scope_allowed(v_scope_type, v_scope_id) THEN
    RAISE EXCEPTION 'ui_create_workflow_template_v1 % scope outside caller scope', v_scope_type
      USING ERRCODE = '42501';
  END IF;

  IF v_clone_from IS NOT NULL THEN
    SELECT COALESCE(wt.metadata, '{}'::jsonb)
      INTO v_clone_metadata
      FROM public.workflow_templates wt
     WHERE wt.id = v_clone_from
       AND public.workflow_template_scope_allowed(wt.scope_type, wt.scope_id)
     LIMIT 1;

    IF v_clone_metadata IS NULL THEN
      RAISE EXCEPTION 'ui_create_workflow_template_v1 clone template not found'
        USING ERRCODE = '23503';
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
REVOKE ALL ON FUNCTION public.ui_create_workflow_template_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ui_create_workflow_template_v1(jsonb) TO anon, authenticated, service_role;

-- The mapping and the workflow must be shared ones or belong to the organization that owns the webhook source.
CREATE OR REPLACE FUNCTION public.ui_upsert_webhook_rule_v1(p_args jsonb)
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
  v_resource_id UUID := NULLIF(p_args->>'rule_id', '')::uuid;
  v_webhook_source_id UUID := NULLIF(p_args->>'webhook_source_id', '')::uuid;
  v_event_type TEXT := NULLIF(btrim(COALESCE(p_args->>'event_type', '')), '');
  v_name TEXT := NULLIF(btrim(COALESCE(p_args->>'name', '')), '');
  v_priority INTEGER := NULLIF(p_args->>'priority', '')::int;
  v_mapping_config_id UUID := NULLIF(p_args->>'mapping_config_id', '')::uuid;
  v_workflow_template_id UUID := NULLIF(p_args->>'workflow_template_id', '')::uuid;
  v_domain_category TEXT := NULLIF(btrim(COALESCE(p_args->>'domain_category', '')), '');
  v_enabled_present BOOLEAN := (p_args ? 'enabled');
  v_enabled BOOLEAN := COALESCE((p_args->>'enabled')::boolean, TRUE);
  v_before public.webhook_rules%ROWTYPE;
  v_target_org UUID;
  v_action TEXT;
  v_references_visible BOOLEAN;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_upsert_webhook_rule_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('webhooks.write');

  -- Both ids are checked against the source's organization, for platform accounts too.
  SELECT ws.organization_id INTO v_target_org
    FROM public.webhook_sources ws
   WHERE ws.id = COALESCE(
     (SELECT wr.webhook_source_id FROM public.webhook_rules wr WHERE wr.id = v_resource_id),
     v_webhook_source_id
   );
  v_references_visible :=
    (v_mapping_config_id IS NULL OR EXISTS (
      SELECT 1
        FROM public.mapping_configs mc
       WHERE mc.id = v_mapping_config_id
         AND (mc.organization_id IS NULL OR mc.organization_id = v_target_org)
    ))
    AND (v_workflow_template_id IS NULL OR EXISTS (
      SELECT 1
        FROM public.workflow_templates wt
       WHERE wt.id = v_workflow_template_id
         AND (
           wt.scope_type = public.get_root_scope_type_key_v1()
           OR public.integration_plugin_scope_belongs_org_v1(wt.scope_type, wt.scope_id, v_target_org)
         )
         AND public.workflow_template_scope_allowed(wt.scope_type, wt.scope_id)
    ));

  IF v_resource_id IS NULL THEN
    -- CREATE path
    IF v_webhook_source_id IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_webhook_rule_v1 requires webhook_source_id on create'
        USING ERRCODE = '23502';
    END IF;
    IF v_event_type IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_webhook_rule_v1 requires event_type on create'
        USING ERRCODE = '23502';
    END IF;
    IF v_name IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_webhook_rule_v1 requires name on create'
        USING ERRCODE = '23502';
    END IF;
    IF v_mapping_config_id IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_webhook_rule_v1 requires mapping_config_id on create'
        USING ERRCODE = '23502';
    END IF;
    IF v_domain_category IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_webhook_rule_v1 requires domain_category on create'
        USING ERRCODE = '23502';
    END IF;

    -- Tenant guard via webhook_source
    SELECT organization_id INTO v_target_org
      FROM public.webhook_sources
     WHERE id = v_webhook_source_id;
    IF v_target_org IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_webhook_rule_v1 webhook_source % not found', v_webhook_source_id
        USING ERRCODE = '23503';
    END IF;
    IF v_org_id IS NOT NULL
       AND v_target_org <> v_org_id
       AND NOT public.is_platform_user() THEN
      RAISE EXCEPTION 'ui_upsert_webhook_rule_v1 webhook_source % outside tenant scope', v_webhook_source_id
        USING ERRCODE = '42501';
    END IF;

    IF NOT v_references_visible THEN
      RAISE EXCEPTION 'ui_upsert_webhook_rule_v1 mapping_config_id or workflow_template_id not found'
        USING ERRCODE = '23503';
    END IF;

    INSERT INTO public.webhook_rules (
      webhook_source_id, event_type, name, priority,
      mapping_config_id, workflow_template_id, domain_category, enabled
    ) VALUES (
      v_webhook_source_id, v_event_type, v_name, COALESCE(v_priority, 100),
      v_mapping_config_id, v_workflow_template_id, v_domain_category, v_enabled
    )
    RETURNING id INTO v_resource_id;

    v_action := 'created';
  ELSE
    -- UPDATE path
    SELECT * INTO v_before FROM public.webhook_rules WHERE id = v_resource_id FOR UPDATE;
    IF v_before.id IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_webhook_rule_v1 webhook_rule % not found', v_resource_id
        USING ERRCODE = '23503';
    END IF;

    -- Resolve org via parent webhook_source
    SELECT organization_id INTO v_target_org
      FROM public.webhook_sources
     WHERE id = v_before.webhook_source_id;
    IF v_org_id IS NOT NULL
       AND v_target_org IS NOT NULL
       AND v_target_org <> v_org_id
       AND NOT public.is_platform_user() THEN
      RAISE EXCEPTION 'ui_upsert_webhook_rule_v1 webhook_rule % outside tenant scope', v_resource_id
        USING ERRCODE = '42501';
    END IF;

    IF NOT v_references_visible THEN
      RAISE EXCEPTION 'ui_upsert_webhook_rule_v1 mapping_config_id or workflow_template_id not found'
        USING ERRCODE = '23503';
    END IF;

    UPDATE public.webhook_rules
       SET event_type = COALESCE(v_event_type, event_type),
           name = COALESCE(v_name, name),
           priority = COALESCE(v_priority, priority),
           mapping_config_id = COALESCE(v_mapping_config_id, mapping_config_id),
           workflow_template_id = COALESCE(v_workflow_template_id, workflow_template_id),
           domain_category = COALESCE(v_domain_category, domain_category),
           enabled = CASE WHEN v_enabled_present THEN v_enabled ELSE enabled END
     WHERE id = v_resource_id;

    v_action := 'updated';
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, COALESCE(v_target_org, '00000000-0000-0000-0000-000000000000'::uuid),
    'webhooks.upsert_rule', 'webhook_rule', v_resource_id,
    'ui_upsert_webhook_rule_v1', v_action,
    jsonb_strip_nulls(jsonb_build_object(
      'webhook_source_id', v_webhook_source_id,
      'event_type', v_event_type,
      'name', v_name,
      'priority', v_priority,
      'enabled', CASE WHEN v_enabled_present THEN to_jsonb(v_enabled) ELSE NULL END
    )),
    'ui_upsert_webhook_rule_v1', v_correlation_id::uuid
  );

  IF v_target_org IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_target_org, 'webhook_rule.' || v_action, 'webhook_rule', v_resource_id,
      jsonb_strip_nulls(jsonb_build_object('event_type', v_event_type, 'name', v_name)),
      v_correlation_id::uuid, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'webhook_rule_id', v_resource_id,
    'action', v_action,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_upsert_webhook_rule_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ui_upsert_webhook_rule_v1(jsonb) TO anon, authenticated, service_role;

-- A start rule is as visible as its template: the template's own row policy answers the lookup. Service access keeps its
-- own policy.
ALTER POLICY workflow_template_start_policy_authenticated_select ON public.workflow_template_start_policy
USING (
  EXISTS (
    SELECT 1
      FROM public.workflow_templates wt
     WHERE wt.id = workflow_template_start_policy.workflow_template_id
  )
);

-- A run that names no organization is visible to platform accounts only. The rest of the policy is unchanged. Steps read
-- their run through this policy.
ALTER POLICY workflow_runs_isolation_policy ON public.workflow_runs
USING (
  (
    (context->>'organization_id')::uuid = (SELECT public.current_user_org_id())
    OR (context->>'organization_id' IS NULL AND (SELECT public.is_platform_user()))
  )
  AND (
    (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
    OR (
      context->>'trigger_source' IS DISTINCT FROM 'workflow_run_trigger'
      AND (
        (
          (SELECT public.current_user_scope_type()) = 'client'
          AND CASE
            WHEN COALESCE(context->>'client_id',
                CASE WHEN context->>'trigger_source' = 'domain_event' THEN context#>>'{payload,client_id}' END) IS NOT NULL
              THEN COALESCE(context->>'client_id', context#>>'{payload,client_id}')
                = (SELECT public.current_user_scope_id())::text
            ELSE COALESCE(context->>'sender_id',
                CASE WHEN context->>'trigger_source' = 'domain_event' THEN context#>>'{payload,sender_id}' END)
              IN (SELECT s.id::text FROM public.senders s WHERE s.client_id = (SELECT public.current_user_scope_id()))
          END
        )
        OR (
          (SELECT public.current_user_scope_type()) = 'sender'
          AND COALESCE(context->>'sender_id',
              CASE WHEN context->>'trigger_source' = 'domain_event' THEN context#>>'{payload,sender_id}' END)
            = (SELECT public.current_user_scope_id())::text
        )
      )
    )
  )
);

-- The trace runs with the owner's rights, so it repeats the run policy. ui_get_trace_v2 calls it.
CREATE OR REPLACE FUNCTION public.ui_get_trace_v1(p_correlation_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_org_id UUID := public.current_user_org_id();
  v_events JSONB := '[]'::jsonb;
  v_domain_events JSONB := '[]'::jsonb;
  v_workflow_runs JSONB := '[]'::jsonb;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'ui_get_trace_v1 requires authenticated user';
  END IF;
  IF p_correlation_id IS NULL THEN
    RAISE EXCEPTION 'ui_get_trace_v1 requires correlation_id';
  END IF;

  PERFORM public.assert_capability_v1('audit_log.read', v_scope_type, v_scope_id);

  SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY e.event_time DESC), '[]'::jsonb)
    INTO v_events
    FROM public.observability_events_v e
    WHERE e.correlation_id = p_correlation_id
      AND (
        public.is_platform_user()
        OR e.organization_id = v_org_id
      );

  SELECT COALESCE(jsonb_agg(to_jsonb(de) ORDER BY de.created_at DESC), '[]'::jsonb)
    INTO v_domain_events
    FROM public.domain_events de
    WHERE de.correlation_id = p_correlation_id
      AND (
        public.is_platform_user()
        OR de.organization_id = v_org_id
      );

  SELECT COALESCE(jsonb_agg(to_jsonb(wr) ORDER BY wr.created_at DESC), '[]'::jsonb)
    INTO v_workflow_runs
    FROM public.workflow_runs wr
    WHERE wr.triggered_by_request_id = p_correlation_id
      AND (
        v_scope_type = 'platform'
        OR (
          (wr.context->>'organization_id')::uuid = v_org_id
          AND (
            v_scope_type = 'tenant'
            OR (
              wr.context->>'trigger_source' IS DISTINCT FROM 'workflow_run_trigger'
              AND public.workflow_run_in_scope_v1(wr.context, NULL, NULL, v_org_id, v_scope_type, v_scope_id)
            )
          )
        )
      );

  RETURN jsonb_build_object(
    'correlation_id', p_correlation_id,
    'observability_events', v_events,
    'domain_events', v_domain_events,
    'workflow_runs', v_workflow_runs
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_get_trace_v1(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_get_trace_v1(uuid) TO authenticated, service_role;

-- The wrapper run of an outbound call put its organization, client and sender only inside job_context, so the run named
-- no organization.
CREATE OR REPLACE FUNCTION public.ensure_outbound_call_has_step()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_run_id UUID;
    v_step_id UUID;
    v_template_id CONSTANT UUID := '99990000-0000-0000-0000-000000350000';
    v_template_step_id CONSTANT UUID := '99990000-0000-0000-0000-000000350101';
    v_step_status TEXT;
    v_run_status TEXT;
    v_operation_started_at TIMESTAMPTZ;
    v_operation_completed_at TIMESTAMPTZ;
    v_duration_ms INT;
    v_now TIMESTAMPTZ := COALESCE(NEW.created_at, now());
    v_failure_reason TEXT;
    v_last_error JSONB;
    v_context JSONB := COALESCE(NEW.context, '{}'::jsonb);
BEGIN
    IF NEW.workflow_run_step_id IS NULL THEN
        v_step_status := CASE
            WHEN NEW.status = 'completed' THEN 'completed'
            WHEN NEW.status IN ('failed', 'permanently_failed') THEN 'failed'
            WHEN NEW.status = 'pending' THEN 'pending'
            ELSE 'in_progress'
        END;

        v_run_status := CASE
            WHEN v_step_status = 'completed' THEN 'completed'
            WHEN v_step_status = 'failed' THEN 'failed'
            WHEN v_step_status = 'pending' THEN 'pending'
            ELSE 'in_progress'
        END;

        v_operation_started_at := CASE
            WHEN v_step_status IN ('in_progress', 'completed', 'failed') THEN v_now
            ELSE NULL
        END;

        v_operation_completed_at := CASE
            WHEN v_step_status IN ('completed', 'failed') THEN COALESCE(NEW.completed_at, v_now)
            ELSE NULL
        END;

        IF v_operation_started_at IS NOT NULL AND v_operation_completed_at IS NOT NULL THEN
            v_duration_ms := GREATEST(
                0,
                (EXTRACT(EPOCH FROM (v_operation_completed_at - v_operation_started_at)) * 1000)::INT
            );
        ELSE
            v_duration_ms := NULL;
        END IF;

        v_failure_reason := CASE
            WHEN v_run_status = 'failed' THEN COALESCE(NEW.error_message, 'legacy_outbound_failure')
            ELSE NULL
        END;

        v_last_error := CASE
            WHEN v_run_status = 'failed' THEN jsonb_build_object(
                'error', COALESCE(NEW.error_message, 'legacy_outbound_failure'),
                'status', NEW.status
            )
            ELSE NULL
        END;

        v_context := jsonb_strip_nulls(
            jsonb_build_object(
                'legacy_auto_attach', TRUE,
                'outbound_call_id', NEW.id,
                'call_type', NEW.call_type,
                'organization_id', v_context->>'organization_id',
                'client_id', v_context->>'client_id',
                'sender_id', v_context->>'sender_id',
                'job_context', v_context
            )
        );

        v_run_id := gen_random_uuid();
        v_step_id := gen_random_uuid();

        PERFORM set_config('app.workflow_run_id', v_run_id::text, true);
        PERFORM set_config('app.workflow_run_step_id', v_step_id::text, true);

        INSERT INTO public.workflow_runs (
            id,
            workflow_template_id,
            workflow_template_version,
            entry_point,
            workflow_status,
            current_step_id,
            context,
            metadata,
            created_at,
            started_at,
            updated_at,
            completed_at,
            failure_reason,
            last_error
        )
        VALUES (
            v_run_id,
            v_template_id,
            1,
            'legacy_bridge',
            v_run_status,
            CASE WHEN v_run_status = 'completed' THEN NULL ELSE v_template_step_id END,
            v_context,
            jsonb_build_object('legacy_auto_attach', TRUE),
            v_now,
            v_operation_started_at,
            v_now,
            CASE WHEN v_run_status IN ('completed', 'failed') THEN v_operation_completed_at ELSE NULL END,
            v_failure_reason,
            v_last_error
        );

        INSERT INTO public.workflow_run_steps (
            id,
            workflow_run_id,
            workflow_template_step_id,
            sequence_order,
            step_status,
            operation_name,
            max_retries,
            metadata,
            handler_key,
            handler_version,
            operation_result,
            operation_started_at,
            operation_completed_at,
            duration_ms,
            last_error,
            retry_attempt,
            enqueued_at,
            created_at,
            updated_at
        )
        VALUES (
            v_step_id,
            v_run_id,
            v_template_step_id,
            1,
            v_step_status,
            'legacy_outbound_job',
            GREATEST(NEW.max_retries, 1),
            jsonb_strip_nulls(jsonb_build_object(
                'legacy_auto_attach', TRUE,
                'original_status', NEW.status
            )),
            'outbound_http',
            'v1',
            jsonb_strip_nulls(jsonb_build_object(
                'outbound_call_id', NEW.id,
                'status', NEW.status,
                'response_status_code', NEW.response_status_code
            )),
            v_operation_started_at,
            v_operation_completed_at,
            v_duration_ms,
            CASE WHEN v_step_status = 'failed' THEN COALESCE(NEW.error_message, 'legacy_outbound_failure') ELSE NULL END,
            GREATEST(NEW.retry_count, 1),
            v_now,
            v_now,
            v_now
        );

        NEW.workflow_run_step_id := v_step_id;
    END IF;

    IF NEW.workflow_run_step_id IS NULL THEN
        RAISE EXCEPTION 'workflow_run_step_id is required for outbound_calls inserts/updates';
    END IF;

    RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.ensure_outbound_call_has_step() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ensure_outbound_call_has_step() TO anon, authenticated, service_role;

-- A plugin uses shared templates or templates of its own organization.
CREATE OR REPLACE FUNCTION public.integration_plugin_validate_v1(p_plugin_version_id uuid, p_preview_payload jsonb DEFAULT '{}'::jsonb, p_allow_external_side_effects boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_version public.integration_plugin_versions%ROWTYPE;
  v_plugin public.integration_plugins%ROWTYPE;
  v_policy JSONB;
  v_security_policy JSONB;
  v_egress_policy JSONB;
  v_enforce_https_only BOOLEAN := TRUE;
  v_http_allowed_hosts TEXT[] := ARRAY[]::TEXT[];
  v_url_host TEXT;
  v_allowed_http_host TEXT;
  v_allowed_http BOOLEAN;
  v_allowed_auth_modes TEXT[] := ARRAY[]::TEXT[];
  v_template_name TEXT;
  v_errors TEXT[] := ARRAY[]::TEXT[];
  v_warnings TEXT[] := ARRAY[]::TEXT[];
  v_route JSONB;
  v_webhook JSONB;
  v_ops JSONB;
  v_op JSONB;
  v_auth_mode TEXT;
  v_idx INT := 0;
  v_run_id UUID;
  v_ok BOOLEAN;
BEGIN
  IF p_plugin_version_id IS NULL THEN
    RAISE EXCEPTION 'integration_plugin_validate_v1 requires plugin_version_id';
  END IF;

  SELECT * INTO v_version
  FROM public.integration_plugin_versions
  WHERE id = p_plugin_version_id
  LIMIT 1;

  IF v_version.id IS NULL THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.test' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_plugin
  FROM public.integration_plugins
  WHERE id = v_version.plugin_id
  LIMIT 1;

  IF v_plugin.id IS NULL THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.test' USING ERRCODE = '42501';
  END IF;

  IF public.request_role_is_service_v1() IS NOT TRUE
     AND public.is_platform_user() IS NOT TRUE
     AND public.current_user_org_id() IS DISTINCT FROM v_plugin.organization_id THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.test' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('integration_plugins.test', 'tenant', v_plugin.organization_id);

  v_policy := public.integration_plugin_resolve_policy_v1('integration_plugin_policy', v_plugin.organization_id);
  v_security_policy := public.integration_plugin_resolve_policy_v1('integration_plugin_security_policy', v_plugin.organization_id);
  v_egress_policy := public.integration_plugin_resolve_policy_v1('integration_plugin_egress_policy', v_plugin.organization_id);
  v_enforce_https_only := COALESCE((v_egress_policy->>'enforce_https_only')::BOOLEAN, TRUE);

  SELECT COALESCE(array_agg(lower(host_value)), ARRAY[]::TEXT[])
    INTO v_http_allowed_hosts
    FROM jsonb_array_elements_text(COALESCE(v_egress_policy->'http_allowed_hosts', '[]'::jsonb)) AS host_value;

  SELECT COALESCE(array_agg(mode_value), ARRAY[]::TEXT[])
    INTO v_allowed_auth_modes
    FROM jsonb_array_elements_text(COALESCE(v_policy #> '{auth,allowed_modes}', '[]'::jsonb)) AS mode_value;

  v_template_name := public.integration_plugin_resolve_template_name_v1(COALESCE(v_version.workflow_binding, '{}'::jsonb));

  -- A binding by id must not resolve to the name of another organization's template.
  IF NULLIF(v_version.workflow_binding->>'template_name', '') IS NULL
     AND NOT EXISTS (
       SELECT 1
         FROM public.workflow_templates wt
        WHERE wt.id::text = lower(v_version.workflow_binding->>'template_id')
          AND (
            wt.scope_type = public.get_root_scope_type_key_v1()
            OR public.integration_plugin_scope_belongs_org_v1(wt.scope_type, wt.scope_id, v_plugin.organization_id)
          )
     ) THEN
    v_template_name := NULL;
  END IF;
  IF v_template_name IS NULL THEN
    v_errors := array_append(v_errors, 'workflow_binding requires template_name or valid template_id');
  END IF;

  IF v_template_name IS NOT NULL AND NOT EXISTS (
    SELECT 1
      FROM public.workflow_templates wt
     WHERE wt.name = v_template_name
       AND wt.status = 'active'
       AND (
         wt.scope_type = public.get_root_scope_type_key_v1()
         OR public.integration_plugin_scope_belongs_org_v1(wt.scope_type, wt.scope_id, v_plugin.organization_id)
       )
  ) THEN
    v_errors := array_append(v_errors, format('workflow template %s is not active or missing', v_template_name));
  END IF;

  IF lower(v_plugin.plugin_kind) = 'api' THEN
    v_route := COALESCE(v_version.inbound_config->'route', '{}'::jsonb);

    IF NULLIF(COALESCE(v_route->>'method', ''), '') IS NULL THEN
      v_errors := array_append(v_errors, 'api inbound_config.route.method is required');
    END IF;

    IF NULLIF(COALESCE(v_route->>'path_template', ''), '') IS NULL THEN
      v_errors := array_append(v_errors, 'api inbound_config.route.path_template is required');
    END IF;
  ELSIF lower(v_plugin.plugin_kind) = 'webhook' THEN
    v_webhook := COALESCE(v_version.inbound_config->'webhook', '{}'::jsonb);

    IF NULLIF(COALESCE(v_webhook->>'source_identifier', ''), '') IS NULL
       AND NULLIF(COALESCE(v_webhook->>'name', ''), '') IS NULL THEN
      v_warnings := array_append(v_warnings, 'webhook source identifier/name not provided; activation will generate one');
    END IF;
  ELSE
    v_errors := array_append(v_errors, format('unsupported plugin_kind=%s', v_plugin.plugin_kind));
  END IF;

  IF jsonb_typeof(COALESCE(v_version.outbound_operations, '[]'::jsonb)) <> 'array' THEN
    v_errors := array_append(v_errors, 'outbound_operations must be an array');
  ELSE
    v_ops := COALESCE(v_version.outbound_operations, '[]'::jsonb);

    FOR v_op IN
      SELECT value
      FROM jsonb_array_elements(v_ops)
    LOOP
      v_idx := v_idx + 1;

      IF jsonb_typeof(v_op) <> 'object' THEN
        v_errors := array_append(v_errors, format('outbound_operations[%s] must be an object', v_idx));
        CONTINUE;
      END IF;

      IF NULLIF(COALESCE(v_op->>'operation_name', ''), '') IS NULL THEN
        v_errors := array_append(v_errors, format('outbound_operations[%s].operation_name is required', v_idx));
      END IF;

      IF NULLIF(COALESCE(v_op->>'method', ''), '') IS NULL THEN
        v_errors := array_append(v_errors, format('outbound_operations[%s].method is required', v_idx));
      END IF;

      IF NULLIF(COALESCE(v_op->>'url_template', ''), '') IS NULL THEN
        v_errors := array_append(v_errors, format('outbound_operations[%s].url_template is required', v_idx));
      END IF;

      IF NULLIF(COALESCE(v_op->>'url_template', ''), '') IS NOT NULL
         AND lower(v_op->>'url_template') !~ '^https://'
      THEN
        v_url_host := lower(COALESCE(substring(v_op->>'url_template' FROM '^https?://([^/:]+)'), ''));
        v_allowed_http := FALSE;
        FOREACH v_allowed_http_host IN ARRAY v_http_allowed_hosts
        LOOP
          IF v_allowed_http_host = v_url_host THEN
            v_allowed_http := TRUE;
            EXIT;
          END IF;
        END LOOP;

        IF v_enforce_https_only IS TRUE AND v_allowed_http IS FALSE THEN
          v_errors := array_append(
            v_errors,
            format('outbound_operations[%s].url_template must use https:// or an integration_plugin_egress_policy.http_allowed_hosts entry', v_idx)
          );
        END IF;
      END IF;

      v_auth_mode := NULLIF(COALESCE(v_op #>> '{auth,mode}', ''), '');
      IF v_auth_mode IS NOT NULL AND array_length(v_allowed_auth_modes, 1) IS NOT NULL THEN
        IF NOT EXISTS (
          SELECT 1
          FROM unnest(v_allowed_auth_modes) AS value
          WHERE lower(value) = lower(v_auth_mode)
        ) THEN
          v_errors := array_append(v_errors, format('outbound_operations[%s].auth.mode=%s is not allowed by policy', v_idx, v_auth_mode));
        END IF;
      END IF;
    END LOOP;
  END IF;

  IF p_allow_external_side_effects AND COALESCE((v_security_policy #>> '{preview,allow_external_side_effects}')::BOOLEAN, FALSE) = FALSE THEN
    v_errors := array_append(v_errors, 'preview side effects are blocked by integration_plugin_security_policy.preview.allow_external_side_effects=false');
  END IF;

  v_ok := COALESCE(array_length(v_errors, 1), 0) = 0;

  INSERT INTO public.integration_plugin_validation_runs (
    plugin_version_id,
    organization_id,
    run_type,
    status,
    sandbox_mode,
    request_payload,
    result_payload,
    executed_by,
    evidence_hash,
    completed_at,
    error_message
  )
  VALUES (
    v_version.id,
    v_plugin.organization_id,
    'validate',
    CASE WHEN v_ok THEN 'succeeded' ELSE 'failed' END,
    NOT p_allow_external_side_effects,
    jsonb_build_object(
      'preview_payload', COALESCE(p_preview_payload, '{}'::jsonb),
      'allow_external_side_effects', p_allow_external_side_effects
    ),
    jsonb_build_object(
      'ok', v_ok,
      'errors', to_jsonb(COALESCE(v_errors, ARRAY[]::TEXT[])),
      'warnings', to_jsonb(COALESCE(v_warnings, ARRAY[]::TEXT[])),
      'workflow_template_name', v_template_name
    ),
    auth.uid(),
    public.integration_plugin_hash_payload_v1(
      jsonb_build_object(
        'plugin_version_id', v_version.id,
        'errors', to_jsonb(COALESCE(v_errors, ARRAY[]::TEXT[])),
        'warnings', to_jsonb(COALESCE(v_warnings, ARRAY[]::TEXT[]))
      )
    ),
    now(),
    CASE WHEN v_ok THEN NULL ELSE array_to_string(v_errors, '; ') END
  )
  RETURNING id INTO v_run_id;

  UPDATE public.integration_plugin_versions
     SET validation_summary = jsonb_build_object(
           'ok', v_ok,
           'errors', to_jsonb(COALESCE(v_errors, ARRAY[]::TEXT[])),
           'warnings', to_jsonb(COALESCE(v_warnings, ARRAY[]::TEXT[])),
           'validated_at', now(),
           'validation_run_id', v_run_id
         ),
         updated_by = auth.uid(),
         updated_at = now()
   WHERE id = v_version.id;

  RETURN jsonb_build_object(
    'ok', v_ok,
    'plugin_id', v_plugin.id,
    'plugin_version_id', v_version.id,
    'validation_run_id', v_run_id,
    'errors', to_jsonb(COALESCE(v_errors, ARRAY[]::TEXT[])),
    'warnings', to_jsonb(COALESCE(v_warnings, ARRAY[]::TEXT[])),
    'workflow_template_name', v_template_name
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.integration_plugin_validate_v1(uuid,jsonb,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.integration_plugin_validate_v1(uuid,jsonb,boolean) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.integration_plugin_activate_v1(p_plugin_version_id uuid, p_scope_type text DEFAULT 'tenant'::text, p_scope_id uuid DEFAULT NULL::uuid, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_version public.integration_plugin_versions%ROWTYPE;
  v_plugin public.integration_plugins%ROWTYPE;
  v_scope_type TEXT := lower(COALESCE(NULLIF(btrim(p_scope_type), ''), 'tenant'));
  v_scope_id UUID := p_scope_id;
  v_previous_active_version_id UUID;
  v_existing_scope_bindings INT := 0;
  v_activation_result JSONB;
  v_artifact_hash TEXT;
  v_workflow_template_name TEXT;
  v_source_id UUID;
  v_source_identifier TEXT;
  v_issued_token TEXT := NULL;
  v_route_id UUID;
  v_pack_id UUID;
  v_provider_id UUID;
BEGIN
  IF p_plugin_version_id IS NULL THEN
    RAISE EXCEPTION 'integration_plugin_activate_v1 requires plugin_version_id';
  END IF;

  SELECT * INTO v_version
  FROM public.integration_plugin_versions
  WHERE id = p_plugin_version_id
  LIMIT 1;

  IF v_version.id IS NULL THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.activate' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_plugin
  FROM public.integration_plugins
  WHERE id = v_version.plugin_id
  LIMIT 1;

  IF v_plugin.id IS NULL THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.activate' USING ERRCODE = '42501';
  END IF;

  IF public.request_role_is_service_v1() IS NOT TRUE
     AND public.is_platform_user() IS NOT TRUE
     AND public.current_user_org_id() IS DISTINCT FROM v_plugin.organization_id THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.activate' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('integration_plugins.activate', 'tenant', v_plugin.organization_id);

  IF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  IF v_scope_id IS NULL AND v_scope_type = 'tenant' THEN
    v_scope_id := v_plugin.organization_id;
  END IF;

  IF NOT public.integration_plugin_scope_belongs_org_v1(v_scope_type, v_scope_id, v_plugin.organization_id) THEN
    RAISE EXCEPTION 'integration_plugin_activate_v1 invalid scope %/% for organization %', v_scope_type, v_scope_id, v_plugin.organization_id;
  END IF;

  IF v_version.status NOT IN ('approved', 'active') THEN
    RAISE EXCEPTION 'integration_plugin_activate_v1 requires approved|active status (current=%)', v_version.status;
  END IF;

  v_workflow_template_name := public.integration_plugin_resolve_template_name_v1(COALESCE(v_version.workflow_binding, '{}'::jsonb));

  -- A binding by id must not resolve to the name of another organization's template.
  IF NULLIF(v_version.workflow_binding->>'template_name', '') IS NULL
     AND NOT EXISTS (
       SELECT 1
         FROM public.workflow_templates wt
        WHERE wt.id::text = lower(v_version.workflow_binding->>'template_id')
          AND (
            wt.scope_type = public.get_root_scope_type_key_v1()
            OR public.integration_plugin_scope_belongs_org_v1(wt.scope_type, wt.scope_id, v_plugin.organization_id)
          )
     ) THEN
    v_workflow_template_name := NULL;
  END IF;
  IF v_workflow_template_name IS NULL THEN
    RAISE EXCEPTION 'integration_plugin_activate_v1 requires valid workflow binding before activation';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.workflow_templates wt
    WHERE wt.name = v_workflow_template_name
      AND wt.status = 'active'
      AND (
        wt.scope_type = public.get_root_scope_type_key_v1()
        OR public.integration_plugin_scope_belongs_org_v1(wt.scope_type, wt.scope_id, v_plugin.organization_id)
      )
  ) THEN
    RAISE EXCEPTION 'integration_plugin_activate_v1 workflow template % missing/inactive', v_workflow_template_name;
  END IF;

  v_previous_active_version_id := v_plugin.active_version_id;
  IF v_previous_active_version_id IS NOT NULL AND v_previous_active_version_id <> v_version.id THEN
    PERFORM public.integration_plugin_set_binding_runtime_enabled_v1(v_previous_active_version_id, FALSE, NULL, NULL);

    UPDATE public.integration_plugin_versions
    SET status = 'approved',
        updated_by = auth.uid(),
        updated_at = now()
    WHERE id = v_previous_active_version_id
      AND status = 'active';
  END IF;

  SELECT count(*)
    INTO v_existing_scope_bindings
    FROM public.integration_plugin_bindings b
   WHERE b.plugin_version_id = v_version.id
     AND lower(b.scope_type) = v_scope_type
     AND b.scope_id IS NOT DISTINCT FROM v_scope_id;

  IF v_existing_scope_bindings > 0 THEN
    PERFORM public.integration_plugin_set_binding_runtime_enabled_v1(v_version.id, TRUE, v_scope_type, v_scope_id);

    SELECT b.runtime_resource_id
      INTO v_source_id
      FROM public.integration_plugin_bindings b
     WHERE b.plugin_version_id = v_version.id
       AND lower(b.scope_type) = v_scope_type
       AND b.scope_id IS NOT DISTINCT FROM v_scope_id
       AND b.binding_type = 'webhook_source'
       AND b.runtime_resource_type = 'webhook_sources'
     ORDER BY b.created_at DESC
     LIMIT 1;

    IF v_source_id IS NOT NULL THEN
      SELECT ws.source_identifier
        INTO v_source_identifier
        FROM public.webhook_sources ws
       WHERE ws.id = v_source_id
       LIMIT 1;

      PERFORM public.repair_integration_plugin_webhook_policy_v1(v_source_id, v_version.id);
    END IF;

    SELECT b.runtime_resource_id
      INTO v_route_id
      FROM public.integration_plugin_bindings b
     WHERE b.plugin_version_id = v_version.id
       AND lower(b.scope_type) = v_scope_type
       AND b.scope_id IS NOT DISTINCT FROM v_scope_id
       AND b.binding_type = 'api_route'
       AND b.runtime_resource_type = 'api_routes'
     ORDER BY b.created_at DESC
     LIMIT 1;

    IF v_route_id IS NOT NULL THEN
      SELECT r.pack_id
        INTO v_pack_id
        FROM public.api_routes r
       WHERE r.id = v_route_id
       LIMIT 1;
    END IF;

    SELECT b.runtime_resource_id
      INTO v_provider_id
      FROM public.integration_plugin_bindings b
     WHERE b.plugin_version_id = v_version.id
       AND lower(b.scope_type) = v_scope_type
       AND b.scope_id IS NOT DISTINCT FROM v_scope_id
       AND b.binding_type = 'provider'
       AND b.runtime_resource_type = 'providers'
     ORDER BY b.created_at DESC
     LIMIT 1;

    v_artifact_hash := COALESCE(
      v_version.artifact_hash,
      public.integration_plugin_hash_payload_v1(
        jsonb_build_object(
          'plugin_id', v_plugin.id,
          'plugin_version_id', v_version.id,
          'scope_type', v_scope_type,
          'scope_id', v_scope_id,
          'reactivated_existing_bindings', TRUE
        )
      )
    );

    UPDATE public.integration_plugin_versions
    SET status = 'active',
        activated_at = COALESCE(activated_at, now()),
        activated_by = COALESCE(activated_by, auth.uid()),
        artifact_hash = v_artifact_hash,
        updated_by = auth.uid(),
        updated_at = now()
    WHERE id = v_version.id;

    UPDATE public.integration_plugins
    SET status = 'active',
        active_version_id = v_version.id,
        updated_by = auth.uid(),
        updated_at = now()
    WHERE id = v_plugin.id;

    INSERT INTO public.integration_plugin_approval_events (
      plugin_version_id,
      organization_id,
      action,
      actor_user_id,
      reason,
      diff_hash,
      artifact_hash,
      payload
    )
    VALUES (
      v_version.id,
      v_plugin.organization_id,
      'activated',
      auth.uid(),
      NULLIF(btrim(COALESCE(p_reason, '')), ''),
      public.integration_plugin_hash_payload_v1(
        jsonb_build_object(
          'normalized_contract', v_version.normalized_contract,
          'inbound_config', v_version.inbound_config,
          'mapping_config', v_version.mapping_config,
          'workflow_binding', v_version.workflow_binding,
          'outbound_operations', v_version.outbound_operations
        )
      ),
      v_artifact_hash,
      jsonb_build_object(
        'scope_type', v_scope_type,
        'scope_id', v_scope_id,
        'reactivated_existing_bindings', TRUE,
        'webhook_source_id', v_source_id,
        'webhook_source_identifier', v_source_identifier,
        'api_route_id', v_route_id,
        'api_route_pack_id', v_pack_id,
        'provider_id', v_provider_id
      )
    );

    RETURN jsonb_build_object(
      'ok', TRUE,
      'plugin_id', v_plugin.id,
      'plugin_version_id', v_version.id,
      'status', 'active',
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'reactivated_existing_bindings', TRUE,
      'webhook_source_id', v_source_id,
      'webhook_source_identifier', v_source_identifier,
      'issued_token', v_issued_token,
      'api_route_id', v_route_id,
      'api_route_pack_id', v_pack_id,
      'provider_id', v_provider_id,
      'artifact_hash', v_artifact_hash
    );
  END IF;

  IF v_version.status = 'active' THEN
    UPDATE public.integration_plugin_versions
    SET status = 'approved',
        updated_by = auth.uid(),
        updated_at = now()
    WHERE id = v_version.id;
  END IF;

  SELECT public.integration_plugin_activate_core_v1(
    p_plugin_version_id := v_version.id,
    p_scope_type := v_scope_type,
    p_scope_id := v_scope_id,
    p_reason := p_reason
  )
  INTO v_activation_result;

  v_source_id := NULLIF(v_activation_result->>'webhook_source_id', '')::UUID;
  IF v_source_id IS NOT NULL THEN
    PERFORM public.repair_integration_plugin_webhook_policy_v1(v_source_id, v_version.id);
  END IF;

  RETURN COALESCE(v_activation_result, '{}'::jsonb) || jsonb_build_object(
    'reactivated_existing_bindings', FALSE
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.integration_plugin_activate_v1(uuid,text,uuid,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.integration_plugin_activate_v1(uuid,text,uuid,text) TO authenticated, service_role;

-- Same rule where the template id is stored. A template name is unique across all tenants, so one name never has two
-- candidates and no order between scopes is needed.
CREATE OR REPLACE FUNCTION public.integration_plugin_activate_core_v1(p_plugin_version_id uuid, p_scope_type text DEFAULT 'tenant'::text, p_scope_id uuid DEFAULT NULL::uuid, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_version public.integration_plugin_versions%ROWTYPE;
  v_plugin public.integration_plugins%ROWTYPE;
  v_scope_type TEXT := lower(COALESCE(NULLIF(btrim(p_scope_type), ''), 'tenant'));
  v_scope_id UUID := p_scope_id;
  v_workflow_template_name TEXT;
  v_workflow_template_id UUID;

  v_source_mapping_id UUID;
  v_source_id UUID;
  v_source_identifier TEXT;
  v_source_name TEXT;
  v_source_token TEXT;
  v_source_suffix INT := 1;
  v_source_sender_id UUID := NULL;
  v_source_client_id UUID := NULL;
  v_source_binding_metadata JSONB := '{}'::jsonb;

  v_provider_id UUID := NULL;
  v_provider_base_url TEXT := NULL;
  v_pack_id UUID := NULL;
  v_route_id UUID := NULL;
  v_pack_name TEXT;
  v_pack_suffix INT := 1;

  v_route_policy JSONB;
  v_method TEXT;
  v_path_template TEXT;
  v_upstream_method TEXT;
  v_upstream_path_template TEXT;

  v_binding_payload JSONB;
  v_webhook_policy JSONB;
  v_artifact_hash TEXT;

  v_op JSONB;
  v_op_name TEXT;
  v_op_method TEXT;
  v_op_url TEXT;
  v_op_headers JSONB;
  v_op_body JSONB;
  v_op_mappings JSONB;
  v_op_timeout INT;
  v_op_mapping_id UUID;
  v_op_template_id UUID;
BEGIN
  IF p_plugin_version_id IS NULL THEN
    RAISE EXCEPTION 'integration_plugin_activate_core_v1 requires plugin_version_id';
  END IF;

  SELECT * INTO v_version
  FROM public.integration_plugin_versions
  WHERE id = p_plugin_version_id
  LIMIT 1;

  IF v_version.id IS NULL THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.activate' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_plugin
  FROM public.integration_plugins
  WHERE id = v_version.plugin_id
  LIMIT 1;

  IF v_plugin.id IS NULL THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.activate' USING ERRCODE = '42501';
  END IF;

  IF public.request_role_is_service_v1() IS NOT TRUE
     AND public.is_platform_user() IS NOT TRUE
     AND public.current_user_org_id() IS DISTINCT FROM v_plugin.organization_id THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.activate' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('integration_plugins.activate', 'tenant', v_plugin.organization_id);

  IF v_version.status = 'active' AND v_plugin.active_version_id = v_version.id THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'already_active', TRUE,
      'plugin_id', v_plugin.id,
      'plugin_version_id', v_version.id
    );
  END IF;

  IF v_version.status <> 'approved' THEN
    RAISE EXCEPTION 'integration_plugin_activate_core_v1 requires approved status (current=%)', v_version.status;
  END IF;

  IF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  IF v_scope_id IS NULL AND v_scope_type = 'tenant' THEN
    v_scope_id := v_plugin.organization_id;
  END IF;

  IF NOT public.integration_plugin_scope_belongs_org_v1(v_scope_type, v_scope_id, v_plugin.organization_id) THEN
    RAISE EXCEPTION 'integration_plugin_activate_core_v1 invalid scope %/% for organization %', v_scope_type, v_scope_id, v_plugin.organization_id;
  END IF;

  v_workflow_template_name := public.integration_plugin_resolve_template_name_v1(COALESCE(v_version.workflow_binding, '{}'::jsonb));

  IF v_workflow_template_name IS NULL THEN
    RAISE EXCEPTION 'integration_plugin_activate_core_v1 requires valid workflow binding before activation';
  END IF;

  SELECT wt.id
    INTO v_workflow_template_id
    FROM public.workflow_templates wt
   WHERE wt.name = v_workflow_template_name
     AND wt.status = 'active'
     AND (
       wt.scope_type = public.get_root_scope_type_key_v1()
       OR public.integration_plugin_scope_belongs_org_v1(wt.scope_type, wt.scope_id, v_plugin.organization_id)
     )
   ORDER BY wt.updated_at DESC
   LIMIT 1;

  IF v_workflow_template_id IS NULL THEN
    RAISE EXCEPTION 'integration_plugin_activate_core_v1 workflow template % missing/inactive', v_workflow_template_name;
  END IF;

  v_source_sender_id := public.integration_plugin_resolve_activation_sender_v1(v_version.id, v_scope_type, v_scope_id);
  IF v_source_sender_id IS NOT NULL THEN
    SELECT s.client_id
      INTO v_source_client_id
      FROM public.senders s
     WHERE s.id = v_source_sender_id
     LIMIT 1;
    v_source_binding_metadata := jsonb_strip_nulls(jsonb_build_object(
      'source_sender_id', v_source_sender_id,
      'source_client_id', v_source_client_id,
      'source_binding_source', 'integration_plugin_policy'
    ));
  END IF;

  INSERT INTO public.mapping_configs (
    mapping_type,
    mapping_key,
    mapping_config,
    mapping_version,
    notes,
    organization_id,
    managed_by,
    managed_metadata
  )
  VALUES (
    'webhook_inbound',
    format('integration_plugin:%s:source:%s:%s', v_version.id, v_scope_type, v_scope_id),
    public.integration_plugin_source_mapping_config_v1(
      v_plugin.plugin_kind,
      COALESCE(v_version.workflow_binding, '{}'::jsonb),
      COALESCE(v_version.mapping_config, '{}'::jsonb)
    ),
    1,
    'integration plugin source mapping',
    v_plugin.organization_id,
    'integration_plugin',
    jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id) || v_source_binding_metadata
  )
  ON CONFLICT (mapping_type, mapping_key)
  DO UPDATE SET
    mapping_config = EXCLUDED.mapping_config,
    organization_id = EXCLUDED.organization_id,
    managed_by = EXCLUDED.managed_by,
    managed_metadata = EXCLUDED.managed_metadata,
    updated_at = now()
  WHERE mapping_configs.organization_id = v_plugin.organization_id
    AND mapping_configs.managed_by = 'integration_plugin'
    AND mapping_configs.managed_metadata->>'plugin_id' = v_plugin.id::text
    AND mapping_configs.managed_metadata->>'plugin_version_id' = v_version.id::text
  RETURNING id INTO v_source_mapping_id;
  IF v_source_mapping_id IS NULL THEN
    RAISE EXCEPTION 'Integration plugin source mapping is not owned by this version' USING ERRCODE = '23514';
  END IF;

  v_source_identifier := format(
    'ip-%s-%s',
    left(replace(v_plugin.id::text, '-', ''), 10),
    left(replace(v_version.id::text, '-', ''), 10)
  );

  WHILE EXISTS (SELECT 1 FROM public.webhook_sources ws WHERE ws.source_identifier = v_source_identifier) LOOP
    v_source_suffix := v_source_suffix + 1;
    v_source_identifier := format(
      'ip-%s-%s-%s',
      left(replace(v_plugin.id::text, '-', ''), 8),
      left(replace(v_version.id::text, '-', ''), 8),
      v_source_suffix
    );
  END LOOP;

  v_source_name := format('%s integration source', v_plugin.name);
  v_source_token := 'ipt_' || replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');

  INSERT INTO public.webhook_sources (
    organization_id,
    source_identifier,
    name,
    provider_type,
    auth_token,
    mapping_config_id,
    sender_id,
    enabled,
    managed_by,
    managed_metadata
  )
  VALUES (
      v_plugin.organization_id,
      v_source_identifier,
      left(v_source_name, 200),
      'generic',
      v_source_token,
      v_source_mapping_id,
      v_source_sender_id,
    TRUE,
    'integration_plugin',
    jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id) || v_source_binding_metadata
  )
  RETURNING id INTO v_source_id;

  v_binding_payload := jsonb_strip_nulls(jsonb_build_object(
    'source_identifier', v_source_identifier,
    'issued_token', v_source_token,
    'source_sender_id', v_source_sender_id,
    'source_client_id', v_source_client_id
  ));

  INSERT INTO public.integration_plugin_bindings (
    plugin_version_id,
    organization_id,
    scope_type,
    scope_id,
    binding_type,
    runtime_resource_type,
    runtime_resource_id,
    enabled,
    activation_payload,
    metadata,
    created_by
  )
  VALUES (
    v_version.id,
    v_plugin.organization_id,
    v_scope_type,
    v_scope_id,
    'webhook_source',
    'webhook_sources',
    v_source_id,
    TRUE,
    v_binding_payload,
    jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id),
    auth.uid()
  );

  v_provider_base_url := public.integration_plugin_activation_provider_base_url_v1(v_version.id);

  IF lower(v_plugin.plugin_kind) = 'webhook' THEN
    v_webhook_policy := jsonb_build_object(
      'version', 1,
      'ack', jsonb_build_object(
        'mode', 'accepted_async',
        'status_code', 202,
        'default_headers', jsonb_build_object('content-type', 'application/json')
      ),
      'workflow', jsonb_strip_nulls(jsonb_build_object(
        'template_id', v_workflow_template_id,
        'template_name', v_workflow_template_name,
        'intent', COALESCE(NULLIF(btrim(v_version.workflow_binding->>'intent'), ''), 'integration_plugin'),
        'templates_by_intent',
          CASE
            WHEN NULLIF(btrim(v_version.workflow_binding->>'intent'), '') IS NULL THEN NULL
            ELSE jsonb_build_object(
              NULLIF(btrim(v_version.workflow_binding->>'intent'), ''),
              jsonb_build_object(
                'template_id', v_workflow_template_id::text,
                'template_name', v_workflow_template_name
              )
            )
          END,
        'notes', format('plugin_id=%s plugin_version_id=%s', v_plugin.id, v_version.id)
      ))
    );

    PERFORM public.upsert_webhook_ingest_policy('source', v_source_id, v_webhook_policy);
  ELSE
    INSERT INTO public.providers (
      organization_id,
      name,
      provider_type,
      enabled,
      priority_rank,
      health_status,
      metadata
    )
    VALUES (
      v_plugin.organization_id,
      format('integration_plugin_%s_v%s', v_plugin.plugin_key, v_version.version_no),
      'webhook',
      TRUE,
      100,
      'healthy',
      jsonb_strip_nulls(jsonb_build_object(
        'managed_by', 'integration_plugin',
        'plugin_id', v_plugin.id,
        'plugin_version_id', v_version.id,
        'base_url', v_provider_base_url
      ))
    )
    ON CONFLICT (organization_id, name) DO NOTHING;

    SELECT p.id INTO v_provider_id
    FROM public.providers p
    WHERE p.organization_id = v_plugin.organization_id
      AND p.name = format('integration_plugin_%s_v%s', v_plugin.plugin_key, v_version.version_no)
      AND p.provider_type = 'webhook'
      AND p.metadata->>'managed_by' = 'integration_plugin'
      AND p.metadata->>'plugin_id' = v_plugin.id::text
      AND p.metadata->>'plugin_version_id' = v_version.id::text
    LIMIT 1;
    IF v_provider_id IS NULL THEN
      RAISE EXCEPTION 'Integration plugin provider is not owned by this version' USING ERRCODE = '23514';
    END IF;

    v_pack_name := format(
      'ip-%s-v%s-%s',
      v_plugin.plugin_key,
      v_version.version_no,
      left(replace(v_scope_id::text, '-', ''), 8)
    );

    WHILE EXISTS (SELECT 1 FROM public.api_route_packs p WHERE p.name = v_pack_name) LOOP
      v_pack_suffix := v_pack_suffix + 1;
      v_pack_name := left(
        format('ip-%s-v%s-%s-%s', v_plugin.plugin_key, v_version.version_no, left(replace(v_scope_id::text, '-', ''), 6), v_pack_suffix),
        120
      );
    END LOOP;

    INSERT INTO public.api_route_packs (
      name,
      description,
      enabled,
      scope_type,
      scope_id,
      managed_by,
      managed_metadata
    )
    VALUES (
      v_pack_name,
      format('Integration plugin pack: %s (version %s)', v_plugin.name, v_version.version_no),
      TRUE,
      v_scope_type,
      v_scope_id,
      'integration_plugin',
      jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id) || v_source_binding_metadata
    )
    RETURNING id INTO v_pack_id;

    v_method := upper(COALESCE(NULLIF(v_version.inbound_config #>> '{route,method}', ''), 'POST'));
    v_path_template := COALESCE(
      NULLIF(v_version.inbound_config #>> '{route,path_template}', ''),
      format('/plugins/%s', v_plugin.plugin_key)
    );
    v_upstream_method := upper(COALESCE(NULLIF(v_version.inbound_config #>> '{route,upstream_method}', ''), v_method));
    v_upstream_path_template := COALESCE(
      NULLIF(v_version.inbound_config #>> '{route,upstream_path_template}', ''),
      v_path_template
    );
    v_path_template := public.integration_plugin_resolve_api_route_path_v1(
      v_plugin.plugin_key,
      v_version.id,
      v_method,
      v_path_template,
      v_scope_type,
      v_scope_id
    );

    v_route_policy := public.jsonb_deep_merge(
      public.integration_plugin_default_route_policy_v1(
        v_plugin.plugin_kind,
        COALESCE(v_version.workflow_binding, '{}'::jsonb),
        v_plugin.organization_id
      ),
      COALESCE(v_version.inbound_config #> '{route,policy}', '{}'::jsonb)
    );
    IF jsonb_typeof(v_route_policy) <> 'object' THEN
      v_route_policy := '{}'::jsonb;
    END IF;
    v_route_policy := jsonb_set(v_route_policy, '{workflow}',
      COALESCE(v_route_policy->'workflow', '{}'::jsonb) || jsonb_build_object(
        'enabled', TRUE, 'template_name', v_workflow_template_name), TRUE);
    v_route_policy := jsonb_set(v_route_policy, '{delivery}',
      COALESCE(v_route_policy->'delivery', '{}'::jsonb) || jsonb_build_object(
        'mode', 'accepted_async', 'status_code', 202), TRUE);
    IF NULLIF(btrim(COALESCE(v_version.workflow_binding->>'intent', '')), '') IS NOT NULL THEN
      v_route_policy := jsonb_set(v_route_policy, '{workflow,intent}', to_jsonb(NULLIF(btrim(v_version.workflow_binding->>'intent'), '')), TRUE);
    END IF;

    INSERT INTO public.api_routes (
      pack_id,
      route_name,
      enabled,
      method,
      path_template,
      scope_type,
      scope_id,
      provider_id,
      upstream_method,
      upstream_path_template,
      policy,
      managed_by,
      managed_metadata
    )
    VALUES (
      v_pack_id,
      format('integration_plugin_%s_v%s', v_plugin.plugin_key, v_version.version_no),
      TRUE,
      v_method,
      v_path_template,
      v_scope_type,
      v_scope_id,
      v_provider_id,
      v_upstream_method,
      v_upstream_path_template,
      v_route_policy,
      'integration_plugin',
      jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id) || v_source_binding_metadata
    )
    RETURNING id INTO v_route_id;

    INSERT INTO public.integration_plugin_bindings (
      plugin_version_id,
      organization_id,
      scope_type,
      scope_id,
      binding_type,
      runtime_resource_type,
      runtime_resource_id,
      enabled,
      activation_payload,
      metadata,
      created_by
    )
    VALUES
      (
        v_version.id,
        v_plugin.organization_id,
        v_scope_type,
        v_scope_id,
        'api_route',
        'api_routes',
        v_route_id,
        TRUE,
        jsonb_build_object('pack_id', v_pack_id, 'path_template', v_path_template, 'method', v_method),
        jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id),
        auth.uid()
      ),
      (
        v_version.id,
        v_plugin.organization_id,
        v_scope_type,
        v_scope_id,
        'provider',
        'providers',
        v_provider_id,
        TRUE,
        jsonb_build_object('provider_id', v_provider_id),
        jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id),
        auth.uid()
      );
  END IF;

  IF jsonb_typeof(COALESCE(v_version.outbound_operations, '[]'::jsonb)) = 'array'
     AND jsonb_array_length(COALESCE(v_version.outbound_operations, '[]'::jsonb)) > 0 THEN

    IF v_provider_id IS NULL THEN
      INSERT INTO public.providers (
        organization_id,
        name,
        provider_type,
        enabled,
        priority_rank,
        health_status,
        metadata
      )
      VALUES (
        v_plugin.organization_id,
        format('integration_plugin_%s_v%s_ops', v_plugin.plugin_key, v_version.version_no),
        'webhook',
        TRUE,
        100,
        'healthy',
        jsonb_strip_nulls(jsonb_build_object(
          'managed_by', 'integration_plugin',
          'plugin_id', v_plugin.id,
          'plugin_version_id', v_version.id,
          'base_url', v_provider_base_url
        ))
      )
      ON CONFLICT (organization_id, name) DO NOTHING;

      SELECT p.id INTO v_provider_id
      FROM public.providers p
      WHERE p.organization_id = v_plugin.organization_id
        AND p.name = format('integration_plugin_%s_v%s_ops', v_plugin.plugin_key, v_version.version_no)
        AND p.provider_type = 'webhook'
        AND p.metadata->>'managed_by' = 'integration_plugin'
        AND p.metadata->>'plugin_id' = v_plugin.id::text
        AND p.metadata->>'plugin_version_id' = v_version.id::text
      LIMIT 1;
      IF v_provider_id IS NULL THEN
        RAISE EXCEPTION 'Integration plugin provider is not owned by this version' USING ERRCODE = '23514';
      END IF;

      INSERT INTO public.integration_plugin_bindings (
        plugin_version_id,
        organization_id,
        scope_type,
        scope_id,
        binding_type,
        runtime_resource_type,
        runtime_resource_id,
        enabled,
        activation_payload,
        metadata,
        created_by
      )
      VALUES (
        v_version.id,
        v_plugin.organization_id,
        v_scope_type,
        v_scope_id,
        'provider',
        'providers',
        v_provider_id,
        TRUE,
        jsonb_build_object('provider_id', v_provider_id),
        jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id),
        auth.uid()
      )
      ON CONFLICT DO NOTHING;
    END IF;

    FOR v_op IN
      SELECT value
      FROM jsonb_array_elements(COALESCE(v_version.outbound_operations, '[]'::jsonb))
    LOOP
      v_op_name := NULLIF(COALESCE(v_op->>'operation_name', ''), '');
      v_op_method := upper(COALESCE(NULLIF(v_op->>'method', ''), 'POST'));
      v_op_url := NULLIF(COALESCE(v_op->>'url_template', ''), '');
      v_op_headers := COALESCE(v_op->'headers_template', '{}'::jsonb);
      v_op_body := COALESCE(v_op->'body_template', '{}'::jsonb);
      v_op_mappings := COALESCE(v_op->'request_mappings', '{}'::jsonb);
      v_op_timeout := COALESCE(NULLIF(v_op->>'timeout_seconds', '')::INT, 30);

      IF v_op_name IS NULL OR v_op_url IS NULL THEN
        CONTINUE;
      END IF;

      INSERT INTO public.mapping_configs (
        mapping_type,
        mapping_key,
        mapping_config,
        mapping_version,
        notes,
        organization_id,
        managed_by,
        managed_metadata
      )
      VALUES (
        'provider_response',
        format('integration_plugin:%s:%s', v_version.id, v_op_name),
        COALESCE(v_op->'response_mapping', '{}'::jsonb),
        1,
        format('integration plugin operation mapping: %s', v_op_name),
        v_plugin.organization_id,
        'integration_plugin',
        jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id, 'operation_name', v_op_name)
      )
      ON CONFLICT (mapping_type, mapping_key)
      DO UPDATE SET
        mapping_config = EXCLUDED.mapping_config,
        organization_id = EXCLUDED.organization_id,
        managed_by = EXCLUDED.managed_by,
        managed_metadata = EXCLUDED.managed_metadata,
        updated_at = now()
      WHERE mapping_configs.organization_id = v_plugin.organization_id
        AND mapping_configs.managed_by = 'integration_plugin'
        AND mapping_configs.managed_metadata->>'plugin_id' = v_plugin.id::text
        AND mapping_configs.managed_metadata->>'plugin_version_id' = v_version.id::text
      RETURNING id INTO v_op_mapping_id;
      IF v_op_mapping_id IS NULL THEN
        RAISE EXCEPTION 'Integration plugin response mapping is not owned by this version' USING ERRCODE = '23514';
      END IF;

      INSERT INTO public.operation_templates (
        provider_id,
        operation_name,
        handler_key,
        handler_version,
        method,
        url_template,
        headers_template,
        body_template,
        request_mappings,
        mapping_config_id,
        timeout_seconds,
        call_type,
        metadata
      )
      VALUES (
        v_provider_id,
        v_op_name,
        'outbound_http',
        'v1',
        v_op_method,
        v_op_url,
        v_op_headers,
        v_op_body,
        v_op_mappings,
        v_op_mapping_id,
        GREATEST(v_op_timeout, 1),
        'provider_api',
        jsonb_build_object(
          'managed_by', 'integration_plugin',
          'plugin_id', v_plugin.id,
          'plugin_version_id', v_version.id,
          'auth', COALESCE(v_op->'auth', '{}'::jsonb)
        )
      )
      ON CONFLICT (provider_id, operation_name)
      DO UPDATE SET
        handler_key = EXCLUDED.handler_key,
        handler_version = EXCLUDED.handler_version,
        method = EXCLUDED.method,
        url_template = EXCLUDED.url_template,
        headers_template = EXCLUDED.headers_template,
        body_template = EXCLUDED.body_template,
        request_mappings = EXCLUDED.request_mappings,
        mapping_config_id = EXCLUDED.mapping_config_id,
        timeout_seconds = EXCLUDED.timeout_seconds,
        call_type = EXCLUDED.call_type,
        metadata = EXCLUDED.metadata,
        updated_at = now()
      WHERE operation_templates.provider_id = v_provider_id
        AND operation_templates.metadata->>'managed_by' = 'integration_plugin'
        AND operation_templates.metadata->>'plugin_id' = v_plugin.id::text
        AND operation_templates.metadata->>'plugin_version_id' = v_version.id::text
      RETURNING id INTO v_op_template_id;
      IF v_op_template_id IS NULL THEN
        RAISE EXCEPTION 'Integration plugin operation template is not owned by this version' USING ERRCODE = '23514';
      END IF;

      INSERT INTO public.integration_plugin_bindings (
        plugin_version_id,
        organization_id,
        scope_type,
        scope_id,
        binding_type,
        runtime_resource_type,
        runtime_resource_id,
        enabled,
        activation_payload,
        metadata,
        created_by
      )
      VALUES (
        v_version.id,
        v_plugin.organization_id,
        v_scope_type,
        v_scope_id,
        'operation_template',
        'operation_templates',
        v_op_template_id,
        TRUE,
        jsonb_build_object('operation_name', v_op_name),
        jsonb_build_object('plugin_id', v_plugin.id, 'plugin_version_id', v_version.id),
        auth.uid()
      )
      ON CONFLICT DO NOTHING;
    END LOOP;
  END IF;

  v_artifact_hash := public.integration_plugin_hash_payload_v1(
    jsonb_build_object(
      'plugin_id', v_plugin.id,
      'plugin_version_id', v_version.id,
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'workflow_template_name', v_workflow_template_name,
      'source_id', v_source_id,
      'route_id', v_route_id,
      'provider_id', v_provider_id,
      'outbound_operations', v_version.outbound_operations
    )
  );

  UPDATE public.integration_plugin_versions
     SET status = 'active',
         activated_at = now(),
         activated_by = auth.uid(),
         artifact_hash = v_artifact_hash,
         updated_by = auth.uid(),
         updated_at = now()
   WHERE id = v_version.id;

  UPDATE public.integration_plugins
     SET status = 'active',
         active_version_id = v_version.id,
         updated_by = auth.uid(),
         updated_at = now()
   WHERE id = v_plugin.id;

  INSERT INTO public.integration_plugin_approval_events (
    plugin_version_id,
    organization_id,
    action,
    actor_user_id,
    reason,
    diff_hash,
    artifact_hash,
    payload
  )
  VALUES (
    v_version.id,
    v_plugin.organization_id,
    'activated',
    auth.uid(),
    NULLIF(btrim(COALESCE(p_reason, '')), ''),
    public.integration_plugin_hash_payload_v1(
      jsonb_build_object(
        'normalized_contract', v_version.normalized_contract,
        'inbound_config', v_version.inbound_config,
        'mapping_config', v_version.mapping_config,
        'workflow_binding', v_version.workflow_binding,
        'outbound_operations', v_version.outbound_operations
      )
    ),
    v_artifact_hash,
    jsonb_build_object(
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'source_id', v_source_id,
      'source_identifier', v_source_identifier,
      'route_id', v_route_id,
      'provider_id', v_provider_id
    )
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'plugin_id', v_plugin.id,
    'plugin_version_id', v_version.id,
    'status', 'active',
    'scope_type', v_scope_type,
    'scope_id', v_scope_id,
    'webhook_source_id', v_source_id,
    'webhook_source_identifier', v_source_identifier,
    'issued_token', v_source_token,
    'api_route_id', v_route_id,
    'api_route_pack_id', v_pack_id,
    'provider_id', v_provider_id,
    'artifact_hash', v_artifact_hash
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.integration_plugin_activate_core_v1(uuid,text,uuid,text) FROM PUBLIC, anon, authenticated, service_role;

-- The approval template comes from the task's own sender, client or organization, or is a shared one.
CREATE OR REPLACE FUNCTION public.ui_execute_dispatch_exception_resolution_v1(p_action_key text, p_resource_key text, p_selection_ids text[] DEFAULT NULL::text[], p_selection_id text DEFAULT NULL::text, p_selection_count integer DEFAULT NULL::integer, p_params jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_registry JSONB := public.resolve_settings_merged('ui_command_registry', v_scope_type, v_scope_id);
  v_command JSONB := NULL;
  v_selection JSONB := '{}'::jsonb;
  v_capability TEXT := NULL;
  v_mode TEXT := '';
  v_min INTEGER := 0;
  v_max INTEGER := NULL;
  v_ids TEXT[] := COALESCE(
    p_selection_ids,
    CASE
      WHEN p_selection_id IS NULL OR btrim(p_selection_id) = '' THEN ARRAY[]::TEXT[]
      ELSE ARRAY[p_selection_id]
    END
  );
  v_count INTEGER := COALESCE(p_selection_count, COALESCE(array_length(v_ids, 1), 0));
  v_selection_id_text TEXT := NULL;
  v_selection_uuid UUID := NULL;
  v_resolution_action TEXT := NULL;
  v_resolution_notes TEXT := NULL;
  v_visible_task JSONB := NULL;
  v_preview JSONB := '{}'::jsonb;
  v_apply_result JSONB := '{}'::jsonb;
  v_task public.tasks%ROWTYPE;
  v_transition RECORD;
  v_workflow_template_name TEXT := NULL;
  v_template_id UUID := NULL;
  v_workflow_run_id UUID := NULL;
  v_manual_review_task_id UUID := NULL;
  v_results JSONB := '[]'::jsonb;
  v_pending_review_count INTEGER := 0;
  v_scheduled_count INTEGER := 0;
  v_completed_count INTEGER := 0;
  v_blocked_count INTEGER := 0;
  v_apply_status TEXT := NULL;
  v_prev_claims TEXT := COALESCE(current_setting('request.jwt.claims', true), '');
  v_elevated_claims JSONB;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_execute_dispatch_exception_resolution_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(COALESCE(p_params, '{}'::jsonb)) IS DISTINCT FROM 'object' THEN
    p_params := '{}'::jsonb;
  END IF;

  IF p_action_key IS NULL OR btrim(p_action_key) = '' THEN
    RAISE EXCEPTION 'ui_execute_dispatch_exception_resolution_v1 requires action key';
  END IF;

  IF p_resource_key IS NULL OR btrim(p_resource_key) = '' THEN
    RAISE EXCEPTION 'ui_execute_dispatch_exception_resolution_v1 requires resource key';
  END IF;

  v_resolution_action := lower(NULLIF(btrim(COALESCE(
    p_params->>'resolution_action',
    p_params->>'ndr_action',
    ''
  )), ''));
  v_resolution_notes := NULLIF(btrim(COALESCE(p_params->>'resolution_notes', '')), '');

  IF v_resolution_action IS NULL THEN
    RAISE EXCEPTION 'ui_execute_dispatch_exception_resolution_v1 requires resolution_action';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public.lookup_values lv
      JOIN public.lookup_definitions ld
        ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'ndr_action'
       AND lv.value = v_resolution_action
       AND lv.status = 'active'
  ) THEN
    RAISE EXCEPTION 'ui_execute_dispatch_exception_resolution_v1 unsupported resolution_action %', v_resolution_action
      USING ERRCODE = '23514';
  END IF;

  SELECT value
    INTO v_command
    FROM jsonb_array_elements(COALESCE(v_registry->'commands', '[]'::jsonb)) AS value
   WHERE value->>'key' = p_action_key
   LIMIT 1;

  IF v_command IS NULL THEN
    RAISE EXCEPTION 'ui_execute_dispatch_exception_resolution_v1 unknown command %', p_action_key;
  END IF;

  v_capability := NULLIF(v_command->>'capability', '');
  IF v_capability IS NOT NULL THEN
    PERFORM public.assert_capability_v1(v_capability, v_scope_type, v_scope_id);
  END IF;

  v_selection := COALESCE(v_command->'selection', '{}'::jsonb);
  v_mode := lower(COALESCE(NULLIF(v_selection->>'mode', ''), ''));
  v_min := COALESCE(
    NULLIF(v_selection->>'min_count', '')::INT,
    CASE WHEN v_mode IN ('none', 'any') THEN 0 ELSE 1 END
  );
  v_max := COALESCE(
    NULLIF(v_selection->>'max_count', '')::INT,
    CASE WHEN v_mode = 'single' THEN 1 ELSE NULL END
  );

  IF v_min IS NOT NULL AND v_count < v_min THEN
    RAISE EXCEPTION 'ui_execute_dispatch_exception_resolution_v1 selection below minimum %', v_min;
  END IF;
  IF v_max IS NOT NULL AND v_count > v_max THEN
    RAISE EXCEPTION 'ui_execute_dispatch_exception_resolution_v1 selection above maximum %', v_max;
  END IF;

  v_elevated_claims := jsonb_build_object(
    'role', 'service_role',
    'sub', v_user_id::text,
    'origin', 'ui_execute_dispatch_exception_resolution_v1',
    'origin_scope_type', v_scope_type,
    'origin_scope_id', v_scope_id::text
  );

  FOREACH v_selection_id_text IN ARRAY v_ids LOOP
    BEGIN
      v_selection_uuid := NULLIF(btrim(v_selection_id_text), '')::uuid;
    EXCEPTION
      WHEN others THEN
        RAISE EXCEPTION 'ui_execute_dispatch_exception_resolution_v1 invalid task id %', v_selection_id_text;
    END;

    IF v_selection_uuid IS NULL THEN
      CONTINUE;
    END IF;

    v_visible_task := public.ui_get_resource_v1(p_resource_key, v_selection_uuid);
    IF v_visible_task IS NULL THEN
      RAISE EXCEPTION
        'ui_execute_dispatch_exception_resolution_v1 task % is not visible in resource %',
        v_selection_uuid,
        p_resource_key
        USING ERRCODE = '42501';
    END IF;

    v_preview := public.preview_dispatch_exception_resolution_v1(
      v_selection_uuid,
      v_resolution_action,
      p_params
    );

    IF COALESCE(v_preview->>'decision_status', '') = 'blocked' THEN
      v_blocked_count := v_blocked_count + 1;
      v_results := v_results || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
        'task_id', v_selection_uuid,
        'status', 'blocked',
        'blocked_reason', v_preview->>'blocked_reason',
        'preview', v_preview
      )));
      CONTINUE;
    END IF;

    SELECT *
      INTO v_task
      FROM public.tasks t
     WHERE t.id = v_selection_uuid
     LIMIT 1;

    SELECT *
      INTO v_transition
      FROM public.transition_task_v1(
        v_selection_uuid,
        'completed',
        NULLIF(v_preview->>'dispatch_exception_reason', ''),
        jsonb_strip_nulls(jsonb_build_object(
          'resolution_action', v_resolution_action,
          'resolution_notes', v_resolution_notes,
          'decision_status', v_preview->>'decision_status'
        )),
        format('dispatch_exception_review:resolve:%s:%s', v_selection_uuid, v_resolution_action)
      )
     LIMIT 1;

    IF COALESCE(v_preview->>'decision_status', '') = 'manual_review_required' THEN
      v_workflow_template_name := COALESCE(
        NULLIF(v_preview->>'approval_workflow_template_name', ''),
        'dispatch_reattempt_approval_v1'
      );

      SELECT wt.id
        INTO v_template_id
        FROM public.workflow_templates wt
       WHERE wt.name = v_workflow_template_name
         AND wt.status = 'active'
         AND (
           wt.scope_type = public.get_root_scope_type_key_v1()
           OR (wt.scope_type = 'tenant' AND wt.scope_id = v_task.organization_id)
           OR (wt.scope_type = 'client' AND wt.scope_id = v_task.client_id)
           OR (wt.scope_type = 'sender' AND wt.scope_id = v_task.sender_id)
         )
       ORDER BY wt.version DESC, wt.updated_at DESC NULLS LAST
       LIMIT 1;

      IF v_template_id IS NULL THEN
        RAISE EXCEPTION 'ui_execute_dispatch_exception_resolution_v1 workflow template missing %', v_workflow_template_name
          USING ERRCODE = '23503';
      END IF;

      v_workflow_run_id := public.start_workflow_run(
        v_template_id,
        jsonb_strip_nulls(jsonb_build_object(
          'organization_id', v_task.organization_id,
          'client_id', v_task.client_id,
          'sender_id', v_task.sender_id,
          'resource_type', 'task',
          'resource_id', v_selection_uuid,
          'dispatch_exception_review_task_id', v_selection_uuid,
          'resolution_action', v_resolution_action,
          'resolution_notes', v_resolution_notes,
          'payload', jsonb_strip_nulls(jsonb_build_object(
            'dispatch_exception_review_task_id', v_selection_uuid,
            'resolution_action', v_resolution_action,
            'resolution_notes', v_resolution_notes
          ))
        ))
      );

      PERFORM public.progress_workflow_run(
        v_workflow_run_id,
        jsonb_strip_nulls(jsonb_build_object(
          'resolution_action', v_resolution_action,
          'resolution_notes', v_resolution_notes
        ))
      );

      SELECT mrt.id
        INTO v_manual_review_task_id
        FROM public.manual_review_tasks mrt
       WHERE mrt.metadata->>'workflow_run_id' = v_workflow_run_id::text
       ORDER BY mrt.created_at DESC, mrt.id DESC
       LIMIT 1;

      IF v_manual_review_task_id IS NULL THEN
        RAISE EXCEPTION 'ui_execute_dispatch_exception_resolution_v1 failed to create manual review task for workflow_run_id %',
          v_workflow_run_id;
      END IF;

      UPDATE public.manual_review_tasks
         SET reason = COALESCE(v_resolution_notes, reason, NULLIF(v_preview->>'dispatch_exception_reason', '')),
             metadata = jsonb_strip_nulls(COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
               'workflow_resume_on_resolve', TRUE,
               'dispatch_exception_review_task_id', v_selection_uuid,
               'resolution_action', v_resolution_action,
               'resolution_notes', v_resolution_notes
             )),
             updated_at = now()
       WHERE id = v_manual_review_task_id;

      PERFORM public.progress_workflow_run(
        v_workflow_run_id,
        jsonb_strip_nulls(jsonb_build_object(
          'manual_review_task_id', v_manual_review_task_id,
          'resolution_action', v_resolution_action,
          'resolution_notes', v_resolution_notes
        ))
      );

      UPDATE public.tasks
         SET metadata = jsonb_strip_nulls(COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
               'resolution_action', v_resolution_action,
               'resolution_notes', v_resolution_notes,
               'resolution_status', 'pending_review',
               'resolution_workflow_run_id', v_workflow_run_id,
               'resolution_manual_review_task_id', v_manual_review_task_id
             )),
             updated_at = now()
       WHERE id = v_selection_uuid;

      v_pending_review_count := v_pending_review_count + 1;
      v_results := v_results || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
        'task_id', v_selection_uuid,
        'status', 'pending_review',
        'workflow_run_id', v_workflow_run_id,
        'manual_review_task_id', v_manual_review_task_id,
        'preview', v_preview
      )));
    ELSE
      BEGIN
        PERFORM set_config('request.jwt.claims', v_elevated_claims::text, true);
        v_apply_result := public.apply_dispatch_exception_resolution_v1(
          jsonb_strip_nulls(jsonb_build_object(
            'task_id', v_selection_uuid,
            'resolution_action', v_resolution_action,
            'resolution_notes', v_resolution_notes,
            'actor_system', 'ui_execute_dispatch_exception_resolution_v1'
          ))
        );
        PERFORM set_config('request.jwt.claims', v_prev_claims, true);
      EXCEPTION
        WHEN others THEN
          PERFORM set_config('request.jwt.claims', v_prev_claims, true);
          RAISE;
      END;

      v_apply_status := lower(NULLIF(btrim(COALESCE(v_apply_result->>'status', '')), ''));
      IF v_apply_status IN ('scheduled', 'pending', 'queued') THEN
        v_scheduled_count := v_scheduled_count + 1;
      ELSIF v_apply_status = 'blocked' THEN
        v_blocked_count := v_blocked_count + 1;
      ELSIF v_apply_status = 'pending_review' THEN
        v_pending_review_count := v_pending_review_count + 1;
      ELSE
        v_completed_count := v_completed_count + 1;
      END IF;
      v_results := v_results || jsonb_build_array(
        jsonb_strip_nulls(COALESCE(v_apply_result, '{}'::jsonb) || jsonb_build_object('task_id', v_selection_uuid))
      );
    END IF;
  END LOOP;

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'status', CASE
      WHEN v_pending_review_count > 0 AND v_completed_count = 0 AND v_blocked_count = 0 THEN 'pending_review'
      WHEN v_scheduled_count > 0 AND v_pending_review_count = 0 AND v_completed_count = 0 AND v_blocked_count = 0 THEN 'scheduled'
      WHEN v_completed_count > 0 AND v_pending_review_count = 0 AND v_blocked_count = 0 THEN 'completed'
      WHEN v_blocked_count > 0 AND v_pending_review_count = 0 AND v_completed_count = 0 THEN 'blocked'
      ELSE 'mixed'
    END,
    'count', COALESCE(jsonb_array_length(v_results), 0),
    'pending_review_count', v_pending_review_count,
    'scheduled_count', v_scheduled_count,
    'completed_count', v_completed_count,
    'blocked_count', v_blocked_count,
    'items', v_results
  ));
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_execute_dispatch_exception_resolution_v1(text,text,text[],text,integer,jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_execute_dispatch_exception_resolution_v1(text,text,text[],text,integer,jsonb) TO authenticated, service_role;

-- The task type comes from the schedule's own scope, its client, its organization or the shared catalog.
CREATE OR REPLACE FUNCTION public.ui_repair_workflow_schedule_task_payload_v1(p_workflow_schedule_trigger_id uuid, p_task_payload jsonb DEFAULT '{}'::jsonb)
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
  v_step RECORD;
  v_operation_defaults JSONB := '{}'::jsonb;
  v_operator_payload JSONB := COALESCE(p_task_payload, '{}'::jsonb);
  v_catalog_entry JSONB := '{}'::jsonb;
  v_assignment_defaults JSONB := '{}'::jsonb;
  v_task_type_key TEXT;
  v_resource_type TEXT;
  v_resource_id UUID := NULL;
  v_queue_key TEXT;
  v_priority INT := NULL;
  v_sla_minutes INT := NULL;
  v_actor_system TEXT;
  v_task_context JSONB := '{}'::jsonb;
  v_task_metadata JSONB := '{}'::jsonb;
  v_repaired_task JSONB;
  v_repaired_context_patch JSONB;
  v_context JSONB;
  v_preflight JSONB;
BEGIN
  IF p_workflow_schedule_trigger_id IS NULL THEN
    RAISE EXCEPTION 'ui_repair_workflow_schedule_task_payload_v1 requires workflow_schedule_trigger_id';
  END IF;

  IF jsonb_typeof(v_operator_payload) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'ui_repair_workflow_schedule_task_payload_v1 expects task payload object'
      USING ERRCODE = '23514';
  END IF;

  PERFORM public.assert_capability_v1('workflows.write', v_scope_type, v_scope_id);

  SELECT *
  INTO v_row
  FROM public.workflow_schedule_triggers
  WHERE id = p_workflow_schedule_trigger_id
  FOR UPDATE;

  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'ui_repair_workflow_schedule_task_payload_v1 schedule trigger not found';
  END IF;

  IF v_scope_type = 'tenant' THEN
    IF v_row.organization_id IS DISTINCT FROM v_scope_id THEN
      RAISE EXCEPTION 'ui_repair_workflow_schedule_task_payload_v1 cannot repair schedule outside current tenant scope'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_scope_type IN ('client', 'sender') THEN
    IF v_row.scope_type IS DISTINCT FROM v_scope_type
       OR v_row.scope_id IS DISTINCT FROM v_scope_id
    THEN
      RAISE EXCEPTION 'ui_repair_workflow_schedule_task_payload_v1 cannot repair schedule outside current % scope', v_scope_type
        USING ERRCODE = '42501';
    END IF;
  ELSE
    RAISE EXCEPTION 'ui_repair_workflow_schedule_task_payload_v1 unsupported current scope %', COALESCE(v_scope_type, '<null>')
      USING ERRCODE = '42501';
  END IF;

  SELECT
    wts.id,
    wts.operation_name,
    wts.handler_key,
    wts.metadata,
    wts.sequence_order
  INTO v_step
  FROM public.workflow_template_steps wts
  WHERE wts.workflow_template_id = v_row.workflow_template_id
    AND wts.enabled = TRUE
    AND wts.handler_key = 'task_enqueue_dynamic'
  ORDER BY wts.sequence_order ASC, wts.id ASC
  LIMIT 1;

  IF v_step.id IS NULL THEN
    RAISE EXCEPTION 'ui_repair_workflow_schedule_task_payload_v1 found no enabled task_enqueue_dynamic step';
  END IF;

  SELECT COALESCE(ot.metadata->'workflow_schedule_task_payload_defaults', '{}'::jsonb)
  INTO v_operation_defaults
  FROM public.operation_templates ot
  WHERE ot.operation_name = v_step.operation_name
    AND ot.handler_key = v_step.handler_key
  ORDER BY ot.updated_at DESC NULLS LAST, ot.id ASC
  LIMIT 1;

  IF jsonb_typeof(v_operation_defaults) IS DISTINCT FROM 'object'
     OR v_operation_defaults = '{}'::jsonb THEN
    RAISE EXCEPTION 'ui_repair_workflow_schedule_task_payload_v1 missing operation task payload defaults for %', v_step.operation_name
      USING ERRCODE = '23503';
  END IF;

  v_task_type_key := lower(
    COALESCE(
      NULLIF(btrim(v_operator_payload->>'task_type_key'), ''),
      NULLIF(btrim(v_operation_defaults->>'task_type_key'), '')
    )
  );
  IF v_task_type_key IS NULL THEN
    RAISE EXCEPTION 'ui_repair_workflow_schedule_task_payload_v1 missing task_type_key for %', v_step.operation_name
      USING ERRCODE = '23514';
  END IF;

  SELECT item.value
  INTO v_catalog_entry
  FROM public.settings s
  CROSS JOIN LATERAL jsonb_array_elements(COALESCE(s.cached_value->'task_types', '[]'::jsonb)) AS item(value)
  WHERE s.category = 'task_type_catalog'
    AND lower(NULLIF(btrim(COALESCE(item.value->>'key', '')), '')) = v_task_type_key
    AND (
      s.scope_type = public.get_root_scope_type_key_v1()
      OR (s.scope_type = 'tenant' AND s.scope_id = v_row.organization_id)
      OR (s.scope_type = v_row.scope_type AND s.scope_id = v_row.scope_id)
      OR (
        s.scope_type = 'client'
        AND v_row.scope_type = 'sender'
        AND s.scope_id = (SELECT snd.client_id FROM public.senders snd WHERE snd.id = v_row.scope_id)
      )
    )
  ORDER BY
    array_position(ARRAY['sender', 'client', 'tenant'], s.scope_type) NULLS LAST,
    s.last_updated DESC NULLS LAST,
    s.id ASC
  LIMIT 1;

  v_catalog_entry := COALESCE(v_catalog_entry, '{}'::jsonb);
  IF jsonb_typeof(v_catalog_entry) IS DISTINCT FROM 'object' THEN
    v_catalog_entry := '{}'::jsonb;
  END IF;

  v_assignment_defaults := COALESCE(v_catalog_entry->'metadata'->'assignment_defaults', '{}'::jsonb);
  IF jsonb_typeof(v_assignment_defaults) IS DISTINCT FROM 'object' THEN
    v_assignment_defaults := '{}'::jsonb;
  END IF;

  v_resource_type := NULLIF(
    btrim(
      COALESCE(
        v_operator_payload->>'resource_type',
        v_operation_defaults->>'resource_type',
        ''
      )
    ),
    ''
  );

  BEGIN
    v_resource_id := NULLIF(
      btrim(
        COALESCE(
          v_operator_payload->>'resource_id',
          v_operation_defaults->>'resource_id',
          ''
        )
      ),
      ''
    )::uuid;
  EXCEPTION
    WHEN others THEN
      v_resource_id := NULL;
  END;

  v_queue_key := NULLIF(
    btrim(
      COALESCE(
        v_operator_payload->>'queue_key',
        v_operation_defaults->>'queue_key',
        v_assignment_defaults->>'queue_key',
        v_catalog_entry->>'default_queue_key',
        ''
      )
    ),
    ''
  );

  BEGIN
    v_priority := NULLIF(
      btrim(COALESCE(v_operator_payload->>'priority', v_operation_defaults->>'priority', v_catalog_entry->>'default_priority', '')),
      ''
    )::int;
  EXCEPTION
    WHEN others THEN
      v_priority := NULL;
  END;

  BEGIN
    v_sla_minutes := NULLIF(
      btrim(COALESCE(v_operator_payload->>'sla_minutes', v_operation_defaults->>'sla_minutes', v_assignment_defaults->>'sla_minutes', '')),
      ''
    )::int;
  EXCEPTION
    WHEN others THEN
      v_sla_minutes := NULL;
  END;

  v_actor_system := COALESCE(
    NULLIF(btrim(v_operator_payload->>'actor_system'), ''),
    NULLIF(btrim(v_operation_defaults->>'actor_system'), ''),
    'workflow_schedule_task_repair'
  );

  v_task_context := public.jsonb_deep_merge(
    COALESCE(v_operator_payload->'context', '{}'::jsonb),
    COALESCE(v_operation_defaults->'context', '{}'::jsonb)
  );
  v_task_context := public.jsonb_deep_merge(
    v_task_context,
    jsonb_strip_nulls(
      jsonb_build_object(
        'organization_id', v_row.organization_id,
        'workflow_schedule_trigger_id', v_row.id,
        'workflow_template_id', v_row.workflow_template_id,
        'workflow_template_step_id', v_step.id,
        'scope_type', v_row.scope_type,
        'scope_id', v_row.scope_id,
        'operation_name', v_step.operation_name
      )
    )
  );

  v_task_metadata := public.jsonb_deep_merge(
    COALESCE(v_operator_payload->'metadata', '{}'::jsonb),
    COALESCE(v_operation_defaults->'metadata', '{}'::jsonb)
  );
  v_task_metadata := public.jsonb_deep_merge(
    v_task_metadata,
    jsonb_strip_nulls(
      jsonb_build_object(
        'workflow_schedule_trigger_id', v_row.id,
        'workflow_template_id', v_row.workflow_template_id,
        'workflow_template_step_id', v_step.id,
        'operation_name', v_step.operation_name,
        'repair_source', 'ui_repair_workflow_schedule_task_payload_v1'
      )
    )
  );

  v_repaired_task := jsonb_strip_nulls(
    public.jsonb_deep_merge(
      v_operator_payload - 'context' - 'metadata',
      jsonb_build_object(
        'task_type_key', v_task_type_key,
        'organization_id', v_row.organization_id,
        'resource_type', v_resource_type,
        'resource_id', v_resource_id,
        'queue_key', v_queue_key,
        'priority', v_priority,
        'sla_minutes', v_sla_minutes,
        'actor_system', v_actor_system,
        'context', v_task_context,
        'metadata', v_task_metadata
      )
    )
  );

  v_repaired_context_patch := public.jsonb_deep_merge(
    COALESCE(v_row.context_patch, '{}'::jsonb),
    jsonb_build_object(
      'binding_payload',
      jsonb_build_object('task', v_repaired_task)
    )
  );

  UPDATE public.workflow_schedule_triggers
  SET
    context_patch = v_repaired_context_patch,
    last_error = NULL,
    last_error_at = NULL,
    updated_at = now()
  WHERE id = v_row.id
  RETURNING * INTO v_row;

  v_context := public.build_workflow_schedule_trigger_context_v1(
    v_row,
    'manual',
    NULL,
    NULL,
    auth.uid()
  );
  v_preflight := public.workflow_schedule_trigger_preflight_v1(v_row, v_context);

  IF COALESCE((v_preflight->>'ok')::boolean, FALSE) IS NOT TRUE THEN
    RAISE EXCEPTION 'ui_repair_workflow_schedule_task_payload_v1 repair did not satisfy preflight: %',
      COALESCE(v_preflight->>'reason', 'unknown preflight failure')
      USING ERRCODE = '23514';
  END IF;

  RETURN jsonb_build_object(
    'status', 'payload_repaired',
    'workflow_schedule_trigger_id', v_row.id,
    'workflow_template_id', v_row.workflow_template_id,
    'workflow_template_step_id', v_step.id,
    'operation_name', v_step.operation_name,
    'task_type_key', v_task_type_key,
    'queue_key', v_queue_key,
    'priority', v_priority,
    'sla_minutes', v_sla_minutes,
    'resource_type', v_resource_type,
    'resource_id', v_resource_id,
    'preflight', v_preflight,
    'context_patch', v_row.context_patch,
    'updated_at', v_row.updated_at
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_repair_workflow_schedule_task_payload_v1(uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ui_repair_workflow_schedule_task_payload_v1(uuid,jsonb) TO anon, authenticated, service_role;

COMMIT;
