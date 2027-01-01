const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');

test('a worker cannot race a reclaim, ownership quarantine or path reservation', async () => {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('DATABASE_URL is required for queue concurrency');
  assertLoopbackOnly({ DATABASE_URL }, 'tenant storage lease fixture');
  const [writer, worker] = Array.from({ length: 2 }, () => new Client({ connectionString: DATABASE_URL }));
  const [org, id, hold, objectId, original, replacement] = Array.from({ length: 6 }, () => randomUUID());
  const key = org + '/race';
  const heldKey = org + '/held';
  const legacy = 'legacy/' + org;
  const vacant = legacy + '-vacant';
  const ordinary = legacy + '-ordinary';
  let hasPreflight = false;
  const locked = query => expect(query).rejects.toMatchObject({ code: '55P03' });
  const denied = query => expect(query).rejects.toMatchObject({ code: '42501', message: 'storage_delete_permit_invalid' });
  const authorize = token => worker.query('SELECT api.tenant_storage_authorize_deletion_v1($1,$2) AS allowed', [id, token]);
  const acknowledge = token => worker.query('SELECT api.tenant_storage_record_deletion_v1($1,$2,true) AS accepted', [id, token]);
  const register = () => worker.query("SELECT public.register_storage_object_ownership_v1('labels',$1,$2,'artifacts',$3)", [key, org, randomUUID()]);

  await writer.connect();
  try {
    await worker.connect();
    await worker.query("SET lock_timeout = '200ms'");
    // Roll back all synthetic Storage rows, including the unpaged source.
    await worker.query('BEGIN');
    await worker.query('INSERT INTO storage.buckets(id,name) VALUES ($1,$1)', [org]);
    await worker.query('INSERT INTO storage.objects(bucket_id,name) VALUES ($1,$2)', [org, key]);
    await worker.query('INSERT INTO storage.objects(bucket_id,name) VALUES ($1,$2),($1,$3)', [org, legacy, ordinary]);
    await writer.query("BEGIN; SET LOCAL app.organization_onboarding_source = 'provision_demo_accounts_v1'");
    await writer.query("INSERT INTO public.organizations(id,name,slug) VALUES ($1,'Storage race',$2)", [org, 'race-' + org]);
    await writer.query("INSERT INTO public.organization_lifecycle(organization_id,status) VALUES ($1,'closed')", [org]);
    await writer.query(`INSERT INTO public.storage_object_ambiguity_v1(bucket_id,object_name,organization_id)
      VALUES ($1::text,$2,$1::uuid),($1::text,$3,$1::uuid)`, [org, legacy, vacant]);
    await writer.query("SELECT public.register_storage_object_ownership_v1('labels',$1,$2,'artifacts',$3)", [heldKey, org, objectId]);
    await writer.query('COMMIT; BEGIN');
    hasPreflight = (await writer.query(`SELECT to_regclass('public.retention_legal_holds') IS NOT NULL
        AND to_regprocedure('public.retention_is_held_v1(text,uuid,uuid,timestamptz)') IS NOT NULL
        AND to_regprocedure('public.tenant_assert_erasure_unheld_v1(uuid)') IS NOT NULL AS present`)).rows[0].present;
    await writer.query('SELECT public.tenant_storage_enqueue_v1($1)', [org]);
    await worker.query(`INSERT INTO public.marketplace_participant_requests
      (id,requested_participant_type_key,email,full_name,organization_name)
      VALUES ($1,'freelancer_driver','driver@example.test','Driver','Test')`, [org]);
    await worker.query('SAVEPOINT approval');
    await locked(worker.query('UPDATE public.marketplace_participant_requests SET approved_organization_id=$1 WHERE id=$1', [org]));
    await worker.query('ROLLBACK TO approval');
    // Only the quarantine rows are visible, not the first request held by writer.
    for (const [from, to] of [[legacy, legacy + '-escaped'], [ordinary, vacant]]) {
      await locked(worker.query('UPDATE storage.objects SET name=$1 WHERE bucket_id=$2 AND name=$3', [to, org, from]));
      await worker.query('ROLLBACK TO approval');
    }
    await locked(worker.query('UPDATE storage.objects SET name=$1 WHERE bucket_id=$2 AND name=$3', [randomUUID() + '/escaped', org, key]));
    await worker.query('ROLLBACK');
    await worker.query('CREATE TEMP TABLE deletion_probe(id uuid, bucket_id text, name text)');
    await worker.query('CREATE TRIGGER guard BEFORE DELETE ON deletion_probe FOR EACH ROW EXECUTE FUNCTION public.tenant_storage_guard_delete_v1()');
    await worker.query("INSERT INTO deletion_probe VALUES ($1,'labels',$2)", [objectId, heldKey]);
    const attempt = () => worker.query('DELETE FROM pg_temp.deletion_probe');
    await worker.query('GRANT DELETE ON pg_temp.deletion_probe TO service_role; SET ROLE service_role');
    await worker.query("SET request.method='DELETE'; SET storage.operation='storage.object.delete'; SET request.jwt.claim.role='service_role'; SET request.headers=''");
    await locked(attempt());
    await locked(register());
    await checkFirstEnqueueCommit(writer, worker, org, legacy, vacant, objectId);
    await expect(register()).rejects.toMatchObject({ code: '42501', message: 'storage_path_reserved_for_erasure' });

    // Model a worker holding authorization issued before a preflight outage.
    if (!hasPreflight) await writer.query('UPDATE public.tenant_storage_requests_v1 SET scan_complete=true WHERE organization_id=$1', [org]);
    await writer.query(`INSERT INTO public.tenant_storage_deletion_ledger_v1
        (organization_id,bucket_id,object_name,object_id,status,attempts,lease_token,lease_until,next_attempt_at,delete_authorized_at)
       VALUES ($1,'labels',$2,$3,'processing',1,$4,'infinity','infinity',clock_timestamp())
       ON CONFLICT (bucket_id,object_name) DO UPDATE SET
         object_id=$3,status='processing',attempts=1,lease_token=$4,lease_until='infinity',
         next_attempt_at='infinity',delete_authorized_at=clock_timestamp(),deleted_at=NULL`,
      [org, heldKey, objectId, hold]);
    await denied(attempt());
    await worker.query("SELECT set_config('request.headers',$1,false)", [JSON.stringify({ 'x-tenant-storage-lease': hold })]);
    if (!hasPreflight) {
      await denied(attempt());
    } else {
      await writer.query("SET lock_timeout = '200ms'; BEGIN");
      await writer.query(`INSERT INTO public.retention_legal_holds(id,relation_name,record_id,organization_id,reason,released_at)
         VALUES ($1,'storage.objects',$2,$3,'synthetic concurrent hold',clock_timestamp()+interval '1 day')`,
        [hold, objectId, org]);
      await locked(attempt());
      await writer.query('COMMIT');
      await denied(attempt());
      await writer.query('UPDATE public.retention_legal_holds SET released_at=statement_timestamp() WHERE id=$1', [hold]);
      await worker.query('BEGIN');
      expect((await attempt()).rowCount).toBe(1);
      const reapply = () => writer.query('UPDATE public.retention_legal_holds SET released_at=NULL WHERE id=$1', [hold]);
      await locked(reapply());
      await worker.query('COMMIT');
      expect((await reapply()).rowCount).toBe(1);
    }

    await worker.query('RESET ROLE');
    // The transaction replacing the lease is held open across both RPCs.
    await writer.query(`INSERT INTO public.tenant_storage_deletion_ledger_v1
        (id,organization_id,bucket_id,object_name,status,attempts,lease_token,lease_until,next_attempt_at,delete_authorized_at)
       VALUES ($1,$2,'labels',$3,'processing',1,$4,'-infinity','-infinity',clock_timestamp())`,
      [id, org, key, original]);
    await writer.query('BEGIN');
    await writer.query(`UPDATE public.tenant_storage_deletion_ledger_v1
       SET lease_token=$2, attempts=2, lease_until='infinity',next_attempt_at='infinity',delete_authorized_at=NULL
       WHERE id=$1`, [id, replacement]);
    const state = async () => (await writer.query('SELECT status,lease_token,last_error FROM public.tenant_storage_deletion_ledger_v1 WHERE id=$1', [id])).rows;
    await locked(authorize(original));
    await locked(acknowledge(original));
    await writer.query('COMMIT');
    expect((await authorize(original)).rows).toEqual([{ allowed: false }]);
    expect((await acknowledge(original)).rows).toEqual([{ accepted: false }]);
    expect(await state()).toEqual([{ status: 'processing', lease_token: replacement, last_error: null }]);

    await writer.query('BEGIN');
    await writer.query("INSERT INTO public.storage_object_ambiguity_v1(bucket_id,object_name,organization_id) VALUES ('labels',$1,$2)",
      [key, org]);
    await locked(authorize(replacement));
    await writer.query('COMMIT');
    expect((await authorize(replacement)).rows).toEqual([{ allowed: false }]);
    expect(await state()).toEqual([{ status: 'dead', lease_token: null, last_error: 'ambiguous' }]);
  } finally {
    try {
      await Promise.all([worker.query('ROLLBACK'), writer.query('ROLLBACK')]);
      if (hasPreflight) await writer.query('DELETE FROM public.retention_legal_holds WHERE id=$1', [hold]);
      await writer.query('DELETE FROM public.tenant_storage_deletion_ledger_v1 WHERE organization_id=$1', [org]);
      await writer.query('DELETE FROM public.tenant_storage_requests_v1 WHERE organization_id=$1', [org]);
      await writer.query('DELETE FROM public.organizations WHERE id=$1', [org]);
    } finally {
      await Promise.all([worker.end(), writer.end()]);
    }
  }
});

