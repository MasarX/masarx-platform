/** @jest-environment jsdom */
// #302: FieldOps V2 warehouse, loader, dock, and bay screens
// (ManifestDetail, LoaderToday, InboundDock, LoaderManifest, BayDetail, BayBoard)
// localize all visible copy, pluralized counts, weights, bay codes, percentages,
// directional arrows, and accessible names in EN, ar-SA (Arabic-Indic digits + RTL),
// and ar-AE (Latin digits + RTL) with zero English leakage in Arabic and bidi
// isolation for mixed-direction IDs.
import * as React from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";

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
  formatMobileV2Bay,
  formatMobileV2Number,
} from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import {
  MobileV2BayBoardScreen,
  type MobileV2BayEntry,
} from "../../../apps/fieldops/src/mobile-v2-bay-board-screen";
import {
  MobileV2BayDetailScreen,
  type MobileV2BayDetailInduction,
} from "../../../apps/fieldops/src/mobile-v2-bay-detail-screen";
import {
  MobileV2InboundDockScreen,
  type MobileV2InboundTruck,
} from "../../../apps/fieldops/src/mobile-v2-inbound-dock-screen";
import {
  MobileV2LoaderManifestScreen,
  type MobileV2LoaderManifestParcel,
} from "../../../apps/fieldops/src/mobile-v2-loader-manifest-screen";
import {
  MobileV2LoaderTodayScreen,
  type MobileV2LoaderDriverQueueEntry,
  type MobileV2LoaderQuickAction,
} from "../../../apps/fieldops/src/mobile-v2-loader-today-screen";
import {
  MobileV2ManifestDetailScreen,
  type MobileV2ManifestLine,
} from "../../../apps/fieldops/src/mobile-v2-manifest-detail-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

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

function collectLeafTexts(): string[] {
  const values: string[] = [];
  for (const el of Array.from(document.body.querySelectorAll<HTMLElement>("*"))) {
    if (el.childElementCount === 0) {
      const text = el.textContent ?? "";
      if (text.length > 0) values.push(text);
    }
  }
  return values;
}

function collectAccessibleLabels(): string[] {
  const values: string[] = [];
  for (const el of Array.from(document.body.querySelectorAll("[aria-label]"))) {
    const label = el.getAttribute("aria-label");
    if (label) values.push(label);
  }
  return values;
}

function collectExactTextNodes(): string[] {
  const values: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.textContent ?? "";
    if (text.length > 0) values.push(text);
  }
  return values;
}

