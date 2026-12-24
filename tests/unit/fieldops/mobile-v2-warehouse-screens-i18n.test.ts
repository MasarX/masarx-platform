/** @jest-environment jsdom */
// #302: FieldOps V2 warehouse, loader, dock, and bay screens
// (ManifestDetail, LoaderToday, InboundDock, LoaderManifest, BayDetail, BayBoard)
// localize all visible copy, pluralized counts, weights, bay codes, percentages,
// clock times, directional arrows, and accessible names in EN, ar-SA and bare `ar`
// (Arabic-Indic digits + RTL), and ar-AE (Latin digits + RTL) with zero English
// leakage in Arabic and bidi isolation for mixed-direction IDs. Server rows keep
// their English text: the screens show catalog text by row key.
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
  type FieldOpsStrings,
} from "../../../apps/fieldops/src/i18n";
import { reportUncataloguedLabel } from "../../../apps/fieldops/src/mobile-debug";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2LocaleCode,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import {
  formatMobileV2Bay,
  formatMobileV2Eta,
  formatMobileV2Number,
  formatMobileV2ParcelCount,
  formatMobileV2WallClock,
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
  type MobileV2InboundStage,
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
  type MobileV2LoaderQuickActionId,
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
// The last-resort raw label path reports the unknown key; the report itself is
// covered by mobile-debug's own tests.
jest.mock("../../../apps/fieldops/src/mobile-debug", () => ({ reportUncataloguedLabel: jest.fn() }));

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

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("FieldOps i18n catalog parity for warehouse, loader, dock, and bay screens (#302)", () => {
  test.each([
    "loaderToday",
    "loaderManifestScreen",
    "bayBoardScreen",
    "bayDetailScreen",
    "inboundDockScreen",
    "manifestDetailScreen",
    "warehouseStatus",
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

  test("reuses existing catalog entries instead of duplicating them", () => {
    // trips.stage.loading, trips.parcels, receiveSheet.checkSealCta, stop.parcelStatus.pending,
    // routeLoad.{cold,pending,markMissing}, cleaningScreen.itemA11y, lookupScreen.metaPair
    // and routeStopDetail.kg own these values.
    for (const catalog of [EN_STRINGS, AR_STRINGS]) {
      for (const key of ["waveSummary", "coldChainLabel", "quickActionA11y", "driverStatuses"]) {
        expect(catalog.loaderToday).not.toHaveProperty(key);
      }
      expect(catalog.bayBoardScreen).not.toHaveProperty("statuses");
      expect(catalog.bayBoardScreen).not.toHaveProperty("driverRoute");
      expect(catalog.inboundDockScreen).not.toHaveProperty("sealPending");
      expect(catalog.inboundDockScreen.stageCta).not.toHaveProperty("arrived");
      for (const key of ["parcelsHeading", "markMissing", "originMerchantCity"]) {
        expect(catalog.manifestDetailScreen).not.toHaveProperty(key);
      }
      expect(catalog.manifestDetailScreen.statusNotes).not.toHaveProperty("pending");
      expect(catalog.warehouseStatus).not.toHaveProperty("loading");
    }
  });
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
    ["ar", AR_STRINGS, "rtl", true, false],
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
          strings.lookupScreen.metaPair,
          {
            primary: isArabic ? "متجر ليلى" : "Layla Boutique",
            secondary: isArabic ? "الرياض" : "Riyadh",
          },
          locale,
        ),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(copy.waybillSealedAtHub, { waybillId: "7740" }, locale),
      );
      expect(leafTexts).toContain(copy.shortScan);
      expect(leafTexts).toContain(strings.trips.parcels);
      expect(leafTexts).toContain(copy.statusNotes.scanned);
      expect(leafTexts).toContain(strings.routeLoad.pending);
      expect(leafTexts).toContain(copy.statusNotes.missing);
      expect(leafTexts).toContain(copy.statusNotes.extra);
      expect(leafTexts).toContain(strings.routeLoad.markMissing);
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
        expect([...leafTexts, ...labels].join(" ")).not.toMatch(/[⁨⁩]/);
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
    // #2143: the Latin waybill id renders in its own monospace run, so match the line's full text.
    const sealedLine = AR_STRINGS.manifestDetailScreen.waybillSealedAtHub.replace(
      "{waybillId}",
      isolateFieldOpsValue("WB-RYD-7740", "ar-SA"),
    );
    expect(completeView.getByText((own, el) => own !== "" && el?.textContent === sealedLine)).toBeTruthy();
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
  // The exact rows resolve_fieldops_loader_today_v1 returns (migration
  // 202605281800_fieldops_mobile_v2_warehouse_loader_readback_v1.sql:582-589):
  // fixed English text the screen must never show.
  const SERVER_QUICK_ACTIONS: ReadonlyArray<MobileV2LoaderQuickAction> = [
    { id: "loader-scan", icon: "scan", label: "Scan-out", sub: "Induct parcels" },
    { id: "loader-manifest", icon: "list", label: "Manifest", sub: "Route manifest" },
    { id: "bay-board", icon: "package", label: "Bay board", sub: "Driver queue - cages" },
    { id: "inbound", icon: "truck", label: "Inbound dock", sub: "Arrivals" },
    { id: "hold", icon: "flag", label: "Hold queue", sub: "Exceptions" },
    { id: "sync", icon: "cloud-up", label: "Sync", sub: "Outbox" },
  ];

  const expectedTiles = (
    strings: FieldOpsStrings,
  ): ReadonlyArray<readonly [MobileV2LoaderQuickActionId, string, string]> => {
    const tiles = strings.loaderToday.quickActionTiles;
    return [
      ["loader-scan", strings.taskViews.typeScanOut, tiles.scanOutSub],
      ["loader-manifest", strings.trips.manifest, tiles.manifestSub],
      ["bay-board", tiles.bayBoard, tiles.bayBoardSub],
      ["inbound", tiles.inboundDock, tiles.inboundDockSub],
      ["hold", strings.shell.screenTitles.hold, strings.header.exceptions],
      ["sync", strings.taskViews.typeSync, strings.shell.outboxLabel],
    ];
  };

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
    ["ar", AR_STRINGS, "rtl", true, false, "٥", "/٩", "٥٦%"],
    ["ar-AE", AR_STRINGS, "rtl", true, true, "5", "/9", "56%"],
  ] as const)(
    "renders wave metrics, catalog quick-action tiles, driver status chips, cut-off clock, and numerals in %s",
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
          quickActions: SERVER_QUICK_ACTIONS,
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
      const cutOff = formatMobileV2WallClock("07:30", locale);
      expect(leafTexts).toContain(cutOff);
      expect(cutOff).toMatch(assertLatinDigits || !isArabic ? /7:30/ : /٧:٣٠/);
      expect(leafTexts).toContain(strings.routeLoad.cold);
      expect(leafTexts).toContain(copy.routesLabel);
      expect(leafTexts).toContain(copy.quickActionsHeading);
      expect(leafTexts).toContain(copy.driversInQueueHeading);
      expect(leafTexts).toContain(strings.trips.stage.loading);
      expect(leafTexts).toContain(strings.warehouseStatus.waiting);

      for (const [, label, sub] of expectedTiles(strings)) {
        expect(leafTexts).toContain(label);
        expect(leafTexts).toContain(sub);
        expect(labels).toContain(
          formatFieldOpsTemplate(strings.cleaningScreen.itemA11y, { label, sub }, locale),
        );
      }

      const expectedWaveSummary = formatFieldOpsTemplate(
        strings.lookupScreen.metaPair,
        {
          primary: formatFieldOpsTemplate(
            copy.parcelsLeftFew,
            { count: formatMobileV2Number(4, locale) },
            locale,
          ),
          secondary: formatFieldOpsTemplate(
            copy.driversWaitingTwo,
            { count: formatMobileV2Number(2, locale) },
            locale,
          ),
        },
        locale,
      );
      expect(leafTexts).toContain(expectedWaveSummary);

      expect(leafTexts).toContain(formatMobileV2ParcelCount(3, locale));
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
        for (const row of SERVER_QUICK_ACTIONS) {
          expect(leafTexts).not.toContain(row.label);
          expect(leafTexts).not.toContain(row.sub);
        }
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect([...leafTexts, ...labels].join(" ")).not.toMatch(/[⁨⁩]/);
      }
      if (assertLatinDigits) {
        expect([...leafTexts, ...labels].join(" ")).not.toMatch(ARABIC_INDIC);
      }
      expect(reportUncataloguedLabel).not.toHaveBeenCalled();
    },
  );

  test("shows a tile id the catalog does not know with its row text and reports it", () => {
    renderIn(
      "en-SA",
      React.createElement(MobileV2LoaderTodayScreen, {
        theme,
        locale: "en-SA",
        waveLabel: "",
        cutOff: "",
        coldChainCount: 0,
        liveRoutes: 0,
        totalParcels: 0,
        scannedParcels: 0,
        driversWaiting: 0,
        quickActions: [
          { id: "future-tile" as string as MobileV2LoaderQuickActionId, icon: "scan", label: "Future tile", sub: "Later" },
        ],
        drivers: [],
      }),
    );

    const leafTexts = collectLeafTexts();
    expect(leafTexts).toContain("Future tile");
    expect(leafTexts).toContain("Later");
    expect(reportUncataloguedLabel).toHaveBeenCalledWith("loader_today_quick_action", "future-tile");
  });

  test("renders the localized quick-actions error state and an empty cut-off in Arabic", () => {
    renderIn(
      "ar-SA",
      React.createElement(MobileV2LoaderTodayScreen, {
        theme,
        locale: "ar-SA",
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
  // Rows keep the source's English stage text; the chip comes from the catalog.
  const buildTrucks = (isArabic: boolean): ReadonlyArray<MobileV2InboundTruck> => [
    {
      id: "9912",
      leg: isArabic ? "شمال الرياض ← وسط جدة" : "Riyadh North → Jeddah Central",
      vehicle: "8821",
      driver: isArabic ? "طارق الرشيدي" : "Tariq Al-Rashidi",
      totalParcels: 412,
      sealNo: "44102",
      stage: "in-transit",
      stageLabel: "In transit",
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
      stageLabel: "Arrived",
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
      stageLabel: "Gate-out",
      etaMin: -15,
      plannedArrive: "11:00",
    },
  ];

  test.each([
    ["en-SA", EN_STRINGS, "ltr", false, false],
    ["ar-SA", AR_STRINGS, "rtl", true, false],
    ["ar", AR_STRINGS, "rtl", true, false],
    ["ar-AE", AR_STRINGS, "rtl", true, true],
  ] as const)(
    "renders localized arrivals, ETAs, planned times, directional arrows, pending seal, and stage CTAs in %s",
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
      expect(leafTexts).toContain(formatMobileV2Eta(312, locale, { showLate: true }));
      expect(leafTexts).toContain(strings.trips.etaNow);
      const late = formatMobileV2Eta(-15, locale, { showLate: true });
      expect(late).toBe(strings.trips.etaLate.replace("{minutes}", formatMobileV2Number(15, locale)));
      expect(leafTexts).toContain(late);
      const stages: ReadonlyArray<MobileV2InboundStage> = ["in-transit", "arrived", "gate-out"];
      for (const stage of stages) expect(leafTexts).toContain(strings.trips.stage[stage]);
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(copy.ctaWithArrow, { cta: copy.stageCta["in-transit"] }, locale),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(copy.ctaWithArrow, { cta: strings.receiveSheet.checkSealCta }, locale),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(copy.ctaWithArrow, { cta: copy.stageCta["gate-out"] }, locale),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.truckMeta,
          {
            vehicle: "2240",
            parcels: formatMobileV2ParcelCount(1, locale),
            seal: strings.stop.parcelStatus.pending,
          },
          locale,
        ),
      );
      const plannedTime = formatMobileV2WallClock("13:15", locale);
      expect(plannedTime).not.toContain("13:15");
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.driverPlannedArrive,
          { driver: isArabic ? "سيف المزروعي" : "Saif Al-Mazrouei", time: plannedTime },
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
        expect([...leafTexts, ...labels].join(" ")).not.toMatch(/[⁨⁩]/);
      }
      if (assertLatinDigits) {
        expect([...leafTexts, ...labels].join(" ")).not.toMatch(ARABIC_INDIC);
      }
      expect(reportUncataloguedLabel).not.toHaveBeenCalled();
    },
  );

  test("shows a stage the catalog does not know with its row text and reports it", () => {
    renderIn(
      "en-SA",
      React.createElement(MobileV2InboundDockScreen, {
        theme,
        locale: "en-SA",
        dockLabel: "Dock",
        trucks: [
          {
            id: "9920",
            leg: "Riyadh North → Jeddah Central",
            vehicle: "8821",
            driver: "Tariq Al-Rashidi",
            totalParcels: 1,
            sealNo: null,
            stage: "held" as string as MobileV2InboundStage,
            stageLabel: "Held at gate",
            etaMin: 0,
            plannedArrive: "",
          },
        ],
      }),
    );

    expect(collectLeafTexts()).toContain("Held at gate");
    expect(reportUncataloguedLabel).toHaveBeenCalledWith("inbound_dock_stage", "held");
  });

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
    ["en-SA", EN_STRINGS, "ltr", false, false, "1/2", "1/1", "4.0", "3.5"],
    ["ar-SA", AR_STRINGS, "rtl", true, false, "١/٢", "١/١", "٤٫٠", "٣٫٥"],
    ["ar", AR_STRINGS, "rtl", true, false, "١/٢", "١/١", "٤٫٠", "٣٫٥"],
    ["ar-AE", AR_STRINGS, "rtl", true, true, "1/2", "1/1", "4.0", "3.5"],
  ] as const)(
    "renders summary chips, decimal weights with the catalog kg unit, LTR ratios, and cold chips in %s",
    (locale, strings, dir, isArabic, assertLatinDigits, ratioOne, ratioTwo, totalWeightFormatted, groupWeightFormatted) => {
      const copy = strings.loaderManifestScreen;
      const unit = strings.routeStopDetail.kg;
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
        formatFieldOpsTemplate(copy.totalWeightChip, { weight: totalWeightFormatted, unit }, locale),
      );
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          copy.groupSummary,
          { parcels: formatMobileV2ParcelCount(2, locale), weight: groupWeightFormatted, unit },
          locale,
        ),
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
            unit,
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
        expect(leafTexts.join(" ")).not.toMatch(/[⁨⁩]/);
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
    ["ar", AR_STRINGS, "rtl", true, false, "٤٢", "/٨٠", "٥٣%", "١٢"],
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
        expect([...leafTexts, ...labels].join(" ")).not.toMatch(/[⁨⁩]/);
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
    ["ar", AR_STRINGS, "rtl", true, false, "١٢"],
    ["ar-AE", AR_STRINGS, "rtl", true, true, "12"],
  ] as const)(
    "renders bay numbers, status chips, and driver/route metadata in %s",
    (locale, strings, dir, isArabic, assertLatinDigits, bayTwelve) => {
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
      expect(leafTexts).toContain(strings.warehouseStatus.free);
      expect(leafTexts).toContain(strings.trips.stage.loading);
      expect(leafTexts).toContain(strings.warehouseStatus.waiting);
      expect(leafTexts).toContain(strings.warehouseStatus.maint);
      expect(leafTexts).toContain(
        formatFieldOpsTemplate(
          strings.lookupScreen.metaPair,
          {
            primary: isArabic ? "عمر السعدي" : "Omar Al-Saadi",
            secondary: isArabic ? `مسار-${formatMobileV2Number(1, locale)}` : "RT-01",
          },
          locale,
        ),
      );

      if (isArabic) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(leafTexts.join(" ")).not.toMatch(/[⁨⁩]/);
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
      AR_STRINGS.lookupScreen.metaPair
        .replace("{primary}", isolateFieldOpsValue("عمر السعدي", "ar-SA"))
        .replace("{secondary}", isolateFieldOpsValue("RT-2026-0502-A", "ar-SA")),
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
