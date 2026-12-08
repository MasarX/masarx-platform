import { expect, test } from "@playwright/test";
import { getPortalBasePath } from "./utils/base-paths";
import { provisionGeneratedIdentity } from "./utils/generated-identity";
import { gotoEnsuringSignedIn } from "./utils/session";

for (const resource of ["recipients", "shipments"]) {
  test(`client scope without write access cannot import ${resource}`, async ({ page }) => {
    const user = await provisionGeneratedIdentity("client_admin", { label: "portal-resource-import" });

    await gotoEnsuringSignedIn({
      page,
      url: `${getPortalBasePath()}/resources/${resource}`,
      authTestId: "portal-auth-required",
      email: user.email,
      password: user.password,
    });

    await expect(page.getByTestId("portal-resource-ready")).toBeVisible();
    const buttons = page.getByRole("button", { name: /^(Import|استيراد)$/, includeHidden: true });
    await expect(buttons).toHaveCount(0);
  });
}
