/** @jest-environment jsdom */
// #1761 and #1754: each FieldOps V2 screen shows its numbers through the
// numeral policy. Bare `ar` and `ar-SA` show Arabic-Indic digits; `ar-AE` and
// `en` keep Latin. Today checks every number it shows; each other screen gets
// 47 at one number site. The shell chips and tab badge, the map pins and
// clusters, the proof-of-delivery scan gate after a locale switch and the
// profile stats and document expiry chips are checked too. Expected digits are literals (QA class rule
// https://github.com/MasarX/masarx-platform/issues/1758#issuecomment-7395138382).
// On main bare `ar` shows Latin digits.
import * as React from "react";
import { cleanup, render, screen } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { AR_STRINGS, EN_STRINGS, formatFieldOpsTemplate } from "../../../apps/fieldops/src/i18n";
import { MOBILE_V2_PREVIEW_MORE_OUTBOX, MOBILE_V2_PREVIEW_USER } from "../../../apps/fieldops/src/fixtures/mobile-v2-more-fixtures";
import { MOBILE_V2_PREVIEW_PICKUPS } from "../../../apps/fieldops/src/fixtures/mobile-v2-pickups-fixtures";
import { MOBILE_V2_PREVIEW_ROUTE } from "../../../apps/fieldops/src/fixtures/mobile-v2-route-fixtures";
import { MOBILE_V2_PREVIEW_STOP } from "../../../apps/fieldops/src/fixtures/mobile-v2-stop-fixtures";
import { MOBILE_V2_PREVIEW_TASKS } from "../../../apps/fieldops/src/fixtures/mobile-v2-tasks-fixtures";
import { MOBILE_V2_PREVIEW_TRIPS } from "../../../apps/fieldops/src/fixtures/mobile-v2-trips-fixtures";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MobileV2FxMap } from "../../../apps/fieldops/src/mobile-v2-fx-map";
import { MOBILE_V2_LOADER_DEFAULT_POLICY } from "../../../apps/fieldops/src/mobile-v2-loader-policy";
import { MobileV2LoaderScanScreen } from "../../../apps/fieldops/src/mobile-v2-loader-scan-screen";
import { MobileV2MapScreen } from "../../../apps/fieldops/src/mobile-v2-map-screen";
import { MobileV2MoreScreen } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import { localizeMobileV2Navigation, parseMobileV2NavigationPayload } from "../../../apps/fieldops/src/mobile-v2-navigation";
import { MobileV2PickupDetailScreen } from "../../../apps/fieldops/src/mobile-v2-pickup-detail-screen";
import { MOBILE_V2_POD_DEFAULT_POLICY } from "../../../apps/fieldops/src/mobile-v2-pod-policy";
import { MobileV2PodScreen } from "../../../apps/fieldops/src/mobile-v2-pod-screen";
import { MOBILE_V2_PREVIEW_PROFILE } from "../../../apps/fieldops/src/fixtures/mobile-v2-profile-fixtures";
import { MobileV2ProfileScreen } from "../../../apps/fieldops/src/mobile-v2-profile-screen";
import { MobileV2RiderTodayScreen } from "../../../apps/fieldops/src/mobile-v2-rider-today-screen";
import { MobileV2RouteScreen } from "../../../apps/fieldops/src/mobile-v2-route-screen";
import { fieldopsRouteQuery, projectMobileV2TodaySummary } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { BottomTabs, SyncBanner } from "../../../apps/fieldops/src/mobile-v2-shell";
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
// SVG groups and text render as DOM so the map labels can be read.
jest.mock("react-native-svg", () => {
  const R = jest.requireActual<typeof import("react")>("react");
  const Shape = () => null;
  const Group = ({ children }: { readonly children?: React.ReactNode }) => R.createElement("div", null, children);
  const Label = ({ children }: { readonly children?: React.ReactNode }) => R.createElement("span", null, children);
  return { __esModule: true, default: Group, Circle: Shape, Defs: Shape, G: Group, Path: Shape, Pattern: Shape, Rect: Shape, Text: Label };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
// Mocked by its resolved path, as the other FieldOps suites do. A virtual mock leaves a
// "expo-camera" id in the worker's shared resolver cache, so a later suite in the same
// worker that mocks expo-camera by path would load the real module.
jest.mock(require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }), () => ({
  CameraView: () => null, useCameraPermissions: () => [null, jest.fn()],
}));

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

