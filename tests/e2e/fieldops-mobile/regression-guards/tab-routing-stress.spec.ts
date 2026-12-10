// Exercise repeated tab navigation and verify that stale paths do not replace the selected screen.

import { expect, test } from "@playwright/test";

import {
  DRIVER_TABS,
  STRINGS,
  TAB_SCREENS,
  appBar,
  drawerLink,
  expectOnlyScreen,
  menuButton,
  openShell,
  tab,
  type DriverTab,
} from "../helpers/app";

// Each tab's screen marker must be visible when that tab is active, and every
// other tab's marker must be absent (the wrong-screen class of regression).
// The V2 shell switches tabs inside a React transition, so a stale transition
// must never land on a tab the driver did not select last.

test.describe(
  "Tab routing stress + negative-assertion regression guard",
  () => {
    test.beforeEach(async ({ page }) => {
      await openShell(page);
    });

    test("rapid tab switching never lands on wrong screen", async ({ page }) => {
      // For each tab, fire 3 rapid clicks (no awaits between them) and then
      // assert the convergent state. The routing state must settle onto the
      // clicked tab regardless of in-flight transitions.
      const order: DriverTab[] = ["Route", "Trips", "End of route", "More", "Tasks"];
      for (const label of order) {
        const tabLocator = tab(page, label);
        await expect(
          tabLocator,
          `bottom tab "${label}" must be present in the shell tab bar`,
        ).toBeVisible();

        // Fire three clicks back-to-back. We intentionally do not await the
        // intermediate clicks — that's the stress vector under test.
        const clickPromises: Promise<void>[] = [];
        for (let i = 0; i < 3; i += 1) {
          clickPromises.push(
            tabLocator.click({ noWaitAfter: true, timeout: 5_000 }).catch(() => undefined),
          );
        }
        await Promise.all(clickPromises);

        await expectOnlyScreen(page, label, `[stress cycle: tab=${label}, clicks=3 rapid]`);
      }
    });

    test("Tasks → Route → End of route → Trips → More cycle ends on More with correct screen markers", async ({
      page,
    }) => {
      // Sequenced single-click cycle. After each tab transition we lock both
      // the positive (correct screen mounted) and negative (no wrong-screen
      // marker bleed-through) invariants.
      for (const label of DRIVER_TABS) {
        const tabLocator = tab(page, label);
        await expect(
          tabLocator,
          `bottom tab "${label}" must be present in the shell tab bar`,
        ).toBeVisible();
        await tabLocator.click({ timeout: 5_000 });
        await expectOnlyScreen(page, label, `[sequenced cycle: tab=${label}]`);
      }

      // Final-state check: the cycle MUST end on More. Re-assert the More
      // screen marker independently of the loop body so the failure surface
      // is unambiguous.
      await expect(
        TAB_SCREENS.More(page),
        "After the Tasks → More cycle, the More screen title must be visible",
      ).toBeVisible();
      await expect(
        page.getByTestId("mobile-v2-more-sign-out"),
        "After the Tasks → More cycle, the More screen sign-out control must be visible",
      ).toBeVisible();
    });

    test("Drawer module click then bottom-tab click ends on tab's screen (not the drawer module)", async ({
      page,
    }) => {
      await menuButton(page).click();
      const cashDropModule = drawerLink(page, "Cash Drop");
      await expect(cashDropModule, "Cash Drop must be listed in the driver's drawer").toBeVisible();
      await cashDropModule.click({ timeout: 5_000 });

      const cashDropScreen = appBar(page).getByText(STRINGS.shell.screenTitles.cashDrop, { exact: true });
      await expect(cashDropScreen).toBeVisible();
      await expect(cashDropModule, "Selecting a drawer module closes the drawer").toHaveCount(0);

      // Now click the Tasks bottom tab. Routing must land on the Tasks screen;
      // the historical regression let the prior drawer module win the race.
      const tasksTab = tab(page, "Tasks");
      await expect(
        tasksTab,
        "Tasks bottom tab must be visible after a drawer module navigation",
      ).toBeVisible();
      await tasksTab.click({ timeout: 5_000 });

      await expectOnlyScreen(page, "Tasks", "[drawer-then-tab: drawer=Cash Drop -> tab=Tasks]");
      await expect(cashDropScreen).toHaveCount(0);
    });
  },
);
