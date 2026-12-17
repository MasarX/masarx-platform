/** @jest-environment jsdom */
import { dirname } from "node:path";
import * as React from "react";
import { hashKey } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";

import { MOBILE_V2_PREVIEW_PICKUPS } from "../../../apps/fieldops/src/fixtures/mobile-v2-pickups-fixtures";
import { MOBILE_V2_PREVIEW_STOP } from "../../../apps/fieldops/src/fixtures/mobile-v2-stop-fixtures";
import type { MobileV2RpcContext } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import type { MobileV2Task } from "../../../apps/fieldops/src/mobile-v2-tasks-types";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const rpcModule = "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
const themeModule = "../../../apps/fieldops/src/mobile-v2-theme-context";
const pickup = { ...MOBILE_V2_PREVIEW_PICKUPS[0]!, picked: 1 };
const taskFields = { title: "Synthetic task", code: null, meta: {} } as const;
const pickupTask = { ...taskFields, type: "pickup", task_id: "pickup:" + pickup.id } as const;
const stopTask = { ...taskFields, type: "delivery", task_id: "stop:" + MOBILE_V2_PREVIEW_STOP.id } as const;
const allowed = { enabled: true, accepted_scan_types: ["stop_parcel"], scan_input_modes: ["camera"] };
const manual = { ...allowed, manual_entry: { enabled: true, reason_codes: ["barcode_unreadable"] } };

type QueryState = {
  data?: Readonly<Record<string, unknown>>;
  isPending: boolean;
  isError: boolean;
  isPaused: boolean;
  // The device connection; defaults to the web rule, offline exactly when the query is paused
  online?: boolean;
  refetch: jest.Mock;
};
type Element = React.ReactElement<Record<string, unknown>>;
type Surface = "stop" | "pickup";

let locale: "en-SA" | "ar-SA";
let query: QueryState;
let previewTree: Element;
let os: "android" | "ios" | "web" = "android";

const native = () => {
  const web = jest.requireActual("react-native-web");
  return { ...web, Platform: { ...web.Platform, get OS() { return os; } } };
};
const announce = jest.spyOn(jest.requireActual("react-native-web").AccessibilityInfo, "announceForAccessibility")
  .mockImplementation(() => undefined);

afterEach(() => {
  os = "android";
  announce.mockClear();
});

function find(name: string, node: React.ReactNode): Element | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = find(name, child);
      if (match !== undefined) return match;
    }
  } else if (React.isValidElement<Record<string, unknown>>(node)) {
    if (typeof node.type === "function" && node.type.name === name) return node;
    return find(name, node.props.children as React.ReactNode);
  }
  return undefined;
}

function previewProps<T>(name: string): T {
  const element = find(name, previewTree);
  if (element === undefined) throw new Error("Expected preview element " + name);
  return element.props as unknown as T;
}

