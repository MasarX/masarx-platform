/** @jest-environment jsdom */
// #302: FieldOps V2 KYC onboarding screens (docs, vehicle registration, and
// vehicle photos) localize all visible copy, field labels, placeholders,
// status chips, counts, and accessibility names in en-SA, ar-SA (Arabic-Indic
// digits + RTL), and ar-AE (Latin digits + RTL) with zero English leakage in
// Arabic and proper RTL/LTR bidi isolation.
import * as React from "react";
import { cleanup, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import {
  AR_STRINGS,
  EN_STRINGS,
  formatFieldOpsTemplate,
  formatFieldOpsVehicleState,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "../../../apps/fieldops/src/i18n";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2LocaleCode,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { formatMobileV2Number } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import {
  MobileV2KycDocsScreen,
  type MobileV2KycDocSpec,
} from "../../../apps/fieldops/src/mobile-v2-kyc-docs-screen";
import {
  MobileV2KycVehiclePhotosScreen,
  type MobileV2VehicleAngle,
} from "../../../apps/fieldops/src/mobile-v2-kyc-vehicle-photos-screen";
import { MobileV2KycVehicleScreen } from "../../../apps/fieldops/src/mobile-v2-kyc-vehicle-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(
  require.resolve("react", {
    paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")],
  }),
  () => jest.requireActual("react"),
);
jest.mock(
  require.resolve("expo-camera", {
    paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")],
  }),
  () => ({
    CameraView: () => null,
    useCameraPermissions: () => [null, jest.fn()],
  }),
);
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return {
    __esModule: true,
    default: Shape,
    Circle: Shape,
    Defs: Shape,
    G: Shape,
    Path: Shape,
    Pattern: Shape,
    Rect: Shape,
    Text: Shape,
  };
});

const theme = MOBILE_V2_THEMES.light;
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

function renderIn(locale: string, child: React.ReactElement) {
  return render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: {
        ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
        locale: locale as MobileV2LocaleCode,
        direction: resolveDirectionForLocale(resolveLocaleCode(locale)),
      },
      children: child,
    }),
  );
}

function collectVisibleAndAccessibleNodes(): string[] {
  const values: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const trimmed = (node.textContent ?? "").trim();
    if (trimmed.length > 0) values.push(trimmed);
  }
  for (const el of Array.from(document.body.querySelectorAll("[aria-label], [placeholder]"))) {
    const label = el.getAttribute("aria-label")?.trim();
    if (label) values.push(label);
    const placeholder = el.getAttribute("placeholder")?.trim();
    if (placeholder) values.push(placeholder);
  }
  return values;
}

