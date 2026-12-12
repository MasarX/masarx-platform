import { expect, test } from "@playwright/test";
import { STRINGS, TAB_SCREENS, drawerLink, menuButton, openShell } from "./helpers/app";

// The driver shift controls render only with a signed-in shift; the hosted
// rider pickup case asserts them (tests/fieldops-e2e/fieldops-driver-smoke.spec.ts).
test("opens display preferences and role controls through the drawer's More entry", async ({ page }) => {
  await openShell(page);
  await menuButton(page).click();
  await drawerLink(page, "More").click();
  await expect(TAB_SCREENS.More(page)).toBeVisible();
  await expect(page.getByText(STRINGS.more.display, { exact: true }).first()).toBeVisible();
  for (const theme of ["light", "dark"] as const) {
    await expect(
      page.getByTestId(`mobile-v2-theme-option-${theme}`),
    ).toHaveAccessibleName(STRINGS.more.themeA11y.replace("{theme}", STRINGS.more.themeNames[theme]));
  }
  await expect(
    page.getByRole("button", {
      name: STRINGS.more.switchRole.replace("{role}", STRINGS.header.roles.driver),
      exact: true,
    }),
  ).toBeVisible();
});
