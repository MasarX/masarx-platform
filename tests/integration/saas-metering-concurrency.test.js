const { randomUUID } = require("node:crypto");
const { Pool } = require("pg");
const { loadEnv } = require("../../scripts/utils/load-env");

loadEnv();

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;

describeIfDb("SaaS metering concurrency", () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  const metricKey = `shipments.created.concurrent.${randomUUID().replaceAll("-", "")}`;
  const increment = `SELECT public.saas_count_usage_v1($1, $2, '2026-01-01 00:00:00+00', $3)`;
  let organizationId;

  beforeAll(async () => {
    const result = await pool.query(
      "SELECT id FROM public.organizations ORDER BY id LIMIT 1",
    );
    if (result.rowCount === 0) {
      throw new Error(
        "The isolated integration database has no organization fixture",
      );
    }
    organizationId = result.rows[0].id;
  });

  afterAll(async () => {
    try {
      await pool.query(
        "DELETE FROM public.saas_usage_counters WHERE organization_id = $1 AND metric_key IN ($2, $3)",
        [organizationId, metricKey, `${metricKey}.quota`],
      );
    } finally {
      await pool.end();
    }
  });

  async function waitsForWriter(sessionA, sessionB, pending) {
    const completed = pending.then(() => null);
    let blocked = false;
    for (let attempt = 0; attempt < 100 && !blocked; attempt += 1) {
      const result = await Promise.race([
        completed,
        sessionA.query(
          "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked",
          [sessionB.processID],
        ),
      ]);
      if (!result) break;
      blocked = result.rows[0].blocked;
    }
    return blocked;
  }

  test("concurrent metering calls serialize on the same key and retain both increments", async () => {
    const sessionA = await pool.connect();
    let sessionB;
    let committed = false;
    try {
      sessionB = await pool.connect();
      await sessionA.query("BEGIN");
      await sessionA.query(increment, [organizationId, metricKey, 1]);

      // Leave the first insert uncommitted. Only the real writer can cause the conflict.
      const pending = sessionB.query(increment, [organizationId, metricKey, 2]);
      const blocked = await waitsForWriter(sessionA, sessionB, pending);
      await sessionA.query("COMMIT");
      committed = true;
      await pending;
      expect(blocked).toBe(true);

      const result = await sessionA.query(
        `SELECT period, period_start::text, quantity FROM public.saas_usage_counters
         WHERE organization_id = $1 AND metric_key = $2`,
        [organizationId, metricKey],
      );
      expect(result.rows).toEqual([
        { period: "month", period_start: "2026-01-01", quantity: "3" },
      ]);
    } finally {
      try {
        if (!committed) await sessionA.query("ROLLBACK");
      } finally {
        sessionA.release();
        sessionB?.release();
      }
    }
  });

  test("a quota check waits for a concurrent increment before judging the monthly cap", async () => {
    const writer = await pool.connect();
    const reader = await pool.connect();
    const key = `${metricKey}.quota`;
    try {
      // Only the checking session needs the policy. Roll all its fixtures back together.
      await reader.query("BEGIN");
      await reader.query(
        `INSERT INTO public.saas_entitlements (key, kind, name_en, name_ar)
         VALUES ($1, 'meter', 'Metering race', 'اختبار القياس')`,
        [key],
      );
      await reader.query(
        `INSERT INTO public.saas_subscriptions (organization_id, plan_version_id, status,
           billing_interval, period_anchor, current_period_start, current_period_end)
         SELECT $1, id, 'active', 'month', now(), now(), now() + interval '1 month'
         FROM public.saas_plan_versions ORDER BY id LIMIT 1
         ON CONFLICT (organization_id) DO UPDATE SET status = 'active'`,
        [organizationId],
      );
      await reader.query(
        `SELECT * FROM public.upsert_settings_value_v1('saas_entitlements_policy', 'tenant',
          $1, $2::jsonb, 'test:metering', 1, 'concurrent quota read')`,
        [
          organizationId,
          {
            version: 1,
            enforcement_mode: "hard_fail",
            limits: [
              { metric_key: key, period: "day", max: 5 },
              { metric_key: key, period: "month", max: 1 },
            ],
          },
        ],
      );
      await writer.query("BEGIN");
      await writer.query(increment, [organizationId, key, 1]);
      const pending = reader.query(
        `SELECT public.check_plan_entitlement_v1($1, $2, 1, '2026-01-02 00:00:00+00') AS decision`,
        [organizationId, key],
      );
      const blocked = await waitsForWriter(writer, reader, pending);
      await writer.query("COMMIT");
      const result = await pending;
      expect(blocked).toBe(true);
      expect(result.rows[0].decision).toMatchObject({
        allowed: false,
        period: "month",
        used: 1,
        limit: 1,
      });
    } finally {
      try {
        await writer.query("ROLLBACK");
        await reader.query("ROLLBACK");
      } finally {
        writer.release();
        reader.release();
      }
    }
  });
});
