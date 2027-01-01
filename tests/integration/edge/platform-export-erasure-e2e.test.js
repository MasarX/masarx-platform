const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const { Client } = require('pg');
const { createClient } = require('@supabase/supabase-js');
const { assertDisposableCiDatabaseTarget, DISPOSABLE_VOLUME_PATTERN } = require('../../../scripts/ci-hosted/db-ephemeral.cjs');
const { assertLoopbackOnly } = require('../../../scripts/ops/ci/cloud-pool-db-local');
const { createAuthenticatedAal2FixtureToken } = require('../helpers/authenticated-aal2-fixture');
const { getIntegrationFixtureProfile } = require('../helpers/integration-fixtures');

const bucket = 'platform-exports';
const keyFor = id => bucket + '/' + id + '/export.json';
const run = promisify(execFile);

// In the disposable CLI stack only, give the actual file adapter ENOTDIR
// when it removes this version. Keep the original bytes and xattrs intact.
function storageFile(project, job, version) {
  const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  if (!uuid.test(job) || !uuid.test(version)) throw new Error('Expected an isolated hosted Storage version');
  return action => run('docker', ['exec', 'supabase_storage_' + project, 'node', '-e', `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const [action, job, version] = process.argv.slice(1);
    const env = process.env;
    assert.equal(env.STORAGE_BACKEND, 'file');
    assert.equal(env.GLOBAL_S3_BUCKET, 'stub');
    assert.equal(env.TENANT_ID, 'stub');
    const root = env.STORAGE_FILE_BACKEND_PATH || env.FILE_STORAGE_BACKEND_PATH;
    assert.ok(root === '/mnt' || root === '/var/lib/storage');
    const dir = root + '/stub/stub/platform-exports/platform-exports/' + job + '/export.json';
    const saved = dir + '.saved';
    if (action === 'block') {
      assert.equal(fs.realpathSync(dir), dir);
      assert.deepEqual(fs.readdirSync(dir), [version]);
      assert.ok(fs.lstatSync(dir + '/' + version).isFile() && !fs.existsSync(saved));
      fs.renameSync(dir, saved);
      try { fs.writeFileSync(dir, version, { flag: 'wx' }); }
      catch (error) { fs.renameSync(saved, dir); throw error; }
    } else if (action === 'restore') {
      assert.equal(fs.readFileSync(dir, 'utf8'), version);
      assert.equal(fs.realpathSync(saved), saved);
      fs.unlinkSync(dir);
      fs.renameSync(saved, dir);
    } else {
      assert.equal(action, 'absent');
      assert.throws(() => fs.statSync(dir + '/' + version), { code: 'ENOENT' });
      assert.equal(fs.existsSync(saved), false);
    }
  `, action, job, version], { timeout: 5000 });
}

// Storage v1.70.3 takes this transaction lock after streaming bytes and
// before committing metadata. Hold it to force that exact race, without sleeps.
function objectLock(key) {
  let hash = 5381;
  for (const character of bucket + '/' + key) hash = (hash * 33) ^ character.charCodeAt(0);
  return hash >>> 0;
}

