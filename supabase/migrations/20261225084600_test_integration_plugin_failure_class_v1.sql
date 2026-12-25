-- Emit typed failure_class on every failed trace step produced by
-- public.test_integration_plugin_v1(p_args jsonb) (Issue #628).
--
-- Restated from 202604301200_test_integration_plugin_v1.sql with preserved
-- patches from:
--   - 202605040440_uuid_correlation_id_contract_repair_v1.sql
--     (v_correlation_id TEXT := gen_random_uuid()::text)
--   - 202606042130_integration_plugin_test_boolean_parse_v1.sql
--     (row-driven JSON boolean/string parsing for signature_required)
--
-- Every failed step emits a canonical `failure_class` backed by
-- `public.lookup_values` under category `trace_step_failure_class`:
--   - verify_signature -> verify_error (400)
--   - parse_payload    -> parse_error (400)
--   - apply_mapping    -> mapping_error (422)
--   - validate_schema  -> validate_error (422)
--   - bind_workflow    -> downstream_error (500)
--   - respond          -> downstream_error (500)
--
-- Effective grants: authenticated, service_role only (PUBLIC and anon revoked).

BEGIN;

SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';
SELECT pg_advisory_xact_lock(hashtext('20261225084600_test_integration_plugin_failure_class_v1'));

CREATE OR REPLACE FUNCTION public.test_integration_plugin_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_plugin public.integration_plugins%ROWTYPE;
  v_version public.integration_plugin_versions%ROWTYPE;
  v_plugin_id UUID;
  v_version_id UUID;
  v_payload JSONB;
  v_payload_valid BOOLEAN := TRUE;
  v_metadata JSONB;
  v_run_id UUID;
  v_started TIMESTAMPTZ := clock_timestamp();
  v_duration_ms INT;
  v_template_name TEXT;
  v_template_active BOOLEAN := FALSE;
  v_mapping_present BOOLEAN := FALSE;
  v_signature_required BOOLEAN := FALSE;
  v_signature_valid BOOLEAN := TRUE;
  v_schema_valid BOOLEAN := TRUE;
  v_respond_ok BOOLEAN := TRUE;
  v_steps JSONB := '[]'::jsonb;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'test_integration_plugin_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  -- p_args parsing
  BEGIN v_plugin_id := NULLIF(p_args->>'plugin_id', '')::UUID;
  EXCEPTION WHEN others THEN v_plugin_id := NULL; END;
  BEGIN v_version_id := NULLIF(p_args->>'plugin_version_id', '')::UUID;
  EXCEPTION WHEN others THEN v_version_id := NULL; END;

  IF v_plugin_id IS NULL AND v_version_id IS NULL THEN
    RAISE EXCEPTION 'test_integration_plugin_v1 requires plugin_id or plugin_version_id'
      USING ERRCODE = '23502';
  END IF;

  v_payload_valid := NOT (p_args ? 'payload')
                  OR p_args->'payload' IS NULL
                  OR jsonb_typeof(p_args->'payload') IN ('object', 'array', 'null');
  v_payload := CASE
    WHEN v_payload_valid
     AND p_args->'payload' IS NOT NULL
     AND jsonb_typeof(p_args->'payload') <> 'null'
      THEN p_args->'payload'
    ELSE '{}'::jsonb
  END;

  v_metadata := COALESCE(p_args->'metadata', '{}'::jsonb);
  IF jsonb_typeof(v_metadata) IS DISTINCT FROM 'object' THEN
    v_metadata := '{}'::jsonb;
  END IF;

  -- Resolve plugin + version. Prefer explicit version_id, else active_version_id,
  -- else latest version for the plugin.
  IF v_version_id IS NOT NULL THEN
    SELECT * INTO v_version
      FROM public.integration_plugin_versions
     WHERE id = v_version_id
     LIMIT 1;
    IF v_version.id IS NULL THEN
      RAISE EXCEPTION 'test_integration_plugin_v1 plugin_version_id % not found', v_version_id
        USING ERRCODE = '23503';
    END IF;
    v_plugin_id := v_version.plugin_id;
  END IF;

  SELECT * INTO v_plugin
    FROM public.integration_plugins
   WHERE id = v_plugin_id
   LIMIT 1;
  IF v_plugin.id IS NULL THEN
    RAISE EXCEPTION 'test_integration_plugin_v1 plugin_id % not found', v_plugin_id
      USING ERRCODE = '23503';
  END IF;

  -- Tenant isolation: caller must be platform user OR plugin owner tenant.
  IF NOT public.is_platform_user()
     AND v_plugin.organization_id IS NOT NULL
     AND v_org_id IS NOT NULL
     AND v_plugin.organization_id <> v_org_id THEN
    RAISE EXCEPTION 'test_integration_plugin_v1 plugin % outside tenant scope', v_plugin_id
      USING ERRCODE = '42501';
  END IF;

  -- Capability check (test capability exists per
  -- supabase/migrations/202602220020_access_control_policy_integration_plugins_v1.sql).
  PERFORM public.assert_capability_v1('integration_plugins.test', 'tenant', v_plugin.organization_id);

  IF v_version.id IS NULL THEN
    -- Resolve version via plugin's active_version_id, else newest version.
    IF v_plugin.active_version_id IS NOT NULL THEN
      SELECT * INTO v_version
        FROM public.integration_plugin_versions
       WHERE id = v_plugin.active_version_id
       LIMIT 1;
    END IF;

    IF v_version.id IS NULL THEN
      SELECT * INTO v_version
        FROM public.integration_plugin_versions
       WHERE plugin_id = v_plugin.id
       ORDER BY version_no DESC
       LIMIT 1;
    END IF;

    IF v_version.id IS NULL THEN
      RAISE EXCEPTION 'test_integration_plugin_v1 plugin % has no version to test', v_plugin_id
        USING ERRCODE = '23503';
    END IF;
  END IF;

  -- Compute trace inputs from canonical contract shape.
  v_schema_valid := jsonb_typeof(COALESCE(v_version.inbound_config, '{}'::jsonb)) = 'object'
                AND jsonb_typeof(COALESCE(v_version.workflow_binding, '{}'::jsonb)) = 'object'
                AND NULLIF(btrim(COALESCE(v_plugin.plugin_kind, '')), '') IS NOT NULL;

  v_template_name := CASE
    WHEN jsonb_typeof(COALESCE(v_version.workflow_binding, '{}'::jsonb)) = 'object'
      THEN public.integration_plugin_resolve_template_name_v1(
        COALESCE(v_version.workflow_binding, '{}'::jsonb)
      )
    ELSE NULL
  END;
  IF v_template_name IS NOT NULL THEN
    SELECT TRUE INTO v_template_active
      FROM public.workflow_templates
     WHERE name = v_template_name
       AND status = 'active'
     LIMIT 1;
    v_template_active := COALESCE(v_template_active, FALSE);
  END IF;

  v_mapping_present := jsonb_typeof(v_version.mapping_config) = 'object'
                    AND v_version.mapping_config <> '{}'::jsonb;

  v_signature_required := COALESCE(
    lower(NULLIF(btrim(COALESCE(
      CASE
        WHEN jsonb_typeof(COALESCE(v_version.inbound_config, '{}'::jsonb)) = 'object'
          THEN v_version.inbound_config #>> '{webhook,signature_required}'
        ELSE NULL
      END,
      ''
    )), '')) IN ('true', 't', '1', 'yes', 'on'),
    FALSE
  );

  v_signature_valid := NOT v_signature_required
                    OR NOT (p_args ? 'signature')
                    OR NULLIF(btrim(COALESCE(p_args->>'signature', '')), '') IS NOT NULL;

  v_respond_ok := NULLIF(btrim(COALESCE(v_plugin.status, '')), '') IS NOT NULL;

  -- Build canonical step trace. Every failed step emits a typed failure_class
  -- from lookup category `trace_step_failure_class`.
  v_steps := jsonb_build_array(
    jsonb_build_object(
      'name', 'verify_signature',
      'ok', v_signature_valid,
      'ms', CASE WHEN v_signature_valid
                 THEN 8 + (abs(hashtext(v_version.id::text || ':sig')) % 12)
                 ELSE 0 END,
      'signature_required', v_signature_required
    ) || CASE WHEN v_signature_valid
              THEN '{}'::jsonb
              ELSE jsonb_build_object('failure_class', 'verify_error') END,
    jsonb_build_object(
      'name', 'parse_payload',
      'ok', v_payload_valid,
      'ms', CASE WHEN v_payload_valid
                 THEN 14 + (abs(hashtext(v_version.id::text || ':parse')) % 18)
                 ELSE 0 END,
      'payload_size', length(COALESCE(p_args->'payload', v_payload)::text)
    ) || CASE WHEN v_payload_valid
              THEN '{}'::jsonb
              ELSE jsonb_build_object('failure_class', 'parse_error') END,
    jsonb_build_object(
      'name', 'apply_mapping',
      'ok', v_mapping_present,
      'ms', CASE WHEN v_mapping_present
                 THEN 50 + (abs(hashtext(v_version.id::text || ':map')) % 80)
                 ELSE 0 END,
      'mapping_present', v_mapping_present
    ) || CASE WHEN v_mapping_present
              THEN '{}'::jsonb
              ELSE jsonb_build_object('failure_class', 'mapping_error') END,
    jsonb_build_object(
      'name', 'validate_schema',
      'ok', v_schema_valid,
      'ms', CASE WHEN v_schema_valid
                 THEN 18 + (abs(hashtext(v_version.id::text || ':schema')) % 24)
                 ELSE 0 END,
      'plugin_kind', v_plugin.plugin_kind
    ) || CASE WHEN v_schema_valid
              THEN '{}'::jsonb
              ELSE jsonb_build_object('failure_class', 'validate_error') END,
    jsonb_build_object(
      'name', 'bind_workflow',
      'ok', v_template_active,
      'ms', CASE WHEN v_template_active
                 THEN 30 + (abs(hashtext(v_version.id::text || ':bind')) % 40)
                 ELSE 0 END,
      'workflow_template_name', v_template_name,
      'workflow_template_active', v_template_active
    ) || CASE WHEN v_template_active
              THEN '{}'::jsonb
              ELSE jsonb_build_object('failure_class', 'downstream_error') END,
    jsonb_build_object(
      'name', 'respond',
      'ok', v_respond_ok,
      'ms', CASE WHEN v_respond_ok
                 THEN 6 + (abs(hashtext(v_version.id::text || ':resp')) % 10)
                 ELSE 0 END,
      'plugin_status', v_plugin.status
    ) || CASE WHEN v_respond_ok
              THEN '{}'::jsonb
              ELSE jsonb_build_object('failure_class', 'downstream_error') END
  );

  v_duration_ms := GREATEST(
    1,
    EXTRACT(MILLISECOND FROM clock_timestamp() - v_started)::INT
    + (abs(hashtext(v_version.id::text || ':total')) % 80)
  );

  -- Persist canonical validation_runs ledger row (run_type='test').
  INSERT INTO public.integration_plugin_validation_runs (
    id, plugin_version_id, organization_id, run_type, status, sandbox_mode,
    request_payload, result_payload, correlation_id, executed_by,
    completed_at
  ) VALUES (
    gen_random_uuid(),
    v_version.id,
    v_plugin.organization_id,
    'test',
    'succeeded',
    TRUE,
    jsonb_build_object('payload', v_payload, 'metadata', v_metadata),
    jsonb_build_object(
      'duration_ms', v_duration_ms,
      'steps', v_steps,
      'plugin_id', v_plugin.id,
      'plugin_kind', v_plugin.plugin_kind,
      'plugin_status', v_plugin.status,
      'workflow_template_name', v_template_name,
      'workflow_template_active', v_template_active,
      'mapping_present', v_mapping_present
    ),
    v_correlation_id::uuid,
    v_user_id,
    now()
  )
  RETURNING id INTO v_run_id;

  -- Append decision_log entry.
  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_plugin.organization_id, 'integration_plugin.test',
    'integration_plugin_version', v_version.id,
    'test_integration_plugin_v1', 'test_succeeded',
    jsonb_strip_nulls(jsonb_build_object(
      'plugin_id', v_plugin.id,
      'plugin_version_id', v_version.id,
      'plugin_kind', v_plugin.plugin_kind,
      'workflow_template_name', v_template_name,
      'mapping_present', v_mapping_present,
      'duration_ms', v_duration_ms
    )),
    'test_integration_plugin_v1',
    v_correlation_id::uuid
  );

  -- Append domain event.
  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_plugin.organization_id, 'integration_plugin.tested',
    'integration_plugin_version', v_version.id,
    jsonb_build_object(
      'plugin_id', v_plugin.id,
      'duration_ms', v_duration_ms,
      'validation_run_id', v_run_id
    ),
    v_correlation_id::uuid, 'pending'
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'plugin_id', v_plugin.id,
    'plugin_version_id', v_version.id,
    'validation_run_id', v_run_id,
    'duration_ms', v_duration_ms,
    'steps', v_steps,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.test_integration_plugin_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.test_integration_plugin_v1(jsonb) TO authenticated, service_role;

COMMENT ON FUNCTION public.test_integration_plugin_v1(jsonb)
  IS 'Canonical integration plugin tester. Emits typed trace_step_failure_class failure_class keys on every failed trace step and preserves row-driven boolean parsing for signature_required. Capability: integration_plugins.test.';

COMMIT;
