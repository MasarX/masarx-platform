import {
  formatCapabilityDenied,
  formatUiError,
  getCapabilityDenial,
} from "../../packages/ui/src/utils";

// #1624: the capability-denial notice follows the app language, and classification reads the original error.
describe("capability-denial notice in the app language", () => {
  const previousLocale = process.env.NEXT_PUBLIC_LOCALE;
  const deniedWithKey = new Error("Backend capability denied: settings.request.write; token=synthetic-short");
  const deniedWithoutKey = { code: "P0001", message: "Capability denied" };

  afterEach(() => {
    if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
  });

  test("English shows the English prefix and the capability", () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    expect(getCapabilityDenial(deniedWithKey)).toEqual({ capability: "settings.request.write" });
    expect(formatUiError(deniedWithKey, "Try again.")).toBe("Capability denied: settings.request.write");
    expect(formatUiError(deniedWithoutKey, "Try again.")).toBe("Capability denied");
    expect(formatCapabilityDenied("fleet.write", "Try again.")).toBe("Capability denied: fleet.write");
  });

  test("Arabic shows the Arabic prefix and the isolated capability", () => {
    process.env.NEXT_PUBLIC_LOCALE = "ar";
    expect(getCapabilityDenial(deniedWithKey)).toEqual({ capability: "settings.request.write" });
    expect(formatUiError(deniedWithKey, "حاول مرة أخرى.")).toBe("الصلاحية مرفوضة: ⁦settings.request.write⁩");
    expect(formatUiError(deniedWithoutKey, "حاول مرة أخرى.")).toBe("الصلاحية مرفوضة");
    expect(formatCapabilityDenied("fleet.write", "حاول مرة أخرى.")).toBe("الصلاحية مرفوضة: ⁦fleet.write⁩");
  });

  test("other errors are not classified as capability denials", () => {
    process.env.NEXT_PUBLIC_LOCALE = "ar";
    expect(getCapabilityDenial(new Error("Synthetic read failure"))).toBeNull();
    expect(getCapabilityDenial({ code: "42501", message: "permission denied for table synthetic_rows" })).toBeNull();
  });
});
