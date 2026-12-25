-- pgTAP: trace_step_failure_class lookup catalog + test_integration_plugin_v1
-- typed failure_class emission across every failure path (Issue #628).

SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(13);

-- 1) Lookup definition exists with canonical governance metadata.
SELECT ok(
  EXISTS (
    SELECT 1
      FROM public.lookup_definitions
     WHERE category = 'trace_step_failure_class'
       AND owner_role = 'engineering'
       AND approval_policy = 'tier_1'
       AND is_mutable IS FALSE
  ),
  'trace_step_failure_class lookup definition exists for live Console hydration'
);

-- 2) Active lookup values match canonical failure classes in sort order.
SELECT is(
  (
    SELECT string_agg(lv.value, ',' ORDER BY lv.sort_order)
      FROM public.lookup_values lv
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'trace_step_failure_class'
       AND lv.status = 'active'
  ),
  'parse_error,verify_error,mapping_error,validate_error,downstream_error',
  'trace_step_failure_class active values match canonical taxonomy'
);

-- 3) Active lookup values carry canonical integer http_status metadata.
SELECT is(
  (
    SELECT string_agg(lv.metadata->>'http_status', ',' ORDER BY lv.sort_order)
      FROM public.lookup_values lv
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'trace_step_failure_class'
       AND lv.status = 'active'
  ),
  '400,400,422,422,500',
  'trace_step_failure_class active rows carry canonical metadata.http_status codes'
);

-- Seed isolated test fixtures for API lookup read + producer failure paths.
DO $$
DECLARE
  v_org UUID := 'f5f1ce00-6280-4c28-9a54-7a7a00062801';
  v_ops UUID := 'f5f1ce00-6280-4c28-9a54-7a7a00062802';
  v_tpl UUID := 'f5f1ce00-6280-4c28-9a54-7a7a00062803';
  v_plugin UUID := 'f5f1ce00-6280-4c28-9a54-7a7a00062804';
  v_ver_healthy UUID := 'f5f1ce00-6280-4c28-9a54-7a7a00062810';
  v_ver_no_mapping UUID := 'f5f1ce00-6280-4c28-9a54-7a7a00062811';
  v_ver_bad_schema UUID := 'f5f1ce00-6280-4c28-9a54-7a7a00062812';
  v_ver_no_workflow UUID := 'f5f1ce00-6280-4c28-9a54-7a7a00062813';
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';

  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Trace Failure Class Test Org', 'trace-failure-class-628')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.users (
    id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id, status
  ) VALUES (
    v_ops, v_org, 'trace-failure-class-ops@example.test',
    'Trace Failure Class Ops', 'ops_admin', 'tenant', NULL, 'active'
  ) ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.workflow_templates (id, name, version, status, scope_type, scope_id)
  VALUES (v_tpl, 'trace_failure_class_active_tpl_v1', 1, 'active', 'tenant', v_org)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.integration_plugins (
    id, organization_id, plugin_key, name, plugin_kind, status, rollout_tier
  ) VALUES (
    v_plugin, v_org, 'trace-failure-class-plugin-628',
    'Trace Failure Class Plugin', 'webhook', 'draft', 'standard'
  ) ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.integration_plugin_versions (
    id, plugin_id, organization_id, version_no, status, source_type,
    inbound_config, mapping_config, workflow_binding
  ) VALUES
    (
      v_ver_healthy, v_plugin, v_org, 1, 'draft', 'manual',
      '{"webhook":{"signature_required":true,"name":"fc-src-healthy"}}'::jsonb,
      '{"steps":[{"from":"a","to":"b"}]}'::jsonb,
      '{"template_name":"trace_failure_class_active_tpl_v1"}'::jsonb
    ),
    (
      v_ver_no_mapping, v_plugin, v_org, 2, 'draft', 'manual',
      '{"webhook":{"signature_required":false,"name":"fc-src-nomap"}}'::jsonb,
      '{}'::jsonb,
      '{"template_name":"trace_failure_class_active_tpl_v1"}'::jsonb
    ),
    (
      v_ver_bad_schema, v_plugin, v_org, 3, 'draft', 'manual',
      '[]'::jsonb,
      '{"steps":[{"from":"a","to":"b"}]}'::jsonb,
      '{"template_name":"trace_failure_class_active_tpl_v1"}'::jsonb
    ),
    (
      v_ver_no_workflow, v_plugin, v_org, 4, 'draft', 'manual',
      '{"webhook":{"signature_required":false,"name":"fc-src-nowf"}}'::jsonb,
      '{"steps":[{"from":"a","to":"b"}]}'::jsonb,
      '{"template_name":"missing_inactive_template_628"}'::jsonb
    )
  ON CONFLICT (id) DO NOTHING;

  PERFORM set_config('test.fc628_ops', v_ops::text, true);
  PERFORM set_config('test.fc628_ver_healthy', v_ver_healthy::text, true);
  PERFORM set_config('test.fc628_ver_no_mapping', v_ver_no_mapping::text, true);
  PERFORM set_config('test.fc628_ver_bad_schema', v_ver_bad_schema::text, true);
  PERFORM set_config('test.fc628_ver_no_workflow', v_ver_no_workflow::text, true);

  EXECUTE 'RESET ROLE';
