import enBilling from "../../apps/portal/messages/areas/en/billing.json";
import arBilling from "../../apps/portal/messages/areas/ar/billing.json";
import { expect, test } from "@playwright/test";
import { loadDemoContext } from "./utils/demo-accounts";
import { expectSignedIn, signInWithPassword } from "./utils/auth";
import { getPortalBasePath } from "./utils/base-paths";
import { isStrictE2EEnv } from "./utils/env";
import { assertNavigationMatches, fetchUserContext } from "./utils/role-matrix";

const demoContext = loadDemoContext();
const strict = isStrictE2EEnv();

function enforceDemoContext(scopeLabel: string, users: Array<{ email: string }>) {
  if (!demoContext.available) {
    if (strict) {
      throw new Error(`Demo accounts missing for ${scopeLabel}: ${demoContext.reason}`);
    }
    return;
  }
  if (users.length === 0 && strict) {
    throw new Error(`No demo users available for ${scopeLabel}.`);
  }
}

test.describe("portal role matrix navigation", () => {
  test.skip(!demoContext.available && !strict, demoContext.reason ?? "Demo accounts missing.");

  const portalUsers = demoContext.users.filter((user) =>
    ["client", "sender"].includes(user.scope_type ?? "")
  );

  test.beforeAll(() => enforceDemoContext("portal", portalUsers));

  test("a direct billing visit keeps plan and payment details private from client roles", async ({ page }) => {
    const user = portalUsers[0];
    if (!user) throw new Error("A client or sender fixture is required.");
    const base = getPortalBasePath();
    await page.goto(base || "/");
    if (await page.getByTestId("portal-auth-required").isVisible()) {
      await signInWithPassword(page, user.email, demoContext.password || "");
    }
    await expectSignedIn(page, user.email, user.scope_type);
    await page.goto(`${base}/billing`);
    const main = page.getByTestId("portal-app-shell-content");
    const copy = await page.locator("html").getAttribute("dir") === "rtl" ? arBilling : enBilling;
    await expect(main).toContainText(copy.denied);
    await expect(main).toContainText(copy.contact);
    await expect(main.getByRole("link", { name: copy.manage })).toHaveCount(0);
    await expect(main.getByText(copy.usage)).toHaveCount(0);
  });

  for (const user of portalUsers) {
    test(`portal navigation matches policy for ${user.email}`, async ({ page }) => {
      const portalBasePath = getPortalBasePath();
      const context = await fetchUserContext({
        app: "portal",
        email: user.email,
        password: demoContext.password ?? "",
      });
      const sections = Array.isArray(context.navigation.sections)
        ? context.navigation.sections
        : [];
      if (sections.length === 0) {
        if (strict) {
          throw new Error(`No portal navigation sections for ${user.email}.`);
        }
        test.skip(true, "No navigation sections returned.");
      }

      await page.goto(portalBasePath || "/");
      const authGate = page.locator('[data-testid="portal-auth-required"]');
      if (await authGate.isVisible()) {
        await signInWithPassword(page, user.email, demoContext.password || "");
      }
      await expectSignedIn(page, user.email, user.scope_type);
      await assertNavigationMatches({
        page,
        basePath: portalBasePath,
        sections,
        readRegistry: context.readRegistry,
        capabilities: context.me?.capabilities ?? null,
        scopeType: context.me?.access_scope?.scope_type ?? null,
        scopeId: context.me?.access_scope?.scope_id ?? null,
        organizationId: context.me?.org?.id ?? null,
        hidesBlocked: true,
        ownPages: { [`${portalBasePath}/resources/labels`]: `${portalBasePath}/labels` },
        homePath: user.user_type === "sender_user" ? `${portalBasePath}/overview` : undefined,
      });
    });
  }
});
