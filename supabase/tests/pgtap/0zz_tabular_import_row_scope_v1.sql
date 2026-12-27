-- pgTAP: an imported row reads and writes only records of the organization its import belongs to.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(25);

CREATE TEMP TABLE fixture AS
SELECT gen_random_uuid() AS org, gen_random_uuid() AS other_org, gen_random_uuid() AS client, gen_random_uuid() AS other_client,
       gen_random_uuid() AS sender, gen_random_uuid() AS other_sender, gen_random_uuid() AS ops, gen_random_uuid() AS staff,
       gen_random_uuid() AS recipient, gen_random_uuid() AS other_recipient;
GRANT SELECT ON fixture TO authenticated;

INSERT INTO public.organizations (id, name, slug)
SELECT org, 'Import scope A', 'import-row-a-' || org FROM fixture
UNION ALL SELECT other_org, 'Import scope B', 'import-row-b-' || other_org FROM fixture;
INSERT INTO public.clients (id, organization_id, name, slug, status)
SELECT client, org, 'Client A', 'import-row-a-' || client, 'active' FROM fixture
UNION ALL SELECT other_client, other_org, 'Client B', 'import-row-b-' || other_client, 'active' FROM fixture;
INSERT INTO public.senders (id, client_id, name, brand_name, status)
SELECT sender, client, 'Sender A', 'Sender A', 'active' FROM fixture
UNION ALL SELECT other_sender, other_client, 'Sender B', 'Sender B', 'active' FROM fixture;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT ops, org, ops || '@example.invalid', 'Import operator', 'ops_admin', 'active', 'tenant' FROM fixture
UNION ALL SELECT staff, org, staff || '@example.invalid', 'Platform staff', 'super_admin', 'active', 'platform' FROM fixture;
INSERT INTO public.recipients (id, organization_id, client_id, external_id, name, phone_number)
SELECT recipient, org, client, 'EXT-1', 'Recipient A', '+966500000001' FROM fixture
UNION ALL SELECT other_recipient, other_org, other_client, 'EXT-1', 'Recipient B', '+966500000002' FROM fixture;

CREATE FUNCTION pg_temp.act_as(p_user UUID) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), TRUE),
         set_config('request.jwt.claim.role', CASE WHEN p_user IS NULL THEN 'service_role' ELSE 'authenticated' END, TRUE),
         set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object(
           'sub', p_user, 'role', CASE WHEN p_user IS NULL THEN 'service_role' ELSE 'authenticated' END))::text, TRUE);
$$;

