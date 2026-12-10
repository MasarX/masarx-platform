import { expect, test } from "@playwright/test";
import { STRINGS, drawerLink, menuButton, openShell } from "./helpers/app";

test("FieldOps prevents adding a scan without a barcode", async ({ page }) => {
  await openShell(page);
  await menuButton(page).click();
  await drawerLink(page, "Scan").click();
  await expect(
    page.getByRole("heading").getByText(STRINGS.shell.screenTitles.loaderScan, { exact: true }),
  ).toBeVisible();

  const barcode = page.getByTestId("mobile-v2-loader-barcode-input");
  const add = page.getByTestId("mobile-v2-loader-add-barcode");
  await expect(barcode).toHaveValue("");
  await expect(add).toBeDisabled();
  await barcode.fill("   ");
  await expect(add, "A blank barcode must not be added").toBeDisabled();
  await barcode.fill("PCL-E2E-1");
  await expect(add, "A typed barcode can be added").toBeEnabled();
  await expect(page.getByRole("tablist")).toBeVisible();
});
