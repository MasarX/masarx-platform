BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(24);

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

  -- Reproduce pre-migration rows while keeping all constraints and foreign keys.
  ALTER TABLE fieldops_v2_kyc_docs DISABLE TRIGGER trg_fieldops_v2_kyc_docs_storage_key_v1;
  INSERT INTO fieldops_v2_kyc_docs(organization_id,user_id,doc_key,storage_path)
    VALUES (a,u,'idDoc',legacy), (b,v,'idDoc',legacy), (a,u,'idDoc',key_b), (a,u,'idDoc','unique/' || legacy);
  ALTER TABLE fieldops_v2_kyc_docs ENABLE TRIGGER trg_fieldops_v2_kyc_docs_storage_key_v1;
  PERFORM resolve_fieldops_legacy_storage_ownership_v1();
  PERFORM resolve_fieldops_legacy_storage_ownership_v1();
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
