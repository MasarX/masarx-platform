const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');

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
