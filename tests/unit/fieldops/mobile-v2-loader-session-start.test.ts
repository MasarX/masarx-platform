/** @jest-environment jsdom */
// #912: the loader session start runs through the preview body's real
// handler inside the native shell. RPCs are mocked at the Supabase client.
// A refused start shows catalog text on the More card in the active language
// and sends the error to logDebugFailure once; a confirmed start raises the
// catalog toast with the bay in the FieldOps numerals. A failed shift start
// never hides the pre-shift blocker on the driver More card. Synthetic ids only.

import { dirname } from "node:path";
import * as React from "react";
import { act, render, waitFor } from "@testing-library/react";

import { MOBILE_V2_DEVICE_ID_STORAGE_KEY } from "../../../apps/fieldops/src/mobile-v2-driver-shift";
import type { MobileV2DriverShiftPanel, MobileV2LoaderSessionPanel } from "../../../apps/fieldops/src/mobile-v2-more-screen";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const moreModule = "../../../apps/fieldops/src/mobile-v2-more-screen";
const shellModule = "../../../apps/fieldops/src/mobile-v2-shell";
const debugModule = "../../../apps/fieldops/src/mobile-debug";
const themeContextModule = "../../../apps/fieldops/src/mobile-v2-theme-context";

const DEVICE = "00000000-0000-4000-8000-000000000914";
const SESSION = "00000000-0000-4000-8000-000000000915";
const REFUSAL = Object.freeze({ code: "P0001", message: "Synthetic loader refusal" });
const LOG_CONTEXT = "failed to start loader session";

type AnyElement = React.ReactElement<Record<string, unknown>>;
type Render = (props: unknown) => AnyElement;
type ShellProps = {
  readonly toast: { readonly id: string; readonly message: string; readonly kind?: string } | null;
  readonly tabs: { readonly onPressTab: (item: { readonly id: string; readonly label: string }) => void };
  readonly children?: React.ReactNode;
};

const mockTrees: AnyElement[] = [];
// The driver shift panel the native shell hands to the preview body.
let mockShellPanel: MobileV2DriverShiftPanel | undefined;
const mockLogDebugFailure = jest.fn<void, [string, unknown]>();
let mockLocale: "en-SA" | "ar-SA" = "en-SA";
const mockStorage = {
  getItem: async (key: string) => (key === MOBILE_V2_DEVICE_ID_STORAGE_KEY ? DEVICE : null),
  setItem: jest.fn().mockResolvedValue(undefined),
  removeItem: jest.fn().mockResolvedValue(undefined),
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
    stopBackgroundLocationTracking: jest.fn().mockResolvedValue(undefined),
    syncBackgroundLocationTracking: jest.fn().mockResolvedValue({ running: false, reason: "disabled_by_policy_or_device" }),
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
  jest.doMock(themeContextModule, () => {
    const actual = jest.requireActual(themeContextModule) as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
    const { MOBILE_V2_THEMES } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-themes") as typeof import("../../../apps/fieldops/src/mobile-v2-themes");
    const { MOBILE_V2_DEFAULT_DISPLAY_PREFS: prefs } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-display-prefs") as typeof import("../../../apps/fieldops/src/mobile-v2-display-prefs");
    function CaptureNativeScreen({ children }: React.PropsWithChildren): null {
      // Run the native shell body's and the preview body's hooks here and keep the preview tree.
      const shellBody = React.Children.toArray(children).at(-1);
      if (!React.isValidElement(shellBody) || typeof shellBody.type !== "function") {
        throw new Error("Expected the native shell body");
      }
      const previewBody = (shellBody.type as Render)(shellBody.props);
      if (!React.isValidElement(previewBody) || typeof previewBody.type !== "function") {
        throw new Error("Expected the preview body");
      }
      mockShellPanel = (previewBody.props as { readonly driverShift?: MobileV2DriverShiftPanel }).driverShift;
      mockTrees.push((previewBody.type as Render)(previewBody.props));
      return null;
    }
    return {
      ...actual,
      MobileV2ThemeProvider: ({ children }: React.PropsWithChildren) => {
        const direction = mockLocale === "ar-SA" ? "rtl" : "ltr";
        const value = {
          isHydrated: true,
          themeKey: "hivis" as const,
          theme: MOBILE_V2_THEMES.hivis,
          prefs: { ...prefs, locale: mockLocale, direction },
          locale: mockLocale,
          direction,
          density: prefs.density,
          setTheme: () => undefined,
          setLocale: () => undefined,
          setDensity: () => undefined,
          reload: async () => undefined,
        };
        return React.createElement(
          actual.__INTERNAL_MOBILE_V2_THEME.Context.Provider,
          { value },
          React.createElement(CaptureNativeScreen, null, children),
        );
      },
    };
  });
});

