import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  LANDING_DRIVER_STATUS_ENDPOINT_MOCK,
  LANDING_TRACKING_ENDPOINT_MOCK,
  mockDriverStatusEndpoint,
  mockTrackingEndpoint,
  patchRuntimeConfig,
  routePayload,
  openTrackingChange,
} from "./helpers";

test.use({
  geolocation: { latitude: 24.123456, longitude: -46.5 },
  permissions: ["geolocation"],
});

const DOCUMENT_LABELS = [
  { code: "driver_license", en: "Driver's license", ar: "رخصة القيادة" },
  { code: "vehicle_registration", en: "Vehicle registration", ar: "استمارة المركبة" },
  { code: "license", en: "Driver's license", ar: "رخصة القيادة" },
  { code: "national_id", en: "National ID", ar: "الهوية الوطنية" },
  { code: "medical", en: "Medical certificate", ar: "شهادة طبية" },
  { code: "vehicle_inspection", en: "Vehicle inspection", ar: "فحص المركبة" },
  { code: "insurance", en: "Insurance", ar: "وثيقة التأمين" },
  { code: "hazmat_endorsement", en: "Hazardous materials endorsement", ar: "تصريح نقل المواد الخطرة" },
  { code: "custom_review_document", en: "Document file 9", ar: /^ملف المستند (9|٩)$/ },
  { code: "other_review_document", en: "Document file 10", ar: /^ملف المستند (10|١٠)$/ },
] as const;

const TRACKING_LOCALE_EXPECTATIONS = {
  en: {
    dir: "ltr",
    zoomIn: "Zoom in",
    zoomOut: "Zoom out",
    zoomCorner: ".leaflet-top.leaflet-left",
    otherCorner: ".leaflet-top.leaflet-right",
    coordinates: "Pin: 24.12346, -46.50000",
    mapLocated: "Current location loaded. Adjust the pin if needed, then confirm it.",
    reschedulePlaceholder: "Select a date",
    bannerBadge: "Sent for review",
    bannerCase: "Reference: CASE-1824",
    mapAria: "Shipment location map",
    expandedMapAria: "Expanded shipment location map",
  },
  ar: {
    dir: "rtl",
    zoomIn: "تكبير",
    zoomOut: "تصغير",
    zoomCorner: ".leaflet-top.leaflet-right",
    otherCorner: ".leaflet-top.leaflet-left",
    coordinates: /^الدبوس: (24\.12346، \u200e-46\.50000|٢٤٫١٢٣٤٦، \u061c-٤٦٫٥٠٠٠٠)$/,
    mapLocated: "تم تحميل موقعك الحالي. عدّل الدبوس إذا لزم، ثم أكّد الموقع.",
    reschedulePlaceholder: "اختر تاريخًا",
    bannerBadge: "أُرسل للمراجعة",
    bannerCase: "رقم المرجع: CASE-1824",
    mapAria: "خريطة موقع الشحنة",
    expandedMapAria: "خريطة موقع الشحنة المكبرة",
  },
} as const;

async function markMountedDocument(page: Page) {
  await page.evaluate(() => {
    (window as Window & { __langSwitchMounted?: boolean }).__langSwitchMounted = true;
  });
}

async function expectNoReload(page: Page) {
  const stillMounted = await page.evaluate(
    () => (window as Window & { __langSwitchMounted?: boolean }).__langSwitchMounted === true,
  );
  expect(stillMounted).toBe(true);
}

async function assertBoxesDoNotOverlap(a: Locator, b: Locator, label: string) {
  const boxA = await a.boundingBox();
  const boxB = await b.boundingBox();
  expect(boxA, `${label}: missing first bounding box`).not.toBeNull();
  expect(boxB, `${label}: missing second bounding box`).not.toBeNull();
  if (!boxA || !boxB) return;
  const intersects = !(
    boxA.x + boxA.width <= boxB.x
    || boxB.x + boxB.width <= boxA.x
    || boxA.y + boxA.height <= boxB.y
    || boxB.y + boxB.height <= boxA.y
  );
  expect(intersects, `${label}: controls overlap (${JSON.stringify({ boxA, boxB })})`).toBe(false);
}

