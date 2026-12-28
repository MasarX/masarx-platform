-- pgTAP: an imported row reads and writes only records of the organization its import belongs to.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT no_plan();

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

-- Tables that are not on the list.
SELECT throws_ok(format('SELECT pg_temp.prepare(%L, ''create'', ''{"name": "x"}'')', key), '42501',
  format('tabular_import_prepare_v1 %s cannot be imported here: only platform staff can import it', key), key || ' is not importable for an organization')
  FROM unnest(ARRAY['organizations', 'workflow_templates', 'mapping_configs', 'branch_zones', 'support_messages']) key;

-- Its own records still work.
CREATE TEMP TABLE own AS SELECT
  pg_temp.prepare('recipients', 'upsert', jsonb_build_object(
    'client_id', client, 'external_id', 'EXT-1', 'name', 'Recipient A changed', 'phone_number', '+966500000001')) AS changed,
  pg_temp.prepare('clients', 'create', jsonb_build_object('name', 'Client A2', 'slug', 'import-row-a2-' || org, 'status', 'active')) AS added
FROM fixture;
SELECT is((changed->>'will_update')::int, 1, 'its own recipient is matched for an update') FROM own;
SELECT is(pg_temp.refused(changed), NULL, 'its own recipient is not refused') FROM own;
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

CREATE TEMP TABLE staff_imports AS SELECT v.* FROM fixture, LATERAL (VALUES
  ('lookup_definitions', jsonb_build_object('category', 'irs_' || replace(org::text, '-', '_'), 'description', 'd', 'is_mutable', 'true', 'owner_role', 'super_admin', 'approval_policy', 'none')),
  ('organizations', jsonb_build_object('name', 'Import scope C', 'slug', 'import-row-c-' || org))) AS v(resource, row_data);
GRANT SELECT ON staff_imports TO authenticated;
CREATE TEMP TABLE staff_runs AS SELECT resource, pg_temp.prepare(resource, 'create', row_data, jsonb_build_object('tenant', (SELECT org FROM fixture))) AS prepared FROM staff_imports;
SELECT is(pg_temp.refused(prepared), NULL, 'platform staff can prepare an import of ' || resource) FROM staff_runs;
SELECT is(pg_temp.run_import(prepared, (SELECT staff FROM fixture)), 'completed', 'and run it: ' || resource) FROM staff_runs;
SELECT is((SELECT count(*)::int FROM public.lookup_definitions l, fixture WHERE l.category = 'irs_' || replace(org::text, '-', '_') AND l.organization_id IS NULL), 1, 'the lookup is there for everyone');
SELECT is((SELECT count(*)::int FROM public.organizations o, fixture WHERE o.slug = 'import-row-c-' || org), 1, 'and the organization exists');

-- The check itself, for records an import reaches in other ways than the prepare step above.
CREATE TEMP TABLE more AS
SELECT gen_random_uuid() AS sibling, gen_random_uuid() AS sibling_recipient, gen_random_uuid() AS sibling_sender, gen_random_uuid() AS former_staff,
       gen_random_uuid() AS other_user, gen_random_uuid() AS sibling_user, gen_random_uuid() AS sibling_box, gen_random_uuid() AS sibling_owned, gen_random_uuid() AS shared_recipient, gen_random_uuid() AS own_recipient,
       gen_random_uuid() AS twin_own, gen_random_uuid() AS twin_sibling, gen_random_uuid() AS client_label, gen_random_uuid() AS own_shipment, gen_random_uuid() AS sibling_shipment,
       gen_random_uuid() AS other_shipment, gen_random_uuid() AS branch, gen_random_uuid() AS second_branch, gen_random_uuid() AS other_branch,
       gen_random_uuid() AS other_second_branch, gen_random_uuid() AS transfer, gen_random_uuid() AS other_transfer, gen_random_uuid() AS label,
       gen_random_uuid() AS other_label, gen_random_uuid() AS other_template, gen_random_uuid() AS shared_template;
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
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT sibling_user, org, sibling_user || '@example.invalid', 'Client A3 admin', 'client_admin', 'active', 'client', sibling FROM fixture, more;
CREATE FUNCTION pg_temp.lookup(p_category TEXT) RETURNS TEXT LANGUAGE sql AS $$
  SELECT v.value FROM public.lookup_values v JOIN public.lookup_definitions d ON d.id = v.lookup_definition_id
   WHERE d.category = p_category AND v.status = 'active' ORDER BY v.sort_order NULLS LAST, v.value LIMIT 1;
