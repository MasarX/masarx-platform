import { expect, test } from "@playwright/test";
import { MIN_WCAG_TARGET_PX } from "../shared/a11y-rtl-contract";
import {
  expectDocumentLocaleAndDirection,
  expectKeyboardFocusVisible,
  expectMinInteractiveTargets,
  expectNoHorizontalOverflow,
  expectRtlHorizontalMirror,
  expectWcag22AA,
} from "../shared/a11y-rtl-playwright";

// UI-14 (#3006): Landing & public tracking cross-surface RTL mirroring, language switching,
// WCAG 2.2 AA, target size, keyboard focus, and overflow regression coverage.

const ROUTE_PAIRS = [
  { name: "landing", enPath: "/", arPath: "/ar/" },
  { name: "tracking", enPath: "/track/", arPath: "/ar/track/" },
] as const;

const MATRIX = [
  { id: "light-1440", theme: "light", width: 1440, height: 900 },
  { id: "dark-1440", theme: "dark", width: 1440, height: 900 },
  { id: "light-390", theme: "light", width: 390, height: 844 },
  { id: "dark-390", theme: "dark", width: 390, height: 844 },
] as const;

for (const pair of ROUTE_PAIRS) {
  test(`language toggle flips ${pair.name} between EN LTR and AR RTL with mirrored header`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${pair.enPath}?motion=off&theme=light`);
    await expectDocumentLocaleAndDirection(page, { locale: "en", dir: "ltr" }, `${pair.name}/en`);
    await expectRtlHorizontalMirror(page, {
      locale: "en",
      dir: "ltr",
      startSelector: "header .brand",
      endSelector: "header [data-lang-toggle]",
      context: `${pair.name}/en header mirror`,
    });

    await Promise.all([
      page.waitForURL((url) => url.pathname === pair.arPath),
      page.locator("header [data-lang-toggle]").click(),
    ]);
    await expectDocumentLocaleAndDirection(page, { locale: "ar", dir: "rtl" }, `${pair.name}/ar`);
    await expectRtlHorizontalMirror(page, {
      locale: "ar",
      dir: "rtl",
      startSelector: "header .brand",
      endSelector: "header [data-lang-toggle]",
      context: `${pair.name}/ar header mirror`,
    });
    await expectNoHorizontalOverflow(page, `${pair.name}/ar after toggle`);
  });

  test(`Arabic RTL ${pair.name} passes WCAG 2.2 AA, overflow, target size, and keyboard focus across themes and viewports`, async ({
    page,
  }) => {
    for (const variant of MATRIX) {
      const context = `${pair.name}-ar/${variant.id}`;
      await page.setViewportSize({ width: variant.width, height: variant.height });
      await page.goto(`${pair.arPath}?motion=off&theme=${variant.theme}`);
      await expect(page.locator("html")).toHaveAttribute("data-theme", variant.theme);
      await expectDocumentLocaleAndDirection(page, { locale: "ar", dir: "rtl" }, context);
      await expectNoHorizontalOverflow(page, context);
      await expectMinInteractiveTargets(
        page,
        'header a[href], header button, main button, main input:not([type="hidden"])',
        MIN_WCAG_TARGET_PX,
        `${context} targets`,
      );
      await expectWcag22AA(page, context);
      if (variant.width === 1440) {
        await expectKeyboardFocusVisible(page, context, { maxStops: 6, minStops: 2 });
      }
    }
  });
}
