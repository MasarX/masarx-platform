/** @jest-environment jsdom */
// The driver's stop, route, pickup and trip controls act on what the driver
// sees: the preview body runs with its real hooks and only its returned
// element tree is read (same harness as mobile-v2-damage-hold-parcel-wiring).

import { dirname } from "node:path";
import * as React from "react";
import { act, render, waitFor } from "@testing-library/react";

import { EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import type { MobileV2MapScreenProps } from "../../../apps/fieldops/src/mobile-v2-map-screen";
import type { MobileV2Pickup } from "../../../apps/fieldops/src/mobile-v2-pickups-screen";
import type { MobileV2RouteScreenProps } from "../../../apps/fieldops/src/mobile-v2-route-screen";
import type { MobileV2StopScreenProps } from "../../../apps/fieldops/src/mobile-v2-stop-screen";
import type { MobileV2Task } from "../../../apps/fieldops/src/mobile-v2-tasks-types";
import type { MobileV2TripNavScreenProps } from "../../../apps/fieldops/src/mobile-v2-trip-nav-screen";
import type { MobileV2Trip, MobileV2TripDetailScreenProps, MobileV2TripsScreenProps } from "../../../apps/fieldops/src/mobile-v2-trips-screen";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const shellModule = "../../../apps/fieldops/src/mobile-v2-shell";
const themeContextModule = "../../../apps/fieldops/src/mobile-v2-theme-context";

type NavItem = { readonly id: string; readonly label: string };
type ShellProps = {
  readonly toast: { readonly message: string; readonly kind?: string } | null;
  readonly tabs: {
    readonly visibleSections: ReadonlyArray<{ readonly items: ReadonlyArray<NavItem> }>;
    readonly onPressTab: (item: NavItem) => void;
  };
};
type NoteSheetProps = {
  readonly title: string;
  readonly visible: boolean;
  readonly value: string;
  readonly onChangeValue: (value: string) => void;
  readonly onConfirm: () => void;
};
type ViewsSheetProps = {
  readonly views: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly canDelete: (id: string) => boolean;
  readonly onDelete: (id: string) => void;
};
type AnyElement = React.ReactElement<Record<string, unknown>>;

const mockTrees: AnyElement[] = [];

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
  jest.doMock(themeContextModule, () => {
    const actual = jest.requireActual(themeContextModule) as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
    const { MOBILE_V2_THEMES } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-themes") as typeof import("../../../apps/fieldops/src/mobile-v2-themes");
    const { MOBILE_V2_DEFAULT_DISPLAY_PREFS: prefs } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-display-prefs") as typeof import("../../../apps/fieldops/src/mobile-v2-display-prefs");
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

function find<T>(match: (props: Record<string, unknown>) => boolean): T | null {
  const pending: React.ReactNode[] = [mockTrees.at(-1)];
  while (pending.length > 0) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      pending.push(...node);
    } else if (React.isValidElement<Record<string, unknown>>(node)) {
      if (match(node.props)) return node.props as T;
      pending.push(node.props.children as React.ReactNode);
    }
  }
  return null;
}

const route = () => latestProps<MobileV2RouteScreenProps>("onSaveView");
const trips = () => latestProps<MobileV2TripsScreenProps>("onOpenTrip");
const tripDetail = () => latestProps<MobileV2TripDetailScreenProps>("onLiveNav");
const noteSheet = (title: string): NoteSheetProps => {
  const sheet = find<NoteSheetProps>((props) => props.title === title && "onChangeValue" in props);
  if (sheet === null) throw new Error(`Expected the ${title} sheet`);
  return sheet;
};

function openTab(id: string): void {
  // The shell renders by tab id, so a screen that is not in the preview menu still opens.
  const item = latestShell().tabs.visibleSections.flatMap((section) => section.items).find((entry) => entry.id === id);
  act(() => latestShell().tabs.onPressTab(item ?? { ...latestShell().tabs.visibleSections[0]!.items[0]!, id }));
}

let view: ReturnType<typeof render>;
beforeEach(() => {
  mockTrees.length = 0;
  const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  view = render(React.createElement(MobileV2PreviewScreen));
});
afterEach(() => view.unmount());

describe("FieldOps V2 stop, route, pickup and trip controls", () => {
  test("a changed route view can be named, saved, used and deleted", async () => {
    openTab("mobile-route");
    expect(route().dirty).toBe(false);
    const filters = find<{ readonly onChange: (next: object) => void }>((props) => "fields" in props && "activeCount" in props
      && (props.fields as ReadonlyArray<{ readonly key: string }>).some((field) => field.key === "reattempt"));
    act(() => filters!.onChange({ cod: true }));
    expect(route().dirty).toBe(true);

    act(() => route().onSaveView!());
    expect(noteSheet(EN_STRINGS.route.saveView).visible).toBe(true);
    act(() => noteSheet(EN_STRINGS.route.saveView).onChangeValue(" Cash first "));
    await act(async () => noteSheet(EN_STRINGS.route.saveView).onConfirm());

    expect(latestShell().toast).toMatchObject({ message: EN_STRINGS.route.viewSaved, kind: "success" });
    expect(route()).toMatchObject({ dirty: false, activeView: { name: "Cash first" } });
    const sheet = () => find<ViewsSheetProps>((props) => "canDelete" in props)!;
    const saved = sheet().views.find((entry) => entry.name === "Cash first")!;
    expect(sheet().canDelete(saved.id)).toBe(true);
    expect(sheet().canDelete("route")).toBe(false);

    await act(async () => sheet().onDelete(saved.id));
    expect(sheet().views.some((entry) => entry.id === saved.id)).toBe(false);
    expect(route().activeView.id).toBe("route");
  });

  test("the late-stops banner opens the route with only the late stops", () => {
    openTab("mobile-today");
    act(() => latestProps<{ readonly onShowLateStops: () => void }>("onShowLateStops").onShowLateStops());
    expect(route().rows.length).toBeGreaterThan(0);
    expect(new Set(route().rows.map((row) => row.status))).toEqual(new Set(["sla"]));
  });

  test("the pickups map lists the pickups and opens the one that is chosen", () => {
    openTab("mobile-pickups");
    act(() => latestProps<{ readonly onOpenMap: () => void }>("onOpenPickup").onOpenMap());
    const map = latestProps<MobileV2MapScreenProps>("mapStops");
    expect(map.onRecordLocation).toBeUndefined();
    const chosen = map.upcoming.at(-1)!;
    act(() => map.onSelectStop!(chosen.id));
    expect(latestProps<{ readonly pickup: MobileV2Pickup }>("pickup").pickup.id).toBe(chosen.id);
  });

  test("a pickup task that is not in the list never opens another pickup", () => {
    openTab("mobile-tasks");
    const task: MobileV2Task = {
      task_id: "pickup:1b6f4c0e-8a2d-4f37-9e15-3c7a0d2b9f0f", type: "pickup", title: "Pickup", sub: null, urgency: "now", cta: "Open",
      route: "", eta_iso: null, priority: 1, area: null, code: "TEST-404", action: "pickup", tone: "accent", meta: {},
    };
    act(() => latestProps<{ readonly onTaskPress: (task: MobileV2Task) => void }>("onTaskPress").onTaskPress(task));
    expect(find((props) => "pickup" in props)).toBeNull();
    expect(find((props) => props.message === EN_STRINGS.pickupDetail.notFound)).not.toBeNull();
  });

  test("the seal step asks for the number on the seal and records that number", async () => {
    openTab("mobile-trips");
    const trip: MobileV2Trip = trips().trips.find((entry) => entry.driver === "You")!;
    act(() => trips().onOpenTrip(trip));
    act(() => tripDetail().onScanSeal!());
    const sheet = () => noteSheet(EN_STRINGS.trips.sealEntryTitle);
    expect(sheet()).toMatchObject({ visible: true, value: "" });
    act(() => sheet().onChangeValue(" SEAL-77 "));
    await act(async () => sheet().onConfirm());
    await waitFor(() => expect(latestShell().toast).toMatchObject({ message: "Seal SEAL-77 saved", kind: "success" }));
    expect(tripDetail().trip.stage).toBe("sealed");
  });

  test("trip navigation offers arrival only while the trip is on the road", async () => {
    openTab("mobile-trips");
    act(() => trips().onOpenTrip(trips().trips.find((entry) => entry.driver === "You")!));
    act(() => tripDetail().onLiveNav!());
    const nav = () => latestProps<MobileV2TripNavScreenProps>("onOpenDirections");
    expect(nav().trip.etaMin).toBeNull();
    expect(nav().onOpenDirections).toEqual(expect.any(Function));
    expect(nav().onArrived).toBeUndefined();

    openTab("mobile-trips");
    act(() => trips().onOpenTrip(trips().trips.find((entry) => entry.stage === "in-transit")!));
    act(() => tripDetail().onLiveNav!());
    await act(async () => nav().onArrived!());
    await waitFor(() => expect(tripDetail().trip.stage).toBe("arrived"));
  });

  test("the stop screen opens the reassign request for this stop", () => {
    openTab("mobile-stop");
    act(() => latestProps<MobileV2StopScreenProps>("onReassign").onReassign!());
    const sheet = find<{ readonly stopId: string; readonly candidates: ReadonlyArray<unknown> }>((props) => "stopId" in props && "candidates" in props);
    expect(sheet?.stopId).toEqual(expect.any(String));
    expect(sheet?.candidates.length).toBeGreaterThan(0);
  });
});
