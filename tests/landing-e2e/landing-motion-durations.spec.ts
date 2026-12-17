import { expect, test } from "@playwright/test";

for (const { prefix, dir } of [{ prefix: "/", dir: "ltr" }, { prefix: "/ar/", dir: "rtl" }]) {
  for (const { route, card } of [
    { route: "", card: ".compare-old" },
    { route: "track/", card: '[data-track-stage="lookup"]' },
  ]) {
    const path = prefix + route;
    test(`button and card transitions follow the shared scale and reduced motion on ${path}`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.goto(path);
      const html = page.locator("html");
      await expect(html).toHaveAttribute("dir", dir);
      await expect(html).toHaveAttribute("data-motion", "on");
      const button = page.locator("[data-lang-toggle]");
      const panel = page.locator(card);
      await expect(button).toHaveCSS("transition-duration", /^0\.1s(, 0\.1s)*$/);
      await expect(panel).toHaveCSS("transition-duration", /^0\.16s(, 0\.16s)*$/);

      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(html).toHaveAttribute("data-motion", "off");
      await expect(button).toHaveCSS("transition-duration", "0s");
      await expect(panel).toHaveCSS("transition-duration", "0s");
    });
  }
}
