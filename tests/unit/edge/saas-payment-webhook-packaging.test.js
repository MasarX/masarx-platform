const fs = require("node:fs");
const path = require("node:path");

const resolve = file => path.resolve(__dirname, "../../..", file);
const read = file => fs.readFileSync(resolve(file), "utf8");
const adapterPath = "supabase/functions/_shared/payment-adapter.ts";

describe("saas-payment-webhook Edge packaging boundary", () => {
  test("uses the canonical Edge-local adapter and keeps the provider logic single-sourced", () => {
    const webhook = read("supabase/functions/saas-payment-webhook/index.ts");
    const adapter = read(adapterPath);
    const packageAdapter = read("packages/billing/payment-adapter.ts");

    expect(webhook).toContain('from "./_shared/payment-adapter.ts";');
    expect(webhook).not.toContain("packages/billing/payment-adapter");
    expect(fs.existsSync(resolve(adapterPath))).toBe(true);
    expect(adapter).toContain("export async function verifyWebhookSignature(");
    expect(adapter).toContain("export function boundedRetry(");
    expect(adapter).not.toContain("function nextDunningState(");
    expect(adapter).toContain("export function safePaymentErrorCode(");
    expect(packageAdapter).toContain(
      'from "../../supabase/functions/_shared/payment-adapter";',
    );
    expect(packageAdapter).not.toContain("function verifyWebhookSignature(");
  });

  test("keeps the signed webhook function in the deploy inventory with a public route", () => {
    const registry = JSON.parse(read("config/edge/functions.json"));
    const entry = registry.functions.find(
      (candidate) => candidate.name === "saas-payment-webhook",
    );
    expect(entry).toEqual({
      name: "saas-payment-webhook",
      auth_mode: "public_no_jwt",
      enabled: true,
    });
  });
});
