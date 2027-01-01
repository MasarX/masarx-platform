BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();
\ir ../helpers/tenant_storage_fixture.psql
\ir ../helpers/tenant_erasure_fixture.psql

SELECT ok(NOT EXISTS (
  SELECT FROM unnest(ARRAY['anon','authenticated','service_role','ui_rpc_executor','edge_api_caller_role']) caller
  WHERE has_column_privilege(caller,'public.tenant_storage_deletion_ledger_v1','object_version','SELECT,INSERT,UPDATE')
     OR has_column_privilege(caller,'public.tenant_storage_deletion_ledger_v1','object_version_captured','SELECT,INSERT,UPDATE')
     OR has_function_privilege(caller,'public.tenant_storage_enqueue_v1(uuid,integer)','EXECUTE')
     OR has_function_privilege(caller,'public.tenant_storage_clear_v1(uuid)','EXECUTE')
     OR has_function_privilege(caller,'public.tenant_storage_lease_v1(uuid,uuid)','EXECUTE')
), 'payload evidence, enqueue and lease checks stay private');

CREATE FUNCTION pg_temp.payload_test() RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  org UUID := gen_random_uuid(); peer UUID := gen_random_uuid();
  bucket TEXT := 'payload-' || gen_random_uuid();
  exact UUID := gen_random_uuid(); drift UUID := gen_random_uuid(); bare UUID := gen_random_uuid();
  prior UUID := gen_random_uuid(); neighbor UUID := gen_random_uuid();
  version_key TEXT := 'Opaque-V1.' || gen_random_uuid();
  permit RECORD; changed RECORD; legacy RECORD; unversioned RECORD;
