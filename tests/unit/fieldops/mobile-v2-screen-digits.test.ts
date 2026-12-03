/** @jest-environment jsdom */
// #1761 and #1754: each FieldOps V2 screen shows its numbers through the
// numeral policy. Bare `ar` shows Arabic-Indic digits; `ar-AE` and `en` keep
// Latin. Each screen gets 47 at one number site; on main bare `ar` shows "47".
import * as React from "react";
import { cleanup, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { MOBILE_V2_PREVIEW_MORE_OUTBOX, MOBILE_V2_PREVIEW_USER } from "../../../apps/fieldops/src/fixtures/mobile-v2-more-fixtures";
import { MOBILE_V2_PREVIEW_PICKUPS } from "../../../apps/fieldops/src/fixtures/mobile-v2-pickups-fixtures";
import { MOBILE_V2_PREVIEW_ROUTE } from "../../../apps/fieldops/src/fixtures/mobile-v2-route-fixtures";
import { MOBILE_V2_PREVIEW_STOP } from "../../../apps/fieldops/src/fixtures/mobile-v2-stop-fixtures";
import { MOBILE_V2_PREVIEW_TASKS } from "../../../apps/fieldops/src/fixtures/mobile-v2-tasks-fixtures";
import { MOBILE_V2_PREVIEW_TRIPS } from "../../../apps/fieldops/src/fixtures/mobile-v2-trips-fixtures";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_LOADER_DEFAULT_POLICY } from "../../../apps/fieldops/src/mobile-v2-loader-policy";
import { MobileV2LoaderScanScreen } from "../../../apps/fieldops/src/mobile-v2-loader-scan-screen";
import { MobileV2MapScreen } from "../../../apps/fieldops/src/mobile-v2-map-screen";
import { MobileV2MoreScreen } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import { MobileV2PickupDetailScreen } from "../../../apps/fieldops/src/mobile-v2-pickup-detail-screen";
import { MOBILE_V2_POD_DEFAULT_POLICY } from "../../../apps/fieldops/src/mobile-v2-pod-policy";
import { MobileV2PodScreen } from "../../../apps/fieldops/src/mobile-v2-pod-screen";
import { MobileV2RiderTodayScreen } from "../../../apps/fieldops/src/mobile-v2-rider-today-screen";
import { MobileV2RouteScreen } from "../../../apps/fieldops/src/mobile-v2-route-screen";
import { MobileV2StopScreen } from "../../../apps/fieldops/src/mobile-v2-stop-screen";
import { MobileV2TasksScreen } from "../../../apps/fieldops/src/mobile-v2-tasks-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import { MobileV2TodayScreen } from "../../../apps/fieldops/src/mobile-v2-today-screen";
import { MobileV2TripNavScreen } from "../../../apps/fieldops/src/mobile-v2-trip-nav-screen";
import { MobileV2TripsScreen } from "../../../apps/fieldops/src/mobile-v2-trips-screen";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock("expo-camera", () => ({ CameraView: () => null, useCameraPermissions: () => [null, jest.fn()] }), { virtual: true });

const theme = MOBILE_V2_THEMES.light;
const noop = () => undefined;
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};
const route = MOBILE_V2_PREVIEW_ROUTE;
const LOCALES = ["ar", "ar-AE", "en"] as const;
const SHOWN = { ar: "٤٧", "ar-AE": "47", en: "47" } as const;

function shown(): string {
  const parts: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) parts.push(node.textContent ?? "");
  for (const el of Array.from(document.body.querySelectorAll("[aria-label]"))) parts.push(` ${el.getAttribute("aria-label") ?? ""}`);
  return parts.join("");
}

