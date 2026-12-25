/** @jest-environment jsdom */
// #1718: the signed-in stop screen passes the driver's parcel pick back in, and
// Damage hold acts on that pick only on the stop where it was made. The preview
// body runs with its real hooks; only its returned element tree is read, so no
// screen is mounted (same harness as mobile-v2-save-location-catalog-required.test.ts).
// The showcase stop lists the same parcels for every stop id, like the pickup,
// delivery and RTO stops of one shipment.

import { dirname } from "node:path";
import * as React from "react";
import { act, render, waitFor } from "@testing-library/react";

import { EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import type { MobileV2StopParcel } from "../../../apps/fieldops/src/mobile-v2-stop-screen";
import type { MobileV2Task } from "../../../apps/fieldops/src/mobile-v2-tasks-types";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const shellModule = "../../../apps/fieldops/src/mobile-v2-shell";
const themeContextModule = "../../../apps/fieldops/src/mobile-v2-theme-context";

const PICKUP_STOP = "1b6f4c0e-8a2d-4f37-9e15-3c7a0d2b9f01";
const DELIVERY_STOP = "1b6f4c0e-8a2d-4f37-9e15-3c7a0d2b9f02";

type NavItem = { readonly id: string; readonly label: string };
type ShellProps = {
  readonly toast: { readonly message: string; readonly kind?: string } | null;
  readonly tabs: {
    readonly visibleSections: ReadonlyArray<{ readonly items: ReadonlyArray<NavItem> }>;
    readonly onPressTab: (item: NavItem) => void;
  };
};
type StopProps = {
  readonly stop: { readonly parcels: ReadonlyArray<MobileV2StopParcel> };
  readonly selectedParcelId?: string | null;
  readonly onParcelPress?: (parcelId: string) => void;
  readonly onDamageHold: () => void;
};
type SheetProps = {
  readonly visible: boolean;
  readonly parcelId: string;
  readonly latestDamageHold: { readonly parcelId: string } | null;
  readonly onClose: () => void;
  readonly onNoteChange: (note: string) => void;
  readonly onTogglePhoto: () => void;
  readonly onConfirm: () => void;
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

const stopScreen = () => latestProps<StopProps>("onDamageHold");
const holdSheet = () => latestProps<SheetProps>("latestDamageHold");

// Open a stop from the Tasks tab, as a driver does.
function openStop(stopId: string): void {
  const tasks = latestShell().tabs.visibleSections.flatMap((section) => section.items).find((item) => item.id === "mobile-tasks");
  if (tasks === undefined) throw new Error("Expected the Tasks tab in the preview navigation");
  act(() => latestShell().tabs.onPressTab(tasks));
  const task: MobileV2Task = {
    task_id: `stop:${stopId}`, type: "delivery", title: "Stop", sub: null, urgency: "now", cta: "Open", route: "",
    eta_iso: null, priority: 1, area: null, code: null, action: "deliver", tone: "accent",
    meta: { shipment_id: "5c1e7b2a-0d4f-4e8b-a6c3-9f2d1b0e7a44" },
  };
  act(() => latestProps<{ readonly onTaskPress: (task: MobileV2Task) => void }>("onTaskPress").onTaskPress(task));
}

function renderPreview(): ReturnType<typeof render> {
  mockTrees.length = 0;
  const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  return render(React.createElement(MobileV2PreviewScreen));
}

describe("FieldOps V2 Damage hold parcel pick wiring (#1718)", () => {
  test("holds the parcel picked on this stop and never carries the pick to another stop", async () => {
    const view = renderPreview();
    openStop(PICKUP_STOP);
    const parcels = stopScreen().stop.parcels;
    expect(parcels.length).toBeGreaterThanOrEqual(2);
    const second = parcels[1]!;
    expect(stopScreen().selectedParcelId ?? null).toBeNull();

    // Two parcels and no pick: the driver is asked to pick and no sheet opens.
    act(() => stopScreen().onDamageHold());
    expect(latestShell().toast).toMatchObject({ message: EN_STRINGS.stop.pickDamagedParcel, kind: "warning" });
    expect(holdSheet().visible).toBe(false);

    // The signed-in stop screen reports the tap and shows the pick as selected.
    expect(stopScreen().onParcelPress).toEqual(expect.any(Function));
    act(() => stopScreen().onParcelPress!(second.id));
    expect(stopScreen().selectedParcelId).toBe(second.id);

    act(() => stopScreen().onDamageHold());
    expect(holdSheet()).toMatchObject({ visible: true, parcelId: second.code });
    act(() => holdSheet().onClose());

    // The delivery stop of the same shipment lists the same parcel ids.
    openStop(DELIVERY_STOP);
    expect(stopScreen().stop.parcels.map((parcel) => parcel.id)).toContain(second.id);
    expect(stopScreen().selectedParcelId ?? null).toBeNull();
    act(() => stopScreen().onDamageHold());
    expect(latestShell().toast).toMatchObject({ message: EN_STRINGS.stop.pickDamagedParcel, kind: "warning" });
    expect(holdSheet().visible).toBe(false);

    // Back on the pickup stop the pick stands; a submitted hold names it and spends it.
    openStop(PICKUP_STOP);
    expect(stopScreen().selectedParcelId).toBe(second.id);
    act(() => stopScreen().onDamageHold());
    act(() => holdSheet().onNoteChange("Crushed corner"));
    act(() => holdSheet().onTogglePhoto());
    await act(async () => holdSheet().onConfirm());
    await waitFor(() => expect(holdSheet().latestDamageHold).toMatchObject({ parcelId: second.id }));
    expect(latestShell().toast).toMatchObject({ message: EN_STRINGS.damageHold.holdConfirmed, kind: "success" });
    expect(stopScreen().selectedParcelId ?? null).toBeNull();
    view.unmount();
  });
});