END $$;

SELECT set_config('request.jwt.claim.sub', current_setting('test.fc628_ops'), true);
SELECT set_config(
  'request.jwt.claims',
  json_build_object(
    'sub', current_setting('test.fc628_ops'),
    'role', 'authenticated',
    'email', 'trace-failure-class-ops@example.test'
  )::text,
  true
);
SET LOCAL ROLE authenticated;

-- 4) api.list_lookup_values_v1 exposes trace_step_failure_class.
SELECT is(
  (
    SELECT string_agg(row.value, ',' ORDER BY row.sort_order)
      FROM api.list_lookup_values_v1('trace_step_failure_class') AS row
  ),
  'parse_error,verify_error,mapping_error,validate_error,downstream_error',
  'api.list_lookup_values_v1 exposes trace_step_failure_class to authenticated browser callers'
);

-- 5) api.list_lookup_values_catalog_json_v1 exposes trace_step_failure_class metadata.
SELECT is(
  api.list_lookup_values_catalog_json_v1(false) #>> '{trace_step_failure_class,0,metadata,http_status}',
  '400',
  'api.list_lookup_values_catalog_json_v1 hydrates trace_step_failure_class metadata.http_status'
);

RESET ROLE;

-- 6) Least privilege: anon cannot execute public.test_integration_plugin_v1.
SELECT ok(
  NOT has_function_privilege('anon', 'public.test_integration_plugin_v1(jsonb)', 'EXECUTE'),
  'anon does not have EXECUTE on public.test_integration_plugin_v1(jsonb)'
);

SET LOCAL ROLE authenticated;

-- 7) Healthy run: all steps ok and zero steps emit failure_class.
WITH run AS (
  SELECT api.test_integration_plugin_v1(jsonb_build_object(
    'plugin_version_id', current_setting('test.fc628_ver_healthy'),
    'payload', '{"event":{"type":"shipment.created"}}'::jsonb,
    'signature', 'sha256=valid-signature'
  )) AS res
)
SELECT ok(
  NOT EXISTS (
    SELECT 1
      FROM run, jsonb_array_elements(run.res->'steps') AS step
     WHERE (step->>'ok')::boolean IS NOT TRUE
        OR step ? 'failure_class'
  ),
  'healthy plugin test trace has all steps ok and omits failure_class'
);

-- 8) Failure path: verify_signature -> verify_error.
WITH run AS (
  SELECT api.test_integration_plugin_v1(jsonb_build_object(
    'plugin_version_id', current_setting('test.fc628_ver_healthy'),
    'payload', '{"event":{"type":"shipment.created"}}'::jsonb,
    'signature', ''
  )) AS res
),
step AS (
  SELECT elem
    FROM run, jsonb_array_elements(run.res->'steps') AS elem
   WHERE elem->>'name' = 'verify_signature'
)
SELECT is(
  (SELECT jsonb_build_object('ok', elem->'ok', 'failure_class', elem->'failure_class') FROM step),
  '{"ok":false,"failure_class":"verify_error"}'::jsonb,
  'verify_signature failure emits failure_class=verify_error'
);

-- 9) Failure path: parse_payload -> parse_error.
WITH run AS (
  SELECT api.test_integration_plugin_v1(jsonb_build_object(
    'plugin_version_id', current_setting('test.fc628_ver_healthy'),
    'payload', to_jsonb('not-a-json-object'::text)
  )) AS res
),
step AS (
  SELECT elem
    FROM run, jsonb_array_elements(run.res->'steps') AS elem
   WHERE elem->>'name' = 'parse_payload'
)
SELECT is(
  (SELECT jsonb_build_object('ok', elem->'ok', 'failure_class', elem->'failure_class') FROM step),
  '{"ok":false,"failure_class":"parse_error"}'::jsonb,
  'parse_payload failure emits failure_class=parse_error'
);

