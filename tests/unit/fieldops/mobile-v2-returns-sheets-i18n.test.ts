/** @jest-environment jsdom */
// #302 / #1112: FieldOps V2 Returns screen, Return sheet, and Cash-Drop sheet
// localize all visible labels, placeholders, numbers, currency amounts, and
// accessible names in EN, ar-SA (Arabic-Indic digits + RTL), and ar-AE (Latin
// digits + RTL) with zero English leakage in Arabic and bidi isolation for
// mixed-direction identifiers and amounts.
import * as React from "react";
import { AccessibilityInfo } from "react-native";
import { cleanup, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import {
  AR_STRINGS,
  EN_STRINGS,
  formatFieldOpsTemplate,
  isolateFieldOpsValue,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "../../../apps/fieldops/src/i18n";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2LocaleCode,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import {
  formatMobileV2Amount,
  formatMobileV2CurrencyCompact,
  formatMobileV2Number,
} from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import {
  MobileV2ReturnsScreen,
  type MobileV2ReturnsReadback,
  type MobileV2ReturnsRtoStop,
  type MobileV2ReturnsStop,
} from "../../../apps/fieldops/src/mobile-v2-returns-screen";
import { MobileV2CashDropSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-cash-drop";
import {
  MobileV2ReturnSheet,
  type MobileV2ReturnType,
} from "../../../apps/fieldops/src/mobile-v2-sheet-return";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(
  require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }),
  () => jest.requireActual("react"),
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

function collectVisibleAndAccessibleText(): string[] {
  const values: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    values.push(node.textContent ?? "");
  }
  for (const el of Array.from(document.body.querySelectorAll("[aria-label], [placeholder]"))) {
    const label = el.getAttribute("aria-label");
    if (label) values.push(label);
    const placeholder = el.getAttribute("placeholder");
    if (placeholder) values.push(placeholder);
  }
  return values;
}

function untranslatedLatin(): string[] {
  return collectVisibleAndAccessibleText().filter((value) => /[A-Za-z]{2,}/.test(value));
}

beforeEach(() => {
  // Reduced motion on so MobileV2BottomSheet mounts synchronously without slide timers.
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  jest.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => undefined } as never);
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe("FieldOps i18n catalog parity for Returns and Return/Cash-Drop sheets (#302, #1112)", () => {
  test.each(["returnsScreen", "returnSheet", "cashDropSheet"] as const)(
    "EN and AR catalogs define identical keys for %s with non-empty Arabic copy",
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
        expect(value.replace(/\{[A-Za-z0-9_]+\}/g, "")).not.toMatch(/[A-Za-z]{2,}/);
        expect(key.length).toBeGreaterThan(0);
      }
    },
  );
});

