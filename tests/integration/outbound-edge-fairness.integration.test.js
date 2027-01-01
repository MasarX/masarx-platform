const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');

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

async function withWorkers(run) {
  const org = randomUUID();
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('Disposable DATABASE_URL required');
  assertLoopbackOnly({ DATABASE_URL }, 'outbound fairness fixture');
  const clients = [];
  try {
    for (let i = 0; i < 3; i += 1) {
      const db = new Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
      await db.connect();
      clients.push(db);
      await db.query("SET lock_timeout = '1s'; BEGIN ISOLATION LEVEL READ COMMITTED");
    }
    const [guard, holder, contender] = clients;
    await guard.query(`INSERT INTO public.organizations(id, name, slug)
      VALUES ($1, 'Fairness fixture', 'fair-' || $1::uuid)`, [org]);
    await guard.query(`INSERT INTO public.system_work_noisy_neighbor_policy
      (scope_type,scope_id,queue_key,max_inflight,max_per_minute) VALUES ('tenant',$1,'messages_and_calls',1,2)`, [org]);
    await guard.query('COMMIT');
    // Exclude unrelated jobs from SKIP LOCKED without sharing transaction snapshots.
    await guard.query(`BEGIN; SELECT id FROM public.outbound_calls
      WHERE status IN ('pending','pending_edge','failed') AND scheduled_at <= now() FOR UPDATE SKIP LOCKED`);
    await run(holder, contender, org);
  } finally {
    try {
      await Promise.all(clients.map((db) => db.query('ROLLBACK')));
      if (clients.length) {
        const db = clients[0];
        const { rows } = await db.query('DELETE FROM public.outbound_calls WHERE organization_id=$1 RETURNING workflow_run_step_id', [org]);
        const steps = rows.map((r) => r.workflow_run_step_id);
        const removed = await db.query('DELETE FROM public.workflow_run_steps WHERE id=ANY($1) RETURNING workflow_run_id', [steps]);
        await db.query('DELETE FROM public.workflow_runs WHERE id=ANY($1)', [removed.rows.map((r) => r.workflow_run_id)]);
        await db.query('DELETE FROM public.system_work_noisy_neighbor_policy WHERE scope_id=$1', [org]);
        await db.query('DELETE FROM public.organizations WHERE id=$1', [org]);
      }
    } finally {
      await Promise.all(clients.map((db) => db.end()));
    }
  }
}

// Each worker owns a different uncommitted job for the same fixture tenant.
// No contested job row can accidentally substitute for the tenant budget lock.
test.each([
  ['targeted Edge', targeted],
  ['batch Edge', batch],
  ['SQL', sqlWorker],
  ['system lock alone', systemLock],
])('%s admission excludes concurrent claimants without blocking another tenant', (_, claim) =>
  withWorkers(async (holder, contender, org) => {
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
    await contender.query('UPDATE public.outbound_calls SET lease_expires_at = now() WHERE id = $1', [second]);
    expect((await contender.query(sqlWorker)).rows).toEqual([{ job_id: pending }]);
  }));

test('a stale snapshot cannot start another prepaid transfer after the competing lease commits', () =>
  withWorkers(async (holder, contender, org) => {
    const jobs = [];
    for (let i = 0; i < 2; i += 1) {
      const id = await enqueue(holder, org, 'pending', 900);
      expect((await holder.query(sqlWorker)).rows).toEqual([{ job_id: id }]);
      await holder.query("SELECT public.handoff_outbound_call_to_edge_v1($1, 'GET', '{}', 3)", [id]);
      jobs.push(id);
    }
    await holder.query('COMMIT');
    await contender.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    const active = "SELECT public.async_queue_active_count_v1('outbound_calls',$1) AS n";
    expect((await contender.query(active, [org])).rows).toEqual([{ n: 0 }]);
    expect((await holder.query(targeted, [jobs[0]])).rows[0].job_id).toBe(jobs[0]);
    expect((await holder.query(active, [org])).rows).toEqual([{ n: 1 }]);
    expect((await contender.query(active, [org])).rows).toEqual([{ n: 0 }]);
    await expect(contender.query(targeted, [jobs[1]])).rejects.toMatchObject({ code: 'P0001' });
    await contender.query('ROLLBACK');
    await expect(contender.query(targeted, [jobs[1]])).rejects.toMatchObject({ code: 'P0001' });
    await holder.query('UPDATE public.outbound_calls SET lease_expires_at = now() WHERE id = $1', [jobs[0]]);
    expect((await contender.query(targeted, [jobs[1]])).rows[0].job_id).toBe(jobs[1]);
    expect((await holder.query('SELECT sum(units)::int AS n FROM public.system_work_charges WHERE organization_id=$1', [org])).rows)
      .toEqual([{ n: 2 }]);
  }));
