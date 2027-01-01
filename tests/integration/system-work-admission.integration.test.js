const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');

const tryLock = 'SELECT public.system_work_try_lock_v1($1, $2) AS acquired';
const capacity = 'SELECT public.system_work_capacity_v1($1, $2, 0, 8) AS free';
const debit = 'SELECT public.system_work_charge_v1($1, $2, $3)';

// Publish only random-key fixture rows, so the other session can see the
// committed policy and charges without changing any live worker's settings.
test('SystemWork serializes cold and warm claims without blocking unrelated tenants or queues', async () => {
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
    const [first, next] = clients;
    const { slug } = getIntegrationFixtureProfile().organizations.alpha;
    const { rows: [{ id: org }] } = await first.query('SELECT id FROM public.organizations WHERE slug = $1', [slug]);
    const scope = [key, org];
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
    await first.query('BEGIN');
    expect((await first.query(capacity, scope)).rows).toEqual([{ free: 1 }]);
    await first.query(debit, [...scope, 1]);
    await first.query('COMMIT');
    await expect(next.query(debit, [...scope, 1])).rejects.toMatchObject({ code: '40001' });
    await next.query('ROLLBACK');
    expect((await next.query(capacity, scope)).rows).toEqual([{ free: 0 }]);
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
});
