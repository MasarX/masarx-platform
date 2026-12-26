import { expect, test, type Page } from "@playwright/test";
import { LANDING_TRACKING_ENDPOINT_MOCK, mockTrackingEndpoint, patchRuntimeConfig, routePayload } from "./helpers";

// A tracking stage change that hides the focused control moves focus to the new stage's heading,
// which takes script focus only and stays out of the Tab order (#1274, WCAG 2.4.3).
const trackingPayload = {
  ok: true,
  session_token: "sess-stage-focus",
  tracking: {
    shipment: {
      tracking_number: "TRK-2026-1274",
      status: "in_transit",
      service_type: "delivery",
      created_at: "2026-03-06T08:00:00.000Z",
      promised_delivery_date: "2026-03-07",
    },
    recipient: { name: "R******", phone: "******123" },
    address: { city: "Riyadh", district: "Al Olaya", short_national_address: "******1234" },
    timeline: [],
    actions: {
      reschedule: { enabled: false, available_dates: [] },
      location_change: { enabled: false, requires_map_pin: false, requires_short_national_address: false },
    },
  },
};

async function mockTracking(page: Page) {
  await patchRuntimeConfig(page, { trackingEndpoint: LANDING_TRACKING_ENDPOINT_MOCK, turnstileSiteKey: "" });
  await mockTrackingEndpoint(page, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/lookup")) {
      await routePayload({ ok: true, step: "verify", verification: { phone_digits: 3 } })(route);
      return;
    }
    if (url.pathname.endsWith("/verify")) {
      await routePayload(trackingPayload)(route);
      return;
    }
    await routePayload({ ok: false, error: { code: "not_found" } }, 404)(route);
  });
}

for (const locale of ["en", "ar"] as const) {
  test(`a lookup says it is working at once and does not move the page (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let answer = () => {};
    const held = new Promise<void>((resolve) => { answer = resolve; });
    await patchRuntimeConfig(page, { trackingEndpoint: LANDING_TRACKING_ENDPOINT_MOCK, turnstileSiteKey: "" });
    await mockTrackingEndpoint(page, async (route) => {
      await held;
      await routePayload({ ok: true, step: "verify", verification: { phone_digits: 3 } })(route);
    });
    await page.goto(`${locale === "ar" ? "/ar" : ""}/track/?motion=off`);
    await page.evaluate(() => document.fonts.ready);
    const card = page.locator('[data-track-stage="lookup"]');
    const status = page.locator("[data-track-lookup-status]");
    await page.locator('[data-track-lookup-form] input[name="reference"]').fill("TRK-2026-1274");
    const before = await card.boundingBox();
    await page.locator('[data-track-lookup-form] button[type="submit"]').click();
    await expect(status).toHaveText(locale === "ar" ? "جارٍ تنفيذ طلبك..." : "Working on your request...");
    await expect(status).toHaveAttribute("aria-live", "polite");
    expect((await card.boundingBox())?.height).toBe(before?.height);
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${locale}.png` });
    answer();
    await expect(page.locator('[data-track-stage="verify"]')).toBeVisible();
    await expect(status).toBeEmpty();
  });

  test(`stage changes move focus to the new stage heading (${locale})`, async ({ page }) => {
    await mockTracking(page);
    await page.goto(`${locale === "ar" ? "/ar" : ""}/track/?motion=off`);
    await expect(page.locator("html")).toHaveAttribute("lang", locale);

    const lookupHeading = page.locator('[data-track-stage="lookup"] h2');
    const verifyHeading = page.locator('[data-track-stage="verify"] h2');
    const resultsHeading = page.locator('[data-track-stage="results"] [data-track-shipment-reference]');
    for (const heading of [lookupHeading, verifyHeading, resultsHeading]) {
      await expect(heading, "stage heading is focusable by script only").toHaveAttribute("tabindex", "-1");
    }

    const reference = page.locator('[data-track-lookup-form] input[name="reference"]');
    await reference.fill("TRK-2026-1274");
    await reference.press("Enter");
    await expect(verifyHeading).toBeFocused();

    const phone = page.locator('[data-track-verify-form] input[name="phone_last3"]');
    await phone.fill("123");
    // A click focuses the submit button, which is disabled while the request runs (#1274).
    await page.locator('[data-track-verify-form] button[type="submit"]').click();
    await expect(page.locator('[data-track-stage="results"]')).toBeVisible();
    await expect(resultsHeading).toBeFocused();

    const reset = page.locator('[data-track-stage="results"] [data-track-reset]');
    await reset.focus();
    await reset.press("Enter");
    await expect(page.locator('[data-track-stage="lookup"]')).toBeVisible();
    await expect(lookupHeading).toBeFocused();
  });
}
