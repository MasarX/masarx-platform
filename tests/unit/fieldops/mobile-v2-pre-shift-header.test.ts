/** @jest-environment jsdom */
// #2576: FieldOps V2 pre-shift readiness header (and sibling app-bar subtitles)
// must never interpolate a raw 36-char shift/route/pickup/trip UUID that
// truncates the localized stop count or trailing status in English or Arabic.

import { dirname } from "node:path";
import * as React from "react";
import { act, render } from "@testing-library/react";

import {
  formatMobileV2HeaderCode,
  formatMobileV2PreShiftSubtitle,
} from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import type { MobileV2NavigationSection } from "../../../apps/fieldops/src/mobile-v2-navigation";
import type { MobileV2Pickup } from "../../../apps/fieldops/src/mobile-v2-pickups-screen";
import type { MobileV2Trip } from "../../../apps/fieldops/src/mobile-v2-trips-screen";
import type { MobileV2RouteEnvelope } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const shellModule = "../../../apps/fieldops/src/mobile-v2-shell";
const rpcHooksModule = "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
const themeContextModule = "../../../apps/fieldops/src/mobile-v2-theme-context";

const RAW_UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const ROUTE_RUN_UUID = "4f8c9a12-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const OPS_SESSION_UUID = "9a8b7c6d-1234-4567-89ab-cdef01234567";
const PICKUP_STOP_UUID = "11223344-5566-4778-899a-bbccddeeff00";
const TRIP_RUN_UUID = "a1b2c3d4-e5f6-4789-8abc-def012345678";

describe("formatMobileV2HeaderCode (#2576)", () => {
  test("preserves non-UUID human codes and trims surrounding whitespace", () => {
    expect(formatMobileV2HeaderCode("  RT-2026-0502-A  ", "RUN")).toBe("RT-2026-0502-A");
    expect(formatMobileV2HeaderCode("RT-4f8c9a12", "RUN")).toBe("RT-4f8c9a12");
    expect(formatMobileV2HeaderCode("PCK-7741")).toBe("PCK-7741");
    expect(formatMobileV2HeaderCode("TRIP-9913", "TRIP")).toBe("TRIP-9913");
  });

  test("shortens canonical UUIDs when given a prefix and omits them otherwise", () => {
    expect(formatMobileV2HeaderCode(ROUTE_RUN_UUID, "RUN")).toBe("RUN-4F8C9A");
    expect(formatMobileV2HeaderCode(TRIP_RUN_UUID, "TRIP")).toBe("TRIP-A1B2C3");
    expect(formatMobileV2HeaderCode(OPS_SESSION_UUID)).toBe("");
    expect(formatMobileV2HeaderCode(PICKUP_STOP_UUID)).toBe("");
    expect(formatMobileV2HeaderCode(null, "RUN")).toBe("");
    expect(formatMobileV2HeaderCode("   ", "RUN")).toBe("");
  });
});

