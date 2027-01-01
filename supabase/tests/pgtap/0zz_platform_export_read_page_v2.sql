BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SET LOCAL timezone TO 'UTC';
SELECT no_plan();

SELECT is(has_function_privilege(r, 'api.platform_export_read_page_v2(uuid,uuid,text,text,integer)', 'EXECUTE'),
  r = 'service_role', r || ' has the expected v2 read privilege')
FROM unnest(ARRAY['anon','authenticated','ui_rpc_executor','edge_api_caller_role','service_role']) r;

CREATE FUNCTION pg_temp.check_full_key_export() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  org uuid := gen_random_uuid();
  other_org uuid := gen_random_uuid();
  actor uuid := gen_random_uuid();
  job uuid := gen_random_uuid();
  a uuid := gen_random_uuid();
  b uuid := gen_random_uuid();
  outsider uuid := gen_random_uuid();
  zero_id uuid := '00000000-0000-0000-0000-000000000000';
  prefix text := left(gen_random_uuid()::text, 33);
  tied uuid := (prefix || '199')::uuid;
  instant timestamptz := date_trunc('month', statement_timestamp()) + interval '1 day 0.1 seconds';
  ds text;
  cursor_text text;
  result jsonb;
  first_page jsonb;
  last_page jsonb;
  exported jsonb;
  expected_keys jsonb;
  actual_keys jsonb;
  bad text;
  read_sql constant text := 'SELECT api.platform_export_read_page_v2(%L,%L,%L,%L,200)';
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
    SELECT id, 'Synthetic export org', 'export-' || id FROM unnest(ARRAY[org,other_org]) id;
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO auth.users (id, email) VALUES (actor, actor || '@example.test');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
    VALUES (actor, org, actor || '@example.test', 'Synthetic staff', 'super_admin', 'active', 'platform')
    ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type,
      status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;
  INSERT INTO public.clients (id, organization_id, name, slug, status)
    SELECT id, CASE WHEN id = outsider THEN other_org ELSE org END, 'Export ' || id, 'export-' || id, 'active'
    FROM unnest(ARRAY[a,b,outsider]) id;

  -- Insert in reverse order. The zero UUID and 198 lower IDs precede the split.
  CREATE TEMP TABLE export_seed ON COMMIT DROP AS
    SELECT n, CASE WHEN n = 0 THEN zero_id ELSE (prefix || lpad(least(n,199)::text,3,'0'))::uuid END AS id,
      org AS organization_id, CASE WHEN n = 200 THEN greatest(a,b) ELSE least(a,b) END AS client_id,
      CASE WHEN n = 200 THEN instant + interval '1 microsecond' ELSE instant END AS captured_at
    FROM generate_series(0,200) n
    UNION ALL SELECT 201, gen_random_uuid(), other_org, outsider, instant;
  INSERT INTO public.addresses (id, organization_id, client_id, raw_input, city, province, validation_status)
    SELECT id, organization_id, client_id, 'Synthetic address ' || n, 'Riyadh', 'Riyadh', 'valid'
    FROM export_seed ORDER BY n DESC;
  INSERT INTO public.shipments (id, organization_id, client_id, service_type, tracking_number, status,
    declared_value, special_instructions, metadata)
    SELECT id, organization_id, client_id, 'delivery', 'TEST-' || job || '-' || n, 'pending',
      9007199254740993.000000000000000001, 'Synthetic note', '{"nested":{"phone":"synthetic"}}'
    FROM export_seed ORDER BY n DESC;
  INSERT INTO public.scan_events (id, organization_id, scan_type, barcode, captured_at, metadata)
    SELECT id, organization_id, 'pickup', 'scan-' || n, captured_at, '{"private":"synthetic"}'
    FROM export_seed ORDER BY n DESC;

  INSERT INTO public.platform_export_jobs (id, requested_by, ticket_reference, reason, redaction_policy, status, started_at)
    VALUES (job, actor, 'Synthetic', 'Full key regression', 'strict', 'processing', statement_timestamp());
  INSERT INTO public.platform_export_job_tenants (job_id, organization_id) VALUES (job, org);
  INSERT INTO public.platform_export_job_datasets (job_id, dataset)
    SELECT job, d FROM unnest(ARRAY['addresses','shipments','scan_events','clients']) d;

  SET LOCAL ROLE service_role;
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  RETURN NEXT throws_ok(format(read_sql,job,org,'clients',NULL), '42501','export_worker_required',
    'an execute grant without a worker claim cannot read');
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  RETURN NEXT throws_ok(format(read_sql,gen_random_uuid(),org,'clients',NULL), '22023','export_job_not_processing',
    'unclaimed job is refused');
  RETURN NEXT throws_ok(format(read_sql,job,other_org,'addresses',NULL), '42501','export_scope_not_selected',
    'unselected tenant is refused');
  RETURN NEXT throws_ok(format(read_sql,job,org,'users',NULL), '42501','export_scope_not_selected',
    'unselected dataset is refused');
  RETURN NEXT throws_ok(format('SELECT api.platform_export_read_page_v2(%L,%L,''clients'',NULL,201)',job,org),
    '22023','export_page_limit','page size is bounded');
  result := api.platform_export_read_page_v2(job, org, 'clients', NULL, 1);
  RETURN NEXT is(result->>'next', least(a,b)::text, 'a single-key cursor is the native UUID text');
  RETURN NEXT ok(NOT ((result->>'page')::jsonb #> '{rows,0}' ? 'name'), 'strict policy removes client names');
  result := api.platform_export_read_page_v2(job, org, 'clients', result->>'next');
  RETURN NEXT is((result->>'page')::jsonb #>> '{rows,0,id}', greatest(a,b)::text, 'unique IDs resume normally');
  RETURN NEXT is(result->'next', 'null'::jsonb, 'unique IDs terminate');

  FOREACH ds IN ARRAY ARRAY['addresses','shipments','scan_events'] LOOP
    RESET ROLE;
    SELECT jsonb_agg(jsonb_build_array(id, CASE WHEN ds = 'scan_events' THEN to_jsonb(captured_at)
      ELSE to_jsonb(client_id) END) ORDER BY n) INTO expected_keys FROM export_seed WHERE organization_id = org;
    SET LOCAL ROLE service_role;
    RETURN NEXT throws_ok(format('SELECT api.platform_export_read_page_v1(%L,%L,%L,NULL,200)',job,org,ds),
      '22023','export_cursor_ambiguous',ds || ' v1 still refuses the split');
    result := api.platform_export_read_page_v2(job, org, ds);
    first_page := (result->>'page')::jsonb;
    cursor_text := result->>'next';
    RETURN NEXT is(jsonb_array_length(first_page->'rows'), 200, ds || ' first page is full');
    RETURN NEXT is(first_page #>> '{rows,0,id}', zero_id::text, ds || ' starts with zero UUID');
    RETURN NEXT is(cursor_text, CASE WHEN ds = 'scan_events'
      THEN jsonb_build_object('id', tied, 'organization_id', org, 'captured_at', instant)::text
      ELSE jsonb_build_object('id', tied, 'client_id', least(a,b))::text END, ds || ' uses row 200 full key');
    result := api.platform_export_read_page_v2(job, org, ds, cursor_text);
    last_page := (result->>'page')::jsonb;
    RETURN NEXT is(jsonb_array_length(last_page->'rows'), 1, ds || ' second page has exactly one row');
    RETURN NEXT is(result->'next', 'null'::jsonb, ds || ' ends after row 201');
    exported := (first_page->'rows') || (last_page->'rows');
    SELECT jsonb_agg(jsonb_build_array(r->'id', CASE WHEN ds = 'scan_events' THEN r->'captured_at'
      ELSE r->'client_id' END) ORDER BY pos) INTO actual_keys
      FROM jsonb_array_elements(exported) WITH ORDINALITY AS rows_out(r,pos);
    RETURN NEXT is(actual_keys, expected_keys, ds || ' returns all 201 keys exactly once in native order');
    RETURN NEXT ok((SELECT bool_and(r->>'organization_id' = org::text AND NOT r ?| ARRAY[
      'metadata','raw_input','city','special_instructions','coordinates','latitude','longitude','row_cursor'])
      FROM jsonb_array_elements(exported) r), ds || ' enforces tenant scope and redaction on both pages');
    RETURN NEXT ok((first_page - ARRAY['tenant_id','dataset','rows']) = '{}'::jsonb
      AND (last_page - ARRAY['tenant_id','dataset','rows']) = '{}'::jsonb, ds || ' excludes transport metadata');
    IF ds = 'shipments' THEN
      RETURN NEXT ok(position('9007199254740993.000000000000000001' IN result->>'page') > 0,
        'serialized shipment retains numeric precision');
    END IF;
  END LOOP;

  RETURN NEXT throws_ok(format(read_sql,job,org,'addresses',
    jsonb_build_object('id',tied,'client_id',outsider)::text), '22023','export_cursor_invalid',
    'a cursor from a foreign client cannot skip rows');
  FOREACH bad IN ARRAY ARRAY['{','{}',tied::text,
    jsonb_build_object('id',tied,'organization_id',other_org,'captured_at',instant)::text,
    jsonb_build_object('id',tied,'organization_id',org,'captured_at','now')::text,
    jsonb_build_object('id',tied,'organization_id',org,'captured_at',NULL)::text,
    jsonb_build_object('id',tied,'organization_id',org,'captured_at',instant,'metadata',1)::text] LOOP
    RETURN NEXT throws_ok(format(read_sql,job,org,'scan_events',bad), '22023','export_cursor_invalid',
      'malformed or foreign cursor is refused');
  END LOOP;
  RESET ROLE;
  UPDATE public.platform_export_redaction_policies SET removed_fields = array_append(removed_fields,'client_id')
    WHERE policy_key = 'strict';
  SET LOCAL ROLE service_role;
  RETURN NEXT throws_ok(format(read_sql,job,org,'shipments',NULL), '22023','export_key_not_safe',
    'a policy-hidden key cannot be returned through a cursor');
  RESET ROLE;
  UPDATE public.platform_export_redaction_policies SET active = false WHERE policy_key = 'strict';
  SET LOCAL ROLE service_role;
  RETURN NEXT throws_ok(format(read_sql,job,org,'scan_events',cursor_text), '22023','redaction_policy_unknown',
    'policy deactivation stops continuation');
  RESET ROLE;
  UPDATE public.platform_export_redaction_policies SET active = true WHERE policy_key = 'strict';
  UPDATE public.users SET user_type = 'ops_admin' WHERE id = actor;
  SET LOCAL ROLE service_role;
  RETURN NEXT throws_ok(format(read_sql,job,org,'scan_events',cursor_text), '42501','export_scope_unavailable',
    'revocation stops continuation');
  RESET ROLE;
END;
$test$;
SELECT * FROM pg_temp.check_full_key_export();
SELECT * FROM finish();
ROLLBACK;
