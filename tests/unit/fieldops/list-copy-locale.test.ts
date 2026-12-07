import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import {
  formatMobileV2DriverApplicationStatusCopy,
  type MobileV2DriverApplicationStatus,
} from "../../../apps/fieldops/src/mobile-v2-driver-signup";

// #1446: sentences that hold a list come from the catalogs, with the list in the catalog's language.
// Expected values are hand-written literals (QA ruling on #1446), never built with the helpers.
const documentsRequested = (documents: string[]) =>
  ({
    status: "pending",
    applicationState: "additional_documents_requested",
    requestedDocuments: documents,
  }) as unknown as MobileV2DriverApplicationStatus;

describe("driver application status copy", () => {
  test("Arabic lists the requested documents with the Arabic list pattern", () => {
    expect(formatMobileV2DriverApplicationStatusCopy(documentsRequested(["رخصة القيادة", "استمارة المركبة"]), AR_STRINGS)).toBe(
      "طُلبت مستندات إضافية: رخصة القيادة واستمارة المركبة. راجع بريد طلبك.",
    );
    expect(formatMobileV2DriverApplicationStatusCopy(documentsRequested([]), AR_STRINGS)).toBe(
      "طُلبت مستندات إضافية. راجع بريد طلبك.",
    );
    expect(formatMobileV2DriverApplicationStatusCopy(null, AR_STRINGS)).toBe("تحديث الحالة قيد الانتظار.");
  });

  test("English keeps its sentence and comma", () => {
    expect(formatMobileV2DriverApplicationStatusCopy(documentsRequested(["driver_license", "vehicle_registration"]), EN_STRINGS)).toBe(
      "More documents requested: driver_license, vehicle_registration. Check your application email.",
    );
  });
});
