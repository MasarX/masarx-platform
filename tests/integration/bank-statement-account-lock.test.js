const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');

const ingest = 'SELECT * FROM public.record_bank_statement_event_v1($1::jsonb)';

async function commitWhenBlocked(holder, writerPid) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const { rows: [state] } = await holder.query(
      'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked',
      [writerPid],
    );
    if (state.blocked) {
      await holder.query('COMMIT');
      return;
    }
  }
  throw new Error('Statement writer did not wait for the competing transaction');
}

async function evidence(db, input) {
  const { rows: [counts] } = await db.query(
    `SELECT
       (SELECT count(*)::int FROM public.decision_log
         WHERE organization_id = $1 AND resource_id = $2 AND decision_point = 'bank_statement_ingest') AS decisions,
       (SELECT count(*)::int FROM public.finance_events
         WHERE organization_id = $1 AND idempotency_key = $3) AS ledger,
       (SELECT count(*)::int FROM public.finance_event_dedupe
         WHERE organization_id = $1 AND idempotency_key = $3) AS receipts`,
    [input.organization_id, input.bank_account_id, input.idempotency_key],
  );
  return counts;
}

async function withStatementRace(run) {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('DATABASE_URL is required for statement concurrency tests');
  assertLoopbackOnly({ DATABASE_URL }, 'bank statement fixture');
  const holder = new Client({ connectionString: DATABASE_URL });
  const writer = new Client({ connectionString: DATABASE_URL });
  const account = randomUUID();
  const key = `statement-${account}`;
  const { slug } = getIntegrationFixtureProfile().organizations.alpha;
  let pending;
  let org;
  await holder.connect();
  try {
    await writer.connect();
    const { rows: [tenant] } = await holder.query('SELECT id FROM public.organizations WHERE slug = $1', [slug]);
    org = tenant.id;
    const input = {
      organization_id: org, bank_account_id: account, idempotency_key: key,
      direction: 'in', amount: 17, currency: 'SAR',
    };
    await holder.query(
      "INSERT INTO public.bank_accounts (id, organization_id, key, currency) VALUES ($1, $2, $3, 'SAR')",
      [account, org, key],
    );
    await writer.query('BEGIN');
    await writer.query("SET LOCAL statement_timeout = '10s'");
    const { rows: [{ pid }] } = await writer.query('SELECT pg_backend_pid() AS pid');

    const compete = async () => {
      await writer.query('SET LOCAL ROLE service_role');
      pending = writer.query(ingest, [input]).then(
        ({ rows: [result] }) => ({ result }),
        (error) => ({ error }),
      );
      await commitWhenBlocked(holder, pid);
      return pending;
    };
    await run({ holder, writer, input, compete });
  } finally {
    try {
      await holder.query('ROLLBACK');
      await pending;
      await writer.query('ROLLBACK');
      if (org) {
        await holder.query('DELETE FROM public.finance_event_dedupe WHERE organization_id = $1 AND idempotency_key = $2', [org, key]);
        await holder.query('DELETE FROM public.finance_events WHERE organization_id = $1 AND idempotency_key = $2', [org, key]);
        await holder.query("DELETE FROM public.decision_log WHERE organization_id = $1 AND resource_id = $2 AND decision_point = 'bank_statement_ingest'", [org, account]);
        await holder.query('DELETE FROM public.bank_accounts WHERE organization_id = $1 AND id = $2', [org, account]);
      }
    } finally {
      await Promise.all([writer.end(), holder.end()]);
    }
  }
}

test('a statement blocked by an account delete rejects the committed deletion before writing anything', async () => {
  await withStatementRace(async ({ holder, writer, input, compete }) => {
    await holder.query('BEGIN');
    const deletion = await holder.query(
      'DELETE FROM public.bank_accounts WHERE organization_id = $1 AND id = $2',
      [input.organization_id, input.bank_account_id],
    );
    expect(deletion.rowCount).toBe(1);
    const { error } = await compete();
    expect(error).toMatchObject({ code: '23503', message: 'Bank account not found in statement organization' });
    await writer.query('ROLLBACK');
    expect(await evidence(holder, input)).toEqual({ decisions: 0, ledger: 0, receipts: 0 });

    // A valid account can still use the rejected key. Keep this control transaction disposable.
    await writer.query('BEGIN');
    const control = { ...input, bank_account_id: randomUUID() };
    await writer.query(
      "INSERT INTO public.bank_accounts (id, organization_id, key, currency) VALUES ($1, $2, $3, 'SAR')",
      [control.bank_account_id, control.organization_id, control.idempotency_key],
    );
    await writer.query('SET LOCAL ROLE service_role');
    const { rows: [receipt] } = await writer.query(ingest, [control]);
    expect(receipt).toEqual({ created: true, finance_event_id: expect.any(String), decision_log_id: expect.any(String) });
    await writer.query('RESET ROLE');
    expect(await evidence(writer, control)).toEqual({ decisions: 1, ledger: 1, receipts: 1 });
  });
});

test('a replay must also wait for deletion before looking up its previous receipt', async () => {
  await withStatementRace(async ({ holder, input, compete }) => {
    const { rows: [original] } = await holder.query(ingest, [input]);
    expect(original.created).toBe(true);
    await holder.query('BEGIN');
    const deletion = await holder.query(
      'DELETE FROM public.bank_accounts WHERE organization_id = $1 AND id = $2',
      [input.organization_id, input.bank_account_id],
    );
    expect(deletion.rowCount).toBe(1);
    const { error } = await compete();
    expect(error).toMatchObject({ code: '23503', message: 'Bank account not found in statement organization' });
    expect(await evidence(holder, input)).toEqual({ decisions: 1, ledger: 1, receipts: 1 });
  });
});

test('a concurrent same-account replay returns the winning decision and leaves no tentative audit', async () => {
  await withStatementRace(async ({ holder, writer, input, compete }) => {
    await holder.query('BEGIN');
    const { rows: [original] } = await holder.query(ingest, [input]);
    expect(original.created).toBe(true);
    const outcome = await compete();
    expect(outcome).toEqual({ result: { ...original, created: false } });
    await writer.query('RESET ROLE');
    expect(await evidence(writer, input)).toEqual({ decisions: 1, ledger: 1, receipts: 1 });
  });
});
