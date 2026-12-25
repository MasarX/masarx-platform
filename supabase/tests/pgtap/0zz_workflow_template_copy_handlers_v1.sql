BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(5);

CREATE FUNCTION pg_temp.test_copy_keeps_handlers()
RETURNS SETOF TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_org UUID := gen_random_uuid();
  v_actor UUID := gen_random_uuid();
  v_source UUID;
  v_copy UUID;
  v_other_org UUID := gen_random_uuid();
  v_foreign UUID := gen_random_uuid();
  v_steps TEXT := 'SELECT sequence_order, operation_name, next_operation_name, handler_key, handler_version, metadata, enabled
    FROM public.workflow_template_steps WHERE workflow_template_id = %L ORDER BY sequence_order';
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Workflow copy fixture', 'workflow-copy-' || v_org::text),
         (v_other_org, 'Other copy fixture', 'workflow-copy-' || v_other_org::text);
  INSERT INTO public.workflow_templates (id, name, status, version, scope_type, scope_id)
  VALUES (v_foreign, 'Foreign workflow ' || v_other_org::text, 'draft', 1, 'tenant', v_other_org);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES (v_actor, v_org, v_actor::text || '@example.invalid', 'Workflow copy operator', 'ops_admin', 'active', 'tenant', NULL);

  SELECT step.workflow_template_id INTO STRICT v_source
    FROM public.workflow_template_steps step
    JOIN public.workflow_templates template ON template.id = step.workflow_template_id AND template.scope_id IS NULL
   GROUP BY 1
   ORDER BY count(*) DESC, 1
   LIMIT 1;

  PERFORM set_config('request.jwt.claim.sub', v_actor::text, TRUE);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_actor, 'role', 'authenticated')::text, TRUE);
  SET LOCAL ROLE authenticated;
  v_copy := (api.ui_create_workflow_template_v1('Copied workflow ' || v_org::text, NULL, v_source)->>'workflow_template_id')::uuid;
  RETURN NEXT throws_like(
    format('SELECT api.ui_create_workflow_template_v1(%L, NULL, %L)', 'Taken workflow ' || v_org::text, v_foreign),
    '%clone template not found%', 'another company''s workflow cannot be copied');
  RESET ROLE;

  RETURN NEXT ok(v_copy IS NOT NULL, 'a workflow with steps can be copied');
  RETURN NEXT results_eq(format(v_steps, v_copy), format(v_steps, v_source), 'the copy has the same steps and handlers');
  RETURN NEXT is((SELECT metadata->>'source_template_id' FROM public.workflow_templates WHERE id = v_copy), v_source::text, 'the copy records where it came from');
  RETURN NEXT is((SELECT scope_id FROM public.workflow_templates WHERE id = v_copy), v_org, 'the copy belongs to the person''s company');
END;
$$;

SELECT * FROM pg_temp.test_copy_keeps_handlers();
SELECT * FROM finish();
ROLLBACK;
