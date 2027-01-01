const fs = require("node:fs");
const path = require("node:path");

const read = (file) =>
  fs.readFileSync(path.resolve(__dirname, "../../../supabase", file), "utf8");
const migration = read(
  "migrations/20261230123011_saas_payment_adapters_dunning_v1.sql",
);
const webhook = read("functions/saas-payment-webhook/index.ts");

describe("BILL-07 payment adapter migration contracts", () => {
  test.each([
    "v_provider_session_id TEXT;",
    "RETURNING id, provider_session_id INTO v_id, v_provider_session_id;",
    "ON CONFLICT (organization_id, idempotency_key) DO NOTHING",
    "IF v_org IS NULL OR v_key = '' OR length(v_key) > 200 OR v_provider = '' THEN",
    "payment_idempotency_conflict",
    "v_payload_event_id TEXT",
    "v_supplied_event_id <> v_payload_event_id",
    "COALESCE(p_payload->>'checkout_token', '') = ''",
    "WHERE invoice_id = v_invoice.id AND status = 'reported' AND reviewed_at IS NULL",
    "FOR UPDATE;",
    "SET kind = v_provider, status = 'confirmed', amount = v_amount, currency = v_currency,",
    "reviewed_at = now(), updated_at = now()",
    "IF FOUND THEN",
    "INSERT INTO public.saas_payments (invoice_id, organization_id, kind, status, amount, currency, reference, reviewed_at)",
    "UPDATE public.saas_payment_reconciliation\n      SET payment_id = v_payment_id",
    "RETURNING id INTO v_reconciliation_id;",
    "WHERE id = v_reconciliation_id;",
    "CREATE OR REPLACE FUNCTION api.saas_payment_checkout_v1(",
    "REVOKE ALL ON FUNCTION api.saas_payment_checkout_v1(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;",
    "GRANT EXECUTE ON FUNCTION api.saas_payment_checkout_v1(UUID, TEXT, TEXT) TO authenticated;",
    "cron.schedule('saas_payment_dunning_hourly', '6 * * * *', 'SELECT public.saas_payment_dunning_tick_v1()')",
  ])("preserves %s", (fragment) => expect(migration).toContain(fragment));

  test("binds identity to the signed payload and preserves tenant checkout", () => {
    expect(migration).not.toContain("v_key TEXT := left(");
    expect(webhook).toContain("const payloadEventId =");
    expect(webhook).toContain("eventHeader && eventHeader !== payloadEventId");
    expect(webhook).toContain("p_event_id: payloadEventId");
    expect(webhook).not.toContain("eventHeader ||");
    expect(read("tests/pgtap/045a_definer_execute_allowlist.sql")).toContain(
      "api.saas_payment_checkout_v1(uuid,text,text)",
    );
  });
});
