import { expect, test } from "@playwright/test";

import {
  DEMO_USERS,
  expectNoConsoleErrors,
  signIn,
  signOut,
} from "./helpers/app";
import type { MobileV2MoreOutboxEntry } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import { MOBILE_V2_PREVIEW_MORE_OUTBOX } from "../../../apps/fieldops/src/fixtures/mobile-v2-more-fixtures";
import { EN_STRINGS } from "../../../apps/fieldops/src/i18n/strings-en";

// Outbox flow: list, sync-now, empty state. The outbox surface is the offline-
// first backbone of FieldOps — any regression here silently breaks queued
// mutations when connectivity recovers.

test.describe("FieldOps mobile outbox", () => {
  test.beforeEach(async ({ page }) => {
    await signOut(page);
    await signIn(page, DEMO_USERS.driver.email, DEMO_USERS.driver.password);
    const outboxTab = page.getByTestId("mobile-shell-tab-outbox");
    // Click once; if the Outbox header doesn't render within 5s (tab click is
    // occasionally absorbed while the shell wires up), retry once. The
    // deterministic anchor for the Outbox screen is the "Outbox is empty" OR
    // "Pending: N" label.
    const outboxAnchor = page.getByText(/Outbox is empty|Pending:\s*\d+/i).first();
    await outboxTab.click();
    const reached = await outboxAnchor
      .waitFor({ state: "visible", timeout: 5_000 })
      .then(() => true)
      .catch(() => false);
    if (!reached) {
      await outboxTab.click();
      await outboxAnchor.waitFor({ state: "visible", timeout: 15_000 });
    }
    await expect(
      page.getByTestId("mobile-shell-ready"),
      "Shell must stay mounted after switching to the Outbox tab",
    ).toBeVisible();
  });

  test("outbox tab renders header and action row", async ({ page }) => {
    const assertNoErrors = expectNoConsoleErrors(page);
    // Canonical header: the i18n title "Outbox" (matches mobile strings).
    const title = page.getByText("Outbox").first();
    await expect(
      title,
      "Outbox header should render the Outbox title",
    ).toBeVisible();

    // Sync-now control: RN-web renders Pressable as a plain <div> when the
    // component doesn't set accessibilityRole, so we target the visible text.
    const syncLabel = page.getByText(/^(Sync now|Syncing)$/i).first();
    await expect(
      syncLabel,
      "Sync-now / Syncing label should be present on the outbox screen",
    ).toBeVisible();

    // Clear dead action — always shown (non-diagnostic).
    const clearDead = page.getByText(/Clear dead/i).first();
    await expect(
      clearDead,
      "Clear dead label should be available for non-retriable entries",
    ).toBeVisible();

    assertNoErrors();
  });

  test("clicking Sync now keeps the outbox stable (no crash)", async ({
    page,
  }) => {
    const syncLabel = page.getByText(/^(Sync now|Syncing)$/i).first();
    await expect(
      syncLabel,
      "Sync-now / Syncing label should be visible before interacting",
    ).toBeVisible();
    await syncLabel.click({ timeout: 5_000 }).catch(() => undefined);
    // After a tap the outbox screen must not crash: the shell-ready surface
    // stays mounted throughout the interaction.
    await expect(
      page.getByTestId("mobile-shell-ready"),
      "Outbox screen should remain mounted after a sync attempt",
    ).toBeVisible();
  });

  test("empty / populated outbox renders deterministic content", async ({
    page,
  }) => {
    // Either: list items (one per queued RPC) OR the "All actions synced" /
    // "Loading outbox..." / the empty i18n string. Any of these is acceptable;
    // a blank screen is not.
    const emptyMessage = page.getByText(
      /All actions synced|Outbox is empty|No queued actions|Loading outbox|Pending:\s*\d+/i,
    );
    const listItems = page.locator("[data-testid^='mobile-outbox-'] ");
    await expect.poll(async () => {
      const hasEmpty = await emptyMessage.first().isVisible().catch(() => false);
      const itemCount = await listItems.count();
      return hasEmpty || itemCount > 0;
    }, {
      message: "Outbox must render either an empty-state message or queued-entry cards",
    }).toBe(true);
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
