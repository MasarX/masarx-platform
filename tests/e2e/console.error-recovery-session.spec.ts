import { expect, test } from "@playwright/test";
import { getConsoleBasePath } from "./utils/base-paths";
import { assertNoAppErrorReload } from "./utils/error-guards";
import { provisionGeneratedIdentity } from "./utils/generated-identity";
import { discoverResourcePath } from "./utils/navigation";
import { captureRuntimeErrors, expectNoRuntimeErrors } from "./utils/runtime-errors";
import { gotoEnsuringSignedIn } from "./utils/session";
import { recordConsoleHydration } from "./utils/console-hydration-probe";

recordConsoleHydration();

test("Console restores access after session cookies are cleared", async ({ page }) => {
  const user = await provisionGeneratedIdentity("ops_admin", { label: "error-recovery-session" });
  const resourcePath = (await discoverResourcePath("console")) ?? "/resources/shipments";
  const url = `${getConsoleBasePath()}${resourcePath}`;
  const authTestId = "console-auth-required";
  const session = { page, url, authTestId, email: user.email, password: user.password };
  const ready = page.getByTestId("console-resource-ready");
  const capture = captureRuntimeErrors(page);
  try {
    await gotoEnsuringSignedIn(session);
    await expect(ready).toBeVisible();
    await page.context().clearCookies();
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId(authTestId)).toBeVisible();
    await gotoEnsuringSignedIn(session);
    await expect(ready).toBeVisible();
    await assertNoAppErrorReload(page);
  } finally {
    capture.dispose();
  }
  await expectNoRuntimeErrors(capture, { label: "error-recovery-session" });
});
