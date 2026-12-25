-- pgTAP: inside one organization a client reaches its own rows and those of its senders, and a sender reaches only its
-- own. Label templates and settings are also readable from the scope they are inherited from. Organization accounts keep
-- every row of their organization.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
DO $grant$ BEGIN EXECUTE format('GRANT ui_rpc_executor TO %I', current_user); END; $grant$;
SELECT plan(88);

CREATE TEMP TABLE csr_ids (label text PRIMARY KEY, id uuid NOT NULL DEFAULT gen_random_uuid()) ON COMMIT DROP;
INSERT INTO csr_ids (label)
SELECT unnest(ARRAY['org', 'org2', 'client1', 'client2', 'client9', 'sender1', 'sender1b', 'sender2', 'sender9',
  'u_ops', 'u_ops2', 'u_client1', 'u_client2', 'u_sender1', 'u_sender1b', 'u_driver']);
-- Every row a role can see, by table and name.
CREATE TEMP TABLE csr_rows (kind text, label text, id uuid) ON COMMIT DROP;
GRANT SELECT ON csr_ids, csr_rows TO authenticated, ui_rpc_executor;

CREATE FUNCTION pg_temp.csr(p_label text) RETURNS uuid LANGUAGE sql STABLE
AS $$ SELECT id FROM csr_ids WHERE label = p_label $$;

CREATE FUNCTION pg_temp.sign_in(p_user text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', pg_temp.csr(p_user)::text, true),
    set_config('request.jwt.claim.role', 'authenticated', true),
    set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.csr(p_user), 'role', 'authenticated')::text, true);
$$;

