import { expect, test } from "@playwright/test";

import { MOBILE_V2_PREVIEW_CONNECTIVITY } from "../../../apps/fieldops/src/mobile-v2-connectivity";
import {
  DRIVER_TABS,
  STRINGS,
  appBar,
  drawerLink,
  expectNoConsoleErrors,
  expectOnlyScreen,
  menuButton,
  openShell,
  tab,
  templatePattern,
} from "./helpers/app";

// Covers the FieldOps V2 shell: app bar, sync banner, bottom tab navigation,
// side drawer and its sign-out control. Every other module is reached through
// this shell, so a regression here blocks the rest of the suite.

test.describe("FieldOps V2 shell", () => {
  test("app bar shows the driver's task view; the sync banner shows connectivity and queued writes", async ({
    page,
  }) => {
    const assertNoErrors = expectNoConsoleErrors(page);
    await openShell(page);

    await expect(
      appBar(page).getByText(STRINGS.taskViews.viewSmart, { exact: true }),
      "App bar should title the active task view",
    ).toBeVisible();
    await expect(
      appBar(page).getByText(STRINGS.taskViews.sortSmartHint),
      "App bar subtitle should name the list order",
    ).toBeVisible();

    // The banner names the connectivity state and the queued write count.
    const { online, queueCount } = MOBILE_V2_PREVIEW_CONNECTIVITY;
    const count = String(queueCount);
    const changes = STRINGS.shell.savedChangesOther.replace("{count}", count);
    const status = online ? STRINGS.shell.bannerWaiting : STRINGS.shell.offline;
    const bannerLabel = STRINGS.shell.bannerLabel.replace("{status}", status).replace("{changes}", changes);
    const banner = page.getByRole("button", { name: bannerLabel, exact: true });
    await expect(banner, "Sync banner should report connectivity with the pending count").toBeVisible();
    await expect(
      banner.getByText(changes, { exact: true }),
      "Sync banner should show the queued write count",
    ).toBeVisible();

    assertNoErrors();
  });

  test("bottom tab bar has the driver's five tabs with their labels", async ({ page }) => {
    await openShell(page);
    const tabs = page.getByRole("tablist").getByRole("tab");
    await expect(tabs, "Bottom tab bar should mount one tab per driver tab").toHaveCount(DRIVER_TABS.length);
    for (const [index, label] of DRIVER_TABS.entries()) {
      await expect(tabs.nth(index), `Tab #${index} should be "${label}"`).toHaveAccessibleName(label);
      await expect(tabs.nth(index), `Tab "${label}" should render its label`).toHaveText(label);
    }
  });

  test("selecting each bottom tab opens its screen without console errors", async ({ page }) => {
    const assertNoErrors = expectNoConsoleErrors(page);
    await openShell(page);
    for (const label of DRIVER_TABS) {
      await tab(page, label).click();
      await expectOnlyScreen(page, label, `after selecting "${label}"`);
    }
    assertNoErrors();
  });

  test("menu button opens the drawer; tapping the scrim closes it", async ({ page }) => {
    await openShell(page);
    await expect(menuButton(page), "App bar should show the menu button").toBeVisible();
    await menuButton(page).click();

    const today = drawerLink(page, "Today");
    await expect(today, "Drawer should list the driver's navigation entries").toBeVisible();
    await expect(drawerLink(page, "Cash Drop"), "Drawer should list the network operations entries").toBeVisible();

    const scrim = page.getByLabel(STRINGS.shell.closeMenu, { exact: true });
    await expect(scrim, "Drawer should expose a labelled close control").toBeVisible();
    await scrim.click();
    await expect(today, "Drawer should close when the user taps the scrim").toHaveCount(0);
    await expectOnlyScreen(page, "Tasks", "after closing the drawer");
  });

  test("drawer exposes a labelled sign-out control", async ({ page }) => {
    await openShell(page);
    await menuButton(page).click();
    await expect(
      page.getByRole("button", { name: STRINGS.more.signOut, exact: true }),
      "Drawer should expose the sign-out action by its accessible name",
    ).toBeVisible();
  });
});
