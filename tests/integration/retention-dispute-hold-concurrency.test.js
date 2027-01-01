const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');

async function expectBlocked(holder, pid, relation, mode) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const { rows: [lock] } = await holder.query(
      `SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AND EXISTS (
         SELECT FROM pg_locks WHERE pid = $1 AND relation = $2::regclass AND mode = $3 AND NOT granted
       ) AS waiting`, [pid, relation, mode],
    );
    if (lock.waiting) return;
  }
  throw new Error(`Dispute restore did not wait on ${relation}`);
}

// The policy update and replay share a statement timestamp. Never commit an
// enabled rule, even in the isolated integration database. The second case
// blocks inside the actual worker, after it has already read the policy.
test.each([
  ['public.retention_policy_rules', 'RowExclusiveLock'],
  ['public.retention_legal_holds', 'ShareLock'],
])('a hold committed while waiting on %s denies absent-event receipts', async (relation, mode) => {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('DATABASE_URL is required for the dispute hold fixture');
  assertLoopbackOnly({ DATABASE_URL }, 'dispute hold fixture');
  const options = { connectionString: DATABASE_URL, connectionTimeoutMillis: 6000, statement_timeout: 6000 };
  const holder = new Client(options);
  const worker = new Client(options);
  const hold = randomUUID();
  const record = randomUUID();
  let pending;
  await holder.connect();
  try {
    await worker.connect();
    await worker.query('BEGIN');
    const { rows: [{ pid }] } = await worker.query('SELECT pg_backend_pid() AS pid');
    const { rows } = await worker.query(
      `INSERT INTO public.retention_erasure_replay
         (root_relation_name,relation_name,record_id,organization_id,record_key)
       SELECT 'public.marketplace_events','public.marketplace_events',e.id,$2,
         jsonb_build_object('id',e.id,'dispute_id',$3::uuid,'event_type',e.kind,
           'request_id',$4::uuid,'contract_id',$5::uuid,'work_package_id',$6::uuid,
           'opened_by_organization_id',$2::uuid,'counterparty_organization_id',$7::uuid,
           'dispute_sha256',repeat('a',64),'event_sha256',repeat('b',64))
       FROM (VALUES ($1::uuid,'dispute.opened'),(gen_random_uuid(),'dispute.resolved')) e(id,kind)
       RETURNING id`, [record, randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()],
    );
    const ids = rows.map(({ id }) => id);
    await worker.query(`
      CREATE FUNCTION pg_temp.restore_pair(ids uuid[]) RETURNS TABLE(erasure_id uuid, rows_deleted integer)
      LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE public.retention_policy_rules SET enabled = true WHERE rule_key = 'marketplace_disputes';
        RETURN QUERY SELECT * FROM public.retention_dispute_event_batch_v1('restore',2,now(),ids);
      END;
      $$`);
    const restore = () => worker.query('SELECT * FROM pg_temp.restore_pair($1)', [ids]);
    await worker.query('SAVEPOINT attempt');
    await holder.query('BEGIN');
    await holder.query(relation === 'public.retention_policy_rules'
      ? 'LOCK TABLE public.retention_policy_rules IN EXCLUSIVE MODE'
      : 'LOCK TABLE public.retention_legal_holds IN ROW EXCLUSIVE MODE');
    pending = Promise.allSettled([restore()]);
    await expectBlocked(holder, pid, relation, mode);
    await holder.query(
      `INSERT INTO public.retention_legal_holds(id,relation_name,record_id,reason,starts_at)
       VALUES ($1,'public.marketplace_events',$2,'Dispute hold race',clock_timestamp())`, [hold, record],
    );
    await holder.query('COMMIT');
    const [outcome] = await pending;
    expect(outcome).toMatchObject({
      status: 'rejected', reason: { code: '55000', message: 'Held or changed dispute event ownership' },
    });
    await worker.query('ROLLBACK TO SAVEPOINT attempt');
    await holder.query('DELETE FROM public.retention_legal_holds WHERE id = $1', [hold]);
    const control = await restore();
    expect(control.rowCount).toBe(2);
    expect(control.rows).toEqual(expect.arrayContaining(ids.map((id) => ({ erasure_id: id, rows_deleted: 0 }))));
  } finally {
    try {
      await holder.query('ROLLBACK');
      await pending;
      await worker.end();
      await holder.query('DELETE FROM public.retention_legal_holds WHERE id = $1', [hold]);
    } finally {
      await holder.end();
    }
  }
});
