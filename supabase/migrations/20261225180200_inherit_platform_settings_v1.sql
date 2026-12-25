BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

-- New organizations, clients and senders inherit platform settings.
-- Until now each one received its own copy of about 180 settings, so a later change to a platform
-- setting, or an organization's change for its clients, never reached it.
--
-- Rollback: put back the two functions from their previous migrations, then run
-- reconcile_saas_onboarding_defaults_v1 for each scope to store copies again. The versions of the
-- removed copies stay as history.

-- 1. Only what the onboarding policy names (include_categories, category_value_overrides) is
--    stored for the new scope. Every required setting must still have a value in force.
CREATE OR REPLACE FUNCTION public.bootstrap_scope_settings_defaults_v1(p_scope_type text, p_scope_id uuid, p_policy jsonb, p_trigger_source text DEFAULT 'manual'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope_type TEXT := public.normalize_scope_type_v1(p_scope_type, FALSE);
  v_root TEXT := public.get_root_scope_type_key_v1();
  v_entity_table REGCLASS;
  v_category TEXT;
  v_source_row RECORD;
  v_schema_version INT;
  v_source_value JSONB;
  v_override_value JSONB;
  v_materialized_value JSONB;
  v_seeded JSONB := '[]'::jsonb;
  v_strict_required BOOLEAN := public.onboarding_policy_bool_v1(
    p_policy,
    ARRAY['materialize_defaults', v_scope_type, 'strict_required_coverage'],
    TRUE
  );
  v_missing_categories TEXT[] := ARRAY[]::TEXT[];
BEGIN
  SELECT r.entity_table
    INTO v_entity_table
    FROM public.scope_type_registry r
   WHERE r.scope_type = v_scope_type
     AND r.is_enabled = TRUE
   LIMIT 1;

  IF v_scope_type = v_root OR v_entity_table IS NULL THEN
    IF p_scope_id IS NOT NULL THEN
      RAISE EXCEPTION 'bootstrap_scope_settings_defaults_v1 scope_type=% requires NULL scope_id', v_scope_type;
    END IF;
  ELSE
    IF p_scope_id IS NULL THEN
      RAISE EXCEPTION 'bootstrap_scope_settings_defaults_v1 scope_type=% requires non-NULL scope_id', v_scope_type;
    END IF;
  END IF;

  FOR v_category IN
    SELECT c.category
    FROM public.onboarding_policy_categories_v1(p_policy, v_scope_type) AS c
  LOOP
    v_override_value := p_policy #> ARRAY[
      'materialize_defaults',
      v_scope_type,
      'category_value_overrides',
      v_category
    ];

    -- Everything else is inherited: a copy would stop later platform changes from arriving.
    IF v_override_value IS NULL AND NOT COALESCE(
      p_policy #> ARRAY['materialize_defaults', v_scope_type, 'include_categories'] ? v_category, FALSE
    ) THEN
      CONTINUE;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.settings s
      WHERE s.category = v_category
        AND s.scope_type = v_scope_type
        AND s.scope_id IS NOT DISTINCT FROM p_scope_id
    ) THEN
      CONTINUE;
    END IF;

    SELECT *
      INTO v_source_row
      FROM public.resolve_settings_row(v_category, v_scope_type, p_scope_id)
      LIMIT 1;

    IF v_source_row.settings_version_id IS NULL OR v_source_row.value IS NULL THEN
      CONTINUE;
    END IF;

    v_source_value := v_source_row.value;

    IF v_override_value IS NOT NULL AND jsonb_typeof(v_override_value) = 'object' THEN
      v_materialized_value := public.jsonb_deep_merge(v_source_value, v_override_value);
    ELSE
      v_materialized_value := v_source_value;
    END IF;

    SELECT COALESCE(sv.schema_version, sr.version, 1)
      INTO v_schema_version
      FROM public.settings_versions sv
      LEFT JOIN LATERAL (
        SELECT x.version
          FROM public.schema_registry x
         WHERE x.category = v_category
           AND x.is_active = TRUE
         ORDER BY x.version DESC
         LIMIT 1
      ) sr ON TRUE
     WHERE sv.id = v_source_row.settings_version_id
     LIMIT 1;

    PERFORM public.upsert_settings_value_v1(
      v_category,
      v_scope_type,
      p_scope_id,
      v_materialized_value,
      COALESCE(v_schema_version, 1),
      format('Onboarding bootstrap (%s) for %s/%s', COALESCE(NULLIF(btrim(p_trigger_source), ''), 'manual'), v_scope_type, COALESCE(p_scope_id::text, 'null'))
    );

    v_seeded := v_seeded || jsonb_build_array(v_category);
  END LOOP;

  IF v_strict_required THEN
    SELECT COALESCE(array_agg(c.category ORDER BY c.category), ARRAY[]::TEXT[])
      INTO v_missing_categories
      FROM public.onboarding_policy_categories_v1(p_policy, v_scope_type) AS c
     WHERE NOT EXISTS (
       SELECT 1
       FROM jsonb_array_elements(public.resolve_scope_path_v1(v_scope_type, p_scope_id)) AS e(scope)
       JOIN public.settings s
         ON s.scope_type = e.scope->>'scope_type'
        AND s.scope_id IS NOT DISTINCT FROM (e.scope->>'scope_id')::uuid
       WHERE s.category = c.category
     );

    IF array_length(v_missing_categories, 1) IS NOT NULL THEN
      RAISE EXCEPTION
        'bootstrap_scope_settings_defaults_v1 missing required defaults for %/%: %',
        v_scope_type,
        COALESCE(p_scope_id::TEXT, 'null'),
        array_to_string(v_missing_categories, ',');
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'scope_type', v_scope_type,
    'scope_id', p_scope_id,
    'seeded_categories', v_seeded,
    'strict_required_coverage', v_strict_required
  );
