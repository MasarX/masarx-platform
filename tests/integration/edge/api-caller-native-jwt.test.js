const { randomBytes, randomUUID } = require('node:crypto');
const { assertLoopbackOnly } = require('../../../scripts/ops/ci/cloud-pool-db-local');
const { createEdgeDbJwt } = require('../../../scripts/ops/workspace/edge-db-jwt');

test('the native JWT gate rejects a token signed with the wrong key before a job reaches the API caller', async () => {
  const { SUPABASE_URL, SUPABASE_ANON_KEY, API_GATEWAY_DB_JWT } = process.env;
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !API_GATEWAY_DB_JWT) {
    throw new Error('API Caller integration requires an isolated Edge stack and its gateway JWT');
  }
  assertLoopbackOnly({ SUPABASE_URL }, 'API Caller fixture');
  const url = new URL('/functions/v1/api-caller', SUPABASE_URL);
  const jobId = randomUUID();
  const post = (token) => fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: {
      apikey: SUPABASE_ANON_KEY,
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ job_id: jobId }),
  });

  const untrustedToken = createEdgeDbJwt({
    secret: randomBytes(32),
    role: 'edge_api_gateway_role',
    ttlSec: 60,
  });
  const rejected = await post(untrustedToken);
  expect(rejected.status).toBe(401);

  const accepted = await post(API_GATEWAY_DB_JWT);
  expect(accepted.status).toBe(502);
  await expect(accepted.json()).resolves.toMatchObject({
    job_id: jobId,
    success: false,
    result: { status: 409, completed: false, error: 'job_not_claimable' },
  });
});
