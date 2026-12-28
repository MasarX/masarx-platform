-- pgTAP: an imported row reads and writes only records of the organization its import belongs to.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(70);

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

-- The check itself, for records an import reaches in other ways than the prepare step above.
CREATE TEMP TABLE more AS
SELECT gen_random_uuid() AS sibling, gen_random_uuid() AS sibling_recipient, gen_random_uuid() AS sibling_sender, gen_random_uuid() AS former_staff,
       gen_random_uuid() AS other_user, gen_random_uuid() AS own_case, gen_random_uuid() AS sibling_case, gen_random_uuid() AS branch, gen_random_uuid() AS zone,
       gen_random_uuid() AS other_zone, gen_random_uuid() AS link, gen_random_uuid() AS own_template,
       gen_random_uuid() AS other_template, gen_random_uuid() AS shared_template;
GRANT SELECT ON more TO authenticated;
INSERT INTO public.clients (id, organization_id, name, slug, status)
SELECT sibling, org, 'Client A3', 'import-row-a3-' || sibling, 'active' FROM fixture, more;
INSERT INTO public.senders (id, client_id, name, brand_name, status)
SELECT sibling_sender, client, 'Sender A2', 'Sender A2', 'active' FROM fixture, more;
INSERT INTO public.recipients (id, organization_id, client_id, external_id, name, phone_number)
SELECT sibling_recipient, org, sibling, 'EXT-SIBLING', 'Recipient A3', '+966500000003' FROM fixture, more;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT former_staff, org, former_staff || '@example.invalid', 'Former staff', 'super_admin', 'suspended', 'platform' FROM fixture, more
UNION ALL SELECT other_user, other_org, other_user || '@example.invalid', 'Other operator', 'ops_admin', 'active', 'tenant' FROM fixture, more;
INSERT INTO public.support_cases (id, organization_id, client_id)
SELECT own_case, org, client FROM fixture, more UNION ALL SELECT sibling_case, org, sibling FROM fixture, more;
INSERT INTO public.branches (id, organization_id, code, name) SELECT branch, org, 'irs-' || left(branch::text, 8), 'Branch A' FROM fixture, more;
INSERT INTO public.zones (id, organization_id, name, slug)
SELECT zone, org, 'Zone A', 'irs-' || left(zone::text, 8) FROM fixture, more
UNION ALL SELECT other_zone, other_org, 'Zone B', 'irs-' || left(other_zone::text, 8) FROM fixture, more;
INSERT INTO public.branch_zones (id, branch_id, zone_id) SELECT link, branch, zone FROM more;
INSERT INTO public.workflow_templates (id, name, version, status, scope_type, scope_id)
SELECT own_template, 'irs-' || own_template, 1, 'draft', 'tenant', org FROM fixture, more
UNION ALL SELECT other_template, 'irs-' || other_template, 1, 'draft', 'tenant', other_org FROM fixture, more
UNION ALL SELECT shared_template, 'irs-' || shared_template, 1, 'draft', 'global', NULL FROM more;

CREATE FUNCTION pg_temp.outside(p_relation TEXT, p_row JSONB, p_target UUID DEFAULT NULL, p_run JSONB DEFAULT '{}'::jsonb)
RETURNS TEXT LANGUAGE sql AS $$
  SELECT public.tabular_import_row_outside_v1(jsonb_populate_record(NULL::public.tabular_import_runs,
    jsonb_build_object('organization_id', f.org, 'created_by', f.ops) || p_run), 'public.' || p_relation, p_row, 'id', p_target::text)
    FROM fixture f;
$$;

-- An empty organization, client or sender.
SELECT pg_temp.act_as(ops) FROM fixture;
SET LOCAL ROLE authenticated;
CREATE TEMP TABLE emptied AS SELECT pg_temp.prepare('recipients', 'upsert', jsonb_build_object(
  'client_id', '', 'external_id', 'EXT-SIBLING', 'name', 'Changed', 'phone_number', '+966500000009'),
  jsonb_build_object('tenant', org, 'client', client)) AS prepared FROM fixture;
