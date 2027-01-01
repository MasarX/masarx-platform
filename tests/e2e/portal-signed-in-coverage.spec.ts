import { assertSenderScope, portalShipmentList } from "./utils/signed-in-browser";
import { expect, test } from "@playwright/test";
import { captureRouteEvidence, readServedAppSha } from "./utils/evidence";
import { strictPortalSenderSignIn } from "./utils/strict-console-sign-in";

test.use({ trace: "off", screenshot: "off", video: "off" });

const route = "/resources/shipments";

for (const state of ["rows", "other-rows", "empty"] as const) {
  test(`Portal sender sees the loaded shipment list (${state})`, async ({ context }) => {
    const servedSha = readServedAppSha("portal");
    const { page, scopeId, reference, excludedReference } = await strictPortalSenderSignIn(context, state);
    const ready = page.getByRole("main").getByTestId("portal-resource-ready");
    const { rows, content } = portalShipmentList(ready, reference);

    await assertSenderScope(page, scopeId);
    const target = new URL(route, page.url()).href;
    await page.goto(target, { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(target);
    await assertSenderScope(page, scopeId);
    await expect(ready).toBeVisible();
    await expect(content).toBeVisible();
    await expect(rows).toHaveCount(reference ? 1 : 0);
    if (excludedReference) {
      await expect(ready.getByText(excludedReference, { exact: true })).toHaveCount(0);
    }
    const blocker = page.getByTestId(/^(portal-(auth-required|context-unavailable|resource-(blocked|error))|route-(loading|error)-page)$/);
    await expect(blocker.filter({ visible: true })).toHaveCount(0);
    // This sender may create shipments, so both ways to add one are offered, and never the operator's import.
    await expect(ready.locator('a[href="/resources/shipments/new"]')).toBeVisible();
    await expect(ready.locator('a[href="/imports/new"]')).toBeVisible();
    await expect(page.getByRole("button", { name: /^(Import|استيراد)$/, includeHidden: true })).toHaveCount(0);

    if (state !== "other-rows") {
      await captureRouteEvidence(page, content, { role: "sender_user", route, ledgerState: state, servedSha });
    }
  });
}
