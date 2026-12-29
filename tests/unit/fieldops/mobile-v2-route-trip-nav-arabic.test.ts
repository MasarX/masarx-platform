/** @jest-environment jsdom */
// #302: the FieldOps V2 route screen and trip navigation screen show no English
// in Arabic. Each renders in the Arabic display locale on the DOM that
// react-native-web produces. The check reads every text node, accessible name
// and placeholder, and the provider root must carry dir="rtl". The synthetic
// data is Arabic or digits, so any Latin word left is untranslated UI text.
import * as React from "react";
import { render, screen } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import {
  MobileV2RouteScreen,
  type MobileV2RouteManifestSummary,
  type MobileV2RouteScreenProps,
  type MobileV2RouteStop,
} from "../../../apps/fieldops/src/mobile-v2-route-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import { MobileV2TripNavScreen } from "../../../apps/fieldops/src/mobile-v2-trip-nav-screen";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});

const LOCALE = "ar-SA";
const theme = MOBILE_V2_THEMES.light;
const noop = () => undefined;
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

function renderArabic(child: React.ReactElement) {
  return render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale: LOCALE, direction: localeDirectionDefault(LOCALE) },
      children: child,
    }),
  );
}

// ISO currency code SAR stays Latin by design (#2063).
const ALLOWED_LATIN = /\bSAR\b/g;

function untranslated(): string[] {
  const values: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) values.push(node.textContent ?? "");
  for (const el of Array.from(document.body.querySelectorAll("[aria-label],[placeholder]"))) {
    values.push(el.getAttribute("aria-label") ?? "", el.getAttribute("placeholder") ?? "");
  }
  return values.filter((value) => /[A-Za-z]{2,}/.test(value.replace(ALLOWED_LATIN, "")));
}

function expectArabicRtl(view: ReturnType<typeof render>): void {
  expect(untranslated()).toEqual([]);
  expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe("rtl");
  expect(document.documentElement.dir).toBe("rtl");
}

const STATUSES = ["current", "pending", "done", "failed", "partial", "sla"] as const;
const stops: MobileV2RouteStop[] = STATUSES.map((status, index) => ({
  id: `stop-${index + 1}`,
  seq: index + 1,
  customer: `مستلم تجريبي ${index + 1}`,
  address: "عنوان تجريبي",
  sla: "10:30",
  status,
  cod: index === 0 ? 50 : 0,
  codCurrency: "SAR",
  fragile: index === 0,
  attempts: index === 0 ? 2 : 1,
}));

const manifest = (state: Partial<MobileV2RouteManifestSummary>): MobileV2RouteManifestSummary => ({
  routeLabel: "مسار تجريبي 1",
  assignmentLabel: "مُسند",
  scanOutLabel: "تم المسح",
  departureLabel: "جاهز",
  readyForDeparture: true,
  departed: false,
  ...state,
});

function renderLocale(locale: string, child: React.ReactElement) {
  return render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) },
      children: child,
    }),
  );
}

function routeProps(overrides: Partial<MobileV2RouteScreenProps>): MobileV2RouteScreenProps {
  const view = { id: "mine", name: AR_STRINGS.taskViews.routeViewMine, emoji: "🛣", builtin: true };
  return {
    theme,
    locale: LOCALE,
    activeView: view,
    views: [view],
    rows: stops,
    totalStops: stops.length,
    searchValue: "",
    density: "comfy",
    sortLabel: AR_STRINGS.taskViews.routeSortSequence,
    groupLabel: AR_STRINGS.taskViews.groupNone,
    filterCount: 2,
    dirty: true,
    onSearchChange: noop,
    onOpenFilters: noop,
    onOpenGroup: noop,
    onOpenSort: noop,
    onToggleDensity: noop,
    onSaveView: noop,
    onOpenScan: noop,
    onConfirmDeparture: noop,
    onSelectStop: noop,
    onClearFilters: noop,
    ...overrides,
  };
}

describe("FieldOps V2 route and trip navigation screens in Arabic (#302)", () => {
  test.each([
    ["en-US", EN_STRINGS.route],
    [LOCALE, AR_STRINGS.route],
  ] as const)("keeps the departure control discoverable while scan-out is required (%s)", (locale, strings) => {
    renderLocale(locale, React.createElement(MobileV2RouteScreen, routeProps({
      locale,
      manifestSummary: manifest({ readyForDeparture: false }),
    })));

    const departure = screen.getByTestId("mobile-v2-route-confirm-departure");
    expect(departure.getAttribute("aria-disabled")).toBe("true");
    expect(departure.textContent).toContain(strings.scanOutRequired);
    expect(departure.getAttribute("aria-label")).toContain(strings.confirmDepartureA11y);
    expect(departure.getAttribute("aria-label")).toContain(strings.scanOutRequired);
  });

  test.each([
    ["ready to depart", { manifestSummary: manifest({}) }],
    ["departing", { manifestSummary: manifest({}), isConfirmingDeparture: true }],
    ["departed", { manifestSummary: manifest({ departed: true }), density: "compact" as const, filterCount: 0, dirty: false }],
    ["waiting for scan-out", { manifestSummary: manifest({ readyForDeparture: false }) }],
  ])("route (%s) shows no English and lays out RTL", (_name, overrides) => {
    const view = renderArabic(React.createElement(MobileV2RouteScreen, routeProps(overrides)));
    expectArabicRtl(view);
  });

  test("route grouped by status shows no English and lays out RTL", () => {
    const groups = [{ key: "pending", label: AR_STRINGS.taskViews.statusPending, rows: stops.slice(0, 2) }];
    const view = renderArabic(React.createElement(MobileV2RouteScreen, routeProps({ groups, groupLabel: AR_STRINGS.taskViews.routeGroupStatus })));
    expectArabicRtl(view);
  });

  test("route with no matching stops shows no English and lays out RTL", () => {
    const view = renderArabic(React.createElement(MobileV2RouteScreen, routeProps({ rows: [], totalStops: 0 })));
    expectArabicRtl(view);
  });

  test("trip navigation shows no English and lays out RTL", () => {
    const view = renderArabic(React.createElement(MobileV2TripNavScreen, {
      theme,
      locale: LOCALE,
      // etaMin > 0: the ETA formatter's "Now" is #1112, outside this screen.
      trip: {
        id: "trip-1",
        vehicle: "مركبة تجريبية",
        sealNo: null,
        dest: { name: "مركز تجريبي" },
        etaMin: 45,
        distanceKm: 120,
        plannedArrive: "14:20",
      },
      onOpenDirections: noop,
      onReportIncident: noop,
      onArrived: noop,
    }));
    expectArabicRtl(view);
  });
});