$$;
INSERT INTO public.shipments (id, organization_id, client_id, sender_id, tracking_number, status, service_type)
SELECT s.id, s.org, s.client, s.sender, 'IRS-' || left(s.id::text, 8), pg_temp.lookup('shipment_status'), pg_temp.lookup('service_type')
  FROM fixture f, more m, LATERAL (VALUES (m.own_shipment, f.org, f.client, f.sender), (m.sibling_shipment, f.org, m.sibling, NULL),
    (m.other_shipment, f.other_org, f.other_client, f.other_sender)) AS s(id, org, client, sender);
INSERT INTO public.branches (id, organization_id, code, name)
SELECT b.id, b.org, 'irs-' || left(b.id::text, 8), 'Branch' FROM fixture f, more m,
  LATERAL (VALUES (m.branch, f.org), (m.second_branch, f.org), (m.other_branch, f.other_org), (m.other_second_branch, f.other_org)) AS b(id, org);
INSERT INTO public.warehouse_transfers (id, organization_id, from_branch_id, to_branch_id)
SELECT transfer, org, branch, second_branch FROM fixture, more UNION ALL SELECT other_transfer, other_org, other_branch, other_second_branch FROM fixture, more;
INSERT INTO public.label_template_specs (id, organization_id, template_key, template_scope_type, template_scope_id, renderer_config)
SELECT label, org, 'irs-own', 'tenant', org, '{}'::jsonb FROM fixture, more
UNION ALL SELECT client_label, org, 'irs-client', 'client', client, '{}'::jsonb FROM fixture, more
UNION ALL SELECT other_label, other_org, 'irs-other', 'tenant', other_org, '{}'::jsonb FROM fixture, more;
INSERT INTO public.workflow_templates (id, name, version, status, scope_type, scope_id)
SELECT other_template, 'irs-' || other_template, 1, 'draft', 'tenant', other_org FROM fixture, more
UNION ALL SELECT shared_template, 'irs-' || shared_template, 1, 'draft', 'global', NULL FROM more;