beforeAll(() => {
  const paths = [dirname(require.resolve(previewModule))];
  jest.doMock(require.resolve("react", { paths }), () => jest.requireActual("react"));
  jest.doMock("react-native", native);
  try {
    jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), native);
  } catch {
    // The module-name mock covers hoisted installs
  }
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({
    FxIcon: ({ name, color }: { name: string; color: string }) =>
      name === "scan" ? <span data-scan-color={color} /> : null,
  }));
  const connectivityModule = "../../../apps/fieldops/src/mobile-v2-connectivity";
  jest.doMock(connectivityModule, () => {
    const actual = jest.requireActual(connectivityModule) as typeof import("../../../apps/fieldops/src/mobile-v2-connectivity");
    return {
      ...actual,
      get MOBILE_V2_PREVIEW_CONNECTIVITY() {
        return { ...actual.MOBILE_V2_PREVIEW_CONNECTIVITY, online: query.online ?? !query.isPaused };
      },
    };
  });
  for (const name of ["expo-camera", "expo-device", "expo-status-bar", "expo-location"]) {
    jest.doMock(require.resolve(name, { paths }), () => ({}));
  }
  jest.doMock(require.resolve("react-native-svg", { paths }), () => {
    const Stub = () => null;
    return { __esModule: true, default: Stub, Circle: Stub, Defs: Stub, G: Stub, Path: Stub, Pattern: Stub, Rect: Stub, Text: Stub };
  });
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
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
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
  jest.doMock(rpcModule, () => {
    const actual = jest.requireActual(rpcModule) as typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks");
    return {
      ...actual,
      useFieldopsPolicy: (options: Parameters<typeof actual.useFieldopsPolicy>[0]) => {
        const result = actual.useFieldopsPolicy(options);
        return options.category === "scan_policy" ? query : result;
      },
      useFieldopsPickupsRpc: (options: Parameters<typeof actual.useFieldopsPickupsRpc>[0]) => ({
        ...actual.useFieldopsPickupsRpc(options),
        data: [pickup],
      }),
    };
  });
  jest.doMock(themeModule, () => {
    const actual = jest.requireActual(themeModule) as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
    const { MOBILE_V2_DEFAULT_DISPLAY_PREFS } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-display-prefs");

    // Run the real preview body and mount its selected detail, without unrelated shell chrome
    function DetailOutlet({ children }: React.PropsWithChildren): React.ReactElement | null {
      const body = React.Children.only(children) as React.ReactElement;
      previewTree = (body.type as (props: unknown) => Element)(body.props);
      return find("MobileV2StopScreen", previewTree) ?? find("MobileV2PickupDetailScreen", previewTree) ?? null;
    }

    return {
      ...actual,
      MobileV2ThemeProvider: ({ children }: React.PropsWithChildren) => {
        const prefs = { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: locale === "ar-SA" ? "rtl" : "ltr" };
        return (
          <actual.__INTERNAL_MOBILE_V2_THEME.Context.Provider value={{
            isHydrated: true, themeKey: "hivis", theme: MOBILE_V2_THEMES.hivis, prefs,
            locale, direction: prefs.direction, density: prefs.density,
            setTheme: () => undefined, setLocale: () => undefined, setDensity: () => undefined, reload: async () => undefined,
          }}>
            <DetailOutlet>{children}</DetailOutlet>
          </actual.__INTERNAL_MOBILE_V2_THEME.Context.Provider>
        );
      },
    };
  });
});

function mount(surface: Surface, state: Partial<QueryState>) {
  query = { isPending: true, isError: false, isPaused: false, refetch: jest.fn(), ...state };
  const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  const view = render(<MobileV2PreviewScreen />);
  const { onTaskPress } = previewProps<{
    onTaskPress: (task: Partial<MobileV2Task>) => void;
  }>("MobileV2TasksScreen");
  act(() => onTaskPress(surface === "stop" ? stopTask : pickupTask));
  return (next: Partial<QueryState>) => {
    query = { ...query, ...next };
    view.rerender(<MobileV2PreviewScreen />);
  };
}

function expectRoute(surface: Surface, target: "none" | "scan" | "proof") {
  expect(previewProps<{ visible: boolean }>("MobileV2StopParcelScanSheet").visible).toBe(target === "scan");
  const { tabs } = previewProps<{ tabs: { activeItemId: string } }>("ScreenShell");
  expect(tabs.activeItemId).toBe(target === "proof" ? "mobile-pod" : surface === "stop" ? "mobile-stop" : "mobile-pickup-detail");
}