function untranslatedLatinNodes(): string[] {
  return collectVisibleAndAccessibleNodes().filter((value) => /[A-Za-z]{2,}/.test(value));
}

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe("FieldOps i18n catalog parity for KYC onboarding screens (#302)", () => {
  test.each([
    "kycOnboarding",
    "kycDocsScreen",
    "kycVehicleScreen",
    "kycVehiclePhotosScreen",
  ] as const)(
    "EN and AR catalogs define identical keys and placeholders for %s with clean Arabic copy",
    (section) => {
      const en = EN_STRINGS[section] as Readonly<Record<string, string>>;
      const ar = AR_STRINGS[section] as Readonly<Record<string, string>>;
      expect(Object.keys(ar).sort()).toEqual(Object.keys(en).sort());
      for (const [key, value] of Object.entries(ar)) {
        const enValue = en[key] ?? "";
        expect(value.trim().length).toBeGreaterThan(0);
        const enPlaceholders = [...enValue.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
        const arPlaceholders = [...value.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
        expect(arPlaceholders).toEqual(enPlaceholders);
        const stripped = value.replace(/\{[A-Za-z0-9_]+\}/g, "");
        expect(stripped).not.toMatch(/[A-Za-z]{2,}/);
        expect(stripped).not.toMatch(/[٠-٩]/);
      }
    },
  );
});

describe("MobileV2KycDocsScreen localization (#302)", () => {
  const enDocs: ReadonlyArray<MobileV2KycDocSpec> = [
    {
      key: "idDoc",
      icon: "id",
      title: "National ID / Iqama",
      sub: "Front side photo",
      hint: "Keep all corners visible",
      status: "pending",
      required: true,
    },
    {
      key: "licenseDoc",
      icon: "doc",
      title: "Driving licence",
      sub: "Valid 6+ months",
      status: "uploaded",
      required: true,
    },
    {
      key: "iqamaDoc",
      icon: "doc",
      title: "Work permit",
      sub: "Front and back",
      status: "rejected",
      required: false,
    },
  ];
  const arDocs: ReadonlyArray<MobileV2KycDocSpec> = [
    {
      key: "idDoc",
      icon: "id",
      title: "الهوية الوطنية / الإقامة",
      sub: "صورة الجهة الأمامية",
      hint: "أظهر جميع الزوايا بوضوح",
      status: "pending",
      required: true,
    },
    {
      key: "licenseDoc",
      icon: "doc",
      title: "رخصة القيادة",
      sub: "سارية لأكثر من ستة أشهر",
      status: "uploaded",
      required: true,
    },
    {
      key: "iqamaDoc",
      icon: "doc",
      title: "تصريح العمل",
      sub: "الأمام والخلف",
      status: "rejected",
      required: false,
    },
  ];

  test.each([
    ["en-SA", EN_STRINGS, "ltr", false],
    ["ar-SA", AR_STRINGS, "rtl", true],
    ["ar-AE", AR_STRINGS, "rtl", true],
  ] as const)(
    "renders localized docs copy, status chips, tips, and accessibility labels in %s",
    (locale, strings, dir, assertNoLatin) => {
      const copy = strings.kycDocsScreen;
      const shared = strings.kycOnboarding;
      const docs = assertNoLatin ? arDocs : enDocs;
      const view = renderIn(
        locale,
        React.createElement(MobileV2KycDocsScreen, {
          theme,
          locale,
          docs,
          onScan: jest.fn(),
          onUpload: jest.fn(),
          onContinue: jest.fn(),
        }),
      );

      const nodes = collectVisibleAndAccessibleNodes();
      expect(nodes).toContain(copy.whyWeCollectTitle);
      expect(nodes).toContain(copy.whyWeCollectBody);
      expect(nodes).toContain(copy.statusRequired);
      expect(nodes).toContain(copy.statusInReview);
      expect(nodes).toContain(copy.statusRejected);
      expect(nodes).toContain(copy.scanWithCameraCta);
      expect(nodes).toContain(shared.uploadCta);
      expect(nodes).toContain(copy.inReviewNotice);
      expect(nodes).toContain(
        formatFieldOpsTemplate(copy.scanDocA11y, { title: docs[0]!.title }, locale),
      );
      expect(nodes).toContain(
        formatFieldOpsTemplate(copy.uploadDocA11y, { title: docs[0]!.title }, locale),
      );
      expect(nodes).toContain(copy.tipsHeading);
      expect(nodes).toContain(copy.tipFlatSurface);
      expect(nodes).toContain(copy.tipNaturalLight);
      expect(nodes).toContain(copy.uploadRequiredCta);
      expect(nodes).toContain(copy.uploadRequiredA11y);
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatinNodes()).toEqual([]);
      } else {
        expect(nodes.some((n) => /[\u2068\u2069]/.test(n))).toBe(false);
      }
    },
  );

  test("falls back to theme context locale and renders approved continue CTA in Arabic", () => {
    const view = renderIn(
      "ar-SA",
      React.createElement(MobileV2KycDocsScreen, {
        theme,
        docs: [
          {
            key: "idDoc",
            icon: "id",
            title: "الهوية الوطنية",
            sub: "الجهة الأمامية",
            status: "approved",
            required: true,
          },
        ],
        onScan: jest.fn(),
        onUpload: jest.fn(),
        onContinue: jest.fn(),
      }),
    );

    const nodes = collectVisibleAndAccessibleNodes();
    expect(nodes).toContain(AR_STRINGS.kycDocsScreen.statusApproved);
    expect(nodes).toContain(AR_STRINGS.kycDocsScreen.continueCta);
    expect(nodes).toContain(AR_STRINGS.kycDocsScreen.continueA11y);
    expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe("rtl");
    expect(untranslatedLatinNodes()).toEqual([]);
  });
});

