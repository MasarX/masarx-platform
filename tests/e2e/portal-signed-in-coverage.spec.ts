import { expect, test } from "@playwright/test";
import { captureRouteEvidence, readServedAppSha, waitForDialogClose } from "./utils/evidence";
import { strictPortalSenderSignIn } from "./utils/strict-console-sign-in";

test.use({ trace: "off", screenshot: "off", video: "off" });

const route = "/resources/shipments";

for (const state of ["rows", "other-rows", "empty"] as const) {
  test(`Portal sender sees the loaded shipment list (${state})`, async ({ context }) => {
    const servedSha = readServedAppSha("portal");
    const { page, scopeId, reference, excludedReference } = await strictPortalSenderSignIn(context, state);
    const accountMenu = page.getByTestId("portal-app-shell-account-menu");
    const assertSenderScope = async () => {
      const trigger = page.getByTestId("ui-context-strip-details-trigger");
      const details = page.getByTestId("ui-context-strip-details-modal");
      const valueFor = (label: string) => details.locator("dl > div").filter({
        has: page.locator("dt").and(page.getByText(label, { exact: true })),
      }).locator("dd");

      await page.getByTestId("portal-app-shell-account-open").click();
      await trigger.click();
      await expect(details).toBeVisible();
      await expect(valueFor("Scope type")).toHaveText("sender");
      expect((await valueFor("Scope id").getAttribute("title")) === scopeId).toBe(true);
      await details.getByRole("button", { name: "Close", exact: true }).click();
      await waitForDialogClose(details, trigger);
      await page.keyboard.press("Escape");
      await expect(accountMenu).toHaveCount(0);
    };
    const ready = page.getByRole("main").getByTestId("portal-resource-ready");
    const references = ready.locator('[data-column-key="tracking_number"]');
    const content = reference
      ? references.getByText(reference, { exact: true })
      : ready.getByRole("status").getByText("No records returned for this resource.", { exact: true });

    try {
      await assertSenderScope();
      const target = new URL(route, page.url()).href;
      await page.goto(target, { waitUntil: "domcontentloaded" });
      await expect(page).toHaveURL(target);
      await assertSenderScope();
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