function themed(locale: string, child: React.ReactElement): React.ReactElement {
  return React.createElement(MobileV2ThemeProvider, {
    storage,
    initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) },
    children: child,
  });
}
const renderIn = (locale: string, child: React.ReactElement) => render(themed(locale, child));

// #1754: every number Today shows, each with its own value. The digits are literals.
const LATIN = { blockers: "6", done: "3", total: "8", pct: "38", pending: "4", failed: "1", km: "12", sla: "2", seq: "5", parcels: "47", n58: "58", n99: "99" };
const ARABIC = { blockers: "٦", done: "٣", total: "٨", pct: "٣٨", pending: "٤", failed: "١", km: "١٢", sla: "٢", seq: "٥", parcels: "٤٧", n58: "٥٨", n99: "٩٩" };
const TODAY_LOCALES = [
  ["en", EN_STRINGS, LATIN],
  ["ar-AE", AR_STRINGS, LATIN],
  ["ar", AR_STRINGS, ARABIC],
  ["ar-SA", AR_STRINGS, ARABIC],
] as const;

afterEach(cleanup);

test("Route and Today ETAs keep Latin digits and a separate cache key in ar-AE", async () => {
  const tasks = ["2026-05-17T11:05:00Z", "2026-05-17T21:15:00Z"].map((eta, index) => ({
    task_id: `stop:test-${index}`,
    title: `Test stop ${index}`,
    route: `/mobile/stop/test-${index}`,
    urgency: "today",
    eta_iso: eta,
    meta: { route_run_id: "test-route", sequence_order: index + 1, route_stop_status: "pending" },
  }));
  const ctx: Parameters<typeof fieldopsRouteQuery>[0] = {
    supabase: {
      rpc: async () => ({ data: tasks, error: null }),
      schema: () => ({ rpc: async () => ({ data: [], error: null }) }),
    } as unknown as Parameters<typeof fieldopsRouteQuery>[0]["supabase"],
    activeRole: "driver",
  };
  const options = {
    timeZone: "Asia/Riyadh",
    fallback: {
      rows: [], totalStops: 0, routeId: null, routeRunId: null, manifestSummary: null,
      today: projectMobileV2TodaySummary([]),
    },
  };
  // This covers the query key and its ETA projection for the locale it receives.
  const uaeArabic = fieldopsRouteQuery(ctx, { ...options, locale: "ar-AE" });
  const bareArabic = fieldopsRouteQuery(ctx, { ...options, locale: "ar" });
  const result = await uaeArabic.queryFn();

  expect(result.rows.map(({ sla }) => sla)).toEqual(["2:05 م", "12:15 ص"]);
  expect(result.today.activeStop?.sla).toBe("2:05 م");
  expect(result.today.etaFinish).toBe("12:15 ص");
  expect(uaeArabic.queryKey).not.toEqual(bareArabic.queryKey);
});

test.each(TODAY_LOCALES)("today shows every count and the distance in %s digits", (locale, strings, d) => {
  renderIn(locale, React.createElement(MobileV2TodayScreen, {
    theme, locale, done: 3, total: 8, pending: 4, failed: 1, slaRisk: 7, etaFinish: "17:40", distanceKm: 12,
    codExpected: 150, codCurrency: "SAR",
    blockers: ["A", "B", "C", "D", "E", "F"].map((key) => ({ key, title: `Check ${key}` })),
    activeStop: { id: "stop-1", seq: 5, customer: "Test Recipient", address: "Test Address", sla: "10:30", cod: 50, codCurrency: "SAR", fragile: false, parcels: 47 },
    onOpenPreShift: noop, onOptimizeRoute: noop, onContinueStop: noop,
  }));
  const text = shown();
  const t = strings.today;
  for (const expected of [
    t.preShiftNeeded.replace("{count}", d.blockers),
    `${d.done}/${d.total}`,
    `${d.pct}%`,
    strings === EN_STRINGS ? "4 pending · 1 failed" : d === LATIN ? "4 معلّقات · فاشلة واحدة" : "٤ معلّقات · فاشلة واحدة",
    strings.stop.distanceKm.replace("{km}", d.km),
    strings === EN_STRINGS ? "7 stops at SLA risk" : d === LATIN ? "محطات معرّضة لخطر تجاوز مهلة الخدمة: 7" : "محطات معرّضة لخطر تجاوز مهلة الخدمة: ٧",
    t.continueA11y.replace("{seq}", d.seq),
    t.continueStop.replace("{seq}", d.seq),
    t.parcels.replace("{count}", d.parcels),
  ]) {
    expect(text).toContain(expected);
  }
  if (d === LATIN) expect(text).not.toMatch(/[٠-٩]/);
});

