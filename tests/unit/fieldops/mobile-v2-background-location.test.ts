/** @jest-environment jsdom */
// #988: FieldOps V2 reuses the shared policy-driven background location lifecycle
// and session-loss stop. Verifies enabled policy + updates, disabled policy,
// permission denial, and sign-out / session-loss stop with synthetic fixtures.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as React from "react";
import { act, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import {
  MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY,
  MOBILE_V2_DEVICE_ID_STORAGE_KEY,
} from "../../../apps/fieldops/src/mobile-v2-driver-shift";
import type { MobileV2DriverShiftPanel } from "../../../apps/fieldops/src/mobile-v2-more-screen";

jest.mock("react-native", () => ({
  Platform: { OS: "android", Version: 35 },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  Text: "Text",
  View: "View",
}));

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const backgroundLocationModule = "../../../apps/fieldops/src/mobile-background-location";
const lifecycleModule = "../../../apps/fieldops/src/mobile-background-location-lifecycle";

const BACKGROUND_STATE_KEY = "fieldops_background_location_state_v1";
const DEVICE_ID = "00000000-0000-4000-8000-000000000988";
const SESSION_ID = "00000000-0000-4000-8000-000000000989";
const ORG_ID = "00000000-0000-4000-8000-000000000990";
const USER_ID = "00000000-0000-4000-8000-000000000991";

type PermissionState = {
  readonly status: "granted" | "denied";
  readonly canAskAgain?: boolean;
};

type ShellSnapshot = {
  readonly deviceId: string | null;
  readonly driverShift: MobileV2DriverShiftPanel;
  readonly onSignOut?: () => void | Promise<void>;
};

let taskRunning = false;
let taskManagerAvailable = true;
let foregroundPermission: PermissionState = { status: "granted", canAskAgain: true };
let foregroundRequestResult: PermissionState = { status: "granted", canAskAgain: true };
let backgroundPermission: PermissionState = { status: "granted", canAskAgain: true };
let backgroundRequestResult: PermissionState = { status: "granted", canAskAgain: true };
let mockStoredDeviceId: string | null = DEVICE_ID;
let mockStoredShift: string | null = JSON.stringify({
  opsSessionId: SESSION_ID,
  openedAt: "2026-12-06T08:00:00.000Z",
});

const secureState = new Map<string, string>();
const mockShellSnapshot = jest.fn<void, [ShellSnapshot]>();
const mockLogDebugFailure = jest.fn<void, [string, unknown, string?]>();

const locationMock = {
  Accuracy: {
    Lowest: 1,
    Low: 2,
    Balanced: 3,
    High: 4,
    Highest: 5,
  },
  hasStartedLocationUpdatesAsync: jest.fn(async () => taskRunning),
  startLocationUpdatesAsync: jest.fn(async () => {
    taskRunning = true;
  }),
  stopLocationUpdatesAsync: jest.fn(async () => {
    taskRunning = false;
  }),
  getForegroundPermissionsAsync: jest.fn(async () => foregroundPermission),
  requestForegroundPermissionsAsync: jest.fn(async () => foregroundRequestResult),
  getBackgroundPermissionsAsync: jest.fn(async () => backgroundPermission),
  requestBackgroundPermissionsAsync: jest.fn(async () => backgroundRequestResult),
};

const taskManagerMock = {
  isTaskDefined: jest.fn(() => true),
  defineTask: jest.fn(),
  isAvailableAsync: jest.fn(async () => taskManagerAvailable),
};

const secureStoreMock = {
  getItemAsync: jest.fn(async (key: string) => secureState.get(key) ?? null),
  setItemAsync: jest.fn(async (key: string, value: string) => {
    secureState.set(key, value);
  }),
  deleteItemAsync: jest.fn(async (key: string) => {
    secureState.delete(key);
  }),
};

const mockStorage = {
  getItem: jest.fn(async (key: string) => {
    if (key === MOBILE_V2_DEVICE_ID_STORAGE_KEY) return mockStoredDeviceId;
    if (key === MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY) return mockStoredShift;
    return null;
  }),
  setItem: jest.fn(async () => undefined),
  removeItem: jest.fn(async () => undefined),
};

function mockPackage(specifier: string, factory: () => unknown, searchPaths: string[]): void {
  try {
    jest.doMock(require.resolve(specifier, { paths: searchPaths }), factory);
    return;
  } catch {
    // Only use a virtual mock when the package is absent from both app and root node_modules.
  }
  jest.doMock(specifier, factory, { virtual: true });
}

beforeAll(() => {
  const searchPaths = [dirname(require.resolve(previewModule))];
  const sharedReactNative = require("react-native");
  try {
    const appReactNative = require.resolve("react-native", { paths: searchPaths });
    if (appReactNative !== require.resolve("react-native")) {
      jest.doMock(appReactNative, () => sharedReactNative);
    }
  } catch {
    // Hoisted root react-native mock covers the screen.
  }

  // Keep React and React Query singletons across root and app-local resolution.
  try {
    const appReact = require.resolve("react", { paths: searchPaths });
    if (appReact !== require.resolve("react")) {
      jest.doMock(appReact, () => jest.requireActual("react"));
    }
  } catch {
    // Hoisted root React covers the screen.
  }
  try {
    const appReactQuery = require.resolve("@tanstack/react-query", { paths: searchPaths });
    if (appReactQuery !== require.resolve("@tanstack/react-query")) {
      jest.doMock(appReactQuery, () => jest.requireActual("@tanstack/react-query"));
    }
  } catch {
    // Hoisted root @tanstack/react-query covers the screen.
  }

  mockPackage("expo-location", () => locationMock, searchPaths);
  mockPackage("expo-task-manager", () => taskManagerMock, searchPaths);
  mockPackage("expo-secure-store", () => secureStoreMock, searchPaths);
  mockPackage("expo-constants", () => ({
    __esModule: true,
    default: { expoConfig: { extra: {} } },
    expoConfig: { extra: {} },
  }), searchPaths);
  mockPackage("expo-crypto", () => ({
    CryptoDigestAlgorithm: { SHA256: "SHA-256" },
    digestStringAsync: jest.fn().mockResolvedValue("a".repeat(64)),
    randomUUID: jest.fn(() => "00000000-0000-4000-8000-000000000999"),
  }), searchPaths);
  mockPackage("expo-network", () => ({
    getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
    addNetworkStateListener: () => ({ remove: jest.fn() }),
  }), searchPaths);
  for (const name of ["expo-camera", "expo-device", "expo-status-bar", "react-native-svg"]) {
    mockPackage(name, () => ({}), searchPaths);
  }
  mockPackage("react-native-safe-area-context", () => ({
    SafeAreaProvider: ({ children }: React.PropsWithChildren) => children,
  }), searchPaths);
  mockPackage("@masarx/mobile-core/sqlite", () => ({
    createSqliteOutboxStore: jest.fn(() => ({
      init: jest.fn(async () => undefined),
      countPending: jest.fn(async () => 0),
    })),
    createSqliteKeyValueStore: jest.fn(() => ({
      init: jest.fn(async () => undefined),
      get: jest.fn(async () => null),
      set: jest.fn(async () => undefined),
      remove: jest.fn(async () => undefined),
      clear: jest.fn(async () => 0),
    })),
  }), searchPaths);

  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
  jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({
    addMobileNetworkFailureBreadcrumb: jest.fn(),
    setMobileCrashReportingUser: jest.fn(),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-debug", () => ({
    ...(jest.requireActual("../../../apps/fieldops/src/mobile-debug") as object),
    logDebugFailure: mockLogDebugFailure,
    logMobileRequestTrace: jest.fn(),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-storage", () => ({
    createFieldOpsStorage: () => mockStorage,
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-v2-theme-context", () => ({
    // The native shell body reads the display locale from the theme it runs inside.
    useMobileV2Theme: () => ({ locale: "en-SA" }),
    MobileV2ThemeProvider: function CaptureNativeShell({ children }: React.PropsWithChildren) {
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

function setPlatformOs(os: "android" | "ios" | "web"): void {
  (require("react-native").Platform as { OS: string }).OS = os;
}

function readPersistedState(): Record<string, unknown> | null {
  const raw = secureState.get(BACKGROUND_STATE_KEY);
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
}

function renderV2Shell(params: {
  readonly policyRpc: () => Promise<{ readonly data: unknown; readonly error: unknown }>;
  readonly queryClient?: QueryClient;
  readonly policyContext?: Record<string, unknown>;
  readonly deviceId?: string | null;
  readonly onAuthSignOut?: () => void;
}) {
  const { MobileV2NativeShell } =
    require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  const queryClient = params.queryClient ?? createTestQueryClient();
  const rpc = jest.fn(async (name: string) => {
    if (name === "resolve_location_tracking_policy") return params.policyRpc();
    if (name === "resolve_mobile_attestation_policy") return { data: [], error: null };
    return { data: null, error: null };
  });
  const authSignOut = jest.fn(async (_options: { scope: "local" }) => {
    params.onAuthSignOut?.();
    return { error: null };
  });
  const supabase = {
    rpc,
    auth: { signOut: authSignOut },
    schema: () => ({ rpc: jest.fn(async () => ({ data: null, error: null })) }),
  } as unknown as React.ComponentProps<typeof MobileV2NativeShell>["supabase"];
  const localStores = {
    outboxStore: { clear: jest.fn(async () => 0) },
    cacheStore: { clear: jest.fn(async () => 0) },
    appQueryClient: { clear: jest.fn() },
  };
  const view = render(
    React.createElement(MobileV2NativeShell, {
      timeZone: null,
      supabase,
      deviceId: params.deviceId,
      policyContext: params.policyContext ?? { organization_id: ORG_ID, user_id: USER_ID },
      queryClient,
      localStores,
    }),
  );
  return { view, rpc, authSignOut, queryClient, localStores };
}

beforeEach(() => {
  setPlatformOs("android");
  taskRunning = false;
  taskManagerAvailable = true;
  foregroundPermission = { status: "granted", canAskAgain: true };
  foregroundRequestResult = { status: "granted", canAskAgain: true };
  backgroundPermission = { status: "granted", canAskAgain: true };
  backgroundRequestResult = { status: "granted", canAskAgain: true };
  mockStoredDeviceId = DEVICE_ID;
  mockStoredShift = JSON.stringify({
    opsSessionId: SESSION_ID,
    openedAt: "2026-12-06T08:00:00.000Z",
  });
  secureState.clear();
  jest.clearAllMocks();
});

describe("FieldOps V2 policy-driven background location (#988)", () => {
  test("resolves enabled policy, starts background tracking for an active shift, and updates on policy change", async () => {
    const { FIELDOPS_BACKGROUND_LOCATION_TASK } =
      require(backgroundLocationModule) as typeof import("../../../apps/fieldops/src/mobile-background-location");
    let policyValue: Record<string, unknown> = {
      enabled: true,
      background_enabled: true,
      request_background_permission: true,
      background_distance_interval_m: 75,
      background_time_interval_ms: 45_000,
      background_accuracy: "high",
      background_notification_title: "Synthetic tracking",
      background_notification_body: "Synthetic updates",
      max_accuracy_m: 120,
    };
    const policyContext = { organization_id: ORG_ID, user_id: USER_ID };
    const { view, rpc, queryClient } = renderV2Shell({
      policyContext,
      policyRpc: async () => ({ data: [{ value: policyValue }], error: null }),
    });

    await waitFor(() => {
      expect(locationMock.startLocationUpdatesAsync).toHaveBeenCalledTimes(1);
    });

    expect(rpc).toHaveBeenCalledWith("resolve_location_tracking_policy", {
      p_context: policyContext,
    });
    expect(locationMock.startLocationUpdatesAsync).toHaveBeenCalledWith(
      FIELDOPS_BACKGROUND_LOCATION_TASK,
      expect.objectContaining({
        accuracy: locationMock.Accuracy.High,
        distanceInterval: 75,
        timeInterval: 45_000,
        foregroundService: {
          notificationTitle: "Synthetic tracking",
          notificationBody: "Synthetic updates",
        },
      }),
    );
    expect(taskRunning).toBe(true);
    expect(readPersistedState()).toEqual({
      deviceId: DEVICE_ID,
      trackingEnabled: true,
      maxAccuracyM: 120,
      owner: { userId: USER_ID, organizationId: ORG_ID },
    });

    // Updating the resolved policy restarts the background task with new options.
    policyValue = {
      ...policyValue,
      background_distance_interval_m: 150,
      background_accuracy: "low",
      max_accuracy_m: 80,
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["policy", "location_tracking_policy"] });
    });

    await waitFor(() => {
      expect(locationMock.startLocationUpdatesAsync).toHaveBeenCalledTimes(2);
    });
    expect(locationMock.stopLocationUpdatesAsync).toHaveBeenCalledWith(FIELDOPS_BACKGROUND_LOCATION_TASK);
    expect(locationMock.startLocationUpdatesAsync).toHaveBeenLastCalledWith(
      FIELDOPS_BACKGROUND_LOCATION_TASK,
      expect.objectContaining({
        accuracy: locationMock.Accuracy.Low,
        distanceInterval: 150,
      }),
    );
    expect(readPersistedState()).toEqual({
      deviceId: DEVICE_ID,
      trackingEnabled: true,
      maxAccuracyM: 80,
      owner: { userId: USER_ID, organizationId: ORG_ID },
    });
    view.unmount();
  });

  test("does not start tracking and stops any previously running task when policy is disabled", async () => {
    const { FIELDOPS_BACKGROUND_LOCATION_TASK } =
      require(backgroundLocationModule) as typeof import("../../../apps/fieldops/src/mobile-background-location");
    taskRunning = true;
    secureState.set(
      BACKGROUND_STATE_KEY,
      JSON.stringify({ deviceId: DEVICE_ID, trackingEnabled: true, maxAccuracyM: 100 }),
    );

    const { view } = renderV2Shell({
      policyRpc: async () => ({
        data: [{ value: { enabled: true, background_enabled: false, max_accuracy_m: 100 } }],
        error: null,
      }),
    });

    await waitFor(() => {
      expect(locationMock.stopLocationUpdatesAsync).toHaveBeenCalledWith(FIELDOPS_BACKGROUND_LOCATION_TASK);
    });
    expect(locationMock.startLocationUpdatesAsync).not.toHaveBeenCalled();
    expect(locationMock.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(locationMock.requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    expect(taskRunning).toBe(false);
    expect(readPersistedState()).toEqual({
      deviceId: DEVICE_ID,
      trackingEnabled: false,
      maxAccuracyM: 100,
      owner: { userId: USER_ID, organizationId: ORG_ID },
    });
    view.unmount();
  });

  test("stops background tracking when an enabled policy turns off", async () => {
    const { FIELDOPS_BACKGROUND_LOCATION_TASK } =
      require(backgroundLocationModule) as typeof import("../../../apps/fieldops/src/mobile-background-location");
    let backgroundEnabled = true;
    const { view, queryClient } = renderV2Shell({
      policyRpc: async () => ({
        data: [{ value: { enabled: true, background_enabled: backgroundEnabled, max_accuracy_m: 90 } }],
        error: null,
      }),
    });

    await waitFor(() => {
      expect(locationMock.startLocationUpdatesAsync).toHaveBeenCalledTimes(1);
    });
    expect(taskRunning).toBe(true);

    backgroundEnabled = false;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["policy", "location_tracking_policy"] });
    });

    await waitFor(() => {
      expect(locationMock.stopLocationUpdatesAsync).toHaveBeenCalledWith(FIELDOPS_BACKGROUND_LOCATION_TASK);
    });
    expect(locationMock.startLocationUpdatesAsync).toHaveBeenCalledTimes(1);
    expect(taskRunning).toBe(false);
    expect(readPersistedState()).toEqual({
      deviceId: DEVICE_ID,
      trackingEnabled: false,
      maxAccuracyM: 90,
      owner: { userId: USER_ID, organizationId: ORG_ID },
    });
    view.unmount();
  });

  test("fails closed and stops running tracking when the policy read fails", async () => {
    const { FIELDOPS_BACKGROUND_LOCATION_TASK } =
      require(backgroundLocationModule) as typeof import("../../../apps/fieldops/src/mobile-background-location");
    taskRunning = true;

    const { view } = renderV2Shell({
      policyRpc: async () => ({
        data: null,
        error: { message: "Synthetic policy RPC failure" },
      }),
    });

    await waitFor(() => {
      expect(locationMock.stopLocationUpdatesAsync).toHaveBeenCalledWith(FIELDOPS_BACKGROUND_LOCATION_TASK);
    });
    expect(locationMock.startLocationUpdatesAsync).not.toHaveBeenCalled();
    expect(taskRunning).toBe(false);
    expect(readPersistedState()?.trackingEnabled).toBe(false);
    view.unmount();
  });

  test("degrades cleanly without crashing or looping when foreground permission is denied", async () => {
    const { FIELDOPS_BACKGROUND_LOCATION_TASK } =
      require(backgroundLocationModule) as typeof import("../../../apps/fieldops/src/mobile-background-location");
    taskRunning = true;
    foregroundPermission = { status: "denied", canAskAgain: true };
    foregroundRequestResult = { status: "denied", canAskAgain: false };

    const { view } = renderV2Shell({
      policyRpc: async () => ({
        data: [{ value: { enabled: true, background_enabled: true, request_background_permission: true } }],
        error: null,
      }),
    });

    await waitFor(() => {
      expect(locationMock.stopLocationUpdatesAsync).toHaveBeenCalledWith(FIELDOPS_BACKGROUND_LOCATION_TASK);
    });
    expect(locationMock.requestForegroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(locationMock.requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    expect(locationMock.startLocationUpdatesAsync).not.toHaveBeenCalled();
    expect(taskRunning).toBe(false);
    expect(readPersistedState()?.trackingEnabled).toBe(false);
    expect(mockLogDebugFailure).not.toHaveBeenCalled();
    view.unmount();
  });

  test("respects policy request_background_permission=false when background permission is denied", async () => {
    const { FIELDOPS_BACKGROUND_LOCATION_TASK } =
      require(backgroundLocationModule) as typeof import("../../../apps/fieldops/src/mobile-background-location");
    taskRunning = true;
    foregroundPermission = { status: "granted", canAskAgain: true };
    backgroundPermission = { status: "denied", canAskAgain: true };

    const { view } = renderV2Shell({
      policyRpc: async () => ({
        data: [{ value: { enabled: true, background_enabled: true, request_background_permission: false } }],
        error: null,
      }),
    });

    await waitFor(() => {
      expect(locationMock.stopLocationUpdatesAsync).toHaveBeenCalledWith(FIELDOPS_BACKGROUND_LOCATION_TASK);
    });
    expect(locationMock.requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    expect(locationMock.startLocationUpdatesAsync).not.toHaveBeenCalled();
    expect(taskRunning).toBe(false);
    expect(readPersistedState()?.trackingEnabled).toBe(false);
    view.unmount();
  });

  test("stops background tracking on session loss via the shared session-loss hook", async () => {
    const { FIELDOPS_BACKGROUND_LOCATION_TASK } =
      require(backgroundLocationModule) as typeof import("../../../apps/fieldops/src/mobile-background-location");
    const { useStopBackgroundLocationOnSessionLoss } =
      require(lifecycleModule) as typeof import("../../../apps/fieldops/src/mobile-background-location-lifecycle");

    taskRunning = true;
    secureState.set(
      BACKGROUND_STATE_KEY,
      JSON.stringify({ deviceId: DEVICE_ID, trackingEnabled: true, maxAccuracyM: 120 }),
    );

    function SessionGate(props: { readonly ready: boolean; readonly hasSession: boolean }) {
      useStopBackgroundLocationOnSessionLoss(props);
      return null;
    }

    const view = render(React.createElement(SessionGate, { ready: true, hasSession: true }));
    expect(locationMock.stopLocationUpdatesAsync).not.toHaveBeenCalled();

    view.rerender(React.createElement(SessionGate, { ready: true, hasSession: false }));

    await waitFor(() => {
      expect(locationMock.stopLocationUpdatesAsync).toHaveBeenCalledWith(FIELDOPS_BACKGROUND_LOCATION_TASK);
    });
    expect(taskRunning).toBe(false);
    expect(readPersistedState()).toEqual({
      deviceId: null,
      trackingEnabled: false,
      maxAccuracyM: null,
    });
    view.unmount();
  });

  test("stops background tracking when the driver signs out from the V2 shell", async () => {
    const { FIELDOPS_BACKGROUND_LOCATION_TASK } =
      require(backgroundLocationModule) as typeof import("../../../apps/fieldops/src/mobile-background-location");
    const { MobileV2NativeShell } =
      require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    const { useStopBackgroundLocationOnSessionLoss } =
      require(lifecycleModule) as typeof import("../../../apps/fieldops/src/mobile-background-location-lifecycle");

    const queryClient = createTestQueryClient();
    const rpc = jest.fn(async (name: string) =>
      name === "resolve_location_tracking_policy"
        ? { data: [{ value: { enabled: true, background_enabled: true, max_accuracy_m: 120 } }], error: null }
        : { data: [], error: null },
    );

    let setSignedInExternal: React.Dispatch<React.SetStateAction<boolean>> | null = null;
    const authSignOut = jest.fn(async (_options: { scope: "local" }) => {
      setSignedInExternal?.(false);
      return { error: null };
    });
    const supabase = {
      rpc,
      auth: { signOut: authSignOut },
      schema: () => ({ rpc: jest.fn(async () => ({ data: null, error: null })) }),
    } as unknown as React.ComponentProps<typeof MobileV2NativeShell>["supabase"];
    const localStores = {
      outboxStore: { clear: jest.fn(async () => 0) },
      cacheStore: { clear: jest.fn(async () => 0) },
      appQueryClient: { clear: jest.fn() },
    };

    function SignedInShellHarness() {
      const [signedIn, setSignedIn] = React.useState(true);
      setSignedInExternal = setSignedIn;
      useStopBackgroundLocationOnSessionLoss({ ready: true, hasSession: signedIn });
      if (!signedIn) return null;
      return React.createElement(MobileV2NativeShell, {
        timeZone: null,
        supabase,
        policyContext: { organization_id: ORG_ID, user_id: USER_ID },
        queryClient,
        localStores,
      });
    }

    const view = render(React.createElement(SignedInShellHarness));
    await waitFor(() => {
      expect(locationMock.startLocationUpdatesAsync).toHaveBeenCalledTimes(1);
    });
    expect(taskRunning).toBe(true);

    const onSignOut = mockShellSnapshot.mock.lastCall?.[0].onSignOut;
    expect(typeof onSignOut).toBe("function");
    await act(async () => {
      await onSignOut?.();
    });

    await waitFor(() => {
      expect(locationMock.stopLocationUpdatesAsync).toHaveBeenCalledWith(FIELDOPS_BACKGROUND_LOCATION_TASK);
    });
    expect(authSignOut).toHaveBeenCalledWith({ scope: "local" });
    expect(taskRunning).toBe(false);
    expect(readPersistedState()).toEqual({
      deviceId: null,
      trackingEnabled: false,
      maxAccuracyM: null,
    });
    view.unmount();
  });

  test("both App.tsx and the V2 shell reuse the single shared background location lifecycle module", () => {
    const appSource = readFileSync(resolve(__dirname, "../../../apps/fieldops/App.tsx"), "utf8");
    const v2Source = readFileSync(resolve(__dirname, "../../../apps/fieldops/src/mobile-v2-preview-screen.tsx"), "utf8");

    expect(appSource).toContain("useMobileBackgroundLocationTracking");
    expect(appSource).toContain("useStopBackgroundLocationOnSessionLoss");
    expect(appSource).not.toContain('"resolve_location_tracking_policy"');

    expect(v2Source).toContain("useMobileBackgroundLocationTracking");
    expect(v2Source).not.toContain('"resolve_location_tracking_policy"');
  });

  test("logDebugFailure does not throw when global __DEV__ is undefined", () => {
    const actualDebug = jest.requireActual(
      "../../../apps/fieldops/src/mobile-debug",
    ) as typeof import("../../../apps/fieldops/src/mobile-debug");
    const globalEnv = globalThis as { __DEV__?: boolean };
    const hadDev = Object.prototype.hasOwnProperty.call(globalEnv, "__DEV__");
    const originalDev = globalEnv.__DEV__;
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    delete globalEnv.__DEV__;
    try {
      expect(() =>
        actualDebug.logDebugFailure(
          "synthetic background sync failure",
          new Error("synthetic error"),
          "fieldops:background-location",
        ),
      ).not.toThrow();
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      if (hadDev) {
        globalEnv.__DEV__ = originalDev;
      } else {
        delete globalEnv.__DEV__;
      }
      warnSpy.mockRestore();
    }
  });

  test("degrades cleanly without logging errors when background location runtime exports are absent", async () => {
    const partialStopMock = jest.fn();
    const rootReactQuery = require("@tanstack/react-query");
    let isolatedLifecycle!: typeof import("../../../apps/fieldops/src/mobile-background-location-lifecycle");

    try {
      jest.isolateModules(() => {
        jest.doMock("react", () => React);
        jest.doMock("@tanstack/react-query", () => rootReactQuery);
        jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({
          stopBackgroundLocationTracking: partialStopMock,
        }));
        isolatedLifecycle = require(lifecycleModule) as typeof import("../../../apps/fieldops/src/mobile-background-location-lifecycle");
      });
    } finally {
      jest.dontMock("../../../apps/fieldops/src/mobile-background-location");
    }

    const queryClient = createTestQueryClient();
    const rpc = jest.fn(async () => ({
      data: [{ value: { enabled: true, background_enabled: true } }],
      error: null,
    }));
    const client = { rpc } as unknown as Parameters<typeof isolatedLifecycle.useMobileBackgroundLocationTracking>[0]["client"];
    const stateRef: {
      current: ReturnType<typeof isolatedLifecycle.useMobileBackgroundLocationTracking> | null;
    } = { current: null };

    function RuntimeAbsentHarness(props: { readonly hasSession: boolean }) {
      stateRef.current = isolatedLifecycle.useMobileBackgroundLocationTracking({
        client,
        policyContext: { organization_id: ORG_ID },
        deviceId: DEVICE_ID,
        enabled: true,
        hydrateInitialState: true,
      });
      isolatedLifecycle.useStopBackgroundLocationOnSessionLoss({
        ready: true,
        hasSession: props.hasSession,
      });
      return null;
    }

    const view = render(
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(RuntimeAbsentHarness, { hasSession: true }),
      ),
    );

    await waitFor(() => {
      expect(stateRef.current?.trackingPolicyLoaded).toBe(true);
    });
    expect(stateRef.current?.backgroundTracking).toEqual({
      running: false,
      reason: "disabled_by_policy_or_device",
    });
    expect(stateRef.current?.backgroundSyncing).toBe(false);
    expect(mockLogDebugFailure).not.toHaveBeenCalled();

    view.rerender(
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(RuntimeAbsentHarness, { hasSession: false }),
      ),
    );

    await waitFor(() => {
      expect(partialStopMock).toHaveBeenCalledTimes(1);
    });
    expect(mockLogDebugFailure).not.toHaveBeenCalled();
    view.unmount();
  });
});
