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
import type { MobileV2MoreOutboxEntry } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import { MOBILE_V2_PREVIEW_MORE_OUTBOX } from "../../../apps/fieldops/src/fixtures/mobile-v2-more-fixtures";
import { EN_STRINGS } from "../../../apps/fieldops/src/i18n/strings-en";

// Outbox flow on the V2 More screen: status, sync now, queued entries. The
// outbox is the offline-first backbone of FieldOps; a regression here
// silently breaks queued writes when connectivity recovers.

const more = STRINGS.more;
const entries = MOBILE_V2_PREVIEW_MORE_OUTBOX;

function outboxStatus(): string {
  const segments = [
    ["queued", more.outboxQueued],
    ["in-flight", more.outboxInFlight],
    ["failed", more.outboxFailed],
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

// #2200: the V2 shell main ships (`PreviewBody`, opened here through the
// `?v2=preview` entry with its fixtures and no backend) offers "Clear dead" for
// non-retriable outbox entries on the More screen, behind a confirm step.
test.describe("FieldOps mobile outbox: Clear dead on the V2 More screen", () => {
  const more = EN_STRINGS.more;
  const copy = EN_STRINGS.outbox;

  function outboxHeading(entries: ReadonlyArray<MobileV2MoreOutboxEntry>): string {
    const segments = ([
      ["queued", more.outboxQueued],
      ["in-flight", more.outboxInFlight],
      ["failed", more.outboxFailed],
    ] as const).flatMap(([status, template]) => {
      const count = entries.filter((entry) => entry.status === status).length;
      return count > 0 ? [template.replace("{count}", String(count))] : [];
    });
    return more.outboxHeading.replace("{status}", segments.length > 0 ? segments.join(" · ") : more.outboxClear);
  }

  const before = outboxHeading(MOBILE_V2_PREVIEW_MORE_OUTBOX);
  const after = outboxHeading(MOBILE_V2_PREVIEW_MORE_OUTBOX.filter((entry) => entry.status !== "failed"));

  test.beforeEach(async ({ page }) => {
    await page.goto("/?v2=preview", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("tablist"), "the V2 shell tab bar mounts").toBeVisible({ timeout: 60_000 });
    await page.getByRole("tab", { name: "More", exact: true }).click();
    await expect(
      page.getByText(before, { exact: true }),
      "More should show the outbox with its non-retriable entry",
    ).toBeVisible();
  });

  test("Clear dead label should be available for non-retriable entries", async ({ page }) => {
    const clearDead = page.getByRole("button", { name: copy.clearDead, exact: true });
    await expect(clearDead, "Clear dead label should be available for non-retriable entries").toBeVisible();
    const box = await clearDead.boundingBox();
    expect(box, "Clear dead should have a measurable box").not.toBeNull();
    expect(box!.height, "Clear dead should be at least 44 px tall").toBeGreaterThanOrEqual(44);
    expect(box!.width, "Clear dead should be at least 44 px wide").toBeGreaterThanOrEqual(44);
  });

  test("Clear dead asks to confirm, then removes the non-retriable entries", async ({ page }) => {
    const messages: string[] = [];
    page.once("dialog", async (dialog) => {
      messages.push(dialog.message());
      await dialog.accept();
    });
    const clearDead = page.getByRole("button", { name: copy.clearDead, exact: true });
    await clearDead.click();
    await expect.poll(() => messages, { message: "Clear dead should ask to confirm first" }).toEqual([
      `${copy.clearDeadConfirmTitle}\n\n${copy.clearDeadConfirmBody}`,
    ]);
    await expect(clearDead, "Clear dead should go once nothing is left to clear").toHaveCount(0);
    await expect(
      page.getByText(after, { exact: true }),
      "the outbox should no longer count the cleared entry",
    ).toBeVisible();
  });

  test("dismissing the confirm keeps the non-retriable entries", async ({ page }) => {
    let asked = false;
    page.once("dialog", async (dialog) => {
      asked = true;
      await dialog.dismiss();
    });
    const clearDead = page.getByRole("button", { name: copy.clearDead, exact: true });
    await clearDead.click();
    await expect.poll(() => asked, { message: "Clear dead should ask to confirm first" }).toBe(true);
    await expect(clearDead, "Clear dead should stay after a dismissed confirm").toBeVisible();
    await expect(page.getByText(before, { exact: true })).toBeVisible();
  });
});
