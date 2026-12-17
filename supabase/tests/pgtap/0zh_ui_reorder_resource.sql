-- Test Suite: UI reorder resource RPC
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(9);

SELECT has_function(
  'public',
  'ui_reorder_resource_v1',
  ARRAY['text','text[]'],
  'ui_reorder_resource_v1 exists'
);

SELECT ok(
  EXISTS (
    SELECT 1
      FROM public.schema_registry
     WHERE category = 'ui_read_registry'
       AND schema #> '{properties,resources,items,properties,reorder,properties,order_column}' IS NOT NULL
  ),
  'ui_read_registry schema includes reorder config'
);

SELECT ok(
  EXISTS (
    SELECT 1
      FROM public.settings
     WHERE category = 'ui_read_registry'
       AND scope_type = 'global'
       AND scope_id IS NULL
       AND EXISTS (
         SELECT 1
           FROM jsonb_array_elements(cached_value->'resources') AS value
          WHERE value->>'key' = 'workflow_template_steps'
            AND value ? 'reorder'
       )
  ),
  'ui_read_registry includes workflow_template_steps reorder config'
);

SELECT ok(
  has_function_privilege(
    'authenticated',
    'public.ui_reorder_resource_v1(text,text[])',
    'EXECUTE'
  ),
  'authenticated can execute ui_reorder_resource_v1'
);

SELECT ok(
  NOT has_function_privilege(
    'anon',
    'public.ui_reorder_resource_v1(text,text[])',
    'EXECUTE'
  ),
  'anon cannot execute ui_reorder_resource_v1'
);

CREATE FUNCTION pg_temp.check_step_editor() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  org_id uuid := gen_random_uuid();
  editor_id uuid := gen_random_uuid();
  template_id uuid := gen_random_uuid();
  step_id uuid := gen_random_uuid();
  reorder_sql text := format(
    'SELECT api.ui_reorder_resource_v1(p_resource => %L, p_ids => ARRAY[%L]::text[])',
    'workflow_template_steps', step_id);
  result jsonb;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (org_id, 'Step editor fixture', 'step-editor-' || org_id);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (editor_id, org_id, editor_id || '@example.test', 'Step editor', 'ops_admin', 'active', 'tenant');
  INSERT INTO public.workflow_templates (id, name, status, version, scope_type, scope_id, created_by)
  VALUES (template_id, 'Reorder ' || template_id, 'draft', 1, 'tenant', org_id, editor_id);
  INSERT INTO public.workflow_template_steps (
    id, workflow_template_id, sequence_order, operation_name, operation_settings_category,
    handler_key, handler_version, transition_condition, condition_jsonlogic, metadata, enabled
  ) VALUES (
    step_id, template_id, 2, 'webhook.receive', 'workflow_binding_noop',
    'workflow_binding_noop', 'v1', 'success', '{}', '{"kind":"trigger"}', true
  );

  SET LOCAL ROLE anon;
  RETURN NEXT throws_ok(reorder_sql, '42501', 'permission denied for function ui_reorder_resource_v1',
    'Anonymous calls cannot reorder workflow steps');
  RESET ROLE;

  PERFORM set_config('request.jwt.claim.sub', editor_id::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', editor_id, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  EXECUTE reorder_sql INTO STRICT result;
  RETURN NEXT ok(result @> jsonb_build_object('status', 'reordered', 'count', 1, 'group_value', template_id::text),
    'The generated API wrapper reorders the complete group as the editor');
  RESET ROLE;
  RETURN NEXT is((SELECT sequence_order FROM public.workflow_template_steps WHERE id = step_id), 1,
    'The requested order is stored');

  -- Prove that the generated invoker depends on this exact implementation grant.
  REVOKE EXECUTE ON FUNCTION public.ui_reorder_resource_v1(text,text[]) FROM authenticated;
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(reorder_sql, '42501', 'permission denied for function ui_reorder_resource_v1',
    'The editor cannot reorder through the wrapper without implementation EXECUTE');
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.check_step_editor();
SELECT * FROM finish();
ROLLBACK;

