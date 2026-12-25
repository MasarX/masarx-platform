import { expect, test } from "@playwright/test";
import { loadDemoContext } from "./utils/demo-accounts";
import { getPortalBasePath } from "./utils/base-paths";
import { isStrictE2EEnv } from "./utils/env";
import { ensureSignedIn } from "./utils/session";

const demoContext = loadDemoContext();
const strict = isStrictE2EEnv();

test.describe("portal workflow bindings", () => {
  test.skip(
    !demoContext.available && !strict,
    demoContext.reason ?? "Demo accounts missing.",
  );

  test("bindings workspace renders resolved scope and opens a workflow", async ({
    page,
  }, testInfo) => {
    test.slow();
    if (!demoContext.available) {
      throw new Error(demoContext.reason ?? "Demo accounts missing for strict E2E.");
    }

    const reviewer =
      demoContext.users.find((user) => user.email === "sipkxyzyxvgvtksowrxwjgpn@example.invalid") ??
      demoContext.users.find((user) => user.scope_type === "tenant") ??
      null;
    if (!reviewer) {
      throw new Error("No tenant-scoped reviewer demo user available.");
    }

    const basePath = getPortalBasePath();

    await ensureSignedIn({
      page,
      basePath,
      authTestId: "portal-auth-required",
      email: reviewer.email,
      password: demoContext.password ?? "",
      scopeType: reviewer.scope_type ?? null,
    });

    await page.goto(`${basePath}/workflows/bindings`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });

    await expect(
      page.locator('[data-testid="portal-workflow-bindings-scope-summary"]').first(),
    ).toBeVisible();
    await expect(
      page.locator('[data-testid="portal-workflow-bindings-scope-summary"]').first(),
    ).not.toContainText(/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i);
    await expect(
      page.locator('[data-testid="portal-workflow-bindings-bindings-table"]').first(),
    ).toBeVisible();

    await expect(
      page.locator('[data-testid="portal-workflow-bindings-bindings-table"] tbody').first(),
    ).toContainText(/Recipient changes a shipment|تغيير المستلم للشحنة/);
    await expect(
      page.locator('[data-testid="portal-workflow-bindings-bindings-table"] tbody').first(),
    ).toContainText(/New organization signs up|تسجيل مؤسسة جديدة/);
    await expect(
      page.locator('[data-testid="portal-workflow-bindings-bindings-table"] tbody').first(),
    ).toContainText(/New sales lead|عميل محتمل جديد/);

    await page.screenshot({
      path: testInfo.outputPath("portal-workflow-bindings.png"),
      fullPage: true,
    });

    await page
      .locator('[data-testid="portal-workflow-bindings-bindings-table"] tbody button')
      .first()
      .click();
    const studioLink = page.getByRole("link", { name: /^(Open workflow|فتح مسار العمل)$/ }).first();
    await expect(studioLink).toBeVisible();
    await Promise.all([
      page.waitForURL(/\/workflows\/templates\//, { timeout: 60_000 }),
      studioLink.click(),
    ]);
  });
});
