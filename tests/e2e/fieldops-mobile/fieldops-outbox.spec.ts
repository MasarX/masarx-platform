import { expect, test } from "@playwright/test";

import { MOBILE_V2_PREVIEW_CONNECTIVITY } from "../../../apps/fieldops/src/mobile-v2-connectivity";
import { MOBILE_V2_PREVIEW_MORE_OUTBOX } from "../../../apps/fieldops/src/fixtures/mobile-v2-more-fixtures";
import {
  STRINGS,
  TAB_SCREENS,
  expectNoConsoleErrors,
  openShell,
  tab,
} from "./helpers/app";

// Outbox flow on the V2 More screen: unsent count, reason and send now. The
// outbox is the offline-first backbone of FieldOps; a regression here
// silently breaks queued writes when connectivity recovers.

const more = STRINGS.more;
const entries = MOBILE_V2_PREVIEW_MORE_OUTBOX;

// The fixture holds more than two entries, so the plural form is fixed.
const toSend = more.outboxToSendOther.replace("{count}", String(entries.length));

function outboxHint(): string {
  const failed = entries.filter((entry) => entry.status === "failed").length;
  if (failed > 0) return (failed === 1 ? more.outboxFailedOne : more.outboxFailedOther).replace("{count}", String(failed));
  const sending = entries.some((entry) => entry.status === "in-flight") && MOBILE_V2_PREVIEW_CONNECTIVITY.online;
  return sending ? more.outboxSyncing : more.outboxWaiting;
}

test.describe("FieldOps mobile outbox", () => {
  test.beforeEach(async ({ page }) => {
    await openShell(page);
    await tab(page, "More").click();
    await expect(TAB_SCREENS.More(page), "More screen should open from its tab").toBeVisible();
  });

  test("outbox card shows how much is unsent, why, and the send action", async ({ page }) => {
    const assertNoErrors = expectNoConsoleErrors(page);
    await expect(page.getByText(toSend, { exact: true }), "Card should count the unsent changes").toBeVisible();
    await expect(page.getByText(outboxHint(), { exact: true }), "Card should say why they wait").toBeVisible();
    await expect(
      page.getByRole("button", { name: STRINGS.shell.syncNow, exact: true }),
      "Sync now should be available on the outbox card",
    ).toBeVisible();
    assertNoErrors();
  });

  test("tapping Sync now confirms the request and keeps the outbox mounted", async ({ page }) => {
    await page.getByRole("button", { name: STRINGS.shell.syncNow, exact: true }).click();
    await expect(
      page.getByText(STRINGS.outbox.manualSyncTriggeredToast, { exact: true }).first(),
      "Sync now should confirm the manual sync",
    ).toBeVisible();
    await expect(TAB_SCREENS.More(page), "More screen should stay mounted after a sync attempt").toBeVisible();
    await expect(page.getByText(toSend, { exact: true })).toBeVisible();
  });
});
