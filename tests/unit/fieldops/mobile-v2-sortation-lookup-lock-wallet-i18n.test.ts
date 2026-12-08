/** @jest-environment jsdom */
// #302: FieldOps V2 Sortation, Lookup, Driving Lock, and Wallet screens
// localize all visible copy, pluralized counts, speeds/distances, timestamps,
// currency amounts, and accessible names in EN, ar-SA (Arabic-Indic digits +
// RTL), and ar-AE (Latin digits + RTL) with zero English leakage in Arabic and
// bidi isolation for mixed-direction IDs.
import * as React from "react";
import { AccessibilityInfo } from "react-native";
import { cleanup, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import {
  AR_STRINGS,
  EN_STRINGS,
  formatFieldOpsDateTime,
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
  formatMobileV2CurrencyCompact,
  formatMobileV2Distance,
  formatMobileV2Number,
  formatMobileV2Speed,
} from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import {
  MobileV2DrivingLockScreen,
  type MobileV2DrivingLockNextStop,
} from "../../../apps/fieldops/src/mobile-v2-driving-lock-screen";
import {
  MobileV2LookupScreen,
  type MobileV2LookupRecent,
  type MobileV2LookupRecord,
} from "../../../apps/fieldops/src/mobile-v2-lookup-screen";
import {
  MobileV2SortationScreen,
  type MobileV2SortationBay,
  type MobileV2SortationInduction,
} from "../../../apps/fieldops/src/mobile-v2-sortation-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import {
  MobileV2WalletScreen,
  type MobileV2WalletBalance,
  type MobileV2WalletBreakdownRow,
  type MobileV2WalletWeekBar,
  type MobileV2WalletWithdrawal,
} from "../../../apps/fieldops/src/mobile-v2-wallet-screen";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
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
const ARABIC_INDIC = /[٠-٩]/;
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

function flattenStrings(value: Record<string, unknown>, prefix = ""): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [key, child] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof child === "string") {
      out.push([path, child]);
    } else if (child && typeof child === "object" && !Array.isArray(child)) {
      out.push(...flattenStrings(child as Record<string, unknown>, path));
    }
  }
  return out;
}

