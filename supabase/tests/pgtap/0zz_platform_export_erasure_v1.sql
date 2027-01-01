BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT ok(NOT has_function_privilege(r, p.oid, 'EXECUTE'), r || ' cannot invoke ' || p.oid::regprocedure)
FROM unnest(ARRAY['anon','authenticated','service_role','ui_rpc_executor','edge_api_caller_role']) r
CROSS JOIN pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (
  'platform_export_scope_intact_v1','platform_export_key_v1','platform_export_cleanup_allowed_v1',
  'platform_export_erasure_ready_v1','platform_export_guard_object_v1','platform_export_capture_deadline_v1',
  'platform_export_storage_pending_v1','platform_export_retain_scope_v1','platform_export_absence_verified_v1');
SELECT ok(NOT has_table_privilege(r,'public.platform_export_job_events','INSERT,UPDATE,DELETE'),
  r || ' cannot supply or change backend observations')
FROM unnest(ARRAY['anon','authenticated','service_role','ui_rpc_executor','edge_api_caller_role']) r;
SELECT is(has_function_privilege(r,'api.platform_export_begin_upload_v1(uuid)','EXECUTE'), r = 'service_role',
  r || ' has the expected upload privilege')
FROM unnest(ARRAY['anon','authenticated','service_role','ui_rpc_executor','edge_api_caller_role']) r;

-- Exercise Storage's real guard without deleting any Storage metadata. HTTP
-- cleanup, including rollback, is covered by platform-export-erasure-e2e.
CREATE TEMP TABLE deletion_probe (id uuid, bucket_id text, name text, version text, metadata jsonb);
CREATE TRIGGER guard BEFORE DELETE ON deletion_probe
  FOR EACH ROW EXECUTE FUNCTION public.platform_export_guard_object_v1();

CREATE FUNCTION pg_temp.test_mixed_exports() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); other uuid := gen_random_uuid();
  staff uuid := gen_random_uuid(); failed uuid := gen_random_uuid(); late uuid := gen_random_uuid();
  expired uuid := gen_random_uuid(); cancelled uuid := gen_random_uuid(); hold_id uuid := gen_random_uuid();
  write_object constant text := 'INSERT INTO storage.objects(bucket_id,name,created_at) VALUES (''platform-exports'',%L,now() - interval ''1 minute'')';
  remove_object constant text := 'DELETE FROM pg_temp.deletion_probe';
  refusal constant text := 'platform_export_storage_denied';
  job uuid; eligible uuid := gen_random_uuid();
  queued uuid := gen_random_uuid(); unreserved uuid := gen_random_uuid(); sweep jsonb;
