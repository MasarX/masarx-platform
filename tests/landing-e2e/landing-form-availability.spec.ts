import { expect, test, type Page } from "@playwright/test";
import { LANDING_DRIVER_SIGNUP_ENDPOINT_MOCK, mockDriverSignupEndpoint, patchRuntimeConfig, routePayload } from "./helpers";

function recordRequests(page: Page) {
  const requests: string[] = [];
  page.on("request", (request) => {
    if (["fetch", "xhr"].includes(request.resourceType()) || request.method() === "POST") {
      requests.push(`${request.method()} ${new URL(request.url()).pathname}`);
    }
  });
  return requests;
}

for (const locale of ["en", "ar"] as const) {
  const prefix = locale === "ar" ? "/ar" : "";

  test(`header Lookup link preserves both unavailable tracking messages (${locale})`, async ({ page }) => {
    await patchRuntimeConfig(page, { trackingEndpoint: "", turnstileSiteKey: "" });
    await page.goto(`${prefix}/track/?motion=off`);
    const unavailable = locale === "ar"
      ? "التتبع غير متاح مؤقتًا. يرجى المحاولة لاحقًا."
      : "Tracking is temporarily unavailable. Please try again later.";
    const messages = page.locator("[data-track-lookup-status], [data-track-verify-status]");
    await expect(messages).toHaveText([unavailable, unavailable]);
    const requests = recordRequests(page);
    await page.locator("header [data-track-requests-link]").click();
    for (const selector of ["[data-track-lookup-form]", "[data-track-verify-form]"]) {
      const form = page.locator(selector);
      await expect(form.locator("input")).toBeDisabled();
      await expect(form.locator('[type="submit"]')).toBeDisabled();
      await expect(form.locator(":enabled")).toHaveCount(0);
    }
    expect(requests).toEqual([]);
    await expect(messages).toHaveText([unavailable, unavailable]);
  });

  test(`signup keeps the token note and unavailable status lookup distinct (${locale})`, async ({ page }) => {
    await patchRuntimeConfig(page, {
      driverSignupEndpoint: LANDING_DRIVER_SIGNUP_ENDPOINT_MOCK,
      driverSignupEntryKey: "fixture-driver-entry",
      driverApplicationStatusEndpoint: "",
      turnstileSiteKey: "",
    });
    await mockDriverSignupEndpoint(page, routePayload({ ok: true, application_status_token: "synthetic-status-token" }, 200));
    await page.goto(`${prefix}/drivers/apply?motion=off`);
    const unavailable = locale === "ar"
      ? "حالة الطلب غير متاحة مؤقتًا. يرجى المحاولة لاحقًا."
      : "Application status is temporarily unavailable. Please try again later.";
    const status = page.locator("[data-driver-status-lookup]");
    await expect(status).toHaveText(unavailable);
    const form = page.locator("[data-driver-form]");
    await form.locator('[name="full_name"]').fill("Test Driver");
    await form.locator('[name="email"]').fill("driver@example.test");
    await form.locator('[name="phone"]').fill("+12025550123");
    await form.locator('[name="organization_name"]').fill("Test Fleet");
    const requests = recordRequests(page);
    await form.locator('[type="submit"]').click();
    const lookup = page.locator("[data-driver-status-form]");
    await expect(lookup.locator('[name="status_token"]')).toHaveValue("synthetic-status-token");
    await expect(lookup.locator("[data-driver-status-token-note]")).toHaveText(locale === "ar"
      ? "تم حفظ رمز الحالة أدناه. احتفظ به للمتابعة لاحقًا."
      : "Status token saved below. Keep it for future follow-up.");
    await expect(lookup.locator('[name="status_token"]')).toBeDisabled();
    await expect(lookup.locator('[type="submit"]')).toBeDisabled();
    expect(requests).toEqual([`POST ${LANDING_DRIVER_SIGNUP_ENDPOINT_MOCK}`]);
    await expect(status).toHaveText(unavailable);
  });
}