describe("MobileV2ReturnsScreen localization (#302, #1112)", () => {
  const arFailed: ReadonlyArray<MobileV2ReturnsStop> = [
    {
      id: "101",
      seq: 3,
      customer: "أحمد العتيبي",
      addr: "طريق الملك فهد، الرياض",
      parcels: 2,
      failReason: "لم يرد المستلم",
    },
    {
      id: "102",
      seq: 7,
      customer: "سارة القحطاني",
      addr: "حي العليا، الرياض",
      parcels: 1,
      failReason: "العنوان مغلق",
    },
  ];
  const enFailed: ReadonlyArray<MobileV2ReturnsStop> = [
    {
      id: "101",
      seq: 3,
      customer: "Ahmad Al-Otaibi",
      addr: "King Fahd Rd, Riyadh",
      parcels: 2,
      failReason: "No answer",
    },
    {
      id: "102",
      seq: 7,
      customer: "Sara Al-Qahtani",
      addr: "Al Olaya, Riyadh",
      parcels: 1,
      failReason: "Closed",
    },
  ];
  const arReturned: ReadonlyArray<MobileV2ReturnsRtoStop> = [
    { id: "201", stopId: "100", customer: "خالد الحربي", parcels: 1 },
  ];
  const enReturned: ReadonlyArray<MobileV2ReturnsRtoStop> = [
    { id: "201", stopId: "100", customer: "Khalid Al-Harbi", parcels: 1 },
  ];
  const arLatest: MobileV2ReturnsReadback = {
    decisionLogId: "90011223344",
    stopId: "80055667788",
    returnedId: "201",
    customer: "خالد الحربي",
    parcels: 1,
  };
  const enLatest: MobileV2ReturnsReadback = {
    decisionLogId: "90011223344",
    stopId: "80055667788",
    returnedId: "201",
    customer: "Khalid Al-Harbi",
    parcels: 1,
  };

  test.each([
    ["en-SA", EN_STRINGS.returnsScreen, "ltr", false, false, "3", "4", "1,250"],
    ["ar-SA", AR_STRINGS.returnsScreen, "rtl", true, false, "٣", "٤", "١٬٢٥٠"],
    ["ar-AE", AR_STRINGS.returnsScreen, "rtl", true, true, "3", "4", "1,250"],
  ] as const)(
    "renders populated returns screen with localized copy, digits, currency, and direction in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedStops, expectedParcels, expectedCodDigits) => {
      const view = renderIn(
        locale,
        React.createElement(MobileV2ReturnsScreen, {
          theme,
          locale,
          failed: assertNoLatin ? arFailed : enFailed,
          returned: assertNoLatin ? arReturned : enReturned,
          latestReturn: assertNoLatin ? arLatest : enLatest,
          returningStopId: "102",
          codCollected: 1250,
          currency: "AED",
          onMarkReturned: jest.fn(),
          onScanPress: jest.fn(),
          onCashDropPress: jest.fn(),
        }),
      );

      const joined = collectVisibleAndAccessibleText().join(" ");
      expect(joined).toContain(copy.bringBackToHub);
      expect(joined).toContain(expectedStops);
      expect(joined).toContain(expectedParcels);
      expect(joined).toContain(copy.scan);
      expect(joined).toContain(copy.scanParcelA11y);
      expect(joined).toContain(copy.markReturned);
      expect(joined).toContain(copy.saving);
      expect(joined).toContain(copy.returnedBadge);
      expect(joined).toContain(copy.latestReturnSaved);
      expect(joined).toContain(copy.openCashDropA11y);
      expect(joined).toContain(expectedCodDigits);
      expect(joined).toContain(
        formatFieldOpsTemplate(
          copy.cashDropCta,
          { amount: formatMobileV2CurrencyCompact(1250, "AED", { locale }) },
          locale,
        ),
      );
      expect(joined).toContain(
        formatFieldOpsTemplate(
          copy.failedDeliveryHeading,
          { count: formatMobileV2Number(2, locale) },
          locale,
        ),
      );
      expect(joined).toContain(
        formatFieldOpsTemplate(
          copy.returnedHeading,
          { count: formatMobileV2Number(1, locale) },
          locale,
        ),
      );
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(joined).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(/[٠-٩]/);
      }
    },
  );

  test.each([
    ["en-SA", EN_STRINGS.returnsScreen, false],
    ["ar-SA", AR_STRINGS.returnsScreen, true],
    ["ar-AE", AR_STRINGS.returnsScreen, true],
  ] as const)("renders localized empty state in %s", (locale, copy, assertNoLatin) => {
    renderIn(
      locale,
      React.createElement(MobileV2ReturnsScreen, {
        theme,
        locale,
        failed: [],
        returned: [],
        codCollected: 0,
        currency: "AED",
        onMarkReturned: jest.fn(),
      }),
    );

    const joined = collectVisibleAndAccessibleText().join(" ");
    expect(joined).toContain(copy.emptyTitle);
    expect(joined).toContain(copy.emptyBody);
    if (assertNoLatin) {
      expect(untranslatedLatin()).toEqual([]);
    }
  });

  test("isolates Latin identifiers and SAR amounts with bidi markers only in Arabic", () => {
    renderIn(
      "ar-SA",
      React.createElement(MobileV2ReturnsScreen, {
        theme,
        locale: "ar-SA",
        failed: [],
        returned: [{ id: "RTO-9988", stopId: "STP-55667788", customer: "خالد", parcels: 1 }],
        latestReturn: {
          decisionLogId: "DEC-11223344",
          stopId: "STP-55667788",
          returnedId: "RTO-9988",
          customer: "خالد",
          parcels: 1,
        },
        codCollected: 450,
        currency: "SAR",
        onMarkReturned: jest.fn(),
      }),
    );

    const arText = document.body.textContent ?? "";
    expect(arText).toContain("\u2068RTO-9988\u2069");
    expect(arText).toContain("\u2068DEC-1122\u2069");
    expect(arText).toContain("\u2068STP-5566\u2069");
    expect(arText).toContain(
      isolateFieldOpsValue(formatMobileV2CurrencyCompact(450, "SAR", { locale: "ar-SA" }), "ar-SA"),
    );

    cleanup();

    renderIn(
      "en-SA",
      React.createElement(MobileV2ReturnsScreen, {
        theme,
        locale: "en-SA",
        failed: [],
        returned: [{ id: "RTO-9988", stopId: "STP-55667788", customer: "Khalid", parcels: 1 }],
        latestReturn: {
          decisionLogId: "DEC-11223344",
          stopId: "STP-55667788",
          returnedId: "RTO-9988",
          customer: "Khalid",
          parcels: 1,
        },
        codCollected: 450,
        currency: "SAR",
        onMarkReturned: jest.fn(),
      }),
    );

    const enText = document.body.textContent ?? "";
    expect(enText).toContain("RTO-9988 · 1 parcel");
    expect(enText).toContain("Decision DEC-1122 · stop STP-5566");
    expect(enText).toContain("Cash drop · 450 SAR");
    expect(enText).not.toMatch(/[\u2068\u2069]/);
  });
});

