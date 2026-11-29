BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(4);

CREATE FUNCTION pg_temp.test_tabular_import_required_scope_fields()
RETURNS SETOF TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_org UUID := gen_random_uuid();
  v_actor UUID := gen_random_uuid();
  v_registry JSONB;
  v_registry_version INT;
  v_payload JSONB;
  v_prepared JSONB;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Import scope fixture', 'import-scope-' || v_org::text);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES (v_actor, v_org, v_actor::text || '@example.invalid', 'Import scope operator', 'ops_admin', 'active', 'tenant', v_org);

  -- The shipped sender registry is read-only. Enable prepare for this test tenant with its existing scope columns.
  SELECT jsonb_set(sv.value, ARRAY['resources', (r.ordinal - 1)::text],
           r.value || '{"import":{"enabled":true},"columns":[{"key":"name","label":"Name","render_type":"text"}]}'::jsonb),
         sv.schema_version
    INTO STRICT v_registry, v_registry_version
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
    CROSS JOIN LATERAL jsonb_array_elements(sv.value->'resources') WITH ORDINALITY AS r(value, ordinal)
   WHERE s.category = 'ui_read_registry'
     AND s.scope_type = public.get_root_scope_type_key_v1()
     AND s.scope_id IS NULL
     AND r.value->>'key' = 'senders';
  PERFORM public.upsert_settings_value_v1(
    'ui_read_registry', 'tenant', v_org, v_registry, v_registry_version, 'Sender import prepare fixture'
  );

  PERFORM set_config('request.jwt.claim.sub', v_actor::text, TRUE);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_actor, 'role', 'authenticated')::text, TRUE);
  SET LOCAL ROLE authenticated;

  v_payload := jsonb_build_object(
    'scope_context', jsonb_build_object('tenant', v_org),
    'write_mode', 'create',
    'source_format', 'csv',
    'rule_source', 'manual'
  );
  v_prepared := api.tabular_import_prepare_v1(v_payload || jsonb_build_object(
    'resource_key', 'clients',
    'headers', jsonb_build_array('Name', 'Slug'),
    'rules', jsonb_build_array(
      jsonb_build_object('source_column', 'Name', 'target_field', 'name'),
      jsonb_build_object('source_column', 'Slug', 'target_field', 'slug')
    ),
    'rows', jsonb_build_array(jsonb_build_object('Name', 'Imported client', 'Slug', 'imported-' || v_org::text))
  ));
  RETURN NEXT is((v_prepared->>'will_create')::int, 1, 'tenant client dry run stages a row for creation');
  RETURN NEXT is(v_prepared->'unresolved_targets', '[]'::jsonb, 'client dry run does not require the generated id');

  v_prepared := api.tabular_import_prepare_v1(v_payload || jsonb_build_object(
    'resource_key', 'senders',
    'headers', jsonb_build_array('Name'),
    'rules', jsonb_build_array(jsonb_build_object('source_column', 'Name', 'target_field', 'name')),
    'rows', jsonb_build_array(jsonb_build_object('Name', 'Imported sender'))
  ));
  RETURN NEXT is((v_prepared->>'blocked_count')::int, 1, 'tenant sender dry run blocks the row without a client');
  RETURN NEXT is(v_prepared->'unresolved_targets', '["client_id"]'::jsonb, 'sender dry run requires the parent client id only');

  RESET ROLE;
END;
$$;

SELECT * FROM pg_temp.test_tabular_import_required_scope_fields();
SELECT * FROM finish();
ROLLBACK;
