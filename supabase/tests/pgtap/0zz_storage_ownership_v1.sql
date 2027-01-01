BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(43);

SELECT ok(NOT EXISTS (
  SELECT FROM unnest(ARRAY['anon','authenticated','ui_rpc_executor']) caller
  CROSS JOIN unnest(ARRAY['storage_object_ownership_v1','storage_object_ambiguity_v1']) registry
  WHERE has_table_privilege(caller, registry, 'SELECT, INSERT, UPDATE, DELETE')
), 'client roles cannot read or change ownership');
SELECT ok(NOT EXISTS (
  SELECT FROM unnest(ARRAY['anon','authenticated','ui_rpc_executor']) caller
  CROSS JOIN unnest(ARRAY['register_storage_object_ownership_v1(text,text,uuid,text,uuid)',
    'resolve_fieldops_legacy_storage_ownership_v1()', 'assert_tenant_artifact_refs_v1()',
    'capture_artifact_storage_ownership_v1()', 'assert_tenant_storage_column_v1()',
    'assert_label_template_asset_refs_v1()', 'capture_fieldops_vehicle_photo_storage_ownership_v1()',
    'valid_storage_location_v1(text,text)', 'storage_artifact_references_v1()', 'shared_label_storage_path_v1(text)',
    'capture_driver_application_storage_ownership_v1()']) signature
  WHERE has_function_privilege(caller, signature, 'EXECUTE')
), 'client roles have no direct execution grant on ownership definers');
SELECT ok(has_table_privilege('service_role','storage_object_ownership_v1','SELECT')
  AND NOT has_table_privilege('service_role','storage_object_ownership_v1','INSERT, UPDATE, DELETE')
  AND NOT has_table_privilege('service_role','storage_object_ambiguity_v1','INSERT, UPDATE, DELETE'),
  'service can inspect ownership but cannot overwrite or remove a claim directly');

