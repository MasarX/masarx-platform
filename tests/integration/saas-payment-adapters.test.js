const { Pool } = require("pg");
const { loadEnv } = require("../../scripts/utils/load-env");
const { requireEnv } = require("../utils/test-env");

loadEnv();
const missing = requireEnv(
  ["DATABASE_URL"],
  "BILL-07 payment adapter integration",
);
const describeIfDb = missing ? describe.skip : describe;

describeIfDb("BILL-07 payment adapter integration", () => {
  let pool;
  let client;

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    await pool.query("SELECT 1");
  });
  afterAll(async () => pool?.end());
  beforeEach(async () => {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE service_role");
  });
  afterEach(async () => {
    await client.query("ROLLBACK");
    client.release();
    client = null;
  });

  test("resolves the enabled synthetic adapter without exposing a secret", async () => {
    const { rows } = await client.query(
      `SELECT public.saas_payment_adapter_config_v1('synthetic') AS config`,
    );
    expect(rows[0].config).toMatchObject({
      provider_key: "synthetic",
      adapter_kind: "synthetic",
      webhook_secret_env: "SAAS_PAYMENT_WEBHOOK_SECRET_SYNTHETIC",
    });
    expect(rows[0].config).not.toHaveProperty("secret");
  });

  test("deduplicates a signed-event ledger key after a rejected session lookup", async () => {
    const payload = {
      event_id: "integration-bill-07-replay",
      type: "payment.succeeded",
      checkout_session_id: "00000000-0000-0000-0000-000000000007",
      amount: "1.00",
      currency: "SAR",
      provider_reference: "synthetic-ref-7",
    };
    const first = await client.query(
      `SELECT public.saas_payment_ingest_webhook_v1($1, $2, $3::jsonb) AS result`,
      ["synthetic", payload.event_id, JSON.stringify(payload)],
    );
    const second = await client.query(
      `SELECT public.saas_payment_ingest_webhook_v1($1, $2, $3::jsonb) AS result`,
      ["synthetic", payload.event_id, JSON.stringify(payload)],
    );
    expect(first.rows[0].result).toMatchObject({
      accepted: false,
      code: "checkout_session_not_found",
    });
    expect(second.rows[0].result).toMatchObject({
      accepted: false,
      replayed: true,
      code: "checkout_session_not_found",
    });
    await client.query("RESET ROLE");
    const ledger = await client.query(
      `SELECT count(*)::int AS count FROM public.saas_payment_event_ledger WHERE provider_key = 'synthetic' AND event_id = $1`,
      [payload.event_id],
    );
    expect(ledger.rows[0].count).toBe(1);
  });
});
