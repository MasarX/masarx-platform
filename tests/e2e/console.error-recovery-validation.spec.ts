import { expect, test } from "@playwright/test";
import { getConsoleBasePath } from "./utils/base-paths";
import { assertNoAppErrorReload } from "./utils/error-guards";
import { provisionGeneratedIdentity } from "./utils/generated-identity";
import { captureRuntimeErrors, expectNoRuntimeErrors } from "./utils/runtime-errors";
import { gotoEnsuringSignedIn } from "./utils/session";

test("Console manual shipment intake stays usable after empty submission", async ({ page }) => {
  const user = await provisionGeneratedIdentity("ops_admin", { label: "error-recovery-validation" });
  const prefix = "console-shipment-manual-create";
  const capture = captureRuntimeErrors(page);
  try {
    await gotoEnsuringSignedIn({
      page,
      url: `${getConsoleBasePath()}/resources/shipments/new`,
      authTestId: "console-auth-required",
      email: user.email,
      password: user.password,
    });
    await expect(page.getByTestId(`${prefix}-ready`)).toBeVisible();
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
