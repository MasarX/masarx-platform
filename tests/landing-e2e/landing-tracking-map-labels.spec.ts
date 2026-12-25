import { expect, test } from "@playwright/test";
import { LANDING_TRACKING_ENDPOINT_MOCK, mockTrackingEndpoint, patchRuntimeConfig, routePayload, openTrackingChange } from "./helpers";

test.use({
  geolocation: { latitude: 24.123456, longitude: -46.5 },
  permissions: ["geolocation"],
});

const locales = [
  { path: "/track/", zoomIn: "Zoom in", zoomOut: "Zoom out", coordinates: "Pin: 24.12346, -46.50000" },
  {
    path: "/ar/track/",
    zoomIn: "تكبير",
    zoomOut: "تصغير",
    // Arabic locale data can use either digit set. Both localize the minus sign
    coordinates: /^الدبوس: (24\.12346، \u200e-46\.50000|٢٤٫١٢٣٤٦، \u061c-٤٦٫٥٠٠٠٠)$/,
  },
];

for (const { path, zoomIn, zoomOut, coordinates } of locales) {
  test(`tracking map localizes coordinates and both zoom controls (${path})`, async ({ page }) => {
    await patchRuntimeConfig(page, { trackingEndpoint: LANDING_TRACKING_ENDPOINT_MOCK, turnstileSiteKey: "" });
    await mockTrackingEndpoint(page, async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.endsWith("/lookup")) {
        await routePayload({ ok: true, step: "verify", verification: { phone_digits: 3 } })(route);
      } else if (pathname.endsWith("/verify")) {
        await routePayload({
          ok: true,
          session_token: "sess-map-labels",
          tracking: {
            shipment: { tracking_number: "TRK-2026-1673", status: "in_transit" },
            timeline: [],
            actions: { location_change: { enabled: true, requires_map_pin: true } },
          },
        })(route);
      } else {
        await routePayload({ ok: false, error: { code: "not_found" } }, 404)(route);
      }
    });

    await page.goto(`${path}?motion=off`);
    const lookup = page.locator("[data-track-lookup-form]");
    await lookup.locator('input[name="reference"]').filter({ visible: true }).fill("TRK-2026-1673");
    await lookup.locator('button[type="submit"]').click();
    const verify = page.locator("[data-track-verify-form]");
    await verify.locator('input[name="phone_last3"]').fill("123");
    await verify.locator('button[type="submit"]').click();

    await openTrackingChange(page, "location");
    await page.locator("[data-track-map-locate]").filter({ visible: true }).click();
    const mapValue = page.locator("[data-track-map-value]");
    await expect(mapValue).toHaveText(coordinates);
    await expect(mapValue.locator("bdi")).toHaveCount(2);

    const inlineMap = page.locator("[data-track-map-picker]");
    await expect(inlineMap.getByRole("button", { name: zoomIn, exact: true })).toBeVisible();
    await expect(inlineMap.getByRole("button", { name: zoomOut, exact: true })).toBeVisible();

    await page.locator("[data-track-map-expand]").click();
    const expandedMap = page.locator("[data-track-map-picker-expanded]");
    await expect(expandedMap.getByRole("button", { name: zoomIn, exact: true })).toBeVisible();
    await expect(expandedMap.getByRole("button", { name: zoomOut, exact: true })).toBeVisible();
  });
}