-- 10) Failure path: apply_mapping -> mapping_error.
WITH run AS (
  SELECT api.test_integration_plugin_v1(jsonb_build_object(
    'plugin_version_id', current_setting('test.fc628_ver_no_mapping'),
    'payload', '{"event":{"type":"shipment.created"}}'::jsonb
  )) AS res
),
step AS (
  SELECT elem
    FROM run, jsonb_array_elements(run.res->'steps') AS elem
   WHERE elem->>'name' = 'apply_mapping'
)
SELECT is(
  (SELECT jsonb_build_object('ok', elem->'ok', 'failure_class', elem->'failure_class') FROM step),
  '{"ok":false,"failure_class":"mapping_error"}'::jsonb,
  'apply_mapping failure emits failure_class=mapping_error'
);

-- 11) Failure path: validate_schema -> validate_error.
WITH run AS (
  SELECT api.test_integration_plugin_v1(jsonb_build_object(
    'plugin_version_id', current_setting('test.fc628_ver_bad_schema'),
    'payload', '{"event":{"type":"shipment.created"}}'::jsonb
  )) AS res
),
step AS (
  SELECT elem
    FROM run, jsonb_array_elements(run.res->'steps') AS elem
   WHERE elem->>'name' = 'validate_schema'
)
SELECT is(
  (SELECT jsonb_build_object('ok', elem->'ok', 'failure_class', elem->'failure_class') FROM step),
  '{"ok":false,"failure_class":"validate_error"}'::jsonb,
  'validate_schema failure emits failure_class=validate_error'
);

-- 12) Failure path: bind_workflow -> downstream_error.
WITH run AS (
  SELECT api.test_integration_plugin_v1(jsonb_build_object(
    'plugin_version_id', current_setting('test.fc628_ver_no_workflow'),
    'payload', '{"event":{"type":"shipment.created"}}'::jsonb
  )) AS res
),
step AS (
  SELECT elem
    FROM run, jsonb_array_elements(run.res->'steps') AS elem
   WHERE elem->>'name' = 'bind_workflow'
)
SELECT is(
  (SELECT jsonb_build_object('ok', elem->'ok', 'failure_class', elem->'failure_class') FROM step),
  '{"ok":false,"failure_class":"downstream_error"}'::jsonb,
  'bind_workflow failure emits failure_class=downstream_error'
);

-- 13) Every failed step across all failure paths carries a failure_class that
--     exists in public.lookup_values under trace_step_failure_class with an
--     integer metadata.http_status.
WITH all_runs AS (
  SELECT api.test_integration_plugin_v1(jsonb_build_object(
    'plugin_version_id', current_setting('test.fc628_ver_healthy'),
    'payload', '{"event":{"type":"shipment.created"}}'::jsonb,
    'signature', ''
  )) AS res
  UNION ALL
  SELECT api.test_integration_plugin_v1(jsonb_build_object(
    'plugin_version_id', current_setting('test.fc628_ver_healthy'),
    'payload', to_jsonb('scalar-invalid'::text)
  )) AS res
  UNION ALL
  SELECT api.test_integration_plugin_v1(jsonb_build_object(
    'plugin_version_id', current_setting('test.fc628_ver_no_mapping'),
    'payload', '{"event":{"type":"shipment.created"}}'::jsonb
  )) AS res
  UNION ALL
  SELECT api.test_integration_plugin_v1(jsonb_build_object(
    'plugin_version_id', current_setting('test.fc628_ver_bad_schema'),
    'payload', '{"event":{"type":"shipment.created"}}'::jsonb
  )) AS res
  UNION ALL
  SELECT api.test_integration_plugin_v1(jsonb_build_object(
    'plugin_version_id', current_setting('test.fc628_ver_no_workflow'),
    'payload', '{"event":{"type":"shipment.created"}}'::jsonb
  )) AS res
),
failed_steps AS (
  SELECT step->>'name' AS step_name, step->>'failure_class' AS failure_class
    FROM all_runs, jsonb_array_elements(all_runs.res->'steps') AS step
   WHERE (step->>'ok')::boolean IS FALSE
),
canonical_lookup AS (
  SELECT row.value, row.metadata
    FROM api.list_lookup_values_v1('trace_step_failure_class') AS row
)
SELECT ok(
  (SELECT count(*) FROM failed_steps) >= 5
  AND NOT EXISTS (
    SELECT 1
      FROM failed_steps fs
      LEFT JOIN canonical_lookup cl ON cl.value = fs.failure_class
     WHERE fs.failure_class IS NULL
        OR cl.value IS NULL
        OR jsonb_typeof(cl.metadata->'http_status') <> 'number'
  ),
  'every failed step emitted by test_integration_plugin_v1 carries a failure_class backed by trace_step_failure_class.metadata.http_status'
);

RESET ROLE;

SELECT * FROM finish();

ROLLBACK;