CREATE FUNCTION pg_temp.build_csr() RETURNS void LANGUAGE plpgsql AS $build$
DECLARE
  v_org uuid := pg_temp.csr('org');
  v_row record;
  v_template uuid;
  v_shipping uuid := gen_random_uuid();
  v_id uuid;
  v_job uuid;
  v_label uuid;
  v_run uuid;
  v_stage record;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'Read scope ' || label, 'csr-' || id FROM csr_ids WHERE label IN ('org', 'org2');
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  SELECT i.id, pg_temp.csr(v.org), i.label, 'csr-' || i.id, 'active'
  FROM (VALUES ('client1', 'org'), ('client2', 'org'), ('client9', 'org2')) v(label, org) JOIN csr_ids i USING (label);
  INSERT INTO public.senders (id, client_id, name, status)
  SELECT i.id, pg_temp.csr(v.client), i.label, 'active'
  FROM (VALUES ('sender1', 'client1'), ('sender1b', 'client1'), ('sender2', 'client2'), ('sender9', 'client9')) v(label, client)
  JOIN csr_ids i USING (label);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  SELECT i.id, pg_temp.csr(v.org), i.id || '@example.test', i.label, v.user_type, 'active', v.scope, pg_temp.csr(v.scope_label)
  FROM (VALUES
    ('u_ops', 'org', 'ops_admin', 'tenant', NULL), ('u_ops2', 'org2', 'ops_admin', 'tenant', NULL),
    ('u_driver', 'org', 'driver', 'tenant', NULL),
    ('u_client1', 'org', 'client_admin', 'client', 'client1'), ('u_client2', 'org', 'client_admin', 'client', 'client2'),
    ('u_sender1', 'org', 'sender_user', 'sender', 'sender1'), ('u_sender1b', 'org', 'sender_user', 'sender', 'sender1b')
  ) v(label, org, user_type, scope, scope_label) JOIN csr_ids i USING (label);
  FOR v_row IN SELECT * FROM (VALUES ('org', 'u_ops'), ('org2', 'u_ops2')) v(org, usr) LOOP
    PERFORM public.provision_rbac_roles_from_templates_v1(pg_temp.csr(v_row.org), ARRAY['ops_admin'], pg_temp.csr(v_row.usr));
    INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
    SELECT r.organization_id, pg_temp.csr(v_row.usr), r.id, pg_temp.csr(v_row.usr)
    FROM public.rbac_roles r WHERE r.organization_id = pg_temp.csr(v_row.org) AND r.key = 'ops_admin'
    ON CONFLICT DO NOTHING;
  END LOOP;

  -- Templates with one section, one token and their validation, at every scope.
  FOR v_row IN
    SELECT * FROM (VALUES ('tenant', 'tenant', 'org'), ('global', 'global', NULL), ('client1', 'client', 'client1'),
      ('client2', 'client', 'client2'), ('sender1', 'sender', 'sender1'), ('sender1b', 'sender', 'sender1b'),
      ('sender2', 'sender', 'sender2')) v(label, scope, scope_label)
  LOOP
    v_template := gen_random_uuid();
    IF v_row.label = 'tenant' THEN v_shipping := v_template; END IF;
    INSERT INTO public.label_template_specs (id, organization_id, template_key, template_scope_type, template_scope_id, renderer_config)
    VALUES (v_template, v_org, 'csr_' || v_row.label, v_row.scope, pg_temp.csr(v_row.scope_label),
      '{"page":{"width_inch":4,"height_inch":6,"dpi":203},"blocks":[],"barcode":{"type":"CODE128","value_path":"shipment.tracking_number"}}');
    INSERT INTO csr_rows VALUES ('template', v_row.label, v_template), ('validation', v_row.label, v_template);
    INSERT INTO public.label_template_validation (template_id, organization_id) VALUES (v_template, v_org)
    ON CONFLICT DO NOTHING;
    INSERT INTO public.label_sections (organization_id, template_id, section_key, x, y, width, height)
    VALUES (v_org, v_template, 'header', 0, 0, 1, 1) RETURNING id INTO v_id;
    INSERT INTO csr_rows VALUES ('section', v_row.label, v_id);
    INSERT INTO public.label_design_tokens (organization_id, template_id, token_key, token_type, value)
    VALUES (v_org, v_template, 'accent', 'color', '"#112233"') RETURNING id INTO v_id;
    INSERT INTO csr_rows VALUES ('token', v_row.label, v_id);
  END LOOP;

  -- One shipment with a recipient, address, geocode, label, job and version for each sender.
  FOR v_row IN
    SELECT * FROM (VALUES ('sender1', 'client1'), ('sender1b', 'client1'), ('sender2', 'client2')) v(label, client)
  LOOP
    v_id := gen_random_uuid(); v_label := gen_random_uuid(); v_job := gen_random_uuid();
    INSERT INTO public.recipients (id, organization_id, client_id, name, phone_number)
    VALUES (v_id, v_org, pg_temp.csr(v_row.client), 'Recipient ' || v_row.label,
      CASE v_row.label WHEN 'sender1b' THEN '+966500000002' ELSE '+966500000001' END);
    INSERT INTO public.addresses (id, organization_id, client_id, raw_input, city, province, validation_status)
    VALUES (v_id, v_org, pg_temp.csr(v_row.client), 'csr ' || v_row.label, 'Riyadh', 'Riyadh', 'pending');
    INSERT INTO public.geocodes (id, address_id, organization_id, client_id, provider_name, coordinates)
    VALUES (v_id, v_id, v_org, pg_temp.csr(v_row.client), 'pgtap', 'SRID=4326;POINT(46.7 24.7)');
    INSERT INTO public.shipments (id, organization_id, client_id, sender_id, recipient_id, destination_address_id,
      service_type, tracking_number, status)
    VALUES (v_id, v_org, pg_temp.csr(v_row.client), pg_temp.csr(v_row.label), v_id, v_id, 'delivery',
      'CSR' || upper(left(v_id::text, 8)), 'created');
    INSERT INTO public.labels (id, shipment_id, organization_id, client_id, label_type, barcode, barcode_format,
      layout_template_id, file_url, file_size_bytes)
    VALUES (v_label, v_id, v_org, pg_temp.csr(v_row.client), 'shipping', 'CSR-' || v_row.label, 'CODE128', v_shipping,
      'labels/' || v_row.label || '.pdf', 1);
    INSERT INTO public.label_jobs (id, organization_id, client_id, shipment_id, label_type, template_id, template_version,
      template_snapshot, status, idempotency_key)
    VALUES (v_job, v_org, pg_temp.csr(v_row.client), v_id, 'shipping', v_shipping, 1, '{}', 'succeeded', 'csr-' || v_job);
    INSERT INTO public.label_versions (id, label_id, shipment_id, organization_id, client_id, label_job_id, version_number,
      label_type, barcode, barcode_format, file_url, generated_at)
    VALUES (v_job, v_label, v_id, v_org, pg_temp.csr(v_row.client), v_job, 99, 'shipping', 'CSR-' || v_row.label, 'CODE128',
      'labels/' || v_row.label || '.pdf', now());
    INSERT INTO csr_rows VALUES ('shipment', v_row.label, v_id), ('geocode', v_row.label, v_id), ('label', v_row.label, v_label),
      ('job', v_row.label, v_job), ('version', v_row.label, v_job);
  END LOOP;
  FOR v_row IN SELECT * FROM (VALUES ('client1', 'client1'), ('client2', 'client2'), ('organization', NULL)) v(label, client) LOOP
    v_id := gen_random_uuid(); v_job := gen_random_uuid();
    INSERT INTO public.label_jobs (id, organization_id, client_id, target_type, target_id, label_type, template_id,
      template_version, template_snapshot, status, idempotency_key)
    VALUES (v_job, v_org, pg_temp.csr(v_row.client), 'handling_unit', v_id, 'container', v_shipping, 1, '{}', 'succeeded', 'csr-' || v_job);
    INSERT INTO public.label_artifacts (id, organization_id, client_id, target_type, target_id, label_type, barcode,
      barcode_format, layout_template_id, file_url, file_size_bytes, source_label_job_id)
    VALUES (v_id, v_org, pg_temp.csr(v_row.client), 'handling_unit', v_id, 'container', 'CSR-' || v_row.label,
      'CODE128', v_shipping, 'labels/unit-' || v_row.label || '.pdf', 1, v_job);
    INSERT INTO csr_rows VALUES ('artifact', v_row.label, v_id);
  END LOOP;

  -- Decisions made for the organization, a client, or a sender.
  SELECT st.binding_key, st.stage_key INTO STRICT v_stage FROM public.workflow_binding_stage_registry st LIMIT 1;
  SELECT wt.id INTO STRICT v_template FROM public.workflow_templates wt
   WHERE wt.scope_type = public.get_root_scope_type_key_v1() AND wt.status = 'active'
     AND EXISTS (SELECT 1 FROM public.workflow_template_steps s WHERE s.workflow_template_id = wt.id)
   ORDER BY wt.name, wt.id LIMIT 1;
  FOR v_row IN
    SELECT * FROM (VALUES ('organization', NULL, NULL), ('client1', 'client1', NULL), ('client2', 'client2', NULL),
      ('sender1', 'client1', 'sender1'), ('sender1b', 'client1', 'sender1b'), ('sender2', 'client2', 'sender2')) v(label, client, sender)
  LOOP
    v_id := gen_random_uuid();
    INSERT INTO public.settings_resolution_log (id, organization_id, category, winning_scope_type, winning_scope_id, scope_path, inputs)
    VALUES (v_id, v_org, 'pricing_policy', 'tenant', v_org,
      (SELECT jsonb_agg(jsonb_build_object('scope_type', p.t, 'scope_id', p.i))
       FROM (VALUES ('sender', pg_temp.csr(v_row.sender)), ('client', pg_temp.csr(v_row.client)), ('tenant', v_org)) p(t, i)
       WHERE p.i IS NOT NULL), '{}');
    INSERT INTO csr_rows VALUES ('resolution', v_row.label, v_id);
    v_run := public.start_workflow_run(v_template, jsonb_strip_nulls(jsonb_build_object('trigger_source', 'manual',
      'organization_id', v_org, 'client_id', pg_temp.csr(v_row.client), 'sender_id', pg_temp.csr(v_row.sender))));
    INSERT INTO public.workflow_binding_dispatches (id, binding_key, stage_key, organization_id, client_id, sender_id,
      resolved_scope_type, resolved_scope_id, resolved_scope_hash, workflow_template_id, workflow_run_id)
    VALUES (v_id, v_stage.binding_key, v_stage.stage_key, v_org, pg_temp.csr(v_row.client), pg_temp.csr(v_row.sender),
      'tenant', v_org, v_org, v_template, v_run);
    INSERT INTO csr_rows VALUES ('dispatch', v_row.label, v_id);
  END LOOP;

  -- A webhook source of the organization and one of each sender.
  INSERT INTO public.mapping_configs (id, mapping_type, mapping_key, mapping_config, mapping_version, notes)
  VALUES (v_org, 'webhook_inbound', 'pgtap-csr::default', '{}', 1, 'pgTAP read scope');
  INSERT INTO public.webhook_sources (organization_id, sender_id, source_identifier, name, provider_type, auth_token, mapping_config_id)
  SELECT v_org, pg_temp.csr(v.label), 'pgtap-csr-' || v.label, v.label, 'provider', 'token-csr-' || v.label, v_org
  FROM (VALUES ('none'), ('sender1'), ('sender1b'), ('sender2')) v(label);

  -- A price list of its own for each client and sender.
  FOR v_row IN
    SELECT * FROM (VALUES ('tenant', 'org'), ('client', 'client1'), ('client', 'client2'), ('sender', 'sender1'),
      ('sender', 'sender1b'), ('sender', 'sender2')) v(scope, label)
  LOOP
    PERFORM * FROM public.upsert_settings_value_v1(p_category := 'pricing_policy', p_scope_type := v_row.scope,
      p_scope_id := pg_temp.csr(v_row.label),
      p_value := jsonb_build_object('version', 1, 'enabled', true, 'currency', 'SAR', 'rules', '[]'::jsonb),
      p_schema_version := 1, p_change_reason := 'pgtap client_sender_read_scope_v1');
  END LOOP;
