const fs = require("node:fs");
const path = require("node:path");

const migration = fs.readFileSync(
  path.resolve(
    __dirname,
    "../../../supabase/migrations/20261230120001_saas_payment_adapters_dunning_v1.sql",
  ),
  "utf8",
);
const edgeAdapter = fs.readFileSync(
  path.resolve(
    __dirname,
    "../../../supabase/functions/_shared/payment-adapter.ts",
  ),
  "utf8",
);
const webhook = fs.readFileSync(
  path.resolve(
    __dirname,
    "../../../supabase/functions/saas-payment-webhook/index.ts",
  ),
  "utf8",
);
const definerAllowlist = fs.readFileSync(
  path.resolve(
    __dirname,
    "../../../supabase/tests/pgtap/045a_definer_execute_allowlist.sql",
  ),
  "utf8",
);

describe("BILL-07 payment adapter migration contracts", () => {
  test("declares the checkout RETURNING target and makes replay insertion conflict-safe", () => {
    expect(migration).toContain("v_provider_session_id TEXT;");
    expect(migration).toContain(
      "RETURNING id, provider_session_id INTO v_id, v_provider_session_id;",
    );
    expect(migration).toContain(
      "ON CONFLICT (organization_id, idempotency_key) DO NOTHING",
    );
    expect(migration).toContain(
      "IF v_org IS NULL OR v_key = '' OR length(v_key) > 200 OR v_provider = '' THEN",
    );
    expect(migration).not.toContain(
      "v_key TEXT := left(btrim(COALESCE(p_idempotency_key, '')), 200);",
    );
    expect(migration).toContain("payment_idempotency_conflict");
  });

  test("binds event identity to the signed payload and requires checkout-token verification", () => {
    expect(migration).toContain("v_payload_event_id TEXT");
    expect(migration).toContain("v_supplied_event_id <> v_payload_event_id");
    expect(migration).toContain(
      "COALESCE(p_payload->>'checkout_token', '') = ''",
    );
    expect(webhook).toContain('from "./_shared/payment-adapter.ts";');
    expect(webhook).not.toContain("packages/billing/payment-adapter");
    expect(edgeAdapter).toContain(
      "export async function verifyWebhookSignature(",
    );
    expect(webhook).toContain("const payloadEventId =");
    expect(webhook).toContain("eventHeader && eventHeader !== payloadEventId");
    expect(webhook).toContain("p_event_id: payloadEventId");
    expect(webhook).not.toContain("eventHeader ||");
  });

  test("promotes an existing reported payment before inserting a new confirmed row", () => {
    expect(migration).toContain(
      "WHERE invoice_id = v_invoice.id AND status = 'reported' AND reviewed_at IS NULL",
    );
    expect(migration).toContain("FOR UPDATE;");
    expect(migration).toContain(
      "SET kind = v_provider, status = 'confirmed', amount = v_amount, currency = v_currency,",
    );
    expect(migration).toContain("reviewed_at = now(), updated_at = now()");
    expect(migration).toContain("IF FOUND THEN");
    expect(migration).toContain(
      "INSERT INTO public.saas_payments (invoice_id, organization_id, kind, status, amount, currency, reference)",
    );
  });

  test("links matched reconciliation to the payment created in the same transaction", () => {
    expect(migration).toContain(
      "UPDATE public.saas_payment_reconciliation\n      SET payment_id = v_payment_id",
    );
    expect(migration).toContain("RETURNING id INTO v_reconciliation_id;");
    expect(migration).toContain("WHERE id = v_reconciliation_id;");
  });

  test("keeps the authenticated SECURITY DEFINER entry in the 045a allowlist", () => {
    expect(migration).toContain(
      "CREATE OR REPLACE FUNCTION api.saas_payment_checkout_v1(",
    );
    expect(migration).toContain(
      "REVOKE ALL ON FUNCTION api.saas_payment_checkout_v1(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;",
    );
    expect(migration).toContain(
      "GRANT EXECUTE ON FUNCTION api.saas_payment_checkout_v1(UUID, TEXT, TEXT) TO authenticated;",
    );
    expect(definerAllowlist).toContain(
      "api.saas_payment_checkout_v1(uuid,text,text)",
    );
  });
});