beforeEach(() => {
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  jest.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => undefined } as never);
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe("FieldOps i18n catalog parity for Sortation, Lookup, Driving Lock, Wallet, and Units (#302)", () => {
  test.each([
    "sortationScreen",
    "lookupScreen",
    "drivingLockScreen",
    "walletScreen",
    "units",
  ] as const)(
    "EN and AR catalogs define identical keys and placeholders for %s with zero Latin leakage in Arabic",
    (section) => {
      const enEntries = new Map(flattenStrings(EN_STRINGS[section] as unknown as Record<string, unknown>));
      const arEntries = new Map(flattenStrings(AR_STRINGS[section] as unknown as Record<string, unknown>));
      expect([...arEntries.keys()].sort()).toEqual([...enEntries.keys()].sort());
      for (const [key, arValue] of arEntries) {
        const enValue = enEntries.get(key) ?? "";
        expect(arValue.trim().length).toBeGreaterThan(0);
        const enPlaceholders = [...enValue.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
        const arPlaceholders = [...arValue.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
        expect(arPlaceholders).toEqual(enPlaceholders);
        expect(arValue.replace(/\{[A-Za-z0-9_]+\}/g, "")).not.toMatch(/[A-Za-z]{2,}/);
      }
    },
  );
});

describe("MobileV2SortationScreen localization (#302)", () => {
  const buildBays = (arabic: boolean): ReadonlyArray<MobileV2SortationBay> => [
    {
      id: "01",
      label: arabic ? "شمال الرياض" : "North Riyadh",
      routeId: arabic ? "104" : "104",
      transfer: false,
      exception: false,
      count: 18,
      capacity: 20,
    },
    {
      id: "02",
      label: arabic ? "جدة الرئيسي" : "Jeddah Hub",
      routeId: null,
      transfer: true,
      exception: false,
      count: 9,
      capacity: 30,
    },
    {
      id: "?",
      label: arabic ? "الاستثناءات" : "Exceptions",
      routeId: null,
      transfer: false,
      exception: true,
      count: 3,
      capacity: 10,
    },
  ];

  const buildRecent = (arabic: boolean): ReadonlyArray<MobileV2SortationInduction> => [
    {
      id: "ind-1",
      parcel: "784512",
      bay: "01",
      dest: arabic ? "العليا · الرياض" : "Al Olaya · Riyadh",
      at: "12:04",
    },
  ];

  test.each([
    ["en-SA", EN_STRINGS.sortationScreen, "ltr", false, false, "42", "90%", "18/20", "30/60", "50"],
    ["ar-SA", AR_STRINGS.sortationScreen, "rtl", true, false, "٤٢", "٩٠%", "١٨/٢٠", "٣٠/٦٠", "٥٠"],
    ["ar-AE", AR_STRINGS.sortationScreen, "rtl", true, true, "42", "90%", "18/20", "30/60", "50"],
  ] as const)(
    "renders populated sortation screen with localized labels, numerals, ratios, and direction in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, inductedDigits, pctLabel, bayRatio, capRatio, capPctDigits) => {
      const view = renderIn(
        locale,
        React.createElement(MobileV2SortationScreen, {
          theme,
          locale,
          bays: buildBays(assertNoLatin),
          recent: buildRecent(assertNoLatin),
          inductedThisSession: 42,
          throughputPerHour: 120,
          minutesElapsed: 21,
          query: "",
          onQueryChange: jest.fn(),
          onScanInduct: jest.fn(),
          onOpenBay: jest.fn(),
        }),
      );

      const nodes = collectVisibleAndAccessibleText();
      const joined = nodes.join(" ");
      expect(nodes).toContain(copy.inductedThisSession);
      expect(nodes).toContain(copy.capacity);
      expect(nodes).toContain(copy.scanParcelAutoRoute);
      expect(nodes).toContain(copy.sortBays);
      expect(nodes).toContain(copy.recentInductions);
      expect(nodes).toContain(copy.interHub);
      expect(nodes).toContain(copy.review);
      expect(nodes).toContain(inductedDigits);
      expect(nodes).toContain(pctLabel);
      expect(nodes).toContain(bayRatio);
      expect(nodes).toContain(capRatio);
      expect(nodes).toContain(
        formatFieldOpsTemplate(
          copy.throughputElapsed,
          {
            rate: formatMobileV2Number(120, locale),
            minutes: formatMobileV2Number(21, locale),
          },
          locale,
        ),
      );
      expect(nodes).toContain(
        formatFieldOpsTemplate(copy.percentFull, { pct: capPctDigits }, locale),
      );
      expect(nodes).toContain(
        formatFieldOpsTemplate(
          copy.recentSessionCount,
          { count: formatMobileV2Number(1, locale) },
          locale,
        ),
      );
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
        expect(nodes).not.toContain(EN_STRINGS.sortationScreen.inductedThisSession);
        expect(nodes).not.toContain(EN_STRINGS.sortationScreen.sortBays);
      } else {
        expect(joined).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(ARABIC_INDIC);
      }
    },
  );

  test.each([
    ["en-SA", EN_STRINGS.sortationScreen, false],
    ["ar-SA", AR_STRINGS.sortationScreen, true],
    ["ar-AE", AR_STRINGS.sortationScreen, true],
  ] as const)("renders localized empty inductions prompt in %s", (locale, copy, assertNoLatin) => {
    renderIn(
      locale,
      React.createElement(MobileV2SortationScreen, {
        theme,
        locale,
        bays: [],
        recent: [],
        inductedThisSession: 0,
        throughputPerHour: 0,
        minutesElapsed: 0,
        query: "",
        onQueryChange: jest.fn(),
        onScanInduct: jest.fn(),
        onOpenBay: jest.fn(),
      }),
    );

    const nodes = collectVisibleAndAccessibleText();
    expect(nodes).toContain(copy.emptyPrompt);
    if (assertNoLatin) {
      expect(untranslatedLatin()).toEqual([]);
    } else {
      expect(nodes.join(" ")).not.toMatch(/[\u2068\u2069]/);
    }
  });

  test("isolates Latin bay IDs in Arabic accessibility labels and falls back to theme locale", () => {
    renderIn(
      "ar-SA",
      React.createElement(MobileV2SortationScreen, {
        theme,
        bays: [
          {
            id: "A1",
            label: "شمال الرياض",
            routeId: "RT-104",
            transfer: false,
            exception: false,
            count: 5,
            capacity: 10,
          },
        ],
        recent: [
          {
            id: "r-1",
            parcel: "DLX-784512",
            bay: "A1",
            dest: "العليا",
            at: "12:04",
          },
        ],
        inductedThisSession: 5,
        throughputPerHour: 60,
        minutesElapsed: 5,
        query: "",
        onQueryChange: jest.fn(),
        onScanInduct: jest.fn(),
        onOpenBay: jest.fn(),
      }),
    );

    const nodes = collectVisibleAndAccessibleText();
    expect(nodes).toContain(AR_STRINGS.sortationScreen.sortBays);
    expect(nodes).toContain(
      formatFieldOpsTemplate(
        AR_STRINGS.sortationScreen.openBayA11y,
        { id: "A1", label: "شمال الرياض" },
        "ar-SA",
      ),
    );
    expect(nodes.join(" ")).toContain("\u2068A1\u2069");
    expect(nodes).toContain("DLX-784512");
  });
});