END;
$build$;
SELECT pg_temp.build_csr();

-- What each account sees, table by table. The generic lists run as ui_rpc_executor, so the policies are read as that role.
CREATE FUNCTION pg_temp.check_rows() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v record;
  v_seen text[];
  v_c1 text[] := ARRAY['sender1', 'sender1b'];
  v_all text[] := ARRAY['sender1', 'sender1b', 'sender2'];
  v_log text[] := ARRAY['client1', 'client2', 'organization', 'sender1', 'sender1b', 'sender2'];
  v_tpl text[] := ARRAY['client1', 'client2', 'global', 'sender1', 'sender1b', 'sender2', 'tenant'];
BEGIN
  FOR v IN
    SELECT t.*, u.usr, CASE u.usr WHEN 'u_ops' THEN t.ops WHEN 'u_client1' THEN t.client1 WHEN 'u_sender1' THEN t.sender1
      ELSE '{}'::text[] END AS expected
    FROM (VALUES
      ('geocode', 'public.geocodes', 'id', v_all, v_c1, ARRAY['sender1']),
      ('job', 'public.label_jobs', 'id', v_all, v_c1, ARRAY['sender1']),
      ('version', 'public.label_versions', 'id', v_all, v_c1, ARRAY['sender1']),
      ('artifact', 'public.label_artifacts', 'id', ARRAY['client1', 'client2', 'organization'], ARRAY['client1'], '{}'),
      ('template', 'public.v_label_template_directory', 'id', v_tpl,
        ARRAY['client1', 'global', 'sender1', 'sender1b', 'tenant'], ARRAY['client1', 'global', 'sender1', 'tenant']),
      ('section', 'public.label_sections', 'id', v_tpl,
        ARRAY['client1', 'global', 'sender1', 'sender1b', 'tenant'], ARRAY['client1', 'global', 'sender1', 'tenant']),
      ('token', 'public.label_design_tokens', 'id', v_tpl,
        ARRAY['client1', 'global', 'sender1', 'sender1b', 'tenant'], ARRAY['client1', 'global', 'sender1', 'tenant']),
      ('validation', 'public.label_template_validation', 'template_id', v_tpl,
        ARRAY['client1', 'global', 'sender1', 'sender1b', 'tenant'], ARRAY['client1', 'global', 'sender1', 'tenant']),
      -- A sender has no settings.read capability, so it reads no resolution at all.
      ('resolution', 'public.settings_resolution_log', 'id', v_log, ARRAY['client1', 'sender1', 'sender1b'], '{}'),
      ('dispatch', 'public.workflow_binding_dispatches', 'id', v_log, ARRAY['client1', 'sender1', 'sender1b'], ARRAY['sender1'])
    ) t(kind, relation, id_column, ops, client1, sender1)
    CROSS JOIN unnest(ARRAY['u_ops', 'u_client1', 'u_sender1', 'u_ops2']) u(usr)
  LOOP
    PERFORM pg_temp.sign_in(v.usr);
    SET LOCAL ROLE ui_rpc_executor;
    EXECUTE format('SELECT COALESCE(array_agg(r.label ORDER BY r.label COLLATE "C"), ''{}'') FROM csr_rows r JOIN %s t ON t.%I = r.id WHERE r.kind = %L',
      v.relation, v.id_column, v.kind) INTO v_seen;
    SET LOCAL ROLE postgres;
    RETURN NEXT is(v_seen, v.expected, format('%s sees the %s rows in its scope', v.usr, v.kind));
  END LOOP;

  FOR v IN SELECT * FROM (VALUES ('u_ops', v_all), ('u_client1', v_c1), ('u_sender1', ARRAY['sender1'])) t(usr, expected) LOOP
    PERFORM pg_temp.sign_in(v.usr);
    SET LOCAL ROLE authenticated;
    SELECT array_agg(r.label ORDER BY r.label COLLATE "C") INTO v_seen
      FROM csr_rows r JOIN api.ui_geocodes_with_latlng_v1(NULL) g USING (id) WHERE r.kind = 'geocode';
    SET LOCAL ROLE postgres;
    RETURN NEXT is(v_seen, v.expected, v.usr || ' reads coordinates only for addresses it can see');
  END LOOP;
