import { expect, test } from "@playwright/test";
import { LANDING_DRIVER_STATUS_ENDPOINT_MOCK, mockDriverStatusEndpoint, patchRuntimeConfig, routePayload } from "./helpers";

const documentLabels = [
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
];

for (const locale of ["en", "ar"] as const) {
  test(`requested document fields have localized labels and retain their codes (${locale})`, async ({ page }) => {
    await patchRuntimeConfig(page, {
      driverApplicationStatusEndpoint: LANDING_DRIVER_STATUS_ENDPOINT_MOCK,
      turnstileSiteKey: "",
    });
    await mockDriverStatusEndpoint(page, routePayload({
      ok: true,
      status: "pending",
      application_state: "additional_documents_requested",
      requested_documents: documentLabels.map(({ code }) => code),
    }));

    await page.goto(`${locale === "ar" ? "/ar" : ""}/drivers/apply?motion=off`);
    const status = page.locator("[data-driver-status-form]");
    await status.locator('input[name="status_token"]').fill("token-document-labels");
    await status.locator('button[type="submit"]').click();

    const documents = page.locator("[data-driver-documents-form]");
    const fields = documents.locator('input[type="file"]');
    await expect(fields).toHaveCount(documentLabels.length);
    for (const [index, entry] of documentLabels.entries()) {
      const field = fields.nth(index);
      await expect(field).toBeVisible();
      await expect(field).toHaveAccessibleName(entry[locale]);
      await expect(field).toHaveAttribute("data-document-type", entry.code);
      await expect(documents.getByText(entry.code, { exact: true })).toBeHidden();
    }
  });
}
