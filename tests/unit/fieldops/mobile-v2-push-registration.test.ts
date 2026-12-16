/** @jest-environment jsdom */
// FieldOps V2 policy-driven push notification registration (#987).
// Verifies the shared lifecycle reused by both App.tsx and MobileV2NativeShell
// across first registration, permission denied, policy disabled, and later token updates.
// Synthetic ids and tokens only.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as React from "react";
import { act, render, waitFor } from "@testing-library/react";

import { DEFAULT_MOBILE_PUSH_POLICY, type MobilePushPolicy } from "../../../apps/fieldops/src/mobile-push-policy";
import {
  acquireMobilePushToken,
  buildMobilePushTokenSyncedEvent,
  refreshMobilePushToken,
  shouldSyncMobilePushToken,
  type MobilePushNotificationsAdapter,
} from "../../../apps/fieldops/src/mobile-push-registration";
import {
  MOBILE_V2_DEVICE_ID_STORAGE_KEY,
  MOBILE_V2_DEVICE_INSTALL_ID_STORAGE_KEY,
} from "../../../apps/fieldops/src/mobile-v2-driver-shift";
import type { MobileV2DriverShiftPanel } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import { buildMobileV2NativeDeviceRegistrationPayload } from "../../../apps/fieldops/src/mobile-v2-route-map-location";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const debugModule = "../../../apps/fieldops/src/mobile-debug";

const DEVICE_ID = "00000000-0000-4000-8000-000000000987";
const PROJECT_ID = "11111111-1111-4111-8111-111111111987";
const POLICY_CONTEXT = Object.freeze({ organization_id: "22222222-2222-4222-8222-222222222987" });

type RegistrationSnapshot = {
  readonly deviceId: string | null;
  readonly driverShift: MobileV2DriverShiftPanel;
};

type NetworkState = { readonly isConnected: boolean; readonly isInternetReachable: boolean };
type NetworkListener = (next: NetworkState) => void;
type PushTokenListener = (token: unknown) => void;

const mockRegistrationSnapshot = jest.fn<void, [RegistrationSnapshot]>();
const mockLogDebugFailure = jest.fn<void, [string, unknown]>();

let mockPlatformOs: "android" | "ios" | "web" = "android";
let mockIsDevice = true;
let mockConstants: Record<string, unknown> = {
  deviceName: "Synthetic FieldOps Device",
  easConfig: { projectId: PROJECT_ID },
  expoConfig: { version: "0.1.0", sdkVersion: "55.0.0" },
};
let mockNetworkState: NetworkState = { isConnected: true, isInternetReachable: true };
let capturedNetworkListener: NetworkListener | null = null;
let capturedPushTokenListener: PushTokenListener | null = null;

const mockPushSubscriptionRemove = jest.fn();
const mockSetNotificationChannelAsync = jest.fn(async () => undefined);
const mockGetPermissionsAsync = jest.fn(async () => ({ granted: false, status: "undetermined" }));
const mockRequestPermissionsAsync = jest.fn(async () => ({ granted: true, status: "granted" }));
const mockGetExpoPushTokenAsync = jest.fn(async () => ({ data: "ExponentPushToken[syn-initial-1]" }));
const mockAddPushTokenListener = jest.fn((listener: PushTokenListener) => {
  capturedPushTokenListener = listener;
  return { remove: mockPushSubscriptionRemove };
});

const storageMap = new Map<string, string>();
const mockStorage = {
  getItem: jest.fn(async (key: string) => storageMap.get(key) ?? null),
  setItem: jest.fn(async (key: string, value: string) => {
    storageMap.set(key, value);
  }),
  removeItem: jest.fn(async (key: string) => {
    storageMap.delete(key);
  }),
};

const mockNative = () => ({
  Platform: {
    get OS() {
      return mockPlatformOs;
    },
    Version: 35,
  },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  Text: "Text",
  View: "View",
});