const NAVIGATION = {
  app: "mobile",
  sections: [{ id: "v2-home", label: "Home", label_ar: "الرئيسية", items: [
    { id: "mobile-tasks", label: "Tasks", label_ar: "المهام", href: "/mobile/tasks", capability: "tasks.read", default_home: true },
  ] }],
};

describe.each(TODAY_LOCALES)("shell and map in %s", (locale, strings, d) => {
  const language = strings === AR_STRINGS ? "ar" : "en";

  test("the sync banner shows the queued count in the label and the chip", () => {
    renderIn(locale, React.createElement(SyncBanner, { online: false, syncing: false, queueCount: 47 }));
    expect(shown()).toContain(strings.shell.pendingOfflineMany.replace("{count}", d.parcels));
    expect(shown()).toContain(strings.shell.queuedRequests.replace("{count}", d.parcels));
  });

  test("the tab badge and the tab label show the pending count", () => {
    const tabs = (count: number) => React.createElement(BottomTabs, {
      visibleSections: localizeMobileV2Navigation(parseMobileV2NavigationPayload(NAVIGATION), language),
      activeRole: "driver", activeItemId: "mobile-tasks", onPressTab: noop, badges: { "mobile-tasks": count },
    });
    renderIn(locale, tabs(47));
    const label = language === "ar" ? "المهام" : "Tasks";
    expect(shown()).toContain(strings.shell.tabPendingMany.replace("{label}", label).replace("{count}", d.parcels));
    expect(screen.getByText(d.parcels)).toBeTruthy();
    if (d === LATIN) expect(shown()).not.toMatch(/[٠-٩]/);
    cleanup();
    renderIn(locale, tabs(120));
    expect(screen.getByText(`${d.n99}+`)).toBeTruthy();
  });

  test.each([false, true])("the map pins and clusters show stop numbers and counts (mini %s)", (mini) => {
    renderIn(locale, React.createElement(MobileV2FxMap, { theme, locale, mini, stops: [{ id: "stop-a", seq: 47 }, { id: "stop-b", seq: 58 }] }));
    expect(shown()).toContain(d.parcels);
    expect(shown()).toContain(d.n58);
    cleanup();
    // Eight stops at one point form one cluster of eight.
    renderIn(locale, React.createElement(MobileV2FxMap, {
      theme, locale, mini, stops: Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, seq: i + 1, latitude: 24.7136, longitude: 46.6753 })),
    }));
    expect(shown()).toContain(d.total);
    if (d === LATIN) expect(shown()).not.toMatch(/[٠-٩]/);
  });
});

// One parcel list and one policy for both renders, so only the locale changes.
const POD_PARCELS = Array.from({ length: 47 }, (_, i) => ({ id: `parcel-${i}`, code: `TEST-PARCEL-${i}` }));
const POD_SCAN_POLICY: React.ComponentProps<typeof MobileV2PodScreen>["policy"] = { ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["scan"] };

test("the proof-of-delivery scan gate follows a switch from ar-SA to ar-AE", () => {
  const pod = (locale: string) => themed(locale, React.createElement(MobileV2PodScreen, {
    theme, locale, policy: POD_SCAN_POLICY, contextKey: "stop-test-1",
    scanExpectedParcels: POD_PARCELS,
    initialArtifacts: [], handoverModes: [], onRetryHandoverModes: noop,
    failSheetOpen: false, onCloseFailSheet: noop, onExit: noop, onCommit: noop, onSubmitFail: noop,
  }));
  const view = render(pod("ar-SA"));
  expect(shown()).toContain(AR_STRINGS.pod.scanGate.replace("{count}", "٤٧"));
  view.rerender(pod("ar-AE"));
  expect(shown()).toContain(AR_STRINGS.pod.scanGate.replace("{count}", "47"));
  expect(shown()).not.toContain(AR_STRINGS.pod.scanGate.replace("{count}", "٤٧"));
});