function untranslatedLatin(): string[] {
  return [...collectLeafTexts(), ...collectAccessibleLabels()].filter((value) =>
    /[A-Za-z]{2,}/.test(value),
  );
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

afterEach(cleanup);

describe("FieldOps i18n catalog parity for warehouse, loader, dock, and bay screens (#302)", () => {
  test.each([
    "loaderToday",
    "loaderManifestScreen",
    "bayBoardScreen",
    "bayDetailScreen",
    "inboundDockScreen",
    "manifestDetailScreen",
  ] as const)(
    "EN and AR catalogs define identical keys and placeholders for %s with zero Latin leakage in Arabic",
    (section) => {
      const enEntries = new Map(flattenStrings(EN_STRINGS[section] as unknown as Record<string, unknown>));
      const arEntries = new Map(flattenStrings(AR_STRINGS[section] as unknown as Record<string, unknown>));
      expect([...arEntries.keys()].sort()).toEqual([...enEntries.keys()].sort());
      for (const [key, arValue] of arEntries) {
        const enValue = enEntries.get(key) ?? "";
        expect(arValue.trim().length).toBeGreaterThan(0);
        expect(arValue).not.toMatch(/\?{2,}/);
        const enPlaceholders = [...enValue.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
        const arPlaceholders = [...arValue.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
        expect(arPlaceholders).toEqual(enPlaceholders);
        expect(arValue.replace(/\{[A-Za-z0-9_]+\}/g, "")).not.toMatch(/[A-Za-z]{2,}/);
      }
    },
  );
});

describe("MobileV2ManifestDetailScreen localization (#302)", () => {
  const buildLines = (): ReadonlyArray<MobileV2ManifestLine> => [
    { id: "440100", status: "scanned" },
    { id: "440101", status: "pending" },
    { id: "440102", status: "missing" },
    { id: "440103", status: "extra" },
  ];

  test.each([
    ["en-SA", EN_STRINGS, "ltr", false, false],
    ["ar-SA", AR_STRINGS, "rtl", true, false],
    ["ar-AE", AR_STRINGS, "rtl", true, true],
  ] as const)(
    "renders short-scan statuses, actions, and direction cleanly in %s",
    (locale, strings, dir, isArabic, assertLatinDigits) => {
      const copy = strings.manifestDetailScreen;
      const onMarkMissing = jest.fn();
      const view = renderIn(
        locale,
        React.createElement(MobileV2ManifestDetailScreen, {
          theme,
          locale,
          manifestId: "7740",
          originMerchant: isArabic ? "متجر ليلى" : "Layla Boutique",
          originCity: isArabic ? "الرياض" : "Riyadh",
          waybillId: "7740",
          lines: buildLines(),
          onMarkMissing,
          onScanParcel: jest.fn(),
          onReportDiscrepancy: jest.fn(),
        }),
      );

      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      const leafTexts = collectLeafTexts();
      const labels = collectAccessibleLabels();

      expect(leafTexts).toContain(copy.originMerchant);
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.originMerchantCity,
          {
            merchant: isArabic ? "متجر ليلى" : "Layla Boutique",
            city: isArabic ? "الرياض" : "Riyadh",
          },
          locale,
        ),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(copy.waybillSealedAtHub, { waybillId: "7740" }, locale),
      );
      expect(leafTexts).toContain(copy.shortScan);
      expect(leafTexts).toContain(copy.parcelsHeading);
      expect(leafTexts).toContain(copy.statusNotes.scanned);
      expect(leafTexts).toContain(copy.statusNotes.pending);
      expect(leafTexts).toContain(copy.statusNotes.missing);
      expect(leafTexts).toContain(copy.statusNotes.extra);
      expect(leafTexts).toContain(copy.markMissing);
      expect(leafTexts).toContain(strings.detail.scanParcel);
      expect(leafTexts).toContain(copy.reportDiscrepancy);

      const pendingMissingA11y = formatFieldOpsTemplate(
        copy.markMissingA11y,
        { parcelId: "440101" },
        locale,
      );
      expect(labels).toContain(pendingMissingA11y);
      expect(labels).toContain(strings.detail.scanParcel);
      expect(labels).toContain(copy.reportDiscrepancy);

      const ltrIds = Array.from(view.container.querySelectorAll<HTMLElement>('[dir="ltr"]')).map(
        (el) => el.textContent,
      );
      expect(ltrIds).toContain("440100");
      expect(ltrIds).toContain("440101");

      const markBtn = Array.from(view.container.querySelectorAll<HTMLElement>("[aria-label]")).find(
        (el) => el.getAttribute("aria-label") === pendingMissingA11y,
      );
      expect(markBtn).toBeDefined();
      fireEvent.click(markBtn!);
      expect(onMarkMissing).toHaveBeenCalledWith("440101");

      if (isArabic) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect([...leafTexts, ...labels].join(" ")).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect([...leafTexts, ...labels].join(" ")).not.toMatch(ARABIC_INDIC);
      }
    },
  );

  test("renders complete badge, empty state, and bidi-isolates Latin waybill/parcel IDs in Arabic via theme context", () => {
    const completeView = renderIn(
      "ar-SA",
      React.createElement(MobileV2ManifestDetailScreen, {
        theme,
        manifestId: "WB-RYD-7740",
        originMerchant: "متجر ليلى",
        originCity: "الرياض",
        waybillId: "WB-RYD-7740",
        lines: [{ id: "PCL-440100", status: "scanned" }],
      }),
    );

    const completeTexts = collectLeafTexts();
    expect(completeTexts).toContain(AR_STRINGS.manifestDetailScreen.complete);
    expect(completeTexts).toContain(
      AR_STRINGS.manifestDetailScreen.waybillSealedAtHub.replace(
        "{waybillId}",
        isolateFieldOpsValue("WB-RYD-7740", "ar-SA"),
      ),
    );
    completeView.unmount();

    renderIn(
      "ar-SA",
      React.createElement(MobileV2ManifestDetailScreen, {
        theme,
        manifestId: "7740",
        originMerchant: "متجر ليلى",
        originCity: "الرياض",
        waybillId: "7740",
        lines: [],
      }),
    );
    expect(collectLeafTexts()).toContain(AR_STRINGS.manifestDetailScreen.emptyParcels);
    expect(untranslatedLatin()).toEqual([]);
  });
});