async function checkFirstEnqueueCommit(writer, worker, org, legacy, vacant, objectId) {
  // Keep the Storage schema branch of the real triggers, without committing a
  // Storage object or bypassing its direct-delete protection for cleanup.
  await worker.query('BEGIN ISOLATION LEVEL REPEATABLE READ; RESET ROLE');
  const request = 'SELECT organization_id FROM public.tenant_storage_requests_v1 WHERE organization_id=$1';
  expect((await worker.query(request, [org])).rows).toEqual([]);
  await worker.query(`CREATE TABLE storage.snapshot_probe(id uuid, bucket_id text, name text);
    CREATE TRIGGER move_guard AFTER UPDATE ON storage.snapshot_probe
      FOR EACH ROW EXECUTE FUNCTION public.tenant_storage_guard_write_v1();
    CREATE TRIGGER delete_guard BEFORE DELETE ON storage.snapshot_probe
      FOR EACH ROW EXECUTE FUNCTION public.tenant_storage_guard_delete_v1()`);
  await worker.query('INSERT INTO storage.snapshot_probe VALUES ($1,$2,$3)', [objectId, org, legacy]);
  await writer.query('COMMIT');
  expect((await writer.query(request, [org])).rows).toEqual([{ organization_id: org }]);
  expect((await worker.query(request, [org])).rows).toEqual([]);

  await worker.query('SAVEPOINT before_change');
  await expect(worker.query('UPDATE storage.snapshot_probe SET name=$1', [vacant]))
    .rejects.toMatchObject({ code: '42501', message: 'storage_path_reserved_for_erasure' });
  await worker.query('ROLLBACK TO before_change');
  await expect(worker.query('DELETE FROM storage.snapshot_probe'))
    .rejects.toMatchObject({ code: '42501', message: 'storage_delete_permit_invalid' });
  await worker.query('ROLLBACK TO before_change');
  expect((await worker.query('SELECT * FROM storage.snapshot_probe')).rows)
    .toEqual([{ id: objectId, bucket_id: org, name: legacy }]);
  await worker.query('ROLLBACK');
}
