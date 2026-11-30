const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { Pool } = require('pg');
const { loadEnv } = require('../../scripts/utils/load-env');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { buildPayload } = require('../fixtures/builders/webhook');
const { readJsonOrText } = require('./helpers/http');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');

loadEnv();

const { DATABASE_URL, SUPABASE_URL } = process.env;
if (!DATABASE_URL || !SUPABASE_URL) {
  throw new Error('The webhook duplicate diagnostic requires the disposable integration stack');
}
assertLoopbackOnly({ DATABASE_URL, SUPABASE_URL }, 'webhook duplicate diagnostic');

const pool = new Pool({ connectionString: DATABASE_URL });
const { token } = getIntegrationFixtureProfile().webhook.basic;

function makeDelivery() {
  const key = `replay-${randomUUID()}`;
  const payload = buildPayload('basic_shipment_created');
  payload.event.id = key;
  payload.shipment.tracking_number = key.toUpperCase();
  return { key, body: JSON.stringify(payload) };
}

async function postDelivery({ key, body }, timeoutMs = 15000) {
  try {
    const response = await fetch(`${SUPABASE_URL}/functions/v1/webhook-receiver`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ack = await readJsonOrText(response);
    delete ack.correlation_id;
    return { status: response.status, ack };
  } catch (error) {
    return { status: null, ack: {}, transportError: error.name === 'TimeoutError' ? 'timeout' : 'fetch_failed' };
  }
}

async function readCounts(key, originalRunIds) {
  const { rows: [counts] } = await pool.query(`
    WITH inbox AS (
      SELECT id, webhook_source_id, idempotency_key FROM public.webhook_inbox
      WHERE raw_payload #>> '{event,id}' = $1
    ), runs AS (
      SELECT r.id FROM public.workflow_runs r
      JOIN inbox i ON r.context->>'webhook_id' = i.id::text
    )
    SELECT
      (SELECT count(*)::int FROM inbox) AS inbox_rows,
      (SELECT count(DISTINCT webhook_source_id)::int FROM inbox) AS inbox_sources,
      (SELECT count(*)::int FROM inbox WHERE idempotency_key = $1) AS keyed_inbox_rows,
      (SELECT count(*)::int FROM public.webhook_ack_history h JOIN inbox i ON h.webhook_inbox_id = i.id
        WHERE h.idempotency_key = $1) AS keyed_ack_rows,
      (SELECT count(*)::int FROM runs) AS workflow_runs,
      (SELECT count(*)::int FROM runs WHERE id::text <> ALL($2::text[])) AS extra_workflow_runs,
      (SELECT count(*)::int FROM public.workflow_run_steps s JOIN runs r ON s.workflow_run_id = r.id) AS workflow_steps
  `, [key, originalRunIds]);
  return counts;
}

let expectedStatus;
beforeAll(async () => {
  const warmup = await postDelivery(makeDelivery(), 60000);
  expect(warmup.status).toBeGreaterThanOrEqual(200);
  expect(warmup.status).toBeLessThan(300);
  expect(typeof warmup.ack.workflow_run_id).toBe('string');
  expectedStatus = warmup.status;
}, 65000);
afterAll(() => pool.end());

test.each(Array.from({ length: 30 }, (_, index) => index + 1))('webhook duplicate burst round %i', async (round) => {
  const delivery = makeDelivery();
  const first = await postDelivery(delivery);
  const duplicates = await Promise.all(Array.from({ length: 4 }, () => postDelivery(delivery)));
  const originalRunIds = [first.ack.workflow_run_id, first.ack.followup_workflow_run_id]
    .filter((id) => typeof id === 'string');
  const counts = await readCounts(delivery.key, originalRunIds);
  const replayed = duplicates.map(({ status, ack }) => status === first.status && isDeepStrictEqual(ack, first.ack));
  const responses = [first, ...duplicates].map(({ status, ack, transportError }) => ({
    status,
    transportError,
    rpcStatus: Number.isInteger(ack.rpc_status) ? ack.rpc_status : undefined,
    sameWorkflowRun: typeof ack.workflow_run_id === 'string' && ack.workflow_run_id === first.ack.workflow_run_id,
    sameFollowupRun: typeof ack.followup_workflow_run_id === 'string'
      && ack.followup_workflow_run_id === first.ack.followup_workflow_run_id,
    hasPlannedResource: Boolean(ack.planned_resource),
  }));
  console.info(`[webhook-duplicate-race] ${JSON.stringify({ round, responses, replayed, counts })}`);

  expect(first.status).toBe(expectedStatus);
  expect(typeof first.ack.workflow_run_id).toBe('string');
  expect(replayed).toEqual([true, true, true, true]);
  expect(counts).toMatchObject({ inbox_rows: 1, workflow_runs: originalRunIds.length, extra_workflow_runs: 0 });
}, 60000);
