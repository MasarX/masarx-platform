import { expect, test } from "@playwright/test";
import { captureRouteEvidence, readServedAppSha } from "./utils/evidence";
import { strictPortalSenderSignIn } from "./utils/strict-console-sign-in";

test.use({ trace: "off", screenshot: "off", video: "off" });

const route = "/resources/shipments";

for (const state of ["rows", "other-rows", "empty"] as const) {
  test(`Portal sender sees the loaded shipment list (${state})`, async ({ context }) => {
    const servedSha = readServedAppSha("portal");
    const { page, scopeId, reference, excludedReference } = await strictPortalSenderSignIn(context, state);
    const accountMenu = page.getByTestId("portal-app-shell-account-menu");
    const expectScope = async () => {
      await page.getByTestId("portal-app-shell-account-open").click();
      await expect(accountMenu.getByTestId("ui-context-strip-scope").getByText(`sender ${scopeId}`, { exact: true }))
        .toBeVisible();
      await page.keyboard.press("Escape");
      await expect(accountMenu).toHaveCount(0);
    };
    const ready = page.getByRole("main").getByTestId("portal-resource-ready");
    const references = ready.locator('[data-column-key="tracking_number"]');
    const content = reference
      ? references.getByText(reference, { exact: true })
      : ready.getByRole("status").getByText("No records returned for this resource.", { exact: true });

    try {
      await expectScope();
      const target = new URL(route, page.url()).href;
      await page.goto(target, { waitUntil: "domcontentloaded" });
      await expect(page).toHaveURL(target);
      await expectScope();
      await expect(ready).toBeVisible();
      await expect(content).toBeVisible();
      await expect(references).toHaveCount(reference ? 1 : 0);
      if (excludedReference) {
        await expect(references.getByText(excludedReference, { exact: true })).toHaveCount(0);
      }
      const blocker = page.getByTestId(/^(portal-(auth-required|context-unavailable|resource-(blocked|error))|route-(loading|error)-page)$/);
      await expect(blocker.filter({ visible: true })).toHaveCount(0);
      await expect(page.getByTestId("portal-resource-create-action")).toHaveCount(0);
      await expect(page.getByRole("button", { name: /^(Import|استيراد)$/, includeHidden: true })).toHaveCount(0);
    } catch {
      throw new Error("ROUTE_ASSERTION_FAILED/portal-shipments-" + state);
    }

    if (state !== "other-rows") {
      await captureRouteEvidence(page, content, { role: "sender_user", route, ledgerState: state, servedSha });
    }
  });
}