const copy = [
  {
    language: "en-SA",
    unavailable: "Scan settings unavailable",
    retry: "Retry",
    retrying: "Retrying scan settings...",
    failed: "Scan settings did not load. Select Retry to scan parcels.",
    retryFailed: "Retry failed. Select Retry to load scan settings.",
    offline: "Reconnect to the internet, then select Retry.",
    offlineRetryFailed: "Still offline. Retry failed.",
    scan: { stop: "Scan parcel", pickup: "Scan parcel barcode" },
    manual: "Add manually",
    pickupNotAllowed: "Scanning is not allowed for this pickup.",
    continueScanning: "Continue scanning · 7 left",
  },
  {
    language: "ar-SA",
    unavailable: "إعدادات المسح غير متاحة",
    retry: "إعادة المحاولة",
    retrying: "جارٍ إعادة محاولة تحميل إعدادات المسح...",
    failed: "تعذّر تحميل إعدادات المسح. اختر «إعادة المحاولة» لمسح الطرود.",
    retryFailed: "تعذّرت إعادة المحاولة. اختر «إعادة المحاولة» لتحميل إعدادات المسح.",
    offline: "أعد الاتصال بالإنترنت ثم اختر «إعادة المحاولة».",
    offlineRetryFailed: "لا يزال الاتصال مقطوعًا. تعذّرت إعادة المحاولة.",
    scan: { stop: "مسح الطرد", pickup: "مسح باركود الطرد" },
    manual: "إضافة يدويًا",
    pickupNotAllowed: "المسح غير مسموح به لهذا الاستلام.",
    continueScanning: "متابعة المسح · ٧ متبقية",
  },
] as const;

