import { test, expect } from "@playwright/test";
import { getPortalBasePath } from "./utils/base-paths";
import { assertNoAppErrorReload } from "./utils/error-guards";
import { assertNavigationPerformance } from "./utils/performance";

test.describe("portal help flow", () => {
  test("portal help loads without sign-in", async ({ page }) => {
    const portalBasePath = getPortalBasePath();
    await page.goto(`${portalBasePath}/help`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });
    await assertNoAppErrorReload(page);
    await expect(page.locator('[data-testid="portal-help-ready"]')).toBeVisible();
    await expect(page.locator('[data-testid="portal-auth-required"]')).toHaveCount(0);
    const answers = page.getByTestId("portal-help-answers").locator("details");
    await expect(answers.first()).toBeVisible();
    // Someone signed out reads how to get in first, then how to find a shipment.
    const whereIsIt = answers.nth(1);
    await whereIsIt.locator("summary").click();
    await expect(whereIsIt.getByRole("link")).toHaveAttribute("href", `${portalBasePath === "/" ? "" : portalBasePath}/tracking`);
    // Open requests need a signed-in person.
    await expect(page.getByTestId("portal-help-open-requests")).toHaveCount(0);
    await assertNavigationPerformance(page);
  });
});
