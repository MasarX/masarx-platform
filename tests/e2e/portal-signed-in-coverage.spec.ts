import { readFile } from "node:fs/promises";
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
    const assertSenderScope = async () => {
      const trigger = page.getByTestId("ui-context-strip-details-trigger");
      const details = page.getByTestId("ui-context-strip-details");

      await page.getByTestId("portal-app-shell-account-open").click();
      await trigger.click();
      await expect(details).toHaveAttribute("open", "");
      await expect(page.getByTestId("ui-context-strip-detail-scopeType")).toHaveText("sender");
      expect(await page.getByTestId("ui-context-strip-detail-scopeId").textContent()).toBe(scopeId);
      await trigger.click();
      await expect(details).not.toHaveAttribute("open");
      await page.keyboard.press("Escape");
      await expect(accountMenu).toHaveCount(0);
    };
    const ready = page.getByRole("main").getByTestId("portal-resource-ready");
    const list = ready.locator(`[data-testid="portal-resource-table"][data-state="${reference ? "ready" : "empty"}"]`);
    // One row per shipment: a table row on a wide screen, a link to the shipment on a phone.
    const rows = list.locator('tbody tr, a[href*="id="]');
    const content = reference
      ? rows.getByText(reference, { exact: true })
      : list.getByText("No shipments yet.", { exact: true });

    await assertSenderScope();
    const target = new URL(route, page.url()).href;
    await page.goto(target, { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(target);
    await assertSenderScope();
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

    if (state === "rows" && test.info().project.use.hasTouch !== true) {
      const [receipt, file] = await Promise.all([
        page.waitForResponse((response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.endsWith("/rpc/request_browser_export_v1")
        ),
        page.waitForEvent("download"),
        list.getByRole("button", { name: "Export", exact: true }).click(),
      ]);
      expect(receipt.request().postDataJSON()).toEqual({ p_kind: "table_visible_csv" });
      expect(await receipt.json()).toBe(true);
      expect(file.suggestedFilename()).toBe("shipments.csv");
      const csv = await readFile(await file.path(), "utf8");
      expect(Boolean(reference && csv.includes(reference))).toBe(true);
      expect(Boolean(excludedReference && csv.includes(excludedReference))).toBe(false);
      await file.delete();
    }

    if (state !== "other-rows") {
      await captureRouteEvidence(page, content, { role: "sender_user", route, ledgerState: state, servedSha });
    }
  });
}
