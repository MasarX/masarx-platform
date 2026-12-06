import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import {
  formatMobileV2DriverApplicationStatusCopy,
  type MobileV2DriverApplicationStatus,
} from "../../../apps/fieldops/src/mobile-v2-driver-signup";
import { DEFAULT_PUSH_BATCHING_POLICY, flushPushBatch, type PushPayload } from "../../../apps/fieldops/src/mobile-push-batching";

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

describe("push digest", () => {
  const pending = (titles: string[]): PushPayload[] =>
    titles.map((title, index) => ({ id: `p-${index}`, title, body: "-", receivedAt: index }));

  test("Arabic digest has an Arabic title with Arabic digits and an Arabic list of titles", () => {
    const { digest } = flushPushBatch({ pending: pending(["أ", "ب"]), lastFlushAt: 0 }, DEFAULT_PUSH_BATCHING_POLICY, 10, AR_STRINGS);
    expect(digest?.title).toBe("تنبيهات جديدة: ٢");
    expect(digest?.body).toBe("أ وب");
  });

  test("English digest keeps its title and lists the first three titles", () => {
    const { digest } = flushPushBatch({ pending: pending(["A", "B", "C", "D"]), lastFlushAt: 0 }, DEFAULT_PUSH_BATCHING_POLICY, 10);
    expect(digest?.title).toBe("4 new alerts");
    expect(digest?.body).toBe("A, B, C");
  });
});