-- One real import for every table an organization can import.
CREATE TEMP TABLE valid AS
SELECT v.* FROM fixture, more, LATERAL (VALUES
  ('addresses', jsonb_build_object('client_id', client, 'raw_input', 'x', 'city', 'Riyadh', 'province', 'Riyadh', 'validation_status', pg_temp.lookup('address_validation_status'))),
  ('recipients', jsonb_build_object('client_id', client, 'name', 'New', 'phone_number', '+966500000011', 'external_id', 'EXT-NEW')),
  ('clients', jsonb_build_object('name', 'New', 'slug', 'import-row-new-' || org, 'status', 'active', 'account_manager_id', ops)),
  ('shipments', jsonb_build_object('client_id', client, 'sender_id', sender, 'recipient_id', recipient, 'tracking_number', 'IRS-NEW',
    'client_reference_number', 'IRS-NEW', 'service_type', pg_temp.lookup('service_type'), 'status', pg_temp.lookup('shipment_status'))),
  ('shipment_boxes', jsonb_build_object('client_id', client, 'shipment_id', own_shipment, 'box_number', '7', 'barcode', 'IRSBOX:7')),
  ('shipment_reference_numbers', jsonb_build_object('client_id', client, 'shipment_id', own_shipment, 'reference_type', pg_temp.lookup('shipment_reference_type'), 'reference_value', 'v')),
  ('warehouse_transfer_items', jsonb_build_object('client_id', client, 'shipment_id', own_shipment, 'transfer_id', transfer, 'added_by_user_id', ops)),
  ('label_sections', jsonb_build_object('template_id', label, 'section_key', 'irs', 'x', '1', 'y', '1', 'width', '1', 'height', '1')),
  ('label_design_tokens', jsonb_build_object('template_id', label, 'token_type', pg_temp.lookup('label_design_token_type'), 'token_key', 'irs', 'value', '{"a": 1}'))
) AS v(resource, row_data)
UNION ALL SELECT 'support_cases', '{"subject": "x"}';
GRANT SELECT ON valid TO authenticated;
CREATE FUNCTION pg_temp.imported(p_resource TEXT, p_row JSONB) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_prepared JSONB; v_result TEXT;
BEGIN
  PERFORM pg_temp.act_as(ops) FROM fixture;
  v_prepared := pg_temp.prepare(p_resource, 'create', p_row,
    CASE WHEN p_resource = 'support_cases' THEN (SELECT jsonb_build_object('client', client, 'sender', sender) FROM fixture) ELSE '{}' END);
  IF (v_prepared->>'blocked_count')::int > 0 THEN RETURN v_prepared#>>'{rows,0,diagnostics}'; END IF;
  PERFORM pg_temp.run_import(v_prepared, (SELECT ops FROM fixture));
  SELECT execution_status || CASE WHEN execution_status = 'succeeded' THEN '' ELSE diagnostics::text END INTO v_result
    FROM public.tabular_import_run_rows WHERE run_id = (v_prepared->>'run_id')::uuid;
  RETURN v_result;
