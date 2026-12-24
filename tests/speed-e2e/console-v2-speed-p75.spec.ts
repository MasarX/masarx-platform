import { expect, test } from "@playwright/test";
import {
  assertNavigationPerformance,
  assertWebVitals,
  installWebVitalsObserver,
} from "../e2e/utils/performance";
import { measureSpeed } from "./measure-speed";

const usableSelectors: Record<string, string[]> = {
  "/": [".dash-grid .dash-widget"],
  "/operate/shipments": [".dt-toolbar", "thead"],
  "/operate/dispatch": [".three-pane .pane__header"],
  "/operate/exceptions": [".dt-toolbar", "thead"],
  "/operate/pickups": [".dt-toolbar", "thead"],
  "/operate/tracking-map": [".map-canvas", ".tracking-map-list__title"],
  "/operate/fleet/drivers": [".kpi-strip", ".dt-toolbar", "thead"],
  "/operate/fleet/driver-applications": [".kpi-strip", ".dt-toolbar", "thead"],
  "/operate/fleet/vehicles": [".kpi-strip", ".dt-toolbar", "thead"],
  "/finance/cod": [".kpi-strip", "thead"],
};

measureSpeed("console-v2-speed-p75", Object.keys(usableSelectors), async (page, route) => {
  await expect(page.locator(".topbar")).toBeVisible();
  for (const selector of usableSelectors[route]) {
    await expect(page.getByRole("main").locator(selector).first()).toBeVisible();
  }
});

const navigationTargets = {
  "/": usableSelectors["/"][0],
  "/platform/config": null,
  "/platform/commands": '[data-testid="commands-search"]',
  "/workflows/review-queue": '[data-testid="wf-rq-search"]',
  "/operate/dispatch": usableSelectors["/operate/dispatch"][0],
  "/insights/domain-events": "table",
};

for (const [route, readySelector] of Object.entries(navigationTargets)) {
  test(`navigation budgets: Console V2 ${route}`, async ({ page }) => {
    await installWebVitalsObserver(page);
    const response = await page.goto(route, { waitUntil: "load" });
    expect(response?.ok(), `HTTP response for ${route}`).toBe(true);
    await expect(page).toHaveURL((url) => url.pathname === route);

    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1 })).toBeVisible();
    if (readySelector) {
      await expect(main.locator(readySelector).first()).toBeVisible();
    } else {
      await main.getByRole("button", { name: "Request change", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "Request settings change" })).toBeVisible();
    }

    await expect.poll(() => page.evaluate(() =>
      performance.getEntriesByName("first-contentful-paint").length,
    )).toBeGreaterThan(0);
    const navigation = await assertNavigationPerformance(page);
    const vitals = await assertWebVitals(page);
    expect(navigation).toEqual({
      duration: expect.any(Number),
      ttfb: expect.any(Number),
      domContentLoaded: expect.any(Number),
    });
    expect(vitals.fcp).toBeGreaterThan(0);
    console.log(JSON.stringify({ route, navigation, vitals }));
  });
}