function mockAppModule(name: string, factory: () => unknown, paths: string[]): void {
  let mocked = false;
  for (const candidatePaths of [paths, undefined]) {
    try {
      const resolved = require.resolve(name, candidatePaths ? { paths: candidatePaths } : undefined);
      jest.doMock(resolved, factory);
      mocked = true;
    } catch {
      // Package is not installed at this resolution root.
    }
  }
  if (!mocked) {
    jest.doMock(name, factory, { virtual: true });
  }
}

beforeAll(() => {
  const paths = [dirname(require.resolve(previewModule))];
  try {
    jest.doMock(require.resolve("react", { paths }), () => jest.requireActual("react"));
  } catch {
    // Hoisted single React copy.
  }
  jest.doMock("react-native", mockNative);
  try {
    jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), mockNative);
  } catch {
    // With hoisted dependencies, the module-name mock covers the screen.
  }
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
  for (const name of ["expo-camera", "expo-location", "expo-status-bar", "react-native-svg"]) {
    mockAppModule(name, () => ({}), paths);
  }
  mockAppModule(
    "expo-device",
    () => ({
      __esModule: true,
      get isDevice() {
        return mockIsDevice;
      },
    }),
    paths,
  );
  mockAppModule(
    "expo-constants",
    () => ({
      __esModule: true,
      default: new Proxy(
        {},
        {
          get(_target, prop) {
            return mockConstants[String(prop)];
          },
          ownKeys() {
            return Reflect.ownKeys(mockConstants);
          },
          getOwnPropertyDescriptor(_target, prop) {
            if (!(String(prop) in mockConstants)) return undefined;
            return {
              enumerable: true,
              configurable: true,
              value: mockConstants[String(prop)],
            };
          },
        },
      ),
    }),
    paths,
  );
  mockAppModule(
    "expo-crypto",
    () => ({
      __esModule: true,
      CryptoDigestAlgorithm: { SHA256: "SHA-256" },
      randomUUID: jest.fn(() => "syn-install-uuid-987"),
      digestStringAsync: jest.fn(async () => "a".repeat(64)),
    }),
    paths,
  );
  mockAppModule(
    "expo-network",
    () => ({
      __esModule: true,
      getNetworkStateAsync: jest.fn(async () => mockNetworkState),
      addNetworkStateListener: jest.fn((listener: NetworkListener) => {
        capturedNetworkListener = listener;
        return {
          remove: jest.fn(() => {
            if (capturedNetworkListener === listener) capturedNetworkListener = null;
          }),
        };
      }),
    }),
    paths,
  );
  mockAppModule(
    "expo-notifications",
    () => ({
      __esModule: true,
      AndroidImportance: { DEFAULT: 3 },
      setNotificationChannelAsync: mockSetNotificationChannelAsync,
      getPermissionsAsync: mockGetPermissionsAsync,
      requestPermissionsAsync: mockRequestPermissionsAsync,
      getExpoPushTokenAsync: mockGetExpoPushTokenAsync,
      addPushTokenListener: mockAddPushTokenListener,
    }),
    paths,
  );
  mockAppModule(
    "react-native-safe-area-context",
    () => ({
      SafeAreaProvider: ({ children }: React.PropsWithChildren) => children,
    }),
    paths,
  );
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
    // The native shell body reads the display locale from the theme it runs inside.
    useMobileV2Theme: () => ({ locale: "en-SA" }),
    MobileV2ThemeProvider: function CaptureNativeRegistration({ children }: React.PropsWithChildren) {
      const body = React.Children.toArray(children).at(-1);
      if (!React.isValidElement(body) || typeof body.type !== "function") {
        throw new Error("Expected the native shell body");
      }
      const renderBody = body.type as (props: unknown) => React.ReactElement<RegistrationSnapshot>;
      mockRegistrationSnapshot(renderBody(body.props).props);
      return null;
    },
  }));
});