function latestShell(): ShellProps {
  const { ScreenShell } = require(shellModule) as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
  const tree = mockTrees.at(-1);
  if (tree === undefined) throw new Error("Expected a rendered preview body");
  const shell = React.Children.toArray(tree.props.children as React.ReactNode)
    .find((child): child is AnyElement => React.isValidElement(child) && child.type === ScreenShell);
  if (shell === undefined) throw new Error("Expected the screen shell");
  return shell.props as unknown as ShellProps;
}

function latestMore(): AnyElement {
  const { MobileV2MoreScreen } = require(moreModule) as typeof import("../../../apps/fieldops/src/mobile-v2-more-screen");
  const more = React.Children.toArray(latestShell().children)
    .find((child): child is AnyElement => React.isValidElement(child) && child.type === MobileV2MoreScreen);
  if (more === undefined) throw new Error("Expected the More screen");
  return more;
}

function latestLoaderPanel(): MobileV2LoaderSessionPanel | undefined {
  return latestMore().props.loaderSession as MobileV2LoaderSessionPanel | undefined;
}

type NodeProps = { readonly children?: React.ReactNode };

function collectProps(node: React.ReactNode): NodeProps[] {
  if (Array.isArray(node)) return node.flatMap(collectProps);
  if (!React.isValidElement<NodeProps>(node)) return [];
  // The account kit's rows are read as drawn.
  if (typeof node.type === "function" && /^Ak[A-Z]/.test(node.type.name)) return collectProps((node.type as (props: unknown) => React.ReactNode)(node.props));
  return [node.props, ...collectProps(node.props.children)];
}

function renderedMoreTexts(): string[] {
  const { MobileV2MoreScreen } = require(moreModule) as typeof import("../../../apps/fieldops/src/mobile-v2-more-screen");
  const props = latestMore().props as unknown as Parameters<typeof MobileV2MoreScreen>[0];
  return collectProps(MobileV2MoreScreen(props)).map(({ children }) => React.Children.toArray(children).join(""));
}

function apiRpcWith(openResult: { readonly data: unknown; readonly error: unknown }): jest.Mock {
  return jest.fn(async (name: string) => {
    if (name === "resolve_mobile_loader_policy_v1") {
      return { data: [{ value: { session_context: { bay: "12" } } }], error: null };
    }
    if (name === "open_ops_session_v1") return openResult;
    // A successful start awaits both readbacks; null would trigger the query retry.
    if (name === "resolve_fieldops_loader_today_v1") {
      return { data: { active_ops_session_id: null, quick_actions: [], drivers: [] }, error: null };
    }
    if (name === "resolve_fieldops_sortation_v1") {
      return {
        data: { bays: [], recent: [], inducted: 0, throughput_per_hour: 0, minutes_elapsed: 0 },
        error: null,
      };
    }
    return { data: null, error: null };
  });
}

async function openMore(
  locale: "en-SA" | "ar-SA",
  apiRpc: jest.Mock,
  activeRole: "loader" | "driver",
): Promise<ReturnType<typeof render>> {
  mockLocale = locale;
  mockTrees.length = 0;
  const { MobileV2NativeShell } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  // Policy off: params pass through without a device challenge.
  const rpc = jest.fn(async (name: string) =>
    name === "resolve_mobile_attestation_policy" ? { data: [], error: null } : { data: null, error: null });
  const view = render(React.createElement(MobileV2NativeShell, {
    timeZone: null,
    supabase: { rpc, schema: () => ({ rpc: apiRpc }) } as unknown as React.ComponentProps<typeof MobileV2NativeShell>["supabase"],
    activeRole,
    deviceId: DEVICE,
    localStores: {
      outboxStore: { clear: jest.fn() },
      cacheStore: { clear: jest.fn() },
      appQueryClient: { clear: jest.fn() },
    },
  }));
  act(() => latestShell().tabs.onPressTab({ id: "mobile-more", label: "More" }));
  return view;
}

