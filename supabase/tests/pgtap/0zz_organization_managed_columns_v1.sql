-- pgTAP: an organization edits its own profile through the profile function, and platform staff set everything else.
-- Driver documents, address versions and FieldOps roles name only records of their organization.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
DO $grant$ BEGIN EXECUTE format('GRANT ui_rpc_executor TO %I', current_user); END; $grant$;
SELECT plan(77);

CREATE TEMP TABLE omc(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO omc(key) SELECT unnest(ARRAY['org_a', 'org_b', 'client_a', 'sender_a', 'ops_a', 'driver_a', 'admin_a', 'user_a', 'ops_b',
  'driver_b', 'platform', 'address_a', 'client_b', 'address_b', 'shipment_a', 'file_a', 'file_b', 'unknown', 'run', 'queued']);
GRANT SELECT ON omc TO authenticated, ui_rpc_executor;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM omc WHERE key = $1 $$;
-- Runs one statement as a signed-in user, in the given role, and answers with the number of rows or the error code.
CREATE FUNCTION pg_temp.run(p_user text, p_sql text, p_role text DEFAULT 'authenticated') RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_rows bigint; v_out text;
BEGIN
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.i(p_user), 'role', 'authenticated')::text, true),
          set_config('request.jwt.claim.sub', pg_temp.i(p_user)::text, true), set_config('request.jwt.claim.role', 'authenticated', true);
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  BEGIN
    EXECUTE p_sql;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_out := v_rows::text;
  EXCEPTION WHEN OTHERS THEN
    v_out := SQLSTATE;
  END;
  RESET ROLE;
  RETURN v_out;
END;
$$;

DO $fixture$
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO organizations(id, name, slug, billing_status, default_settings)
  SELECT id, 'Managed ' || key, 'omc-' || id, 'trial', '{"kept": true}' FROM omc WHERE key LIKE 'org\__';
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO clients(id, organization_id, name, slug, status) VALUES (pg_temp.i('client_a'), pg_temp.i('org_a'), 'Client', 'omc-' || pg_temp.i('client_a'), 'active'),
    (pg_temp.i('client_b'), pg_temp.i('org_b'), 'Client', 'omc-' || pg_temp.i('client_b'), 'active');
  INSERT INTO senders(id, client_id, name, status) VALUES (pg_temp.i('sender_a'), pg_temp.i('client_a'), 'Sender', 'active');
  INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  SELECT pg_temp.i(k), pg_temp.i(o), pg_temp.i(k) || '@example.test', k, t, 'active', s, pg_temp.i(sid)
    FROM (VALUES
      ('ops_a', 'org_a', 'ops_admin', 'tenant', NULL), ('driver_a', 'org_a', 'driver', 'tenant', NULL),
      ('admin_a', 'org_a', 'client_admin', 'client', 'client_a'), ('user_a', 'org_a', 'sender_user', 'sender', 'sender_a'),
      ('ops_b', 'org_b', 'ops_admin', 'tenant', NULL), ('driver_b', 'org_b', 'driver', 'tenant', NULL),
      ('platform', 'org_b', 'super_admin', 'platform', NULL)) v(k, o, t, s, sid);
  PERFORM provision_rbac_roles_from_templates_v1(pg_temp.i(o), ARRAY['ops_admin'], pg_temp.i(u)) FROM (VALUES ('org_a', 'ops_a'), ('org_b', 'ops_b')) v(o, u);
  INSERT INTO rbac_user_role_assignments(organization_id, user_id, role_id, assigned_by_user_id)
  SELECT r.organization_id, u.id, r.id, u.id FROM users u JOIN rbac_roles r ON r.organization_id = u.organization_id AND r.key = 'ops_admin'
   WHERE u.id IN (pg_temp.i('ops_a'), pg_temp.i('ops_b')) ON CONFLICT DO NOTHING;
  INSERT INTO addresses(id, organization_id, client_id, raw_input, city, province, validation_status)
  VALUES (pg_temp.i('address_a'), pg_temp.i('org_a'), pg_temp.i('client_a'), 'omc', 'Riyadh', 'Riyadh', 'pending'),
         (pg_temp.i('address_b'), pg_temp.i('org_b'), pg_temp.i('client_b'), 'omc', 'Riyadh', 'Riyadh', 'pending');
  INSERT INTO shipments(id, organization_id, client_id, service_type, tracking_number, status)
  VALUES (pg_temp.i('shipment_a'), pg_temp.i('org_a'), pg_temp.i('client_a'), 'delivery', 'OMC' || left(pg_temp.i('shipment_a')::text, 8), 'pending');
  INSERT INTO artifacts(id, organization_id, storage_bucket, storage_key)
  SELECT pg_temp.i(f), pg_temp.i(o), 'fieldops-evidence', pg_temp.i(o) || '/' || f FROM (VALUES ('file_a', 'org_a'), ('file_b', 'org_b')) v(f, o);
