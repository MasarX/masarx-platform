const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');

const batch = 'SELECT * FROM api.claim_pending_edge_job_ids_v1(1)';
const targeted = 'SELECT * FROM api.claim_edge_job_by_id_v1($1)';
const sqlWorker = 'SELECT job_id FROM public.claim_pending_jobs(1)';
const systemLock = "SELECT public.system_work_try_lock_v1('messages_and_calls', $1::uuid) AS held";

async function enqueue(db, org, status, priority) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO public.outbound_calls
       (id, organization_id, target_type, target_id, call_type, method, url, status, priority, scheduled_at)
     VALUES ($1, $2, 'organization', $2, 'provider_api', 'GET', 'https://example.test/turn', $3, $4, now())`,
    [id, org, status, priority],
  );
  return id;
}

// Each worker owns a different uncommitted job for the same fixture tenant.
// No contested job row can accidentally substitute for the tenant budget lock.
test.each([
  ['targeted Edge', targeted],
  ['batch Edge', batch],
  ['SQL', sqlWorker],
  ['system lock alone', systemLock],
])('%s admission excludes concurrent claimants without blocking another tenant', async (_, claim) => {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('Disposable DATABASE_URL required');
  assertLoopbackOnly({ DATABASE_URL }, 'outbound fairness fixture');
  const clients = [];
  try {
    for (let i = 0; i < 3; i += 1) {
      const db = new Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
      await db.connect();
      clients.push(db);
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    }
    const [guard, holder, contender] = clients;
    // Keep unrelated ready rows outside the shared snapshot's SKIP LOCKED picks.
    const { rows: [{ snapshot }] } = await guard.query('SELECT pg_export_snapshot() AS snapshot');
    expect(snapshot).toMatch(/^[0-9a-f]+-[0-9a-f]+-[0-9]+$/i);
    await guard.query(`SELECT id FROM public.outbound_calls
      WHERE status IN ('pending','pending_edge','failed') AND scheduled_at <= now()
        AND (lease_expires_at IS NULL OR lease_expires_at <= now()) FOR UPDATE SKIP LOCKED`);
    for (const db of [holder, contender]) {
      await db.query(`SET TRANSACTION SNAPSHOT '${snapshot}'`);
      await db.query("SET LOCAL lock_timeout = '1s'");
    }
    const { slug } = getIntegrationFixtureProfile().organizations.alpha;
    const { rows: [{ id: org }] } = await guard.query('SELECT id FROM public.organizations WHERE slug = $1', [slug]);
    const second = await enqueue(contender, org, 'pending_edge', 900);
    const pending = await enqueue(contender, org, 'pending', 800);

    if (claim === systemLock) {
      // No fairness row or outbound job is locked in this case.
      expect((await holder.query(systemLock, [org])).rows).toEqual([{ held: true }]);
    } else {
      const first = await enqueue(holder, org, claim === sqlWorker ? 'pending' : 'pending_edge', 1000);
      expect((await holder.query(claim, claim === targeted ? [first] : [])).rows)
        .toEqual([expect.objectContaining({ job_id: first })]);
    }
    await contender.query('SAVEPOINT denied');
    await expect(contender.query(targeted, [second])).rejects.toMatchObject({
      code: 'P0001', message: `claim_edge_job_by_id_v1: outbound call ${second} is not claimable`,
    });
    await contender.query('ROLLBACK TO denied');
    expect((await contender.query(batch)).rows).toEqual([]);
    expect((await contender.query(sqlWorker)).rows).toEqual([]);

    const quiet = randomUUID();
    await contender.query(`INSERT INTO public.organizations (id, name, slug)
      VALUES ($1::uuid, 'Quiet fixture', 'quiet-' || $1::uuid)`, [quiet]);
    const small = await enqueue(contender, quiet, 'pending_edge', 1);
    expect((await contender.query(batch)).rows).toEqual([{ job_id: small, lease_token: expect.any(String) }]);
    await holder.query('ROLLBACK');
    expect((await contender.query(targeted, [second])).rows)
      .toEqual([{ job_id: second, lease_token: expect.any(String) }]);
    expect((await contender.query(batch)).rows).toEqual([]);
    expect((await contender.query(sqlWorker)).rows).toEqual([{ job_id: pending }]);
  } finally {
    await Promise.all(clients.map(async (db) => {
      try {
        await db.query('ROLLBACK');
      } finally {
        await db.end();
      }
    }));
  }
});