async function openLoaderMore(locale: "en-SA" | "ar-SA", apiRpc: jest.Mock): Promise<{
  readonly view: ReturnType<typeof render>;
  readonly panel: MobileV2LoaderSessionPanel;
}> {
  const view = await openMore(locale, apiRpc, "loader");
  const panel = await waitFor(() => {
    const current = latestLoaderPanel();
    if (current?.canStart !== true) throw new Error("Expected a loader session ready to start");
    return current;
  });
  return { view, panel };
}

beforeEach(() => {
  mockLogDebugFailure.mockClear();
});

describe("Mobile V2 loader session start", () => {
  test.each([
    ["en-SA", "Could not start the loader session. Check the session status before trying again"],
    ["ar-SA", "تعذّر بدء جلسة عامل التحميل. تحقّق من حالة الجلسة قبل المحاولة مجددًا"],
  ] as const)("a refused start shows the %s catalog text and logs the error once", async (locale, expected) => {
    const apiRpc = apiRpcWith({ data: null, error: REFUSAL });
    const { view, panel } = await openLoaderMore(locale, apiRpc);

    await act(async () => {
      panel.onStartSession?.();
    });
    const failed = await waitFor(() => {
      const current = latestLoaderPanel();
      if (current?.errorCode !== "loader_start_failed" || current.isMutating) throw new Error("Expected a refused start");
      return current;
    });

    expect(apiRpc.mock.calls.map(([name]) => name)).toContain("open_ops_session_v1");
    expect(failed.activeOpsSessionId).toBeNull();
    const texts = renderedMoreTexts();
    expect(texts).toContain(expected);
    expect(texts.join("\n")).not.toContain(REFUSAL.message);
    expect(mockLogDebugFailure.mock.calls.filter(([context]) => context === LOG_CONTEXT))
      .toEqual([[LOG_CONTEXT, REFUSAL]]);
    view.unmount();
  });

  test.each([
    ["en-SA", "Loader session ready - Bay 12"],
    ["ar-SA", "جلسة عامل التحميل جاهزة - الرصيف ١٢"],
  ] as const)("a confirmed start shows the %s catalog toast", async (locale, expected) => {
    const apiRpc = apiRpcWith({ data: [{ ops_session_id: SESSION }], error: null });
    const { view, panel } = await openLoaderMore(locale, apiRpc);

    await act(async () => {
      panel.onStartSession?.();
    });
    const toast = await waitFor(() => {
      const current = latestShell().toast;
      if (current?.id.startsWith("loader-session-") !== true) throw new Error("Expected the loader session toast");
      return current;
    });

    expect(toast).toEqual({ id: toast?.id, message: expected, kind: "success" });
    expect(latestLoaderPanel()).toMatchObject({ activeOpsSessionId: SESSION, errorCode: null });
    expect(mockLogDebugFailure.mock.calls.filter(([context]) => context === LOG_CONTEXT)).toEqual([]);
    view.unmount();
  });

  test.each([
    ["en-SA", "Complete documents, vehicle, photos, cleaning, and pre-shift clearance before starting shift", "Could not start the shift"],
    ["ar-SA", "أكمل المستندات والمركبة والصور والتنظيف وتصريح ما قبل الوردية قبل بدء الوردية", "تعذّر بدء الوردية"],
  ] as const)("the %s pre-shift blocker stays on the More card after a failed shift start", async (locale, blocker, failure) => {
    const view = await openMore(locale, apiRpcWith({ data: null, error: REFUSAL }), "driver");
    const ready = await waitFor(() => {
      if (mockShellPanel?.canStart !== true) throw new Error("Expected a registered, online device");
      return mockShellPanel;
    });

    // The shell's own start handler; the More card's button opens the pre-shift tab instead.
    await act(async () => {
      ready.onStartShift?.();
    });
    await waitFor(() => {
      if (mockShellPanel?.errorCode !== "shift_start_failed" || mockShellPanel.isMutating) {
        throw new Error("Expected a failed shift start on the shell panel");
      }
    });

    expect(latestMore().props.driverShift).toMatchObject({ errorCode: null, activeOpsSessionId: null });
    const texts = renderedMoreTexts();
    expect(texts).toContain(blocker);
    expect(texts.join("\n")).not.toContain(failure);
    view.unmount();
  });
});