END;
$fixture$;

-- 1. Organizations. Every column is either part of the profile or managed; a new column has to be placed here first.
SELECT set_eq($$SELECT column_name::text FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'organizations'$$,
  ARRAY['name', 'timezone', 'locale', 'id', 'slug', 'billing_status', 'default_settings', 'created_at', 'updated_at'],
  'every organization column is known to this test');
SELECT is(pg_temp.run(u, format('UPDATE api.organizations SET %s WHERE id = %L', change, pg_temp.i('org_a'))), '0', format('%s cannot set %s directly', u, split_part(change, ' ', 1)))
  FROM unnest(ARRAY['ops_a', 'driver_a', 'admin_a', 'user_a', 'ops_b']) u,
       unnest(ARRAY['billing_status = ''active''', 'default_settings = ''{}''', 'slug = ''omc-changed''']) change;
-- The shared editor runs as ui_rpc_executor, and the same policy decides.
SELECT is(pg_temp.run(u, format('UPDATE public.organizations SET %s WHERE id = %L', change, pg_temp.i('org_a')), 'ui_rpc_executor'), '0',
  format('%s cannot set %s through the shared editor role', u, split_part(change, ' ', 1)))
  FROM unnest(ARRAY['ops_a', 'driver_a', 'admin_a', 'user_a', 'ops_b']) u, unnest(ARRAY['billing_status = ''active''', 'slug = ''omc-changed''']) change;
SELECT is((SELECT concat_ws(' ', billing_status, slug = 'omc-' || id, default_settings) FROM organizations WHERE id = pg_temp.i('org_a')), 'trial t {"kept": true}',
  'the managed columns are unchanged');
SELECT ok(pg_get_expr(polqual, polrelid) LIKE '%is_platform_user()%' AND pg_get_expr(polqual, polrelid) NOT LIKE '%current_user_org_id%'
    AND pg_get_expr(polqual, polrelid) = pg_get_expr(polwithcheck, polrelid), 'only platform staff pass the update policy')
  FROM pg_policy WHERE polrelid = 'public.organizations'::regclass AND polname = 'organizations_update';

-- The profile function keeps working, for the organization itself and for platform staff.
CREATE FUNCTION pg_temp.profile(p_org text, p_change jsonb) RETURNS text LANGUAGE sql AS $$
  SELECT format('SELECT api.ui_update_organization_profile_v1(%L::jsonb)', jsonb_build_object('organization_id', pg_temp.i(p_org)) || p_change);
$$;
SELECT is(pg_temp.run('ops_a', pg_temp.profile('org_a', '{"name":"Renamed","timezone":"Asia/Kuwait","locale":"ar","primary_color":"#112233"}')), '1',
  'an operator edits name, time zone, locale and branding');