const SCREENS: ReadonlyArray<readonly [string, (locale: string) => React.ReactElement]> = [
  ["today (#1754: parcel count)", (locale) => React.createElement(MobileV2TodayScreen, {
    theme, locale, done: 3, total: 10, pending: 6, failed: 1, slaRisk: 2, etaFinish: "17:40", distanceKm: 12,
    codExpected: 150, codCurrency: "SAR", blockers: [],
    activeStop: { id: "stop-1", seq: 4, customer: "Test Recipient", address: "Test Address", sla: "10:30", cod: 50, fragile: false, parcels: 47 },
    onOpenPreShift: noop, onOptimizeRoute: noop, onContinueStop: noop,
  })],
  ["more (outbox age)", (locale) => React.createElement(MobileV2MoreScreen, {
    theme, locale, activeThemeKey: "light", availableThemeKeys: ["light"], onSelectTheme: noop,
    activeRole: "driver", availableRoles: ["driver"], onSelectRole: noop, capabilities: ["scan"], online: true,
    outbox: [{ ...MOBILE_V2_PREVIEW_MORE_OUTBOX[0]!, ageMin: 47 }],
    userName: MOBILE_V2_PREVIEW_USER.name, userBadge: "DRV", onOpenIncident: noop,
  })],
  ["loader scan (recent scans)", (locale) => React.createElement(MobileV2LoaderScanScreen, {
    theme, locale, policy: MOBILE_V2_LOADER_DEFAULT_POLICY, mode: "single", onChangeMode: noop,
    activeActionKey: MOBILE_V2_LOADER_DEFAULT_POLICY.actions[0]!.key, onChangeActionKey: noop, contextLabels: {},
    recentScans: Array.from({ length: 47 }, (_, i) => ({ id: `scan-${i}`, code: `TEST-${i}`, action: "load", mode: "single" as const, status: "ok" as const, time: "10:30" })),
    onSimulateScan: noop, onSubmit: noop,
  })],
  ["map (active stop)", (locale) => React.createElement(MobileV2MapScreen, {
    theme, locale, routeId: route.mapRouteId, pendingCount: route.mapPendingCount, distanceLeftKm: route.mapDistanceLeftKm,
    alerts: [], upcoming: [], active: { ...route.mapActive, seq: 47 }, followEnabled: true, trafficEnabled: true, currency: route.currency,
    onToggleFollow: noop, onToggleTraffic: noop, onOptimize: noop, onOpenList: noop, onSelectStop: noop,
    onCallActive: noop, onMessageActive: noop, onOpenActive: noop,
  })],
  ["route (stop number)", (locale) => React.createElement(MobileV2RouteScreen, {
    theme, locale, activeView: route.activeView, views: route.views, rows: [{ ...route.rows[0]!, seq: 47 }], totalStops: 1,
    searchValue: "", density: route.density, sortLabel: route.sortLabel, groupLabel: route.groupLabel, filterCount: 0, dirty: false,
    currency: route.currency, onSearchChange: noop, onOpenViews: noop, onOpenFilters: noop, onOpenGroup: noop, onOpenSort: noop,
    onToggleDensity: noop, onSaveView: noop, onOpenMap: noop, onOpenScan: noop, onSelectStop: noop, onClearFilters: noop,
  })],
  ["trips (scanned parcels)", (locale) => React.createElement(MobileV2TripsScreen, {
    theme, locale, trips: [{ ...MOBILE_V2_PREVIEW_TRIPS[0]!, scanned: 47 }], tab: "all", onTabChange: noop, onOpenTrip: noop,
  })],
  ["rider today (trip count)", (locale) => React.createElement(MobileV2RiderTodayScreen, {
    theme, locale, greetingName: "Test Rider", employeeId: "0001", online: true, earningsToday: 120, tripsCompleted: 47,
    rating: 4.8, shiftDuration: "3:20", active: null, upcoming: [], currency: "SAR",
    onNavigatePickup: noop, onCallVendor: noop, onMessageVendor: noop, onPauseQueue: noop,
  })],
  ["proof of delivery (parcels to scan)", (locale) => React.createElement(MobileV2PodScreen, {
    theme, locale, policy: { ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["scan"] }, contextKey: "stop-test-1",
    scanExpectedParcels: Array.from({ length: 47 }, (_, i) => ({ id: `parcel-${i}`, code: `TEST-PARCEL-${i}` })),
    initialArtifacts: [], handoverModes: [], onRetryHandoverModes: noop,
    failSheetOpen: false, onCloseFailSheet: noop, onExit: noop, onCommit: noop, onSubmitFail: noop,
  })],
  ["pickup detail (picked count)", (locale) => React.createElement(MobileV2PickupDetailScreen, {
    theme, locale, pickup: { ...MOBILE_V2_PREVIEW_PICKUPS[0]!, picked: 47 },
    onGo: noop, onCall: noop, onWhatsApp: noop, onScanParcel: noop, onAddManually: noop, onConfirm: noop, onFail: noop,
  })],
  ["tasks (total)", (locale) => React.createElement(MobileV2TasksScreen, {
    theme, locale, query: "", onQueryChange: noop, viewMode: "list", onViewModeChange: noop, onTaskPress: noop,
    state: { kind: "ready", tasks: Array.from({ length: 47 }, (_, i) => ({ ...MOBILE_V2_PREVIEW_TASKS[i % MOBILE_V2_PREVIEW_TASKS.length]!, id: `task-${i}` })) },
  })],
  ["trip navigation (distance)", (locale) => React.createElement(MobileV2TripNavScreen, {
    theme, locale,
    trip: { id: "trip-1", vehicle: "Test Vehicle", destName: "Test Hub", etaMin: 75, distanceKm: 47, plannedArrive: "10:30", nextInstructionPrimary: "Turn right", nextInstructionSecondary: "Then left" },
  })],
  ["stop detail (stop number)", (locale) => React.createElement(MobileV2StopScreen, {
    theme, locale, stop: { ...MOBILE_V2_PREVIEW_STOP, seq: 47 }, onCall: noop, onWhatsApp: noop, onNavigate: noop, onScanParcel: noop,
  })],
];

afterEach(cleanup);

describe.each(SCREENS)("%s", (_name, screenFor) => {
  test.each(LOCALES)("shows the number in %s digits", (locale) => {
    render(React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) },
      children: screenFor(locale),
    }));
    const text = shown();
    expect(text).toContain(SHOWN[locale]);
    if (locale !== "ar") expect(text).not.toMatch(/[٠-٩]/);
  });
});