END;
$test$;
SELECT * FROM pg_temp.check_rows();

-- Changing a label section through the generic update.
CREATE FUNCTION pg_temp.try_sql(p_user text, p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_out text;
BEGIN
  PERFORM pg_temp.sign_in(p_user);
  SET LOCAL ROLE authenticated;
  BEGIN
    EXECUTE p_sql INTO v_out;
  EXCEPTION WHEN OTHERS THEN
    v_out := SQLSTATE || ' ' || SQLERRM;
  END;
  SET LOCAL ROLE postgres;
  RETURN v_out;
END;
$$;
CREATE FUNCTION pg_temp.row_id(p_kind text, p_label text) RETURNS uuid LANGUAGE sql STABLE
AS $$ SELECT id FROM csr_rows WHERE kind = p_kind AND label = p_label $$;

CREATE FUNCTION pg_temp.check_section_writes() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE v record;
BEGIN
  FOR v IN SELECT * FROM (VALUES
    ('u_client1', 'client2', false), ('u_client1', 'tenant', false), ('u_client1', 'sender2', false),
    ('u_client1', 'client1', true), ('u_client1', 'sender1b', true), ('u_ops', 'client2', true), ('u_ops2', 'client1', false)
  ) t(usr, label, allowed)
  LOOP
    UPDATE public.label_sections SET height = 1 WHERE id = pg_temp.row_id('section', v.label);
    PERFORM pg_temp.try_sql(v.usr, format('SELECT api.ui_update_resource_v1(%L, %L, %L)', 'label_sections',
      pg_temp.row_id('section', v.label), '{"height": 7}'));
    RETURN NEXT is((SELECT height FROM public.label_sections WHERE id = pg_temp.row_id('section', v.label)),
      CASE WHEN v.allowed THEN 7 ELSE 1 END::numeric,
      format('%s %s the %s label section', v.usr, CASE WHEN v.allowed THEN 'changes' ELSE 'cannot change' END, v.label));
  END LOOP;
END;
$test$;
SELECT * FROM pg_temp.check_section_writes();

-- Sample payload for the label designer.
CREATE FUNCTION pg_temp.sample(p_user text, p_shipment uuid) RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.try_sql(p_user, format(
    'SELECT COALESCE(r #>> ''{error,code}'', (r -> ''payload'' ->> ''shipment_id'')) FROM api.label_designer_get_sample_payload(%L) r', p_shipment));
$$;
SELECT is(pg_temp.sample('u_client1', pg_temp.row_id('shipment', 'sender2')), 'shipment_not_found', 'a client cannot sample another client''s shipment');
SELECT is(pg_temp.sample('u_client1', gen_random_uuid()), 'shipment_not_found', 'an unknown shipment answers the same');
SELECT is(pg_temp.sample('u_sender1', pg_temp.row_id('shipment', 'sender1b')), 'shipment_not_found', 'a sender cannot sample a sibling sender''s shipment');
SELECT is(pg_temp.sample('u_ops2', pg_temp.row_id('shipment', 'sender1')), 'shipment_not_found', 'another organization cannot sample the shipment');
SELECT is(pg_temp.sample('u_client1', pg_temp.row_id('shipment', 'sender1b')), pg_temp.row_id('shipment', 'sender1b')::text, 'a client samples its own shipment');
SELECT is(pg_temp.sample('u_sender1', pg_temp.row_id('shipment', 'sender1')), pg_temp.row_id('shipment', 'sender1')::text, 'a sender samples its own shipment');
SELECT is(pg_temp.sample('u_ops', pg_temp.row_id('shipment', 'sender2')), pg_temp.row_id('shipment', 'sender2')::text, 'an operator samples any shipment of the organization');

-- Reprints.
CREATE FUNCTION pg_temp.reprint(p_user text, p_label uuid) RETURNS text LANGUAGE sql AS $$
  SELECT replace(pg_temp.try_sql(p_user, format('SELECT api.request_label_reprint(%L, ''pgtap'')', p_label)), p_label::text, 'X');
$$;
SELECT is(pg_temp.reprint('u_sender1', pg_temp.row_id('label', 'sender2')), 'P0001 Access denied for label X', 'a sender cannot reprint another client''s label');
SELECT is(pg_temp.reprint('u_sender1', gen_random_uuid()), 'P0001 Access denied for label X', 'an unknown label answers the same');
SELECT is(pg_temp.reprint('u_sender1', pg_temp.row_id('label', 'sender1')), 'P0001 labels.reprint capability is required', 'a sender needs the reprint capability for its own label');
SELECT alike(pg_temp.reprint('u_driver', pg_temp.row_id('label', 'sender1')), 'P0001 %', 'a driver cannot reprint a label');
SELECT is(pg_temp.reprint('u_client1', pg_temp.row_id('artifact', 'client2')), 'P0001 Access denied for label X', 'a client cannot reprint another client''s handling unit label');
SELECT is(pg_temp.reprint('u_client1', pg_temp.row_id('artifact', 'client1')), 'P0001 labels.reprint capability is required', 'a client needs the reprint capability for a handling unit label');
SELECT is((SELECT count(*) FROM public.label_jobs WHERE job_purpose = 'reprint' AND organization_id = pg_temp.csr('org')), 0::bigint, 'a refused reprint leaves no print job');
SELECT matches(pg_temp.reprint('u_ops', pg_temp.row_id('label', 'sender2')), '^[0-9a-f-]{36}$', 'an operator reprints a label of the organization');

-- Settings lookups: the winning scope, or 42501.
CREATE FUNCTION pg_temp.policy(p_user text, p_call text, p_context jsonb) RETURNS text LANGUAGE sql AS $$
  SELECT CASE WHEN r LIKE '42501%' THEN '42501' ELSE r END
  FROM pg_temp.try_sql(p_user, format('SELECT r.scope_type FROM public.%s r', format(p_call, p_context))) r;
$$;
CREATE FUNCTION pg_temp.ctx(p_org text, p_client text, p_sender text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object('organization_id', pg_temp.csr(p_org), 'client_id', pg_temp.csr(p_client), 'sender_id', pg_temp.csr(p_sender)));
$$;
SELECT is(pg_temp.policy(v.usr, 'resolve_pricing_policy(%L)', pg_temp.ctx(v.org, v.client, v.sender)), v.expected,
  format('%s with %s, %s, %s: %s', v.usr, v.org, v.client, v.sender, v.expected))
FROM (VALUES
  ('u_client1', 'org', 'client2', NULL, '42501'),
  ('u_client1', NULL, 'client2', NULL, '42501'),
  ('u_client1', 'org', NULL, 'sender2', '42501'),
  ('u_client1', 'org', 'client1', 'sender1b', 'sender'),
  ('u_client1', 'org', 'client1', NULL, 'client'),
  ('u_client1', 'org', NULL, NULL, 'tenant'),
  ('u_sender1', 'org', 'client1', 'sender1b', '42501'),
  ('u_sender1', 'org', 'client2', NULL, '42501'),
  ('u_sender1', 'org', 'client1', 'sender1', 'sender'),
  ('u_sender1', 'org', 'client1', NULL, 'client'),
  ('u_ops', 'org', 'client2', 'sender2', 'sender'),
  ('u_driver', 'org', 'client2', NULL, 'client'),
  ('u_ops2', 'org', NULL, NULL, '42501')
) v(usr, org, client, sender, expected);

SELECT is(pg_temp.policy(v.usr, 'resolve_pricing_policy(%L)', pg_temp.ctx('org', NULL, NULL) || jsonb_build_object('webhook_source_id',
    (SELECT ws.id FROM public.webhook_sources ws WHERE ws.source_identifier = 'pgtap-csr-' || v.source))), v.expected,
  format('%s with the webhook source of %s: %s', v.usr, v.source, v.expected))
FROM (VALUES
  ('u_client1', 'sender2', '42501'), ('u_client1', 'sender1b', 'sender'), ('u_client1', 'none', 'tenant'),
  ('u_sender1', 'sender1b', '42501'), ('u_sender1', 'sender1', 'sender'), ('u_ops', 'sender2', 'sender')
) v(usr, source, expected);

-- The other lookup helpers reach the same check.
SELECT is(pg_temp.policy('u_client1', 'resolve_settings_row_from_context(''pricing_policy'', %L)', pg_temp.ctx('org', 'client2', NULL)), '42501', 'the context lookup refuses a sibling client');
SELECT is(pg_temp.policy('u_sender1', 'resolve_settings_row_from_context(''pricing_policy'', %L)', pg_temp.ctx('org', 'client1', 'sender1')), 'sender', 'the context lookup answers a sender for itself');
SELECT is(pg_temp.policy('u_client1', 'marketplace_policy_lookup_v1(''marketplace_policy'', %L)', pg_temp.ctx('org', 'client2', NULL)), '42501', 'the marketplace lookup refuses a sibling client');
SELECT is(pg_temp.policy('u_client1', 'resolve_cod_policy(%L)', pg_temp.ctx('org', 'client2', NULL)), '42501', 'the COD lookup refuses a sibling client');

RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
