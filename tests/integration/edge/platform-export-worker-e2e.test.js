const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { createClient } = require('@supabase/supabase-js');
const { assertLoopbackOnly } = require('../../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('../helpers/integration-fixtures');

test('concurrent worker wakes publish one redacted private export, then reap it after expiry', async () => {
  const { DATABASE_URL, SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, API_CALLER_DB_JWT } = process.env;
  if (!DATABASE_URL || !SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY || !API_CALLER_DB_JWT) {
    throw new Error('Platform exports require the disposable database, Edge, Storage and worker credentials');
  }
  assertLoopbackOnly({ DATABASE_URL, SUPABASE_URL }, 'platform export fixture');
  const db = new Client({ connectionString: DATABASE_URL });
  const staff = randomUUID();
  const email = staff + '@example.test';
  const bucket = 'platform-exports';
  const storage = token => createClient(SUPABASE_URL, token, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(5000) }) },
  }).storage.from(bucket);
  const files = storage(SUPABASE_SERVICE_ROLE_KEY);
  const present = async name => (await db.query('SELECT 1 FROM storage.objects WHERE bucket_id=$1 AND name=$2',
    [bucket, name])).rowCount;
  const invoke = async token => {
    const response = await fetch(new URL('/functions/v1/platform-export-worker', SUPABASE_URL), {
      method: 'POST', headers: { authorization: 'Bearer ' + token, apikey: SUPABASE_ANON_KEY },
      redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    await response.body?.cancel();
    return response.status;
  };
  const allowSweep = () => db.query("UPDATE public.cron_config SET enabled = true, last_run_at = NULL WHERE worker_name = 'platform_export_worker'");
  let key;
  let previous;
  await db.connect();
  try {
    await db.query("SELECT pg_advisory_lock(hashtext('platform_export_worker_fixture'))");
    await db.query('BEGIN');
    const { rows: [org] } = await db.query('SELECT id FROM public.organizations WHERE slug = $1',
      [getIntegrationFixtureProfile().organizations.alpha.slug]);
    ({ rows: [previous] } = await db.query(`SELECT enabled, last_run_at,
      to_regprocedure('public.platform_export_erasure_ready_v1(uuid)') IS NOT NULL AS guarded
      FROM public.cron_config WHERE worker_name = 'platform_export_worker'`));
    expect(previous.enabled).toBe(false);
    await db.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [staff, email]);
    await db.query(`INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
      VALUES ($1, $2, $3, 'Synthetic staff', 'super_admin', 'active', 'platform')
      ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type,
        status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type`, [staff, org.id, email]);
    await db.query('SET LOCAL ROLE authenticated');
    await db.query(`SELECT set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true),
      set_config('request.jwt.claim.role', 'authenticated', true)`,
      [JSON.stringify({ sub: staff, role: 'authenticated', aal: 'aal2' }), staff]);
    const { rows: [{ job }] } = await db.query('SELECT api.platform_export_enqueue_v1($1::jsonb) AS job', [{
      tenant_ids: [org.id], datasets: ['users'], redaction_policy: 'strict', reason: 'Synthetic test', ticket_reference: randomUUID(),
    }]);
    expect(job.status).toBe('queued');
    key = bucket + '/' + job.id + '/export.json';
    await db.query('COMMIT');

    expect(await invoke(SUPABASE_ANON_KEY)).toBe(403);
    const expectQueued = async () => {
      expect((await db.query('SELECT status FROM public.platform_export_jobs WHERE id=$1', [job.id])).rows)
        .toEqual([{ status: 'queued' }]);
      expect(await present(key)).toBe(0);
    };
    expect(await invoke(API_CALLER_DB_JWT)).toBe(204);
    await expectQueued();
    await allowSweep();
    expect(await Promise.all([invoke(API_CALLER_DB_JWT), invoke(API_CALLER_DB_JWT)])).toEqual([204, 204]);
    if (!previous.guarded) {
      await expectQueued();
      expect((await db.query("SELECT last_run_at FROM public.cron_config WHERE worker_name='platform_export_worker'"))
        .rows[0].last_run_at).toBeNull();
      return;
    }
    const { rows: [saved] } = await db.query(`SELECT status, artifact_bucket, artifact_key, row_count::int,
        artifact_expires_at > now() AND artifact_expires_at <= now() + interval '24 hours' AS live
      FROM public.platform_export_jobs WHERE id = $1`, [job.id]);
    expect(saved).toMatchObject({ status: 'ready', artifact_bucket: bucket, artifact_key: key, live: true });
    const { rows } = await db.query('SELECT event_type FROM public.platform_export_job_events WHERE job_id = $1 ORDER BY id', [job.id]);
    expect(rows.map(row => row.event_type)).toEqual(['requested', 'started', 'completed']);
    expect((await storage(SUPABASE_ANON_KEY).download(key)).data).toBeNull();
    const { data, error } = await files.download(key);
    expect(error).toBeNull();
    const { pages } = JSON.parse(await data.text());
    expect(pages.every(page => page.tenant_id === org.id && page.dataset === 'users')).toBe(true);
    for (const page of pages) expect(Object.keys(page).sort()).toEqual(['dataset', 'rows', 'tenant_id']);
    const exported = pages.flatMap(page => page.rows);
    expect(exported).toHaveLength(saved.row_count);
    expect(exported.some(row => row.id === staff)).toBe(true);
    expect(exported.every(row => row.organization_id === org.id &&
      !('email' in row || 'full_name' in row || 'phone' in row || 'metadata' in row || 'row_cursor' in row))).toBe(true);

    await db.query(`UPDATE public.platform_export_jobs SET created_at = now() - interval '2 hours',
      artifact_expires_at = now() - interval '1 hour' WHERE id = $1`, [job.id]);
    await allowSweep();
    expect(await invoke(API_CALLER_DB_JWT)).toBe(204);
    expect(await present(key)).toBe(0);
    expect((await db.query('SELECT storage_deleted_at IS NOT NULL AS confirmed FROM public.platform_export_jobs WHERE id=$1',
      [job.id])).rows).toEqual([{ confirmed: true }]);
    expect((await files.download(key)).data).toBeNull();
  } finally {
    try {
      await db.query('ROLLBACK');
      if (previous) await db.query("UPDATE public.cron_config SET enabled=$1,last_run_at=$2 WHERE worker_name='platform_export_worker'",
        [previous.enabled, previous.last_run_at]);
      if (key && await present(key)) {
        await db.query("UPDATE public.platform_export_jobs SET status='cancelled' WHERE requested_by=$1", [staff]);
        const response = await fetch(new URL('/storage/v1/object/' + bucket + '/' + key, SUPABASE_URL), {
          method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(5000),
          headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, authorization: 'Bearer ' + SUPABASE_SERVICE_ROLE_KEY },
        });
        await response.body?.cancel();
        if (!response.ok || await present(key)) throw new Error('Export fixture cleanup failed');
      }
      await db.query('DELETE FROM public.platform_export_jobs WHERE requested_by = $1', [staff]);
      await db.query('DELETE FROM public.users WHERE id = $1', [staff]);
      await db.query('DELETE FROM auth.users WHERE id = $1', [staff]);
    } finally {
      await db.end();
    }
  }
});