async function assertDocumentLabels(documents: Locator, locale: "en" | "ar") {
  const fields = documents.locator('input[type="file"]');
  await expect(fields).toHaveCount(DOCUMENT_LABELS.length);
  for (const [index, entry] of DOCUMENT_LABELS.entries()) {
    const field = fields.nth(index);
    const labelSpan = documents.locator("[data-driver-documents-fields] label span").nth(index);
    await expect(field).toBeVisible();
    await expect(labelSpan).toHaveText(entry[locale]);
    await expect(field).toHaveAccessibleName(entry[locale]);
    await expect(field).toHaveAttribute("data-document-type", entry.code);
    await expect(documents.getByText(entry.code, { exact: true })).toBeHidden();
  }
}

async function assertMapControlsForLocale(
  mapContainer: Locator,
  toggleButton: Locator,
  locale: "en" | "ar",
  expectedAria: string,
) {
  const expected = TRACKING_LOCALE_EXPECTATIONS[locale];
  await expect(mapContainer).toHaveAttribute("aria-label", expectedAria);

  const zoomIn = mapContainer.locator(".leaflet-control-zoom-in");
  const zoomOut = mapContainer.locator(".leaflet-control-zoom-out");
  await expect(zoomIn).toBeVisible();
  await expect(zoomOut).toBeVisible();
  await expect(zoomIn).toHaveAttribute("title", expected.zoomIn);
  await expect(zoomIn).toHaveAttribute("aria-label", expected.zoomIn);
  await expect(zoomOut).toHaveAttribute("title", expected.zoomOut);
  await expect(zoomOut).toHaveAttribute("aria-label", expected.zoomOut);
  await expect(mapContainer.getByRole("button", { name: expected.zoomIn, exact: true })).toBeVisible();
  await expect(mapContainer.getByRole("button", { name: expected.zoomOut, exact: true })).toBeVisible();

  await expect(mapContainer.locator(`${expected.zoomCorner} .leaflet-control-zoom`)).toHaveCount(1);
  await expect(mapContainer.locator(`${expected.otherCorner} .leaflet-control-zoom`)).toHaveCount(0);

  await assertBoxesDoNotOverlap(
    mapContainer.locator(".leaflet-control-zoom"),
    toggleButton,
    `${locale} zoom vs inline-end map toggle`,
  );
}