-- Prepares one row, mapping every column to the field of the same name.
CREATE FUNCTION pg_temp.prepare(p_resource TEXT, p_mode TEXT, p_row JSONB, p_scope JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE sql AS $$
  SELECT api.tabular_import_prepare_v1(jsonb_build_object(
    'resource_key', p_resource, 'write_mode', p_mode, 'rule_source', 'manual', 'source_format', 'csv', 'scope_context', p_scope,
    'headers', (SELECT jsonb_agg(k) FROM jsonb_object_keys(p_row) k),
    'rules', (SELECT jsonb_agg(jsonb_build_object('source_column', k, 'target_field', k)) FROM jsonb_object_keys(p_row) k),
    'rows', jsonb_build_array(p_row)));
$$;

-- The fields the new check refused in the first row, with the id of a matched record if one was given away.
CREATE FUNCTION pg_temp.refused(p_prepared JSONB) RETURNS TEXT LANGUAGE sql AS $$
  SELECT string_agg(d->>'fieldPath', ',' ORDER BY d->>'fieldPath') || COALESCE(':' || (p_prepared#>>'{rows,0,target_record_id}'), '')
    FROM jsonb_array_elements(p_prepared#>'{rows,0,diagnostics}') d
   WHERE d->>'code' = 'record_outside_organization' AND (d->>'blocking')::boolean;
$$;

CREATE FUNCTION pg_temp.run_import(p_prepared JSONB, p_user UUID) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_result JSONB;
BEGIN
  PERFORM pg_temp.act_as(p_user);
  PERFORM api.ui_start_tabular_import_run_v1((p_prepared->>'run_id')::uuid, NULL);
  PERFORM pg_temp.act_as(NULL);
  v_result := api.process_tabular_import_run_v1((p_prepared->>'run_id')::uuid, 50);
  RETURN v_result->>'status';
END;
$$;

SELECT pg_temp.act_as(ops) FROM fixture;
SET LOCAL ROLE authenticated;

SELECT is(pg_temp.refused(pg_temp.prepare('recipients', 'upsert', jsonb_build_object(
  'organization_id', other_org, 'client_id', other_client, 'external_id', 'EXT-1', 'name', 'Changed', 'phone_number', '+966500000009'))),
  'organization_id', 'a recipient of another organization is refused and its id is not given away') FROM fixture;
SELECT is(pg_temp.refused(pg_temp.prepare('recipients', 'upsert', jsonb_build_object(
  'client_id', other_client, 'external_id', 'EXT-1', 'name', 'Changed', 'phone_number', '+966500000009'))),
  'client_id', 'a client of another organization is refused') FROM fixture;
SELECT is(pg_temp.refused(pg_temp.prepare('recipients', 'upsert', jsonb_build_object(
  'client_id', gen_random_uuid(), 'external_id', 'EXT-1', 'name', 'Changed', 'phone_number', '+966500000009'))),
  'client_id', 'a client that does not exist gets the same answer');
SELECT is(pg_temp.refused(pg_temp.prepare('clients', 'create', jsonb_build_object(
  'organization_id', other_org, 'name', 'Planted', 'slug', 'planted-' || org, 'status', 'active'))),
  'organization_id', 'a client cannot be added to another organization') FROM fixture;
SELECT is(pg_temp.refused(pg_temp.prepare('shipments', 'create', jsonb_build_object(
  'client_id', other_client, 'sender_id', other_sender, 'tracking_number', 'SCOPE-1', 'client_reference_number', 'SCOPE-1'))),
  'client_id', 'a shipment cannot be added to a client of another organization') FROM fixture;
SELECT is(pg_temp.refused(pg_temp.prepare('shipments', 'create', jsonb_build_object(
  'client_id', client, 'sender_id', other_sender, 'tracking_number', 'SCOPE-2', 'client_reference_number', 'SCOPE-2'))),
  'sender_id', 'a shipment cannot name a sender of another organization') FROM fixture;
SELECT is(pg_temp.refused(pg_temp.prepare('shipments', 'create', jsonb_build_object(
  'client_id', client, 'sender_id', sender, 'recipient_id', other_recipient, 'tracking_number', 'SCOPE-3', 'client_reference_number', 'SCOPE-3'))),
  'recipient_id', 'a shipment cannot name a recipient of another organization') FROM fixture;
SELECT is(pg_temp.refused(pg_temp.prepare('shipments', 'create', jsonb_build_object(
  'client_id', client, 'sender_id', sender, 'tracking_number', 'SCOPE-4', 'client_reference_number', 'SCOPE-4',
  'recipient.client_id', other_client, 'recipient.name', 'X', 'recipient.phone_number', '+966500000009'))),
  'recipient.client_id', 'a linked record in the same file cannot name a client of another organization') FROM fixture;
SELECT is(pg_temp.refused(pg_temp.prepare('workflow_templates', 'create', jsonb_build_object(
  'name', 'import_scope_global', 'scope_type', 'global', 'status', 'draft', 'version', 1))),
  'scope_type', 'an organization cannot add a workflow template for everyone');
SELECT is(pg_temp.refused(pg_temp.prepare('workflow_templates', 'create', jsonb_build_object(
  'name', 'import_scope_other', 'scope_type', 'tenant', 'scope_id', other_org, 'status', 'draft', 'version', 1))),
  'scope_type', 'an organization cannot add a workflow template to another organization') FROM fixture;
SELECT is(pg_temp.refused(pg_temp.prepare('organizations', 'create', jsonb_build_object('name', 'Import scope C', 'slug', 'import-row-c-' || org))),
  'organization_id', 'an organization cannot add organizations') FROM fixture;
SELECT is(pg_temp.refused(pg_temp.prepare('field_mappings', 'create', jsonb_build_object(
  'mapping_domain', 'x', 'direction', 'inbound', 'provider_name', 'x', 'provider_value', 'x', 'canonical_value', 'x'))),
  'organization_id', 'an organization cannot add rows to a table every organization shares');

-- Its own records still work.
CREATE TEMP TABLE own AS SELECT
  pg_temp.prepare('recipients', 'upsert', jsonb_build_object(
    'client_id', client, 'external_id', 'EXT-1', 'name', 'Recipient A changed', 'phone_number', '+966500000001')) AS changed,
  pg_temp.prepare('clients', 'create', jsonb_build_object('name', 'Client A2', 'slug', 'import-row-a2-' || org, 'status', 'active')) AS added,
  pg_temp.prepare('workflow_templates', 'create', jsonb_build_object(
    'name', 'import_scope_own', 'scope_type', 'tenant', 'scope_id', org, 'status', 'draft', 'version', 1)) AS template
FROM fixture;
SELECT is((changed->>'will_update')::int, 1, 'its own recipient is matched for an update') FROM own;
SELECT is(pg_temp.refused(changed), NULL, 'its own recipient is not refused') FROM own;
SELECT is(pg_temp.refused(template), NULL, 'its own workflow template is not refused') FROM own;
SELECT is(pg_temp.refused(pg_temp.prepare('shipments', 'create', jsonb_build_object(
  'client_id', client, 'sender_id', sender, 'recipient_id', recipient, 'tracking_number', 'SCOPE-5', 'client_reference_number', 'SCOPE-5'))),
  NULL, 'a shipment of its own client, sender and recipient is not refused') FROM fixture;
RESET ROLE;

SELECT is(pg_temp.run_import(changed, (SELECT ops FROM fixture)), 'completed', 'the update runs') FROM own;
SELECT is(pg_temp.run_import(added, (SELECT ops FROM fixture)), 'completed', 'the new client is added') FROM own;
SELECT is((SELECT name FROM public.recipients WHERE id = recipient), 'Recipient A changed', 'its own recipient changed') FROM fixture;

-- The check runs again when a queued row is executed.
CREATE TEMP TABLE queued AS SELECT gen_random_uuid() AS run_id;
INSERT INTO public.tabular_import_runs (id, organization_id, resource_key, relation_name, write_mode, status, source_format, created_by)
SELECT run_id, org, 'recipients', 'public.recipients', 'upsert', 'queued', 'csv', ops FROM queued, fixture;
INSERT INTO public.tabular_import_run_rows (run_id, organization_id, row_number, action, execution_status, mapped_row, target_record_id)
SELECT run_id, org, 1, 'update', 'queued', jsonb_build_object('name', 'Changed'), other_recipient::text FROM queued, fixture
UNION ALL
SELECT run_id, org, 2, 'create', 'queued', jsonb_build_object('organization_id', org, 'client_id', other_client,
  'external_id', 'EXT-2', 'name', 'Planted', 'phone_number', '+966500000009'), NULL FROM queued, fixture;
SELECT pg_temp.act_as(NULL);
SELECT lives_ok(format('SELECT api.process_tabular_import_run_v1(%L, 50)', run_id), 'the queued run is processed') FROM queued;
SELECT is((SELECT string_agg(execution_status, ',' ORDER BY row_number) FROM public.tabular_import_run_rows WHERE run_id = queued.run_id),
  'failed,failed', 'both rows of the queued run are refused') FROM queued;
SELECT is((SELECT name FROM public.recipients WHERE id = other_recipient), 'Recipient B', 'the recipient of the other organization did not change')
  FROM fixture;
SELECT is((SELECT count(*)::int FROM public.recipients WHERE client_id = other_client), 1, 'nothing was added to the other organization') FROM fixture;

-- Platform staff keep managing shared tables.
SELECT pg_temp.act_as(staff) FROM fixture;
SELECT is(pg_temp.refused(pg_temp.prepare('workflow_templates', 'create', jsonb_build_object(
  'name', 'import_scope_staff', 'scope_type', 'global', 'status', 'draft', 'version', 1), jsonb_build_object('tenant', org))),
  NULL, 'platform staff can add a workflow template for everyone') FROM fixture;

SELECT ok(NOT has_function_privilege('authenticated', to_regprocedure(
  'public.tabular_import_row_outside_v1(public.tabular_import_runs, text, jsonb, text, text)')::oid, 'EXECUTE'), 'browser accounts cannot call the check');

SELECT * FROM finish();
ROLLBACK;