CREATE FUNCTION pg_temp.test_storage_ownership() RETURNS SETOF TEXT LANGUAGE plpgsql AS $$
DECLARE
  a UUID := gen_random_uuid(); b UUID := gen_random_uuid();
  u UUID := gen_random_uuid(); v UUID := gen_random_uuid();
  doc UUID := gen_random_uuid(); ticket UUID := gen_random_uuid(); token UUID; reservation JSONB;
  key_a TEXT := a || '/kyc/photo.jpg'; key_b TEXT := b || '/kyc/photo.jpg';
  ids UUID[] := ARRAY(SELECT gen_random_uuid() FROM generate_series(1,5));
  task_type UUID; signing_task UUID; tenant_asset TEXT := a || '/designer/logo.png';
  oversized TEXT := (SELECT 'legacy/' || string_agg(md5(i::text), '' ORDER BY i) FROM generate_series(1,100) i);
  shared_long TEXT := 'shared/' || substr(oversized,8);
  legacy TEXT := 'legacy/' || gen_random_uuid() || '.jpg';
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', TRUE);
  INSERT INTO organizations(id, name, slug) VALUES (a, 'Storage A', 'storage-' || a), (b, 'Storage B', 'storage-' || b);
  PERFORM set_config('app.organization_onboarding_source', '', TRUE);
  INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
    VALUES (u,a,u || '@example.test','Driver A','driver','active','tenant'),
           (v,b,v || '@example.test','Driver B','driver','active','tenant');
  INSERT INTO artifacts(id, organization_id, storage_bucket, storage_key) VALUES (doc,a,'fieldops-evidence',key_a);
  RETURN NEXT is((SELECT organization_id FROM storage_object_ownership_v1
    WHERE bucket_id='fieldops-evidence' AND object_name=key_a AND source_id=doc), a, 'artifact registers its tenant');
  RETURN NEXT throws_ok(format('UPDATE artifacts SET storage_key=%L WHERE id=%L',key_b,doc),
    '42501','storage_reference_not_canonical','foreign key rejected on update');
  RETURN NEXT throws_ok(format('UPDATE artifacts SET organization_id=%L,storage_key=%L WHERE id=%L',b,key_b,doc),
    '42501','artifact_organization_immutable','artifact cannot switch tenant behind existing links');
  RETURN NEXT throws_ok(format('INSERT INTO artifacts(organization_id,storage_bucket,storage_key) VALUES (%L,%L,%L)',
    a,'fieldops-evidence',a || '/%2e%2e/other'), '42501','storage_reference_not_canonical','encoded traversal rejected');
  INSERT INTO fieldops_v2_kyc_docs(organization_id,user_id,doc_key,storage_path) VALUES (a,u,'idDoc',key_a);
  RETURN NEXT is((SELECT count(*) FROM storage_object_ownership_v1 WHERE object_name=key_a),1::bigint,
    'KYC and artifact references share one claim');
  RETURN NEXT throws_ok(format('UPDATE fieldops_v2_kyc_docs SET organization_id=%L WHERE user_id=%L',b,u),
    '42501','storage_reference_not_canonical','organization-only update cannot bypass the KYC guard');
  RETURN NEXT throws_ok(format('INSERT INTO fieldops_v2_vehicle_photos(organization_id,user_id,angle_paths) VALUES (%L,%L,%L)',
    a,u,jsonb_build_object('front',a || '/front.jpg','rear',key_b)), '42501','storage_reference_not_canonical',
    'one foreign vehicle angle rejects the entire capture');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM storage_object_ownership_v1 WHERE object_name=a || '/front.jpg'),
    'rejected vehicle capture leaves no claims');
  RETURN NEXT throws_ok(format('INSERT INTO fieldops_v2_incidents(organization_id,reported_by_user_id,type_id,severity,photo_storage_path) VALUES (%L,%L,%L,%L,%L)',
    a,u,'collision','high',key_b),'42501','storage_reference_not_canonical','incident cannot reference a foreign photo');
  RETURN NEXT throws_ok(format('INSERT INTO label_template_specs(organization_id,template_key,template_scope_type,template_scope_id,renderer_config,asset_refs) VALUES (%L,%L,%L,%L,%L,%L)',
    a,'ownership','tenant',a,'{}',jsonb_build_array(jsonb_build_object('path',key_b))),
    '42501','storage_reference_not_canonical','label designer cannot reference another tenant asset');
  INSERT INTO support_cases(id,organization_id,subject) VALUES (ticket,b,'Storage fixture');
  RETURN NEXT throws_ok(format('INSERT INTO support_messages(support_case_id,organization_id,direction,channel,artifact_id) VALUES (%L,%L,%L,%L,%L)',
    ticket,b,'outbound','in_app',doc),'42501','artifact_storage_reference_invalid','support message rejects foreign artifact');
  RETURN NEXT throws_ok(format('INSERT INTO tabular_import_runs(organization_id,resource_key,relation_name,source_artifact_id) VALUES (%L,%L,%L,%L)',
    b,'shipments','shipments',doc),'42501','artifact_storage_reference_invalid','import rejects foreign source');
  RETURN NEXT throws_ok(format('INSERT INTO tabular_import_runs(organization_id,resource_key,relation_name,error_artifact_id) VALUES (%L,%L,%L,%L)',
    b,'shipments','shipments',doc),'42501','artifact_storage_reference_invalid','import rejects foreign error report');
  RETURN NEXT throws_ok(format('INSERT INTO artifact_links(organization_id,artifact_id,resource_type,resource_id,relation_type) VALUES (%L,%L,%L,%L,%L)',
    b,doc,'task',gen_random_uuid(),'pod'),'42501','artifact_storage_reference_invalid','POD rejects foreign attachment');
  INSERT INTO artifact_links(organization_id,artifact_id,resource_type,resource_id,relation_type)
    VALUES (a,doc,'task',gen_random_uuid(),'pod');
  RETURN NEXT is((SELECT organization_id FROM artifact_links WHERE artifact_id=doc),a,'own POD attachment accepted');

  INSERT INTO storage.buckets(id,name,public) VALUES ('fieldops-evidence','fieldops-evidence',FALSE) ON CONFLICT DO NOTHING;
  INSERT INTO marketplace_participant_requests(requested_participant_type_key,requested_organization_id,email,full_name,
    organization_name,status,reviewed_at,decision_metadata)
    VALUES ('freelancer_driver',a,gen_random_uuid() || '@example.test','Test Driver','Storage A','pending',now(),
      '{"request_additional_docs":true,"requested_documents":["license"]}') RETURNING public_status_token INTO token;
  reservation := api.driver_application_document_reserve_v1(token,gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('type','license','sha256',repeat('a',64),'size_bytes',1,'content_type','image/png')));
  RETURN NEXT ok((reservation->>'organization_id')::uuid = a
    AND (reservation->>'request_id')::uuid = (SELECT id FROM marketplace_participant_requests WHERE public_status_token = token)
    AND reservation#>>'{manifest,0,storage_key}' = a || '/driver-applications/' || (reservation->>'request_id')
        || '/' || (reservation->>'attempt_id') || '/1-' || repeat('a',64),
    'driver reservation uses the server-resolved tenant');
  RETURN NEXT is((SELECT organization_id FROM storage_object_ownership_v1
    WHERE object_name=reservation#>>'{manifest,0,storage_key}' AND source_id=(reservation->>'attempt_id')::uuid),
    a,'driver reservation and owner commit together');

  RETURN NEXT ok(valid_storage_location_v1('x',repeat('a',2047))
    AND NOT valid_storage_location_v1('xx',repeat('a',2047)), 'combined index key is bounded at 2048 bytes');
  INSERT INTO task_types(organization_id,key,name) VALUES (b,'ownership_sign','Ownership sign') RETURNING id INTO task_type;
  INSERT INTO tasks(organization_id,task_type_id,task_type_key,status,priority)
    VALUES (b,task_type,'ownership_sign','open',50) RETURNING id INTO signing_task;
  RETURN NEXT throws_ok(format('INSERT INTO contactless_pod_submissions(organization_id,task_id,issued_by,token_digest,expires_at,signature_artifact_id)
    VALUES (%L,%L,%L,%L,now(),%L)',b,signing_task,v,uuid_send(gen_random_uuid()),doc),
    '42501','artifact_storage_reference_invalid','signing receipt rejects a foreign signature');
  RETURN NEXT throws_ok(format('INSERT INTO artifacts(organization_id,storage_bucket,storage_key) VALUES (%L,%L,%L)',
    a,'bad/bucket',key_a),'42501','storage_reference_not_canonical','malformed bucket rejected before registration');
  RETURN NEXT throws_ok(format('INSERT INTO fieldops_v2_kyc_docs(organization_id,user_id,doc_key,storage_path) VALUES (%L,%L,%L,%L)',
    a,u,'idDoc',a || '/' || oversized),'42501','storage_reference_not_canonical','oversized canonical key rejected before indexing');

  -- Default first. Neither source can turn a shared default into a tenant object.
  INSERT INTO label_template_specs(organization_id,template_key,template_scope_type,template_scope_id,renderer_config,asset_refs)
    VALUES (a,'defaults','tenant',a,'{"assets":[{"path":"global/header.png"}]}','[{"path":"fonts/shared.ttf"}]'),
      (a,'tenant-logo','tenant',a,'{}',jsonb_build_array(jsonb_build_object('path',tenant_asset)));
  RETURN NEXT throws_ok(format('INSERT INTO artifacts(organization_id,storage_bucket,storage_key) VALUES (%L,%L,%L)',
    a,'label-render-assets','global/header.png'),'42501','storage_reference_not_canonical','shared template first rejects artifact claim');
  RETURN NEXT throws_ok(format('INSERT INTO artifacts(organization_id,storage_bucket,storage_key) VALUES (%L,%L,%L)',
    a,'label-render-assets','logos/shared.png'),'42501','storage_reference_not_canonical','legacy logo cannot acquire a new claim');

  -- Simulate a previously derived claim followed by a copied default.
  INSERT INTO storage_object_ownership_v1(bucket_id,object_name,organization_id)
    VALUES ('label-render-assets','global/header.png',a);
  RETURN NEXT throws_ok(format('INSERT INTO label_template_specs(organization_id,template_key,template_scope_type,template_scope_id,renderer_config,asset_refs)
    VALUES (%L,%L,%L,%L,%L,%L)',b,'collision','tenant',b,'{}','[{"path":"global/header.png"}]'),
    '42501','storage_object_ownership_conflict','artifact first blocks a conflicting shared template');

  -- Reproduce pre-migration rows while keeping all constraints and foreign keys.
  ALTER TABLE fieldops_v2_kyc_docs DISABLE TRIGGER trg_fieldops_v2_kyc_docs_storage_key_v1;
  INSERT INTO fieldops_v2_kyc_docs(organization_id,user_id,doc_key,storage_path)
    VALUES (a,u,'idDoc',legacy), (b,v,'idDoc',legacy), (a,u,'idDoc',key_b), (a,u,'idDoc','unique/' || legacy),
           (a,u,'idDoc',oversized), (a,u,'idDoc',shared_long), (b,v,'idDoc',shared_long);
  ALTER TABLE fieldops_v2_kyc_docs ENABLE TRIGGER trg_fieldops_v2_kyc_docs_storage_key_v1;
  ALTER TABLE artifacts DISABLE TRIGGER trg_artifacts_storage_ownership_v1;
  INSERT INTO artifacts(id,organization_id,storage_bucket,storage_key)
    SELECT ids[i],a,'fieldops-evidence',CASE WHEN i=1 THEN 'legacy/doc.png' ELSE a || '/linked/' || i END
      FROM generate_series(1,5) i;
  INSERT INTO artifacts(organization_id,storage_bucket,storage_key) VALUES
    (a,'bad/bucket','legacy/photo.png'), (a,'label-render-assets','logos/shared.png'),
    (a,'label-render-assets','global/header.png'), (a,'label-render-assets','global/artifact-only.png');
  ALTER TABLE artifacts ENABLE TRIGGER trg_artifacts_storage_ownership_v1;
  ALTER TABLE label_template_specs DISABLE TRIGGER trg_label_template_asset_refs_v1;
  INSERT INTO label_template_specs(organization_id,template_key,template_scope_type,template_scope_id,renderer_config,asset_refs)
    SELECT tenant,'copied','tenant',tenant,'{"assets":[{"path":"global/header.png"}]}','[{"path":"logos/shared.png"}]'
      FROM unnest(ARRAY[a,b]) tenant;
  ALTER TABLE label_template_specs ENABLE TRIGGER trg_label_template_asset_refs_v1;
  ALTER TABLE support_messages DISABLE TRIGGER trg_support_messages_storage_v1;
  INSERT INTO support_messages(support_case_id,organization_id,direction,channel,artifact_id)
    VALUES (ticket,b,'outbound','in_app',ids[1]);
  ALTER TABLE support_messages ENABLE TRIGGER trg_support_messages_storage_v1;
  ALTER TABLE tabular_import_runs DISABLE TRIGGER trg_import_runs_storage_v1;
  INSERT INTO tabular_import_runs(organization_id,resource_key,relation_name,source_artifact_id,error_artifact_id)
    VALUES (b,'shipments','shipments',ids[2],ids[3]);
  ALTER TABLE tabular_import_runs ENABLE TRIGGER trg_import_runs_storage_v1;
  ALTER TABLE contactless_pod_submissions DISABLE TRIGGER trg_pod_submissions_storage_v1;
  INSERT INTO contactless_pod_submissions(organization_id,task_id,issued_by,token_digest,expires_at,signature_artifact_id)
    VALUES (b,signing_task,v,uuid_send(gen_random_uuid()),now(),ids[4]);
  ALTER TABLE contactless_pod_submissions ENABLE TRIGGER trg_pod_submissions_storage_v1;
  ALTER TABLE artifact_links DISABLE TRIGGER trg_artifact_links_storage_v1;
  INSERT INTO artifact_links(organization_id,artifact_id,resource_type,resource_id,relation_type)
    VALUES (b,ids[5],'task',signing_task,'pod');
  ALTER TABLE artifact_links ENABLE TRIGGER trg_artifact_links_storage_v1;

  PERFORM resolve_fieldops_legacy_storage_ownership_v1();
  RETURN NEXT is((SELECT count(*) FROM storage_object_ambiguity_v1
    WHERE bucket_id='fieldops-evidence' AND organization_id IN (a,b)
      AND object_name IN (SELECT storage_key FROM artifacts WHERE id=ANY(ids))),10::bigint,
    'upgrade blocks both tenants for support, import source, import error, signature and POD IDs');
  RETURN NEXT is((SELECT count(*) FROM storage_object_ambiguity_v1 WHERE bucket_id='label-render-assets'
    AND object_name IN ('logos/shared.png','global/header.png') AND organization_id IN (a,b)),4::bigint,
    'both template asset sources participate in conflict detection');
  RETURN NEXT is((SELECT count(*) FROM storage_object_ambiguity_v1 WHERE organization_id=a AND
    ((bucket_id='bad/bucket' AND object_name='legacy/photo.png') OR
     (bucket_id='label-render-assets' AND object_name='global/artifact-only.png'))),2::bigint,
    'invalid bucket and standalone artifact in shared namespace quarantined');
  RETURN NEXT is((SELECT count(*) FROM storage_object_ambiguity_v1 WHERE bucket_id='fieldops-evidence'
    AND octet_length(object_name)=3207 AND ((object_name=oversized AND organization_id=a)
      OR (object_name=shared_long AND organization_id IN (a,b)))),3::bigint,
    'unique and shared 3207-byte paths retain exact evidence for every tenant');
  RETURN NEXT throws_ok(format('INSERT INTO label_template_specs(organization_id,template_key,template_scope_type,template_scope_id,renderer_config)
    VALUES (%L,%L,%L,%L,%L)',b,'disputed','tenant',b,'{"assets":[{"path":"global/artifact-only.png"}]}'),
    '42501','storage_object_ownership_conflict','quarantined artifact first blocks a new default reference');
  RETURN NEXT is(resolve_fieldops_legacy_storage_ownership_v1(),0,'repeat resolution is idempotent');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM storage_object_ownership_v1 WHERE organization_id IN (a,b)
    AND (object_name IN (SELECT storage_key FROM artifacts WHERE id=ANY(ids))
      OR object_name IN (oversized,shared_long,'logos/shared.png','global/header.png','global/artifact-only.png',
        'fonts/shared.ttf','legacy/photo.png'))),'no stale or new claims after repeated resolution');
  RETURN NEXT is((SELECT count(*) FROM storage_object_ambiguity_v1 WHERE object_name IN (oversized,shared_long)
    AND organization_id IN (a,b)),3::bigint,'repeat resolution retains exact long evidence');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM storage_object_ambiguity_v1 WHERE organization_id IN (a,b)
    AND object_name IN ('fonts/shared.ttf',key_a,tenant_asset)) AND
    (SELECT count(*) FROM storage_object_ownership_v1 WHERE organization_id=a AND object_name IN (key_a,tenant_asset))=2,
    'ordinary defaults need no quarantine and same-tenant assets and POD remain owned');
  RETURN NEXT throws_ok(format('UPDATE artifacts SET storage_key=%L WHERE id=%L',a || '/replacement',ids[1]),
    '42501','artifact_storage_reference_invalid','moving a legacy artifact cannot carry a foreign link to a fresh key');
  RETURN NEXT throws_ok(format('INSERT INTO tabular_import_runs(organization_id,resource_key,relation_name,source_artifact_id) VALUES (%L,%L,%L,%L)',
    a,'shipments','shipments',ids[2]),'42501','artifact_storage_reference_invalid','even owner may not reuse a quarantined import');
  INSERT INTO tabular_import_runs(organization_id,resource_key,relation_name,source_artifact_id)
    VALUES (a,'shipments','shipments',doc);
  RETURN NEXT is((SELECT count(*) FROM tabular_import_runs WHERE source_artifact_id=doc),1::bigint,
    'same-tenant artifact remains available for imports');
  RETURN NEXT is((SELECT count(*) FROM storage_object_ambiguity_v1 WHERE object_name=legacy),2::bigint,
    'shared legacy path retains both tenant classifications across repeated runs');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM storage_object_ownership_v1 WHERE object_name IN (legacy,key_b)),
    'neither shared nor contradictory legacy reference receives ownership');
  RETURN NEXT is((SELECT organization_id FROM storage_object_ownership_v1 WHERE object_name='unique/' || legacy),a,
    'unambiguous legacy evidence retains its owner');
  RETURN NEXT throws_ok(format('INSERT INTO artifacts(organization_id,storage_bucket,storage_key) VALUES (%L,%L,%L)',
    b,'fieldops-evidence',key_b),'42501','storage_object_ownership_ambiguous','a matching prefix cannot reclaim a quarantined key');
END;
$$;
SELECT * FROM pg_temp.test_storage_ownership();
SELECT * FROM finish();
ROLLBACK;
