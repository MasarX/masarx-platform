import { expect, test } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { getPortalBasePath } from "./utils/base-paths";
import { hasCapability, resolveCapabilitySet } from "./utils/capabilities";
import { getSupabaseAnonKey, getSupabaseDbSchema, getSupabaseUrl } from "./utils/env";
import { provisionGeneratedIdentity } from "./utils/generated-identity";
import { gotoEnsuringSignedIn } from "./utils/session";

for (const resource of ["recipients", "shipments"]) {
  test(`client scope without write access cannot import ${resource}`, { tag: "@nightly-phases" }, async ({ page }) => {
    const user = await test.step("Provision generated client", () =>
      provisionGeneratedIdentity("client_admin", { label: "portal-resource-import" }),
    );

    await test.step("Verify server read and write capabilities", async () => {
      const supabase = createClient(getSupabaseUrl(), getSupabaseAnonKey(), {
        auth: { persistSession: false, autoRefreshToken: false },
        db: { schema: getSupabaseDbSchema() },
      });
      const { error: signInError } = await supabase.auth.signInWithPassword({
        email: user.email,
        password: user.password,
      });
      expect(signInError && (signInError.code ?? "unclassified"), "Generated client password grant").toBeNull();

      const { data, error } = await supabase.rpc("ui_me_v1");
      expect(error && (error.code || "unclassified"), "Generated client ui_me_v1").toBeNull();
      expect(data?.access_scope?.scope_type).toBe(user.scope_type);
      const capabilities = resolveCapabilitySet(data?.capabilities);
      expect(hasCapability(capabilities, `${resource}.read`), `${resource}.read`).toBe(true);
      expect(hasCapability(capabilities, `${resource}.write`), `${resource}.write`).toBe(false);
    });

    await test.step("Sign in to the Portal", () => gotoEnsuringSignedIn({
      page,
      url: `${getPortalBasePath()}/resources/${resource}`,
      authTestId: "portal-auth-required",
      email: user.email,
      password: user.password,
    }));

    await test.step("Check landed resource state", async () => {
      const state = page.getByTestId(/^portal-resource-(ready|blocked|error)$/).filter({ visible: true });
      await expect(state).toBeVisible();
      const stateId = await state.getAttribute("data-testid");
      expect(stateId, `Portal ${resource} landed at ${stateId}`).toBe("portal-resource-ready");
      await expect(page.getByTestId("portal-resource-table")).toHaveAttribute("data-state", /^(ready|empty)$/);
    });

    await test.step("Check there is no way into an import", async () => {
      await expect(page.getByRole("main").locator('a[href*="/imports"]')).toHaveCount(0);
      for (const role of ["button", "link"] as const) {
        await expect(page.getByRole("main").getByRole(role, { name: /^(Import|Upload|استيراد|رفع)/, includeHidden: true })).toHaveCount(0);
      }
    });
  });
}