describe("MobileV2LoaderTodayScreen localization (#302)", () => {
  const buildQuickActions = (
    isArabic: boolean,
    locale: string,
  ): ReadonlyArray<MobileV2LoaderQuickAction> => [
    {
      id: "loader-scan",
      icon: "scan",
      label: isArabic ? "المسح للخروج" : "Scan-out",
      sub: isArabic ? `${formatMobileV2Number(4, locale)} قيد الانتظار` : "4 pending",
    },
  ];

  const buildDrivers = (
    isArabic: boolean,
    locale: string,
  ): ReadonlyArray<MobileV2LoaderDriverQueueEntry> => [
    {
      name: isArabic ? "عمر السعدي" : "Omar Al-Saadi",
      route: isArabic ? `مسار-${formatMobileV2Number(1, locale)}` : "RT-01",
      pct: 88,
      status: "loading",
    },
    {
      name: isArabic ? "يوسف خالد" : "Yousef Khalid",
      route: isArabic ? `مسار-${formatMobileV2Number(2, locale)}` : "RT-02",
      pct: 0,
      status: "waiting",
    },
  ];

  test.each([
    ["en-SA", EN_STRINGS, "ltr", false, false, "5", "/9", "56%"],
    ["ar-SA", AR_STRINGS, "rtl", true, false, "٥", "/٩", "٥٦%"],
    ["ar-AE", AR_STRINGS, "rtl", true, true, "5", "/9", "56%"],
  ] as const)(
    "renders wave metrics, pluralized counts, localized driver status chips, and numerals in %s",
    (locale, strings, dir, isArabic, assertLatinDigits, scannedDigits, totalSuffix, pctText) => {
      const copy = strings.loaderToday;
      const view = renderIn(
        locale,
        React.createElement(MobileV2LoaderTodayScreen, {
          theme,
          locale,
          waveLabel: isArabic ? `الموجة ${formatMobileV2Number(3, locale)}` : "Wave 3",
          cutOff: "07:30",
          coldChainCount: 3,
          liveRoutes: 1,
          totalParcels: 9,
          scannedParcels: 5,
          driversWaiting: 2,
          quickActions: buildQuickActions(isArabic, locale),
          drivers: buildDrivers(isArabic, locale),
        }),
      );

      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      const leafTexts = collectLeafTexts();
      const labels = collectAccessibleLabels();
      const textNodes = collectExactTextNodes();

      expect(leafTexts).toContain(copy.waveProgress);
      expect(textNodes).toContain(scannedDigits);
      expect(leafTexts).toContain(totalSuffix);
      expect(leafTexts).toContain(pctText);
      expect(leafTexts).toContain(copy.cutOffLabel);
      expect(leafTexts).toContain("07:30");
      expect(leafTexts).toContain(copy.coldChainLabel);
      expect(leafTexts).toContain(copy.routesLabel);
      expect(leafTexts).toContain(copy.quickActionsHeading);
      expect(leafTexts).toContain(copy.driversInQueueHeading);
      expect(leafTexts).toContain(copy.driverStatuses.loading);
      expect(leafTexts).toContain(copy.driverStatuses.waiting);

      const expectedWaveSummary = formatFieldOpsTemplate(
        copy.waveSummary,
        {
          parcelsLeft: formatFieldOpsTemplate(
            copy.parcelsLeftFew,
            { count: formatMobileV2Number(4, locale) },
            locale,
          ),
          driversWaiting: formatFieldOpsTemplate(
            copy.driversWaitingTwo,
            { count: formatMobileV2Number(2, locale) },
            locale,
          ),
        },
        locale,
      );
      expect(leafTexts).toContain(expectedWaveSummary);

      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          strings.returnsScreen.parcelCountFew,
          { count: formatMobileV2Number(3, locale) },
          locale,
        ),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.liveRoutesOne,
          { count: formatMobileV2Number(1, locale) },
          locale,
        ),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.driverRouteLoaded,
          {
            route: isArabic ? `مسار-${formatMobileV2Number(1, locale)}` : "RT-01",
            pct: formatMobileV2Number(88, locale),
          },
          locale,
        ),
      );

      if (isArabic) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect([...leafTexts, ...labels].join(" ")).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect([...leafTexts, ...labels].join(" ")).not.toMatch(ARABIC_INDIC);
      }
    },
  );

  test("renders localized quick-actions error state and falls back to theme-context locale", () => {
    renderIn(
      "ar-SA",
      React.createElement(MobileV2LoaderTodayScreen, {
        theme,
        waveLabel: "الموجة ٣",
        cutOff: "",
        coldChainCount: 0,
        liveRoutes: 0,
        totalParcels: 0,
        scannedParcels: 0,
        driversWaiting: 0,
        quickActions: null,
        drivers: [],
        onRetryQuickActions: jest.fn(),
      }),
    );

    const leafTexts = collectLeafTexts();
    expect(leafTexts).toContain("—");
    expect(leafTexts).toContain(AR_STRINGS.loaderToday.quickActionsErrorTitle);
    expect(leafTexts).toContain(AR_STRINGS.loaderToday.quickActionsErrorMessage);
    expect(leafTexts).toContain(AR_STRINGS.loaderToday.retry);
    expect(untranslatedLatin()).toEqual([]);
  });
});

