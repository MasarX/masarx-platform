import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./utils/auth";
import { getConsoleBasePath } from "./utils/base-paths";
import { CONSOLE_SIGN_IN_REQUIRED, expectConsoleRouteState } from "./utils/console-route-state";
import { assertNoAppErrorReload } from "./utils/error-guards";
import { provisionGeneratedIdentity } from "./utils/generated-identity";
import { captureRuntimeErrors, expectNoRuntimeErrors } from "./utils/runtime-errors";

test("Console manual shipment intake stays usable after empty submission", async ({ page }) => {
  const user = await provisionGeneratedIdentity("ops_admin", { label: "error-recovery-validation" });
  const prefix = "console-shipment-manual-create";
  const route = `${getConsoleBasePath()}/resources/shipments/new`;
  const ready = `${prefix}-ready`;
  const otherStates = `${prefix}-error`;
  const navigation = { waitUntil: "domcontentloaded", timeout: 60_000 } as const;
  const capture = captureRuntimeErrors(page);
  try {
    await page.goto(route, navigation);
    const state = await expectConsoleRouteState(page, route, {
      expected: [ready, CONSOLE_SIGN_IN_REQUIRED],
      otherStates,
      timeout: 8_000,
    });
    if (state === CONSOLE_SIGN_IN_REQUIRED) {
      await signInWithPassword(page, user.email, user.password);
      await page.goto(route, navigation);
      await expectConsoleRouteState(page, route, { expected: ready, otherStates });
    }
    await expect(page.getByTestId(ready)).toBeVisible();
    const submit = page.getByTestId(`${prefix}-submit`);
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(page.getByTestId(`${prefix}-error`)).toBeVisible();
    await expect(page.getByTestId(`${prefix}-accepted`)).toHaveCount(0);
    await expect(submit).toBeEnabled();
    await assertNoAppErrorReload(page);
  } finally {
    capture.dispose();
  }
  await expectNoRuntimeErrors(capture, { label: "error-recovery-validation" });
});
