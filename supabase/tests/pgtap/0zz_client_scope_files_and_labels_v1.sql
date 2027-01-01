-- Client, sender and driver accounts stay inside their own files, import runs, label designs and shipments.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT no_plan();

CREATE FUNCTION pg_temp.act_as(p_user UUID) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  PERFORM set_config('request.jwt.claim.sub', p_user::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user,
      'session_id', gen_random_uuid(), 'exp', floor(extract(epoch FROM now())) + 3600)::text, TRUE);
END;
$$;

CREATE FUNCTION pg_temp.prepare_tokens(p_artifact UUID) RETURNS TEXT LANGUAGE sql AS $$
  SELECT format('SELECT api.tabular_import_prepare_v1(%L::jsonb)', jsonb_build_object(
    'resource_key', 'label_design_tokens', 'scope_context', '{}'::jsonb, 'source_format', 'csv',
    'rule_source', 'manual', 'source_artifact_id', p_artifact,
    'headers', jsonb_build_array('Token'),
    'rules', jsonb_build_array(jsonb_build_object('source_column', 'Token', 'target_field', 'token_key')),
    'rows', jsonb_build_array(jsonb_build_object('Token', 'brand'))));
$$;

CREATE FUNCTION pg_temp.run_checks() RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_other_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid();
  v_other_sender UUID := gen_random_uuid();
  v_ops UUID := gen_random_uuid();
  v_viewer UUID := gen_random_uuid();
  v_client_admin UUID := gen_random_uuid();
  v_sender_user UUID := gen_random_uuid();
  v_driver UUID := gen_random_uuid();
  v_shipment UUID := gen_random_uuid();
  v_other_shipment UUID := gen_random_uuid();
  v_label UUID := gen_random_uuid();
  v_evidence UUID := gen_random_uuid();
  v_ops_file UUID := gen_random_uuid();
  v_client_file UUID := gen_random_uuid();
  v_client_photo UUID := gen_random_uuid();
  v_client_export UUID := gen_random_uuid();
  v_driver_photo UUID := gen_random_uuid();
  v_tenant_draft UUID := gen_random_uuid();
  v_other_draft UUID := gen_random_uuid();
  v_own_draft UUID;
  v_ops_run UUID;
  v_client_run UUID;
  v_design JSONB := '{"templates":{"shipping":{"page":{},"blocks":[]}}}';
  v_certification JSONB := '{"evidence_reference":"TEST-1","printer_model":"Fixture","printer_dpi":203,"media":{"width_inch":4}}';
  v_result JSONB;
  v_command TEXT;
  v_case RECORD;