describe("MobileV2InboundDockScreen localization (#302)", () => {
  const buildTrucks = (isArabic: boolean): ReadonlyArray<MobileV2InboundTruck> => [
    {
      id: "9912",
      leg: isArabic ? "شمال الرياض ← وسط جدة" : "Riyadh North → Jeddah Central",
      vehicle: "8821",
      driver: isArabic ? "طارق الرشيدي" : "Tariq Al-Rashidi",
      totalParcels: 412,
      sealNo: "44102",
      stage: "in-transit",
      stageLabel: isArabic ? AR_STRINGS.trips.stage["in-transit"] : EN_STRINGS.trips.stage["in-transit"],
      etaMin: 312,
      plannedArrive: "04:30",
    },
    {
      id: "9914",
      leg: isArabic ? "جنوب الرياض ← شمال الرياض" : "Riyadh South → Riyadh North",
      vehicle: "2240",
      driver: isArabic ? "سيف المزروعي" : "Saif Al-Mazrouei",
      totalParcels: 1,
      sealNo: null,
      stage: "arrived",
      stageLabel: "",
      etaMin: 0,
      plannedArrive: "13:15",
    },
    {
      id: "9916",
      leg: isArabic ? "الدمام ← شمال الرياض" : "Dammam → Riyadh North",
      vehicle: "3310",
      driver: isArabic ? "فهد الدوسري" : "Fahad Al-Dosari",
      totalParcels: 25,
      sealNo: "44199",
      stage: "gate-out",
      stageLabel: isArabic ? AR_STRINGS.trips.stage["gate-out"] : EN_STRINGS.trips.stage["gate-out"],
      etaMin: -15,
      plannedArrive: "11:00",
    },
  ];

  test.each([
    ["en-SA", EN_STRINGS, "ltr", false, false],
    ["ar-SA", AR_STRINGS, "rtl", true, false],
    ["ar-AE", AR_STRINGS, "rtl", true, true],
  ] as const)(
    "renders localized arrivals, ETAs, directional arrows, pending seal, and stage CTAs in %s",
    (locale, strings, dir, isArabic, assertLatinDigits) => {
      const copy = strings.inboundDockScreen;
      const view = renderIn(
        locale,
        React.createElement(MobileV2InboundDockScreen, {
          theme,
          locale,
          dockLabel: isArabic ? "رصيف الاستلام · شمال الرياض" : "Dock · Riyadh North",
          trucks: buildTrucks(isArabic),
          onSelectTruck: jest.fn(),
        }),
      );

      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      const leafTexts = collectLeafTexts();
      const labels = collectAccessibleLabels();

      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.todayArrivalsFew,
          { count: formatMobileV2Number(3, locale) },
          locale,
        ),
      );
      expect(leafTexts).toContain(copy.heroHint);
      expect(leafTexts).toContain(strings.trips.eta);
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          strings.trips.etaDuration,
          {
            hours: formatMobileV2Number(5, locale),
            minutes: formatMobileV2Number(12, locale),
          },
          locale,
        ),
      );
      expect(leafTexts).toContain(strings.trips.etaNow);
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          strings.trips.etaLate,
          { minutes: formatMobileV2Number(15, locale) },
          locale,
        ),
      );
      expect(leafTexts).toContain(strings.trips.stage.arrived);
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(copy.ctaWithArrow, { cta: copy.stageCta["in-transit"] }, locale),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(copy.ctaWithArrow, { cta: copy.stageCta.arrived }, locale),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(copy.ctaWithArrow, { cta: copy.stageCta["gate-out"] }, locale),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.truckMeta,
          {
            vehicle: "2240",
            parcels: formatFieldOpsTemplate(
              strings.returnsScreen.parcelCountOne,
              { count: formatMobileV2Number(1, locale) },
              locale,
            ),
            seal: copy.sealPending,
          },
          locale,
        ),
      );
      expect(labels).toContain(
        formatFieldOpsTemplate(
          copy.truckCardA11y,
          { id: "9912", action: copy.stageCta["in-transit"] },
          locale,
        ),
      );

      const ltrIds = Array.from(view.container.querySelectorAll<HTMLElement>('[dir="ltr"]')).map(
        (el) => el.textContent,
      );
      expect(ltrIds).toContain("9912");

      if (isArabic) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect([...leafTexts, ...labels].join(" ")).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect([...leafTexts, ...labels].join(" ")).not.toMatch(ARABIC_INDIC);
      }
    },
  );

  test("renders localized empty dock state in Arabic", () => {
    renderIn(
      "ar-SA",
      React.createElement(MobileV2InboundDockScreen, {
        theme,
        dockLabel: "رصيف الاستلام · شمال الرياض",
        trucks: [],
      }),
    );

    const leafTexts = collectLeafTexts();
    expect(leafTexts).toContain(AR_STRINGS.inboundDockScreen.emptyTitle);
    expect(leafTexts).toContain(AR_STRINGS.inboundDockScreen.emptyBody);
    expect(untranslatedLatin()).toEqual([]);
  });
});

