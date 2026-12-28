-- pgTAP: signed-in users read import runs and rows but write them only through the import functions.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(34);

CREATE TEMP TABLE icw AS
SELECT gen_random_uuid() AS org, gen_random_uuid() AS client, gen_random_uuid() AS ops, gen_random_uuid() AS run, gen_random_uuid() AS run_row;
GRANT SELECT ON icw TO authenticated;
INSERT INTO organizations(id, name, slug) SELECT org, 'Import writes', 'icw-' || org FROM icw;
INSERT INTO clients(id, organization_id, name, slug, status) SELECT client, org, 'Client', 'icw-' || client, 'active' FROM icw;
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT ops, org, ops || '@example.test', 'Operator', 'ops_admin', 'active', 'tenant' FROM icw;
INSERT INTO tabular_import_runs(id, organization_id, resource_key, relation_name) SELECT run, org, 'recipients', 'public.recipients' FROM icw;
INSERT INTO tabular_import_run_rows(id, run_id, organization_id, row_number, action, execution_status)
SELECT run_row, run, org, 1, 'skip', 'skipped' FROM icw;

-- 1. Grants and policies.
SELECT ok(has_table_privilege('authenticated', t, 'SELECT'), 'authenticated reads ' || t)
  FROM unnest(ARRAY['public.tabular_import_runs', 'public.tabular_import_run_rows', 'api.tabular_import_runs', 'api.tabular_import_run_rows']) t;
SELECT ok(NOT has_table_privilege('authenticated', t, p), format('authenticated has no %s on %s', p, t))
  FROM unnest(ARRAY['public.tabular_import_runs', 'public.tabular_import_run_rows', 'api.tabular_import_runs', 'api.tabular_import_run_rows']) t,
       unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p;
SELECT ok(has_table_privilege('service_role', t, 'SELECT,INSERT,UPDATE'), 'service_role keeps its access to ' || t)
  FROM unnest(ARRAY['public.tabular_import_runs', 'public.tabular_import_run_rows']) t;
SELECT is((SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('tabular_import_runs', 'tabular_import_run_rows')
    AND cmd IN ('INSERT', 'UPDATE') AND 'authenticated' = ANY(roles) AND COALESCE(qual, 'false') = 'false' AND with_check = 'false'),
  4::bigint, 'the four client write policies deny every row');

-- 2. The same as an operator of the organization, on its own data.
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', ops, 'role', 'authenticated')::text, true),
       set_config('request.jwt.claim.sub', ops::text, true), set_config('request.jwt.claim.role', 'authenticated', true) FROM icw \gset
SET LOCAL ROLE authenticated;
SELECT ok(public.user_can_write(), 'the operator holds system.write');
SELECT is((SELECT count(*) FROM api.tabular_import_runs r JOIN icw ON r.id = icw.run), 1::bigint, 'the operator reads a run of its organization');
SELECT is((SELECT count(*) FROM api.tabular_import_run_rows r JOIN icw ON r.id = icw.run_row), 1::bigint, 'the operator reads the rows of that run');
SELECT throws_ok(format('INSERT INTO api.tabular_import_runs(organization_id, resource_key, relation_name) VALUES (%L, ''recipients'', ''public.recipients'')', org),
  '42501', NULL, 'the operator cannot store a run') FROM icw;
SELECT throws_ok(format('UPDATE api.tabular_import_runs SET profile_name = ''x'' WHERE id = %L', run), '42501', NULL, 'the operator cannot change a run') FROM icw;
SELECT throws_ok(format('INSERT INTO api.tabular_import_run_rows(run_id, organization_id, row_number, action, execution_status) VALUES (%L, %L, 2, ''skip'', ''skipped'')', run, org),
  '42501', NULL, 'the operator cannot store a row') FROM icw;
SELECT throws_ok(format('UPDATE api.tabular_import_run_rows SET row_number = 3 WHERE id = %L', run_row), '42501', NULL, 'the operator cannot change a row') FROM icw;

-- 3. The import functions still work for the same operator.
CREATE FUNCTION pg_temp.prepare() RETURNS jsonb LANGUAGE sql AS $$
  SELECT api.tabular_import_prepare_v1(jsonb_build_object(
    'resource_key', 'recipients', 'write_mode', 'create', 'rule_source', 'manual', 'source_format', 'csv',
    'headers', '["client_id","external_id","name","phone_number"]'::jsonb,
    'rules', (SELECT jsonb_agg(jsonb_build_object('source_column', k, 'target_field', k)) FROM unnest(ARRAY['client_id', 'external_id', 'name', 'phone_number']) k),
    'rows', (SELECT jsonb_build_array(jsonb_build_object('client_id', client, 'external_id', 'ICW-1', 'name', 'Recipient', 'phone_number', '+966500000001')) FROM icw)));
$$;
SELECT pg_temp.prepare()->>'run_id' AS prepared \gset
SELECT ok(EXISTS (SELECT 1 FROM api.tabular_import_runs WHERE id = :'prepared'::uuid), 'the prepare function stores a run the operator can read');
SELECT is(api.ui_start_tabular_import_run_v1(:'prepared'::uuid, NULL)->>'status', 'queued', 'the operator starts the prepared run');
SELECT lives_ok(format('SELECT api.ui_cancel_tabular_import_run_v1(%L::uuid, ''pgTAP'')', :'prepared'), 'the operator cancels the run');
SELECT is((SELECT status FROM api.tabular_import_runs WHERE id = :'prepared'::uuid), 'canceled', 'the canceled run reads back');

SELECT * FROM finish();
ROLLBACK;