describe("MobileV2LookupScreen localization (#302)", () => {
  const NOW = new Date("2026-05-17T12:00:00.000Z");

  const buildRecords = (arabic: boolean): ReadonlyArray<MobileV2LookupRecord> => [
    {
      id: "101",
      kind: "pickup",
      parcel: "784501",
      customer: arabic ? "متجر النور" : "Al Noor Store",
      area: arabic ? "العليا" : "Al Olaya",
      status: arabic ? "جاهز للاستلام" : "Ready for pickup",
    },
    {
      id: "102",
      kind: "stop",
      parcel: "784502",
      customer: arabic ? "سارة العتيبي" : "Sara Al-Otaibi",
      area: arabic ? "الملقا" : "Al Malqa",
      status: arabic ? "في الطريق" : "Out for delivery",
    },
  ];

  const buildRecent = (arabic: boolean): ReadonlyArray<MobileV2LookupRecent> => [
    {
      wb: "784501",
      customer: arabic ? "متجر النور" : "Al Noor Store",
      stage: arabic ? "في الطريق" : "Out for delivery",
      atIso: "2026-05-17T11:45:00.000Z",
    },
  ];

  test.each([
    ["en-SA", EN_STRINGS.lookupScreen, "ltr", false, false, "2 matches"],
    ["ar-SA", AR_STRINGS.lookupScreen, "rtl", true, false, "نتيجتان (\u2068٢\u2069)"],
    ["ar-AE", AR_STRINGS.lookupScreen, "rtl", true, true, "نتيجتان (\u20682\u2069)"],
  ] as const)(
    "renders search matches, dual/plural count, kind chips, and direction in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedMatchHeading) => {
      const view = renderIn(
        locale,
        React.createElement(MobileV2LookupScreen, {
          theme,
          locale,
          timeZone: "Asia/Riyadh",
          records: buildRecords(assertNoLatin),
          recent: buildRecent(assertNoLatin),
          query: "7845",
          onQueryChange: jest.fn(),
          onScanPress: jest.fn(),
          onOpenRecord: jest.fn(),
          onOpenRecent: jest.fn(),
        }),
      );

      const nodes = collectVisibleAndAccessibleText();
      const joined = nodes.join(" ");
      expect(nodes).toContain(copy.searchPlaceholder);
      expect(nodes).toContain(copy.searchA11y);
      expect(nodes).toContain(copy.scanLabel);
      expect(nodes).toContain(copy.kindPickup);
      expect(nodes).toContain(copy.kindStop);
      expect(nodes).toContain(expectedMatchHeading);
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
        expect(nodes).not.toContain(EN_STRINGS.lookupScreen.scanLabel);
        expect(nodes).not.toContain(EN_STRINGS.lookupScreen.kindPickup);
      } else {
        expect(joined).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(ARABIC_INDIC);
      }
    },
  );

  test.each([
    ["en-SA", EN_STRINGS.lookupScreen, false, false],
    ["ar-SA", AR_STRINGS.lookupScreen, true, false],
    ["ar-AE", AR_STRINGS.lookupScreen, true, true],
  ] as const)(
    "renders recent lookups, empty recent state, and empty match state without leakage in %s",
    (locale, copy, assertNoLatin, assertLatinDigits) => {
      jest.useFakeTimers({
        now: NOW,
        doNotFake: ["nextTick", "setImmediate", "setTimeout", "clearTimeout", "queueMicrotask"],
      });
      try {
        renderIn(
          locale,
          React.createElement(MobileV2LookupScreen, {
            theme,
            locale,
            timeZone: "Asia/Riyadh",
            records: [],
            recent: buildRecent(assertNoLatin),
            query: "",
            onQueryChange: jest.fn(),
            onOpenRecord: jest.fn(),
            onOpenRecent: jest.fn(),
          }),
        );
        const recentNodes = collectVisibleAndAccessibleText();
        expect(recentNodes).toContain(copy.recentHeading);
        if (assertNoLatin) expect(untranslatedLatin()).toEqual([]);
        if (assertLatinDigits) expect(recentNodes.join(" ")).not.toMatch(ARABIC_INDIC);

        cleanup();

        renderIn(
          locale,
          React.createElement(MobileV2LookupScreen, {
            theme,
            locale,
            timeZone: "Asia/Riyadh",
            records: [],
            recent: [],
            query: "",
            onQueryChange: jest.fn(),
            onOpenRecord: jest.fn(),
          }),
        );
        const emptyRecentNodes = collectVisibleAndAccessibleText();
        expect(emptyRecentNodes).toContain(copy.emptyRecent);
        if (assertNoLatin) expect(untranslatedLatin()).toEqual([]);

        cleanup();

        renderIn(
          locale,
          React.createElement(MobileV2LookupScreen, {
            theme,
            locale,
            timeZone: "Asia/Riyadh",
            records: [],
            recent: [],
            query: "999999",
            onQueryChange: jest.fn(),
            onOpenRecord: jest.fn(),
          }),
        );
        const noMatchNodes = collectVisibleAndAccessibleText();
        expect(noMatchNodes).toContain(
          formatFieldOpsTemplate(copy.noMatches, { query: "999999" }, locale),
        );
        if (assertNoLatin) expect(untranslatedLatin()).toEqual([]);
        if (assertLatinDigits) expect(noMatchNodes.join(" ")).not.toMatch(ARABIC_INDIC);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  test("isolates Latin waybills and parcel IDs in Arabic only", () => {
    const records: ReadonlyArray<MobileV2LookupRecord> = [
      {
        id: "r-1",
        kind: "stop",
        parcel: "DLX-784512",
        customer: "سارة العتيبي",
        area: "الملقا",
        status: "في الطريق",
      },
    ];
    renderIn(
      "ar-SA",
      React.createElement(MobileV2LookupScreen, {
        theme,
        locale: "ar-SA",
        timeZone: "Asia/Riyadh",
        records,
        recent: [],
        query: "DLX-784512",
        onQueryChange: jest.fn(),
        onOpenRecord: jest.fn(),
      }),
    );
    const arJoined = collectVisibleAndAccessibleText().join(" ");
    expect(arJoined).toContain(isolateFieldOpsValue("DLX-784512", "ar-SA"));

    cleanup();

    renderIn(
      "en-SA",
      React.createElement(MobileV2LookupScreen, {
        theme,
        locale: "en-SA",
        timeZone: "Asia/Riyadh",
        records: [{ ...records[0]!, customer: "Sara Al-Otaibi", area: "Al Malqa" }],
        recent: [],
        query: "DLX-784512",
        onQueryChange: jest.fn(),
        onOpenRecord: jest.fn(),
      }),
    );
    const enNodes = collectVisibleAndAccessibleText();
    expect(enNodes).toContain("1 match");
    expect(enNodes).toContain("Open DLX-784512 Sara Al-Otaibi");
    expect(enNodes.join(" ")).not.toMatch(/[\u2068\u2069]/);
  });
});

describe("MobileV2DrivingLockScreen and unit helpers localization (#302)", () => {
  const buildNextStop = (arabic: boolean): MobileV2DrivingLockNextStop => ({
    tracking: "784521",
    addressLine1: arabic ? "برج خالد بن الوليد، العليا، الرياض" : "Khalid bin Walid Tower, Al Olaya, Riyadh",
    etaMinutes: 22,
    distanceKm: 1.4,
    window: "12:00–14:00",
  });

  test("formatMobileV2Speed and formatMobileV2Distance localize units and numerals", () => {
    expect(formatMobileV2Speed(48, "metric", "en-SA")).toBe("48 kph");
    expect(formatMobileV2Speed(48, "imperial", "en-SA")).toBe("48 mph");
    expect(formatMobileV2Speed(48, "metric", "ar-SA")).toBe("٤٨ كم/س");
    expect(formatMobileV2Speed(48, "imperial", "ar-SA")).toBe("٤٨ ميل/س");
    expect(formatMobileV2Speed(48, "metric", "ar-AE")).toBe("48 كم/س");

    expect(formatMobileV2Distance(1.4, "metric", 1, "en-SA")).toBe("1.4 km");
    expect(formatMobileV2Distance(1.4, "metric", 1, "ar-SA")).toBe("١٫٤ كم");
    expect(formatMobileV2Distance(1.4, "metric", 1, "ar-AE")).toBe("1.4 كم");
    expect(formatMobileV2Distance(12, "imperial", 0, "ar-SA")).toBe("١٢ ميل");
  });

  test.each([
    ["en-SA", EN_STRINGS, "ltr", false, false, "1.4", "22", "45 kph", "15 kph"],
    ["ar-SA", AR_STRINGS, "rtl", true, false, "١٫٤", "٢٢", "٤٥ كم/س", "١٥ كم/س"],
    ["ar-AE", AR_STRINGS, "rtl", true, true, "1.4", "22", "45 كم/س", "15 كم/س"],
  ] as const)(
    "renders driving lock hazard banner, map overlay, next stop, and bypass notice in %s",
    (locale, strings, dir, assertNoLatin, assertLatinDigits, expectedDistance, expectedEta, expectedSpeed, expectedThreshold) => {
      const copy = strings.drivingLockScreen;
      const view = renderIn(
        locale,
        React.createElement(MobileV2DrivingLockScreen, {
          theme,
          locale,
          currentSpeedKph: 45,
          thresholdKph: 15,
          nextStop: buildNextStop(assertNoLatin),
          onNavigate: jest.fn(),
          onSafetyBypass: jest.fn(),
        }),
      );

      const nodes = collectVisibleAndAccessibleText();
      const joined = nodes.join(" ");
      expect(nodes).toContain(copy.hazardTitle);
      expect(nodes).toContain(
        formatFieldOpsTemplate(
          copy.speedLockStatus,
          { speed: expectedSpeed, threshold: expectedThreshold },
          locale,
        ),
      );
      expect(nodes).toContain(copy.activeRouteMapA11y);
      expect(nodes).toContain(
        formatFieldOpsTemplate(
          copy.mapOverlaySummary,
          {
            distance: expectedDistance,
            distanceUnit: strings.units.km,
            eta: expectedEta,
            etaUnit: copy.minUnit,
          },
          locale,
        ),
      );
      expect(nodes).toContain(copy.nextStop);
      expect(nodes).toContain(copy.etaLabel);
      expect(nodes).toContain(copy.distanceLabel);
      expect(nodes).toContain(copy.windowLabel);
      expect(nodes).toContain(copy.navigate);
      expect(nodes).toContain(copy.safetyBypassA11y);
      expect(nodes).toContain(copy.safetyBypassNotice);
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
        expect(nodes).not.toContain(EN_STRINGS.drivingLockScreen.hazardTitle);
        expect(nodes).not.toContain(EN_STRINGS.drivingLockScreen.navigate);
      } else {
        expect(joined).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(ARABIC_INDIC);
      }
    },
  );
});

