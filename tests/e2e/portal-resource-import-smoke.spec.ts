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

    let mayCreate = false;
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
      mayCreate = hasCapability(capabilities, `${resource}.create`);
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

    await test.step("Check the way into an import", async () => {
      const main = page.getByRole("main");
      // Whoever may create shipments may also upload a file of them; nothing else can be imported without write access.
      const mayUpload = resource === "shipments" && mayCreate;
      await expect(main.locator('a[href*="/imports"]')).toHaveCount(mayUpload ? 1 : 0);
      await expect(main.getByTestId("portal-resource-import")).toHaveCount(0);
      await expect(main.getByRole("button", { name: /^(Import|استيراد)$/, includeHidden: true })).toHaveCount(0);
    });
  });
}
