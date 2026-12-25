/** @jest-environment jsdom */
// #1202: the save-location readback builder and error formatter have no English
// default. The Arabic preview saves a location from the Route map, and both the
// success and the failure must reach the map and the toast in Arabic. The preview
// body runs with its real hooks; only its returned element tree is read, so no
// screen is mounted (same harness as mobile-v2-tab-navigation-toast.test.ts).

import { dirname } from "node:path";
import * as React from "react";
import { act, render, waitFor } from "@testing-library/react";

import { getStrings } from "../../../apps/fieldops/src/i18n";
import type { MobileV2MapLocationReadback, MobileV2MapStop } from "../../../apps/fieldops/src/mobile-v2-map-screen";
import {
  buildMobileV2RouteMapReadback,
  createMobileV2SaveLocationError,
  formatMobileV2RouteMapLocationError,
  formatMobileV2SaveLocationToast,
} from "../../../apps/fieldops/src/mobile-v2-route-map-location";
import type { MobileV2LocationPingReadback } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const shellModule = "../../../apps/fieldops/src/mobile-v2-shell";
const themeContextModule = "../../../apps/fieldops/src/mobile-v2-theme-context";

const AR = getStrings("ar");
const EN = getStrings("en");

type NavItem = { readonly id: string; readonly label: string };
type Toast = { readonly message: string; readonly kind?: string } | null;
type ShellProps = {
  readonly toast: Toast;
  readonly tabs: {
    readonly visibleSections: ReadonlyArray<{ readonly items: ReadonlyArray<NavItem> }>;
    readonly onPressTab: (item: NavItem) => void;
  };
};
type MapProps = {
  readonly active: MobileV2MapStop | null;
  readonly upcoming: ReadonlyArray<MobileV2MapStop>;
  readonly locationReadback: MobileV2MapLocationReadback;
  readonly onRecordLocation: () => void;
};
type AnyElement = React.ReactElement<Record<string, unknown>>;

const mockTrees: AnyElement[] = [];
const mockLocation = {
  Accuracy: { Balanced: 3 },
  getForegroundPermissionsAsync: jest.fn(),
  requestForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
  getLastKnownPositionAsync: jest.fn(),
};

const mockNative = () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: "android", Version: 35 },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  Text: "Text",
  View: "View",
});

