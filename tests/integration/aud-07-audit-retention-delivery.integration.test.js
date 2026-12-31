const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { randomUUID } = require('crypto');

const migration = fs.readFileSync(
  path.join(process.cwd(), 'supabase/migrations/20261230102204_aud_07_audit_retention_delivery_v1.sql'),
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

  async function transaction() {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('request.jwt.claims', '{\"role\":\"service_role\"}', true)");
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  }

  async function withFixture(run, retention = '-1 day') {
    const org = randomUUID();
    const event = randomUUID();
    const owner = await transaction();
    let worker;
    try {
      await owner.query("SELECT public.upsert_audit_retention_policy_v1($1, 1, 'fixture')", [org]);
      await owner.query(`
        SELECT public.create_audit_delivery_destination_v1(
          $1, 'webhook', 'https://audit.example.test/p0', 'aud07-p0-fixture')
      `, [org]);
      await owner.query(`
        INSERT INTO public.audit_trail_heads (organization_id, last_seq, last_hash)
        VALUES ($1, 2, repeat('b', 64))
      `, [org]);
      await owner.query(`
        INSERT INTO public.audit_events
          (id, organization_id, created_at, category, action, outcome, actor_type, resource_type, seq, hash)
        VALUES ($1, $2, now() - interval '100 days', 'security', 'fixture', 'success', 'system', 'fixture', 1, repeat('e', 64)),
               (gen_random_uuid(), $2, now(), 'security', 'boundary', 'success', 'system', 'fixture', 2, repeat('b', 64))
      `, [event, org]);
      // Age the enqueue timestamp too, so the hold is the only reason to keep an expired payload.
      const { rows: [delivery] } = await owner.query(`
        UPDATE public.audit_delivery_outbox
        SET created_at = now() - interval '100 days', payload_retention_until = now() + $2::interval
        WHERE audit_event_id = $1 RETURNING id
      `, [event, retention]);
      await owner.query('COMMIT');
      await owner.query('BEGIN');
      worker = await transaction();
      await run({ owner, worker, org, event, outbox: delivery.id });
    } finally {
      try {
        await owner.query('ROLLBACK');
        if (worker) await worker.query('ROLLBACK');
        // Only remove this synthetic tenant. Never commit a database-wide purge in cleanup.
        await owner.query('BEGIN');
        await owner.query("SET LOCAL session_replication_role = 'replica'");
        for (const table of ['audit_delivery_outbox', 'audit_delivery_destinations', 'audit_events',
          'audit_retention_policy_evidence', 'audit_legal_holds', 'audit_retention_policies', 'audit_trail_heads']) {
          await owner.query(`DELETE FROM public.${table} WHERE organization_id = $1`, [org]);
        }
        await owner.query('COMMIT');
      } finally {
        owner.release(true);
        worker?.release(true);
      }
    }
  }

  async function waitForBlock(owner, worker) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const { rows } = await owner.query(
        'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS waiting', [worker.processID],
      );
      if (rows[0].waiting) return;
    }
    throw new Error('Expected worker lock wait was not observed');
  }

  test('hold creation serializes with purge and preserves both event and outbox payload', async () => {
    await withFixture(async ({ owner, worker, org, event, outbox }) => {
      await owner.query("SELECT public.create_audit_legal_hold_v1($1, '{}', 'concurrent hold')", [org]);
      await Promise.all([
        worker.query('SELECT public.purge_audit_events_v1()'),
        waitForBlock(owner, worker).then(() => owner.query('COMMIT')),
      ]);
      const read = async () => (await worker.query(`
        SELECT EXISTS (SELECT FROM public.audit_events WHERE id = $1) AS kept,
          (SELECT payload IS NOT NULL FROM public.audit_delivery_outbox WHERE id = $2) AS payload_kept
      `, [event, outbox])).rows[0];
      expect(await read()).toEqual({ kept: true, payload_kept: true });
      await worker.query('SELECT public.release_audit_legal_hold_v1(id) FROM public.audit_legal_holds WHERE organization_id = $1', [org]);
      await worker.query('SELECT public.purge_audit_events_v1()');
      expect(await read()).toEqual({ kept: false, payload_kept: false });
    });
  }, 30000);

  test('the signer takes the row lock before deciding expiry even when the locker makes no change', async () => {
    await withFixture(async ({ owner, worker, outbox }) => {
      await owner.query('SELECT 1 FROM public.audit_delivery_outbox WHERE id = $1 FOR UPDATE', [outbox]);
      const signing = worker.query("SELECT public.sign_audit_delivery_v1($1, 'aud07-expiry-race-signature')", [outbox]);
      await Promise.all([
        expect(signing).rejects.toThrow('expired'),
        waitForBlock(owner, worker).then(() => owner.query('COMMIT')),
      ]);
    });
  }, 30000);

  test('a signer blocked across the retention deadline cannot promote awaiting_signature', async () => {
    await withFixture(async ({ owner, worker, outbox }) => {
      await owner.query('SELECT 1 FROM public.audit_delivery_outbox WHERE id = $1 FOR UPDATE', [outbox]);
      const signing = worker.query("SELECT public.sign_audit_delivery_v1($1, 'aud07-expiry-race-signature')", [outbox]);
      await Promise.all([
        expect(signing).rejects.toThrow('expired'),
        waitForBlock(owner, worker).then(async () => {
          // Move expiry between transaction start and lock acquisition without a timing window.
          await owner.query(
            'UPDATE public.audit_delivery_outbox SET payload_retention_until = clock_timestamp() WHERE id = $1',
            [outbox],
          );
          await owner.query('COMMIT');
        }),
      ]);
      const { rows } = await owner.query(
        'SELECT status, payload IS NOT NULL AS payload_kept FROM public.audit_delivery_outbox WHERE id = $1',
        [outbox],
      );
      expect(rows[0]).toEqual({ status: 'awaiting_signature', payload_kept: true });
    }, '1 day');
  }, 30000);
});
