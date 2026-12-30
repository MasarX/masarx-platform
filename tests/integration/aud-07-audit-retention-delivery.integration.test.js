const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { randomUUID } = require('crypto');

const migration = fs.readFileSync(
  path.join(process.cwd(), 'supabase/migrations/20261230101114_aud_07_audit_retention_delivery_v1.sql'),
  'utf8',
);

describe('AUD-07 migration contract', () => {
  test('retention, holds, evidence, and delivery are one transactional deployment', () => {
    expect(migration).toContain('CREATE TABLE public.audit_legal_holds');
    expect(migration).toContain('CREATE TABLE public.audit_retention_policy_evidence');
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.purge_audit_events_v1()');
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.sign_audit_delivery_v1');
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.record_audit_delivery_attempt_v1');
    expect(migration.match(/BEGIN;/g)).toHaveLength(1);
    expect(migration.match(/COMMIT;/g)).toHaveLength(1);
  });
});

const databaseUrl = process.env.DATABASE_URL?.trim();
const liveDescribe = databaseUrl ? describe : describe.skip;

liveDescribe('AUD-07 P0 concurrency regressions', () => {
  let pool;

  beforeAll(() => {
    pool = new Pool({
      connectionString: databaseUrl,
      max: 4,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 5000,
      statement_timeout: 10000,
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  async function makeFixture({ eventAge = '-100 days', payloadRetention = '-1 day' } = {}) {
    const ids = {
      organization: randomUUID(),
      destination: randomUUID(),
      event: randomUUID(),
      boundaryEvent: randomUUID(),
      outbox: randomUUID(),
    };
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('request.jwt.claims', '{\"role\":\"service_role\"}', true)");
      await client.query(`
        INSERT INTO public.audit_retention_policies (organization_id, retention_days, reason)
        VALUES ($1, 1, 'AUD-07 P0 regression fixture')
      `, [ids.organization]);
      await client.query(`
        INSERT INTO public.audit_trail_heads (organization_id, last_seq, last_hash)
        VALUES ($1, 1, repeat('h', 64))
      `, [ids.organization]);
      await client.query(`
        INSERT INTO public.audit_events (
          id, organization_id, created_at, category, action, outcome, actor_type,
          resource_type, resource_id, metadata, seq, hash
        ) VALUES (
          $1, $2, clock_timestamp() + $3::interval, 'security', 'fixture', 'success',
          'system', 'fixture', $1::text, '{}'::jsonb, 1, repeat('e', 64)
        )
      `, [ids.event, ids.organization, eventAge]);
      await client.query(`
        INSERT INTO public.audit_events (
          id, organization_id, created_at, category, action, outcome, actor_type,
          resource_type, resource_id, metadata, seq, hash
        ) VALUES (
          $1, $2, clock_timestamp(), 'security', 'boundary', 'success',
          'system', 'fixture', $1::text, '{}'::jsonb, 2, repeat('b', 64)
        )
      `, [ids.boundaryEvent, ids.organization]);
      await client.query(`
        INSERT INTO public.audit_delivery_destinations (
          id, organization_id, kind, endpoint_url, signing_secret_ref
        ) VALUES ($1, $2, 'webhook', 'https://audit.example.test/p0', 'aud07-p0-fixture')
      `, [ids.destination, ids.organization]);
      await client.query(`
        INSERT INTO public.audit_delivery_outbox (
          id, organization_id, audit_event_id, destination_id, idempotency_key,
          payload, payload_sha256, payload_retention_until, status
        ) VALUES (
          $1, $2, $3, $4, 'aud07-p0-' || $1::text,
          '{"resource_type":"fixture"}'::jsonb, repeat('p', 64),
          clock_timestamp() + $5::interval, 'awaiting_signature'
        )
      `, [ids.outbox, ids.organization, ids.event, ids.destination, payloadRetention]);
      await client.query('COMMIT');
      return ids;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function serviceTransaction() {
    const client = await pool.connect();
    await client.query('BEGIN');
    await client.query("SELECT set_config('request.jwt.claims', '{\"role\":\"service_role\"}', true)");
    return client;
  }

  async function cleanupFixture(ids) {
    const client = await serviceTransaction();
    try {
      // The boundary event is intentionally fresh so purge can prove the old
      // held event would otherwise be removable. Test cleanup bypasses the
      // production immutability trigger only inside this disposable fixture.
      await client.query("SET LOCAL session_replication_role = 'replica'");
      await client.query('SELECT public.release_audit_legal_hold_v1(id) FROM public.audit_legal_holds WHERE organization_id = $1', [ids.organization]);
      await client.query('SELECT public.purge_audit_events_v1()');
      await client.query('DELETE FROM public.audit_events WHERE organization_id = $1', [ids.organization]);
      await client.query('DELETE FROM public.audit_delivery_outbox WHERE organization_id = $1', [ids.organization]);
      await client.query('DELETE FROM public.audit_delivery_destinations WHERE organization_id = $1', [ids.organization]);
      await client.query('DELETE FROM public.audit_retention_policy_evidence WHERE organization_id = $1', [ids.organization]);
      await client.query('DELETE FROM public.audit_legal_holds WHERE organization_id = $1', [ids.organization]);
      await client.query('DELETE FROM public.audit_retention_policies WHERE organization_id = $1', [ids.organization]);
      await client.query('DELETE FROM public.audit_trail_heads WHERE organization_id = $1', [ids.organization]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function waitForLockWait(observer, pid) {
    const deadline = Date.now() + 5000;
    for (;;) {
      const { rows } = await observer.query(`
        SELECT wait_event_type
        FROM pg_stat_activity
        WHERE pid = $1
      `, [pid]);
      if (rows[0]?.wait_event_type === 'Lock') return;
      if (Date.now() >= deadline) {
        throw new Error(`purge backend ${pid} did not wait for the organization head lock`);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  test('hold creation serializes with purge and preserves both event and outbox payload', async () => {
    const ids = await makeFixture();
    const holder = await serviceTransaction();
    const purger = await serviceTransaction();
    const observer = await serviceTransaction();
    try {
      await holder.query(`
        SELECT public.create_audit_legal_hold_v1($1, '{}'::jsonb, 'AUD-07 concurrent hold')
      `, [ids.organization]);
      // The hold transaction owns the head lock. Purge cannot pass its FOR UPDATE
      // until this transaction commits, so the two operations are interleaved at
      // the real database boundary rather than mocked in one session.
      const { rows: [backend] } = await purger.query('SELECT pg_backend_pid() AS pid');
      const purgePromise = purger.query('SELECT public.purge_audit_events_v1()');
      await waitForLockWait(observer, backend.pid);
      await holder.query('COMMIT');
      await purgePromise;
      const { rows } = await purger.query(`
        SELECT
          (SELECT count(*) FROM public.audit_events WHERE id = $1)::int AS event_count,
          (SELECT payload IS NOT NULL FROM public.audit_delivery_outbox WHERE id = $2) AS payload_kept
      `, [ids.event, ids.outbox]);
      expect(rows[0]).toEqual({ event_count: 1, payload_kept: true });
      await purger.query('COMMIT');
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      await purger.query('ROLLBACK').catch(() => {});
      await observer.query('ROLLBACK').catch(() => {});
      holder.release();
      purger.release();
      observer.release();
      await cleanupFixture(ids);
    }
  }, 30000);

  test('a signer blocked across the retention deadline cannot promote awaiting_signature', async () => {
    const ids = await makeFixture({ eventAge: '-100 days', payloadRetention: '150 milliseconds' });
    const blocker = await serviceTransaction();
    const signer = await serviceTransaction();
    try {
      await blocker.query('SELECT 1 FROM public.audit_delivery_outbox WHERE id = $1 FOR UPDATE', [ids.outbox]);
      const signPromise = signer.query(
        "SELECT public.sign_audit_delivery_v1($1, 'aud07-expiry-race-signature')",
        [ids.outbox],
      );
      const { rows: [deadline] } = await blocker.query(
        "SELECT clock_timestamp() + interval '250 milliseconds' AS deadline",
      );
      // Diagnostic deadline: keep the row lock until the server-clock retention boundary passes.
      await blocker.query('SELECT pg_sleep_until($1::timestamptz)', [deadline.deadline]);
      await blocker.query('COMMIT');
      await expect(signPromise).rejects.toThrow('expired');
      await signer.query('ROLLBACK');
      const { rows } = await signer.query(
        'SELECT status, payload IS NOT NULL AS payload_kept FROM public.audit_delivery_outbox WHERE id = $1',
        [ids.outbox],
      );
      expect(rows[0]).toEqual({ status: 'awaiting_signature', payload_kept: true });
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      await signer.query('ROLLBACK').catch(() => {});
      blocker.release();
      signer.release();
      await cleanupFixture(ids);
    }
  }, 30000);
});