describe("MobileV2KycVehicleScreen localization (#302)", () => {
  test.each([
    ["en-SA", EN_STRINGS, "ltr", false, false, "XXX-0000"],
    ["ar-SA", AR_STRINGS, "rtl", true, false, "أ ب ج-\u2068٠٠٠٠\u2069"],
    ["ar-AE", AR_STRINGS, "rtl", true, true, "أ ب ج-\u20680000\u2069"],
  ] as const)(
    "renders localized vehicle form, placeholder digits, notice, and CTA in %s",
    (locale, strings, dir, assertNoLatin, assertLatinDigits, expectedPlaceholder) => {
      const copy = strings.kycVehicleScreen;
      const shared = strings.kycOnboarding;
      const view = renderIn(
        locale,
        React.createElement(MobileV2KycVehicleScreen, {
          theme,
          locale,
          istimaraStatus: "pending",
          plate: "",
          vin: "",
          year: "",
          model: "",
          onScanIstimara: jest.fn(),
          onUploadIstimara: jest.fn(),
          onPlateChange: jest.fn(),
          onVinChange: jest.fn(),
          onYearChange: jest.fn(),
          onModelChange: jest.fn(),
          onSubmit: jest.fn(),
        }),
      );

      const nodes = collectVisibleAndAccessibleNodes();
      expect(nodes).toContain(copy.cardTitle);
      expect(nodes).toContain(copy.statusRequired);
      expect(nodes).toContain(copy.tapToScan);
      expect(nodes).toContain(copy.scanCardCta);
      expect(nodes).toContain(copy.scanCardA11y);
      expect(nodes).toContain(shared.uploadCta);
      expect(nodes).toContain(copy.uploadDocA11y);
      expect(nodes).toContain(copy.plateLabel);
      expect(nodes).toContain(copy.plateA11y);
      expect(nodes).toContain(expectedPlaceholder);
      expect(nodes).toContain(copy.yearLabel);
      expect(nodes).toContain(copy.yearA11y);
      expect(nodes).toContain(copy.makeModelLabel);
      expect(nodes).toContain(copy.makeModelA11y);
      expect(nodes).toContain(copy.vinLabel);
      expect(nodes).toContain(copy.vinA11y);
      expect(nodes).toContain(copy.fieldsNotice);
      expect(nodes).toContain(copy.submitCta);
      expect(nodes).toContain(copy.submitA11y);
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatinNodes()).toEqual([]);
      } else {
        expect(nodes.some((n) => /[\u2068\u2069]/.test(n))).toBe(false);
      }
      if (assertLatinDigits) {
        expect(nodes.some((n) => /[٠-٩]/.test(n))).toBe(false);
      }
    },
  );

  test("renders approved status, LTR-isolated plate readback, and localized backend state in Arabic", () => {
    const view = renderIn(
      "ar-SA",
      React.createElement(MobileV2KycVehicleScreen, {
        theme,
        locale: "ar-SA",
        istimaraStatus: "approved",
        plate: "RYD-4421",
        vin: "VF100000042018",
        year: "2024",
        model: "تويوتا هايس",
        latestReadback: {
          vehicleId: "veh-1",
          plate: "RYD-4421",
          state: "submitted",
          decisionLogId: "dec-1",
        },
        onScanIstimara: jest.fn(),
        onUploadIstimara: jest.fn(),
        onPlateChange: jest.fn(),
        onVinChange: jest.fn(),
        onYearChange: jest.fn(),
        onModelChange: jest.fn(),
        onSubmit: jest.fn(),
      }),
    );

    const nodes = collectVisibleAndAccessibleNodes();
    expect(nodes).toContain(AR_STRINGS.kycVehicleScreen.statusApproved);
    expect(nodes).toContain(AR_STRINGS.kycVehicleScreen.capturedHint);
    expect(nodes).toContain(AR_STRINGS.kycVehicleScreen.updateConfirmedTitle);
    expect(nodes).toContain("RYD-4421");
    expect(nodes).toContain(
      formatFieldOpsTemplate(
        AR_STRINGS.kycVehicleScreen.readbackState,
        { state: formatFieldOpsVehicleState("submitted", AR_STRINGS) },
        "ar-SA",
      ),
    );
    const ltrPlateNode = Array.from(view.container.querySelectorAll('[dir="ltr"]')).find(
      (el) => el.textContent === "RYD-4421",
    );
    expect(ltrPlateNode).toBeDefined();
  });
});