BEGIN
  PERFORM set_config('app.organization_onboarding_source','provision_demo_accounts_v1',true);
  INSERT INTO organizations(id,name,slug) VALUES (org,'Payload','payload-' || org),(peer,'Peer','payload-' || peer);
  PERFORM set_config('app.organization_onboarding_source','',true);
  INSERT INTO organization_lifecycle(organization_id,status) VALUES (org,'closed');
  INSERT INTO storage.buckets(id,name,public) VALUES (bucket,bucket,false);
  INSERT INTO storage.objects(id,bucket_id,name,version) VALUES
    (exact,bucket,org || '/ok','previous'),(drift,bucket,org || '/drift',version_key),
    (bare,bucket,org || '/bare',NULL),(prior,bucket,org || '/legacy',NULL),
    (neighbor,bucket,peer || '/ok',version_key);
  INSERT INTO storage.objects(bucket_id,name,version) VALUES (bucket,org || '/ok',version_key)
    ON CONFLICT (bucket_id,name) DO UPDATE SET version = EXCLUDED.version;
  INSERT INTO tenant_storage_requests_v1(organization_id,closed_at,requested_by,request_reason,next_run_at)
    SELECT org,changed_at,gen_random_uuid(),'Synthetic consent',now() FROM organization_lifecycle WHERE organization_id = org;
  RETURN NEXT is(tenant_storage_enqueue_v1(org),4,'only the closed tenant is queued');
  RETURN NEXT ok(EXISTS (SELECT FROM tenant_storage_deletion_ledger_v1 WHERE object_id = exact
    AND object_version_captured AND object_version = version_key AND object_name = org || '/ok'),
    'enqueue snapshots the upserted version without changing the object ID');
  RETURN NEXT ok(EXISTS (SELECT FROM tenant_storage_deletion_ledger_v1 WHERE object_id = bare
    AND object_version_captured AND object_version IS NULL),'a null version is positive evidence of the bare key');

  -- Consume the ordinary claim API so every later check has a live worker and a real lease.
  CREATE TEMP TABLE payload_claims AS SELECT * FROM api.tenant_storage_claim_deletions_v1();
  SELECT * INTO STRICT permit FROM payload_claims WHERE object_name = org || '/ok';
  SELECT * INTO STRICT changed FROM payload_claims WHERE object_name = org || '/drift';
  SELECT * INTO STRICT legacy FROM payload_claims WHERE object_name = org || '/legacy';
  SELECT * INTO STRICT unversioned FROM payload_claims WHERE object_name = org || '/bare';
  PERFORM set_config('storage.allow_delete_query','true',true), set_config('storage.operation','storage.object.delete',true),
    set_config('request.method','DELETE',true), set_config('request.jwt.claim.role','service_role',true);
  RETURN NEXT ok(api.tenant_storage_authorize_deletion_v1(changed.id,changed.lease_token),'exact match authorizes once');
  PERFORM set_config('request.headers',jsonb_build_object('x-tenant-storage-lease',changed.lease_token)::text,true);
  RETURN NEXT throws_ok(format('UPDATE storage.objects SET version=NULL WHERE id=%L',drift),
    '42501','storage_path_reserved_for_erasure','the ordinary write guard still precludes version changes');

  -- Seed out-of-band drift on synthetic rows only. All guards are active at permit use.
  SET LOCAL session_replication_role = replica;
  UPDATE storage.objects SET version = CASE WHEN id = drift THEN lower(version_key) ELSE version_key END
    WHERE id IN (drift,bare);
  SET LOCAL session_replication_role = origin;
  RETURN NEXT is(tenant_storage_enqueue_v1(org),0,'another scan never replaces the queued identity');
  RETURN NEXT throws_ok(format('DELETE FROM storage.objects WHERE id=%L',drift),
    '42501','storage_delete_permit_invalid','the real DELETE rejects same ID and differently cased version after authorization');
  RETURN NEXT ok(EXISTS (SELECT FROM storage.objects WHERE id = drift AND version = lower(version_key))
    AND EXISTS (SELECT FROM tenant_storage_deletion_ledger_v1 WHERE id = changed.id AND object_version = version_key),
    'a failed permit leaves the replacement and original evidence intact');
  RETURN NEXT ok(NOT api.tenant_storage_record_deletion_v1(changed.id,changed.lease_token,false,'timeout')
    AND NOT api.tenant_storage_record_deletion_v1(changed.id,changed.lease_token,true),
    'a changed payload can neither be retried under that lease nor acknowledged');
  RETURN NEXT ok(NOT api.tenant_storage_authorize_deletion_v1(unversioned.id,unversioned.lease_token),
    'a bare key cannot authorize a newly versioned payload');
  RETURN NEXT is((SELECT count(*) FROM tenant_storage_deletion_ledger_v1 WHERE id IN (changed.id,unversioned.id)
    AND status = 'dead' AND last_error = 'object_version_changed' AND lease_token IS NULL
    AND lease_until IS NULL AND delete_authorized_at IS NULL),2::bigint,'drift retires both permits');

  -- A previous writer could persist a permit without capturing a version, even when the live row is NULL.
  UPDATE tenant_storage_deletion_ledger_v1 SET object_version_captured = false, delete_authorized_at = now()
    WHERE id = legacy.id;
  PERFORM set_config('request.headers',jsonb_build_object('x-tenant-storage-lease',legacy.lease_token)::text,true);
  RETURN NEXT throws_ok(format('DELETE FROM storage.objects WHERE id=%L',prior),
    '42501','storage_delete_permit_invalid','a live null version cannot retroactively establish legacy evidence');
  RETURN NEXT ok(NOT api.tenant_storage_authorize_deletion_v1(legacy.id,legacy.lease_token),'unknown legacy identity denied');
  RETURN NEXT ok(EXISTS (SELECT FROM tenant_storage_deletion_ledger_v1 WHERE id = legacy.id AND status = 'dead'
    AND last_error = 'unverified_version' AND NOT object_version_captured),'legacy identity remains unknown');

  RETURN NEXT ok(api.tenant_storage_authorize_deletion_v1(permit.id,permit.lease_token),'healthy work remains dispatchable');
  PERFORM set_config('request.headers',jsonb_build_object('x-tenant-storage-lease',permit.lease_token)::text,true);
  RETURN NEXT throws_ok(format('DELETE FROM storage.objects WHERE id=%L',neighbor),
    '42501','storage_delete_permit_invalid','a matching version cannot transfer authority to another tenant');
  DELETE FROM storage.objects WHERE id = exact;
  RETURN NEXT ok(NOT EXISTS (SELECT FROM storage.objects WHERE id = exact)
    AND EXISTS (SELECT FROM storage.objects WHERE id = neighbor AND version = version_key),
    'only the exact payload metadata is removed');
  RETURN NEXT ok(api.tenant_storage_record_deletion_v1(permit.id,permit.lease_token,true),'existing acknowledgement works');
  RETURN NEXT ok(EXISTS (SELECT FROM tenant_storage_deletion_ledger_v1 WHERE id = permit.id
    AND status = 'deleted' AND object_id = exact AND object_version = version_key AND object_version_captured
    AND lease_token IS NULL),'the exact identity outlives metadata and lease consumption');
END; $test$;
SELECT * FROM pg_temp.payload_test();
SELECT * FROM finish();
ROLLBACK;
