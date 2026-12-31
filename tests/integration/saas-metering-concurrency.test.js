const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { loadEnv } = require('../../scripts/utils/load-env');

loadEnv();

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;

describeIfDb('SaaS metering concurrency', () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  const metricKey = `shipments.created.concurrent.${randomUUID()}`;
  const increment = `SELECT public.saas_count_usage_v1($1, $2, '2026-01-01 00:00:00+00', $3)`;
  let organizationId;

  beforeAll(async () => {
    const result = await pool.query('SELECT id FROM public.organizations ORDER BY id LIMIT 1');
    if (result.rowCount === 0) {
      throw new Error('The isolated integration database has no organization fixture');
    }
    organizationId = result.rows[0].id;
  });

  afterAll(async () => {
    try {
      await pool.query(
        'DELETE FROM public.saas_usage_counters WHERE organization_id = $1 AND metric_key = $2',
        [organizationId, metricKey]
      );
    } finally {
      await pool.end();
    }
  });

  test('concurrent metering calls serialize on the same key and retain both increments', async () => {
    const sessionA = await pool.connect();
    let sessionB;
    let committed = false;
    try {
      sessionB = await pool.connect();
      await sessionA.query('BEGIN');
      await sessionA.query(increment, [organizationId, metricKey, 1]);

      // Leave the first insert uncommitted. Only the real writer can cause the conflict.
      const pending = sessionB.query(increment, [organizationId, metricKey, 2]);
      const completed = pending.then(() => null);
      let blocked = false;
      for (let attempt = 0; attempt < 100 && !blocked; attempt += 1) {
        const result = await Promise.race([
          completed,
          sessionA.query(
            'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked',
            [sessionB.processID]
          ),
        ]);
        if (!result) break;
        blocked = result.rows[0].blocked;
      }
      await sessionA.query('COMMIT');
      committed = true;
      await pending;
      expect(blocked).toBe(true);

      const result = await sessionA.query(
        `SELECT period, period_start::text, quantity FROM public.saas_usage_counters
         WHERE organization_id = $1 AND metric_key = $2`,
        [organizationId, metricKey]
      );
      expect(result.rows).toEqual([{ period: 'month', period_start: '2026-01-01', quantity: '3' }]);
    } finally {
      try {
        if (!committed) await sessionA.query('ROLLBACK');
      } finally {
        sessionA.release();
        sessionB?.release();
      }
    }
  });
});