describe("MobileV2LoaderManifestScreen localization (#302)", () => {
  const buildParcels = (isArabic: boolean): ReadonlyArray<MobileV2LoaderManifestParcel> => [
    {
      id: "22841",
      sku: "9921",
      destStopId: "001",
      size: isArabic ? "صغير" : "S",
      weightKg: 1.5,
      cold: false,
      scanned: true,
    },
    {
      id: "22842",
      sku: "7711",
      destStopId: "001",
      size: isArabic ? "متوسط" : "M",
      weightKg: 2.0,
      cold: true,
      scanned: false,
    },
    {
      id: "22843",
      sku: "3308",
      destStopId: "002",
      size: isArabic ? "كبير" : "L",
      weightKg: 0.5,
      cold: true,
      scanned: true,
    },
  ];

  test.each([
    ["en-SA", EN_STRINGS, "ltr", false, false, "1/2", "1/1", "4.0"],
    ["ar-SA", AR_STRINGS, "rtl", true, false, "١/٢", "١/١", "٤٫٠"],
    ["ar-AE", AR_STRINGS, "rtl", true, true, "1/2", "1/1", "4.0"],
  ] as const)(
    "renders summary chips, decimal weights, LTR ratios, and cold chips in %s",
    (locale, strings, dir, isArabic, assertLatinDigits, ratioOne, ratioTwo, totalWeightFormatted) => {
      const copy = strings.loaderManifestScreen;
      const view = renderIn(
        locale,
        React.createElement(MobileV2LoaderManifestScreen, {
          theme,
          locale,
          parcels: buildParcels(isArabic),
        }),
      );

      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      const leafTexts = collectLeafTexts();

      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.coldChainChip,
          { count: formatMobileV2Number(2, locale) },
          locale,
        ),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(copy.totalWeightChip, { weight: totalWeightFormatted }, locale),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.scannedChip,
          { count: formatMobileV2Number(2, locale) },
          locale,
        ),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.pendingChip,
          { count: formatMobileV2Number(1, locale) },
          locale,
        ),
      );
      expect(leafTexts).toContain(copy.coldChip);
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.parcelMeta,
          {
            sku: "9921",
            size: isArabic ? "صغير" : "S",
            weight: formatMobileV2Number(1.5, locale),
          },
          locale,
        ),
      );

      const ltrTexts = Array.from(view.container.querySelectorAll<HTMLElement>('[dir="ltr"]')).map(
        (el) => el.textContent,
      );
      expect(ltrTexts).toContain(ratioOne);
      expect(ltrTexts).toContain(ratioTwo);
      expect(ltrTexts).toContain("001");
      expect(ltrTexts).toContain("22841");

      if (isArabic) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(leafTexts.join(" ")).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect(leafTexts.join(" ")).not.toMatch(ARABIC_INDIC);
      }
    },
  );

  test("renders localized empty manifest state in Arabic", () => {
    renderIn(
      "ar-SA",
      React.createElement(MobileV2LoaderManifestScreen, {
        theme,
        parcels: [],
      }),
    );

    expect(collectLeafTexts()).toContain(AR_STRINGS.loaderManifestScreen.emptyManifest);
    expect(untranslatedLatin()).toEqual([]);
  });
});

