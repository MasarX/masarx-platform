const { Pool } = require("pg");
const { loadEnv } = require("../../../scripts/utils/load-env");

loadEnv();

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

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
        to_regprocedure('public.run_ops_metric_rollup_worker_v1()') IS NOT NULL AS worker,
        to_regprocedure('api.get_ops_metric_owner_rollups_v1(text,uuid,integer)') IS NOT NULL AS owner_rpc,
        (SELECT count(*)::integer FROM public.ops_metric_rollup_config WHERE organization_id IS NULL) AS metric_count,
        (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.ops_metric_rollups'::regclass) AS rollups_rls
    `);
    expect(rows).toEqual([
      {
        worker: true,
        owner_rpc: true,
        metric_count: 10,
        rollups_rls: true,
      },
    ]);
  });
});
