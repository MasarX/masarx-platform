import { expect, test } from "@playwright/test";

import {
  DRIVER_TABS,
  STRINGS,
  TAB_SCREENS,
  expectMinTapTarget,
  menuButton,
  openShell,
  tab,
} from "./helpers/app";

// Accessibility spot checks. We target the 44x44 CSS px tap-target baseline
// and the accessible-name contract across primary controls.

test.describe("FieldOps mobile accessibility", () => {
  test.beforeEach(async ({ page }) => {
    await openShell(page);
  });

  test("every primary bottom tab meets the 44x44 tap-target guideline", async ({
    page,
  }) => {
    for (const label of DRIVER_TABS) {
      await expect(tab(page, label), `Tab "${label}" must be mounted before measuring tap target`).toBeVisible();
      await expectMinTapTarget(tab(page, label), 44, `bottom tab "${label}"`);
    }
  });

  test("header menu button meets the 44x44 tap-target guideline", async ({
    page,
  }) => {
    await expect(menuButton(page), "Menu button should render in the app bar").toBeVisible();
    await expectMinTapTarget(menuButton(page), 44, "app bar menu button");
  });

  test("every tab surfaces an accessible name", async ({ page }) => {
    const tabs = page.getByRole("tablist").getByRole("tab");
    await expect(tabs, "Bottom tab bar should expose one role=tab node per driver tab").toHaveCount(DRIVER_TABS.length);
    for (let index = 0; index < DRIVER_TABS.length; index += 1) {
      const current = tabs.nth(index);
      const name = await current.getAttribute("aria-label");
      const text = (await current.textContent())?.trim() || "";
      expect(
        (name && name.trim().length > 0) || text.length > 0,
        `Tab #${index} must expose either an aria-label or visible text`,
      ).toBe(true);
    }
  });

  test("role and sign-out controls carry descriptive accessible names", async ({
    page,
  }) => {
    await tab(page, "More").click();
    await expect(TAB_SCREENS.More(page)).toBeVisible();
    await expect(
      page.getByRole("button", {
        name: STRINGS.more.switchRole.replace("{role}", STRINGS.header.roles.driver),
        exact: true,
      }),
      "The active role control must name the role",
    ).toBeVisible();
    await expect(
      page.getByTestId("mobile-v2-more-sign-out"),
      "The sign-out control must expose a descriptive accessible name",
    ).toHaveAccessibleName(STRINGS.more.signOut);
  });
});
