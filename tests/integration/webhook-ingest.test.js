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

describe('GoTrue Auth audit ingestion', () => {
  let client;
  let orgA;
  let orgB;
  let userA;
  let committed = false;

  beforeEach(async () => {
    committed = false;
    const { DATABASE_URL } = process.env;
    if (!DATABASE_URL?.trim()) throw new Error('Auth audit ingestion requires the isolated database');
    assertLoopbackOnly({ DATABASE_URL }, 'Auth audit ingestion');
    client = new Client({ connectionString: DATABASE_URL });
    await client.connect();
    await client.query('BEGIN');
    orgA = randomUUID();
    orgB = randomUUID();
    userA = randomUUID();
    await client.query(
      `INSERT INTO public.organizations (id, name, slug)
       VALUES ($1, 'Auth audit integration A', $2), ($3, 'Auth audit integration B', $4)`,
      [orgA, `auth-audit-a-${orgA.slice(0, 8)}`, orgB, `auth-audit-b-${orgB.slice(0, 8)}`],
    );
    await client.query(
      `INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
       VALUES ($1, $2, $3, 'Auth audit integration user', 'ops_admin', 'active', 'tenant')`,
      [userA, orgA, `auth-audit-${userA.slice(0, 8)}@example.test`],
    );
  });

  afterEach(async () => {
    if (committed) {
      await client.query('BEGIN');
      await client.query('DELETE FROM public.users WHERE organization_id IN ($1, $2)', [orgA, orgB]);
      await client.query('DELETE FROM public.organizations WHERE id IN ($1, $2)', [orgA, orgB]);
      await client.query('COMMIT');
    } else {
      await client.query('ROLLBACK');
    }
    await client.end();
  });

  test('feeds a representative GoTrue row through the Database Webhook HTTP boundary', async () => {
    const { SUPABASE_URL, SUPABASE_ANON_KEY, WEBHOOK_DB_JWT, AUTH_AUDIT_INGEST_TOKEN } = process.env;
    if (!SUPABASE_URL || !(AUTH_AUDIT_INGEST_TOKEN || WEBHOOK_DB_JWT)) {
      throw new Error('Auth audit HTTP integration requires SUPABASE_URL and the webhook token');
    }
    assertLoopbackOnly({ SUPABASE_URL }, 'Auth audit webhook fixture');
    const authAuditId = randomUUID();
    await client.query('COMMIT');
    committed = true;
    const response = await fetch(new URL('/functions/v1/auth-audit-ingest', SUPABASE_URL), {
      method: 'POST',
      redirect: 'error',
      headers: {
        ...(SUPABASE_ANON_KEY ? { apikey: SUPABASE_ANON_KEY } : {}),
        authorization: `Bearer ${AUTH_AUDIT_INGEST_TOKEN || WEBHOOK_DB_JWT}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        type: 'INSERT',
        table: 'audit_log_entries',
        schema: 'auth',
        record: {
          id: authAuditId,
          payload: {
            action: 'login',
            actor_id: userA,
            actor_username: `auth-audit-${userA.slice(0, 8)}@example.test`,
            provider: 'password',
            session_id: 'integration-session-fixture',
          },
          created_at: '2026-12-30T00:00:00.000Z',
          ip_address: '192.0.2.44',
        },
      }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true });

    const { rows } = await client.query(
      `SELECT organization_id, actor_user_id, action, metadata
         FROM public.audit_events
        WHERE metadata->>'auth_audit_id' = $1
        ORDER BY action`,
      [authAuditId],
    );
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ organization_id: orgA, actor_user_id: userA, action: 'auth.login_success' }),
      expect.objectContaining({ organization_id: orgA, actor_user_id: userA, action: 'auth.session_created' }),
    ]));
    expect(rows[0].metadata).not.toHaveProperty('ip_address');
    expect(rows[0].metadata).toHaveProperty('ip_hash');
  });

  test('rejects an actor attributed to a different organization', async () => {
    await client.query('SAVEPOINT before_mismatch');
    await expect(client.query(
      `SELECT public.record_auth_audit_event_v1(
        jsonb_build_object('action', 'login', 'user_id', $1::text),
        $2::uuid, $1::uuid, clock_timestamp(), NULL)`,
      [userA, orgB],
    )).rejects.toMatchObject({ code: '42501' });
    await client.query('ROLLBACK TO SAVEPOINT before_mismatch');

    const { rows } = await client.query(
      `SELECT count(*)::int AS count
         FROM public.audit_events
        WHERE actor_user_id = $1 AND organization_id = $2`,
      [userA, orgB],
    );
    expect(rows[0].count).toBe(0);
  });
});