describe("MobileV2ReturnSheet localization (#302, #1112)", () => {
  const enTypes: ReadonlyArray<MobileV2ReturnType> = [
    { id: "wrong-size", label: "Wrong size / model", icon: "package" },
    { id: "damaged", label: "Damaged on arrival", icon: "alert" },
  ];
  const arTypes: ReadonlyArray<MobileV2ReturnType> = [
    { id: "wrong-size", label: "مقاس أو طراز خاطئ", icon: "package" },
    { id: "damaged", label: "تالف عند الوصول", icon: "alert" },
  ];

  test.each([
    ["en-SA", EN_STRINGS, "ltr", false],
    ["ar-SA", AR_STRINGS, "rtl", true],
    ["ar-AE", AR_STRINGS, "rtl", true],
  ] as const)(
    "renders localized return sheet copy, placeholders, and accessibility labels in %s",
    (locale, strings, dir, assertNoLatin) => {
      const copy = strings.returnSheet;
      const view = renderIn(
        locale,
        React.createElement(MobileV2ReturnSheet, {
          theme,
          locale,
          visible: true,
          onClose: jest.fn(),
          orderRef: "",
          returnTypes: assertNoLatin ? arTypes : enTypes,
          selectedTypeId: "wrong-size",
          photoCaptured: false,
          note: "",
          onSelectType: jest.fn(),
          onTogglePhoto: jest.fn(),
          onNoteChange: jest.fn(),
          onConfirm: jest.fn(),
        }),
      );

      const joined = collectVisibleAndAccessibleText().join(" ");
      expect(joined).toContain(copy.title);
      expect(joined).toContain(copy.subtitle);
      expect(joined).toContain(copy.acceptReturnA11y);
      expect(joined).toContain(copy.acceptReturnCta);
      expect(joined).toContain(copy.returnReasonHeading);
      expect(joined).toContain(copy.photoHeading);
      expect(joined).toContain(copy.capturePhotoA11y);
      expect(joined).toContain(strings.fxControls.addPhoto);
      expect(joined).toContain(copy.noteHeading);
      expect(joined).toContain(copy.notePlaceholder);
      expect(joined).toContain(copy.routingHint);
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(joined).not.toMatch(/[\u2068\u2069]/);
      }
    },
  );

  test("renders captured photo copy and isolates Latin orderRef with bidi markers only in Arabic", () => {
    renderIn(
      "ar-SA",
      React.createElement(MobileV2ReturnSheet, {
        theme,
        locale: "ar-SA",
        visible: true,
        onClose: jest.fn(),
        orderRef: "ORD-4021",
        returnTypes: arTypes,
        selectedTypeId: "damaged",
        photoCaptured: true,
        note: "",
        onSelectType: jest.fn(),
        onTogglePhoto: jest.fn(),
        onNoteChange: jest.fn(),
        onConfirm: jest.fn(),
      }),
    );

    const arJoined = collectVisibleAndAccessibleText().join(" ");
    expect(arJoined).toContain("\u2068ORD-4021\u2069");
    expect(arJoined).toContain(AR_STRINGS.fxControls.photoCaptured);
    expect(arJoined).toContain(AR_STRINGS.fxControls.photoRetake);

    cleanup();

    renderIn(
      "en-SA",
      React.createElement(MobileV2ReturnSheet, {
        theme,
        locale: "en-SA",
        visible: true,
        onClose: jest.fn(),
        orderRef: "ORD-4021",
        returnTypes: enTypes,
        selectedTypeId: "damaged",
        photoCaptured: true,
        note: "",
        onSelectType: jest.fn(),
        onTogglePhoto: jest.fn(),
        onNoteChange: jest.fn(),
        onConfirm: jest.fn(),
      }),
    );

    const enJoined = collectVisibleAndAccessibleText().join(" ");
    expect(enJoined).toContain("ORD-4021 · Pick up reverse parcel · back to shelf");
    expect(enJoined).not.toMatch(/[\u2068\u2069]/);
  });
});

