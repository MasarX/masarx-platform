/** @jest-environment jsdom */
// #912: a refused shift start or end runs through the native shell's real
// handlers. The RPC refusal is mocked at the Supabase boundary; the More card
// then shows catalog text in the active language, and the handler sends the
// error to logDebugFailure once. Synthetic ids and messages only.

import { dirname } from "node:path";
import * as React from "react";
import { act, render, waitFor } from "@testing-library/react";

import {
  MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY,
  MOBILE_V2_DEVICE_ID_STORAGE_KEY,
} from "../../../apps/fieldops/src/mobile-v2-driver-shift";
import type { MobileV2DriverShiftPanel } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const debugModule = "../../../apps/fieldops/src/mobile-debug";

const DEVICE = "00000000-0000-4000-8000-000000000912";
const SESSION = "00000000-0000-4000-8000-000000000913";
const REFUSAL = Object.freeze({ code: "P0001", message: "Synthetic session refusal" });

type ShellSnapshot = { readonly driverShift: MobileV2DriverShiftPanel };

const mockShellSnapshot = jest.fn<void, [ShellSnapshot]>();
const mockLogDebugFailure = jest.fn<void, [string, unknown]>();
let mockStoredShift: string | null = null;
const mockStorage = {
  getItem: async (key: string) =>
    key === MOBILE_V2_DEVICE_ID_STORAGE_KEY ? DEVICE : key === MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY ? mockStoredShift : null,
  setItem: jest.fn().mockResolvedValue(undefined),
  removeItem: jest.fn().mockResolvedValue(undefined),
};

const mockNative = () => ({
  Platform: { OS: "android", Version: 35 },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  Text: "Text",
  View: "View",
});

beforeAll(() => {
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
    createFieldOpsStorage: () => mockStorage,
  }));
  jest.doMock(debugModule, () => ({
    ...(jest.requireActual(debugModule) as object),
    logDebugFailure: mockLogDebugFailure,
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-v2-theme-context", () => ({
    MobileV2ThemeProvider: function CaptureNativeShell({ children }: React.PropsWithChildren) {
      // Run the native shell body's hooks here and keep the panel it hands to the preview body.
      const body = React.Children.toArray(children).at(-1);
      if (!React.isValidElement(body) || typeof body.type !== "function") {
        throw new Error("Expected the native shell body");
      }
      const renderBody = body.type as (props: unknown) => React.ReactElement<ShellSnapshot>;
      mockShellSnapshot(renderBody(body.props).props);
      return null;
    },
  }));
});

type NodeProps = { readonly children?: React.ReactNode };

function collectProps(node: React.ReactNode): NodeProps[] {
  if (Array.isArray(node)) return node.flatMap(collectProps);
  if (!React.isValidElement<NodeProps>(node)) return [];
  return [node.props, ...collectProps(node.props.children)];
}

function moreTexts(locale: string, driverShift: MobileV2DriverShiftPanel): string[] {
  const { MobileV2MoreScreen } =
    require("../../../apps/fieldops/src/mobile-v2-more-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-more-screen");
  const tree = MobileV2MoreScreen({
    theme: MOBILE_V2_THEMES.hivis,
    locale,
    activeThemeKey: "hivis",
    availableThemeKeys: ["hivis"],
    onSelectTheme: () => undefined,
    activeRole: "driver",
    availableRoles: ["driver"],
    onSelectRole: () => undefined,
    capabilities: [],
    online: true,
    outbox: [],
    userName: "Test Driver",
    userBadge: "T-0001",
    driverShift,
  });
  return collectProps(tree).map(({ children }) => React.Children.toArray(children).join(""));
}

function latestShift(): MobileV2DriverShiftPanel | undefined {
  return mockShellSnapshot.mock.lastCall?.[0].driverShift;
}