SELECT is(prepared#>>'{rows,0,target_record_id}', NULL, 'an empty client does not match a recipient of another client') FROM emptied;
SELECT is(prepared#>>'{rows,0,mapped_row,client_id}', client::text, 'an empty client takes the client of the import') FROM emptied, fixture;
RESET ROLE;
SELECT is(pg_temp.outside('recipients', '{"organization_id": null}', recipient), 'organization_id', 'an update cannot empty the organization') FROM fixture;
SELECT is(pg_temp.outside('recipients', '{"client_id": null}', recipient, jsonb_build_object('client_id', client)), 'client_id',
  'an import for one client cannot empty the client') FROM fixture;
SELECT is(pg_temp.outside('support_cases', jsonb_build_object('organization_id', org), NULL, jsonb_build_object('client_id', client)), 'client_id',
  'an import for one client names it on every record that has one') FROM fixture;
SELECT is(pg_temp.outside('shipments', jsonb_build_object('organization_id', org, 'client_id', client, 'sender_id', NULL), NULL,
  jsonb_build_object('client_id', client, 'sender_id', sender)), 'sender_id', 'an import for one sender cannot leave the sender empty') FROM fixture;

-- The record a row changes.
SELECT is(pg_temp.outside('recipients', '{"name": "X"}', recipient), NULL, 'its own recipient can change') FROM fixture;
SELECT is(pg_temp.outside('recipients', '{"name": "X"}', sibling_recipient, jsonb_build_object('client_id', client)), 'id',
  'an import for one client cannot change a recipient of another') FROM fixture, more;
SELECT is(pg_temp.outside('clients', '{"name": "X"}', sibling, jsonb_build_object('client_id', client)), 'id', 'nor another client') FROM fixture, more;
SELECT is(pg_temp.outside('clients', '{"name": "X"}', client, jsonb_build_object('client_id', client)), NULL, 'but it can change its own client') FROM fixture;
SELECT is(pg_temp.outside('clients', jsonb_build_object('id', client, 'organization_id', org, 'name', 'X'), NULL, jsonb_build_object('client_id', client)),
  'id', 'an import for one client cannot add clients') FROM fixture;
SELECT is(pg_temp.outside('workflow_templates', jsonb_build_object('scope_type', 'tenant', 'scope_id', org), other_template), 'id',
  'a workflow template of another organization cannot change') FROM fixture, more;
SELECT is(pg_temp.outside('workflow_templates', jsonb_build_object('scope_type', 'tenant', 'scope_id', org), shared_template), 'id',
  'nor one that everyone shares') FROM fixture, more;
SELECT is(pg_temp.outside('workflow_templates', '{"name": "X"}', own_template), NULL, 'its own workflow template can change') FROM more;
SELECT is(pg_temp.outside('workflow_templates', '{"name": "X"}', shared_template, jsonb_build_object('created_by', staff)), NULL,
  'platform staff can change one that everyone shares') FROM fixture, more;
SELECT is(pg_temp.outside('workflow_templates', '{"name": "X"}', shared_template, jsonb_build_object('created_by', former_staff)), 'id',
  'an inactive platform account cannot') FROM more;
SELECT is(public.tabular_import_row_outside_v1(jsonb_populate_record(NULL::public.tabular_import_runs, jsonb_build_object('organization_id', org, 'created_by', ops)),
  'public.recipients', '{}', 'id', 'not-an-id'), 'id', 'a value that is no id is refused without an error') FROM fixture;

-- A table with an organization and a scope.
SELECT is(pg_temp.outside('workflow_schedule_triggers', jsonb_build_object('organization_id', org, 'scope_id', other_org, 'workflow_template_id', own_template)),
  'scope_type', 'the scope is checked next to the organization') FROM fixture, more;
SELECT is(pg_temp.outside('workflow_schedule_triggers', jsonb_build_object('organization_id', org, 'scope_type', 'global', 'workflow_template_id', own_template)),
  'scope_type', 'a schedule of one organization is not for everyone') FROM fixture, more;
SELECT is(pg_temp.outside('workflow_schedule_triggers', jsonb_build_object('organization_id', org, 'scope_id', org, 'workflow_template_id', t.id)), t.refused, t.what)
  FROM fixture, more, LATERAL (VALUES (own_template, NULL, 'it can run its own workflow'), (shared_template, NULL, 'it can run a workflow everyone shares'),
    (other_template, 'workflow_template_id', 'it cannot run a workflow of another organization')) AS t(id, refused, what);

-- The scope of an account.
SELECT is(pg_temp.outside('users', jsonb_build_object('organization_id', org) || t.scope, NULL, t.run), t.refused, t.what)
  FROM fixture, more, LATERAL (VALUES
    ('{}'::jsonb, '{}'::jsonb, NULL, 'an account for the whole organization can be added'),
    (jsonb_build_object('access_scope_type', 'client', 'access_scope_id', client), '{}', NULL, 'an account for its own client can be added'),
    (jsonb_build_object('access_scope_type', 'client', 'access_scope_id', other_client), '{}', 'access_scope_type', 'an account cannot see a client of another organization'),
    (jsonb_build_object('access_scope_type', 'sender', 'access_scope_id', other_sender), '{}', 'access_scope_type', 'nor a sender of another organization'),
    (jsonb_build_object('access_scope_type', 'tenant', 'access_scope_id', other_org), '{}', 'access_scope_type', 'nor another organization'),
    (jsonb_build_object('access_scope_type', 'platform'), '{}', 'access_scope_type', 'nor every organization'),
    ('{}', jsonb_build_object('client_id', client), 'access_scope_type', 'an import for one client cannot add an account for the whole organization')
  ) AS t(scope, run, refused, what);
SELECT is(pg_temp.outside('users', jsonb_build_object('access_scope_type', 'client', 'access_scope_id', other_client), ops), 'access_scope_type',
  'an account cannot be moved to a client of another organization') FROM fixture;

-- Linked records.
SELECT is(pg_temp.outside('support_messages', jsonb_build_object('organization_id', org, 'support_case_id', t.id), NULL, jsonb_build_object('client_id', client)), t.refused, t.what)
  FROM fixture, more, LATERAL (VALUES (own_case, NULL, 'a message can join a case of its own client'),
    (sibling_case, 'support_case_id', 'a message cannot join a case of another client')) AS t(id, refused, what);
SELECT is(pg_temp.outside('shipments', jsonb_build_object('organization_id', org, 'client_id', client, 'sender_id', sender, 'recipient_id', recipient), NULL,
  jsonb_build_object('client_id', client, 'sender_id', sender)), NULL, 'an import for one sender can use a recipient its client shares') FROM fixture;
UPDATE public.recipients SET owner_sender_id = sibling_sender FROM fixture, more WHERE id = recipient;
SELECT is(pg_temp.outside('shipments', jsonb_build_object('organization_id', org, 'client_id', client, 'sender_id', sender, 'recipient_id', recipient), NULL,
  jsonb_build_object('client_id', client, 'sender_id', sender)), 'recipient_id', 'but not a recipient of another sender') FROM fixture;

-- Tables that belong to the organization of their parents.
SELECT is(pg_temp.outside('branch_zones', t.row, t.target), t.refused, t.what)
  FROM fixture, more, LATERAL (VALUES
    (jsonb_build_object('branch_id', branch, 'zone_id', zone), NULL::uuid, NULL, 'its own branch and zone can be joined'),
    (jsonb_build_object('branch_id', branch, 'zone_id', other_zone), NULL, 'zone_id', 'a zone of another organization cannot'),
    ('{"priority": 1}', NULL, 'organization_id', 'a row that names no parent is refused'),
    ('{"priority": 1}', link, NULL, 'its own row can change'),
    (jsonb_build_object('zone_id', other_zone), link, 'zone_id', 'but not to a zone of another organization')) AS t(row, target, refused, what);
SELECT is(pg_temp.outside('branch_memberships', jsonb_build_object('branch_id', branch, 'user_id', t.id, 'role_key', 'x')), t.refused, t.what)
  FROM fixture, more, LATERAL (VALUES (ops, NULL, 'its own user can join its branch'), (other_user, 'user_id', 'a user of another organization cannot')) AS t(id, refused, what);
INSERT INTO public.marketplace_request_kinds (kind_key, label, participant_type_supply_key)
SELECT 'irs-' || org, 'Kind', participant_type_supply_key FROM fixture, (SELECT participant_type_supply_key FROM public.marketplace_request_kinds LIMIT 1) k;
SELECT is(pg_temp.outside('marketplace_requests', jsonb_build_object('requester_organization_id', t.id, 'request_kind_key', 'irs-' || org, 'title', 'X')), t.refused, t.what)
  FROM fixture, LATERAL (VALUES (org, NULL, 'a lookup value everyone reads can be used'), (other_org, 'requester_organization_id', 'a request cannot name another organization')) AS t(id, refused, what);

SELECT ok(NOT has_function_privilege('authenticated', f, 'EXECUTE'), f::regprocedure || ' is not for browser accounts')
  FROM unnest(ARRAY['public.tabular_import_links_v1(regclass, text[])', 'public.tabular_import_record_outside_v1(public.tabular_import_runs, regclass, jsonb, boolean, boolean)']::regprocedure[]) f;

SELECT * FROM finish();
ROLLBACK;
