const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { assertDatabaseUrl } = require('./helpers/tenant-utils');

const pool = new Pool({ connectionString: assertDatabaseUrl('Auth audit ingestion') });

describe('GoTrue Auth audit ingestion', () => {
  let client;
  let orgA;
  let orgB;
  let userA;
  let committed = false;

  beforeEach(async () => {
    committed = false;
    client = await pool.connect();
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
    client.release();
  });

  afterAll(async () => {
    await pool.end();
  });

  test('feeds a representative GoTrue row through the Database Webhook HTTP boundary', async () => {
    const { SUPABASE_URL, SUPABASE_ANON_KEY, WEBHOOK_DB_JWT, AUTH_AUDIT_INGEST_TOKEN } = process.env;
    if (!SUPABASE_URL || !(AUTH_AUDIT_INGEST_TOKEN || WEBHOOK_DB_JWT)) {
      throw new Error('Auth audit HTTP integration requires SUPABASE_URL and the webhook token');
    }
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