describe("formatMobileV2PreShiftSubtitle (#2576)", () => {
  test("formats a UUID routeRunId into a short RUN code with intact stop counts in EN and AR", () => {
    const en = formatMobileV2PreShiftSubtitle({
      routeRunId: ROUTE_RUN_UUID,
      stopCount: 12,
      locale: "en-SA",
    });
    expect(en).toBe("Shift RUN-4F8C9A - 12 stops");
    expect(en).not.toMatch(RAW_UUID_RE);

    const arSa = formatMobileV2PreShiftSubtitle({
      routeRunId: ROUTE_RUN_UUID,
      stopCount: 12,
      locale: "ar-SA",
    });
    expect(arSa).toBe("الوردية \u2068RUN-4F8C9A\u2069 - \u2068١٢\u2069 محطة");
    expect(arSa).not.toMatch(RAW_UUID_RE);

    const arAe = formatMobileV2PreShiftSubtitle({
      routeRunId: ROUTE_RUN_UUID,
      stopCount: 12,
      locale: "ar-AE",
    });
    expect(arAe).toBe("الوردية \u2068RUN-4F8C9A\u2069 - \u206812\u2069 محطة");
    expect(arAe).not.toMatch(RAW_UUID_RE);
  });

  test("prefers an existing human-readable route display code over a raw routeRunId UUID", () => {
    const en = formatMobileV2PreShiftSubtitle({
      routeDisplayCode: "RT-2026-0502-A",
      routeRunId: ROUTE_RUN_UUID,
      stopCount: 1,
      locale: "en",
    });
    expect(en).toBe("Shift RT-2026-0502-A - 1 stop");
    expect(en).not.toMatch(RAW_UUID_RE);

    const arSa = formatMobileV2PreShiftSubtitle({
      routeDisplayCode: "RT-2026-0502-A",
      routeRunId: ROUTE_RUN_UUID,
      stopCount: 2,
      locale: "ar-SA",
    });
    expect(arSa).toBe("الوردية \u2068RT-2026-0502-A\u2069 - محطتان");
    expect(arSa).not.toMatch(RAW_UUID_RE);
  });

  test("never leaks a raw opsSessionId UUID when no route run is active", () => {
    const en = formatMobileV2PreShiftSubtitle({
      routeDisplayCode: null,
      routeRunId: null,
      opsSessionId: OPS_SESSION_UUID,
      stopCount: 5,
      locale: "en",
    });
    expect(en).toBe("Shift active - 5 stops");
    expect(en).not.toMatch(RAW_UUID_RE);

    const arSa = formatMobileV2PreShiftSubtitle({
      routeDisplayCode: null,
      routeRunId: null,
      opsSessionId: OPS_SESSION_UUID,
      stopCount: 3,
      locale: "ar-SA",
    });
    expect(arSa).toBe("الوردية \u2068نشطة\u2069 - \u2068٣\u2069 محطات");
    expect(arSa).not.toMatch(RAW_UUID_RE);

    const arAe = formatMobileV2PreShiftSubtitle({
      routeDisplayCode: null,
      routeRunId: null,
      opsSessionId: OPS_SESSION_UUID,
      stopCount: 11,
      locale: "ar-AE",
    });
    expect(arAe).toBe("الوردية \u2068نشطة\u2069 - \u206811\u2069 محطة");
    expect(arAe).not.toMatch(RAW_UUID_RE);
  });

  test("renders localized not-started copy and CLDR Arabic plurals when no shift exists", () => {
    expect(
      formatMobileV2PreShiftSubtitle({
        routeDisplayCode: null,
        routeRunId: null,
        opsSessionId: null,
        stopCount: 0,
        locale: "en",
      }),
    ).toBe("Shift not started - 0 stops");

    expect(
      formatMobileV2PreShiftSubtitle({
        routeDisplayCode: null,
        routeRunId: null,
        opsSessionId: null,
        stopCount: 0,
        locale: "ar-SA",
      }),
    ).toBe("الوردية \u2068لم تبدأ\u2069 - \u2068٠\u2069 محطات");

    expect(
      formatMobileV2PreShiftSubtitle({
        routeDisplayCode: null,
        routeRunId: null,
        opsSessionId: null,
        stopCount: 1,
        locale: "ar-SA",
      }),
    ).toBe("الوردية \u2068لم تبدأ\u2069 - محطة واحدة");

    expect(
      formatMobileV2PreShiftSubtitle({
        routeDisplayCode: null,
        routeRunId: null,
        opsSessionId: null,
        stopCount: 100,
        locale: "ar-AE",
      }),
    ).toBe("الوردية \u2068لم تبدأ\u2069 - \u2068100\u2069 محطة");
  });

  test("shortens a defensive UUID routeDisplayCode instead of leaking it raw", () => {
    const out = formatMobileV2PreShiftSubtitle({
      routeDisplayCode: ROUTE_RUN_UUID,
      stopCount: 4,
      locale: "en",
    });
    expect(out).toBe("Shift RUN-4F8C9A - 4 stops");
    expect(out).not.toMatch(RAW_UUID_RE);
  });
});