describe.each(copy)("scan policy guard in $language", (labels) => {
  beforeEach(() => { locale = labels.language; });

  function scanButton(surface: Surface) {
    return screen.getByRole("button", { name: labels.scan[surface] });
  }

  function expectUnavailable(surface: Surface) {
    expect(screen.getByText(labels.unavailable)).toBeTruthy();
    expect(screen.getByRole("button", { name: labels.retry })).toBeTruthy();
    const button = scanButton(surface);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button);
    expectRoute(surface, "none");
    expect(screen.queryByText(labels.manual)).toBeNull();
  }

  test.each(["stop", "pickup"] as const)("%s retries a pending policy once, then uses the loaded modes", async (surface) => {
    let finish: (result: { isError: boolean }) => void = () => { throw new Error("No retry request"); };
    const refetch = jest.fn(() => new Promise<{ isError: boolean }>((resolve) => { finish = resolve; }));
    const update = mount(surface, { refetch });
    expectUnavailable(surface);
    expect(screen.getByText(labels.unavailable).getAttribute("aria-live")).toBe("polite");
    if (surface === "stop") {
      expect(scanButton(surface).querySelector("[data-scan-color]")?.getAttribute("data-scan-color"))
        .toBe(MOBILE_V2_THEMES.hivis.muted);
    }

    const retry = screen.getByRole("button", { name: labels.retry });
    fireEvent.click(retry);
    expect(screen.getByText(labels.retrying).getAttribute("aria-live")).toBe("polite");
    expect(retry.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(retry);
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(refetch).toHaveBeenCalledWith({ cancelRefetch: false });
    await act(async () => finish({ isError: false }));

    update({ data: allowed, isPending: false });
    expect(screen.queryByText(labels.unavailable)).toBeNull();
    expect(screen.queryByText(labels.manual)).toBeNull();
    if (surface === "stop") {
      expect(scanButton(surface).querySelector("[data-scan-color]")?.getAttribute("data-scan-color"))
        .toBe(MOBILE_V2_THEMES.hivis.accent);
    }
    fireEvent.click(scanButton(surface));
    expectRoute(surface, "scan");
  });

  test.each(["stop", "pickup"] as const)("%s shows a second failure until the settings load", async (surface) => {
    let finish: (result: { isError: boolean }) => void = () => { throw new Error("No retry request"); };
    const refetch = jest.fn(() => new Promise<{ isError: boolean }>((resolve) => { finish = resolve; }));
    const update = mount(surface, { isPending: false, isError: true, refetch });
    expectUnavailable(surface);
    expect(screen.getByText(labels.failed).getAttribute("aria-live")).toBe("assertive");

    const retry = screen.getByRole("button", { name: labels.retry });
    fireEvent.click(retry);
    expect(screen.getByText(labels.retrying).getAttribute("aria-live")).toBe("polite");
    expect(retry.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(retry);
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(refetch).toHaveBeenCalledWith({ cancelRefetch: false });

    await act(async () => finish({ isError: true }));
    expect(screen.getByText(labels.retryFailed).getAttribute("aria-live")).toBe("assertive");
    expectUnavailable(surface);
    expect(retry.getAttribute("aria-disabled")).not.toBe("true");

    update({ data: allowed, isError: false });
    expect(screen.queryByText(labels.retryFailed)).toBeNull();
    expect(screen.queryByRole("button", { name: labels.retry })).toBeNull();

    update({ data: undefined, isPending: true, isError: false });
    expectUnavailable(surface);
    expect(screen.getByText(labels.unavailable).getAttribute("aria-live")).toBe("polite");
    expect(screen.queryByText(labels.retryFailed)).toBeNull();
  });

  test.each(["stop", "pickup"] as const)("%s explains offline with no cache and uses the cached policy when available", (surface) => {
    const update = mount(surface, { isPaused: true });
    expectUnavailable(surface);
    expect(screen.getByText(labels.offline).getAttribute("aria-live")).toBe("polite");

    update({ data: manual, isPending: false });
    expect(screen.queryByText(labels.unavailable)).toBeNull();
    if (surface === "pickup") {
      fireEvent.click(screen.getByText(labels.manual));
      expect(previewProps<{ initialMode: string }>("MobileV2StopParcelScanSheet").initialMode).toBe("manual_entry");
    } else {
      fireEvent.click(scanButton(surface));
    }
    expectRoute(surface, "scan");
  });

  test.each([
    ["stop", "native", "android"], ["pickup", "native", "android"],
    ["stop", "native", "ios"], ["pickup", "native", "ios"],
    ["stop", "web", "web"], ["pickup", "web", "web"],
  ] as const)("%s keeps Retry available offline (%s on %s), announces every failed attempt and clears it once the settings load", async (surface, offlineMode, platform) => {
    os = platform;
    // Native: the query is not paused and the fetch fails fast. Web: the query is paused and the fetch waits for the network.
    const refetch = offlineMode === "native"
      ? jest.fn().mockResolvedValue({ isError: true })
      : jest.fn(() => new Promise<{ isError: boolean }>(() => undefined));
    const update = mount(surface, offlineMode === "native" ? { online: false, refetch } : { isPaused: true, refetch });
    expectUnavailable(surface);
    expect(screen.getByText(labels.offline).getAttribute("aria-live")).toBe("polite");
    // iOS speaks every attempt. Android's live region reads the first change of text and is told each repeat.
    // The web live region receives a new text node for each attempt.
    const spoken = () => announce.mock.calls.filter(([message]) => message === labels.offlineRetryFailed).length;
    const expectSpoken = (taps: number) =>
      expect(spoken()).toBe(platform === "ios" ? taps : platform === "android" ? taps - 1 : 0);

    const retry = screen.getByRole("button", { name: labels.retry });
    await act(async () => { fireEvent.click(retry); });
    expect(refetch).toHaveBeenCalledWith({ cancelRefetch: false });
    expect(screen.queryByText(labels.offline)).toBeNull();
    const region = screen.getByText(labels.offlineRetryFailed);
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(retry.getAttribute("aria-disabled")).not.toBe("true");
    expectUnavailable(surface);
    expectSpoken(1);

    for (const taps of [2, 3]) {
      const before = region.firstChild;
      await act(async () => { fireEvent.click(retry); });
      expect(refetch).toHaveBeenCalledTimes(taps);
      expect(screen.getByText(labels.offlineRetryFailed)).toBe(region);
      expect(region.getAttribute("aria-live")).toBe("polite");
      expectSpoken(taps);
      if (platform === "web") {
        expect(region.firstChild).not.toBe(before);
        expect(region.textContent).toBe(labels.offlineRetryFailed);
      }
      expectUnavailable(surface);
    }

    update({ data: allowed, isPending: false });
    expect(screen.queryByText(labels.offlineRetryFailed)).toBeNull();
    expect(screen.queryByRole("button", { name: labels.retry })).toBeNull();
    fireEvent.click(scanButton(surface));
    expectRoute(surface, "scan");
  });

  test.each([
    ["stop", "native"], ["pickup", "native"],
    ["stop", "web"], ["pickup", "web"],
  ] as const)("%s clears an offline Retry failure when the connection returns (%s)", async (surface, offlineMode) => {
    const refetch = offlineMode === "native"
      ? jest.fn().mockResolvedValue({ isError: true })
      : jest.fn(() => new Promise<{ isError: boolean }>(() => undefined));
    const update = mount(surface, offlineMode === "native" ? { online: false, refetch } : { isPaused: true, refetch });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: labels.retry })); });
    expect(screen.getByText(labels.offlineRetryFailed)).toBeTruthy();

    // Back online with the load still pending: the driver did nothing, so no failure is shown
    update(offlineMode === "native" ? { online: true } : { isPaused: false });
    expect(screen.queryByText(labels.offlineRetryFailed)).toBeNull();
    expect(screen.queryByText(labels.retryFailed)).toBeNull();
    expect(screen.queryByText(labels.offline)).toBeNull();
    expect(screen.getByText(labels.unavailable).getAttribute("aria-live")).toBe("polite");
    expectUnavailable(surface);
  });

  test.each([
    ["stop", "loaded", false], ["pickup", "loaded", false],
    ["stop", "cached", true], ["pickup", "cached", true],
  ] as const)("%s uses the %s empty policy with the correct route", (surface, _source, isPaused) => {
    const update = mount(surface, { isPaused });
    expectUnavailable(surface);

    update({ data: {}, isPending: false });
    expect(screen.queryByText(labels.unavailable)).toBeNull();
    if (surface === "pickup") {
      expect(screen.getByText(labels.pickupNotAllowed)).toBeTruthy();
      const next = screen.getByRole("button", { name: labels.continueScanning });
      expect(next.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(next);
      expectRoute(surface, "none");
    } else {
      fireEvent.click(scanButton(surface));
      expectRoute(surface, "proof");
    }
  });
});

