import * as fs from "node:fs";
import * as path from "node:path";

describe("FieldOps shared-phone cleanup (push token clear, temp camera photo deletion, diagnostics clear)", () => {
  afterEach(() => {
    jest.dontMock("react-native");
    jest.dontMock("expo-file-system");
    jest.dontMock("../../../apps/fieldops/src/mobile-background-location");
    jest.dontMock("../../../apps/fieldops/src/mobile-crash-reporting");
    jest.dontMock("../../../apps/fieldops/src/mobile-debug");
    jest.dontMock("../../../apps/fieldops/src/mobile-telemetry");
    jest.resetModules();
    jest.restoreAllMocks();
  });

  test("clearOrQueuePushTokenOnSignOut clears server push token online, queues when offline, and flushes on reconnect", async () => {
    jest.resetModules();
    jest.doMock("react-native", () => ({ Platform: { OS: "android" } }));
    jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({ stopBackgroundLocationTracking: jest.fn() }));
    jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({ setMobileCrashReportingUser: jest.fn() }));
    jest.doMock("../../../apps/fieldops/src/mobile-debug", () => ({ logDebugFailure: jest.fn() }));
    jest.doMock("../../../apps/fieldops/src/mobile-telemetry", () => ({ clearMobileTelemetryEvents: jest.fn() }));

    const signOutMod = require("../../../apps/fieldops/src/mobile-sign-out");
    const values = new Map<string, string>([
      [signOutMod.STORAGE_KEYS.deviceId, "11111111-1111-4111-8111-111111111111"],
    ]);
    const storage = {
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => { values.set(key, value); },
      removeItem: async (key: string) => { values.delete(key); },
    };

    await signOutMod.rememberStoredPushToken(storage, "ExponentPushToken[synthetic-token-a]");
    expect(values.get(signOutMod.STORAGE_KEYS.pushToken)).toBe("ExponentPushToken[synthetic-token-a]");

    // Online sign-out clears on server immediately and does not leave a pending retry entry.
    const onlineRpc = jest.fn(async () => ({ data: 1, error: null }));
    const onlineRes = await signOutMod.clearOrQueuePushTokenOnSignOut(storage, onlineRpc);
    expect(onlineRes).toEqual({ status: "cleared" });
    expect(onlineRpc).toHaveBeenCalledWith("clear_user_device_push_token_v1", {
      p_device_id: "11111111-1111-4111-8111-111111111111",
      p_push_token: "ExponentPushToken[synthetic-token-a]",
    });
    expect(values.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY)).toBe(false);

    // Offline sign-out queues pending clear, survives clearStoredDeviceState, and flushes on reconnect.
    const offlineRpc = jest.fn(async () => ({ data: null, error: new Error("offline") }));
    const offlineRes = await signOutMod.clearOrQueuePushTokenOnSignOut(storage, offlineRpc);
    expect(offlineRes).toEqual({ status: "queued" });
    await signOutMod.clearStoredDeviceState(storage);
    expect(values.has(signOutMod.STORAGE_KEYS.deviceId)).toBe(false);
    expect(values.has(signOutMod.STORAGE_KEYS.pushToken)).toBe(false);
    expect(values.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY)).toBe(true);

    const reconnectRpc = jest.fn(async () => ({ data: 1, error: null }));
    await expect(signOutMod.flushPendingPushTokenClear(storage, reconnectRpc)).resolves.toBe(true);
    expect(reconnectRpc).toHaveBeenCalledWith("clear_user_device_push_token_v1", {
      p_device_id: "11111111-1111-4111-8111-111111111111",
      p_push_token: "ExponentPushToken[synthetic-token-a]",
    });
    expect(values.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY)).toBe(false);
  });

  test("runFieldOpsLocalSignOut runs clearServerPushToken before signOutLocal and still signs out if offline", async () => {
    const stopBackgroundLocationTracking = jest.fn(async () => undefined);
    jest.resetModules();
    jest.doMock("react-native", () => ({ Platform: { OS: "ios" } }));
    jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({ stopBackgroundLocationTracking }));
    jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({ setMobileCrashReportingUser: jest.fn() }));
    jest.doMock("../../../apps/fieldops/src/mobile-debug", () => ({ logDebugFailure: jest.fn() }));
    jest.doMock("../../../apps/fieldops/src/mobile-telemetry", () => ({ clearMobileTelemetryEvents: jest.fn() }));

    const { runFieldOpsLocalSignOut } = require("../../../apps/fieldops/src/mobile-sign-out");
    const order: string[] = [];

    const signedOut = await runFieldOpsLocalSignOut({
      clearServerPushToken: async () => {
        order.push("clearPushToken");
      },
      clearLocalData: async () => {
        order.push("clearLocalData");
      },
      signOutLocal: async () => {
        order.push("signOutLocal");
        return { error: null };
      },
      clearStoredState: async () => {
        order.push("clearStoredState");
      },
      clearQueryCache: () => {
        order.push("clearQueryCache");
      },
    });

    expect(signedOut).toBe(true);
    expect(order.indexOf("clearPushToken")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("clearPushToken")).toBeLessThan(order.indexOf("signOutLocal"));
    expect(stopBackgroundLocationTracking).toHaveBeenCalledTimes(1);
  });

  test("deleteTemporaryCameraPhoto deletes file:// URIs via expo-file-system and ignores non-file URIs", async () => {
    const deleted: string[] = [];
    class FakeFile {
      exists = true;
      constructor(private readonly uri: string) {}
      delete() {
        deleted.push(this.uri);
      }
    }
    jest.resetModules();
    jest.doMock("expo-file-system", () => ({ File: FakeFile }));

    const { deleteTemporaryCameraPhoto } = require("../../../apps/fieldops/src/mobile-camera-cleanup");

    await expect(deleteTemporaryCameraPhoto({ uri: "file:///var/mobile/Caches/Camera/photo-1.jpg", base64: "abc" })).resolves.toBe(true);
    await expect(deleteTemporaryCameraPhoto({ uri: "https://example.invalid/photo.jpg" })).resolves.toBe(false);
    await expect(deleteTemporaryCameraPhoto({ uri: "" })).resolves.toBe(false);
    await expect(deleteTemporaryCameraPhoto(null)).resolves.toBe(false);
    expect(deleted).toEqual(["file:///var/mobile/Caches/Camera/photo-1.jpg"]);
  });

  test("every non-#2784 takePictureAsync caller cleans up the temporary camera photo and DiagnosticsScreen onClearLocal uses runFieldOpsLocalSignOut", () => {
    const repoRoot = path.resolve(__dirname, "../../..");
    const callers = [
      "apps/fieldops/App.tsx",
      "apps/fieldops/src/mobile-v2-cash-drop-screen.tsx",
      "apps/fieldops/src/mobile-v2-cleaning-screen.tsx",
      "apps/fieldops/src/mobile-v2-incident-camera.tsx",
      "apps/fieldops/src/mobile-v2-kyc-docs-screen.tsx",
      "apps/fieldops/src/mobile-v2-kyc-vehicle-photos-screen.tsx",
      "apps/fieldops/src/mobile-v2-kyc-vehicle-screen.tsx",
      "apps/fieldops/src/mobile-v2-sheet-damage-hold.tsx",
    ];
    for (const relPath of callers) {
      const source = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
      expect(source).toContain("deleteTemporaryCameraPhoto");
    }

    const appSource = fs.readFileSync(path.join(repoRoot, "apps/fieldops/App.tsx"), "utf8");
    const onClearLocalBlock = appSource.slice(
      appSource.indexOf("onClearLocal={async () => {"),
      appSource.indexOf("onRetryDeviceRegistration="),
    );
    expect(onClearLocalBlock).toContain("runFieldOpsLocalSignOut(");
    expect(onClearLocalBlock).toContain("clearOrQueuePushTokenOnSignOut");

    // Mounted V2 shell stores push tokens, flushes pending clear before registration, and passes rpc on sign-out.
    const v2Source = fs.readFileSync(path.join(repoRoot, "apps/fieldops/src/mobile-v2-preview-screen.tsx"), "utf8");
    const registerStart = v2Source.indexOf("const normalizedPushToken = normalizePushToken(input.pushToken);");
    const registerBlock = v2Source.slice(
      registerStart,
      v2Source.indexOf("if (error !== null && error !== undefined) throw error;", registerStart),
    );
    expect(registerBlock).toContain("rememberStoredPushToken");
    expect(registerBlock).toContain("flushPendingPushTokenClear");
    expect(registerBlock.indexOf("flushPendingPushTokenClear")).toBeLessThan(
      registerBlock.indexOf('"register_user_device_v1"'),
    );

    const v2SignOutBlock = v2Source.slice(
      v2Source.indexOf("await signOutMobileV2({"),
      v2Source.indexOf("await signOutMobileV2({") + 450,
    );
    expect(v2SignOutBlock).toContain("rpc:");
  });

  test("signOutMobileV2 clears push token via rpc online and queues for reconnect flush when offline", async () => {
    jest.resetModules();
    jest.doMock("react-native", () => ({ Platform: { OS: "android" } }));
    jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({ stopBackgroundLocationTracking: jest.fn() }));
    jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({ setMobileCrashReportingUser: jest.fn() }));
    jest.doMock("../../../apps/fieldops/src/mobile-debug", () => ({ logDebugFailure: jest.fn() }));
    jest.doMock("../../../apps/fieldops/src/mobile-telemetry", () => ({ clearMobileTelemetryEvents: jest.fn() }));

    const signOutMod = require("../../../apps/fieldops/src/mobile-sign-out");
    const { signOutMobileV2 } = require("../../../apps/fieldops/src/mobile-v2-sign-out");

    const values = new Map<string, string>([
      [signOutMod.STORAGE_KEYS.deviceId, "22222222-2222-4222-8222-222222222222"],
    ]);
    const storage = {
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => { values.set(key, value); },
      removeItem: async (key: string) => { values.delete(key); },
    };
    const stores = {
      outboxStore: { clear: jest.fn(async () => 0), list: jest.fn(async () => []), remove: jest.fn(async () => undefined) },
      cacheStore: { clear: jest.fn(async () => 0) },
      appQueryClient: { clear: jest.fn() },
    };
    const shellQueryClient = { clear: jest.fn() };
    const auth = { signOut: jest.fn(async () => ({ error: null })) };

    // Online V2 sign-out calls clear_user_device_push_token_v1 directly.
    await signOutMod.rememberStoredPushToken(storage, "ExponentPushToken[v2-token]");
    const onlineRpc = jest.fn(async () => ({ error: null }));
    await signOutMobileV2({ auth, rpc: onlineRpc, stores, storage, shellQueryClient });
    expect(onlineRpc).toHaveBeenCalledWith("clear_user_device_push_token_v1", {
      p_device_id: "22222222-2222-4222-8222-222222222222",
      p_push_token: "ExponentPushToken[v2-token]",
    });
    expect(values.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY)).toBe(false);

    // Offline V2 sign-out queues pending clear, then reconnect flushes it.
    values.set(signOutMod.STORAGE_KEYS.deviceId, "22222222-2222-4222-8222-222222222222");
    await signOutMod.rememberStoredPushToken(storage, "ExponentPushToken[v2-token]");
    const offlineRpc = jest.fn(async () => ({ error: new Error("offline") }));
    await signOutMobileV2({ auth, rpc: offlineRpc, stores, storage, shellQueryClient });
    expect(values.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY)).toBe(true);

    const reconnectRpc = jest.fn(async () => ({ error: null }));
    await expect(signOutMod.flushPendingPushTokenClear(storage, reconnectRpc)).resolves.toBe(true);
    expect(reconnectRpc).toHaveBeenCalledWith("clear_user_device_push_token_v1", {
      p_device_id: "22222222-2222-4222-8222-222222222222",
      p_push_token: "ExponentPushToken[v2-token]",
    });
    expect(values.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY)).toBe(false);
  });
});
