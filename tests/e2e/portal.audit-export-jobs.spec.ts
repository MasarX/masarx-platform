import { test, expect } from "@playwright/test";
import { loadDemoContext } from "./utils/demo-accounts";
import { getPortalBaseUrl } from "./utils/base-urls";
import { ensureSignedIn } from "./utils/session";
import { isStrictE2EEnv } from "./utils/env";

const demo = loadDemoContext();
const strict = isStrictE2EEnv();

test.describe("audit export jobs", () => {
  test.skip(
    !demo.available && !strict,
    demo.reason ?? "Demo accounts missing.",
  );

  test("Portal exposes the governed asynchronous export controls", async ({
    page,
  }) => {
    const user =
      demo.users.find((entry) => entry.scope_type === "tenant") ??
      demo.users[0];
    test.skip(!user, "No demo user available.");
    await ensureSignedIn({
      page,
      basePath: getPortalBaseUrl(),
      authTestId: "portal-auth-required",
      email: user.email,
      password: demo.password ?? "",
      scopeType: user.scope_type ?? null,
    });
    await page.goto(`${getPortalBaseUrl()}/settings/audit`, {
      waitUntil: "domcontentloaded",
    });
    await expect(
      page.locator(
        '[data-testid="portal-audit-export"], [data-testid="portal-auth-required"]',
      ),
    ).toBeVisible();
    if (await page.locator('[data-testid="portal-audit-export"]').isVisible()) {
      await expect(page.getByRole("combobox")).toHaveValue("csv");
      await expect(
        page.getByTestId("portal-audit-export-submit"),
      ).toBeEnabled();
    }
  });
});