test.each([
  ["role", { activeRole: "rider" }],
  ["context", { policyContext: { organization_id: "fixture-tenant-b" } }],
] as const)("Retry resets on a %s change and ignores a late result", async (_scope, nextScope) => {
  const { fieldopsPolicyScope } = require(rpcModule) as typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks");
  const { useMobileV2ScanPolicyControls } = require("../../../apps/fieldops/src/mobile-v2-scan-policy-feedback") as
    typeof import("../../../apps/fieldops/src/mobile-v2-scan-policy-feedback");
  const initialScope: MobileV2RpcContext = {
    supabase: null,
    activeRole: "driver",
    policyContext: { organization_id: "fixture-tenant-a" },
  };
  let finish: (result: { isError: boolean }) => void = () => { throw new Error("No retry request"); };
  const oldRefetch = jest.fn()
    .mockResolvedValueOnce({ isError: true })
    .mockImplementationOnce(() => new Promise<{ isError: boolean }>((resolve) => { finish = resolve; }));
  const newRefetch = jest.fn().mockResolvedValue({ isError: true });
  const { result, rerender } = renderHook(
    ({ scope, query }) => useMobileV2ScanPolicyControls(query, "android", true, hashKey(fieldopsPolicyScope(scope))),
    { initialProps: { scope: initialScope, query: { data: undefined, isError: true, isPaused: false, refetch: oldRefetch } } },
  );

  await act(async () => { result.current.notice?.onRetry(); });
  expect(result.current.notice?.status).toBe("retry_failed");
  act(() => { result.current.notice?.onRetry(); });
  expect(result.current.notice?.status).toBe("retrying");

  rerender({
    scope: { ...initialScope, ...nextScope },
    query: { data: undefined, isError: false, isPaused: false, refetch: newRefetch },
  });
  expect(result.current.notice?.status).toBe("pending");
  expect(result.current.notice?.retrying).toBe(false);

  await act(async () => { result.current.notice?.onRetry(); });
  expect(newRefetch).toHaveBeenCalledTimes(1);
  expect(result.current.notice?.status).toBe("retry_failed");

  await act(async () => finish({ isError: false }));
  expect(result.current.notice?.status).toBe("retry_failed");
});