BEGIN
  PERFORM set_config('app.organization_onboarding_source','provision_demo_accounts_v1',true);
  INSERT INTO organizations(id,name,slug)
    SELECT id,'Synthetic export','export-' || id FROM unnest(ARRAY[a,b,other]) id;
  PERFORM set_config('app.organization_onboarding_source','',true);
  INSERT INTO auth.users(id,email) VALUES (staff,staff || '@example.test');
  INSERT INTO users(id,organization_id,email,full_name,user_type,status,access_scope_type)
    VALUES (staff,other,staff || '@example.test','Synthetic staff','super_admin','active','platform')
    ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type,
      status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;
  PERFORM set_config('request.method','POST',true), set_config('request.jwt.claim.role','service_role',true),
    set_config('request.jwt.claims','{"role":"service_role"}',true);

  FOREACH job IN ARRAY ARRAY[failed,late,expired,cancelled,eligible,queued,unreserved] LOOP
    INSERT INTO platform_export_jobs(id,requested_by,ticket_reference,reason,redaction_policy,created_at)
      VALUES (job,staff,'Synthetic','Synthetic','standard',now() - interval '2 hours');
    INSERT INTO platform_export_job_tenants(job_id,organization_id)
      VALUES (job,CASE WHEN job IN (queued,unreserved) THEN other ELSE a END);
    IF job NOT IN (eligible,queued,unreserved) THEN
      INSERT INTO platform_export_job_tenants(job_id,organization_id) VALUES (job,b);
    END IF;
    INSERT INTO platform_export_job_datasets(job_id,dataset) VALUES (job,'organization');
    INSERT INTO platform_export_job_events(job_id,event_type,metadata)
      SELECT job,'requested',jsonb_build_object('tenant_count',count(*))
      FROM platform_export_job_tenants WHERE job_id = job;
    CONTINUE WHEN job = queued;
    PERFORM api.platform_export_claim_v1(job);
    CONTINUE WHEN job = unreserved;
    RETURN NEXT throws_ok(format(write_object,platform_export_key_v1(job)),'42501',refusal,
      'processing alone cannot upload');
    RETURN NEXT ok(api.platform_export_begin_upload_v1(job),'a processing job reserves once');
    RETURN NEXT ok(NOT api.platform_export_begin_upload_v1(job),'a concurrent reservation cannot reuse the key');
    RETURN NEXT throws_ok(format(write_object,platform_export_key_v1(job) || '.bak'),'42501',refusal,
      'an alternate filename cannot hide bytes from cleanup');
  END LOOP;
  RETURN NEXT throws_ok(format(write_object,platform_export_key_v1(gen_random_uuid())),'42501',refusal,
    'no anonymous orphan upload can evade scope evidence');
  RETURN NEXT throws_ok(format('DELETE FROM platform_export_jobs WHERE id=%L',late),
    '55000','platform_export_storage_pending','a pending write retains its job and scope');
  UPDATE platform_export_jobs SET status = 'cancelled' WHERE id = cancelled;
  RETURN NEXT throws_ok(format(write_object,platform_export_key_v1(cancelled)),'42501',refusal,
    'cancellation closes an outstanding upload');
  RETURN NEXT throws_ok(format('INSERT INTO storage.objects(bucket_id,name,version,metadata) VALUES (%L,%L,%L,%L)',
    'platform-exports',platform_export_key_v1(failed),gen_random_uuid()::text,'{"cacheControl":"max-age=3600"}'),
    '42501',refusal,'an actual upload cannot commit cacheable bytes');
  EXECUTE format(write_object,platform_export_key_v1(failed));
  EXECUTE format(write_object,platform_export_key_v1(expired));
  INSERT INTO storage.objects(bucket_id,name,version,metadata)
    VALUES ('platform-exports',platform_export_key_v1(eligible),gen_random_uuid()::text,'{"cacheControl":"no-store"}');
  RETURN NEXT throws_ok(format('UPDATE storage.objects SET name = %L WHERE bucket_id = %L AND name = %L',
    platform_export_key_v1(late),'platform-exports',platform_export_key_v1(expired)),'42501',refusal,
    'a committed key cannot be renamed or moved');
  PERFORM api.platform_export_fail_v1(jsonb_build_object('job_id',failed,'error_code','export_complete_failed'));
  PERFORM api.platform_export_complete_v1(jsonb_build_object('job_id',expired,'artifact_bucket','platform-exports',
    'artifact_key',platform_export_key_v1(expired),'artifact_expires_at',clock_timestamp() + interval '1 hour'));

  -- Synthetic drift in this rolled-back transaction only. Keep a live
  -- reservation, a pre-upload claim and a queued job alongside stale files.
  UPDATE storage.buckets SET public = true WHERE id = 'platform-exports';
  RETURN NEXT ok(NOT api.platform_export_begin_upload_v1(unreserved),'a public bucket refuses new reservations');
  RETURN NEXT throws_ok(format(write_object,platform_export_key_v1(late)),'42501',refusal,
    'an earlier reservation cannot commit an upload after public drift');
  RETURN NEXT throws_ok(format('SELECT api.platform_export_complete_v1(%L::jsonb)',jsonb_build_object(
    'job_id',eligible,'artifact_bucket','platform-exports','artifact_key',platform_export_key_v1(eligible),
    'artifact_expires_at',clock_timestamp() + interval '1 hour')),
    '22023','export_artifact_unavailable','an already uploaded object cannot publish while public');
  PERFORM api.platform_export_fail_v1(jsonb_build_object('job_id',eligible,'error_code','export_complete_failed'));
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub',staff::text,true),set_config('request.jwt.claim.role','authenticated',true),
    set_config('request.jwt.claims',jsonb_build_object('sub',staff,'role','authenticated','aal','aal2')::text,true);
  RETURN NEXT throws_ok(format('SELECT api.platform_export_download_v1(%L)',expired),
    '22023','export_artifact_unavailable','an unexpired artifact cannot be signed while public');
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub','',true),set_config('request.jwt.claim.role','service_role',true),
    set_config('request.jwt.claims','{"role":"service_role"}',true);
  INSERT INTO pg_temp.deletion_probe SELECT id,bucket_id,name FROM storage.objects
    WHERE bucket_id = 'platform-exports' AND name = platform_export_key_v1(expired);
  PERFORM set_config('request.method','DELETE',true), set_config('storage.operation','storage.object.delete',true);
  RETURN NEXT throws_ok(remove_object,'42501',refusal,'live unexpired objects cannot be reaped');
  UPDATE platform_export_jobs SET artifact_expires_at = now() - interval '1 hour' WHERE id = expired;
  RETURN NEXT ok(platform_export_cleanup_allowed_v1(expired),'expiry makes the job eligible');
  PERFORM set_config('storage.operation','storage.object.delete_many',true);
  RETURN NEXT throws_ok(remove_object,'42501',refusal,'bulk deletion cannot attest individual removal');
  PERFORM set_config('storage.operation','storage.object.delete',true);
  RETURN NEXT ok(platform_export_cleanup_allowed_v1(failed),'an uploaded failed job is retryable');
  INSERT INTO retention_legal_holds(id,relation_name,record_id,organization_id,reason)
    VALUES (hold_id,'public.organizations',b,b,'Synthetic hold after dispatch');
  RETURN NEXT throws_ok(remove_object,'42501',refusal,'hold on the second tenant wins at DELETE after expiry');
  TRUNCATE pg_temp.deletion_probe;
  INSERT INTO pg_temp.deletion_probe SELECT id,bucket_id,name FROM storage.objects
    WHERE bucket_id = 'platform-exports' AND name = platform_export_key_v1(failed);
  RETURN NEXT throws_ok(remove_object,'42501',refusal,'worker error cleanup cannot bypass a hold');
  RETURN NEXT ok(NOT platform_export_cleanup_allowed_v1(failed),'held rows are ineligible for the sweep');
  -- The two oldest objects cover held tenant B. The third covers only A.
  -- Filtering an already limited batch would leave the only slot empty.
  PERFORM set_config('request.method','POST',true), set_config('storage.operation','',true);
  RETURN NEXT ok((SELECT NOT c.enabled AND w.is_active FROM cron_config c JOIN worker_registry w USING (worker_name)
    WHERE worker_name = 'platform_export_worker'),'the registered worker starts with dispatch disabled');
  RETURN NEXT is(api.platform_export_dispatch_v1(),'{}'::jsonb,'the default cron state blocks cleanup and publication');
  UPDATE worker_registry SET is_active = false WHERE worker_name = 'platform_export_worker';
  UPDATE cron_config SET enabled = true, last_run_at = NULL, batch_size = 1 WHERE worker_name = 'platform_export_worker';
  RETURN NEXT is(api.platform_export_dispatch_v1(),'{}'::jsonb,'cron alone cannot enable a disabled registry entry');
  UPDATE worker_registry SET is_active = true WHERE worker_name = 'platform_export_worker';
  RETURN NEXT ok(public.platform_export_worker_enabled_v1(),'the transaction has all worker prerequisites');
  sweep := api.platform_export_dispatch_v1();
  PERFORM set_config('request.method','DELETE',true), set_config('storage.operation','storage.object.delete',true);
  RETURN NEXT is(sweep->'cleanup',jsonb_build_array(eligible),
    'held objects cannot starve terminal cleanup during public drift even at batch size one');
  RETURN NEXT ok(sweep @> '{"bucket_blocked":true}' AND sweep->>'job' IS NULL AND (SELECT status = 'queued' FROM platform_export_jobs WHERE id = queued),
    'public drift leaves queued work unclaimed without aborting cleanup');
  INSERT INTO pg_temp.deletion_probe SELECT id,bucket_id,name,version FROM storage.objects
    WHERE bucket_id = 'platform-exports' AND name = platform_export_key_v1((sweep->'cleanup'->>0)::uuid);
  UPDATE pg_temp.deletion_probe SET version = gen_random_uuid()::text WHERE name = platform_export_key_v1(eligible);
  RETURN NEXT throws_ok(format(remove_object || ' WHERE name = %L',platform_export_key_v1(eligible)),
    '42501',refusal,'the same object ID cannot authorize another physical version');
  UPDATE pg_temp.deletion_probe SET version = (SELECT upload_object_version FROM platform_export_jobs WHERE id = eligible)
    WHERE name = platform_export_key_v1(eligible);
  -- Simulate a backend exception between the guard and Storage's commit.
  -- Use a distinct SQLSTATE so an actual DELETE error cannot pass this test.
  BEGIN
    DELETE FROM pg_temp.deletion_probe WHERE name = platform_export_key_v1(eligible);
    IF NOT FOUND OR NOT EXISTS (SELECT FROM platform_export_jobs WHERE id = eligible AND storage_deleted_at IS NOT NULL)
      THEN RAISE EXCEPTION 'guard did not stage a receipt'; END IF;
    RAISE EXCEPTION 'synthetic backend failure' USING ERRCODE = 'P3101';
  EXCEPTION WHEN SQLSTATE 'P3101' THEN
    RETURN NEXT ok(EXISTS (SELECT FROM pg_temp.deletion_probe p JOIN platform_export_jobs j ON j.upload_object_id = p.id
      WHERE j.id = eligible AND p.name = platform_export_key_v1(eligible) AND j.storage_deleted_at IS NULL),
      'rollback restores the same probe object and clears the staged receipt');
    -- Test the job predicate directly. Public drift and other pending jobs
    -- would independently block a tenant-wide readiness check here.
    RETURN NEXT ok((SELECT public.platform_export_storage_pending_v1(j) FROM platform_export_jobs j WHERE j.id = eligible),
      'the rolled-back deletion still blocks erasure for this job');
    RETURN NEXT ok(public.platform_export_cleanup_allowed_v1(eligible),'the same object remains eligible for retry');
  END;
  RETURN NEXT lives_ok(format(remove_object || ' WHERE name = %L',platform_export_key_v1(eligible)),
    'the selected terminal object can retry the guarded DELETE while public');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM pg_temp.deletion_probe WHERE name = platform_export_key_v1(eligible)),
    'a successful retry removes the selected probe');
  RETURN NEXT is((SELECT array_agg(id) FROM platform_export_jobs
    WHERE id IN (failed,expired,eligible) AND storage_deleted_at IS NOT NULL),ARRAY[eligible],
    'only the selected unheld job received a receipt');
  RETURN NEXT throws_ok(remove_object,'42501',refusal,'the remaining probe is still protected by the peer hold');
  UPDATE retention_legal_holds SET released_at = now() WHERE id = hold_id;
  UPDATE platform_export_job_events SET metadata = '{}' WHERE job_id = failed AND event_type = 'requested';
  RETURN NEXT throws_ok(remove_object,'42501',refusal,'incomplete scope evidence blocks deletion');
  UPDATE platform_export_job_events SET metadata = '{"tenant_count":2}' WHERE job_id = failed AND event_type = 'requested';
  ALTER FUNCTION public.retention_is_held_v1(text,uuid,uuid,timestamptz) RENAME TO hidden_hold_evidence;
  RETURN NEXT throws_ok(remove_object,'42501',refusal,'missing hold evidence blocks deletion');
  ALTER FUNCTION public.hidden_hold_evidence(text,uuid,uuid,timestamptz) RENAME TO retention_is_held_v1;
  INSERT INTO retention_legal_holds(relation_name,record_id,organization_id,reason)
    VALUES ('public.organizations',other,other,'Synthetic independent hold');
  UPDATE pg_temp.deletion_probe SET id = gen_random_uuid();
  RETURN NEXT throws_ok(remove_object,'42501',refusal,'the right key with the wrong object ID cannot delete');
  UPDATE pg_temp.deletion_probe SET id = (SELECT upload_object_id FROM platform_export_jobs WHERE id = failed);
  RETURN NEXT lives_ok(remove_object,'a released scope can delete while public and another tenant is held');
  RETURN NEXT ok((SELECT storage_deleted_at IS NOT NULL FROM platform_export_jobs WHERE id = failed),
    'the terminal cleanup guard recorded its receipt');

  RETURN NEXT ok((SELECT platform_export_storage_pending_v1(j) FROM platform_export_jobs j WHERE id = failed),
    'even a deletion receipt cannot override a real object');

  INSERT INTO organization_lifecycle(organization_id,status) VALUES (a,'closed'),(other,'closed');
  PERFORM set_config('request.method','POST',true), set_config('storage.operation','',true);
  RETURN NEXT is((SELECT status FROM platform_export_jobs WHERE id = late),'cancelled','closure stops a reserved job');
  RETURN NEXT ok(NOT platform_export_erasure_ready_v1(other),'public drift blocks finalization even without an object');
  UPDATE storage.buckets SET public = false WHERE id = 'platform-exports';
  RETURN NEXT throws_ok(format(write_object,platform_export_key_v1(late)),'42501',refusal,
    'a late upload cannot commit after closure even with privacy restored');
  RETURN NEXT ok(platform_export_erasure_ready_v1(other),'restoring privacy unblocks the independent tenant');
  -- Model a payload receipt without metadata, outstanding uploads or signed
  -- links. No positive verifier evidence is manufactured in SQL.
  UPDATE platform_export_jobs SET upload_reserved_at = now(),upload_object_id = gen_random_uuid(),
    upload_object_version = gen_random_uuid()::text,storage_deleted_at = clock_timestamp() WHERE id = unreserved;
  RETURN NEXT ok(NOT platform_export_erasure_ready_v1(other),'a payload-only receipt cannot prove companion absence');
  RETURN NEXT throws_ok(format('DELETE FROM platform_export_jobs WHERE id=%L',unreserved),
    '55000','platform_export_storage_pending','missing companion proof preserves the job');
  RETURN NEXT throws_ok(format('DELETE FROM platform_export_job_tenants WHERE job_id=%L',unreserved),
    '55000','platform_export_storage_pending','missing companion proof preserves the tenant association');
  RETURN NEXT throws_ok(format('UPDATE platform_export_job_tenants SET organization_id=%L WHERE job_id=%L',b,unreserved),
    '55000','platform_export_storage_pending','reassignment cannot evade pending verification');
  RETURN NEXT ok(NOT platform_export_erasure_ready_v1(a),'restoring privacy cannot bypass outstanding writes');
  RETURN NEXT ok(platform_export_cleanup_allowed_v1(expired),'private recovery still permits authorized expiry cleanup');
  INSERT INTO tenant_storage_requests_v1(organization_id,closed_at,requested_by,request_reason,next_run_at)
    SELECT organization_id,changed_at,staff,'Synthetic consent',clock_timestamp()
    FROM organization_lifecycle WHERE organization_id = a;
  PERFORM tenant_storage_enqueue_v1(a);
  RETURN NEXT ok(EXISTS (SELECT FROM tenant_storage_requests_v1 WHERE organization_id = a AND scan_complete),
    'ordinary tenant storage finished scanning');
  RETURN NEXT ok(NOT tenant_storage_ready_v1(a),'the storage gate also consults export readiness');
  RETURN NEXT ok(NOT platform_export_erasure_ready_v1(b),'an open tenant is never ready');
  RETURN NEXT ok(NOT platform_export_erasure_ready_v1(NULL),'missing tenant is never ready');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM tenant_storage_deletion_ledger_v1 WHERE bucket_id = 'platform-exports'),
    'mixed objects never enter a single-tenant queue');
END;
$test$;

SELECT * FROM pg_temp.test_mixed_exports();
SELECT * FROM finish();
ROLLBACK;
