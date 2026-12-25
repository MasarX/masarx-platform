BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(8);

CREATE FUNCTION pg_temp.test_saved_matching_values()
RETURNS SETOF TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_actor UUID := gen_random_uuid();
  v_file JSONB;
  v_first JSONB;
  v_again JSONB;
  v_run public.tabular_import_runs;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Saved matching fixture', 'saved-matching-' || v_org::text);
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'Saved matching client', 'saved-matching-' || v_client::text, 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES (v_actor, v_org, v_actor::text || '@example.invalid', 'Saved matching operator', 'ops_admin', 'active', 'tenant', NULL);
  PERFORM set_config('request.jwt.claim.sub', v_actor::text, TRUE);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_actor, 'role', 'authenticated')::text, TRUE);

  -- "name" has the same name in the file and the record; the client and language are one value for every row.
  v_file := jsonb_build_object(
    'resource_key', 'recipients', 'write_mode', 'create', 'source_format', 'csv', 'source_file_name', 'saved-matching.csv',
    'header_fingerprint', 'mobile|name|reference',
    'headers', jsonb_build_array('Reference', 'name', 'Mobile'),
    'rows', jsonb_build_array(jsonb_build_object('Reference', 'saved-1', 'name', 'First recipient', 'Mobile', '+966512345601'))
  );

  SET LOCAL ROLE authenticated;
  v_first := api.tabular_import_prepare_v1(v_file || jsonb_build_object('rule_source', 'manual', 'rules', jsonb_build_array(
    jsonb_build_object('source_column', 'Reference', 'target_field', 'external_id', 'enabled', TRUE),
    jsonb_build_object('source_column', 'name', 'target_field', 'name', 'enabled', TRUE),
    jsonb_build_object('source_column', 'Mobile', 'target_field', 'phone_number', 'enabled', TRUE),
    jsonb_build_object('target_field', 'client_id', 'value_mode', 'fixed', 'fixed_value', v_client, 'enabled', TRUE),
    jsonb_build_object('target_field', 'preferred_language', 'value_mode', 'fixed', 'fixed_value', 'ar', 'enabled', TRUE)
  )));
  RETURN NEXT is((v_first->>'blocked_count')::int, 0, 'the matching works when entered by hand');
  PERFORM api.ui_start_tabular_import_run_v1((v_first->>'run_id')::uuid, '{"mode":"new","profile_name":"Saved matching"}');

  v_again := api.tabular_import_prepare_v1(v_file || jsonb_build_object('rows', jsonb_build_array(
    jsonb_build_object('Reference', 'saved-2', 'name', 'Second recipient', 'Mobile', '+966512345602'))));
  RETURN NEXT is(v_again->'profile'->>'profile_name', 'Saved matching', 'the next file with the same columns finds the saved matching');
  RETURN NEXT is((v_again->>'blocked_count')::int, 0, 'the saved matching blocks no row');
  RETURN NEXT is((v_again->>'will_create')::int, 1, 'the saved matching plans the new record');
  RETURN NEXT is(v_again->'unresolved_targets', '[]'::jsonb, 'no field is left without a value');
  RETURN NEXT is(jsonb_array_length(v_again->'resolved_rules'), 5, 'every saved rule is returned');
  RESET ROLE;

  SELECT * INTO STRICT v_run FROM public.tabular_import_runs WHERE id = (v_again->>'run_id')::uuid;
  RETURN NEXT is(v_run.summary->>'rule_source', 'profile', 'the run still records that a saved matching was used');
  RETURN NEXT ok(
    (SELECT to_jsonb(r)::text LIKE '%' || v_client::text || '%' FROM public.tabular_import_run_rows r WHERE r.run_id = v_run.id),
    'the staged row holds the value set for every row');
END;
$$;

SELECT * FROM pg_temp.test_saved_matching_values();
SELECT * FROM finish();
ROLLBACK;
