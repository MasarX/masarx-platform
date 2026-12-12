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

// Outbox flow on the V2 More screen: status, sync now, queued entries. The
// outbox is the offline-first backbone of FieldOps; a regression here
// silently breaks queued writes when connectivity recovers.

const more = STRINGS.more;
const entries = MOBILE_V2_PREVIEW_MORE_OUTBOX;

function outboxStatus(): string {
  const segments = [
    ["queued", more.outboxQueued],
    ["in-flight", more.outboxInFlight],
    ["failed", more.outboxFailedOther],
  ].flatMap(([status, template]) => {
    const count = entries.filter((entry) => entry.status === status).length;
    return count > 0 ? [template.replace("{count}", String(count))] : [];
  });
  return segments.length > 0 ? segments.join(" · ") : more.outboxClear;
}

test.describe("FieldOps mobile outbox", () => {
  test.beforeEach(async ({ page }) => {
    await openShell(page);
    await tab(page, "More").click();
    await expect(TAB_SCREENS.More(page), "More screen should open from its tab").toBeVisible();
  });

  test("outbox card renders its sync status, outbox status and sync action", async ({ page }) => {
    const assertNoErrors = expectNoConsoleErrors(page);
    const network = MOBILE_V2_PREVIEW_CONNECTIVITY.online ? STRINGS.shell.online : STRINGS.shell.offline;
    await expect(
      page.getByText(more.syncHeading.replace("{status}", network), { exact: true }),
      "Sync heading should report the connectivity state",
    ).toBeVisible();
    await expect(
      page.getByText(more.outboxHeading.replace("{status}", outboxStatus()), { exact: true }),
      "Outbox heading should count queued, in-flight and failed writes",
    ).toBeVisible();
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
    await expect(page.getByText(more.outboxHeading.replace("{status}", outboxStatus()), { exact: true })).toBeVisible();
  });

  test("outbox lists each queued write with its state", async ({ page }) => {
    const inFlight = entries.some((entry) => entry.status === "in-flight");
    await expect(
      page.getByText(entries.length === 0 ? more.outboxInSync : inFlight ? more.outboxSyncing : more.outboxWaiting, {
        exact: true,
      }),
      "Outbox card should describe the queue state",
    ).toBeVisible();
    for (const entry of entries.slice(0, 3)) {
      await expect(page.getByText(entry.label, { exact: true }), `Outbox should list ${entry.label}`).toBeVisible();
    }
  });
});