const SCREENS: ReadonlyArray<readonly [string, (locale: string) => React.ReactElement]> = [
  ["more (outbox age)", (locale) => React.createElement(MobileV2MoreScreen, {
    theme, locale, timeZone: null, activeThemeKey: "light", availableThemeKeys: ["light"], onSelectTheme: noop,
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
    alerts: [], upcoming: [], active: { ...route.mapActive, seq: 47 }, followEnabled: true, trafficEnabled: true,
    onToggleFollow: noop, onToggleTraffic: noop, onOptimize: noop, onOpenList: noop, onSelectStop: noop,
    onCallActive: noop, onMessageActive: noop, onOpenActive: noop,
  })],
  ["route (stop number)", (locale) => React.createElement(MobileV2RouteScreen, {
    theme, locale, activeView: route.activeView, views: route.views, rows: [{ ...route.rows[0]!, seq: 47 }], totalStops: 1,
    searchValue: "", density: route.density, sortLabel: route.sortLabel, groupLabel: route.groupLabel, filterCount: 0, dirty: false,
    onSearchChange: noop, onOpenViews: noop, onOpenFilters: noop, onOpenGroup: noop, onOpenSort: noop,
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
    theme, locale, policy: POD_SCAN_POLICY, contextKey: "stop-test-1", scanExpectedParcels: POD_PARCELS,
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

// The profile stats follow the display locale from the theme context.
test.each(TODAY_LOCALES)("the profile stats show %s digits", (locale, strings, d) => {
  const seed = MOBILE_V2_PREVIEW_PROFILE;
  renderIn(locale, React.createElement(MobileV2ProfileScreen, {
    theme, role: seed.role, identity: seed.identity, documents: seed.documents, appStatus: seed.appStatus,
    accountId: seed.accountId, appVersion: seed.appVersion, currency: seed.currency,
    stats: { deliveredToday: 47, failedToday: 58, codToday: 99, onTimeRate: 38, rating: 8, streakDays: 12 },
  }));
  const text = shown();
  const streakExpected = formatFieldOpsTemplate(strings.profileScreen.streakDaysMany, { days: d.km }, locale);
  for (const expected of [d.parcels, d.n58, d.n99, `${d.pct}%`, streakExpected, d === LATIN ? "8.0" : "٨٫٠"]) {
    expect(text).toContain(expected);
  }
});

// The document expiry chips on the same screen use the same digits: one expires in 12 days, one in 2 months.
test.each(TODAY_LOCALES)("the profile expiry chips show %s digits", (locale, strings, d) => {
  const seed = MOBILE_V2_PREVIEW_PROFILE;
  const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  renderIn(locale, React.createElement(MobileV2ProfileScreen, {
    theme, role: seed.role, identity: seed.identity, stats: seed.stats, appStatus: seed.appStatus,
    accountId: seed.accountId, appVersion: seed.appVersion, currency: seed.currency,
    documents: [{ ...seed.documents[0]!, expiryIso: inDays(12) }, { ...seed.documents[1]!, expiryIso: inDays(60) }],
  }));
  const text = shown();
  expect(text).toContain(formatFieldOpsTemplate(strings.profileScreen.expiryInDaysMany, { days: d.km }, locale));
  expect(text).toContain(formatFieldOpsTemplate(strings.profileScreen.expiryInMonthsTwo, { months: d.sla }, locale));
});

describe.each(SCREENS)("%s", (_name, screenFor) => {
  test.each(LOCALES)("shows the number in %s digits", (locale) => {
    renderIn(locale, screenFor(locale));
    const text = shown();
    expect(text).toContain(SHOWN[locale]);
    if (locale !== "ar") expect(text).not.toMatch(/[٠-٩]/);
  });
});