test.describe("landing and tracking in-place language switch (#1824)", () => {
  test("re-binds driver document labels, notes, and statuses across EN -> AR -> EN without losing input", async ({ page }) => {
    await patchRuntimeConfig(page, {
      driverApplicationStatusEndpoint: LANDING_DRIVER_STATUS_ENDPOINT_MOCK,
      driverApplicationDocumentsEndpoint: "/__driver-documents",
      turnstileSiteKey: "",
    });
    await mockDriverStatusEndpoint(page, routePayload({
      ok: true,
      status: "pending",
      application_state: "additional_documents_requested",
      review_reason: "Check photo clarity",
      requested_documents: DOCUMENT_LABELS.map(({ code }) => code),
    }));

    await page.goto("/drivers/apply?motion=off");
    const statusForm = page.locator("[data-driver-status-form]");
    await statusForm.locator('input[name="status_token"]').fill("token-lang-switch-1824");
    await statusForm.locator('button[type="submit"]').click();

    const documents = page.locator("[data-driver-documents-form]");
    await expect(documents).toBeVisible();
    await documents.locator("#driver-return-file-0").setInputFiles({
      name: "license.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.4\n"),
    });
    await documents.locator('textarea[name="note"]').fill("Uploaded clear scan");
    await markMountedDocument(page);

    const assertDriverLocale = async (locale: "en" | "ar") => {
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
      await assertDocumentLabels(documents, locale);
      await expect(page.locator("[data-driver-review-note]")).toHaveText(
        locale === "ar" ? "ملاحظة المراجع: Check photo clarity" : "Reviewer note: Check photo clarity",
      );
      await expect(page.locator("[data-driver-status-token-note]")).toHaveText(
        locale === "ar"
          ? "تم حفظ رمز الحالة أدناه. احتفظ به للمتابعة لاحقًا."
          : "Status token saved below. Keep it for future follow-up.",
      );
      await expect(page.locator("[data-driver-status-lookup]")).toHaveText(
        locale === "ar" ? "مطلوب مستندات إضافية" : "Additional documents requested",
      );
      const selectedFileName = await documents.locator("#driver-return-file-0").evaluate(
        (input: HTMLInputElement) => input.files?.[0]?.name ?? "",
      );
      expect(selectedFileName).toBe("license.pdf");
      await expect(documents.locator('textarea[name="note"]')).toHaveValue("Uploaded clear scan");
    };

    await assertDriverLocale("en");

    await page.locator("[data-lang-toggle]").click();
    await expectNoReload(page);
    await assertDriverLocale("ar");

    await page.locator("[data-lang-toggle]").click();
    await expectNoReload(page);
    await assertDriverLocale("en");
  });

  test("re-binds fallback driver document type label and pending status across AR -> EN -> AR", async ({ page }) => {
    await patchRuntimeConfig(page, {
      driverApplicationStatusEndpoint: LANDING_DRIVER_STATUS_ENDPOINT_MOCK,
      driverApplicationDocumentsEndpoint: "/__driver-documents",
      turnstileSiteKey: "",
    });
    await mockDriverStatusEndpoint(page, routePayload({
      ok: true,
      status: "pending",
      application_state: "additional_documents_requested",
      requested_documents: [],
      document_return_attempt: { state: "reserved", retry_key: "retry-1824" },
    }));

    await page.goto("/ar/drivers/apply?motion=off");
    const statusForm = page.locator("[data-driver-status-form]");
    await statusForm.locator('input[name="status_token"]').fill("token-fallback-1824");
    await statusForm.locator('button[type="submit"]').click();

    const documents = page.locator("[data-driver-documents-form]");
    await expect(documents).toBeVisible();
    await markMountedDocument(page);

    const assertFallbackLocale = async (locale: "en" | "ar") => {
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(documents.locator('label[for="driver-return-type"] span')).toHaveText(
        locale === "ar" ? "نوع المستند" : "Document type",
      );
      await expect(documents.locator("#driver-return-type")).toHaveAccessibleName(
        locale === "ar" ? "نوع المستند" : "Document type",
      );
      await expect(documents.locator('label[for="driver-return-file-0"] span')).toHaveText(
        locale === "ar" ? "ملف المستند" : "Document file",
      );
      await expect(documents.locator("#driver-return-file-0")).toHaveAccessibleName(
        locale === "ar" ? "ملف المستند" : "Document file",
      );
      await expect(page.locator("[data-driver-documents-status]")).toHaveText(
        locale === "ar"
          ? "لم يتم تأكيد الإيصال بعد. استخدم الزر للتحقق مجددًا دون بدء إرسال آخر."
          : "Receipt not confirmed yet. Use this button again to check; do not start another submission.",
      );
    };

    await assertFallbackLocale("ar");

    await page.locator("[data-lang-toggle]").click();
    await expectNoReload(page);
    await assertFallbackLocale("en");

    await page.locator("[data-lang-toggle]").click();
    await expectNoReload(page);
    await assertFallbackLocale("ar");
  });

  for (const startLocale of ["en", "ar"] as const) {
    const oppositeLocale = startLocale === "en" ? "ar" : "en";

    test(`updates mounted tracking maps, zoom corners, and dynamic controls across ${startLocale} -> ${oppositeLocale} -> ${startLocale}`, async ({ page }) => {
      await patchRuntimeConfig(page, {
        trackingEndpoint: LANDING_TRACKING_ENDPOINT_MOCK,
        turnstileSiteKey: "",
      });
      await mockTrackingEndpoint(page, async (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname.endsWith("/lookup")) {
          await routePayload({ ok: true, step: "verify", verification: { phone_digits: 3 } })(route);
        } else if (pathname.endsWith("/verify")) {
          await routePayload({
            ok: true,
            session_token: "sess-lang-switch-1824",
            tracking: {
              shipment: {
                tracking_number: "TRK-2026-1824",
                status: "in_transit",
                service_type: "delivery",
              },
              timeline: [],
              actions: {
                reschedule: { enabled: true, available_dates: ["2026-03-08", "2026-03-09"] },
                location_change: { enabled: true, requires_map_pin: true },
              },
            },
          })(route);
        } else if (pathname.endsWith("/request")) {
          await routePayload({ ok: true, outcome: "pending_review", support_case_id: "CASE-1824" })(route);
        } else {
          await routePayload({ ok: false, error: { code: "not_found" } }, 404)(route);
        }
      });

      await page.goto(`${startLocale === "ar" ? "/ar" : ""}/track/?motion=off`);
      await page.locator('[data-track-lookup-form] input[name="reference"]').filter({ visible: true }).fill("TRK-2026-1824");
      await page.locator('[data-track-lookup-form] button[type="submit"]').click();
      await page.locator('[data-track-verify-form] input[name="phone_last3"]').fill("123");
      await page.locator('[data-track-verify-form] button[type="submit"]').click();
      await expect(page.locator('[data-track-stage="results"]')).toBeVisible();

      // Trigger a request outcome banner and then select a reschedule date to verify both survive language switches.
      await openTrackingChange(page, "reschedule");
      await page.locator("[data-track-date-select]").selectOption("2026-03-08");
      await page.locator('[data-track-reschedule-form] button[type="submit"]').click();
      await expect(page.locator("[data-track-request-banner]")).toBeVisible();
      await page.locator("[data-track-date-select]").selectOption("2026-03-09");

      // Mount both inline and expanded maps with a placed pin and map status before switching languages.
      await openTrackingChange(page, "location");
      await page.locator("[data-track-map-locate]").filter({ visible: true }).click();
      await expect(page.locator("[data-track-map-value] bdi")).toHaveCount(2);
      await expect(page.locator("[data-track-map-status]")).toBeVisible();

      const inlineMap = page.locator("[data-track-map-picker]");
      const expandedMap = page.locator("[data-track-map-picker-expanded]");
      await page.locator("[data-track-map-expand]").click();
      await expect(expandedMap).toBeVisible();
      await assertMapControlsForLocale(
        expandedMap,
        page.locator("[data-track-map-close]"),
        startLocale,
        TRACKING_LOCALE_EXPECTATIONS[startLocale].expandedMapAria,
      );
      await page.locator("[data-track-map-close]").click();
      await expect(page.locator("[data-track-map-overlay]")).toBeHidden();

      await markMountedDocument(page);

      const assertTrackingLocale = async (locale: "en" | "ar") => {
        const expected = TRACKING_LOCALE_EXPECTATIONS[locale];
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        await expect(page.locator("html")).toHaveAttribute("dir", expected.dir);

        await assertMapControlsForLocale(
          inlineMap,
          page.locator("[data-track-map-expand]"),
          locale,
          expected.mapAria,
        );
        await expect(page.locator("[data-track-map-value]")).toHaveText(expected.coordinates);
        await expect(page.locator("[data-track-map-value] bdi")).toHaveCount(2);
        await expect(page.locator("[data-track-map-status]")).toHaveText(expected.mapLocated);

        const dateSelect = page.locator("[data-track-date-select]");
        await expect(dateSelect).toHaveValue("2026-03-09");
        await expect(dateSelect.locator("option").first()).toHaveText(expected.reschedulePlaceholder);

        await expect(page.locator("[data-track-request-banner]")).toBeVisible();
        await expect(page.locator("[data-track-request-banner-badge]")).toHaveText(expected.bannerBadge);
        await expect(page.locator("[data-track-request-banner-case]")).toContainText(expected.bannerCase);

        await page.locator("[data-track-map-expand]").click();
        await expect(expandedMap).toBeVisible();
        await assertMapControlsForLocale(
          expandedMap,
          page.locator("[data-track-map-close]"),
          locale,
          expected.expandedMapAria,
        );
        await page.locator("[data-track-map-close]").click();
        await expect(page.locator("[data-track-map-overlay]")).toBeHidden();
      };

      await assertTrackingLocale(startLocale);

      await page.locator("[data-lang-toggle]").click();
      await expectNoReload(page);
      await assertTrackingLocale(oppositeLocale);

      await page.locator("[data-lang-toggle]").click();
      await expectNoReload(page);
      await assertTrackingLocale(startLocale);
    });
  }
});
