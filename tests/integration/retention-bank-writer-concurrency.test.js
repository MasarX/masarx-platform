const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');

async function expectLedgerWait(holder, pid) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const { rows: [lock] } = await holder.query(
      `SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AND EXISTS (
         SELECT FROM pg_locks WHERE pid = $1 AND relation = 'public.finance_events'::regclass
           AND mode = 'RowExclusiveLock' AND NOT granted
       ) AS waiting`, [pid],
    );
    if (lock.waiting) return;
  }
  throw new Error('The direct finance writer did not wait on the ledger insert');
}

// Direct finance writers do not pass through the bank statement RPC's earlier account lock.
test('a queued ledger insert rejects an account erased while waiting and releases its dedupe claim', async () => {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('DATABASE_URL is required for the bank writer fixture');
  assertLoopbackOnly({ DATABASE_URL }, 'bank writer fixture');
  const options = { connectionString: DATABASE_URL, connectionTimeoutMillis: 6000, statement_timeout: 6000 };
  const holder = new Client(options);
  const writer = new Client(options);
  const [removed, healthy, request] = [randomUUID(), randomUUID(), randomUUID()];
  const { slug } = getIntegrationFixtureProfile().organizations.alpha;
  let pending, org;
  await holder.connect();
  try {
    await writer.connect();
    ({ rows: [org] } = await holder.query('SELECT id FROM public.organizations WHERE slug = $1', [slug]));
    if (!org) throw new Error('Missing synthetic bank fixture organization');
    const record = (id) => writer.query('SELECT * FROM public.record_finance_event_v1($1)', [{
      organization_id: org.id, account_type: 'bank_account', account_id: id, idempotency_key: request,
      event_type: 'bank_statement', amount: 1, currency: 'SAR', direction: 'in',
    }]);
    await holder.query(
      `INSERT INTO public.bank_accounts (id, organization_id, key, currency)
       SELECT id, $1, 'race-' || id, 'sar' FROM unnest($2::uuid[]) id`, [org.id, [removed, healthy]],
    );
    await holder.query('BEGIN; LOCK TABLE ONLY public.finance_events IN SHARE MODE');
    const deletion = await holder.query(
      'DELETE FROM public.bank_accounts WHERE id = $1 AND organization_id = $2', [removed, org.id],
    );
    expect(deletion.rowCount).toBe(1);
    await writer.query('BEGIN; SET LOCAL ROLE service_role; SAVEPOINT before_insert');
    const { rows: [{ pid }] } = await writer.query('SELECT pg_backend_pid() AS pid');
    pending = Promise.allSettled([record(removed)]);
    await expectLedgerWait(holder, pid);
    await holder.query('COMMIT');
    const [outcome] = await pending;
    expect(outcome).toMatchObject({
      status: 'rejected', reason: { code: '23503', message: 'Missing bank account in ledger organization' },
    });
    await writer.query('ROLLBACK TO SAVEPOINT before_insert; RESET ROLE');
    const residue = await writer.query(
      `SELECT FROM public.finance_event_dedupe WHERE organization_id = $1 AND idempotency_key = $2
       UNION ALL SELECT FROM public.finance_events WHERE organization_id = $1 AND idempotency_key = $2
       UNION ALL SELECT FROM public.decision_log WHERE organization_id = $1 AND resource_id = $3`, [org.id, request, removed],
    );
    expect(residue.rowCount).toBe(0);
    await writer.query('SET LOCAL ROLE service_role');
    const { rows: [receipt] } = await record(healthy);
    expect(receipt.created).toBe(true);
    await writer.query('RESET ROLE');
    const { rows } = await writer.query(
      `SELECT e.account_id FROM public.finance_events e JOIN public.finance_event_dedupe d
         ON e.id = d.finance_event_id AND e.organization_id = d.organization_id
       WHERE d.organization_id = $1 AND d.idempotency_key = $2`, [org.id, request],
    );
    expect(rows).toEqual([{ account_id: healthy }]);
  } finally {
    try {
      await holder.query('ROLLBACK');
      await pending;
      await writer.end(); // Roll back the healthy control.
      if (org) await holder.query(
        'DELETE FROM public.bank_accounts WHERE organization_id = $1 AND id = ANY($2::uuid[])',
        [org.id, [removed, healthy]],
      );
    } finally {
      await holder.end();
    }
  }
});
