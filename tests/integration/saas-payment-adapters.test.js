const { requireEnv } = require("../utils/test-env");
const { pool, createOrganization, createUser, setAuthContext, cleanupAutoOnboardingArtifacts } = require("./helpers/tenant-utils");
const describeIfDb = requireEnv(["DATABASE_URL"], "BILL-07 payment adapter integration") ? describe.skip : describe;

describeIfDb("BILL-07 payment adapter integration", () => {
  let client;
  afterAll(async () => pool?.end());
  beforeEach(async () => {
    client = await pool.connect();
    await client.query("BEGIN; SET LOCAL ROLE service_role");
  });
  afterEach(async () => {
    await client.query("ROLLBACK");
    client.release();
  });

  test("resolves the enabled synthetic adapter without exposing a secret", async () => {
    const { rows } = await client.query("SELECT public.saas_payment_adapter_config_v1('synthetic') AS config");
    expect(rows[0].config).toMatchObject({
      provider_key: "synthetic", adapter_kind: "synthetic", webhook_secret_env: "SAAS_PAYMENT_WEBHOOK_SECRET_SYNTHETIC",
    });
    expect(rows[0].config).not.toHaveProperty("secret");
  });

  test("deduplicates a signed-event ledger key after a rejected session lookup", async () => {
    const payload = {
      event_id: "integration-bill-07-replay", type: "payment.succeeded",
      checkout_session_id: "00000000-0000-0000-0000-000000000007",
      amount: "1.00", currency: "SAR", provider_reference: "synthetic-ref-7",
    };
    const ingest = () => client.query("SELECT public.saas_payment_ingest_webhook_v1('synthetic', $1, $2::jsonb) AS result",
      [payload.event_id, payload]);
    const rejection = { accepted: false, code: "checkout_session_not_found" };
    expect((await ingest()).rows[0].result).toMatchObject(rejection);
    expect((await ingest()).rows[0].result).toMatchObject({ ...rejection, replayed: true });
    await client.query("RESET ROLE");
    const ledger = await client.query(
      "SELECT id FROM public.saas_payment_event_ledger WHERE provider_key = 'synthetic' AND event_id = $1", [payload.event_id]);
    expect(ledger.rowCount).toBe(1);
  });

  test.each([["different", 1], ["same", 0]])("concurrent checkout with the same key and %s invoice", async (_, index) => {
    await client.query("RESET ROLE");
    const { id: org } = await createOrganization(client, "Concurrent billing");
    const actor = await createUser(client, org, `billing-${org}@example.test`, { provisionRbac: false });
    const { rows: invoices } = await client.query(
      `SELECT saas_issue_invoice_v1($1, v.id, 'subscription', 100, now(), now() + interval '1 month', now()) AS id
       FROM saas_plan_versions v JOIN saas_plans p ON p.id = v.plan_id CROSS JOIN generate_series(1,2)
       WHERE p.plan_key = 'starter' AND v.version = 1`, [org]);
    const other = await pool.connect();
    const checkout = (db, invoice) => db.query(
      `SELECT s->>'id' AS id, s ? 'checkout_token' AS issued, s->>'replayed' AS replayed
       FROM api.saas_payment_checkout_v1($1, 'synthetic', 'same-key') s`, [invoice.id]);
    try {
      await client.query("COMMIT; BEGIN");
      await other.query("BEGIN");
      const { rows: [{ pid }] } = await other.query("SELECT pg_backend_pid() AS pid");
      await Promise.all([setAuthContext(client, actor), setAuthContext(other, actor)]);
      const winner = (await checkout(client, invoices[0])).rows[0];
      expect(winner.issued).toBe(true);
      const contender = checkout(other, invoices[index]).catch(error => error);
      // The same invoice waits on its row, a different one on the unique key.
      const deadline = performance.now() + 5000;
      for (;;) {
        const { rows } = await client.query("SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked", [pid]);
        if (rows[0].blocked) break;
        if (performance.now() >= deadline) throw new Error("Expected a blocked checkout");
      }
      await client.query("COMMIT; BEGIN");
      const conflict = { code: "23505", message: "payment_idempotency_conflict" };
      const replay = [{ ...winner, issued: false, replayed: "true" }];
      if (index === 1) expect(await contender).toMatchObject(conflict);
      else expect((await contender).rows).toEqual(replay);
      await other.query("ROLLBACK"); // Release the replay's invoice lock before the sequential retry.
      const sessions = await client.query("SELECT id, invoice_id FROM saas_payment_checkout_sessions WHERE organization_id = $1", [org]);
      expect(sessions.rows).toEqual([{ id: winner.id, invoice_id: invoices[0].id }]);
      await setAuthContext(client, actor);
      expect((await checkout(client, invoices[0])).rows).toEqual(replay);
      await expect(checkout(client, invoices[1])).rejects.toMatchObject(conflict);
    } finally {
      await client.query("ROLLBACK");
      other.release(true);
      await client.query("BEGIN");
      await cleanupAutoOnboardingArtifacts(client, org);
      for (const table of ["settings", "settings_versions"])
        await client.query(`DELETE FROM public.${table} WHERE scope_type = 'tenant' AND scope_id = $1`, [org]);
      for (const table of ["saas_payment_checkout_sessions", "saas_invoices", "domain_events", "decision_log", "users"])
        await client.query(`DELETE FROM public.${table} WHERE organization_id = $1`, [org]);
      await client.query("DELETE FROM public.organizations WHERE id = $1", [org]);
      await client.query("COMMIT");
    }
  });
});