describe("MobileV2WalletScreen localization (#302)", () => {
  const buildWallet = (arabic: boolean): MobileV2WalletBalance => ({
    balanceSar: 184,
    weekToDateSar: 1412,
    postsToBankLabel: arabic ? "التحويل للبنك الإثنين" : "Posts to bank Monday",
  });

  const week: ReadonlyArray<MobileV2WalletWeekBar> = [
    { day: "Sun", weekdayIndex: 0, sar: 210 },
    { day: "Mon", weekdayIndex: 1, sar: 180 },
    { day: "Tue", weekdayIndex: 2, sar: 0 },
  ];

  const buildBreakdown = (arabic: boolean): ReadonlyArray<MobileV2WalletBreakdownRow> => [
    {
      id: "base",
      label: arabic ? "أجر التسليم الأساسي" : "Base delivery pay",
      meta: arabic ? "تسليمات مكتملة" : "Completed deliveries",
      sar: 140,
    },
    {
      id: "bonus",
      label: arabic ? "حافز الالتزام بالوقت" : "On-time bonus",
      meta: arabic ? "تحقيق هدف اليوم" : "Daily target met",
      sar: 44,
    },
  ];

  const withdrawal: MobileV2WalletWithdrawal = {
    decisionLogId: "998877665544",
    requestId: "112233445566",
    state: "requested",
    amountSar: 75,
    requestedAt: "2026-05-17T21:15:00.000Z",
  };

  test.each([
    ["en-SA", EN_STRINGS.walletScreen, "ltr", false, false, "184", "1,412"],
    ["ar-SA", AR_STRINGS.walletScreen, "rtl", true, false, "١٨٤", "١٬٤١٢"],
    ["ar-AE", AR_STRINGS.walletScreen, "rtl", true, true, "184", "1,412"],
  ] as const)(
    "renders wallet balance, withdrawal readback, weekdays, breakdown, and statement CTA in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedBalance, expectedWeekToDate) => {
      const view = renderIn(
        locale,
        React.createElement(MobileV2WalletScreen, {
          theme,
          locale,
          timeZone: "Asia/Riyadh",
          currency: "AED",
          wallet: buildWallet(assertNoLatin),
          week,
          breakdown: buildBreakdown(assertNoLatin),
          latestWithdrawal: withdrawal,
          onWithdrawPress: jest.fn(),
          onStatementPress: jest.fn(),
        }),
      );

      const nodes = collectVisibleAndAccessibleText();
      const joined = nodes.join(" ");
      expect(nodes).toContain(copy.today);
      expect(nodes).toContain(expectedBalance);
      expect(nodes).toContain(copy.withdraw);
      expect(nodes).toContain(copy.withdrawA11y);
      expect(nodes).toContain(copy.latestWithdrawalHeading);
      expect(nodes).toContain(copy.withdrawalStates.requested);
      expect(nodes).toContain(copy.thisWeekHeading);
      expect(nodes).toContain(copy.todayBreakdownHeading);
      expect(nodes).toContain(copy.downloadStatement);
      expect(nodes).toContain(copy.downloadStatementA11y);
      expect(joined).toContain(expectedWeekToDate);
      expect(nodes).toContain(
        formatFieldOpsTemplate(
          copy.savedAt,
          { time: formatFieldOpsDateTime("2026-05-17T21:15:00.000Z", locale, "Asia/Riyadh") },
          locale,
        ),
      );
      expect(nodes).toContain(formatMobileV2Number(140, locale, { signDisplay: "always" }));
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
        expect(nodes).not.toContain(EN_STRINGS.walletScreen.today);
        expect(nodes).not.toContain(EN_STRINGS.walletScreen.thisWeekHeading);
        expect(nodes).not.toContain(EN_STRINGS.walletScreen.downloadStatement);
      } else {
        expect(joined).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(ARABIC_INDIC);
      }
    },
  );

  test("isolates Latin withdrawal IDs in Arabic, respects timeZone, and formats justNow fallback", () => {
    const latinWithdrawal: MobileV2WalletWithdrawal = {
      decisionLogId: "DEC-99887766",
      requestId: "REQ-11223344",
      state: "approved",
      amountSar: 500,
      requestedAt: "2026-05-17T21:15:00.000Z",
    };

    renderIn(
      "ar-SA",
      React.createElement(MobileV2WalletScreen, {
        theme,
        locale: "ar-SA",
        timeZone: "Asia/Riyadh",
        currency: "SAR",
        currencyDisplay: "code",
        wallet: buildWallet(true),
        week,
        breakdown: buildBreakdown(true),
        latestWithdrawal: latinWithdrawal,
      }),
    );
    const arJoined = collectVisibleAndAccessibleText().join(" ");
    expect(arJoined).toContain("\u2068REQ-1122\u2069");
    expect(arJoined).toContain("\u2068DEC-9988\u2069");
    expect(arJoined).toContain(AR_STRINGS.walletScreen.withdrawalStates.approved);
    expect(arJoined).toContain(
      formatMobileV2CurrencyCompact(500, "SAR", {
        locale: "ar-SA",
        currencyDisplay: "code",
        grouped: false,
      }),
    );

    cleanup();

    renderIn(
      "en-SA",
      React.createElement(MobileV2WalletScreen, {
        theme,
        locale: "en-SA",
        timeZone: "America/New_York",
        currency: "SAR",
        currencyDisplay: "code",
        wallet: buildWallet(false),
        week,
        breakdown: buildBreakdown(false),
        latestWithdrawal: { ...latinWithdrawal, requestedAt: null },
      }),
    );
    const enNodes = collectVisibleAndAccessibleText();
    expect(enNodes).toContain("Request REQ-1122");
    expect(enNodes).toContain("Decision DEC-9988");
    expect(enNodes).toContain("Saved Just now");
    expect(enNodes).toContain("500 SAR");
    expect(enNodes.join(" ")).not.toMatch(/[\u2068\u2069]/);
  });
});