describe("MobileV2KycVehiclePhotosScreen localization (#302)", () => {
  const enAngles: ReadonlyArray<MobileV2VehicleAngle> = [
    { id: "front", label: "Front", hint: "Plate visible" },
    { id: "rear", label: "Rear", hint: "Plate + tail lights" },
    { id: "left", label: "Left side", hint: "Full length" },
    { id: "right", label: "Right side", hint: "Full length" },
  ];
  const arAngles: ReadonlyArray<MobileV2VehicleAngle> = [
    { id: "front", label: "الأمام", hint: "اللوحة واضحة" },
    { id: "rear", label: "الخلف", hint: "اللوحة والمصابيح الخلفية" },
    { id: "left", label: "الجانب الأيسر", hint: "كامل المركبة" },
    { id: "right", label: "الجانب الأيمن", hint: "كامل المركبة" },
  ];

  test.each([
    ["en-SA", EN_STRINGS, "ltr", false, false, "2", "4"],
    ["ar-SA", AR_STRINGS, "rtl", true, false, "٢", "٤"],
    ["ar-AE", AR_STRINGS, "rtl", true, true, "2", "4"],
  ] as const)(
    "renders localized guidance, angle tiles, and progress counts in %s",
    (locale, strings, dir, assertNoLatin, assertLatinDigits, expectedCaptured, expectedTotal) => {
      const copy = strings.kycVehiclePhotosScreen;
      const angles = assertNoLatin ? arAngles : enAngles;
      const view = renderIn(
        locale,
        React.createElement(MobileV2KycVehiclePhotosScreen, {
          theme,
          locale,
          angles,
          capturedAngleIds: ["front", "rear"],
          onSnap: jest.fn(),
          onSubmit: jest.fn(),
        }),
      );

      const nodes = collectVisibleAndAccessibleNodes();
      const progress = `${expectedCaptured}/${expectedTotal}`;
      expect(nodes).toContain(copy.guidanceBody);
      expect(nodes).toContain(copy.capturedBadge);
      expect(nodes).toContain(copy.tapToCapture);
      expect(nodes).toContain(
        formatFieldOpsTemplate(
          copy.captureAngleA11y,
          { label: angles[0]!.label, hint: angles[0]!.hint },
          locale,
        ),
      );
      expect(nodes).toContain(
        formatFieldOpsTemplate(
          copy.captureAllAnglesCta,
          { total: expectedTotal, progress },
          locale,
        ),
      );
      expect(nodes).toContain(
        formatFieldOpsTemplate(
          copy.captureAllAnglesA11y,
          { total: expectedTotal, captured: expectedCaptured },
          locale,
        ),
      );
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatinNodes()).toEqual([]);
      } else {
        expect(nodes.some((n) => /[\u2068\u2069]/.test(n))).toBe(false);
      }
      if (assertLatinDigits) {
        expect(nodes.some((n) => /[٠-٩]/.test(n))).toBe(false);
      }
    },
  );

  test.each([
    ["en-SA", EN_STRINGS, false, false],
    ["ar-SA", AR_STRINGS, true, false],
    ["ar-AE", AR_STRINGS, true, true],
  ] as const)(
    "renders localized readback confirmation, pluralized photo count, and continue CTA in %s",
    (locale, strings, assertNoLatin, assertLatinDigits) => {
      const copy = strings.kycVehiclePhotosScreen;
      const angles = assertNoLatin ? arAngles : enAngles;
      renderIn(
        locale,
        React.createElement(MobileV2KycVehiclePhotosScreen, {
          theme,
          locale,
          angles,
          capturedAngleIds: ["front", "rear", "left", "right"],
          latestReadback: {
            photoSetId: "ps-1",
            decisionLogId: "dec-1",
            state: "submitted",
            photoCount: 4,
          },
          onSnap: jest.fn(),
          onSubmit: jest.fn(),
          onContinue: jest.fn(),
        }),
      );

      const nodes = collectVisibleAndAccessibleNodes();
      const expectedPhotos = formatFieldOpsTemplate(
        assertNoLatin ? copy.photoCountFew : copy.photoCountOther,
        { count: formatMobileV2Number(4, locale) },
        locale,
      );
      expect(nodes).toContain(copy.updateConfirmedTitle);
      expect(nodes).toContain(
        formatFieldOpsTemplate(
          copy.readbackSummary,
          {
            state: formatFieldOpsVehicleState("submitted", strings),
            photos: expectedPhotos,
          },
          locale,
        ),
      );
      expect(nodes).toContain(copy.continueCleaningCta);
      expect(nodes).toContain(copy.continueCleaningA11y);

      if (assertNoLatin) {
        expect(untranslatedLatinNodes()).toEqual([]);
      } else {
        expect(nodes.some((n) => /[\u2068\u2069]/.test(n))).toBe(false);
      }
      if (assertLatinDigits) {
        expect(nodes.some((n) => /[٠-٩]/.test(n))).toBe(false);
      }
    },
  );
});