describe("MobileV2BayDetailScreen localization (#302)", () => {
  const buildRecent = (
    isArabic: boolean,
    locale: string,
  ): ReadonlyArray<MobileV2BayDetailInduction> => [
    {
      id: "ind-1",
      parcel: "441020",
      dest: isArabic ? `العليا · ${formatMobileV2Number(7821, locale)}` : "Al Olaya · 7821",
      ageMs: 22000,
    },
  ];

  test.each([
    ["en-SA", EN_STRINGS, "ltr", false, false, "42", "/80", "53%", "12"],
    ["ar-SA", AR_STRINGS, "rtl", true, false, "٤٢", "/٨٠", "٥٣%", "١٢"],
    ["ar-AE", AR_STRINGS, "rtl", true, true, "42", "/80", "53%", "12"],
  ] as const)(
    "renders hero counts, slots remaining, bay seal label, and recent inductions in %s",
    (locale, strings, dir, isArabic, assertLatinDigits, countDigits, capSuffix, pctText, bayFormatted) => {
      const copy = strings.bayDetailScreen;
      const view = renderIn(
        locale,
        React.createElement(MobileV2BayDetailScreen, {
          theme,
          locale,
          bayId: "12",
          bayLabel: isArabic ? "العليا · شمال" : "Olaya · North",
          routeId: null,
          transfer: false,
          exception: false,
          count: 42,
          capacity: 80,
          recent: buildRecent(isArabic, locale),
          onContinue: jest.fn(),
          onSealBay: jest.fn(),
        }),
      );

      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      const leafTexts = collectLeafTexts();
      const labels = collectAccessibleLabels();
      const textNodes = collectExactTextNodes();

      expect(leafTexts).toContain(copy.inductedIntoBay);
      expect(textNodes).toContain(countDigits);
      expect(leafTexts).toContain(capSuffix);
      expect(leafTexts).toContain(pctText);
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.slotsRemainingMany,
          { count: formatMobileV2Number(38, locale) },
          locale,
        ),
      );
      expect(leafTexts).toContain(copy.continueInduction);
      expect(leafTexts).toContain(copy.sealBay);
      expect(labels).toContain(
        formatFieldOpsTemplate(copy.sealBayA11y, { bay: bayFormatted }, locale),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.recentInductionsHeading,
          { count: formatMobileV2Number(1, locale) },
          locale,
        ),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.ageSeconds,
          { seconds: formatMobileV2Number(22, locale) },
          locale,
        ),
      );

      if (isArabic) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect([...leafTexts, ...labels].join(" ")).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect([...leafTexts, ...labels].join(" ")).not.toMatch(ARABIC_INDIC);
      }
    },
  );

  test("renders localized transfer CTA and empty recent inductions in Arabic", () => {
    renderIn(
      "ar-SA",
      React.createElement(MobileV2BayDetailScreen, {
        theme,
        bayId: "12",
        bayLabel: "نقل بين المراكز",
        routeId: null,
        transfer: true,
        exception: false,
        count: 10,
        capacity: 10,
        recent: [],
      }),
    );

    const leafTexts = collectLeafTexts();
    expect(leafTexts).toContain(AR_STRINGS.bayDetailScreen.viewTrip);
    expect(leafTexts).toContain(AR_STRINGS.bayDetailScreen.emptyRecent);
    expect(untranslatedLatin()).toEqual([]);
  });
});