describe("MobileV2PreviewScreen live app-bar subtitles omit raw UUIDs (#2576)", () => {
  type NavItem = { readonly id: string; readonly label: string };
  type ShellProps = {
    readonly children?: React.ReactNode;
    readonly title?: string;
    readonly sub?: string;
    readonly tabs: {
      readonly activeItemId: string;
      readonly visibleSections: ReadonlyArray<MobileV2NavigationSection>;
      readonly onPressTab: (item: NavItem) => void;
    };
  };
  type AnyElement = React.ReactElement<Record<string, unknown>>;

  function findElement<P>(
    children: React.ReactNode,
    component: React.ComponentType<P>,
  ): React.ReactElement<P> | undefined {
    for (const child of React.Children.toArray(children)) {
      if (!React.isValidElement<P & { readonly children?: React.ReactNode }>(child)) continue;
      if (child.type === component) return child;
      const nested = findElement(child.props.children, component);
      if (nested !== undefined) return nested;
    }
    return undefined;
  }

  const mockTrees: AnyElement[] = [];
  let mockLocale = "en-SA";
  let mockRouteData: MobileV2RouteEnvelope | undefined;
  let mockPickupsData: ReadonlyArray<MobileV2Pickup> = [];
  let mockTripsData: ReadonlyArray<MobileV2Trip> = [];
  let mockActiveOpsSessionId: string | null = null;

  const stubQuery = <T,>(data: T) => ({
    data,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    dataUpdatedAt: 1,
    refetch: jest.fn().mockResolvedValue({ data }),
  });

  const mockNative = () => ({
    Platform: { OS: "android", Version: 35 },
    Pressable: "Pressable",
    ScrollView: "ScrollView",
    StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
    Text: "Text",
    View: "View",
  });

  function latestShell(): ShellProps {
    const { ScreenShell } = require(shellModule) as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
    const tree = mockTrees.at(-1);
    if (tree === undefined) throw new Error("Expected a rendered preview body");
    const shell = React.Children.toArray(tree.props.children as React.ReactNode).find(
      (child): child is AnyElement => React.isValidElement(child) && child.type === ScreenShell,
    );
    if (shell === undefined) throw new Error("Expected the screen shell");
    return shell.props as unknown as ShellProps;
  }

  beforeAll(() => {
    jest.doMock(
      require.resolve("react", { paths: [dirname(require.resolve(previewModule))] }),
      () => jest.requireActual("react"),
    );
    jest.doMock("react-native", mockNative);
    try {
      jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), mockNative);
    } catch {
      // Hoisted module mock covers the screen.
    }
    jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
    const paths = [dirname(require.resolve(previewModule))];
    for (const name of ["expo-camera", "expo-device", "expo-location", "expo-status-bar", "react-native-svg"]) {
      jest.doMock(require.resolve(name, { paths }), () => ({}));
    }
    jest.doMock("expo-constants", () => ({ __esModule: true, default: {} }));
    jest.doMock("expo-crypto", () => ({
      CryptoDigestAlgorithm: { SHA256: "SHA-256" },
      digestStringAsync: jest.fn().mockResolvedValue("a".repeat(64)),
    }));
    jest.doMock("expo-network", () => ({
      getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
      addNetworkStateListener: () => ({ remove: jest.fn() }),
    }));
    jest.doMock("react-native-safe-area-context", () => ({
      SafeAreaProvider: ({ children }: React.PropsWithChildren) => children,
    }));
    jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({
      stopBackgroundLocationTracking: jest.fn(),
    }));
    jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({
      setMobileCrashReportingUser: jest.fn(),
    }));
    jest.doMock("../../../apps/fieldops/src/mobile-storage", () => ({
      createFieldOpsStorage: () => ({ getItem: async () => null, setItem: async () => undefined }),
    }));
    jest.doMock(rpcHooksModule, () => {
      const actual = jest.requireActual(rpcHooksModule) as typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks");
      const { MOBILE_V2_PREVIEW_NAV } = jest.requireActual(
        "../../../apps/fieldops/src/fixtures/mobile-v2-nav-fixtures",
      ) as typeof import("../../../apps/fieldops/src/fixtures/mobile-v2-nav-fixtures");
      const liveSupabase = { rpc: jest.fn().mockResolvedValue({ data: null, error: null }) };
      return {
        ...actual,
        // Force live mode (`supabase !== null`) so preview fixtures do not mask the bug.
        useMobileV2Rpc: () => ({
          supabase: liveSupabase,
          activeRole: "driver" as const,
          policyContext: {},
        }),
        useFieldopsNavigationRpc: () => stubQuery(MOBILE_V2_PREVIEW_NAV),
        useFieldopsActiveRoleRpc: () => stubQuery({ activeRole: "driver", assignedRoles: ["driver"] }),
        useFieldopsTasksRpc: () => stubQuery([]),
        useFieldopsRouteRpc: () => stubQuery(mockRouteData),
        useFieldopsStopDetailRpc: () => stubQuery(undefined),
        useFieldopsPickupsRpc: () => stubQuery(mockPickupsData),
        useFieldopsTripsRpc: () => stubQuery(mockTripsData),
        useFieldopsWalletRpc: () => stubQuery(undefined),
        useFieldopsReturnsRpc: () => stubQuery(undefined),
        useFieldopsHubPickupRpc: () => stubQuery(undefined),
        useFieldopsHoldRpc: () => stubQuery(undefined),
        useFieldopsLatestDamageHoldRpc: () => stubQuery(undefined),
        useFieldopsCashDropRpc: () => stubQuery(undefined),
        useFieldopsSettlementsRpc: () => stubQuery(undefined),
        useFieldopsOnboardingReadbackRpc: () => stubQuery(undefined),
        useFieldopsEorRpc: () => stubQuery(undefined),
        useFieldopsLoaderTodayRpc: () => stubQuery(undefined),
        useFieldopsRiderTodayRpc: () => stubQuery(undefined),
        useFieldopsSupervisorQueueRpc: () => stubQuery(undefined),
        useFieldopsSortationRpc: () => stubQuery(undefined),
        useFieldopsLookupRpc: () => stubQuery(undefined),
        useFieldopsProfileRpc: () => stubQuery({ name: "Khalid", badge: "DRV-42" }),
      };
    });
    jest.doMock(themeContextModule, () => {
      const actual = jest.requireActual(themeContextModule) as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
      const { MOBILE_V2_THEMES: themes } = jest.requireActual(
        "../../../apps/fieldops/src/mobile-v2-themes",
      ) as typeof import("../../../apps/fieldops/src/mobile-v2-themes");
      const { MOBILE_V2_DEFAULT_DISPLAY_PREFS: prefs } = jest.requireActual(
        "../../../apps/fieldops/src/mobile-v2-display-prefs",
      ) as typeof import("../../../apps/fieldops/src/mobile-v2-display-prefs");
      const value = {
        isHydrated: true,
        themeKey: "hivis" as const,
        theme: themes.hivis,
        get prefs() {
          return { ...prefs, locale: mockLocale };
        },
        get locale() {
          return mockLocale;
        },
        direction: prefs.direction,
        density: prefs.density,
        setTheme: () => undefined,
        setLocale: () => undefined,
        setDensity: () => undefined,
        reload: async () => undefined,
      };
      function CapturePreviewBody({ children }: React.PropsWithChildren): null {
        const body = React.Children.toArray(children).at(-1);
        if (!React.isValidElement(body) || typeof body.type !== "function") {
          throw new Error("Expected the preview body");
        }
        const renderBody = body.type as (props: Record<string, unknown>) => AnyElement;
        const injectedProps = {
          ...(body.props as Record<string, unknown>),
          driverShift: {
            activeOpsSessionId: mockActiveOpsSessionId,
            activeSinceIso: null,
            canStart: true,
            isMutating: false,
            onStartShift: () => undefined,
            onEndShift: () => undefined,
          },
        };
        mockTrees.push(renderBody(injectedProps));
        return null;
      }
      return {
        ...actual,
        MobileV2ThemeProvider: ({ children }: React.PropsWithChildren) =>
          React.createElement(
            actual.__INTERNAL_MOBILE_V2_THEME.Context.Provider,
            { value },
            React.createElement(CapturePreviewBody, null, children),
          ),
      };
    });
  });

  const makeRouteEnvelope = (
    overrides: Partial<MobileV2RouteEnvelope>,
  ): MobileV2RouteEnvelope => ({
    rows: [],
    totalStops: 12,
    routeId: "RT-4f8c9a12",
    routeRunId: ROUTE_RUN_UUID,
    manifestSummary: null,
    today: {
      done: 0,
      total: 12,
      pending: 12,
      failed: 0,
      slaRisk: 0,
      etaFinish: "",
      distanceKm: null,
      codExpected: 0,
      codCurrency: null,
      activeStop: null,
    },
    ...overrides,
  });

  test.each([
    ["en-SA", "Shift RT-4f8c9a12 - 12 stops", "Shift RUN-4F8C9A - 3 stops", "Shift active - 0 stops", "Shift not started - 0 stops"],
    ["ar-SA", "الوردية \u2068RT-4f8c9a12\u2069 - \u2068١٢\u2069 محطة", "الوردية \u2068RUN-4F8C9A\u2069 - \u2068٣\u2069 محطات", "الوردية \u2068نشطة\u2069 - \u2068٠\u2069 محطات", "الوردية \u2068لم تبدأ\u2069 - \u2068٠\u2069 محطات"],
    ["ar-AE", "الوردية \u2068RT-4f8c9a12\u2069 - \u206812\u2069 محطة", "الوردية \u2068RUN-4F8C9A\u2069 - \u20683\u2069 محطات", "الوردية \u2068نشطة\u2069 - \u20680\u2069 محطات", "الوردية \u2068لم تبدأ\u2069 - \u20680\u2069 محطات"],
  ] as const)(
    "renders pre-shift subtitle cleanly without raw UUIDs in %s",
    (locale, expectedWithRouteCode, expectedWithUuidRouteOnly, expectedWithUuidShiftOnly, expectedNoShift) => {
      const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");

      const runCase = (route: MobileV2RouteEnvelope | undefined, opsSessionId: string | null): string => {
        mockLocale = locale;
        mockRouteData = route;
        mockActiveOpsSessionId = opsSessionId;
        mockTrees.length = 0;
        const view = render(React.createElement(MobileV2PreviewScreen));
        act(() => latestShell().tabs.onPressTab({ id: "mobile-pre-shift", label: "Pre-shift" }));
        const sub = latestShell().sub ?? "";
        view.unmount();
        return sub;
      };

      const withRouteCode = runCase(makeRouteEnvelope({ routeId: "RT-4f8c9a12", routeRunId: ROUTE_RUN_UUID, totalStops: 12 }), OPS_SESSION_UUID);
      expect(withRouteCode).toBe(expectedWithRouteCode);
      expect(withRouteCode).not.toMatch(RAW_UUID_RE);

      const withUuidRouteOnly = runCase(makeRouteEnvelope({ routeId: null, routeRunId: ROUTE_RUN_UUID, totalStops: 3 }), OPS_SESSION_UUID);
      expect(withUuidRouteOnly).toBe(expectedWithUuidRouteOnly);
      expect(withUuidRouteOnly).not.toMatch(RAW_UUID_RE);

      const withUuidShiftOnly = runCase(makeRouteEnvelope({ routeId: null, routeRunId: null, totalStops: 0 }), OPS_SESSION_UUID);
      expect(withUuidShiftOnly).toBe(expectedWithUuidShiftOnly);
      expect(withUuidShiftOnly).not.toMatch(RAW_UUID_RE);

      const withoutShift = runCase(makeRouteEnvelope({ routeId: null, routeRunId: null, totalStops: 0 }), null);
      expect(withoutShift).toBe(expectedNoShift);
      expect(withoutShift).not.toMatch(RAW_UUID_RE);
    },
  );

  test("omits raw UUIDs from sibling pickup-detail and trip-nav subtitles in live mode", () => {
    const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    const { MobileV2PickupsScreen } = require("../../../apps/fieldops/src/mobile-v2-pickups-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-pickups-screen");
    const { MobileV2TripsScreen, MobileV2TripDetailScreen } = require("../../../apps/fieldops/src/mobile-v2-trips-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-trips-screen");
    mockLocale = "en-SA";
    mockRouteData = makeRouteEnvelope({ routeId: ROUTE_RUN_UUID, routeRunId: ROUTE_RUN_UUID, totalStops: 4 });
    mockActiveOpsSessionId = OPS_SESSION_UUID;
    mockPickupsData = [
      {
        id: PICKUP_STOP_UUID,
        wb: "WB-RYD-7741",
        merchant: "Layla Boutique",
        address: "King Fahd Rd",
        area: "Olaya",
        window: "10:00–12:00",
        expectedQty: 8,
        picked: 0,
        status: "pending",
        priority: "high",
        sealRequired: true,
      },
    ];
    mockTripsData = [
      {
        id: TRIP_RUN_UUID,
        leg: "Riyadh North → Dammam East",
        driver: "You",
        vehicle: "TR-8842",
        stage: "in-transit",
        origin: { id: "HUB-RYD-01", name: "Riyadh North" },
        dest: { id: "HUB-DMM-01", name: "Dammam East" },
        plannedDepart: "13:30",
        plannedArrive: "18:00",
        etaMin: 45,
        distance: 395,
        totalParcels: 188,
        scanned: 188,
        sealNo: null,
        manifest: [],
      },
    ];
    mockTrees.length = 0;

    const view = render(React.createElement(MobileV2PreviewScreen));

    act(() => latestShell().tabs.onPressTab({ id: "mobile-map", label: "Live route" }));
    const mapSub = latestShell().sub ?? "";
    expect(mapSub).toContain("RUN-4F8C9A");
    expect(mapSub).not.toMatch(RAW_UUID_RE);

    act(() => latestShell().tabs.onPressTab({ id: "mobile-pickups", label: "Pickups" }));
    const pickupsScreen = findElement(latestShell().children, MobileV2PickupsScreen);
    expect(pickupsScreen).toBeDefined();
    act(() => pickupsScreen?.props.onOpenPickup?.(mockPickupsData[0]!));
    const pickupSub = latestShell().sub ?? "";
    expect(pickupSub).toBe("WB-RYD-7741, 10:00 AM to 12:00 PM");
    expect(pickupSub).not.toMatch(RAW_UUID_RE);

    act(() => latestShell().tabs.onPressTab({ id: "mobile-trips", label: "Trips" }));
    const tripsScreen = findElement(latestShell().children, MobileV2TripsScreen);
    expect(tripsScreen).toBeDefined();
    act(() => tripsScreen?.props.onOpenTrip?.(mockTripsData[0]!));
    const tripDetailScreen = findElement(latestShell().children, MobileV2TripDetailScreen);
    expect(tripDetailScreen).toBeDefined();
    act(() => tripDetailScreen?.props.onLiveNav?.());
    const tripSub = latestShell().sub ?? "";
    expect(tripSub).toBe("TRIP-A1B2C3, TR-8842");
    expect(tripSub).not.toMatch(RAW_UUID_RE);

    view.unmount();

    // When both pickup id and wb are raw UUIDs, only the window renders without stray separators.
    mockPickupsData = [{ ...mockPickupsData[0]!, wb: PICKUP_STOP_UUID }];
    mockTrees.length = 0;
    const viewUuidOnly = render(React.createElement(MobileV2PreviewScreen));
    act(() => latestShell().tabs.onPressTab({ id: "mobile-pickups", label: "Pickups" }));
    const pickupsUuidOnlyScreen = findElement(latestShell().children, MobileV2PickupsScreen);
    expect(pickupsUuidOnlyScreen).toBeDefined();
    act(() => pickupsUuidOnlyScreen?.props.onOpenPickup?.(mockPickupsData[0]!));
    const pickupUuidOnlySub = latestShell().sub ?? "";
    expect(pickupUuidOnlySub).toBe("10:00 AM to 12:00 PM");
    expect(pickupUuidOnlySub).not.toMatch(RAW_UUID_RE);
    viewUuidOnly.unmount();
  });
});