test('mixed exports fence Storage writes and held deletes before tenant erasure', async () => {
  const { DATABASE_URL, SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, API_CALLER_DB_JWT } = process.env;
  if (!DATABASE_URL || !SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY || !API_CALLER_DB_JWT) {
    throw new Error('An isolated database, Edge worker, signer and Storage are required');
  }
  assertLoopbackOnly({ DATABASE_URL, SUPABASE_URL }, 'mixed export fixture');
  assertDisposableCiDatabaseTarget(DATABASE_URL, Number(new URL(DATABASE_URL).port));
  const { WORKSPACE_NAME: project, TEST_FIXTURE_MUTATION_MODE: mode, DOCKER_HOST } = process.env;
  if (mode !== 'local' || !project?.startsWith('hosted-') || !DISPOSABLE_VOLUME_PATTERN.test('supabase_db_' + project)
    || (DOCKER_HOST && !DOCKER_HOST.startsWith('unix://'))) throw new Error('Disposable hosted Storage required');
  const db = new Client({ connectionString: DATABASE_URL });
  const staff = randomUUID();
  const token = createAuthenticatedAal2FixtureToken({ userId: staff });
  const [closing, peer, racing] = [randomUUID(), randomUUID(), randomUUID()];
  const hold = randomUUID();
  const files = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(8000) }) },
  }).storage.from(bucket);
  const edge = (name, credential, args) => fetch(new URL('/functions/v1/' + name, SUPABASE_URL), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000), body: JSON.stringify(args),
    headers: { apikey: SUPABASE_ANON_KEY, authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
  });
  const removeOne = async key => {
    const response = await fetch(new URL('/storage/v1/object/' + bucket + '/' + key, SUPABASE_URL), {
      method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, authorization: 'Bearer ' + SUPABASE_SERVICE_ROLE_KEY },
    });
    const { message } = await response.json();
    return { status: response.status, message };
  };
  const sweep = async (expected = 204) => {
    await db.query("UPDATE public.cron_config SET last_run_at = NULL WHERE worker_name = 'platform_export_worker'");
    const response = await edge('platform-export-worker', API_CALLER_DB_JWT, {});
    await response.body?.cancel();
    expect(response.status).toBe(expected);
  };
  const asStaff = async () => {
    await db.query('SET LOCAL ROLE authenticated');
    await db.query(`SELECT set_config('request.jwt.claims',$1,true),set_config('request.jwt.claim.sub',$2,true),
      set_config('request.jwt.claim.role','authenticated',true)`, [JSON.stringify({ sub: staff, role: 'authenticated', aal: 'aal2' }), staff]);
  };
  const enqueue = async tenant => {
    await asStaff();
    const { rows: [{ job }] } = await db.query('SELECT api.platform_export_enqueue_v1($1::jsonb) AS job', [{
      tenant_ids: [tenant, peer], datasets: ['organization'], ticket_reference: randomUUID(),
      reason: 'Synthetic erasure test', redaction_policy: 'strict',
    }]);
    await db.query('RESET ROLE');
    return job.id;
  };
  const close = async tenant => {
    await db.query(`INSERT INTO public.organization_lifecycle(organization_id,status,closure_scheduled_for)
      VALUES ($1,'closing',statement_timestamp() - interval '1 day')`, [tenant]);
    await asStaff();
    const { rows: [{ result }] } = await db.query('SELECT api.tenant_lifecycle_change_v1($1::jsonb) AS result', [{
      organization_id: tenant, action: 'close', confirm_name: 'Synthetic export', reason: 'Synthetic closure',
    }]);
    expect(result.lifecycle_status).toBe('closed');
    await db.query('RESET ROLE');
  };
  const ready = async tenant => (await db.query('SELECT public.platform_export_erasure_ready_v1($1) AS ready', [tenant])).rows[0].ready;
  const present = async key => (await db.query('SELECT FROM storage.objects WHERE bucket_id=$1 AND name=$2', [bucket, key])).rowCount;
  let previous;
  let runningUpload;
  await db.connect();
  try {
    // Serialize the disposable worker configuration with its dispatch fixture.
    await db.query("SELECT pg_advisory_lock(hashtext('platform_export_worker_fixture'))");
    await db.query('BEGIN');
    ({ rows: [previous] } = await db.query(`SELECT c.enabled,c.last_run_at,w.is_active
      FROM public.cron_config c JOIN public.worker_registry w USING (worker_name)
      WHERE worker_name = 'platform_export_worker' FOR UPDATE`));
    expect(previous.enabled).toBe(false);
    await db.query("UPDATE public.worker_registry SET is_active = true WHERE worker_name = 'platform_export_worker'");
    await db.query("UPDATE public.cron_config SET enabled = true WHERE worker_name = 'platform_export_worker'");
    expect((await db.query('SELECT public.platform_export_worker_enabled_v1() AS enabled')).rows).toEqual([{ enabled: true }]);
    const { rows: [home] } = await db.query('SELECT id FROM public.organizations WHERE slug=$1',
      [getIntegrationFixtureProfile().organizations.alpha.slug]);
    await db.query("SET LOCAL app.organization_onboarding_source = 'provision_demo_accounts_v1'");
    await db.query(`INSERT INTO public.organizations(id,name,slug)
      SELECT id,'Synthetic export','export-' || id FROM unnest($1::uuid[]) id`, [[closing, peer, racing]]);
    await db.query('INSERT INTO auth.users(id,email) VALUES ($1,$2)', [staff, staff + '@example.test']);
    await db.query(`INSERT INTO public.users(id,organization_id,email,full_name,user_type,status,access_scope_type)
      VALUES ($1,$2,$3,'Synthetic staff','super_admin','active','platform')
      ON CONFLICT(id) DO UPDATE SET organization_id=EXCLUDED.organization_id,user_type=EXCLUDED.user_type,
        status=EXCLUDED.status,access_scope_type=EXCLUDED.access_scope_type`, [staff, home.id, staff + '@example.test']);
    const job = await enqueue(closing);
    const key = keyFor(job);
    expect((await db.query(`SELECT metadata->'tenant_count' AS tenants FROM public.platform_export_job_events
      WHERE job_id=$1 AND event_type='requested'`, [job])).rows).toEqual([{ tenants: 2 }]);
    await db.query('COMMIT');
    await sweep();
    expect(await present(key)).toBe(1);

    const sign = () => edge('ui-resource-download', token, { resource: 'platform_export', id: job });
    const signed = await sign();
    expect(signed.status).toBe(200);
    expect(signed.headers.get('cache-control')).toContain('no-store');
    const { url, expires_at: expiresAt } = await signed.json();
    const link = new URL(url);
    expect(link.pathname).toBe('/storage/v1/object/sign/' + bucket + '/' + key);
    // The Edge runtime can advertise its internal gateway. Send requests
    // only to the verified loopback origin and never print bearer URLs.
    const replay = () => fetch(new URL(link.pathname + link.search, SUPABASE_URL), {
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    const download = await replay();
    expect(download.status).toBe(200);
    expect(download.headers.get('cache-control')).toMatch(/no-store/);
    const { pages } = await download.json();
    expect(pages.map(page => page.tenant_id).sort()).toEqual([closing, peer].sort());
    expect((await db.query(`SELECT (metadata->>'expires_at')::timestamptz >= $2 AS bounded
      FROM public.platform_export_job_events WHERE job_id=$1 AND event_type='download_authorized'`,
    [job, expiresAt])).rows).toEqual([{ bounded: true }]);

    await db.query('BEGIN');
    await close(closing);
    await db.query('COMMIT');
    expect((await sign()).status).toBe(404);
    expect(await ready(closing)).toBe(false);
    expect((await db.query('SELECT public.platform_export_cleanup_allowed_v1($1) AS allowed', [job])).rows[0].allowed).toBe(true);
    await db.query(`INSERT INTO public.retention_legal_holds(id,relation_name,record_id,organization_id,reason)
      VALUES ($1,'public.organizations',$2,$2,'Synthetic hold after selection')`, [hold, peer]);
    // A previously selected DELETE must fail inside Storage's transaction.
    const refused = await removeOne(key);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.message).toBe('platform_export_storage_denied');
    await sweep();
    expect(await present(key)).toBe(1);
    expect((await db.query('SELECT storage_deleted_at FROM public.platform_export_jobs WHERE id=$1', [job])).rows[0].storage_deleted_at).toBeNull();
    expect(await ready(closing)).toBe(false);
    await db.query('UPDATE public.retention_legal_holds SET released_at=statement_timestamp() WHERE id=$1', [hold]);
    const evidence = async () => (await db.query(`SELECT o.id, o.version, j.storage_deleted_at,
      public.platform_export_cleanup_allowed_v1(j.id) AS eligible FROM public.platform_export_jobs j
      JOIN storage.objects o ON o.id=j.upload_object_id AND o.bucket_id=$2 AND o.name=$3 WHERE j.id=$1`,
    [job, bucket, key])).rows;
    const before = await evidence();
    expect(before).toEqual([{ id: expect.any(String), version: expect.any(String), storage_deleted_at: null, eligible: true }]);
    const file = storageFile(project, job, before[0].version);
    await file('block');
    try {
      await sweep(502);
      expect(await evidence()).toEqual(before);
      expect(await ready(closing)).toBe(false);
    } finally {
      await file('restore');
    }
    expect((await files.download(key)).data).toBeTruthy();
    await sweep();
    await file('absent');
    expect(await present(key)).toBe(0);
    expect((await db.query('SELECT storage_deleted_at IS NOT NULL AS deleted FROM public.platform_export_jobs WHERE id=$1',
      [job])).rows).toEqual([{ deleted: true }]);
    expect((await files.download(key)).data).toBeNull();
    expect((await files.upload(key, '{}', { upsert: true })).error).toBeTruthy();
    expect((await replay()).ok).toBe(false);
    expect(await ready(closing)).toBe(false);

    // Activate only inside a rolled-back transaction, invisible to pg_cron.
    // Exercise the genuine request and scheduler through the last write.
    await db.query('BEGIN');
    await db.query(`SELECT cron.alter_job(jobid,active := true,database := current_database())
      FROM cron.job WHERE jobname='tenant_erasure_tick'`);
    await db.query('SELECT * FROM api.tenant_storage_claim_deletions_v1(1)');
    await asStaff();
    const { rows: [{ result }] } = await db.query('SELECT api.tenant_lifecycle_change_v1($1::jsonb) AS result', [{
      organization_id: closing, action: 'request_erase', confirm_name: 'Synthetic export', reason: 'Synthetic erasure',
    }]);
    expect(result).toMatchObject({ erase_pending: true, done: false });
    expect(result).not.toHaveProperty('files');
    await db.query('RESET ROLE');
    const status = async () => (await db.query(`SELECT l.status,l.erase_step,q.last_failure FROM public.organization_lifecycle l
      JOIN public.tenant_storage_requests_v1 q USING (organization_id) WHERE l.organization_id=$1`, [closing])).rows[0];
    await db.query('SELECT public.tenant_erasure_tick_v1()');
    expect(await status()).toEqual({ status: 'closed', erase_step: 0, last_failure: null });
    // Model the passage of the signing horizon in this disposable transaction.
    await db.query(`UPDATE public.platform_export_job_events SET metadata=jsonb_build_object('expires_at',now()-interval '1 hour')
      WHERE job_id=$1 AND event_type='download_authorized'`, [job]);
    expect(await ready(closing)).toBe(true);
    expect(await present(key)).toBe(0);
    for (let batch = 0; batch < 20; batch++) {
      await db.query('SELECT public.tenant_erasure_tick_v1()');
      const state = await status();
      expect(state.last_failure).toBeNull();
      if (state.status === 'erased') break;
    }
    expect((await status()).status).toBe('erased');
    expect((await db.query('SELECT ticket_reference,reason FROM public.platform_export_jobs WHERE id=$1', [job])).rows)
      .toEqual([{ ticket_reference: 'Erased', reason: 'Erased' }]);
    expect(await present(key)).toBe(0);
    await db.query('ROLLBACK');

    await db.query('BEGIN');
    const late = await enqueue(racing);
    await db.query("SELECT set_config('request.jwt.claim.role','service_role',true),set_config('request.jwt.claims',$1,true)",
      [JSON.stringify({ role: 'service_role' })]);
    await db.query('SELECT api.platform_export_claim_v1($1)', [late]);
    expect((await db.query('SELECT api.platform_export_reserve_v1($1) AS reserved', [late])).rows[0].reserved).toBe(true);
    await db.query('COMMIT');
    const lateKey = keyFor(late);
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock($1::bigint)', [objectLock(lateKey)]);
    runningUpload = fetch(new URL('/storage/v1/object/' + bucket + '/' + lateKey, SUPABASE_URL), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000), body: '{}',
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY, authorization: 'Bearer ' + SUPABASE_SERVICE_ROLE_KEY,
        'content-type': 'application/json', 'cache-control': 'private, no-store', 'x-upsert': 'false',
      },
    });
    const barrier = AbortSignal.timeout(4000);
    while (!(await db.query(`SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted
      AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount) barrier.throwIfAborted();
    await close(racing);
    expect(await present(lateKey)).toBe(0);
    expect(await ready(racing)).toBe(false);
    await db.query('COMMIT');
    expect((await runningUpload).ok).toBe(false);
    expect(await present(lateKey)).toBe(0);
    expect(await ready(racing)).toBe(false);
    expect((await db.query('SELECT status FROM public.platform_export_jobs WHERE id=$1', [late])).rows[0].status).toBe('cancelled');
  } finally {
    try {
      await db.query('ROLLBACK');
      if (previous) {
        await db.query(`WITH restored AS (
          UPDATE public.cron_config SET enabled=$1,last_run_at=$2 WHERE worker_name='platform_export_worker' RETURNING worker_name
        ) UPDATE public.worker_registry SET is_active=$3 WHERE worker_name IN (SELECT worker_name FROM restored)`,
        [previous.enabled, previous.last_run_at, previous.is_active]);
      }
      if (runningUpload) await runningUpload;
      await db.query('DELETE FROM public.retention_legal_holds WHERE id=$1', [hold]);
      const { rows } = await db.query(`UPDATE public.platform_export_jobs SET status='cancelled'
        WHERE requested_by=$1 RETURNING id`, [staff]);
      for (const { id } of rows) {
        const key = keyFor(id);
        if (!await present(key)) continue;
        expect(await removeOne(key)).toEqual({ status: 200, message: 'Successfully deleted' });
        expect(await present(key)).toBe(0);
      }
      // Only the synthetic, failed request and the fixture's signing horizon
      // are outstanding. Tear down after joining the HTTP request and DELETE.
      await db.query(`UPDATE public.platform_export_jobs SET upload_reserved_at=NULL
        WHERE requested_by=$1 AND upload_object_id IS NULL`, [staff]);
      await db.query(`UPDATE public.platform_export_job_events SET metadata=jsonb_build_object('expires_at',now()-interval '1 hour')
        WHERE event_type='download_authorized' AND job_id IN (SELECT id FROM public.platform_export_jobs WHERE requested_by=$1)`, [staff]);
      await db.query('DELETE FROM public.platform_export_jobs WHERE requested_by=$1', [staff]);
      await db.query('DELETE FROM public.decision_log WHERE organization_id=ANY($1::uuid[])', [[closing, peer, racing]]);
      await db.query('DELETE FROM public.organizations WHERE id=ANY($1::uuid[])', [[closing, peer, racing]]);
      await db.query('DELETE FROM public.users WHERE id=$1', [staff]);
      await db.query('DELETE FROM auth.users WHERE id=$1', [staff]);
    } finally {
      await db.end();
    }
  }
});