function createOutboxMock() {
  const enqueued: Array<{ readonly rpc: string; readonly args: Record<string, unknown> }> = [];
  return {
    enqueued,
    enqueue: jest.fn(async (input: { rpc: string; args: Record<string, unknown> }) => {
      enqueued.push(input);
      return undefined;
    }),
    sync: jest.fn(async () => ({ attempted: 0, succeeded: 0, failed: 0, dead: 0 })),
    countPending: jest.fn(async () => enqueued.length),
  };
}

function deviceRegistrationPayloads(rpc: jest.Mock): Array<Record<string, unknown>> {
  return rpc.mock.calls
    .filter(([name]) => name === "register_user_device_v1")
    .map(([, args]) => (args as { p_device: Record<string, unknown> }).p_device);
}

beforeEach(() => {
  storageMap.clear();
  storageMap.set(MOBILE_V2_DEVICE_INSTALL_ID_STORAGE_KEY, "syn-install-987");
  mockPlatformOs = "android";
  mockIsDevice = true;
  mockConstants = {
    deviceName: "Synthetic FieldOps Device",
    easConfig: { projectId: PROJECT_ID },
    expoConfig: { version: "0.1.0", sdkVersion: "55.0.0" },
  };
  mockNetworkState = { isConnected: true, isInternetReachable: true };
  capturedNetworkListener = null;
  capturedPushTokenListener = null;

  mockRegistrationSnapshot.mockClear();
  mockLogDebugFailure.mockClear();
  mockStorage.getItem.mockClear();
  mockStorage.setItem.mockClear();
  mockStorage.removeItem.mockClear();
  mockPushSubscriptionRemove.mockClear();
  mockSetNotificationChannelAsync.mockClear();
  mockGetPermissionsAsync.mockReset().mockResolvedValue({ granted: false, status: "undetermined" });
  mockRequestPermissionsAsync.mockReset().mockResolvedValue({ granted: true, status: "granted" });
  mockGetExpoPushTokenAsync.mockReset().mockResolvedValue({ data: "ExponentPushToken[syn-initial-1]" });
  mockAddPushTokenListener.mockClear();
});

