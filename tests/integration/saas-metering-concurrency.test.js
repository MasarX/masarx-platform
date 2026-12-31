const { Pool } = require('pg');
const { loadEnv } = require('../../scripts/utils/load-env');

loadEnv();

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;

describeIfDb('SaaS metering concurrency', () => {
  let pool;
  let metricKey;
  let organizationId;

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    const setup = await pool.connect();
    try {
      const result = await setup.query(
        `SELECT id FROM public.organizations ORDER BY id LIMIT 1`
      );
      if (result.rowCount === 0) {
        throw new Error('The isolated integration database has no organization fixture');
      }
      organizationId = result.rows[0].id;
    } finally {
      setup.release();
    }
    metricKey = `shipments.created.concurrent.${Date.now()}`;
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query(
      `DELETE FROM public.saas_usage_counters WHERE organization_id = $1 AND metric_key = $2`,
      [organizationId, metricKey]
    );
    await pool.end();
  });

  test('serializes a blocked ON CONFLICT increment without losing either quantity', async () => {
    const sessionA = await pool.connect();
    const sessionB = await pool.connect();
    try {
      await sessionA.query('BEGIN');
      await sessionA.query('LOCK TABLE public.saas_usage_counters IN ACCESS EXCLUSIVE MODE');
      await sessionA.query(
        `INSERT INTO public.saas_usage_counters
          (organization_id, metric_key, period, period_start, quantity)
         VALUES ($1, $2, 'month', date_trunc('month', now() AT TIME ZONE 'UTC')::date, 1)
         ON CONFLICT (organization_id, metric_key, period, period_start)
         DO UPDATE SET quantity = public.saas_usage_counters.quantity + EXCLUDED.quantity`,
        [organizationId, metricKey]
      );

      await sessionB.query('BEGIN');
      const blockedIncrement = sessionB.query(
        `INSERT INTO public.saas_usage_counters
          (organization_id, metric_key, period, period_start, quantity)
         VALUES ($1, $2, 'month', date_trunc('month', now() AT TIME ZONE 'UTC')::date, 2)
         ON CONFLICT (organization_id, metric_key, period, period_start)
         DO UPDATE SET quantity = public.saas_usage_counters.quantity + EXCLUDED.quantity`,
        [organizationId, metricKey]
      );

      let blocked = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const result = await sessionA.query(
          `SELECT cardinality(pg_blocking_pids($1::integer)) AS blockers`,
          [sessionB.processID]
        );
        if (Number(result.rows[0].blockers) > 0) {
          blocked = true;
          break;
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(blocked).toBe(true);

      await sessionA.query('COMMIT');
      await blockedIncrement;
      await sessionB.query('COMMIT');

      const result = await pool.query(
        `SELECT quantity FROM public.saas_usage_counters
         WHERE organization_id = $1 AND metric_key = $2
           AND period = 'month'
           AND period_start = date_trunc('month', now() AT TIME ZONE 'UTC')::date`,
        [organizationId, metricKey]
      );
      expect(result.rows).toEqual([{ quantity: '3' }]);
    } finally {
      await sessionA.query('ROLLBACK').catch(() => {});
      await sessionB.query('ROLLBACK').catch(() => {});
      sessionA.release();
      sessionB.release();
    }
  });
});