END;
$$;
-- Screens only read senders and shipment changes: the first is a view, the second has no field of its table.
SELECT is(pg_temp.imported(resource, row_data), 'succeeded', 'an organization imports ' || resource) FROM valid;
SELECT set_eq('SELECT resource FROM valid', $$SELECT r->>'key' FROM jsonb_array_elements(public.ui_read_registry_v1()->'resources') r
  JOIN public.tabular_import_ownership_v1() o ON o.writes > 0 AND o.relation::regclass = to_regclass(r->>'relation')
  WHERE (r#>>'{import,enabled}')::boolean AND r->>'key' NOT IN ('senders', 'customer_shipment_changes')$$,
  'and every table on the list that the screens offer is covered above');

CREATE FUNCTION pg_temp.outside(p_relation TEXT, p_row JSONB, p_target UUID DEFAULT NULL, p_run JSONB DEFAULT '{}'::jsonb)
RETURNS TEXT LANGUAGE sql AS $$
  SELECT public.tabular_import_row_outside_v1(jsonb_populate_record(NULL::public.tabular_import_runs,
    jsonb_build_object('organization_id', f.org, 'created_by', f.ops, 'prepared_by_platform', FALSE) || p_run), CASE WHEN p_relation LIKE '%.%' THEN p_relation ELSE 'public.' || p_relation END, p_row, 'id', p_target::text)
    FROM fixture f;
$$;

-- An organization id counts as an id, however it is written.
SELECT is(pg_temp.outside('recipients', jsonb_build_object('organization_id', upper(org::text), 'client_id', client)), NULL, 'its own organization in capitals is its own organization') FROM fixture;
SELECT is(pg_temp.outside('recipients', jsonb_build_object('organization_id', upper(other_org::text), 'client_id', client)), 'organization_id', 'and another one is still another one') FROM fixture;
SELECT is(pg_temp.outside('mapping_configs', t.row, NULL, jsonb_build_object('created_by', staff, 'prepared_by_platform', TRUE)), t.refused, t.what)
  FROM fixture, LATERAL (VALUES ('{"organization_id": null}'::jsonb, NULL, 'platform staff can add a record of nobody to a table without a rule'),
    (jsonb_build_object('organization_id', org), NULL, 'or one of the organization of the import'),
    (jsonb_build_object('organization_id', other_org), 'organization_id', 'but not one of another organization')) AS t(row, refused, what);
SELECT is(pg_temp.outside('recipients', '{"name": "X"}', NULL, jsonb_build_object('created_by', staff, 'prepared_by_platform', TRUE)), 'organization_id',
  'a table with a rule needs its owner from platform staff too') FROM fixture;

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
SELECT is(pg_temp.outside('addresses', jsonb_build_object('organization_id', org), NULL, jsonb_build_object('client_id', client)), 'client_id',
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
SELECT is(pg_temp.outside('recipients', jsonb_build_object('organization_id', org, 'client_id', client, 'name', 'X'), other_recipient), 'id',
  'a recipient of another organization cannot be moved here') FROM fixture;
INSERT INTO public.shipment_boxes (id, organization_id, client_id, shipment_id, box_number, barcode)
SELECT sibling_box, org, sibling, sibling_shipment, 1, 'IRSSIBLING:1' FROM fixture, more;
SELECT is(pg_temp.outside('shipment_boxes', jsonb_build_object('shipment_id', own_shipment, 'client_id', client), sibling_box, jsonb_build_object('client_id', client)), 'id',
  'nor a box of another client, for an import that names a client') FROM fixture, more;
-- One sender among several of a client.
INSERT INTO public.recipients (id, organization_id, client_id, owner_sender_id, external_id, name, phone_number)
SELECT r.id, org, client, r.owner, r.key, r.key, r.phone FROM fixture, more, LATERAL (VALUES
  (sibling_owned, sibling_sender, 'EXT-S2', '+966500000021'), (shared_recipient, NULL, 'EXT-SHARED', '+966500000022'), (own_recipient, sender, 'EXT-S1', '+966500000023'),
  (twin_own, sender, 'EXT-TWIN', '+966500000024'), (twin_sibling, sibling_sender, 'EXT-TWIN', '+966500000025')) AS r(id, owner, key, phone);
CREATE FUNCTION pg_temp.as_sender(p_resource TEXT, p_mode TEXT, p_row JSONB) RETURNS JSONB LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.act_as(ops) FROM fixture;
  RETURN pg_temp.prepare(p_resource, p_mode, p_row, (SELECT jsonb_build_object('tenant', org, 'client', client, 'sender', sender) FROM fixture));
END;
$$;
CREATE TEMP TABLE sender_runs AS SELECT c.key, pg_temp.as_sender('recipients', 'upsert', jsonb_build_object('external_id', c.key, 'name', 'Changed', 'phone_number', c.phone)) AS prepared
  FROM (VALUES ('EXT-S2', '+966500000031'), ('EXT-SHARED', '+966500000022'), ('EXT-S1', '+966500000023'), ('EXT-TWIN', '+966500000024'), ('EXT-NONE', '+966500000032')) AS c(key, phone);
SELECT is(prepared#>>'{rows,0,target_record_id}', NULL, 'the recipient of another sender is not given away') FROM sender_runs WHERE key = 'EXT-S2';
SELECT is((SELECT (prepared#>'{rows,0}') - ARRAY['id', 'mapped_row', 'original_row'] FROM sender_runs WHERE key = 'EXT-S2'),
  (SELECT (prepared#>'{rows,0}') - ARRAY['id', 'mapped_row', 'original_row'] FROM sender_runs WHERE key = 'EXT-NONE'), 'and the answer is the same as for one that does not exist');
SELECT is(pg_temp.refused(prepared), 'id', 'a recipient that the client shares cannot be changed for one sender') FROM sender_runs WHERE key = 'EXT-SHARED';
SELECT is(prepared#>>'{rows,0,target_record_id}', own_recipient::text, 'its own recipient is found') FROM sender_runs, more WHERE key = 'EXT-S1';
SELECT is(prepared#>>'{rows,0,target_record_id}', twin_own::text, 'also when another sender has one with the same number') FROM sender_runs, more WHERE key = 'EXT-TWIN';
SELECT is(pg_temp.run_import(prepared, (SELECT ops FROM fixture)), 'completed', 'and its own recipient can change') FROM sender_runs WHERE key = 'EXT-S1';
SELECT is(pg_temp.run_import(prepared, (SELECT ops FROM fixture)), 'completed', 'and a new one can be added') FROM sender_runs WHERE key = 'EXT-NONE';
SELECT is((SELECT string_agg(name, ',' ORDER BY external_id) FROM public.recipients, more WHERE id IN (sibling_owned, shared_recipient, own_recipient)), 'Changed,EXT-S2,EXT-SHARED',
  'only its own recipient changed');
SELECT is(pg_temp.outside('recipients', '{"name": "X"}', t.id, jsonb_build_object('client_id', client, 'sender_id', sender)), t.refused, t.what) FROM fixture, more, LATERAL (VALUES
  (shared_recipient, 'id', 'the check when the row is written refuses a shared recipient'), (sibling_owned, 'id', 'and one of another sender'),
  (own_recipient, NULL, 'but not its own')) AS t(id, refused, what);
SELECT is(pg_temp.outside('recipients', '{"name": "X"}', shared_recipient, jsonb_build_object('client_id', client)), NULL, 'an import for the whole client can change a shared recipient') FROM fixture, more;
-- The recipient of a shipment in the same file.
CREATE TEMP TABLE linked_runs AS SELECT c.key, pg_temp.as_sender('shipments', 'create', jsonb_build_object('tracking_number', 'IRS-' || c.key, 'client_reference_number', 'IRS-' || c.key,
    'service_type', pg_temp.lookup('service_type'), 'status', pg_temp.lookup('shipment_status'), 'recipient.external_id', c.key, 'recipient.name', 'New', 'recipient.phone_number', c.phone))#>'{rows,0,related_nodes,0}' AS node
  FROM (VALUES ('EXT-S2', '+966500000041'), ('EXT-SHARED', '+966500000022')) AS c(key, phone);
SELECT is(concat_ws(' ', node->>'action', node->>'target_record_id'), 'create', 'a shipment does not link to the recipient of another sender') FROM linked_runs WHERE key = 'EXT-S2';
SELECT ok(node IS NOT NULL AND node->>'action' IN ('link', 'create') AND COALESCE(node->>'target_record_id', shared_recipient::text) = shared_recipient::text, 'and still uses one that the client shares') FROM linked_runs, more WHERE key = 'EXT-SHARED';

-- Tables that are not on the list, whatever the row says.
SELECT is_empty($$SELECT DISTINCT r->>'relation' FROM jsonb_array_elements(public.ui_read_registry_v1()->'resources') r
  WHERE (r#>>'{import,enabled}')::boolean AND pg_temp.outside(r->>'relation', '{}') IS DISTINCT FROM 'resource'
    AND NOT EXISTS (SELECT 1 FROM public.tabular_import_ownership_v1() o WHERE o.writes > 0 AND o.relation::regclass = to_regclass(r->>'relation'))$$,
  'no table that the screens offer can be imported without a rule');
SELECT is(pg_temp.outside(t.relation, t.row, t.target), 'resource', t.relation || ' is refused: ' || t.what)
  FROM fixture, more, LATERAL (VALUES
    ('mapping_configs', '{"organization_id": null}'::jsonb, NULL::uuid, 'no owner'),
    ('workflow_templates', jsonb_build_object('scope_type', 'tenant', 'scope_id', org), other_template, 'a template of another organization'),
    ('workflow_templates', jsonb_build_object('scope_type', 'tenant', 'scope_id', org), shared_template, 'a template everyone shares'),
    ('workflow_schedule_triggers', jsonb_build_object('organization_id', org, 'scope_type', 'tenant', 'scope_id', other_org), NULL, 'another scope'),
    ('users', jsonb_build_object('access_scope_type', 'client', 'access_scope_id', other_client), ops, 'an account'),
    ('users', jsonb_build_object('organization_id', org, 'access_scope_type', 'platform'), NULL, 'a platform account'),
    ('support_messages', jsonb_build_object('organization_id', org), NULL, 'a message'),
    ('organizations', '{"name": "X"}', org, 'its own organization'), ('no_such_table', '{}', NULL, 'no table')) AS t(relation, row, target, what);

-- Who counts as platform staff.
SELECT is(pg_temp.outside('workflow_templates', '{"name": "X"}', shared_template, t.run), t.refused, t.what) FROM fixture, more, LATERAL (VALUES
  (jsonb_build_object('created_by', staff, 'prepared_by_platform', TRUE), NULL, 'platform staff can change a shared template'),
  (jsonb_build_object('created_by', former_staff, 'prepared_by_platform', TRUE), 'resource', 'an inactive platform account cannot'),
  (jsonb_build_object('created_by', NULL, 'prepared_by_platform', TRUE), 'resource', 'a run without a creator cannot'),
  (jsonb_build_object('created_by', NULL), 'resource', 'nor one without a creator that the prepare step did not note'),
  (jsonb_build_object('created_by', ops, 'prepared_by_platform', TRUE), 'resource', 'nor an organization account, whatever the run says'),
  (jsonb_build_object('created_by', staff), 'resource', 'nor a run that only names platform staff')) AS t(run, refused, what);
SELECT is((SELECT array_agg(prepared_by_platform ORDER BY prepared_by_platform) FROM (SELECT DISTINCT r.prepared_by_platform FROM public.tabular_import_runs r, fixture f
  WHERE r.organization_id = f.org AND r.created_by IN (f.staff, f.ops)) d), ARRAY[FALSE, TRUE], 'the prepare step notes who prepared a run');
SELECT is((SELECT count(*)::int FROM public.tabular_import_runs r, fixture f WHERE r.prepared_by_platform AND r.created_by IS DISTINCT FROM f.staff AND r.organization_id = f.org), 0,
  'and only for platform staff');
SELECT ok(NOT has_column_privilege(r, 'public.tabular_import_runs', c, p), format('%s cannot %s %s of a run', r, lower(p), c))
  FROM unnest(ARRAY['anon', 'authenticated']) r, unnest(ARRAY['created_by', 'prepared_by_platform']) c, unnest(ARRAY['INSERT', 'UPDATE']) p;

SELECT is(public.tabular_import_row_outside_v1(jsonb_populate_record(NULL::public.tabular_import_runs, jsonb_build_object('organization_id', org, 'created_by', ops)),
  'public.recipients', '{}', 'id', 'not-an-id'), 'id', 'a value that is no id is refused without an error') FROM fixture;

-- Linked records.
SELECT is(pg_temp.outside('shipment_reference_numbers', jsonb_build_object('organization_id', org, 'client_id', client, 'shipment_id', t.id) || t.more, NULL, t.run), t.refused, t.what)
  FROM fixture, more, LATERAL (VALUES
    (own_shipment, '{}'::jsonb, jsonb_build_object('client_id', client, 'sender_id', sender), NULL, 'a number can join a shipment of its own sender'),
    (own_shipment, '{}', jsonb_build_object('client_id', client, 'sender_id', sibling_sender), 'shipment_id', 'but not one of another sender'),
    (sibling_shipment, '{}', jsonb_build_object('client_id', client), 'shipment_id', 'nor one of another client'),
    (sibling_shipment, '{}', '{}', 'shipment_id', 'nor one of another client than the row names'),
    (other_shipment, '{}', '{}', 'shipment_id', 'nor one of another organization'),
    (gen_random_uuid(), '{}', '{}', 'shipment_id', 'nor one that does not exist'),
    (own_shipment, jsonb_build_object('source_id', gen_random_uuid()), '{}', 'source_id', 'an id that leads nowhere is refused')) AS t(id, more, run, refused, what);
SELECT is(pg_temp.outside('warehouse_transfer_items', jsonb_build_object('organization_id', org, 'client_id', client, 'shipment_id', own_shipment) || t.row, NULL, t.run), t.refused, t.what)
  FROM fixture, more, LATERAL (VALUES
    (jsonb_build_object('transfer_id', transfer, 'added_by_user_id', ops), jsonb_build_object('client_id', client), NULL, 'an import for one client can add its shipment to a transfer'),
    (jsonb_build_object('transfer_id', other_transfer), '{}'::jsonb, 'transfer_id', 'but not to a transfer of another organization'),
    (jsonb_build_object('transfer_id', transfer, 'added_by_user_id', other_user), '{}', 'added_by_user_id', 'nor name a person of another organization'),
    (jsonb_build_object('transfer_id', transfer, 'added_by_user_id', sibling_user), jsonb_build_object('client_id', client), 'added_by_user_id', 'nor a person of another client'),
    (jsonb_build_object('transfer_id', transfer), jsonb_build_object('client_id', client, 'sender_id', sender), 'resource', 'an import for one sender cannot')) AS t(row, run, refused, what);
SELECT is(pg_temp.outside('label_sections', jsonb_build_object('organization_id', t.org, 'template_id', t.id), NULL, t.run), t.refused, t.what)
  FROM fixture, more, LATERAL (VALUES (org, label, '{}'::jsonb, NULL, 'its own label can get a section'),
    (org, other_label, '{}', 'template_id', 'a label of another organization cannot'),
    (other_org, label, '{}', 'organization_id', 'nor can a section name another organization'),
    (org, label, jsonb_build_object('client_id', client), 'template_id', 'an import for one client cannot change a label of the whole organization'),
    (org, client_label, jsonb_build_object('client_id', client), NULL, 'but it can change a label of that client'),
    (org, client_label, jsonb_build_object('client_id', sibling), 'template_id', 'and not one of another client'),
    (org, client_label, jsonb_build_object('client_id', client, 'sender_id', sender), 'template_id', 'nor can an import for one sender change a label of its client')) AS t(org, id, run, refused, what);
SELECT is(pg_temp.outside('shipments', jsonb_build_object('organization_id', org, 'client_id', client, 'sender_id', sender, 'recipient_id', recipient), NULL,
  jsonb_build_object('client_id', client, 'sender_id', sender)), NULL, 'an import for one sender can use a recipient its client shares') FROM fixture;
UPDATE public.recipients SET owner_sender_id = sibling_sender FROM fixture, more WHERE id = recipient;
SELECT is(pg_temp.outside('shipments', jsonb_build_object('organization_id', org, 'client_id', client, 'sender_id', sender, 'recipient_id', recipient), NULL,
  jsonb_build_object('client_id', client, 'sender_id', sender)), 'recipient_id', 'but not a recipient of another sender') FROM fixture;

SELECT is((SELECT count(*)::int FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('tabular_import_ownership_v1', 'tabular_import_by_platform_v1',
  'tabular_import_record_outside_v1', 'tabular_import_table_v1', 'tabular_import_match_in_run_v1', 'tabular_import_row_outside_v1', 'tabular_import_row_outside_diagnostic_v1')), 7, 'the seven functions of the check exist');
SELECT ok(NOT has_function_privilege('authenticated', f, 'EXECUTE') AND NOT has_function_privilege('anon', f, 'EXECUTE'), f || ' is not for browser accounts')
  FROM (SELECT p.oid::regprocedure AS f FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('tabular_import_ownership_v1',
    'tabular_import_by_platform_v1', 'tabular_import_record_outside_v1', 'tabular_import_table_v1', 'tabular_import_match_in_run_v1', 'tabular_import_row_outside_v1', 'tabular_import_row_outside_diagnostic_v1')) fns;

SELECT * FROM finish();
ROLLBACK;
