const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../../scripts/ops/ci/cloud-pool-db-local');
const { buildPublicEdgeHeaders } = require('./public-edge-auth');

async function withMarketingLeadFixture(check) {
  const { DATABASE_URL, SUPABASE_URL } = process.env;
  if (!DATABASE_URL || !SUPABASE_URL) throw new Error('The marketing test requires the disposable stack');
  assertLoopbackOnly({ DATABASE_URL }, 'marketing lead fixture');
  const endpoint = new URL('/functions/v1/marketing-lead-intake', SUPABASE_URL);
  if (!['127.0.0.1', 'localhost'].includes(endpoint.hostname)) {
    throw new Error('The marketing test requires a loopback Edge endpoint');
  }

  const db = new Client({ connectionString: DATABASE_URL });
  const marker = randomUUID();
  const email = `lead-${marker}@example.test`;
  const origin = `http://${endpoint.hostname}:3333`;
  const submit = (fields) => fetch(endpoint, {
    method: 'POST',
    headers: buildPublicEdgeHeaders({ 'content-type': 'application/json', origin }),
    body: JSON.stringify({ email, ...fields, turnstile_token: 'EXAMPLE_PASSWORD' }),
  });

  const failures = [];
  await db.connect();
  try {
    await check({ db, email, marker, origin, submit });
  } catch (error) {
    failures.push(error);
  } finally {
    try {
      await db.query('BEGIN');
      const { rows } = await db.query(
        'SELECT id FROM public.marketing_demo_requests WHERE email = $1', [email],
      );
      const ids = rows.map(({ id }) => id);
      if (ids.length) {
        await db.query(
          "DELETE FROM public.tasks WHERE resource_type = 'marketing_lead_request' AND resource_id = ANY($1::uuid[])",
          [ids],
        );
        const { rows: dispatches } = await db.query(
          `DELETE FROM public.workflow_binding_dispatches
            WHERE resource_type = 'marketing_lead_request' AND resource_id = ANY($1::uuid[])
            RETURNING workflow_run_id`,
          [ids],
        );
        await db.query('DELETE FROM public.marketing_demo_requests WHERE id = ANY($1::uuid[])', [ids]);
        await db.query('DELETE FROM public.workflow_runs WHERE id = ANY($1::uuid[])', [
          dispatches.map(({ workflow_run_id }) => workflow_run_id).filter(Boolean),
        ]);
      }
      await db.query('COMMIT');
    } catch (error) {
      failures.push(error);
      try {
        await db.query('ROLLBACK');
      } catch (rollbackError) {
        failures.push(rollbackError);
      }
    } finally {
      try {
        await db.end();
      } catch (closeError) {
        failures.push(closeError);
      }
    }
  }

  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    const messages = failures.map((error) => error?.message ?? String(error));
    throw new AggregateError(failures, messages.join('\n'), { cause: failures[0] });
  }
}

module.exports = { withMarketingLeadFixture };
