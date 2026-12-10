import {
  formatCapabilityDenied,
  formatUiError,
  getCapabilityDenial,
  isolateForLocale,
} from "../../packages/ui/src/utils";

// #1624: the capability-denial notice follows the app language, and classification reads the original error.
// The Arabic formatUiError and page checks that fail on main live in capability-denial-arabic.test.tsx.
describe("capability-denial notice in the app language", () => {
  const previousLocale = process.env.NEXT_PUBLIC_LOCALE;
  const deniedWithKey = new Error("Backend capability denied: settings.request.write; token=synthetic-short");
  const deniedWithoutKey = { code: "P0001", message: "Capability denied" };

  afterEach(() => {
    if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
  });

  test("English names the permission in English and never shows the capability key", () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    expect(getCapabilityDenial(deniedWithKey)).toEqual({ capability: "settings.request.write" });
    expect(formatUiError(deniedWithKey, "Try again.")).toBe("You do not have permission for this action. Ask your organization admin for access.");
    expect(formatUiError(deniedWithoutKey, "Try again.")).toBe("You do not have permission for this action. Ask your organization admin for access.");
    expect(formatCapabilityDenied("fleet.write", "Try again.")).toBe(
      "You do not have the fleet update permission. Ask your organization admin for access.",
    );
  });

  test("Arabic classifies the same error, isolates keys in the shared helper and names the permission in Arabic", () => {
    process.env.NEXT_PUBLIC_LOCALE = "ar";
    expect(getCapabilityDenial(deniedWithKey)).toEqual({ capability: "settings.request.write" });
    expect(getCapabilityDenial(deniedWithoutKey)).toEqual({ capability: null });
    expect(isolateForLocale("fleet.write")).toBe("\u2066fleet.write\u2069");
    expect(isolateForLocale("fleet.write", "en")).toBe("fleet.write");
    expect(formatCapabilityDenied("fleet.write", "حاول مرة أخرى.")).toBe("ليس لديك إذن تحديث الأسطول. اطلب الوصول من مسؤول مؤسستك.");
  });

  test("other errors are not classified as capability denials", () => {
    process.env.NEXT_PUBLIC_LOCALE = "ar";
    expect(getCapabilityDenial(new Error("Synthetic read failure"))).toBeNull();
    expect(getCapabilityDenial({ code: "42501", message: "permission denied for table synthetic_rows" })).toBeNull();
  });
});
