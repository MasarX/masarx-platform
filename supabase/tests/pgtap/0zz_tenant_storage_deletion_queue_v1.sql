BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT ok(NOT EXISTS (
  SELECT FROM unnest(ARRAY['anon','authenticated','ui_rpc_executor','service_role']) caller
  CROSS JOIN unnest(ARRAY['tenant_storage_deletion_ledger_v1','tenant_storage_requests_v1']) relation
  WHERE has_table_privilege(caller, relation, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
), 'no direct queue access even for workers');
SELECT ok(NOT EXISTS (
  SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  CROSS JOIN unnest(ARRAY['anon','authenticated','ui_rpc_executor']) caller
  WHERE n.nspname IN ('public','api') AND p.proname LIKE 'tenant_storage_%'
    AND has_function_privilege(caller,p.oid,'EXECUTE')
), 'no client can invoke an internal helper or worker API');
SELECT ok(NOT has_function_privilege('service_role','public.tenant_storage_dispatchable_v1(public.tenant_storage_requests_v1)',
  'EXECUTE'),'dispatch eligibility is private to the queue');
SELECT ok(NOT has_function_privilege('service_role','public.tenant_storage_guard_write_v1()','EXECUTE'),
  'the write guard remains trigger-only');
SELECT ok(NOT EXISTS (
  SELECT FROM unnest(ARRAY['service_role','edge_api_caller_role']) caller
  CROSS JOIN unnest(ARRAY['tenant_storage_driver_request_id_v1(text)','tenant_storage_path_tenants_v1(text)',
    'tenant_storage_guard_approval_v1()','tenant_storage_guard_write_v1()','tenant_storage_guard_delete_v1()']) routine
  WHERE has_function_privilege(caller,'public.' || routine,'EXECUTE')
), 'worker and Edge roles cannot call the legacy parser or guards directly');
SELECT is((SELECT array_agg(p.oid::regprocedure::text ORDER BY p.proname) FROM pg_proc p WHERE p.pronamespace = 'api'::regnamespace
           AND p.proname LIKE 'tenant_storage_%' AND has_function_privilege('service_role',p.oid,'EXECUTE')),
          ARRAY['api.tenant_storage_authorize_deletion_v1(uuid,uuid)','api.tenant_storage_claim_deletions_v1(integer)',
                'api.tenant_storage_record_deletion_v1(uuid,uuid,boolean,text)'],'exact service worker entry points in api');
SELECT ok(NOT has_function_privilege('service_role','public.tenant_storage_guard_delete_v1()','EXECUTE'),'guard is trigger-only');
SELECT throws_ok('SELECT api.tenant_storage_claim_deletions_v1(501)',
  '22023','invalid_storage_limit','oversize claim rejected');
SELECT throws_ok('SELECT public.tenant_storage_orphan_scan_v1(gen_random_uuid(),NULL)',
  '22023','invalid_storage_scan','unbounded scan rejected');

\ir ../helpers/tenant_storage_fixture.psql
-- Exercise the exact Storage trigger on synthetic rows, without changing
-- Storage metadata or disabling Storage's own direct-delete protection.
SELECT ok(EXISTS (SELECT FROM pg_trigger WHERE tgrelid = 'storage.objects'::regclass
  AND tgfoid = 'public.tenant_storage_guard_delete_v1()'::regprocedure AND tgenabled = 'O'
  AND tgtype = 11), 'Storage invokes the guard before each row deletion');
CREATE TEMP TABLE deletion_probe(id UUID, bucket_id TEXT, name TEXT);
CREATE TRIGGER deletion_guard BEFORE DELETE ON deletion_probe
  FOR EACH ROW EXECUTE FUNCTION public.tenant_storage_guard_delete_v1();

CREATE FUNCTION pg_temp.queue_test() RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  a UUID := gen_random_uuid(); b UUID := gen_random_uuid(); c UUID := gen_random_uuid();
  bucket TEXT := 'queue-' || gen_random_uuid();
  driver UUID := gen_random_uuid();
  first_key TEXT := a || '/driver-applications/' || driver || '/first'; second_key TEXT := a || '/second';
  legacy TEXT := 'logos/' || gen_random_uuid() || '.png';
  vacant TEXT := legacy || '-vacant';
  legacy_id UUID := gen_random_uuid(); incoming_id UUID := gen_random_uuid();
  oversized TEXT := c || '/' || repeat('a',3207);
  obj UUID := gen_random_uuid(); src UUID := gen_random_uuid();
  other UUID := gen_random_uuid(); doc UUID := gen_random_uuid(); ticket UUID := gen_random_uuid();
  old_lease RECORD; next_lease RECORD; dead_lease RECORD; stale UUID;
  ack_id UUID; ack_token UUID := gen_random_uuid();
  target TEXT := 'DELETE FROM pg_temp.deletion_probe';
  v_relation TEXT;
BEGIN
  PERFORM set_config('app.organization_onboarding_source','provision_demo_accounts_v1',TRUE);
  INSERT INTO organizations(id,name,slug) VALUES
    (a,'Queue A','queue-' || a),(b,'Queue B','queue-' || b),(c,'Queue C','queue-' || c),
    (other,'Queue D','queue-' || other);
  PERFORM set_config('app.organization_onboarding_source','',TRUE);
  INSERT INTO storage.buckets(id,name,public) VALUES (bucket,bucket,FALSE);
  INSERT INTO storage.objects(id,bucket_id,name) VALUES (obj,bucket,first_key),(gen_random_uuid(),bucket,second_key);
  RETURN NEXT throws_ok(format('SELECT tenant_storage_enqueue_v1(%L)',a),
    '22023','tenant_not_closed','an active tenant cannot request deletion');
  INSERT INTO organization_lifecycle(organization_id,status) VALUES (a,'closed'),(b,'closed'),(c,'closed'),(other,'closed');
  RETURN NEXT ok(NOT tenant_storage_ready_v1(b),'empty tenant without a request is not ready');
  RETURN NEXT is(tenant_storage_orphan_scan_v1(a,1),1,'orphan scan is bounded');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM tenant_storage_requests_v1 WHERE organization_id = a)
    AND NOT EXISTS (SELECT FROM api.tenant_storage_claim_deletions_v1()),'scan alone cannot initiate a delete');
  INSERT INTO marketplace_participant_requests(id,requested_participant_type_key,requested_organization_id,email,full_name,organization_name)
    SELECT id,'freelancer_driver',org,id || '@example.test','Driver','Test' FROM (VALUES (driver,a),(ticket,c),(doc,c)) d(id,org);
  INSERT INTO driver_application_document_attempts(request_id,retry_key,reviewed_at,review_revision,requested_types,manifest,manifest_hash)
    SELECT id,gen_random_uuid(),now(),1,'[]',jsonb_build_array(jsonb_build_object('storage_bucket',bucket,'storage_key',path)),'test'
    FROM (VALUES (driver,first_key),(ticket,c || '/driver-applications/' || ticket || '/doc')) d(id,path);
  RETURN NEXT ok(tenant_storage_exclusive_v1(a,bucket,first_key) AND NOT tenant_storage_exclusive_v1(a,bucket,first_key || '-unlisted'),
    'only the exact immutable manifest entry can pass for a matching request');
  INSERT INTO storage.buckets(id,name,public) VALUES ('fieldops-evidence','fieldops-evidence',FALSE) ON CONFLICT DO NOTHING;
  INSERT INTO storage.objects(bucket_id,name) VALUES ('fieldops-evidence','driver-applications/' || doc || '/old');
  UPDATE marketplace_participant_requests SET approved_organization_id = other WHERE id IN (ticket,doc);
  RETURN NEXT is((SELECT count(*) FROM storage_object_ambiguity_v1 WHERE object_name = c || '/driver-applications/' || ticket || '/doc'
    AND organization_id IN (c,other)),2::bigint,'approval quarantines both manifest tenants');
  INSERT INTO storage.objects(bucket_id,name) VALUES (bucket,a || '/initial');
  RETURN NEXT lives_ok(format('UPDATE storage.objects SET name=%L WHERE bucket_id=%L AND name=%L',
    a || '/third',bucket,a || '/initial'),'ordinary moves before erasure remain possible');
  INSERT INTO retention_legal_holds(relation_name,record_id,organization_id,reason)
    VALUES ('public.artifacts',src,a,'synthetic source hold');
  RETURN NEXT is(tenant_storage_enqueue_v1(a,1),0,'a hold prevents enqueue');
  UPDATE retention_legal_holds SET released_at = statement_timestamp() WHERE record_id = src;
  -- Only the relational preflight can resolve this platform hold by record ID.
  INSERT INTO retention_legal_holds(relation_name,record_id,organization_id,reason,released_at)
    VALUES ('public.organizations',a,'00000000-0000-0000-0000-000000000000','platform hold',
            clock_timestamp() + interval '1 day');
  RETURN NEXT is(tenant_storage_enqueue_v1(a,1),0,'future release outside Storage blocks enqueue');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM tenant_storage_deletion_ledger_v1 WHERE organization_id = a),
    'a failed preflight cannot create deletion work');
  RETURN NEXT throws_ok(format('UPDATE storage.objects SET name=%L WHERE bucket_id=%L AND name=%L',
    b || '/held',bucket,second_key),'42501','storage_path_reserved_for_erasure','a held request protects unqueued sources');
  UPDATE retention_legal_holds SET released_at = statement_timestamp() WHERE record_id = a;
  RETURN NEXT is(tenant_storage_enqueue_v1(a,1),1,'effective release allows a bounded page');
  RETURN NEXT is((SELECT scan_complete FROM tenant_storage_requests_v1 WHERE organization_id = a),
    FALSE,'unfinished scan recorded durably');
  RETURN NEXT ok(NOT tenant_storage_ready_v1(a),'partial page blocks completion after release');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM api.tenant_storage_claim_deletions_v1(1)),'unfinished scan cannot consume a lease');
  RETURN NEXT throws_ok(format('UPDATE storage.objects SET name=%L WHERE bucket_id=%L AND name=%L',
    b || '/escaped',bucket,a || '/third'),'42501','storage_path_reserved_for_erasure','unscanned source cannot move');
  RETURN NEXT is(tenant_storage_orphan_scan_v1(a,1),1,'remaining orphan classified without enqueueing more');
  UPDATE retention_legal_holds SET released_at = clock_timestamp() + interval '1 day' WHERE record_id = a;
  RETURN NEXT throws_ok(format('UPDATE storage.objects SET name=%L WHERE bucket_id=%L AND name=%L',
    b || '/held',bucket,second_key),'42501','storage_path_reserved_for_erasure','a later hold cannot free a reserved source');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM api.tenant_storage_claim_deletions_v1()),
    'relational hold blocks claim without consuming an attempt');
  UPDATE retention_legal_holds SET released_at = statement_timestamp() WHERE record_id = a;
  RETURN NEXT ok(NOT tenant_storage_ready_v1(a),'missing ledger entries block readiness');

  SELECT * INTO STRICT old_lease FROM api.tenant_storage_claim_deletions_v1(1);
  RETURN NEXT is(old_lease.object_name,first_key,'claims the requested tenant and page only');
  RETURN NEXT is(old_lease.attempts,1,'the held interval consumed no attempt');
  UPDATE retention_legal_holds SET released_at = clock_timestamp() + interval '1 day' WHERE record_id = a;
  RETURN NEXT ok(NOT api.tenant_storage_authorize_deletion_v1(old_lease.id,old_lease.lease_token),
    'a new relational hold after claim stops authorization');
  UPDATE retention_legal_holds SET released_at = statement_timestamp() WHERE record_id = a;
  RETURN NEXT ok(NOT EXISTS (SELECT FROM api.tenant_storage_claim_deletions_v1()),'active lease cannot be reclaimed');
  RETURN NEXT ok(NOT api.tenant_storage_record_deletion_v1(old_lease.id,old_lease.lease_token,FALSE),
    'cannot report an outcome before authorization');
  INSERT INTO retention_legal_holds(relation_name,record_id,organization_id,reason)
    VALUES ('storage.objects',obj,NULL,'synthetic unscoped object hold');
  RETURN NEXT ok(NOT api.tenant_storage_authorize_deletion_v1(old_lease.id,old_lease.lease_token),
    'a hold added after claim blocks authorization');
  UPDATE retention_legal_holds SET released_at = statement_timestamp() WHERE record_id = obj;
  INSERT INTO deletion_probe VALUES (obj,bucket,first_key);
  PERFORM set_config('request.method','DELETE',TRUE), set_config('storage.operation','storage.object.delete',TRUE);
  PERFORM set_config('request.jwt.claim.role','service_role',TRUE);
  PERFORM set_config('request.headers',jsonb_build_object('x-tenant-storage-lease',old_lease.lease_token)::text,TRUE);
  RETURN NEXT throws_ok(target,'42501','storage_delete_permit_invalid','claim alone cannot pass Storage');
  RETURN NEXT ok(api.tenant_storage_authorize_deletion_v1(old_lease.id,old_lease.lease_token),'live lease authorized once');
  UPDATE marketplace_participant_requests SET approved_organization_id = a WHERE id = driver;
  RETURN NEXT throws_ok(format('UPDATE marketplace_participant_requests SET approved_organization_id=%L WHERE id=%L',b,driver),
    '42501','storage_path_reserved_for_erasure','approval cannot transfer authorized evidence');
  PERFORM set_config('request.headers','{}',TRUE);
  RETURN NEXT throws_ok(target,'42501','storage_delete_permit_invalid','a stripped header fails closed');
  UPDATE deletion_probe SET name = second_key;
  RETURN NEXT throws_ok(target,'42501','storage_delete_permit_invalid','unqueued tenant paths require a permit too');
  -- Neither legacy endpoint has a tenant prefix, owner or ledger entry.
  INSERT INTO storage_object_ambiguity_v1(bucket_id,object_name,organization_id)
    VALUES (bucket,legacy,c),(bucket,vacant,c);
  INSERT INTO storage.objects(id,bucket_id,name) VALUES
    (legacy_id,bucket,legacy),(incoming_id,'fieldops-evidence',vacant);
  INSERT INTO storage_object_ambiguity_v1(bucket_id,object_name,organization_id)
    VALUES (bucket,legacy,a),(bucket,vacant,a);
  RETURN NEXT throws_ok(format('UPDATE storage.objects SET name=%L WHERE id=%L',legacy || '-escaped',legacy_id),
    '42501','storage_path_reserved_for_erasure','one pending tenant prevents leaving a shared quarantine');
  RETURN NEXT throws_ok(format('UPDATE storage.objects SET bucket_id=%L WHERE id=%L',bucket,incoming_id),
    '42501','storage_path_reserved_for_erasure','a bucket-only move cannot enter a quarantined destination');
  RETURN NEXT ok(EXISTS (SELECT FROM storage.objects WHERE id=legacy_id AND bucket_id=bucket AND name=legacy)
    AND EXISTS (SELECT FROM storage.objects WHERE id=incoming_id AND bucket_id='fieldops-evidence' AND name=vacant),
    'both rejected moves preserve the original object identities and locations');
  UPDATE storage.objects SET name=legacy WHERE id=incoming_id;
  RETURN NEXT ok(EXISTS (SELECT FROM storage.objects WHERE id=incoming_id AND bucket_id='fieldops-evidence' AND name=legacy),
    'the same names in an unrelated bucket remain movable');
  UPDATE deletion_probe SET name = legacy;
  RETURN NEXT throws_ok(target,'42501','storage_delete_permit_invalid','quarantine alone protects a legacy name');
  UPDATE deletion_probe SET id = gen_random_uuid(), name = b || '/ordinary';
  RETURN NEXT lives_ok(target,'another tenant can delete an unrelated object without a lease header');
  RETURN NEXT is((SELECT count(*) FROM deletion_probe),0::bigint,'unrelated delete actually removed the synthetic row');
  INSERT INTO deletion_probe VALUES (obj,bucket,first_key);
  PERFORM set_config('request.headers',jsonb_build_object('x-tenant-storage-lease',old_lease.lease_token)::text,TRUE);
  PERFORM set_config('request.method','POST',TRUE);
  RETURN NEXT throws_ok(target,'42501','storage_delete_permit_invalid','a permit is valid only on DELETE');
  PERFORM set_config('request.method','DELETE',TRUE), set_config('storage.operation','',TRUE);
  RETURN NEXT throws_ok(target,'42501','storage_delete_permit_invalid','unknown operation fails closed');
  PERFORM set_config('storage.operation','storage.object.delete_many',TRUE);
  RETURN NEXT throws_ok(target,'42501','storage_delete_permit_invalid','bulk deletion cannot spend a single-object permit');
  PERFORM set_config('storage.operation','storage.object.delete',TRUE);
  PERFORM set_config('request.jwt.claim.role','authenticated',TRUE);
  RETURN NEXT throws_ok(target,'42501','storage_delete_permit_invalid','a client cannot spend a service permit');
  PERFORM set_config('request.jwt.claim.role','service_role',TRUE);
  UPDATE deletion_probe SET id = gen_random_uuid();
  RETURN NEXT throws_ok(target,'42501','storage_delete_permit_invalid','a permit is bound to the object identity');
  UPDATE deletion_probe SET id = obj;

  FOREACH v_relation IN ARRAY ARRAY['public.artifacts','public.artifacts_202612','storage.objects'] LOOP
    INSERT INTO retention_legal_holds(relation_name,record_id,organization_id,reason,released_at)
      VALUES (v_relation,CASE WHEN v_relation = 'storage.objects' THEN obj ELSE src END,a,
              'scheduled release',clock_timestamp() + interval '1 day');
    RETURN NEXT ok(NOT tenant_storage_clear_v1(a),v_relation || ' remains held until release takes effect');
    RETURN NEXT throws_ok(target,'42501','storage_delete_permit_invalid',v_relation || ' hold arriving between authorization and Storage prevents deletion');
    UPDATE retention_legal_holds SET released_at = statement_timestamp()
     WHERE relation_name = v_relation AND organization_id = a AND released_at > statement_timestamp();
    RETURN NEXT ok(tenant_storage_clear_v1(a),v_relation || ' can proceed after effective release');
  END LOOP;
  UPDATE retention_legal_holds SET released_at = clock_timestamp() + interval '1 day' WHERE record_id = a;
  RETURN NEXT throws_ok(target,'42501','storage_delete_permit_invalid','late relational hold stops Storage itself');
  UPDATE retention_legal_holds SET released_at = statement_timestamp() WHERE record_id = a;
  UPDATE organization_lifecycle SET status = 'active' WHERE organization_id = a;
  RETURN NEXT throws_ok(target,'42501','storage_delete_permit_invalid','reopening revokes an issued permit');
  UPDATE organization_lifecycle SET status = 'closed' WHERE organization_id = a;
  RETURN NEXT lives_ok(target,'a live matching permit reaches the Storage transaction after release');
  RETURN NEXT is((SELECT count(*) FROM deletion_probe),0::bigint,'guard allowed the exact synthetic row');
  RETURN NEXT ok(EXISTS (SELECT FROM pg_locks WHERE pid = pg_backend_pid() AND granted
    AND relation = 'public.retention_legal_holds'::regclass AND mode = 'ShareLock'),
    'hold writers cannot enter until the Storage transaction finishes');
  INSERT INTO deletion_probe VALUES (obj,bucket,first_key);
  RETURN NEXT ok(NOT api.tenant_storage_authorize_deletion_v1(old_lease.id,old_lease.lease_token),'no permit replay');
  RETURN NEXT ok(NOT api.tenant_storage_record_deletion_v1(old_lease.id,old_lease.lease_token,TRUE),
    'worker success cannot hide an existing object');
  RETURN NEXT throws_ok(format('SELECT register_storage_object_ownership_v1(%L,%L,%L,%L,%L)',
    bucket,first_key,a,'artifacts',src),'42501','storage_path_reserved_for_erasure','re-registration blocked');
  RETURN NEXT throws_ok(format('UPDATE storage.objects SET metadata=%L WHERE id=%L','{}',obj),
    '42501','storage_path_reserved_for_erasure','an authorized name cannot be overwritten');
  UPDATE tenant_storage_deletion_ledger_v1 SET lease_until = '-infinity', next_attempt_at = '-infinity'
    WHERE id = old_lease.id;
  RETURN NEXT throws_ok(target,'42501','storage_delete_permit_invalid','expired permit cannot reach Storage');
  RETURN NEXT ok(NOT api.tenant_storage_record_deletion_v1(old_lease.id,old_lease.lease_token,FALSE),
    'expired acknowledgment rejected before reclaim');
  SELECT * INTO STRICT next_lease FROM api.tenant_storage_claim_deletions_v1(1);
  RETURN NEXT ok(next_lease.id = old_lease.id AND next_lease.attempts = 2
    AND next_lease.lease_token <> old_lease.lease_token,'reclaim rotates the lease and counts the abandoned attempt');
  RETURN NEXT ok(NOT api.tenant_storage_authorize_deletion_v1(old_lease.id,old_lease.lease_token),
    'old worker cannot borrow a new lease');
  RETURN NEXT ok(api.tenant_storage_authorize_deletion_v1(next_lease.id,next_lease.lease_token),
    'new worker must authorize independently');
  RETURN NEXT throws_ok(target,'42501','storage_delete_permit_invalid','delayed old DELETE cannot spend a fresh lease');
  PERFORM set_config('request.headers',jsonb_build_object('x-tenant-storage-lease',next_lease.lease_token)::text,TRUE);
  RETURN NEXT lives_ok(target,'the fresh permit authorizes its own Storage request');
  RETURN NEXT ok(NOT api.tenant_storage_record_deletion_v1(old_lease.id,old_lease.lease_token,FALSE),
    'late outcome cannot acknowledge the new permit');
  RETURN NEXT ok(api.tenant_storage_record_deletion_v1(next_lease.id,next_lease.lease_token,FALSE,'untrusted detail'),
    'failure recorded');
  RETURN NEXT ok((SELECT status = 'failed' AND last_error = 'storage_delete_failed' AND next_attempt_at > clock_timestamp()
      FROM tenant_storage_deletion_ledger_v1 WHERE id = next_lease.id)
    AND NOT EXISTS (SELECT FROM api.tenant_storage_claim_deletions_v1()),'retry is delayed and raw errors excluded');

  UPDATE tenant_storage_deletion_ledger_v1 SET attempts = 7,next_attempt_at = '-infinity' WHERE id = next_lease.id;
  SELECT * INTO STRICT dead_lease FROM api.tenant_storage_claim_deletions_v1();
  RETURN NEXT ok(api.tenant_storage_authorize_deletion_v1(dead_lease.id,dead_lease.lease_token),'last permitted attempt');
  PERFORM api.tenant_storage_record_deletion_v1(dead_lease.id,dead_lease.lease_token,FALSE,'timeout');
  RETURN NEXT is((SELECT status FROM tenant_storage_deletion_ledger_v1 WHERE id = dead_lease.id),'dead',
    'eighth failure dead-letters');
  RETURN NEXT ok(NOT api.tenant_storage_authorize_deletion_v1(dead_lease.id,dead_lease.lease_token)
    AND NOT api.tenant_storage_record_deletion_v1(dead_lease.id,dead_lease.lease_token,TRUE),'dead leases are inert');
  RETURN NEXT is(tenant_storage_enqueue_v1(a),2,'repeated enqueue does not reset a dead letter');
  SELECT * INTO STRICT next_lease FROM api.tenant_storage_claim_deletions_v1(1);
  RETURN NEXT ok(api.tenant_storage_authorize_deletion_v1(next_lease.id,next_lease.lease_token),
    'eligible lease issued before new evidence');
  INSERT INTO deletion_probe SELECT id,bucket_id,name FROM storage.objects
    WHERE bucket_id = bucket AND name = next_lease.object_name;
  PERFORM set_config('request.headers',jsonb_build_object('x-tenant-storage-lease',next_lease.lease_token)::text,TRUE);
  INSERT INTO storage_object_ambiguity_v1(bucket_id,object_name,organization_id)
    VALUES (bucket,next_lease.object_name,c);
  RETURN NEXT throws_ok(target,'42501','storage_delete_permit_invalid','ambiguity revokes an already issued permit inside Storage');
  RETURN NEXT ok(NOT api.tenant_storage_authorize_deletion_v1(next_lease.id,next_lease.lease_token),
    'ambiguity attributed to a different tenant after claim blocks deletion');
  RETURN NEXT is((SELECT status FROM tenant_storage_deletion_ledger_v1 WHERE id = next_lease.id),'dead',
    'new ambiguity revokes the lease durably');
  SELECT * INTO STRICT next_lease FROM api.tenant_storage_claim_deletions_v1(1);
  UPDATE tenant_storage_deletion_ledger_v1 SET object_id = gen_random_uuid() WHERE id = next_lease.id;
  RETURN NEXT ok(NOT api.tenant_storage_authorize_deletion_v1(next_lease.id,next_lease.lease_token),
    'object identity must match even when the path is unchanged');
  RETURN NEXT ok(NOT tenant_storage_ready_v1(a),'unresolved work keeps the tenant closed');

  -- Simulate an old, incorrectly single-owner shared asset.
  INSERT INTO storage.buckets(id,name,public) VALUES ('label-render-assets','label-render-assets',FALSE) ON CONFLICT DO NOTHING;
  INSERT INTO storage.objects(bucket_id,name) VALUES ('label-render-assets',legacy);
  INSERT INTO storage_object_ownership_v1(bucket_id,object_name,organization_id)
    VALUES ('label-render-assets',legacy,c);
  INSERT INTO storage_object_ambiguity_v1(bucket_id,object_name,organization_id)
    VALUES ('bad/bucket',c || '/bad',c),(bucket,oversized,c);
  RETURN NEXT ok(tenant_storage_ambiguous_v1(bucket,oversized,c)
    AND NOT tenant_storage_path_safe_v1(c,bucket,oversized)
    AND NOT tenant_storage_path_safe_v1(c,'bad/bucket',c || '/bad'),
    'oversized evidence is found by exact name and rejected before ledger insertion');
  INSERT INTO artifacts(id,organization_id,storage_bucket,storage_key) VALUES (doc,c,bucket,c || '/support');
  INSERT INTO support_cases(id,organization_id,subject) VALUES (ticket,other,'Legacy cross-tenant fixture');
  ALTER TABLE support_messages DISABLE TRIGGER trg_support_messages_storage_v1;
  INSERT INTO support_messages(support_case_id,organization_id,direction,channel,artifact_id)
    VALUES (ticket,other,'outbound','in_app',doc);
  ALTER TABLE support_messages ENABLE TRIGGER trg_support_messages_storage_v1;
  PERFORM tenant_storage_enqueue_v1(other);
  RETURN NEXT ok(tenant_storage_reference_conflict_v1(other,NULL,NULL) AND NOT tenant_storage_ready_v1(other),'foreign links block the referencing tenant too');
  RETURN NEXT ok(NOT tenant_storage_exclusive_v1(c,bucket,c || '/support'),
    'an indirect foreign reference invalidates a canonical claim');
  RETURN NEXT is(tenant_storage_enqueue_v1(c),0,
    'unscoped legacy, malformed, oversized and indirectly shared claims never enter the queue');
  RETURN NEXT ok(tenant_storage_ambiguous_v1('fieldops-evidence','driver-applications/' || doc || '/old',c)
    AND tenant_storage_ambiguous_v1('fieldops-evidence','driver-applications/' || doc || '/old',other),
    'legacy evidence without a tenant prefix blocks both tenants after reassignment');
  RETURN NEXT throws_ok(format('UPDATE marketplace_participant_requests SET approved_organization_id=%L WHERE id=%L',b,doc),
    '42501','storage_path_reserved_for_erasure','pending legacy evidence cannot change tenants');
  INSERT INTO tenant_storage_deletion_ledger_v1(organization_id,bucket_id,object_name,object_id)
    SELECT c,bucket_id,name,id FROM storage.objects WHERE bucket_id = 'label-render-assets' AND name = legacy
    RETURNING id INTO stale;
  SELECT * INTO STRICT next_lease FROM api.tenant_storage_claim_deletions_v1();
  RETURN NEXT ok(NOT api.tenant_storage_authorize_deletion_v1(stale,next_lease.lease_token),
    'a stale sole claim does not authorize a shared legacy logo');
  RETURN NEXT is((SELECT status FROM tenant_storage_deletion_ledger_v1 WHERE id = stale),'dead',
    'unsafe stale claims cannot repeatedly consume the claim window');
  INSERT INTO tenant_storage_deletion_ledger_v1(organization_id,bucket_id,object_name,status,
      attempts,lease_token,lease_until,next_attempt_at)
    VALUES (c,bucket,c || '/support','processing',8,gen_random_uuid(),'-infinity','-infinity')
    RETURNING id INTO stale;
  RETURN NEXT ok(NOT EXISTS (SELECT FROM api.tenant_storage_claim_deletions_v1()),
    'an eighth lost lease cannot be handed out a ninth time');
  RETURN NEXT ok((SELECT status = 'dead' AND last_error = 'lease_expired' AND lease_token IS NULL
    FROM tenant_storage_deletion_ledger_v1 WHERE id = stale),'final worker loss leaves a durable dead letter');
  RETURN NEXT ok(NOT tenant_storage_ready_v1(c),'unsafe evidence blocks readiness');

  -- The Storage API runs outside SQL. Seed its post-remove boundary directly.
  PERFORM register_storage_object_ownership_v1(bucket,b || '/gone',b,'artifacts',src);
  PERFORM register_storage_object_ownership_v1(bucket,b || '/crash',b,'artifacts',src);
  RETURN NEXT is(tenant_storage_enqueue_v1(b),2,'missing metadata recorded without deletion');
  RETURN NEXT ok(NOT tenant_storage_ready_v1(b) AND (SELECT count(*) FROM tenant_storage_deletion_ledger_v1
    WHERE organization_id=b AND status='dead' AND last_error='unverified_absence') = 2,
    'initially missing objects require independent reconciliation');
  UPDATE tenant_storage_deletion_ledger_v1 SET status = 'processing', attempts = 1,
    lease_token = ack_token, lease_until = clock_timestamp() + interval '1 minute',deleted_at = NULL,
    delete_authorized_at = clock_timestamp(), object_id = gen_random_uuid()
    WHERE object_name = b || '/gone' RETURNING id INTO ack_id;
  RETURN NEXT ok(api.tenant_storage_record_deletion_v1(ack_id,ack_token,TRUE),'authorized absent object acknowledged');
  RETURN NEXT ok(NOT api.tenant_storage_record_deletion_v1(ack_id,ack_token,TRUE),'token consumed exactly once');
  UPDATE tenant_storage_deletion_ledger_v1 SET status = 'processing', attempts = 1,lease_token = gen_random_uuid(),
    lease_until = '-infinity',next_attempt_at = '-infinity',deleted_at = NULL,object_id = gen_random_uuid()
    WHERE object_name = b || '/crash';
  SELECT * INTO STRICT next_lease FROM api.tenant_storage_claim_deletions_v1();
  RETURN NEXT ok(NOT api.tenant_storage_authorize_deletion_v1(next_lease.id,next_lease.lease_token),
    'no repeated delete after an API success followed by worker loss');
  RETURN NEXT ok(NOT tenant_storage_ready_v1(b) AND (SELECT last_error = 'unverified_absence'
    FROM tenant_storage_deletion_ledger_v1 WHERE id=next_lease.id),'lost API response cannot prove absence');
  UPDATE tenant_storage_deletion_ledger_v1 SET status='processing',lease_token=ack_token,
    lease_until='infinity',delete_authorized_at=clock_timestamp() WHERE id=next_lease.id;
  RETURN NEXT ok(api.tenant_storage_record_deletion_v1(next_lease.id,ack_token,TRUE),'confirmed Storage receipt accepted');
  RETURN NEXT ok(NOT tenant_storage_path_safe_v1(b,'platform-exports',b || '/mixed'),'export bucket stays private');
  IF to_regclass('public.platform_export_job_tenants') IS NULL THEN
    RETURN NEXT ok(tenant_storage_ready_v1(b),'confirmed absence before export schema lands');
    CREATE TABLE public.platform_export_job_tenants(organization_id UUID);
  END IF;
  IF to_regprocedure('public.platform_export_erasure_ready_v1(uuid)') IS NOT NULL THEN
    ALTER FUNCTION public.platform_export_erasure_ready_v1(UUID) RENAME TO saved_export_ready;
  END IF;
  RETURN NEXT is(tenant_storage_ready_v1(b),FALSE,'missing export proof blocks readiness');
  CREATE FUNCTION public.platform_export_erasure_ready_v1(UUID) RETURNS BOOLEAN LANGUAGE sql AS $probe$
    SELECT $1 = NULLIF(current_setting('test.export_ready'),'')::uuid;
  $probe$;
  FOREACH v_relation IN ARRAY ARRAY['','error',a::text,b::text,a::text] LOOP
    PERFORM set_config('test.export_ready',v_relation,TRUE);
    RETURN NEXT is(tenant_storage_ready_v1(b),v_relation=b::text,'fresh scoped export proof for ' || v_relation);
  END LOOP;
  PERFORM set_config('test.export_ready',b::text,TRUE);
  RETURN NEXT ok(tenant_storage_ready_v1(b),'every object confirmed absent and every lease resolved');
  RETURN NEXT throws_ok(format('INSERT INTO storage.objects(bucket_id,name) VALUES (%L,%L)',bucket,b || '/gone'),
    '42501','storage_path_reserved_for_erasure','terminal paths stay reserved against delayed API requests');
  UPDATE organization_lifecycle SET changed_at = changed_at + interval '1 day' WHERE organization_id = b;
  RETURN NEXT ok(NOT tenant_storage_ready_v1(b),'a later closure cannot inherit the previous request');