describe("MobileV2BayBoardScreen localization (#302)", () => {
  const buildBays = (isArabic: boolean, locale: string): ReadonlyArray<MobileV2BayEntry> => [
    { id: "1", driver: "—", route: null, status: "free", pct: 0 },
    {
      id: "12",
      driver: isArabic ? "عمر السعدي" : "Omar Al-Saadi",
      route: isArabic ? `مسار-${formatMobileV2Number(1, locale)}` : "RT-01",
      status: "loading",
      pct: 88,
    },
    {
      id: "3",
      driver: isArabic ? "يوسف خالد" : "Yousef Khalid",
      route: isArabic ? `مسار-${formatMobileV2Number(3, locale)}` : "RT-03",
      status: "waiting",
      pct: 0,
    },
    {
      id: "4",
      driver: isArabic ? "فريق التنظيف" : "Cleaning crew",
      route: null,
      status: "maint",
      pct: 0,
    },
  ];

  test.each([
    ["en-SA", EN_STRINGS, "ltr", false, false, "12"],
    ["ar-SA", AR_STRINGS, "rtl", true, false, "١٢"],
    ["ar-AE", AR_STRINGS, "rtl", true, true, "12"],
  ] as const)(
    "renders bay numbers, status chips, and driver/route metadata in %s",
    (locale, strings, dir, isArabic, assertLatinDigits, bayTwelve) => {
      const copy = strings.bayBoardScreen;
      const view = renderIn(
        locale,
        React.createElement(MobileV2BayBoardScreen, {
          theme,
          locale,
          bays: buildBays(isArabic, locale),
        }),
      );

      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      const leafTexts = collectLeafTexts();

      expect(leafTexts).toContain(bayTwelve);
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          strings.loaderScan.bay,
          { bay: formatMobileV2Bay("12", locale) },
          locale,
        ),
      );
      expect(leafTexts).toContain(copy.statuses.free);
      expect(leafTexts).toContain(copy.statuses.loading);
      expect(leafTexts).toContain(copy.statuses.waiting);
      expect(leafTexts).toContain(copy.statuses.maint);
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.driverRoute,
          {
            driver: isArabic ? "عمر السعدي" : "Omar Al-Saadi",
            route: isArabic ? `مسار-${formatMobileV2Number(1, locale)}` : "RT-01",
          },
          locale,
        ),
      );

      if (isArabic) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(leafTexts.join(" ")).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect(leafTexts.join(" ")).not.toMatch(ARABIC_INDIC);
      }
    },
  );

  test("renders localized empty bay board state and bidi-isolates Latin route codes in Arabic", () => {
    const populated = renderIn(
      "ar-SA",
      React.createElement(MobileV2BayBoardScreen, {
        theme,
        bays: [{ id: "B", driver: "عمر السعدي", route: "RT-2026-0502-A", status: "loading", pct: 50 }],
      }),
    );

    const populatedTexts = collectLeafTexts();
    expect(populatedTexts).toContain(
      AR_STRINGS.bayBoardScreen.driverRoute
        .replace("{driver}", isolateFieldOpsValue("عمر السعدي", "ar-SA"))
        .replace("{route}", isolateFieldOpsValue("RT-2026-0502-A", "ar-SA")),
    );
    populated.unmount();

    renderIn(
      "ar-SA",
      React.createElement(MobileV2BayBoardScreen, {
        theme,
        bays: [],
      }),
    );
    expect(collectLeafTexts()).toContain(AR_STRINGS.bayBoardScreen.emptyBays);
    expect(untranslatedLatin()).toEqual([]);
  });
});