describe("Shared push registration helpers (#987)", () => {
  const enabledPolicy: MobilePushPolicy = {
    ...DEFAULT_MOBILE_PUSH_POLICY,
    enabled: true,
    defaultChannelId: "ops-alerts",
    defaultChannelName: "Ops Alerts",
  };

  function makeAdapter(overrides: Partial<MobilePushNotificationsAdapter> = {}): MobilePushNotificationsAdapter {
    return {
      ensureAndroidDefaultChannel: jest.fn(async () => undefined),
      getPermissions: jest.fn(async () => ({ granted: false, status: "undetermined" })),
      requestPermissions: jest.fn(async () => ({ granted: true, status: "granted" })),
      getExpoPushToken: jest.fn(async () => "ExponentPushToken[syn-helper-1]"),
      ...overrides,
    };
  }

  test("buildMobileV2NativeDeviceRegistrationPayload includes normalized push_token", () => {
    const payload = buildMobileV2NativeDeviceRegistrationPayload({
      deviceIdentifierSha256: "a".repeat(64),
      platform: "android",
      deviceLabel: "Synthetic Device",
      pushToken: "  ExponentPushToken[syn-payload-1]  ",
      appVersion: "0.1.0",
      osVersion: "35",
      expoSdk: "55.0.0",
      expoRuntime: null,
    });
    expect(payload.push_token).toBe("ExponentPushToken[syn-payload-1]");

    const emptyPayload = buildMobileV2NativeDeviceRegistrationPayload({
      deviceIdentifierSha256: "a".repeat(64),
      platform: "android",
      deviceLabel: "Synthetic Device",
      pushToken: "   ",
      appVersion: "0.1.0",
      osVersion: "35",
      expoSdk: "55.0.0",
      expoRuntime: null,
    });
    expect(emptyPayload.push_token).toBeNull();
  });

  test("acquireMobilePushToken configures Android channel before permission checks", async () => {
    const order: string[] = [];
    const notifications = makeAdapter({
      ensureAndroidDefaultChannel: jest.fn(async () => {
        order.push("channel");
      }),
      getPermissions: jest.fn(async () => {
        order.push("getPermissions");
        return { granted: false, status: "undetermined" };
      }),
      requestPermissions: jest.fn(async () => {
        order.push("requestPermissions");
        return { granted: true, status: "granted" };
      }),
      getExpoPushToken: jest.fn(async () => {
        order.push("getToken");
        return "ExponentPushToken[syn-android-1]";
      }),
    });

    const result = await acquireMobilePushToken({
      notifications,
      policy: enabledPolicy,
      platform: "android",
      projectId: PROJECT_ID,
    });

    expect(result).toEqual({
      status: "acquired",
      token: "ExponentPushToken[syn-android-1]",
      permissionGranted: true,
      projectId: PROJECT_ID,
    });
    expect(order).toEqual(["channel", "getPermissions", "requestPermissions", "getToken"]);
    expect(notifications.ensureAndroidDefaultChannel).toHaveBeenCalledWith("ops-alerts", "Ops Alerts");
  });

  test("acquireMobilePushToken skips channel on iOS and respects requestPermission=false", async () => {
    const notifications = makeAdapter({
      getPermissions: jest.fn(async () => ({ granted: false, status: "undetermined" })),
    });

    const result = await acquireMobilePushToken({
      notifications,
      policy: { ...enabledPolicy, requestPermission: false },
      platform: "ios",
      projectId: PROJECT_ID,
    });

    expect(result).toEqual({
      status: "permission_denied",
      token: null,
      permissionGranted: false,
      projectId: PROJECT_ID,
    });
    expect(notifications.ensureAndroidDefaultChannel).not.toHaveBeenCalled();
    expect(notifications.requestPermissions).not.toHaveBeenCalled();
    expect(notifications.getExpoPushToken).not.toHaveBeenCalled();
  });

  test("refreshMobilePushToken skips token fetch when permission was revoked", async () => {
    const notifications = makeAdapter({
      getPermissions: jest.fn(async () => ({ granted: false, status: "denied" })),
    });

    await expect(
      refreshMobilePushToken({
        notifications,
        projectId: PROJECT_ID,
        devicePushToken: { type: "android", data: "syn-fcm-revoked" },
      }),
    ).resolves.toBeNull();
    expect(notifications.getExpoPushToken).not.toHaveBeenCalled();
  });

  test("shouldSyncMobilePushToken deduplicates synced and failed tokens", () => {
    const base = {
      ready: true,
      online: true,
      deviceId: DEVICE_ID,
      pushToken: "ExponentPushToken[syn-1]",
      syncedPushToken: null as string | null,
      failedPushToken: null as string | null,
      isPending: false,
    };
    expect(shouldSyncMobilePushToken(base)).toBe(true);
    expect(shouldSyncMobilePushToken({ ...base, syncedPushToken: base.pushToken })).toBe(false);
    expect(shouldSyncMobilePushToken({ ...base, failedPushToken: base.pushToken })).toBe(false);
    expect(shouldSyncMobilePushToken({ ...base, isPending: true })).toBe(false);
    expect(shouldSyncMobilePushToken({ ...base, online: false })).toBe(false);
    expect(shouldSyncMobilePushToken({ ...base, deviceId: null })).toBe(false);
    expect(shouldSyncMobilePushToken({ ...base, pushToken: null })).toBe(false);
    expect(
      shouldSyncMobilePushToken({
        ...base,
        pushToken: "ExponentPushToken[syn-2]",
        syncedPushToken: "ExponentPushToken[syn-1]",
      }),
    ).toBe(true);
  });

  test("buildMobilePushTokenSyncedEvent records structured metadata without exposing any push token", () => {
    const event = buildMobilePushTokenSyncedEvent({
      platform: "android",
      deviceId: DEVICE_ID,
      provider: "expo",
      reason: "push_token_sync",
      capturedAt: "2026-12-06T14:00:00.000Z",
    });
    expect(event).toEqual({
      event_type: "mobile_push_token_synced",
      captured_at: "2026-12-06T14:00:00.000Z",
      metadata: {
        app: "fieldops",
        platform: "android",
        device_id: DEVICE_ID,
        provider: "expo",
        reason: "push_token_sync",
      },
    });
  });

  test("both App.tsx and MobileV2NativeShell reuse the shared push registration lifecycle", () => {
    const appSource = readFileSync(join(__dirname, "../../../apps/fieldops/App.tsx"), "utf8");
    const v2Source = readFileSync(
      join(__dirname, "../../../apps/fieldops/src/mobile-v2-preview-screen.tsx"),
      "utf8",
    );
    expect(appSource).toContain('from "./src/mobile-push-registration"');
    expect(appSource).toContain("useMobilePushTokenLifecycle(");
    expect(appSource).not.toContain('import("expo-notifications")');
    expect(v2Source).toContain('from "./mobile-push-registration"');
    expect(v2Source).toContain("useMobilePushTokenLifecycle(");
    expect(v2Source).not.toContain('import("expo-notifications")');
  });
});