BEGIN
  INSERT INTO public.organizations (id, name, slug) VALUES (v_org, 'Scope fixture', 'scope-' || v_org::text);
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'Own client', 'scope-' || v_client::text, 'active'),
         (v_other_client, v_org, 'Other client', 'scope-' || v_other_client::text, 'active');
  INSERT INTO public.senders (id, client_id, name, brand_name, status)
  VALUES (v_sender, v_client, 'Own sender', 'Own sender', 'active'),
         (v_other_sender, v_other_client, 'Other sender', 'Other sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES (v_ops, v_org, v_ops::text || '@example.invalid', 'Fixture operator', 'ops_admin', 'active', 'tenant', NULL),
         (v_viewer, v_org, v_viewer::text || '@example.invalid', 'Fixture account manager', 'account_manager', 'active', 'tenant', NULL),
         (v_driver, v_org, v_driver::text || '@example.invalid', 'Fixture driver', 'driver', 'active', 'tenant', NULL),
         (v_client_admin, v_org, v_client_admin::text || '@example.invalid', 'Fixture client admin', 'client_admin', 'active', 'client', v_client),
         (v_sender_user, v_org, v_sender_user::text || '@example.invalid', 'Fixture sender user', 'sender_user', 'active', 'sender', v_sender);
  INSERT INTO public.shipments (id, organization_id, client_id, sender_id, service_type, tracking_number, status)
  VALUES (v_shipment, v_org, v_client, v_sender, 'delivery', 'OWN-' || left(v_shipment::text, 8), 'pending'),
         (v_other_shipment, v_org, v_other_client, v_other_sender, 'delivery', 'OTHER-' || left(v_other_shipment::text, 8), 'pending');
  INSERT INTO public.labels (id, shipment_id, organization_id, client_id, label_type, barcode, barcode_format, file_url, file_size_bytes, generated_at, metadata)
  VALUES (v_label, v_other_shipment, v_org, v_other_client, 'shipping', 'OTHER-' || left(v_other_shipment::text, 8), 'CODE128', 'labels/other.pdf', 100, now(),
    jsonb_build_object('template', jsonb_build_object('template_id', gen_random_uuid(), 'template_version', 1)));
  INSERT INTO public.artifacts (id, organization_id, storage_bucket, storage_key, created_by_user_id, source_system)
  VALUES (v_evidence, v_org, 'fieldops-evidence', v_org || '/other/identity.jpg', v_driver, 'fieldops'),
         (v_driver_photo, v_org, 'fieldops-evidence', v_org || '/driver/photo.jpg', v_driver, 'fieldops'),
         (v_ops_file, v_org, 'tabular-imports', v_org || '/imports/ops.csv', v_ops, 'resource_import_route'),
         (v_client_photo, v_org, 'fieldops-evidence', v_org || '/client/photo.jpg', v_client_admin, 'resource_import_route'),
         (v_client_export, v_org, 'tabular-imports', v_org || '/imports/export.csv', v_client_admin, 'another_service'),
         (v_client_file, v_org, 'tabular-imports', v_org || '/imports/client.csv', v_client_admin, 'resource-import-studio');
  INSERT INTO public.artifact_links (organization_id, artifact_id, resource_type, resource_id, relation_type)
  VALUES (v_org, v_evidence, 'shipments', v_other_shipment, 'evidence');
  INSERT INTO public.label_design_drafts (id, organization_id, scope_type, scope_id, label_type, draft_name, draft_value, status, created_by)
  VALUES (v_tenant_draft, v_org, 'tenant', v_org, 'shipping', 'Tenant draft', v_design, 'draft', v_ops),
         (v_other_draft, v_org, 'client', v_other_client, 'shipping', 'Other client draft', v_design, 'draft', v_ops);

  -- Import files: only the caller's own upload from the import screens can become a run's source.
  PERFORM pg_temp.act_as(v_ops);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(pg_temp.prepare_tokens(v_evidence), '42501',
    'tabular_import_prepare_v1 source artifact is unavailable for this organization', 'an operator cannot attach delivery evidence to an import');
  RETURN NEXT throws_ok(pg_temp.prepare_tokens(v_client_file), '42501', NULL, 'an operator cannot attach another person''s upload');
  EXECUTE pg_temp.prepare_tokens(v_ops_file) INTO v_result;
  v_ops_run := (v_result->>'run_id')::uuid;
  RETURN NEXT ok(v_ops_run IS NOT NULL, 'an operator imports the file they uploaded');
  RETURN NEXT is(jsonb_array_length(api.ui_get_tabular_import_run_v1(v_ops_run)->'artifacts'), 1, 'the operator reads the run with its file');
  RESET ROLE;

  PERFORM pg_temp.act_as(v_client_admin);
  SET LOCAL ROLE authenticated;
  FOR v_case IN SELECT * FROM (VALUES
    (v_evidence, 'evidence of another client'), (v_ops_file, 'an operator''s upload'),
    (v_client_photo, 'a file outside the import bucket'), (v_client_export, 'a file of another service')) AS c(id, label)
  LOOP
    RETURN NEXT throws_ok(pg_temp.prepare_tokens(v_case.id), '42501',
      'tabular_import_prepare_v1 source artifact is unavailable for this organization', 'a client admin cannot attach ' || v_case.label);
  END LOOP;
  EXECUTE pg_temp.prepare_tokens(v_client_file) INTO v_result;
  v_client_run := (v_result->>'run_id')::uuid;
  RETURN NEXT is(api.ui_get_tabular_import_run_v1(v_client_run)->>'client_id', v_client::text, 'a client admin reads a run of their own client');
  FOR v_case IN SELECT * FROM (VALUES
    ('SELECT api.ui_get_tabular_import_run_v1(%L)', 'read'), ('SELECT api.ui_start_tabular_import_run_v1(%L, NULL)', 'start'),
    ('SELECT api.ui_cancel_tabular_import_run_v1(%L, ''wrong file'')', 'cancel')) AS c(command, label)
  LOOP
    RETURN NEXT throws_ok(format(v_case.command, v_ops_run), 'P0002', 'tabular import run not found', 'a client admin cannot ' || v_case.label || ' an operator run');
  END LOOP;
  RESET ROLE;
  UPDATE public.tabular_import_runs SET client_id = v_other_client WHERE id = v_client_run;
  PERFORM pg_temp.act_as(v_client_admin);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.ui_get_tabular_import_run_v1(%L)', v_client_run), 'P0002', 'tabular import run not found', 'a client admin cannot read another client''s run');
  RESET ROLE;

  -- Artifact rows and links.
  FOR v_case IN SELECT * FROM (VALUES
    (v_ops, 'an operator', 6, 1), (v_viewer, 'an account manager', 6, 1), (v_client_admin, 'a client admin', 3, 0),
    (v_sender_user, 'a sender', 0, 0), (v_driver, 'a driver', 2, 1)) AS c(id, label, files, links)
  LOOP
    PERFORM pg_temp.act_as(v_case.id);
    SET LOCAL ROLE authenticated;
    RETURN NEXT is((SELECT count(*)::int FROM api.artifacts), v_case.files, v_case.label || ' sees the right artifact rows');
    RETURN NEXT is((SELECT count(*)::int FROM api.artifact_links WHERE resource_type = 'shipments'), v_case.links, v_case.label || ' sees the right artifact links');
    RESET ROLE;
  END LOOP;

  -- Label sample data follows the shipment.
  FOR v_case IN SELECT * FROM (VALUES
    (v_ops, 'an operator', TRUE, TRUE), (v_viewer, 'an account manager', TRUE, TRUE),
    (v_client_admin, 'a client admin', TRUE, FALSE), (v_sender_user, 'a sender', TRUE, FALSE)) AS c(id, label, own, other)
  LOOP
    PERFORM pg_temp.act_as(v_case.id);
    SET LOCAL ROLE authenticated;
    RETURN NEXT is(api.label_designer_get_sample_payload(v_shipment)->>'ok', v_case.own::text, v_case.label || ' previews with the first client''s shipment');
    v_result := api.label_designer_get_sample_payload(v_other_shipment);
    RETURN NEXT ok((v_result->>'ok')::boolean = v_case.other AND (v_case.other OR v_result->'payload' IS NULL),
      v_case.label || CASE WHEN v_case.other THEN ' previews with' ELSE ' gets no data of' END || ' the other client''s shipment');
    RESET ROLE;
  END LOOP;

  -- Label designs: tenant and other clients' designs are out of reach, the own ones are not.
  PERFORM pg_temp.act_as(v_client_admin);
  SET LOCAL ROLE authenticated;
  FOR v_case IN SELECT * FROM (VALUES
    ('tenant', v_org, v_tenant_draft, 'the organization'), ('client', v_other_client, v_other_draft, 'another client')) AS c(scope_type, scope_id, draft, label)
  LOOP
    RETURN NEXT is(api.label_designer_create_draft(v_case.scope_type, v_case.scope_id, 'shipping', 'x', v_design)->>'ok', 'false', 'a client admin cannot create a design for ' || v_case.label);
    RETURN NEXT is(api.label_designer_update_draft(v_case.draft, NULL, 'changed', NULL)->>'ok', 'false', 'a client admin cannot change a design of ' || v_case.label);
    RETURN NEXT is(api.label_designer_validate_label_design_draft(v_case.draft)->'error'->>'code', 'scope_invalid', 'a client admin cannot check a design of ' || v_case.label);
    RETURN NEXT is(api.label_designer_publish_label_design_draft(v_case.draft, 'x')->'error'->>'code', 'access_denied', 'a client admin cannot publish a design of ' || v_case.label);
    RETURN NEXT is(api.label_designer_archive_draft(v_case.draft, 'x')->>'ok', 'false', 'a client admin cannot archive a design of ' || v_case.label);
    RETURN NEXT is(api.label_designer_list_drafts(v_case.scope_type, v_case.scope_id)->>'ok', 'false', 'a client admin cannot list designs of ' || v_case.label);
    RETURN NEXT is(api.ui_record_label_printer_certification_v1(v_case.scope_type, v_case.scope_id, v_certification)->>'ok', 'false', 'a client admin cannot certify a printer for ' || v_case.label);
    RETURN NEXT throws_ok(format('INSERT INTO api.label_design_drafts (organization_id, scope_type, scope_id, label_type, draft_value) VALUES (%L, %L, %L, ''shipping'', %L)',
      v_org, v_case.scope_type, v_case.scope_id, v_design), '42501', NULL, 'a client admin cannot insert a design row for ' || v_case.label);
  END LOOP;
  RETURN NEXT is_empty('SELECT id FROM api.label_design_drafts', 'a client admin sees no design rows of the organization or another client');
  UPDATE api.label_design_drafts SET draft_name = 'changed';
  DELETE FROM api.label_design_drafts;
  FOR v_case IN SELECT * FROM (VALUES ('client', v_client), ('sender', v_sender)) AS c(scope_type, scope_id)
  LOOP
    v_result := api.label_designer_create_draft(v_case.scope_type, v_case.scope_id, 'shipping', 'Own', v_design);
    v_own_draft := (v_result#>>'{draft,id}')::uuid;
    RETURN NEXT ok(v_own_draft IS NOT NULL, 'a client admin creates a design at own ' || v_case.scope_type || ' scope');
    RETURN NEXT is(api.label_designer_update_draft(v_own_draft, NULL, 'Renamed', NULL)#>>'{draft,draft_name}', 'Renamed', 'and changes it');
    RETURN NEXT is(api.label_designer_get_effective_label_design(v_case.scope_type, v_case.scope_id)->>'ok', 'true', 'and reads the design in force');
    RETURN NEXT is(api.label_designer_archive_draft(v_own_draft, 'done')->>'ok', 'true', 'and archives it');
  END LOOP;
  RETURN NEXT is(api.label_designer_whoami() - ARRAY['user_id', 'organization_id'], '{"ok":true,"can_read":true,"can_write":false}'::jsonb, 'a client admin may use but not change shared label images');
  RESET ROLE;
  RETURN NEXT is((SELECT count(*)::int FROM public.label_design_drafts WHERE id IN (v_tenant_draft, v_other_draft) AND status = 'draft' AND draft_name LIKE '%draft'), 2, 'designs outside the client are unchanged');

  PERFORM pg_temp.act_as(v_sender_user);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(api.label_designer_list_drafts('sender', v_sender)->>'ok', 'true', 'a sender lists designs at own scope');
  RETURN NEXT is(api.label_designer_list_drafts('client', v_client)->>'ok', 'false', 'a sender cannot list the client''s designs');
  RESET ROLE;
  PERFORM pg_temp.act_as(v_viewer);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(api.label_designer_whoami()->>'can_write', 'true', 'organization staff with label_design.write may change shared label images');
  RETURN NEXT is(api.label_designer_update_draft(v_other_draft, NULL, 'Staff draft', NULL)->>'ok', 'true', 'organization staff still change a client''s design');
  RESET ROLE;

  -- Reprint needs labels.reprint, which only organization operators hold.
  FOR v_case IN SELECT * FROM (VALUES (v_client_admin, 'a client admin'), (v_sender_user, 'a sender'), (v_driver, 'a driver'), (v_viewer, 'an account manager')) AS c(id, label)
  LOOP
    PERFORM pg_temp.act_as(v_case.id);
    SET LOCAL ROLE authenticated;
    RETURN NEXT throws_ok(format('SELECT api.request_label_reprint(%L, ''damaged'')', v_label), '42501', NULL, v_case.label || ' cannot reprint a label');
    RESET ROLE;
  END LOOP;
  PERFORM pg_temp.act_as(v_ops);
  SET LOCAL ROLE authenticated;
  v_own_draft := api.request_label_reprint(v_label, 'damaged', v_client_admin);
  RESET ROLE;
  RETURN NEXT is((SELECT requested_by FROM public.label_jobs WHERE id = v_own_draft), v_ops, 'an operator reprints, under their own name');

  -- Objects written straight through the storage service.
  INSERT INTO storage.buckets (id, name, public) VALUES ('fieldops-evidence', 'fieldops-evidence', FALSE) ON CONFLICT DO NOTHING;
  FOR v_case IN SELECT * FROM (VALUES
    (v_driver, 'a driver', TRUE), (v_ops, 'an operator', TRUE), (v_client_admin, 'a client admin', FALSE), (v_sender_user, 'a sender', FALSE)) AS c(id, label, evidence)
  LOOP
    PERFORM pg_temp.act_as(v_case.id);
    SET LOCAL ROLE authenticated;
    RETURN NEXT throws_ok(format('INSERT INTO storage.objects (bucket_id, name, owner) VALUES (''label-render-assets'', %L, %L)', v_org || '/designer/' || v_case.id || '.png', v_case.id),
      '42501', NULL, v_case.label || ' cannot upload a label image past label-designer-assets');
    v_command := format('INSERT INTO storage.objects (bucket_id, name, owner) VALUES (''fieldops-evidence'', %L, %L)', v_org || '/' || v_case.id || '/photo.jpg', v_case.id);
    IF v_case.evidence THEN
      RETURN NEXT lives_ok(v_command, v_case.label || ' uploads evidence');
      RESET ROLE;
      INSERT INTO request_guard.revoked_sessions (session_id, expires_at)
        VALUES (current_setting('request.jwt.claims')::jsonb->>'session_id', now() + interval '1 day');
      SET LOCAL ROLE authenticated;
      RETURN NEXT throws_ok(replace(v_command, 'photo.jpg', 'second.jpg'), '42501', NULL,
        v_case.label || ' cannot upload evidence with the same token after revocation');
    ELSE
      RETURN NEXT throws_ok(v_command, '42501', NULL, v_case.label || ' cannot upload evidence');
    END IF;
    RESET ROLE;
  END LOOP;
END;
$test$;

SELECT * FROM pg_temp.run_checks();

SELECT * FROM finish();
ROLLBACK;