END;
$function$;
COMMENT ON FUNCTION public.bootstrap_scope_settings_defaults_v1(TEXT, UUID, JSONB, TEXT) IS
  'Stores the settings the onboarding policy names for a new scope and checks that every required setting has a value in force. Other settings are inherited.';

-- 2. Readiness asks the same question: is there a value in force, own or inherited?
CREATE OR REPLACE FUNCTION public.onboarding_readiness_snapshot_v1(p_scope_type text, p_scope_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope_type TEXT := public.normalize_scope_type_v1(p_scope_type, FALSE);
  v_scope_id UUID := p_scope_id;
  v_policy JSONB := public.resolve_saas_onboarding_policy_v1();
  v_org_id UUID := public.resolve_organization_id_for_scope_v1(v_scope_type, v_scope_id);
  v_client_id UUID := NULL;
  v_scope_context JSONB := '{}'::jsonb;
  v_root_scope_type TEXT := public.get_root_scope_type_key_v1();
  v_generated_at TIMESTAMPTZ := now();
  v_blocking_findings JSONB := '[]'::jsonb;
  v_scope_path JSONB := public.resolve_scope_path_v1(v_scope_type, v_scope_id);
  v_settings_missing JSONB := '[]'::jsonb;
  v_settings_required_count INT := 0;
  v_settings_present_count INT := 0;
  v_workflow_missing JSONB := '[]'::jsonb;
  v_workflow_required_count INT := 0;
  v_workflow_present_count INT := 0;
  v_workflow_status TEXT := 'healthy';
  v_plugin_status JSONB := '{}'::jsonb;
  v_plugin_items JSONB := '[]'::jsonb;
  v_plugin_findings JSONB := '[]'::jsonb;
  v_plugin_blocking_count INT := 0;
  v_plugin_pending_count INT := 0;
  v_plugin_healthy_count INT := 0;
  v_plugin_required_count INT := 0;
  v_label_status JSONB := '{}'::jsonb;
  v_label_findings JSONB := '[]'::jsonb;
  v_category RECORD;
  v_binding RECORD;
  v_stage RECORD;
  v_template_status TEXT;
  v_workflow_baseline_policy JSONB := '{}'::jsonb;
  v_workflow_baseline_profile TEXT := COALESCE(
    NULLIF(btrim(v_policy #>> ARRAY['workflow_bindings', 'baseline_profile']), ''),
    'default'
  );
  v_integration_baseline_profile TEXT := COALESCE(
    NULLIF(btrim(v_policy #>> ARRAY['integration_plugins', 'baseline_profile']), ''),
    'default'
  );
  v_workflow_resolution RECORD;
  v_overall_status TEXT;
BEGIN
  IF v_scope_type = 'client' THEN
    v_client_id := v_scope_id;
  ELSIF v_scope_type = 'sender' THEN
    SELECT s.client_id
      INTO v_client_id
      FROM public.senders s
     WHERE s.id = v_scope_id
     LIMIT 1;
  END IF;

  v_scope_context := jsonb_strip_nulls(
    jsonb_build_object(
      'organization_id', v_org_id,
      'client_id', v_client_id,
      'sender_id', CASE WHEN v_scope_type = 'sender' THEN v_scope_id ELSE NULL END
    )
  );

  FOR v_category IN
    SELECT c.category
    FROM public.onboarding_policy_categories_v1(v_policy, v_scope_type) AS c
  LOOP
    v_settings_required_count := v_settings_required_count + 1;

    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(v_scope_path) AS e(scope)
      JOIN public.settings s
        ON s.scope_type = e.scope->>'scope_type'
       AND s.scope_id IS NOT DISTINCT FROM (e.scope->>'scope_id')::uuid
      WHERE s.category = v_category.category
    ) THEN
      v_settings_present_count := v_settings_present_count + 1;
    ELSE
      v_settings_missing := v_settings_missing || jsonb_build_array(v_category.category);
      v_blocking_findings := v_blocking_findings || jsonb_build_array(
        jsonb_build_object(
          'severity', 'blocking',
          'component', 'settings_defaults',
          'code', 'missing_scope_default',
          'category', v_category.category,
          'message', format(
            'Required onboarding default %s is missing for %s/%s.',
            v_category.category,
            v_scope_type,
            COALESCE(v_scope_id::text, 'global')
          )
        )
      );
    END IF;
  END LOOP;

  v_workflow_baseline_policy := COALESCE(
    public.workflow_binding_policy_baseline_v1(),
    public.workflow_binding_policy_default_v1()
  );

  FOR v_binding IN
    SELECT key, value
    FROM jsonb_each(COALESCE(v_workflow_baseline_policy->'bindings', '{}'::jsonb))
  LOOP
    FOR v_stage IN
      SELECT key, value
      FROM jsonb_each(COALESCE(v_binding.value->'stages', '{}'::jsonb))
    LOOP
      v_workflow_required_count := v_workflow_required_count + 1;

      SELECT *
        INTO v_workflow_resolution
        FROM public.resolve_workflow_binding_v1(v_binding.key, v_stage.key, v_scope_context)
       LIMIT 1;

      IF NOT FOUND
         OR v_workflow_resolution.workflow_template_id IS NULL
         OR v_workflow_resolution.stage_value IS NULL THEN
        v_workflow_missing := v_workflow_missing || jsonb_build_array(
          jsonb_build_object('binding_key', v_binding.key, 'stage_key', v_stage.key)
        );
        v_blocking_findings := v_blocking_findings || jsonb_build_array(
          jsonb_build_object(
            'severity', 'blocking',
            'component', 'workflow_bindings',
            'code', 'missing_workflow_binding_stage',
            'binding_key', v_binding.key,
            'stage_key', v_stage.key,
            'message', format(
              'Workflow binding %s/%s is missing from the effective onboarding defaults for %s/%s.',
              v_binding.key,
              v_stage.key,
              v_scope_type,
              COALESCE(v_scope_id::text, 'global')
            )
          )
        );
        v_workflow_status := 'blocked';
        CONTINUE;
      END IF;

      IF COALESCE(v_workflow_resolution.enabled, FALSE) IS FALSE THEN
        v_workflow_missing := v_workflow_missing || jsonb_build_array(
          jsonb_build_object('binding_key', v_binding.key, 'stage_key', v_stage.key)
        );
        v_blocking_findings := v_blocking_findings || jsonb_build_array(
          jsonb_build_object(
            'severity', 'blocking',
            'component', 'workflow_bindings',
            'code', 'disabled_workflow_binding_stage',
            'binding_key', v_binding.key,
            'stage_key', v_stage.key,
            'message', format(
              'Workflow binding %s/%s is disabled for %s/%s.',
              v_binding.key,
              v_stage.key,
              v_scope_type,
              COALESCE(v_scope_id::text, 'global')
            )
          )
        );
        v_workflow_status := 'blocked';
        CONTINUE;
      END IF;

      IF v_scope_type = 'tenant' THEN
        IF COALESCE(v_workflow_resolution.workflow_template_scope_type, '') <> 'tenant'
           OR v_workflow_resolution.workflow_template_scope_id IS DISTINCT FROM v_scope_id THEN
          v_workflow_missing := v_workflow_missing || jsonb_build_array(
            jsonb_build_object('binding_key', v_binding.key, 'stage_key', v_stage.key)
          );
          v_blocking_findings := v_blocking_findings || jsonb_build_array(
            jsonb_build_object(
              'severity', 'blocking',
              'component', 'workflow_bindings',
              'code', 'workflow_template_scope_mismatch',
              'binding_key', v_binding.key,
              'stage_key', v_stage.key,
              'message', format(
                'Workflow binding %s/%s must resolve to a tenant-scoped cloned template for %s, but resolved to %s/%s.',
                v_binding.key,
                v_stage.key,
                COALESCE(v_scope_id::text, 'global'),
                COALESCE(v_workflow_resolution.workflow_template_scope_type, 'unknown'),
                COALESCE(v_workflow_resolution.workflow_template_scope_id::text, 'global')
              )
            )
          );
          v_workflow_status := 'blocked';
          CONTINUE;
        END IF;
      ELSIF (
        COALESCE(v_workflow_resolution.workflow_template_scope_type, '') = ''
        OR v_workflow_resolution.workflow_template_scope_type = v_root_scope_type
        OR v_workflow_resolution.workflow_template_scope_id IS NULL
        OR (
          v_scope_type = 'client'
          AND v_workflow_resolution.workflow_template_scope_type NOT IN ('tenant', 'client')
        )
        OR (
          v_scope_type = 'sender'
          AND v_workflow_resolution.workflow_template_scope_type NOT IN ('tenant', 'client', 'sender')
        )
      ) THEN
        v_workflow_missing := v_workflow_missing || jsonb_build_array(
          jsonb_build_object('binding_key', v_binding.key, 'stage_key', v_stage.key)
        );
        v_blocking_findings := v_blocking_findings || jsonb_build_array(
          jsonb_build_object(
            'severity', 'blocking',
            'component', 'workflow_bindings',
            'code', 'workflow_template_scope_mismatch',
            'binding_key', v_binding.key,
            'stage_key', v_stage.key,
            'message', format(
              'Workflow binding %s/%s resolved to %s/%s for %s/%s. Effective onboarding defaults must not fall back to a global template.',
              v_binding.key,
              v_stage.key,
              COALESCE(v_workflow_resolution.workflow_template_scope_type, 'unknown'),
              COALESCE(v_workflow_resolution.workflow_template_scope_id::text, 'global'),
              v_scope_type,
              COALESCE(v_scope_id::text, 'global')
            )
          )
        );
        v_workflow_status := 'blocked';
        CONTINUE;
      END IF;

      SELECT wt.status
        INTO v_template_status
        FROM public.workflow_templates wt
       WHERE wt.id = v_workflow_resolution.workflow_template_id
       LIMIT 1;

      IF COALESCE(v_template_status, '') <> 'active' THEN
        v_workflow_missing := v_workflow_missing || jsonb_build_array(
          jsonb_build_object('binding_key', v_binding.key, 'stage_key', v_stage.key)
        );
        v_blocking_findings := v_blocking_findings || jsonb_build_array(
          jsonb_build_object(
            'severity', 'blocking',
            'component', 'workflow_bindings',
            'code', 'inactive_workflow_template',
            'binding_key', v_binding.key,
            'stage_key', v_stage.key,
            'message', format(
              'Workflow binding %s/%s does not resolve to an active template for %s/%s.',
              v_binding.key,
              v_stage.key,
              v_scope_type,
              COALESCE(v_scope_id::text, 'global')
            )
          )
        );
        v_workflow_status := 'blocked';
      ELSE
        v_workflow_present_count := v_workflow_present_count + 1;
      END IF;
    END LOOP;
  END LOOP;

  v_plugin_status := public.onboarding_integration_plugin_readiness_v1(v_scope_type, v_scope_id);
  v_plugin_items := COALESCE(v_plugin_status->'items', '[]'::jsonb);
  v_plugin_findings := COALESCE(v_plugin_status->'blocking_findings', '[]'::jsonb);
  v_plugin_blocking_count := COALESCE((v_plugin_status->>'blocking_count')::int, 0);
  v_plugin_pending_count := COALESCE((v_plugin_status->>'pending_credentials_count')::int, 0);

  SELECT COUNT(*)
    INTO v_plugin_required_count
    FROM public.onboarding_integration_plugin_defaults d
   WHERE d.enabled = TRUE
     AND d.profile_key = v_integration_baseline_profile
     AND d.scope_type = v_scope_type;

  SELECT COUNT(*)
    INTO v_plugin_healthy_count
    FROM jsonb_array_elements(v_plugin_items) AS item(value)
   WHERE lower(COALESCE(item.value->>'status', '')) = 'healthy';

  v_label_status := public.onboarding_label_design_readiness_v1(v_scope_type, v_scope_id);
  v_label_findings := COALESCE(v_label_status->'blocking_findings', '[]'::jsonb);

  v_blocking_findings := v_blocking_findings || v_plugin_findings || v_label_findings;

  IF jsonb_array_length(v_blocking_findings) > 0 THEN
    v_overall_status := 'blocked';
  ELSIF v_plugin_pending_count > 0 THEN
    v_overall_status := 'pending_credentials';
  ELSIF COALESCE(v_label_status->>'status', '') = 'warning' THEN
    v_overall_status := 'warning';
  ELSE
    v_overall_status := 'healthy';
  END IF;

  RETURN jsonb_build_object(
    'scope_type', v_scope_type,
    'scope_id', v_scope_id,
    'organization_id', v_org_id,
    'generated_at', v_generated_at,
    'overall_status', v_overall_status,
    'healthy', v_overall_status = 'healthy',
    'settings_defaults', jsonb_build_object(
      'status', CASE
        WHEN v_settings_required_count = 0 OR jsonb_array_length(v_settings_missing) = 0 THEN 'healthy'
        ELSE 'blocked'
      END,
      'healthy', v_settings_required_count = 0 OR jsonb_array_length(v_settings_missing) = 0,
      'required_count', v_settings_required_count,
      'present_count', v_settings_present_count,
      'missing_categories', v_settings_missing
    ),
    'workflow_bindings', jsonb_build_object(
      'status', v_workflow_status,
      'healthy', v_workflow_status IN ('healthy', 'not_applicable'),
      'baseline_profile', v_workflow_baseline_profile,
      'required_count', v_workflow_required_count,
      'present_count', v_workflow_present_count,
      'missing_stages', v_workflow_missing
    ),
    'integration_plugins', jsonb_build_object(
      'status', CASE
        WHEN v_plugin_blocking_count > 0 THEN 'blocked'
        WHEN v_plugin_pending_count > 0 THEN 'pending_credentials'
        ELSE 'healthy'
      END,
      'healthy', v_plugin_blocking_count = 0 AND v_plugin_pending_count = 0,
      'baseline_profile', v_integration_baseline_profile,
      'required_count', v_plugin_required_count,
      'healthy_count', v_plugin_healthy_count,
      'pending_credentials_count', v_plugin_pending_count,
      'blocking_count', v_plugin_blocking_count,
      'items', v_plugin_items
    ),
    'label_design', v_label_status - 'blocking_findings',
    'blocking_findings', v_blocking_findings
  );
END;
$function$;

-- 3. The access policy stays stored per scope: inheriting it would let role changes of an
--    organization reach its clients and senders, and who can do what must not change here.
DO $policy$
DECLARE
  v_row RECORD;
  v_value JSONB;
  v_scope TEXT;
BEGIN
  SELECT sv.value, sv.schema_version INTO STRICT v_row
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
   WHERE s.category = 'saas_onboarding_policy' AND s.scope_type = 'global'
     FOR UPDATE OF s;
  v_value := v_row.value;
  FOREACH v_scope IN ARRAY ARRAY['tenant', 'client', 'sender'] LOOP
    IF NOT COALESCE(v_value #> ARRAY['materialize_defaults', v_scope, 'include_categories'] ? 'access_control_policy', FALSE) THEN
      v_value := public.jsonb_deep_merge(v_value, jsonb_build_object('materialize_defaults', jsonb_build_object(v_scope,
        jsonb_build_object('include_categories',
          COALESCE(v_value #> ARRAY['materialize_defaults', v_scope, 'include_categories'], '[]'::jsonb)
            || '["access_control_policy"]'::jsonb))));
    END IF;
  END LOOP;
  IF v_value IS DISTINCT FROM v_row.value THEN
    PERFORM public.upsert_settings_value_v1(
      'saas_onboarding_policy', 'global', NULL::uuid, v_value,
      'migration:20261225180200_inherit_platform_settings_v1.sql', v_row.schema_version,
      'New organizations, clients and senders store their access policy and inherit the rest');
  END IF;
END;
$policy$;

-- 4. Stop using old copies, only where nobody chose the value and removing it changes nothing:
--    every version came from onboarding or a migration, the value equals the platform default, and
--    no broader scope would answer instead. All other copies stay.
DO $copies$
DECLARE
  v_policy JSONB := public.resolve_saas_onboarding_policy_v1();
  v_removed BIGINT;
BEGIN
  LOCK TABLE public.settings IN SHARE ROW EXCLUSIVE MODE;

  CREATE TEMP TABLE inherited_settings_copies ON COMMIT DROP AS
  SELECT s.id, s.category, s.scope_type, s.scope_id, s.scope_hash,
         COALESCE(c.organization_id, s.scope_id) AS organization_id, sd.client_id
    FROM public.settings s
    JOIN public.settings_category_registry r ON r.category = s.category AND r.requires_global_default
    JOIN public.settings g ON g.category = s.category AND g.scope_type = 'global' AND g.cached_value = s.cached_value
    LEFT JOIN public.senders sd ON s.scope_type = 'sender' AND sd.id = s.scope_id
    LEFT JOIN public.clients c ON c.id = COALESCE(sd.client_id, CASE WHEN s.scope_type = 'client' THEN s.scope_id END)
   WHERE s.scope_type IN ('tenant', 'client', 'sender')
     AND NOT COALESCE(v_policy #> ARRAY['materialize_defaults', s.scope_type, 'include_categories'] ? s.category, FALSE)
     AND NOT COALESCE(v_policy #> ARRAY['materialize_defaults', s.scope_type, 'category_value_overrides'] ? s.category, FALSE)
     AND NOT EXISTS (
       SELECT 1 FROM public.settings_versions v
        WHERE v.category = s.category AND v.scope_type = s.scope_type AND v.scope_id = s.scope_id
          AND (v.requested_by IS NOT NULL OR v.approved_by IS NOT NULL
            OR (COALESCE(v.change_reason, '') NOT LIKE 'Onboarding bootstrap (%'
              AND NOT COALESCE(starts_with(v.system_actor, 'migration:'), FALSE)))
     )
     -- Received webhooks and started workflows keep a link to the setting that decided them.
     AND NOT EXISTS (SELECT 1 FROM public.webhook_inbox w WHERE w.policy_settings_id = s.id)
     AND NOT EXISTS (SELECT 1 FROM public.workflow_binding_dispatches d WHERE d.settings_id = s.id);
  DELETE FROM pg_temp.inherited_settings_copies x
   WHERE EXISTS (
     SELECT 1 FROM public.settings s
      WHERE s.category = x.category
        AND ((x.scope_type IN ('client', 'sender') AND s.scope_type = 'tenant' AND s.scope_id = x.organization_id)
          OR (x.scope_type = 'sender' AND s.scope_type = 'client' AND s.scope_id = x.client_id))
        AND NOT EXISTS (SELECT 1 FROM pg_temp.inherited_settings_copies k WHERE k.id = s.id)
   );
  DELETE FROM public.settings s USING pg_temp.inherited_settings_copies x WHERE s.id = x.id;
  GET DIAGNOSTICS v_removed = ROW_COUNT;
  UPDATE public.settings_versions v
     SET effective_until = GREATEST(clock_timestamp(), v.effective_from + INTERVAL '1 microsecond')
    FROM pg_temp.inherited_settings_copies x
   WHERE v.category = x.category AND v.scope_type = x.scope_type AND v.scope_id = x.scope_id
     AND v.scope_hash = x.scope_hash AND v.effective_until IS NULL;
  RAISE NOTICE 'inherited settings: % unchanged copies removed, % own values kept', v_removed,
    (SELECT count(*) FROM public.settings WHERE scope_type IN ('tenant', 'client', 'sender'));
END;
$copies$;

COMMIT;