describe("Rejected and changed evidence can be sent again", () => {
  const angles: ReadonlyArray<MobileV2VehicleAngle> = [{ id: "front", label: "Front", hint: "Plate visible" }];
  const button = (name: string) =>
    document.querySelector<HTMLElement>(`[aria-label="${name}"]`);

  test("vehicle photos save again when new photos exist, and only then move on", () => {
    const copy = EN_STRINGS.kycVehiclePhotosScreen;
    const onSubmit = jest.fn();
    const onContinue = jest.fn();
    const props = {
      theme,
      locale: "en-SA",
      angles,
      capturedAngleIds: ["front"] as const,
      latestReadback: { photoSetId: "p", decisionLogId: "d", state: "submitted", photoCount: 1 },
      onSnap: jest.fn(),
      onSubmit,
      onContinue,
    };
    const view = renderIn("en-SA", React.createElement(MobileV2KycVehiclePhotosScreen, { ...props, unsavedPhotos: true }));
    button(copy.submitPhotosA11y)!.click();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onContinue).not.toHaveBeenCalled();
    view.unmount();

    renderIn("en-SA", React.createElement(MobileV2KycVehiclePhotosScreen, props));
    button(copy.continueCleaningA11y)!.click();
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  test("rejected photos say so", () => {
    renderIn("ar-SA", React.createElement(MobileV2KycVehiclePhotosScreen, {
      theme,
      locale: "ar-SA",
      angles: [],
      capturedAngleIds: [],
      unsavedPhotos: true,
      latestReadback: { photoSetId: "p", decisionLogId: "d", state: "rejected", photoCount: 1 },
      onSnap: jest.fn(),
      onSubmit: jest.fn(),
    }));
    const nodes = collectVisibleAndAccessibleNodes();
    expect(nodes).toContain(AR_STRINGS.kycVehiclePhotosScreen.retakeTitle);
    expect(nodes).not.toContain(AR_STRINGS.kycVehiclePhotosScreen.updateConfirmedTitle);
  });

  test.each([
    ["rejected", "2024", "Hiace", false],
    ["uploaded", "20", "Hiace", false],
    ["uploaded", "2024", " ", false],
    ["uploaded", "2024", "Hiace", true],
  ] as const)("vehicle details with a %s card, year %s and model %j can be sent: %s", (istimaraStatus, year, model, sendable) => {
    const onSubmit = jest.fn();
    renderIn("en-SA", React.createElement(MobileV2KycVehicleScreen, {
      theme,
      locale: "en-SA",
      istimaraStatus,
      plate: "RYD-4421",
      vin: "VF100000042018",
      year,
      model,
      onScanIstimara: jest.fn(),
      onPlateChange: jest.fn(),
      onVinChange: jest.fn(),
      onYearChange: jest.fn(),
      onModelChange: jest.fn(),
      onSubmit,
    }));
    button(EN_STRINGS.kycVehicleScreen.submitA11y)!.click();
    expect(onSubmit).toHaveBeenCalledTimes(sendable ? 1 : 0);
    // No file picker backs the live screen, so it offers none.
    expect(button(EN_STRINGS.kycVehicleScreen.uploadDocA11y)).toBeNull();
  });
});