describe("MobileV2NativeShell push notification registration lifecycle (#987)", () => {
  function renderNativeShell(
    rpc: jest.Mock,
    options: {
      readonly deviceId?: string | null;
      readonly outbox?: ReturnType<typeof createOutboxMock>;
    } = {},
  ) {
    const { MobileV2NativeShell } =
      require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    return render(
      React.createElement(MobileV2NativeShell, {
        supabase: { rpc } as unknown as React.ComponentProps<typeof MobileV2NativeShell>["supabase"],
        policyContext: { ...POLICY_CONTEXT },
        deviceId: options.deviceId,
        outbox: options.outbox,
        localStores: {
          outboxStore: { clear: jest.fn() },
          cacheStore: { clear: jest.fn() },
          appQueryClient: { clear: jest.fn() },
        },
      }),
    );
  }

  test("1. first registration (Android): policy enabled & permission granted configures channel and sends push token", async () => {
    const outbox = createOutboxMock();
    const rpc = jest.fn(async (name: string) => {
      if (name === "resolve_mobile_push_policy") {
        return {
          data: [
            {
              value: {
                enabled: true,
                register_on_startup: true,
                request_permission: true,
                emit_log_events: true,
                provider: "expo",
                default_channel_id: "ops-alerts",
                default_channel_name: "Ops Alerts",
              },
            },
          ],
          error: null,
        };
      }
      if (name === "resolve_mobile_attestation_policy") {
        return { data: [], error: null };
      }
      if (name === "register_user_device_v1") {
        return { data: [{ device_id: DEVICE_ID, created: true }], error: null };
      }
      return { data: null, error: null };
    });

    const view = renderNativeShell(rpc, { outbox });

    await waitFor(() => {
      const payloads = deviceRegistrationPayloads(rpc);
      expect(payloads.some((p) => p.push_token === "ExponentPushToken[syn-initial-1]")).toBe(true);
      expect(storageMap.get(MOBILE_V2_DEVICE_ID_STORAGE_KEY)).toBe(DEVICE_ID);
      expect(outbox.enqueued.filter((entry) => entry.rpc === "ui_log_events_v1")).toHaveLength(1);
      expect(capturedPushTokenListener).not.toBeNull();
    });

    expect(rpc).toHaveBeenCalledWith("resolve_mobile_push_policy", { p_context: POLICY_CONTEXT });
    expect(mockSetNotificationChannelAsync).toHaveBeenCalledWith("ops-alerts", {
      name: "Ops Alerts",
      importance: 3,
    });
    expect(mockSetNotificationChannelAsync.mock.invocationCallOrder[0]).toBeLessThan(
      mockGetPermissionsAsync.mock.invocationCallOrder[0],
    );
    expect(mockGetPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(mockRequestPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(mockGetExpoPushTokenAsync).toHaveBeenCalledWith({ projectId: PROJECT_ID });
    expect(storageMap.get(MOBILE_V2_DEVICE_ID_STORAGE_KEY)).toBe(DEVICE_ID);
    expect(mockRegistrationSnapshot.mock.lastCall?.[0]).toMatchObject({
      deviceId: DEVICE_ID,
      driverShift: expect.objectContaining({ deviceRegistrationFailed: false }),
    });

    const syncEvents = outbox.enqueued.filter((entry) => entry.rpc === "ui_log_events_v1");
    expect(syncEvents).toHaveLength(1);
    expect(syncEvents[0].args).toMatchObject({
      p_app: "mobile",
      p_events: [
        expect.objectContaining({
          event_type: "mobile_push_token_synced",
          metadata: expect.objectContaining({
            app: "fieldops",
            platform: "android",
            device_id: DEVICE_ID,
            provider: "expo",
          }),
        }),
      ],
    });
    expect(JSON.stringify(syncEvents[0])).not.toContain("ExponentPushToken[syn-initial-1]");
    expect(mockLogDebugFailure).not.toHaveBeenCalled();

    view.unmount();
    expect(mockPushSubscriptionRemove).toHaveBeenCalledTimes(1);
  });

  test("1b. first registration (iOS): skips Android channel creation and sends push token when already granted", async () => {
    mockPlatformOs = "ios";
    mockGetPermissionsAsync.mockResolvedValue({ granted: true, status: "granted" });
    mockGetExpoPushTokenAsync.mockResolvedValue({ data: "ExponentPushToken[syn-ios-1]" });

    const rpc = jest.fn(async (name: string) => {
      if (name === "resolve_mobile_push_policy") {
        return { data: [{ value: { enabled: true, provider: "expo" } }], error: null };
      }
      if (name === "resolve_mobile_attestation_policy") {
        return { data: [], error: null };
      }
      if (name === "register_user_device_v1") {
        return { data: [{ device_id: DEVICE_ID, created: true }], error: null };
      }
      return { data: null, error: null };
    });

    const view = renderNativeShell(rpc);

    await waitFor(() => {
      const payloads = deviceRegistrationPayloads(rpc);
      expect(payloads.some((p) => p.push_token === "ExponentPushToken[syn-ios-1]")).toBe(true);
      expect(storageMap.get(MOBILE_V2_DEVICE_ID_STORAGE_KEY)).toBe(DEVICE_ID);
    });

    expect(mockSetNotificationChannelAsync).not.toHaveBeenCalled();
    expect(mockRequestPermissionsAsync).not.toHaveBeenCalled();
    expect(mockGetExpoPushTokenAsync).toHaveBeenCalledWith({ projectId: PROJECT_ID });
    view.unmount();
  });

  test("2. permission denied: degrades cleanly and registers device with null push_token", async () => {
    mockGetPermissionsAsync.mockResolvedValue({ granted: false, status: "undetermined" });
    mockRequestPermissionsAsync.mockResolvedValue({ granted: false, status: "denied" });
    const outbox = createOutboxMock();

    const rpc = jest.fn(async (name: string) => {
      if (name === "resolve_mobile_push_policy") {
        return {
          data: [
            {
              value: {
                enabled: true,
                register_on_startup: true,
                request_permission: true,
                emit_log_events: true,
                provider: "expo",
              },
            },
          ],
          error: null,
        };
      }
      if (name === "resolve_mobile_attestation_policy") {
        return { data: [], error: null };
      }
      if (name === "register_user_device_v1") {
        return { data: [{ device_id: DEVICE_ID, created: true }], error: null };
      }
      return { data: null, error: null };
    });

    const view = renderNativeShell(rpc, { outbox });

    await waitFor(() => {
      expect(mockRequestPermissionsAsync).toHaveBeenCalledTimes(1);
      expect(storageMap.get(MOBILE_V2_DEVICE_ID_STORAGE_KEY)).toBe(DEVICE_ID);
      expect(mockRegistrationSnapshot.mock.lastCall?.[0]?.deviceId).toBe(DEVICE_ID);
    });

    expect(mockSetNotificationChannelAsync).toHaveBeenCalledTimes(1);
    expect(mockGetExpoPushTokenAsync).not.toHaveBeenCalled();
    expect(mockAddPushTokenListener).not.toHaveBeenCalled();
    expect(deviceRegistrationPayloads(rpc)).toEqual([
      expect.objectContaining({ device_platform: "android", push_token: null }),
    ]);
    expect(outbox.enqueued).toHaveLength(0);
    expect(mockRegistrationSnapshot.mock.lastCall?.[0]).toMatchObject({
      deviceId: DEVICE_ID,
      driverShift: expect.objectContaining({ deviceRegistrationFailed: false }),
    });
    expect(mockLogDebugFailure).not.toHaveBeenCalled();
    view.unmount();
  });

  test("3. policy disabled: does not request permission, configure channel, or acquire push token", async () => {
    const outbox = createOutboxMock();
    const rpc = jest.fn(async (name: string) => {
      if (name === "resolve_mobile_push_policy") {
        return {
          data: [
            {
              value: {
                enabled: false,
                register_on_startup: true,
                request_permission: true,
                provider: "expo",
              },
            },
          ],
          error: null,
        };
      }
      if (name === "resolve_mobile_attestation_policy") {
        return { data: [], error: null };
      }
      if (name === "register_user_device_v1") {
        return { data: [{ device_id: DEVICE_ID, created: true }], error: null };
      }
      return { data: null, error: null };
    });

    const view = renderNativeShell(rpc, { outbox });

    await waitFor(() => {
      expect(rpc).toHaveBeenCalledWith("resolve_mobile_push_policy", { p_context: POLICY_CONTEXT });
      expect(storageMap.get(MOBILE_V2_DEVICE_ID_STORAGE_KEY)).toBe(DEVICE_ID);
      expect(mockRegistrationSnapshot.mock.lastCall?.[0]?.deviceId).toBe(DEVICE_ID);
    });

    expect(mockSetNotificationChannelAsync).not.toHaveBeenCalled();
    expect(mockGetPermissionsAsync).not.toHaveBeenCalled();
    expect(mockRequestPermissionsAsync).not.toHaveBeenCalled();
    expect(mockGetExpoPushTokenAsync).not.toHaveBeenCalled();
    expect(mockAddPushTokenListener).not.toHaveBeenCalled();
    expect(deviceRegistrationPayloads(rpc)).toEqual([
      expect.objectContaining({ device_platform: "android", push_token: null }),
    ]);
    expect(outbox.enqueued).toHaveLength(0);
    expect(mockRegistrationSnapshot.mock.lastCall?.[0]).toMatchObject({
      deviceId: DEVICE_ID,
      driverShift: expect.objectContaining({ deviceRegistrationFailed: false }),
    });
    view.unmount();
  });

  test("4. later token update: re-registers updated token cleanly and skips duplicate unchanged tokens", async () => {
    storageMap.set(MOBILE_V2_DEVICE_ID_STORAGE_KEY, DEVICE_ID);
    mockGetPermissionsAsync.mockResolvedValue({ granted: true, status: "granted" });
    mockGetExpoPushTokenAsync.mockResolvedValue({ data: "ExponentPushToken[syn-token-v1]" });
    const outbox = createOutboxMock();

    const rpc = jest.fn(async (name: string) => {
      if (name === "resolve_mobile_push_policy") {
        return {
          data: [{ value: { enabled: true, emit_log_events: true, provider: "expo" } }],
          error: null,
        };
      }
      if (name === "resolve_mobile_attestation_policy") {
        return { data: [], error: null };
      }
      if (name === "register_user_device_v1") {
        return { data: [{ device_id: DEVICE_ID, created: false }], error: null };
      }
      return { data: null, error: null };
    });

    const view = renderNativeShell(rpc, { deviceId: DEVICE_ID, outbox });

    await waitFor(() => {
      expect(deviceRegistrationPayloads(rpc).map((p) => p.push_token)).toEqual([
        "ExponentPushToken[syn-token-v1]",
      ]);
      expect(outbox.enqueued).toHaveLength(1);
      expect(capturedPushTokenListener).not.toBeNull();
    });

    const rotatedDeviceToken = { type: "android", data: "syn-native-fcm-v2" };
    mockGetExpoPushTokenAsync.mockResolvedValue({ data: "ExponentPushToken[syn-token-v2]" });

    await act(async () => {
      capturedPushTokenListener?.(rotatedDeviceToken);
    });

    await waitFor(() => {
      expect(deviceRegistrationPayloads(rpc).map((p) => p.push_token)).toEqual([
        "ExponentPushToken[syn-token-v1]",
        "ExponentPushToken[syn-token-v2]",
      ]);
      expect(outbox.enqueued).toHaveLength(2);
    });
    expect(mockGetExpoPushTokenAsync).toHaveBeenLastCalledWith({
      projectId: PROJECT_ID,
      devicePushToken: rotatedDeviceToken,
    });

    // A repeat notification with the same Expo push token must not re-register redundantly.
    const countBeforeRepeat = deviceRegistrationPayloads(rpc).length;
    await act(async () => {
      capturedPushTokenListener?.({ type: "android", data: "syn-native-fcm-v2-same" });
    });
    await waitFor(() => {
      expect(mockGetExpoPushTokenAsync).toHaveBeenCalledTimes(3);
    });
    expect(deviceRegistrationPayloads(rpc)).toHaveLength(countBeforeRepeat);
    expect(outbox.enqueued).toHaveLength(2);
    expect(mockLogDebugFailure).not.toHaveBeenCalled();

    view.unmount();
    expect(mockPushSubscriptionRemove).toHaveBeenCalledTimes(1);
  });

  test("4b. later token update after transient failure: logs once without spinning and retries on reconnect", async () => {
    storageMap.set(MOBILE_V2_DEVICE_ID_STORAGE_KEY, DEVICE_ID);
    mockGetPermissionsAsync.mockResolvedValue({ granted: true, status: "granted" });
    mockGetExpoPushTokenAsync.mockResolvedValue({ data: "ExponentPushToken[syn-token-retry-1]" });

    let failFirstSync = true;
    const rpc = jest.fn(async (name: string) => {
      if (name === "resolve_mobile_push_policy") {
        return { data: [{ value: { enabled: true, provider: "expo" } }], error: null };
      }
      if (name === "resolve_mobile_attestation_policy") {
        return { data: [], error: null };
      }
      if (name === "register_user_device_v1") {
        if (failFirstSync) {
          failFirstSync = false;
          return { data: null, error: { message: "Temporary push sync refusal" } };
        }
        return { data: [{ device_id: DEVICE_ID, created: false }], error: null };
      }
      return { data: null, error: null };
    });

    const view = renderNativeShell(rpc, { deviceId: DEVICE_ID });

    await waitFor(() => {
      expect(mockLogDebugFailure).toHaveBeenCalledWith(
        "failed to sync push token",
        expect.objectContaining({ message: "Temporary push sync refusal" }),
      );
    });
    expect(deviceRegistrationPayloads(rpc)).toHaveLength(1);
    expect(mockRegistrationSnapshot.mock.lastCall?.[0]).toMatchObject({
      deviceId: DEVICE_ID,
      driverShift: expect.objectContaining({ deviceRegistrationFailed: false }),
    });

    // Offline -> online resets failure state and retries syncing the token cleanly.
    await act(async () => {
      capturedNetworkListener?.({ isConnected: false, isInternetReachable: false });
    });
    await act(async () => {
      capturedNetworkListener?.({ isConnected: true, isInternetReachable: true });
    });

    await waitFor(() => {
      expect(deviceRegistrationPayloads(rpc).map((p) => p.push_token)).toEqual([
        "ExponentPushToken[syn-token-retry-1]",
        "ExponentPushToken[syn-token-retry-1]",
      ]);
    });
    view.unmount();
  });
});
