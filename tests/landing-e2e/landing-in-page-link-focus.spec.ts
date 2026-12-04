import { expect, test, type Page } from "@playwright/test";
import { LANDING_TRACKING_ENDPOINT_MOCK, patchRuntimeConfig } from "./helpers";

// In-page links, the skip link included, move keyboard focus to their target, so the next Tab
// continues from the target instead of the header (#1618, WCAG 2.2 2.4.1 Bypass Blocks, 2.4.3 Focus Order).

const PAGES = ["/", "/ar/", "/track/", "/ar/track/"];

// Where the next Tab lands, relative to the element with this id.
async function nextTabFrom(page: Page, id: string) {
  await page.keyboard.press("Tab");
  return page.evaluate((targetId) => {
    const target = document.getElementById(targetId);
    const el = document.activeElement;
    return {
      inHeader: Boolean(el?.closest("header")),
      followsTarget: Boolean(target && el && el !== target
        && target.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING),
    };
  }, id);
}

for (const path of PAGES) {
  test.describe(`in-page link focus on ${path}`, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      if (path.endsWith("track/")) {
        await patchRuntimeConfig(page, { trackingEndpoint: LANDING_TRACKING_ENDPOINT_MOCK, turnstileSiteKey: "" });
      }
      await page.goto(`${path}?motion=off`);
    });

    test("skip link moves focus to the main landmark and the next Tab stays in main", async ({ page }) => {
      await page.keyboard.press("Tab");
      await expect(page.locator(".skip-link")).toBeFocused();
      await page.keyboard.press("Enter");

      const main = page.locator("main#main");
      await expect(main).toBeFocused();
      await expect(page).toHaveURL(/#main$/);
      expect(await main.evaluate((el) => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle !== "none"),
        "the focused main landmark shows a focus indicator").toBe(true);

      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => {
        const el = document.activeElement;
        return Boolean(el?.closest("main#main")) && !el?.closest("header");
      }), "the next Tab reaches a control inside main").toBe(true);
    });

    test("header FAQ link moves focus to the FAQ and the next Tab continues after it", async ({ page }) => {
      await page.locator('header a[href="#faq"]').first().focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("#faq")).toBeFocused();
      expect(await nextTabFrom(page, "faq")).toEqual({ inHeader: false, followsTarget: true });
    });
  });
}

for (const path of ["/track/", "/ar/track/"]) {
  test(`header Lookup link keeps the reference field focus the tracking reset gives on ${path}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await patchRuntimeConfig(page, { trackingEndpoint: LANDING_TRACKING_ENDPOINT_MOCK, turnstileSiteKey: "" });
    await page.goto(`${path}?motion=off`);

    await page.locator("header [data-track-requests-link]").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator('[data-track-lookup-form] input[name="reference"]')).toBeFocused();
  });
}
