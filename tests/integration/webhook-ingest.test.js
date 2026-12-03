const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const { Client } = require('pg');
const { assertLoopbackOnly, readSupabaseConfig } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');

const run = promisify(execFile);

test('allows the signed tester preflight on the isolated Edge stack', async () => {
  const { SUPABASE_URL, PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS, WORKSPACE_NAME } = process.env;
  if (!SUPABASE_URL?.trim()) throw new Error('Webhook preflight requires the isolated Edge stack');
  assertLoopbackOnly({ SUPABASE_URL }, 'webhook preflight fixture');
  const gatewayOrigin = new URL(SUPABASE_URL).origin;
  const allowedOrigins = PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS?.split(',') ?? [];
  const origin = allowedOrigins.map(value => value.trim()).find(value => value && value !== gatewayOrigin);
  if (!origin) throw new Error('Expected an allowed cross-origin Edge fixture');

  const project = WORKSPACE_NAME?.trim() || readSupabaseConfig().projectId;
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(project)) throw new Error('Invalid isolated Supabase project name');

  const requestedHeaders = [
    'authorization', 'apikey', 'content-type', 'idempotency-key',
    'x-client-info', 'x-correlation-id', 'x-signature', 'x-webhook-token',
  ];
  // Kong answers preflights itself. Connect on the fixture network and keep a loopback HTTP host for the local CORS policy.
  const { stdout } = await run('docker', [
    'exec', '--user', 'postgres', 'supabase_db_' + project,
    'curl', '--disable', '--silent', '--show-error', '--noproxy', '*', '--max-time', '20',
    '--connect-to', '127.0.0.1:8081:supabase_edge_runtime_' + project + ':8081',
    '--request', 'OPTIONS',
    '--header', 'origin: ' + origin,
    '--header', 'access-control-request-method: POST',
    '--header', 'access-control-request-headers: ' + requestedHeaders.join(', '),
    '--output', '/dev/null', '--write-out', '{"status":%{response_code},"headers":%{header_json}}',
    'http://127.0.0.1:8081/webhook-receiver',
  ], { timeout: 25_000 });
  const { status, headers } = JSON.parse(stdout);

  expect(status).toBe(204);
  expect(headers['access-control-allow-origin']).toEqual([origin]);
  expect(headers['access-control-allow-headers']?.join(',').split(/,\s*/))
    .toEqual(expect.arrayContaining(requestedHeaders));
  expect(headers['access-control-allow-methods']?.join(',').split(/,\s*/)).toContain('POST');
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
