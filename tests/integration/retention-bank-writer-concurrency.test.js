const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');

async function expectLedgerWait(holder, writerPid) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const { rows: [lock] } = await holder.query(
      `SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AND EXISTS (
         SELECT FROM pg_locks WHERE pid = $1 AND relation = 'public.finance_events'::regclass
           AND mode = 'RowExclusiveLock' AND NOT granted
       ) AS waiting`, [writerPid],
    );
    if (lock.waiting) return;
  }
  throw new Error('The bank statement writer did not wait on the ledger insert');
}

test('a waiting statement cannot record a bank reference erased before its insert resumes', async () => {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('DATABASE_URL is required for the bank writer fixture');
  assertLoopbackOnly({ DATABASE_URL }, 'bank writer fixture');
  const options = { connectionString: DATABASE_URL, connectionTimeoutMillis: 6000, statement_timeout: 6000 };
  const holder = new Client(options);
  const writer = new Client(options);
  const removed = randomUUID();
  const healthy = randomUUID();
  const request = randomUUID();
  const { slug } = getIntegrationFixtureProfile().organizations.alpha;
  let pending, org;
  await holder.connect();
  try {
    await writer.connect();
    ({ rows: [org] } = await holder.query('SELECT id FROM public.organizations WHERE slug = $1', [slug]));
    if (!org) throw new Error('Missing synthetic bank fixture organization');
    const statement = (id) => writer.query('SELECT * FROM public.record_bank_statement_event_v1($1)', [{
      organization_id: org.id, bank_account_key: `race-${id}`, idempotency_key: request,
      amount: 1, currency: 'SAR', direction: 'in',
    }]);
    await holder.query(
      `INSERT INTO public.bank_accounts (id, organization_id, key, currency)
       SELECT id, $1, 'race-' || id, 'sar' FROM unnest($2::uuid[]) id`, [org.id, [removed, healthy]],
    );
    await holder.query('BEGIN');
    // Isolate the worker's ledger barrier, leaving decision_log writable so
    // the real RPC reaches the INSERT after key lookup, decision and dedupe.
    // Only delete this fixture, never enable the global retention policy.
    await holder.query('LOCK TABLE ONLY public.finance_events IN SHARE MODE');
    const deletion = await holder.query(
      'DELETE FROM public.bank_accounts WHERE id = $1 AND organization_id = $2', [removed, org.id],
    );
    expect(deletion.rowCount).toBe(1);
    await writer.query('BEGIN; SAVEPOINT before_statement; SET LOCAL ROLE service_role');
    const { rows: [{ pid }] } = await writer.query('SELECT pg_backend_pid() AS pid');
    pending = Promise.allSettled([statement(removed)]);
    await expectLedgerWait(holder, pid);
    await holder.query('COMMIT');
    const [outcome] = await pending;
    expect(outcome).toMatchObject({
      status: 'rejected', reason: { code: '23503', message: 'Missing bank account in ledger organization' },
    });
    await writer.query('ROLLBACK TO SAVEPOINT before_statement');
    const { rows } = await writer.query(
      `SELECT NOT EXISTS (SELECT FROM public.finance_event_dedupe
                           WHERE organization_id = $1 AND idempotency_key = $2) AS no_claim,
              NOT EXISTS (SELECT FROM public.decision_log
                           WHERE organization_id = $1 AND resource_id = $3) AS no_decision,
              NOT EXISTS (SELECT FROM public.finance_events
                           WHERE organization_id = $1 AND idempotency_key = $2) AS no_event`,
      [org.id, request, removed],
    );
    expect(rows).toEqual([{ no_claim: true, no_decision: true, no_event: true }]);
    await writer.query('SET LOCAL ROLE service_role');
    const { rows: [receipt] } = await statement(healthy);
    await writer.query('RESET ROLE');
    expect(receipt.created).toBe(true);
    const recorded = await writer.query(
      `SELECT account_id, subject_id FROM public.finance_events
       WHERE organization_id = $1 AND id = $2 AND decision_log_id = $3 AND idempotency_key = $4`,
      [org.id, receipt.finance_event_id, receipt.decision_log_id, request],
    );
    expect(recorded.rows).toEqual([{ account_id: healthy, subject_id: healthy }]);
  } finally {
    try {
      await holder.query('ROLLBACK');
      await pending;
      await writer.end(); // Roll back the healthy control even if an assertion failed.
      if (org) await holder.query(
        'DELETE FROM public.bank_accounts WHERE organization_id = $1 AND id = ANY($2::uuid[])',
        [org.id, [removed, healthy]],
      );
    } finally {
      await holder.end();
    }
  }
});
