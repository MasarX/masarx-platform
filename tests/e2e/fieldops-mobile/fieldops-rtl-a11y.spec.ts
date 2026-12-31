import { expect, test, type Page } from "@playwright/test";
import { AR_STRINGS } from "../../../apps/fieldops/src/i18n";
import { MOBILE_V2_KV_KEYS } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MIN_TOUCH_TARGET_PX } from "../../shared/a11y-rtl-contract";
import {
  expectDocumentLocaleAndDirection,
  expectNoHorizontalOverflow,
  expectWcag22AA,
} from "../../shared/a11y-rtl-playwright";
import {
  BOOT_TIMEOUT_MS,
  SHELL_URL,
  expectMinTapTarget,
  expectNoConsoleErrors,
} from "./helpers/app";

// UI-14 (#3006): FieldOps mobile web Arabic RTL + WCAG 2.2 AA E2E regression suite.
// Boots the V2 preview shell in ar-SA, verifies document RTL direction, mirrored bottom tab order,
// 44x44 touch targets, Arabic accessible names, zero horizontal overflow, and axe WCAG 2.2 AA.

const ARABIC_DRIVER_TABS = ["المهام", "المسار", "نهاية المسار", "الرحلات", "المزيد"] as const;

async function openArabicShell(page: Page, theme: "hivis" | "dark" = "hivis") {
  await page.addInitScript(
    ([localeKey, themeKey, themeValue]) => {
      window.localStorage.setItem(localeKey, "ar-SA");
      window.localStorage.setItem(themeKey, themeValue);
    },
    [MOBILE_V2_KV_KEYS.locale, MOBILE_V2_KV_KEYS.theme, theme],
  );
  await page.goto(SHELL_URL, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("tablist"), "Arabic V2 shell tab bar mounts").toBeVisible({
    timeout: BOOT_TIMEOUT_MS,
  });
  await expectDocumentLocaleAndDirection(page, { locale: "ar-SA", dir: "rtl" }, `fieldops/${theme}`);
  await expect(
    page.getByRole("tab", { name: ARABIC_DRIVER_TABS[0], exact: true }),
    "Arabic Tasks tab is visible",
  ).toBeVisible({ timeout: BOOT_TIMEOUT_MS });
}

test.describe("FieldOps mobile Arabic RTL and WCAG 2.2 AA regressions", () => {
  test("Arabic RTL shell mirrors tab order, preserves 44x44 tap targets, and avoids overflow across tabs", async ({
    page,
  }) => {
    const assertNoErrors = expectNoConsoleErrors(page);
    await openArabicShell(page, "hivis");

    const menu = page.getByRole("button", { name: AR_STRINGS.shell.openMenu, exact: true });
    await expect(menu, "Arabic app-bar menu button is visible").toBeVisible();
    await expectMinTapTarget(menu, MIN_TOUCH_TARGET_PX, "Arabic app-bar menu button");

    const tabs = page.getByRole("tablist").getByRole("tab");
    await expect(tabs, "Arabic tab bar exposes all 5 driver tabs").toHaveCount(ARABIC_DRIVER_TABS.length);

    const firstBox = await tabs.nth(0).boundingBox();
    const lastBox = await tabs.nth(ARABIC_DRIVER_TABS.length - 1).boundingBox();
    expect(firstBox, "first Arabic tab bounding box").not.toBeNull();
    expect(lastBox, "last Arabic tab bounding box").not.toBeNull();
    expect(
      firstBox!.x,
      "RTL bottom tab bar places the first tab (المهام) to the right of the last tab (المزيد)",
    ).toBeGreaterThan(lastBox!.x);

    for (const [index, label] of ARABIC_DRIVER_TABS.entries()) {
      const current = tabs.nth(index);
      await expect(current, `Arabic tab #${index} accessible name`).toHaveAccessibleName(label);
      await expectMinTapTarget(current, MIN_TOUCH_TARGET_PX, `Arabic bottom tab "${label}"`);
      await current.click();
      await expectNoHorizontalOverflow(page, `fieldops-ar/${label}`);
    }

    assertNoErrors();
  });

  test("Arabic RTL shell passes WCAG 2.2 AA and compact 360px phone overflow checks", async ({
    page,
  }) => {
    const assertNoErrors = expectNoConsoleErrors(page);
    await page.setViewportSize({ width: 360, height: 800 });
    await openArabicShell(page, "dark");

    await expectNoHorizontalOverflow(page, "fieldops-ar-dark-360/tasks");
    await expectWcag22AA(page, "fieldops-ar-dark-360-tasks", {
      disableRules: ["region"],
    });

    await page.getByRole("tab", { name: ARABIC_DRIVER_TABS[4], exact: true }).click();
    await expectNoHorizontalOverflow(page, "fieldops-ar-dark-360/more");
    await expectWcag22AA(page, "fieldops-ar-dark-360-more", {
      disableRules: ["region"],
    });

    assertNoErrors();
  });
});
