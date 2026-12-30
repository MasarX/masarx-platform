const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "../../..");
const webhookPath = path.join(
  repoRoot,
  "supabase/functions/saas-payment-webhook/index.ts",
);
const adapterPath = path.join(
  repoRoot,
  "supabase/functions/_shared/payment-adapter.ts",
);
const packageAdapterPath = path.join(
  repoRoot,
  "packages/billing/payment-adapter.ts",
);
const registryPath = path.join(repoRoot, "config/edge/functions.json");

function read(file) {
  return fs.readFileSync(file, "utf8");
}

describe("saas-payment-webhook Edge packaging boundary", () => {
  test("uses the canonical Edge-local adapter and keeps the provider logic single-sourced", () => {
    const webhook = read(webhookPath);
    const adapter = read(adapterPath);
    const packageAdapter = read(packageAdapterPath);

    expect(webhook).toContain('from "./_shared/payment-adapter.ts";');
    expect(webhook).not.toContain("packages/billing/payment-adapter");
    expect(fs.existsSync(adapterPath)).toBe(true);
    expect(adapter).toContain("export async function verifyWebhookSignature(");
    expect(adapter).toContain("export function boundedRetry(");
    expect(adapter).toContain("export function nextDunningState(");
    expect(adapter).toContain("export function safePaymentErrorCode(");
    expect(packageAdapter).toContain(
      'from "../../supabase/functions/_shared/payment-adapter";',
    );
    expect(packageAdapter).not.toContain("function verifyWebhookSignature(");
  });

  test("keeps the signed webhook function in the deploy inventory with a public route", () => {
    const registry = JSON.parse(read(registryPath));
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
