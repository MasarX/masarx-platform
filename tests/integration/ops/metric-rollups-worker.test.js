const { Pool } = require("pg");
const { loadEnv } = require("../../../scripts/utils/load-env");

loadEnv();

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ||
    [
      "postgresql:",
      "//",
      "postgres:",
      "postgres",
      "@localhost:",
      "54322",
      "/postgres",
    ].join(""),
});

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;

describeIfDb("Track 5 metric rollups database contract", () => {
  let client;

  beforeAll(async () => {
    client = await pool.connect();
  });

  afterAll(async () => {
    client.release();
    await pool.end();
  });

  test("exposes the worker, owner RPC, and all row-driven metric definitions", async () => {
    const { rows } = await client.query(`
      SELECT
        to_regprocedure('public.run_ops_metric_rollup_worker_v1()')::text AS worker,
        to_regprocedure('api.get_ops_metric_owner_rollups_v1(text,uuid,integer)')::text AS owner_rpc,
        (SELECT count(*)::integer FROM public.ops_metric_rollup_config WHERE organization_id IS NULL) AS metric_count,
        (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.ops_metric_rollups'::regclass) AS rollups_rls
    `);
    expect(rows).toEqual([
      {
        worker: "run_ops_metric_rollup_worker_v1()",
        owner_rpc: "get_ops_metric_owner_rollups_v1(text,uuid,integer)",
        metric_count: 10,
        rollups_rls: true,
      },
    ]);
  });
});