describe("MobileV2CashDropSheet localization (#302, #1112)", () => {
  test.each([
    ["en-SA", EN_STRINGS.cashDropSheet, "ltr", false, false, "1,250", "50"],
    ["ar-SA", AR_STRINGS.cashDropSheet, "rtl", true, false, "١٬٢٥٠", "٥٠"],
    ["ar-AE", AR_STRINGS.cashDropSheet, "rtl", true, true, "1,250", "50"],
  ] as const)(
    "renders surplus variance, localized currency, placeholders, and accessibility labels in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedDigits, varianceDigits) => {
      const view = renderIn(
        locale,
        React.createElement(MobileV2CashDropSheet, {
          theme,
          locale,
          visible: true,
          onClose: jest.fn(),
          expectedSar: 1250,
          currency: "AED",
          countedValue: "1300",
          onCountedChange: jest.fn(),
          requirePhoto: true,
          requireCounterSig: true,
          photoCaptured: false,
          onCapturePhoto: jest.fn(),
          cashierId: "",
          onCashierIdChange: jest.fn(),
          onSubmit: jest.fn(),
        }),
      );

      const joined = collectVisibleAndAccessibleText().join(" ");
      expect(joined).toContain(copy.title);
      expect(joined).toContain(copy.submitA11y);
      expect(joined).toContain(copy.submitIncompleteCta);
      expect(joined).toContain(copy.cashCountedLabel);
      expect(joined).toContain(copy.envelopePhotoLabel);
      expect(joined).toContain(copy.envelopePhotoPrompt);
      expect(joined).toContain(copy.envelopePhotoCaptureA11y);
      expect(joined).toContain(copy.hubCashierLabel);
      expect(joined).toContain(copy.cashierIdPlaceholder);
      expect(joined).toContain(copy.cashierIdA11y);
      expect(joined).toContain(expectedDigits);
      expect(joined).toContain(varianceDigits);
      expect(joined).toContain(
        formatFieldOpsTemplate(copy.overByHint, { amount: formatMobileV2Amount(50, locale) }, locale),
      );
      expect(joined).toContain(
        formatFieldOpsTemplate(
          copy.surplusBanner,
          { amount: formatMobileV2CurrencyCompact(50, "AED", { locale }) },
          locale,
        ),
      );
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(joined).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(/[٠-٩]/);
      }
    },
  );

  test.each([
    ["en-SA", EN_STRINGS.cashDropSheet, false],
    ["ar-SA", AR_STRINGS.cashDropSheet, true],
    ["ar-AE", AR_STRINGS.cashDropSheet, true],
  ] as const)("renders exact-match ready state and shortage banner in %s", (locale, copy, assertNoLatin) => {
    renderIn(
      locale,
      React.createElement(MobileV2CashDropSheet, {
        theme,
        locale,
        visible: true,
        onClose: jest.fn(),
        expectedSar: 1250,
        currency: "AED",
        countedValue: "1250",
        onCountedChange: jest.fn(),
        requirePhoto: true,
        requireCounterSig: true,
        photoCaptured: true,
        onCapturePhoto: jest.fn(),
        cashierId: "10042",
        onCashierIdChange: jest.fn(),
        onSubmit: jest.fn(),
      }),
    );

    const exactJoined = collectVisibleAndAccessibleText().join(" ");
    expect(exactJoined).toContain(copy.exactMatchHint);
    expect(exactJoined).toContain(copy.submitReadyCta);
    expect(exactJoined).toContain(copy.envelopePhotoRetakeA11y);
    if (assertNoLatin) {
      expect(untranslatedLatin()).toEqual([]);
    }

    cleanup();

    renderIn(
      locale,
      React.createElement(MobileV2CashDropSheet, {
        theme,
        locale,
        visible: true,
        onClose: jest.fn(),
        expectedSar: 1250,
        currency: "AED",
        countedValue: "1100",
        onCountedChange: jest.fn(),
        requirePhoto: false,
        requireCounterSig: false,
        photoCaptured: false,
        onCapturePhoto: jest.fn(),
        cashierId: "",
        onCashierIdChange: jest.fn(),
        onSubmit: jest.fn(),
      }),
    );

    const shortageJoined = collectVisibleAndAccessibleText().join(" ");
    expect(shortageJoined).toContain(
      formatFieldOpsTemplate(copy.shortByHint, { amount: formatMobileV2Amount(150, locale) }, locale),
    );
    expect(shortageJoined).toContain(
      formatFieldOpsTemplate(
        copy.shortageBanner,
        { amount: formatMobileV2CurrencyCompact(150, "AED", { locale }) },
        locale,
      ),
    );
    if (assertNoLatin) {
      expect(untranslatedLatin()).toEqual([]);
    } else {
      expect(shortageJoined).not.toMatch(/[\u2068\u2069]/);
    }
  });
});
