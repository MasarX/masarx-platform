const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');

const tryLock = 'SELECT public.system_work_try_lock_v1($1, $2) AS acquired';
const capacity = 'SELECT public.system_work_capacity_v1($1, $2, 0, 8) AS free';
const debit = 'SELECT public.system_work_charge_v1($1, $2, $3)';

// Publish only random-key fixture rows, so the other session can see the
// committed policy and charges without changing any live worker's settings.
async function withWorkers(run) {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('Disposable DATABASE_URL required');
  assertLoopbackOnly({ DATABASE_URL }, 'SystemWork admission fixture');
  const key = randomUUID();
  const clients = [];
  try {
    for (let i = 0; i < 2; i += 1) {
      const db = new Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
      await db.connect();
      clients.push(db);
      await db.query("SET lock_timeout = '1s'");
    }
    const { slug } = getIntegrationFixtureProfile().organizations.alpha;
    const { rows: [{ id: org }] } = await clients[0].query('SELECT id FROM public.organizations WHERE slug = $1', [slug]);
    await run(clients[0], clients[1], [key, org]);
  } finally {
    try {
      await Promise.all(clients.map((db) => db.query('ROLLBACK')));
      if (clients.length) {
        await clients[0].query('DELETE FROM public.system_work_charges WHERE queue_key = $1', [key]);
        await clients[0].query('DELETE FROM public.system_work_noisy_neighbor_policy WHERE queue_key = $1', [key]);
      }
    } finally {
      await Promise.all(clients.map((db) => db.end()));
    }
  }
}

test('SystemWork serializes cold and warm claims without blocking unrelated tenants or queues', async () => {
  await withWorkers(async (first, next, scope) => {
    const [key, org] = scope;
    await first.query(`INSERT INTO public.system_work_noisy_neighbor_policy
      (scope_type, queue_key, max_inflight, max_per_minute) VALUES ('system', $1, 4, 3)`, [key]);

    await first.query('BEGIN');
    expect((await first.query(tryLock, scope)).rows).toEqual([{ acquired: true }]);
    expect((await first.query(capacity, scope)).rows).toEqual([{ free: 3 }]);
    await first.query(debit, [...scope, 2]);

    await next.query('BEGIN');
    expect((await next.query(tryLock, scope)).rows).toEqual([{ acquired: false }]);
    expect((await next.query(capacity, scope)).rows).toEqual([{ free: 0 }]);
    const quiet = randomUUID();
    await next.query(`INSERT INTO public.organizations (id, name, slug)
      VALUES ($1::uuid, 'Quiet fixture', 'quiet-' || $1::uuid)`, [quiet]);
    expect((await next.query(capacity, [key, quiet])).rows).toEqual([{ free: 3 }]);
    await next.query(debit, [key, quiet, 3]);
    expect((await next.query(capacity, [key, quiet])).rows).toEqual([{ free: 0 }]);
    expect((await next.query(capacity, [randomUUID(), org])).rows).toEqual([{ free: 8 }]);
    await first.query('COMMIT');

    expect((await next.query(tryLock, scope)).rows).toEqual([{ acquired: true }]);
    expect((await next.query(capacity, scope)).rows).toEqual([{ free: 1 }]);
    await next.query(debit, [...scope, 1]);
    expect((await first.query(capacity, scope)).rows).toEqual([{ free: 0 }]);
    await next.query('ROLLBACK');

    // Pin a snapshot before another worker takes and commits the final slot.
    await next.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await next.query('SELECT 1 FROM public.system_work_charges WHERE queue_key = $1', [key]);
    // PostgreSQL also refreshes the statement snapshot at READ UNCOMMITTED.
    await first.query('BEGIN ISOLATION LEVEL READ UNCOMMITTED');
    expect((await first.query(capacity, scope)).rows).toEqual([{ free: 1 }]);
    await first.query(debit, [...scope, 1]);
    await first.query('COMMIT');
    expect((await next.query(capacity, scope)).rows).toEqual([{ free: 0 }]);
    await expect(next.query(debit, [...scope, 1])).rejects.toMatchObject({ code: '55000' });
    await next.query('ROLLBACK');
    expect((await next.query(capacity, scope)).rows).toEqual([{ free: 0 }]);
  });
});

test.each(['REPEATABLE READ', 'SERIALIZABLE'])(
  'SystemWork rejects %s claims pinned before policy activation, including prepaid transfers',
  async (isolation) => {
    await withWorkers(async (first, next, scope) => {
      const [key] = scope;
      const policy = 'SELECT enabled FROM public.system_work_noisy_neighbor_policy WHERE queue_key = $1';
      // A prepaid transfer relies on the lock alone for freshness. Keep the
      // lease local to this session so its committed outcome is observable.
      await next.query('CREATE TEMP TABLE leases (queue_key text, organization_id uuid)');
      const transfer = `INSERT INTO leases SELECT $1::text, $2::uuid
        WHERE public.system_work_try_lock_v1($1, $2)`;
      await next.query(`BEGIN ISOLATION LEVEL ${isolation}`);
      expect((await next.query(policy, [key])).rows).toEqual([]);

      await first.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await first.query(`INSERT INTO public.system_work_noisy_neighbor_policy
        (scope_type, queue_key, max_inflight, max_per_minute) VALUES ('system', $1, 1, 1)`, [key]);
      expect((await first.query(capacity, scope)).rows).toEqual([{ free: 1 }]);
      await first.query(debit, [...scope, 1]);
      await first.query('COMMIT');

      expect((await next.query(policy, [key])).rows).toEqual([]);
      expect((await next.query(transfer, scope)).rowCount).toBe(0);
      expect((await next.query(tryLock, scope)).rows).toEqual([{ acquired: false }]);
      expect((await next.query(capacity, scope)).rows).toEqual([{ free: 0 }]);
      // An ineligible session must not retain the lock and block fresh work.
      expect((await first.query(tryLock, scope)).rows).toEqual([{ acquired: true }]);
      await next.query('SAVEPOINT before_debit');
      await expect(next.query(debit, [...scope, 1])).rejects.toMatchObject({ code: '55000' });
      await next.query('ROLLBACK TO before_debit');
      await next.query('COMMIT');

      expect((await next.query('SELECT * FROM leases')).rows).toEqual([]);
      await next.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      expect((await next.query(policy, [key])).rows).toEqual([{ enabled: true }]);
      expect((await next.query(capacity, scope)).rows).toEqual([{ free: 0 }]);
      // The paid lease has finished. A fresh transfer can use its inflight
      // slot without consuming another unit of the exhausted minute budget.
      expect((await next.query(transfer, scope)).rowCount).toBe(1);
      await next.query('COMMIT');
      expect((await first.query(`SELECT units FROM public.system_work_charges
        WHERE queue_key = $1 AND organization_id = $2`, scope)).rows).toEqual([{ units: 1 }]);
    });
  },
);
