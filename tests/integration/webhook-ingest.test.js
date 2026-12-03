const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');

test('allows the signed tester preflight on the isolated Edge stack', async () => {
  const { SUPABASE_URL, PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS } = process.env;
  if (!SUPABASE_URL?.trim()) throw new Error('Webhook preflight requires the isolated Edge stack');
  assertLoopbackOnly({ SUPABASE_URL }, 'webhook preflight fixture');
  const url = new URL('/functions/v1/webhook-receiver', SUPABASE_URL);
  const allowedOrigins = PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS?.split(',') ?? [];
  const origin = allowedOrigins.map(value => value.trim()).find(value => value && value !== url.origin);
  if (!origin) throw new Error('Expected an allowed cross-origin Edge fixture');

  const response = await fetch(url, {
    method: 'OPTIONS',
    redirect: 'error',
    headers: {
      origin,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type, idempotency-key, x-signature, x-webhook-token',
    },
  });

  expect(response.status).toBe(204);
  expect(response.headers.get('access-control-allow-origin')).toBe(origin);
  expect(response.headers.get('access-control-allow-headers')?.split(/,\s*/)).toContain('x-signature');
});

test('returns a correlated HTTP error without recording a malformed webhook', async () => {
  const { DATABASE_URL, SUPABASE_URL } = process.env;
  if (!DATABASE_URL?.trim() || !SUPABASE_URL?.trim()) {
    throw new Error('Webhook integration requires the isolated database and Edge stack');
  }
  assertLoopbackOnly({ DATABASE_URL, SUPABASE_URL }, 'webhook ingest fixture');

  const { organizations, webhook } = getIntegrationFixtureProfile();
  const db = new Client({ connectionString: DATABASE_URL });
  await db.connect();
  try {
    const { rows: [source] } = await db.query(`
      SELECT source.auth_token
      FROM public.webhook_sources AS source
      JOIN public.organizations AS organization ON organization.id = source.organization_id
      WHERE source.source_identifier = $1 AND organization.slug = $2 AND source.enabled
    `, [webhook.async.sourceIdentifier, organizations.alpha.slug]);
    if (!source) throw new Error('Expected the hosted async webhook source');

    const correlationId = randomUUID();
    const response = await fetch(new URL('/functions/v1/webhook-receiver', SUPABASE_URL), {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-webhook-token': source.auth_token,
        'x-correlation-id': correlationId,
        'idempotency-key': correlationId,
      },
      body: '{"event":',
    });

    expect(response.status).toBe(400);
    expect(response.headers.get('x-correlation-id')).toBe(correlationId);
    await expect(response.json()).resolves.toMatchObject({
      error: 'Invalid JSON payload',
      code: 'invalid_json_payload',
    });
    const { rows } = await db.query(`
      SELECT id FROM public.webhook_inbox
      WHERE correlation_id = $1::uuid OR idempotency_key = ($1::uuid)::text
    `, [correlationId]);
    expect(rows).toEqual([]);
  } finally {
    await db.end();
  }
});