function renderShell(apiRpc: jest.Mock): ReturnType<typeof render> {
  const { MobileV2NativeShell } =
    require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  // Policy off: params pass through without a device challenge.
  const rpc = jest.fn(async (name: string) =>
    name === "resolve_mobile_attestation_policy" ? { data: [], error: null } : { data: null, error: null });
  return render(React.createElement(MobileV2NativeShell, {
    supabase: { rpc, schema: () => ({ rpc: apiRpc }) } as unknown as React.ComponentProps<typeof MobileV2NativeShell>["supabase"],
    localStores: {
      outboxStore: { clear: jest.fn() },
      cacheStore: { clear: jest.fn() },
      appQueryClient: { clear: jest.fn() },
    },
  }));
}

function refusing(rpcName: string): jest.Mock {
  return jest.fn(async (name: string) =>
    name === rpcName ? { data: null, error: REFUSAL } : { data: null, error: null });
}

beforeEach(() => {
  mockShellSnapshot.mockClear();
  mockLogDebugFailure.mockClear();
  mockStorage.setItem.mockClear();
  mockStorage.removeItem.mockClear();
  mockStoredShift = null;
});

describe("Mobile V2 driver shift failures", () => {
  test.each([
    ["en", "Readiness: Could not start the shift. Check the shift status before trying again"],
    ["ar", "الجاهزية: تعذّر بدء الوردية. تحقّق من حالة الوردية قبل المحاولة مجددًا"],
  ])("a refused start shows the %s catalog text and logs the error once", async (locale, expected) => {
    const apiRpc = refusing("open_ops_session_v1");
    const view = renderShell(apiRpc);
    const ready = await waitFor(() => {
      const shift = latestShift();
      if (shift?.canStart !== true) throw new Error("Expected a registered, online device");
      return shift;
    });

    await act(async () => {
      ready.onStartShift?.();
    });
    const failed = await waitFor(() => {
      const shift = latestShift();
      if (shift?.errorCode !== "shift_start_failed" || shift.isMutating) throw new Error("Expected a refused start");
      return shift;
    });

    expect(apiRpc.mock.calls.map(([name]) => name)).toContain("open_ops_session_v1");
    expect(mockStorage.setItem).not.toHaveBeenCalledWith(MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY, expect.anything());
    expect(failed.activeOpsSessionId).toBeNull();
    const texts = moreTexts(locale, failed);
    expect(texts).toContain(expected);
    expect(texts.join("\n")).not.toContain(REFUSAL.message);
    expect(mockLogDebugFailure.mock.calls.filter(([context]) => context === "failed to start driver shift"))
      .toEqual([["failed to start driver shift", REFUSAL]]);
    view.unmount();
  });

  test.each([
    ["en", "Readiness: Could not end the shift. Check the shift status before trying again"],
    ["ar", "الجاهزية: تعذّر إنهاء الوردية. تحقّق من حالة الوردية قبل المحاولة مجددًا"],
  ])("a refused end shows the %s catalog text and logs the error once", async (locale, expected) => {
    mockStoredShift = JSON.stringify({ opsSessionId: SESSION, openedAt: "2026-12-03T06:00:00.000Z" });
    const apiRpc = refusing("transition_ops_session_v1");
    const view = renderShell(apiRpc);
    const active = await waitFor(() => {
      const shift = latestShift();
      if (shift?.activeOpsSessionId !== SESSION || shift.canStart !== true) throw new Error("Expected the stored shift");
      return shift;
    });

    await act(async () => {
      active.onEndShift?.();
    });
    const failed = await waitFor(() => {
      const shift = latestShift();
      if (shift?.errorCode !== "shift_end_failed" || shift.isMutating) throw new Error("Expected a refused end");
      return shift;
    });

    expect(apiRpc.mock.calls.map(([name]) => name)).toContain("transition_ops_session_v1");
    expect(mockStorage.removeItem).not.toHaveBeenCalled();
    expect(failed.activeOpsSessionId).toBe(SESSION);
    const texts = moreTexts(locale, failed);
    expect(texts).toContain(expected);
    expect(texts.join("\n")).not.toContain(REFUSAL.message);
    expect(mockLogDebugFailure.mock.calls.filter(([context]) => context === "failed to end driver shift"))
      .toEqual([["failed to end driver shift", REFUSAL]]);
    view.unmount();
  });
});
