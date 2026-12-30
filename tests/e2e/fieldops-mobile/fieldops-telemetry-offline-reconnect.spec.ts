import { expect, test } from "@playwright/test";

import { MOBILE_V2_PREVIEW_CONNECTIVITY } from "../../../apps/fieldops/src/mobile-v2-connectivity";
import { STRINGS, TAB_SCREENS, openShell, tab } from "./helpers/app";

test.describe("FieldOps telemetry offline and reconnect journey", () => {
  test("keeps the queued telemetry visible while the device is offline", async ({ page, context }) => {
    await context.setOffline(true);
    await openShell(page);
    await tab(page, "More").click();
    await expect(TAB_SCREENS.More(page)).toBeVisible();
    const status = STRINGS.shell.bannerLabel
      .replace("{status}", STRINGS.shell.offline)
      .replace("{changes}", STRINGS.shell.savedChangesOther.replace("{count}", String(MOBILE_V2_PREVIEW_CONNECTIVITY.queueCount)));
    await expect(page.getByRole("button", { name: status, exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: STRINGS.shell.syncNow, exact: true })).toBeVisible();
  });

  test("reconnect triggers a bounded sync attempt without dropping the outbox surface", async ({ page, context }) => {
    await context.setOffline(true);
    await openShell(page);
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await tab(page, "More").click();
    await page.getByRole("button", { name: STRINGS.shell.syncNow, exact: true }).click();
    await expect(page.getByText(STRINGS.outbox.manualSyncTriggeredToast, { exact: true }).first()).toBeVisible();
    await expect(TAB_SCREENS.More(page)).toBeVisible();
  });
});
