import { createHmac } from "node:crypto";
import { expect, test } from "@playwright/test";
import { seedBrowserAuthSession } from "./utils/browser-auth";
import { provisionGeneratedIdentity } from "./utils/generated-identity";
import { requireLoopbackTestUrl } from "./utils/loopback";
import { createAuthedSupabaseClient } from "./utils/supabase";

test.use({ trace: "off", screenshot: "off", video: "off" });

// RFC 6238 with the disposable Auth server's six-digit, 30-second profile.
function authenticator(secret: string) {
  const bits = Array.from(secret, c => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from(bits.match(/[01]{8}/g)!.map(byte => parseInt(byte, 2)));
  return (step = 0) => {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + step));
    const mac = createHmac("sha1", key).update(counter).digest();
    return String((mac.readUInt32BE(mac[19]! & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
  };
}

test("Console blocks the dashboard until the tenant's authenticator challenge succeeds", async ({ page, baseURL }) => {
  const label = "console-mfa";
  const surfaceOrigin = requireLoopbackTestUrl(baseURL ?? "", label, ["http:"]).origin;
  const user = await provisionGeneratedIdentity("ops_admin", { label,
    seed: async (pool, identity) => {
      await pool.query("INSERT INTO public.mfa_requirement_policies (organization_id, required_aal) VALUES ($1, 2)", [identity.organizationId]);
      const { auth } = await createAuthedSupabaseClient({ ...identity, label });
      const { data, error } = await auth.mfa.enroll({ factorType: "totp" });
      if (error) throw new Error("Disposable Auth TOTP enrollment failed");
      const totp = authenticator(data.totp.secret);
      const result = await auth.mfa.challengeAndVerify({ factorId: data.id, code: totp() });
      if (result.error) throw new Error("Disposable Auth TOTP activation failed");
      return { totp };
    },
  });
  await seedBrowserAuthSession({ page, surfaceOrigin, ...user, label });
  const dashboard = page.getByTestId("console-dashboard-ready");
  const challenge = page.getByTestId("auth-mfa");
  async function requireChallenge() {
    await page.goto("/");
    await expect(challenge.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(dashboard).toHaveCount(0);
    await challenge.getByRole("button", { name: "Continue" }).click();
  }
  await requireChallenge();
  const input = challenge.getByLabel("Six-digit authenticator code");
  const verify = challenge.getByRole("button", { name: "Verify" });
  await expect(verify).toBeEnabled();
  await expect(input).toHaveAttribute("inputmode", "numeric");
  // Exclude adjacent codes accepted for clock skew, including a rollover during submission.
  const valid = new Set([-1, 0, 1, 2].map(user.totp));
  const invalid = Array.from({ length: 5 }, (_, i) => String(i).padStart(6, "0")).find(code => !valid.has(code))!;
  await input.fill(invalid);
  const rejected = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/verify"));
  await verify.click();
  expect((await rejected).status()).toBe(422);
  await expect(challenge.getByRole("alert")).toContainText("Verification failed");
  await requireChallenge();
  await expect(input).toBeEditable();
  await input.fill(user.totp()).catch(() => { throw new Error("Could not enter the generated authenticator code"); });
  await verify.click();
  await expect(dashboard).toBeVisible();
  await expect(challenge).toHaveCount(0);
});
