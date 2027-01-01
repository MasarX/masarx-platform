const fs = require("node:fs");
const path = require("node:path");

const resolve = file => path.resolve(__dirname, "../../..", file);
const read = file => fs.readFileSync(resolve(file), "utf8");
const adapterPath = "supabase/functions/_shared/payment-adapter.ts";
const name = "saas-payment-webhook";

describe("saas-payment-webhook Edge packaging boundary", () => {
  test("uses the canonical Edge-local adapter and keeps the provider logic single-sourced", () => {
    const webhook = read(`supabase/functions/${name}/index.ts`);
    const adapter = read(adapterPath);
    const packageAdapter = read("packages/billing/payment-adapter.ts");

    expect(webhook).toContain('from "./_shared/payment-adapter.ts";');
    expect(webhook).not.toContain("packages/billing/payment-adapter");
    expect(fs.existsSync(resolve(adapterPath))).toBe(true);
    expect(webhook).toContain("await verifyWebhookSignature(rawBody, signature, secret)");
    expect(adapter).toContain("export async function verifyWebhookSignature(");
    expect(adapter).toContain("export function boundedRetry(");
    expect(adapter).not.toContain("function nextDunningState(");
    expect(adapter).toContain("export function safePaymentErrorCode(");
    expect(packageAdapter).toContain('from "../../supabase/functions/_shared/payment-adapter";');
    expect(packageAdapter).not.toContain("function verifyWebhookSignature(");
  });

  test("keeps the signed provider callback internal and POST-only", () => {
    const registry = JSON.parse(read("config/edge/functions.json"));
    expect(registry.functions.find(entry => entry.name === name)).toEqual({
      name, auth_mode: "public_no_jwt", enabled: true, surface: "internal",
      route: {
        path: `/functions/v1/${name}`, methods: ["POST"], version: "v1",
        auth: "public_no_jwt", auth_scheme: "webhook", deprecated: false, sunset: null,
        description: expect.stringMatching(/signed payment provider/i),
      },
    });
  });
});