SELECT is((SELECT concat_ws(' ', name, timezone, locale, default_settings #>> '{branding,primary_color}', default_settings->>'kept', billing_status)
  FROM organizations WHERE id = pg_temp.i('org_a')), 'Renamed Asia/Kuwait ar #112233 true trial', 'the edit is saved and nothing else changed');
SELECT is(pg_temp.run('ops_a', pg_temp.profile('org_a', change)), '22023', 'the profile function refuses ' || (SELECT jsonb_object_keys(change)))
  FROM unnest(ARRAY['{"billing_status":"active"}', '{"default_settings":{}}', '{"slug":"omc-changed"}']::jsonb[]) change;
SELECT is(pg_temp.run('ops_b', pg_temp.profile('org_a', '{"name":"Taken"}')), '42501', 'an operator cannot edit another organization');
SELECT is(pg_temp.run('driver_a', pg_temp.profile('org_a', '{"name":"Taken"}')), '42501', 'a driver cannot edit the organization');
SELECT is(pg_temp.run('platform', pg_temp.profile('org_a', '{"name":"By platform"}')), '1', 'platform staff edit a profile');
SELECT is(pg_temp.run('platform', format('UPDATE api.organizations SET billing_status = ''active'' WHERE id = %L', pg_temp.i('org_a'))), '1', 'platform staff set the billing status');

-- File imports of organizations follow the same rule, when a file is prepared and when a prepared import starts.
CREATE FUNCTION pg_temp.prepare(p_resource text, p_row jsonb) RETURNS text LANGUAGE sql AS $$
  SELECT format('SELECT api.tabular_import_prepare_v1(%L::jsonb)', jsonb_build_object(
    'resource_key', p_resource, 'write_mode', 'create', 'rule_source', 'manual', 'source_format', 'csv',
    'scope_context', jsonb_build_object('organization_id', pg_temp.i('org_a')),
    'headers', (SELECT jsonb_agg(k) FROM jsonb_object_keys(p_row) k),
    'rules', (SELECT jsonb_agg(jsonb_build_object('source_column', k, 'target_field', k)) FROM jsonb_object_keys(p_row) k),
    'rows', jsonb_build_array(p_row)));
$$;
CREATE FUNCTION pg_temp.organization_row() RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('name', 'Imported', 'slug', 'omc-new-' || pg_temp.i('unknown'), 'billing_status', 'active') $$;
INSERT INTO tabular_import_runs(id, organization_id, resource_key, relation_name, total_rows, will_create, created_by)
VALUES (pg_temp.i('run'), pg_temp.i('org_a'), 'organizations', 'public.organizations', 1, 1, pg_temp.i('ops_a'));
INSERT INTO tabular_import_run_rows(run_id, organization_id, row_number, action, execution_status, mapped_row)
VALUES (pg_temp.i('run'), pg_temp.i('org_a'), 1, 'create', 'queued', pg_temp.organization_row());
SELECT is(pg_temp.run(u, pg_temp.prepare('organizations', pg_temp.organization_row())), '42501', u || ' cannot prepare an import of organizations')
  FROM unnest(ARRAY['ops_a', 'driver_a', 'admin_a', 'user_a']) u;
SELECT is(pg_temp.run('ops_a', format('SELECT api.ui_start_tabular_import_run_v1(%L, NULL)', pg_temp.i('run'))), '42501', 'an operator cannot start an import of organizations');
SELECT is((SELECT status FROM tabular_import_runs WHERE id = pg_temp.i('run')), 'prepared', 'and that import is not started');
SELECT is(pg_temp.run('ops_a', pg_temp.prepare('clients', jsonb_build_object('name', 'Imported client', 'slug', 'omc-client'))), '1', 'an operator still prepares other imports');
SELECT is(pg_temp.run('platform', pg_temp.prepare('organizations', pg_temp.organization_row())), '1', 'platform staff prepare an import of organizations');
SELECT is((SELECT count(*) FROM organizations WHERE slug = 'omc-new-' || pg_temp.i('unknown')), 0::bigint, 'preparing an import creates no organization');
SELECT is(pg_temp.run('platform', format('SELECT api.ui_start_tabular_import_run_v1(%L, NULL)', pg_temp.i('run'))), '1', 'platform staff start an import of organizations');

-- An import that is already queued is checked again when it runs.
CREATE FUNCTION pg_temp.process(p_run uuid) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE v_result jsonb;
BEGIN
  PERFORM set_config('request.jwt.claims', '{"role": "service_role"}', true), set_config('request.jwt.claim.sub', '', true),
          set_config('request.jwt.claim.role', 'service_role', true);
  SET LOCAL ROLE service_role;
  v_result := api.process_tabular_import_run_v1(p_run, 50);
  RESET ROLE;
  RETURN v_result;
END;
$$;
INSERT INTO tabular_import_runs(id, organization_id, resource_key, relation_name, status, total_rows, will_create, created_by)
VALUES (pg_temp.i('queued'), pg_temp.i('org_a'), 'organizations', 'public.organizations', 'queued', 1, 1, pg_temp.i('ops_a'));
INSERT INTO tabular_import_run_rows(run_id, organization_id, row_number, action, execution_status, mapped_row)
VALUES (pg_temp.i('queued'), pg_temp.i('org_a'), 1, 'create', 'queued', pg_temp.organization_row());
SELECT is(pg_temp.process(pg_temp.i('queued'))->>'status', 'completed_with_errors', 'an import of organizations that an operator had queued ends with errors');
SELECT is((SELECT concat_ws(' ', r.execution_status, r.metadata->>'execution_error', (SELECT count(*) FROM organizations WHERE slug = r.mapped_row->>'slug'))
  FROM tabular_import_run_rows r WHERE r.run_id = pg_temp.i('queued')), 'failed row 1 is outside the organization of this import 0',
  'its row is refused and no organization is written');

SELECT set_config('omc.row', (pg_temp.organization_row() || jsonb_build_object('slug', 'omc-platform-' || pg_temp.i('unknown')))::text, true) AS row \gset
SELECT is(pg_temp.run('platform', format('SELECT set_config(''omc.run'', (%s)->>''run_id'', true)', replace(pg_temp.prepare('organizations', :'row'::jsonb), 'SELECT ', ''))), '1', 'platform staff prepare another one');
SELECT is(pg_temp.run('platform', format('SELECT api.ui_start_tabular_import_run_v1(%L, NULL)', current_setting('omc.run'))), '1', 'and start it');
SELECT is(pg_temp.process(current_setting('omc.run')::uuid)->>'status', 'completed', 'an import of organizations by platform staff completes');
SELECT is((SELECT count(*) FROM organizations WHERE slug = 'omc-platform-' || pg_temp.i('unknown')), 1::bigint, 'and writes the organization');

-- 2. The file of a driver document.
CREATE FUNCTION pg_temp.document(p_file uuid) RETURNS text LANGUAGE sql AS $$
  SELECT format('INSERT INTO api.driver_documents(organization_id, user_id, doc_type, status, artifact_id) VALUES (%L, %L, ''license'', ''submitted'', %L)',
    pg_temp.i('org_a'), pg_temp.i('driver_a'), p_file);
$$;
SELECT is(pg_temp.run('ops_a', pg_temp.document(pg_temp.i('file_b'))), '23503', 'a document cannot name a file of another organization');
SELECT is(pg_temp.run('ops_a', pg_temp.document(pg_temp.i('unknown'))), '23503', 'an unknown file gets the same answer');
SELECT is(pg_temp.run('ops_a', pg_temp.document(pg_temp.i('file_a'))), '1', 'a document names a file of its organization');
SELECT is(pg_temp.run('ops_a', format('UPDATE api.driver_documents SET artifact_id = %L WHERE organization_id = %L', pg_temp.i('file_b'), pg_temp.i('org_a'))), '23503',
  'a document cannot move to a file of another organization');
SELECT is(pg_temp.run('ops_a', format('UPDATE api.driver_documents SET status = ''verified'' WHERE organization_id = %L', pg_temp.i('org_a'))), '1', 'the document can still be verified');
SELECT is(pg_temp.run('ops_a', format('UPDATE api.driver_documents SET artifact_id = NULL WHERE organization_id = %L', pg_temp.i('org_a'))), '1', 'the file can be removed');

-- 3. Address versions. A trigger that reads scope_projection_contracts refuses direct inserts before the policy does. The
-- grant is only for this transaction, so that the policy itself is tested.
GRANT SELECT ON public.scope_projection_contracts TO authenticated;
SELECT is(pg_temp.run(u, format('INSERT INTO api.address_versions(organization_id, client_id, address_id, source_type) VALUES (%L, %L, %L, ''manual'')',
    pg_temp.i('org_a'), pg_temp.i('client_a'), pg_temp.i('address_a'))), expected, format('%s %s an address version', u, CASE expected WHEN '1' THEN 'adds' ELSE 'cannot add' END))
  FROM (VALUES ('driver_a', '42501'), ('admin_a', '42501'), ('user_a', '42501'), ('ops_b', '42501'), ('ops_a', '1')) v(u, expected);
SELECT is(pg_temp.run(u, format('INSERT INTO api.address_versions(organization_id, client_id, address_id, source_type) VALUES (%L, %L, %L, ''manual'')',
    pg_temp.i('org_a'), pg_temp.i('client_b'), pg_temp.i('address_b'))), '42501', format('%s cannot add an address version for a client of another organization', u))
  FROM unnest(ARRAY['ops_a', 'platform']) u;
SELECT is((SELECT count(*) FROM address_versions WHERE address_id = pg_temp.i('address_b') AND organization_id <> pg_temp.i('org_b')), 0::bigint, 'the address of the other organization keeps its own versions only');
-- Shipments, addresses and recipients: a key binds the client to the organization. It is checked at the end of the transaction, here at once.
SELECT is(pg_temp.run('ops_a', 'SET CONSTRAINTS ALL IMMEDIATE; ' || format(change, pg_temp.i('client_b'), pg_temp.i('org_a'), pg_temp.i('shipment_a'))), '23503', what)
  FROM (VALUES
    ('UPDATE api.shipments SET client_id = %1$L WHERE id = %3$L', 'an own shipment cannot move to a client of another organization'),
    ('INSERT INTO api.shipments(client_id, organization_id, service_type, tracking_number, status) VALUES (%1$L, %2$L, ''delivery'', ''OMC-NEW'', ''pending'')', 'a new shipment cannot name one'),
    ('INSERT INTO api.addresses(client_id, organization_id, raw_input, city, province, validation_status) VALUES (%1$L, %2$L, ''omc'', ''Riyadh'', ''Riyadh'', ''pending'')', 'a new address cannot name one'),
    ('INSERT INTO api.recipients(client_id, organization_id, name, phone_number) VALUES (%1$L, %2$L, ''Person'', ''+966500000009'')', 'a new recipient cannot name one')) v(change, what);
SELECT is(pg_temp.run('ops_a', format('SET CONSTRAINTS ALL IMMEDIATE; INSERT INTO api.shipments(client_id, organization_id, service_type, tracking_number, status) VALUES (%L, %L, ''delivery'', ''OMC-OWN'', ''pending'')',
    pg_temp.i('client_a'), pg_temp.i('org_a'))), '1', 'a new shipment for an own client is accepted');

-- 4. FieldOps roles.
CREATE FUNCTION pg_temp.role_row(p_person text) RETURNS text LANGUAGE sql AS $$
  SELECT format('INSERT INTO api.fieldops_user_roles(organization_id, user_id, role_id) VALUES (%L, %L, ''driver'')', pg_temp.i('org_a'), pg_temp.i(p_person));
$$;
SELECT is(pg_temp.run('ops_a', pg_temp.role_row('driver_b')), '23503', 'a role cannot name a person of another organization');
SELECT is(pg_temp.run('ops_a', pg_temp.role_row('unknown')), '23503', 'an unknown person gets the same answer');
SELECT is(pg_temp.run('ops_a', pg_temp.role_row('driver_a')), '1', 'a role names a person of its organization');
SELECT is(pg_temp.run('ops_a', format('UPDATE api.fieldops_user_roles SET user_id = %L WHERE organization_id = %L', pg_temp.i('driver_b'), pg_temp.i('org_a'))), '23503',
  'a role cannot move to a person of another organization');
SELECT is(pg_temp.run('ops_a', format('UPDATE api.fieldops_user_roles SET is_active = false WHERE organization_id = %L', pg_temp.i('org_a'))), '1', 'the role can still be switched off');

SELECT * FROM finish();
ROLLBACK;