beforeAll(() => {
  // The screen must share the renderer's React instance.
  jest.doMock(require.resolve("react", { paths: [dirname(require.resolve(previewModule))] }), () => jest.requireActual("react"));
  jest.doMock("react-native", mockNative);
  try {
    jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), mockNative);
  } catch {
    // With hoisted dependencies, the module-name mock covers the screen.
  }
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
  const paths = [dirname(require.resolve(previewModule))];
  for (const name of ["expo-camera", "expo-device", "expo-status-bar", "react-native-svg"]) {
    jest.doMock(require.resolve(name, { paths }), () => ({}));
  }
  jest.doMock(require.resolve("expo-location", { paths }), () => mockLocation);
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
  jest.doMock(themeContextModule, () => {
    const actual = jest.requireActual(themeContextModule) as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
    const { MOBILE_V2_THEMES } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-themes") as typeof import("../../../apps/fieldops/src/mobile-v2-themes");
    const { MOBILE_V2_DEFAULT_DISPLAY_PREFS } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-display-prefs") as typeof import("../../../apps/fieldops/src/mobile-v2-display-prefs");
    const prefs = { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale: "ar-SA" as const, direction: "rtl" as const };
    const value = {
      isHydrated: true,
      themeKey: "hivis" as const,
      theme: MOBILE_V2_THEMES.hivis,
      prefs,
      locale: prefs.locale,
      direction: prefs.direction,
      density: prefs.density,
      setTheme: () => undefined,
      setLocale: () => undefined,
      setDensity: () => undefined,
      reload: async () => undefined,
    };
    function CapturePreviewBody({ children }: React.PropsWithChildren): null {
      // Run the preview body's hooks here and keep its element tree.
      const body = React.Children.toArray(children).at(-1);
      if (!React.isValidElement(body) || typeof body.type !== "function") {
        throw new Error("Expected the preview body");
      }
      const renderBody = body.type as (props: unknown) => AnyElement;
      mockTrees.push(renderBody(body.props));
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

beforeEach(() => {
  const position = { coords: { latitude: 24.71355, longitude: 46.6753, accuracy: 9 }, timestamp: Date.UTC(2026, 4, 27, 18) };
  mockLocation.getForegroundPermissionsAsync.mockReset().mockResolvedValue({ status: "granted" });
  mockLocation.requestForegroundPermissionsAsync.mockReset().mockResolvedValue({ status: "granted" });
  mockLocation.getLastKnownPositionAsync.mockReset().mockResolvedValue(position);
  mockLocation.getCurrentPositionAsync.mockReset().mockResolvedValue(position);
});

// An element in the latest preview tree that has this prop.
function latestProps<T>(prop: string): T {
  const pending: React.ReactNode[] = [mockTrees.at(-1)];
  while (pending.length > 0) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      pending.push(...node);
    } else if (React.isValidElement<Record<string, unknown>>(node)) {
      if (prop in node.props) return node.props as T;
      pending.push(node.props.children as React.ReactNode);
    }
  }
  throw new Error(`Expected an element with ${prop}`);
}

function latestShell(): ShellProps {
  const { ScreenShell } = require(shellModule) as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
  const tree = mockTrees.at(-1);
  const shell = React.Children.toArray(tree?.props.children as React.ReactNode)
    .find((child): child is AnyElement => React.isValidElement(child) && child.type === ScreenShell);
  if (shell === undefined) throw new Error("Expected the screen shell");
  return shell.props as unknown as ShellProps;
}

// Open the Route map in the Arabic preview, press Save location and wait for the result.
async function saveLocationFromRouteMap(): Promise<{ readonly map: MapProps; readonly toast: Toast; readonly unmount: () => void }> {
  mockTrees.length = 0;
  const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  const view = render(React.createElement(MobileV2PreviewScreen));
  const route = latestShell().tabs.visibleSections.flatMap((section) => section.items).find((item) => item.id === "mobile-route");
  if (route === undefined) throw new Error("Expected the Route tab in the preview navigation");
  act(() => latestShell().tabs.onPressTab(route));
  act(() => latestProps<{ readonly onOpenMap: () => void }>("onOpenMap").onOpenMap());
  act(() => latestProps<MapProps>("onRecordLocation").onRecordLocation());
  await waitFor(() => {
    expect(["idle", "saving"]).not.toContain(latestProps<MapProps>("onRecordLocation").locationReadback.status);
    expect(latestShell().toast).not.toBeNull();
  });
  return { map: latestProps<MapProps>("onRecordLocation"), toast: latestShell().toast, unmount: () => view.unmount() };
}

describe("FieldOps V2 save-location feedback follows the Arabic catalog through the preview screen", () => {
  test("a saved location shows the Arabic status on the map and the Arabic toast", async () => {
    const { map, toast, unmount } = await saveLocationFromRouteMap();
    const stop = map.active ?? map.upcoming[0] ?? null;

    expect(map.locationReadback).toMatchObject({ status: "saved", message: AR.routeMap.locationSaved });
    expect(map.locationReadback.message).not.toBe(EN.routeMap.locationSaved);
    expect(toast).toEqual({ id: expect.any(String), kind: "success", message: "تم حفظ موقع المحطة \u2068٣\u2069 · \u2068Hessa Al-Saud\u2069" });
    expect(toast?.message).not.toBe(formatMobileV2SaveLocationToast(stop, EN));
    unmount();
  });

  test("a refused location permission shows the Arabic error on the map and in the toast", async () => {
    mockLocation.getForegroundPermissionsAsync.mockResolvedValue({ status: "denied" });
    mockLocation.requestForegroundPermissionsAsync.mockResolvedValue({ status: "denied" });

    const { map, toast, unmount } = await saveLocationFromRouteMap();

    expect(map.locationReadback).toMatchObject({ status: "error", message: AR.routeMap.locationPermissionRequired });
    expect(map.locationReadback.message).not.toBe(EN.routeMap.locationPermissionRequired);
    expect(toast).toEqual({ id: expect.any(String), kind: "danger", message: AR.routeMap.locationPermissionRequired });
    expect(mockLocation.getLastKnownPositionAsync).not.toHaveBeenCalled();
    unmount();
  });
});

describe("FieldOps V2 save-location helpers require a catalog", () => {
  const ping: MobileV2LocationPingReadback = {
    locationPingId: "44444444-4444-4444-8444-444444444444",
    created: true,
    idempotencyKey: "loc-key-1202",
    deviceId: "4d1fbd36-6b6e-4c35-acc4-5e3ad9043830",
    routeRunId: "22222222-2222-4222-8222-222222222222",
    routeStopId: "33333333-3333-4333-8333-333333333333",
    latitude: 24.71355,
    longitude: 46.6753,
    accuracyM: 9,
    capturedAt: "2026-05-27T18:00:00.000Z",
  };

  // Unit tests run through ts-jest in transpile-only mode (isolatedModules), so the
  // runtime throw is the CI check; the type check rejects the same calls in apps/fieldops.
  test("a call without a catalog is rejected instead of falling back to English", () => {
    // @ts-expect-error #1202: the catalog argument is required.
    expect(() => buildMobileV2RouteMapReadback(ping, null, null)).toThrow(TypeError);
    // @ts-expect-error #1202: the catalog argument is required.
    expect(() => formatMobileV2RouteMapLocationError(createMobileV2SaveLocationError("permissionRequired"))).toThrow(TypeError);
    // @ts-expect-error #1202: the catalog argument is required.
    expect(() => formatMobileV2RouteMapLocationError(new Error("No GPS"))).toThrow(TypeError);
  });
});