END; $test$;
SELECT * FROM pg_temp.queue_test();

CREATE FUNCTION pg_temp.legacy_approval_test() RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  held UUID := gen_random_uuid(); peer UUID := gen_random_uuid();
  stored UUID := gen_random_uuid(); registered UUID := gen_random_uuid(); unrelated UUID := gen_random_uuid();
  bucket TEXT := 'legacy-' || gen_random_uuid();
  stored_key TEXT := 'driver-applications/' || replace(stored::text,'-','') || '/doc';
  registry_key TEXT := 'driver-applications/' || upper(replace(registered::text,'-','')) || '/doc';
BEGIN
  PERFORM set_config('app.organization_onboarding_source','provision_demo_accounts_v1',TRUE);
  INSERT INTO organizations(id,name,slug) VALUES (held,'Held','held-' || held),(peer,'Peer','peer-' || peer);
  PERFORM set_config('app.organization_onboarding_source','',TRUE);
  INSERT INTO organization_lifecycle(organization_id,status) VALUES (held,'closed');
  INSERT INTO marketplace_participant_requests(id,requested_participant_type_key,requested_organization_id,email,full_name,organization_name)
    SELECT id,'freelancer_driver',held,id || '@example.test','Driver','Test' FROM unnest(ARRAY[stored,registered,unrelated]) id;
  INSERT INTO storage.buckets(id,name,public) VALUES (bucket,bucket,FALSE);
  INSERT INTO storage.objects(bucket_id,name) VALUES (bucket,stored_key),(bucket,'driver-applications/invalid/doc');
  INSERT INTO storage_object_ownership_v1(bucket_id,object_name,organization_id) VALUES (bucket,registry_key,held);
  INSERT INTO retention_legal_holds(relation_name,record_id,organization_id,reason)
    VALUES ('public.artifacts',gen_random_uuid(),held,'synthetic legacy request hold');
  RETURN NEXT is(tenant_storage_enqueue_v1(held),0,'held enqueue leaves legacy evidence unscanned');
  RETURN NEXT ok(EXISTS (SELECT FROM tenant_storage_requests_v1 WHERE organization_id=held AND NOT scan_complete)
    AND NOT EXISTS (SELECT FROM driver_application_document_attempts WHERE request_id IN (stored,registered))
    AND held = ANY(tenant_storage_path_tenants_v1(stored_key)) AND held = ANY(tenant_storage_path_tenants_v1(registry_key)),
    'both hyphenless paths identify the held tenant without a manifest');
  RETURN NEXT throws_ok(format('UPDATE marketplace_participant_requests SET requested_organization_id=%L WHERE id=%L',peer,stored),
    '42501','storage_path_reserved_for_erasure','a Storage-only legacy request cannot leave the held tenant');
  RETURN NEXT throws_ok(format('UPDATE marketplace_participant_requests SET requested_organization_id=%L WHERE id=%L',peer,registered),
    '42501','storage_path_reserved_for_erasure','a registry-only legacy request cannot leave the held tenant');
  UPDATE marketplace_participant_requests SET requested_organization_id=peer WHERE id=unrelated;
  RETURN NEXT is((SELECT count(*) FROM marketplace_participant_requests WHERE id IN (stored,registered)
    AND requested_organization_id=held),2::bigint,'both denied reassignments leave the original tenant intact');
  RETURN NEXT is((SELECT requested_organization_id FROM marketplace_participant_requests WHERE id=unrelated),peer,
    'malformed and unrelated legacy paths do not block a request with no evidence');
END; $test$;
SELECT * FROM pg_temp.legacy_approval_test();
SELECT * FROM finish();
ROLLBACK;
