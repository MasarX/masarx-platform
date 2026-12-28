import * as fs from "node:fs";
import * as path from "node:path";

describe("FieldOps shared-phone cleanup (push token clear, temp camera photo deletion, diagnostics clear)", () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.dontMock("react-native");
    jest.dontMock("expo-file-system");
    jest.dontMock("../../../apps/fieldops/src/mobile-background-location");
    jest.dontMock("../../../apps/fieldops/src/mobile-crash-reporting");
    jest.dontMock("../../../apps/fieldops/src/mobile-debug");
    jest.dontMock("../../../apps/fieldops/src/mobile-telemetry");
    jest.resetModules();
    jest.restoreAllMocks();
  });

  function loadSignOutModules() {
    jest.resetModules();
    const stopBackgroundLocationTracking = jest.fn(async () => undefined);
    jest.doMock("react-native", () => ({ Platform: { OS: "android" } }));
    jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({ stopBackgroundLocationTracking }));
    jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({ setMobileCrashReportingUser: jest.fn() }));
    jest.doMock("../../../apps/fieldops/src/mobile-debug", () => ({ logDebugFailure: jest.fn() }));
    jest.doMock("../../../apps/fieldops/src/mobile-telemetry", () => ({ clearMobileTelemetryEvents: jest.fn() }));

    const signOutMod = require("../../../apps/fieldops/src/mobile-sign-out") as typeof import("../../../apps/fieldops/src/mobile-sign-out");
    const v2SignOutMod = require("../../../apps/fieldops/src/mobile-v2-sign-out") as typeof import("../../../apps/fieldops/src/mobile-v2-sign-out");
    return { signOutMod, v2SignOutMod, stopBackgroundLocationTracking };
  }

  function makeStorage(initial: Array<[string, string]> = []) {
    const values = new Map<string, string>(initial);
    const storage = {
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => { values.set(key, value); },
      removeItem: async (key: string) => { values.delete(key); },
    };
    return { values, storage };
  }

  test("clearOrQueuePushTokenOnSignOut clears server push token online, queues when offline, and flushes on reconnect", async () => {
    const { signOutMod } = loadSignOutModules();
    const { values, storage } = makeStorage([
      [signOutMod.STORAGE_KEYS.deviceId, "11111111-1111-4111-8111-111111111111"],
    ]);

    await signOutMod.rememberStoredPushToken(storage, "ExponentPushToken[synthetic-token-a]");
    expect(values.get(signOutMod.STORAGE_KEYS.pushToken)).toBe("ExponentPushToken[synthetic-token-a]");

    // Online sign-out writes queue entry first, clears on server, then removes queue entry on success.
    let queuedWhileRpcInFlight = false;
    const onlineRpc = jest.fn(async () => {
      queuedWhileRpcInFlight = values.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY);
      return { data: 1, error: null };
    });
    const onlineRes = await signOutMod.clearOrQueuePushTokenOnSignOut(storage, onlineRpc);
    expect(queuedWhileRpcInFlight).toBe(true);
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

  test("stalled network (RPC that never resolves) persists queue entry first, times out within 3-5s, and always completes local sign-out", async () => {
    jest.useFakeTimers();
    const { signOutMod, v2SignOutMod } = loadSignOutModules();
    expect(signOutMod.DEFAULT_PUSH_TOKEN_CLEAR_TIMEOUT_MS).toBeGreaterThanOrEqual(3_000);
    expect(signOutMod.DEFAULT_PUSH_TOKEN_CLEAR_TIMEOUT_MS).toBeLessThanOrEqual(5_000);

    const { values, storage } = makeStorage([
      [signOutMod.STORAGE_KEYS.deviceId, "33333333-3333-4333-8333-333333333333"],
    ]);
    await signOutMod.rememberStoredPushToken(storage, "ExponentPushToken[stalled-token]");

    const stores = {
      outboxStore: { clear: jest.fn(async () => 0), list: jest.fn(async () => []), remove: jest.fn(async () => undefined) },
      cacheStore: { clear: jest.fn(async () => 0) },
      appQueryClient: { clear: jest.fn() },
    };
    const shellQueryClient = { clear: jest.fn() };
    const auth = { signOut: jest.fn(async () => ({ error: null })) };

    let markRpcStarted!: () => void;
    const rpcStartedPromise = new Promise<void>((resolve) => {
      markRpcStarted = resolve;
    });
    let queuePresentWhenRpcStarted = false;
    const hangingRpc = jest.fn(() => {
      queuePresentWhenRpcStarted = values.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY);
      markRpcStarted();
      return new Promise<never>(() => {
        // Intentionally never resolves (weak coverage / stalled socket).
      });
    });

    const signOutPromise = v2SignOutMod.signOutMobileV2({
      auth,
      rpc: hangingRpc,
      stores,
      storage,
      shellQueryClient,
    });

    // Wait deterministically until the RPC has been invoked; the queue entry must already be persisted.
    await rpcStartedPromise;
    expect(queuePresentWhenRpcStarted).toBe(true);
    expect(auth.signOut).not.toHaveBeenCalled();

    // Advance past the bounded timeout: sign-out must complete and leave the entry queued.
    await jest.advanceTimersByTimeAsync(signOutMod.DEFAULT_PUSH_TOKEN_CLEAR_TIMEOUT_MS + 50);
    await expect(signOutPromise).resolves.toBeUndefined();

    expect(auth.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(values.has(signOutMod.STORAGE_KEYS.deviceId)).toBe(false);
    expect(values.has(signOutMod.STORAGE_KEYS.pushToken)).toBe(false);
    expect(JSON.parse(values.get(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY) ?? "null")).toEqual({
      deviceId: "33333333-3333-4333-8333-333333333333",
      pushToken: "ExponentPushToken[stalled-token]",
    });

    // Stalled reconnect flush also times out within the same limit and preserves the queued entry.
    let markFlushRpcStarted!: () => void;
    const flushRpcStartedPromise = new Promise<void>((resolve) => {
      markFlushRpcStarted = resolve;
    });
    const hangingFlushRpc = jest.fn(() => {
      markFlushRpcStarted();
      return new Promise<never>(() => undefined);
    });
    const flushPromise = signOutMod.flushPendingPushTokenClear(storage, hangingFlushRpc);
    await flushRpcStartedPromise;
    await jest.advanceTimersByTimeAsync(signOutMod.DEFAULT_PUSH_TOKEN_CLEAR_TIMEOUT_MS + 50);
    await expect(flushPromise).resolves.toBe(false);
    expect(values.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY)).toBe(true);
  });

  test("queued clear from Driver A is never lost or paired with Driver B's device id when B registers without a token", async () => {
    const { signOutMod, v2SignOutMod } = loadSignOutModules();
    const { values, storage } = makeStorage([
      [signOutMod.STORAGE_KEYS.deviceId, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
    ]);
    await signOutMod.rememberStoredPushToken(storage, "ExponentPushToken[driver-a-token]");

    const stores = {
      outboxStore: { clear: jest.fn(async () => 0), list: jest.fn(async () => []), remove: jest.fn(async () => undefined) },
      cacheStore: { clear: jest.fn(async () => 0) },
      appQueryClient: { clear: jest.fn() },
    };
    const shellQueryClient = { clear: jest.fn() };
    const auth = { signOut: jest.fn(async () => ({ error: null })) };

    // 1. Driver A signs out offline -> A's (deviceId, pushToken) is queued.
    const offlineRpc = jest.fn(async () => ({ error: new Error("offline") }));
    await v2SignOutMod.signOutMobileV2({ auth, rpc: offlineRpc, stores, storage, shellQueryClient });
    expect(JSON.parse(values.get(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY) ?? "null")).toEqual({
      deviceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      pushToken: "ExponentPushToken[driver-a-token]",
    });

    // 2. Flush fails; Driver B registers WITHOUT a push token and later signs out.
    await expect(signOutMod.flushPendingPushTokenClear(storage, offlineRpc)).resolves.toBe(false);
    values.set(signOutMod.STORAGE_KEYS.deviceId, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    // Note: STORAGE_KEYS.pushToken is NOT set because B did not register a push token.
    await v2SignOutMod.signOutMobileV2({ auth, rpc: offlineRpc, stores, storage, shellQueryClient });

    // A's queued entry must remain intact with A's original deviceId (never mixed with B's deviceId).
    expect(JSON.parse(values.get(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY) ?? "null")).toEqual({
      deviceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      pushToken: "ExponentPushToken[driver-a-token]",
    });

    // 3. On next online session, reconnect flush clears A's exact (deviceId, pushToken) pair.
    const onlineRpc = jest.fn(async () => ({ data: 1, error: null }));
    await expect(signOutMod.flushPendingPushTokenClear(storage, onlineRpc)).resolves.toBe(true);
    expect(onlineRpc).toHaveBeenCalledWith("clear_user_device_push_token_v1", {
      p_device_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      p_push_token: "ExponentPushToken[driver-a-token]",
    });
    expect(values.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY)).toBe(false);
  });

  test("runFieldOpsLocalSignOut runs clearServerPushToken before signOutLocal and still signs out if offline", async () => {
    const { signOutMod, stopBackgroundLocationTracking } = loadSignOutModules();
    const order: string[] = [];

    const signedOut = await signOutMod.runFieldOpsLocalSignOut({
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

  test("every non-#2784 takePictureAsync caller cleans up temp photo and V2 shell flushes before registration & stores token only after server acceptance", () => {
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

    // Mounted V2 shell flushes pending clear BEFORE registration, and persists push token ONLY AFTER server accepts.
    const v2Source = fs.readFileSync(path.join(repoRoot, "apps/fieldops/src/mobile-v2-preview-screen.tsx"), "utf8");
    const registerStart = v2Source.indexOf("const normalizedPushToken = normalizePushToken(input.pushToken);");
    const registerEnd = v2Source.indexOf("return nextDeviceId;", registerStart);
    const registerBlock = v2Source.slice(registerStart, registerEnd);
    const flushIdx = registerBlock.indexOf("flushPendingPushTokenClear");
    const registerRpcIdx = registerBlock.indexOf('"register_user_device_v1"');
    const errorCheckIdx = registerBlock.indexOf("if (error !== null && error !== undefined) throw error;");
    const rememberIdx = registerBlock.indexOf("rememberStoredPushToken");

    expect(flushIdx).toBeGreaterThanOrEqual(0);
    expect(flushIdx).toBeLessThan(registerRpcIdx);
    expect(rememberIdx).toBeGreaterThan(errorCheckIdx);
    // No premature effect storing expoPushToken before registration succeeds.
    expect(v2Source.match(/rememberStoredPushToken\(/g)).toHaveLength(1);

    const v2SignOutBlock = v2Source.slice(
      v2Source.indexOf("await signOutMobileV2({"),
      v2Source.indexOf("await signOutMobileV2({") + 450,
    );
    expect(v2SignOutBlock).toContain("rpc:");
  });

  test("signOutMobileV2 clears push token via rpc online and queues for reconnect flush when offline", async () => {
    const { signOutMod, v2SignOutMod } = loadSignOutModules();
    const { values, storage } = makeStorage([
      [signOutMod.STORAGE_KEYS.deviceId, "22222222-2222-4222-8222-222222222222"],
    ]);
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
    await v2SignOutMod.signOutMobileV2({ auth, rpc: onlineRpc, stores, storage, shellQueryClient });
    expect(onlineRpc).toHaveBeenCalledWith("clear_user_device_push_token_v1", {
      p_device_id: "22222222-2222-4222-8222-222222222222",
      p_push_token: "ExponentPushToken[v2-token]",
    });
    expect(values.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY)).toBe(false);

    // Offline V2 sign-out queues pending clear, then reconnect flushes it.
    values.set(signOutMod.STORAGE_KEYS.deviceId, "22222222-2222-4222-8222-222222222222");
    await signOutMod.rememberStoredPushToken(storage, "ExponentPushToken[v2-token]");
    const offlineRpc = jest.fn(async () => ({ error: new Error("offline") }));
    await v2SignOutMod.signOutMobileV2({ auth, rpc: offlineRpc, stores, storage, shellQueryClient });
    expect(values.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY)).toBe(true);

    const reconnectRpc = jest.fn(async () => ({ error: null }));
    await expect(signOutMod.flushPendingPushTokenClear(storage, reconnectRpc)).resolves.toBe(true);
    expect(reconnectRpc).toHaveBeenCalledWith("clear_user_device_push_token_v1", {
      p_device_id: "22222222-2222-4222-8222-222222222222",
      p_push_token: "ExponentPushToken[v2-token]",
    });
    expect(values.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY)).toBe(false);
  });

  test("PT401 revoked-session cleanup queues push-token clear before clearing device state, both when synced and when unsynced work is kept", async () => {
    const { signOutMod } = loadSignOutModules();

    // Case 1: unsynced deliveries exist -> preservedUnsyncedWork stays true AND push token clear is queued.
    const { values: unsyncedValues, storage: unsyncedStorage } = makeStorage([
      [signOutMod.STORAGE_KEYS.deviceId, "33333333-3333-4333-8333-333333333333"],
      [signOutMod.STORAGE_KEYS.pushToken, "ExponentPushToken[revoked-driver-a]"],
    ]);
    const clearOutbox = jest.fn(async () => 0);
    const clearCache = jest.fn(async () => 0);
    const clearQueryCache = jest.fn();
    const unsyncedOutcome = await signOutMod.runFieldOpsRevokedSessionCleanup({
      hasOfflineScope: true,
      outboxStore: {
        list: jest.fn(async () => []),
        clear: clearOutbox,
        clearIfSynced: jest.fn(async () => ({ preservedUnsyncedWork: true })),
      },
      cacheStore: { clear: clearCache },
      storage: unsyncedStorage,
      clearQueryCache,
    });
    expect(unsyncedOutcome).toEqual({ preservedUnsyncedWork: true });
    expect(clearOutbox).not.toHaveBeenCalled();
    expect(clearCache).not.toHaveBeenCalled();
    expect(clearQueryCache).toHaveBeenCalledTimes(1);
    expect(unsyncedValues.has(signOutMod.STORAGE_KEYS.deviceId)).toBe(false);
    expect(unsyncedValues.has(signOutMod.STORAGE_KEYS.pushToken)).toBe(false);
    expect(JSON.parse(unsyncedValues.get(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY) ?? "null")).toEqual({
      deviceId: "33333333-3333-4333-8333-333333333333",
      pushToken: "ExponentPushToken[revoked-driver-a]",
    });

    // Next driver signing in on the same phone flushes the queued clear for Driver A's exact device+token.
    const driverBRpc = jest.fn(async () => ({ error: null }));
    await expect(signOutMod.flushPendingPushTokenClear(unsyncedStorage, driverBRpc)).resolves.toBe(true);
    expect(driverBRpc).toHaveBeenCalledWith("clear_user_device_push_token_v1", {
      p_device_id: "33333333-3333-4333-8333-333333333333",
      p_push_token: "ExponentPushToken[revoked-driver-a]",
    });
    expect(unsyncedValues.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY)).toBe(false);

    // Case 2: fully synced -> local state cleared AND push token clear queued; deviceId-only (no pushToken) is not queued.
    const { values: noTokenValues, storage: noTokenStorage } = makeStorage([
      [signOutMod.STORAGE_KEYS.deviceId, "44444444-4444-4444-8444-444444444444"],
    ]);
    const syncedOutcome = await signOutMod.runFieldOpsRevokedSessionCleanup({
      hasOfflineScope: true,
      outboxStore: {
        list: jest.fn(async () => []),
        clear: clearOutbox,
        clearIfSynced: jest.fn(async () => ({ preservedUnsyncedWork: false })),
      },
      cacheStore: { clear: clearCache },
      storage: noTokenStorage,
      clearQueryCache,
    });
    expect(syncedOutcome).toEqual({ preservedUnsyncedWork: false });
    expect(noTokenValues.has(signOutMod.STORAGE_KEYS.deviceId)).toBe(false);
    expect(noTokenValues.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY)).toBe(false);
  });

  test("flushPendingPushTokenClear removes only succeeded entries and keeps entries queued concurrently while flush is in flight", async () => {
    const { signOutMod } = loadSignOutModules();
    const { values, storage } = makeStorage([
      [
        signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY,
        JSON.stringify({
          deviceId: "11111111-1111-4111-8111-111111111111",
          pushToken: "ExponentPushToken[entry-1]",
        }),
      ],
    ]);

    let releaseFirstRpc!: () => void;
    const rpc = jest.fn(
      () =>
        new Promise<{ error: null }>((resolve) => {
          releaseFirstRpc = () => resolve({ error: null });
        }),
    );

    const flushPromise = signOutMod.flushPendingPushTokenClear(storage, rpc);
    await Promise.resolve();
    await Promise.resolve();

    // While entry-1's RPC is in flight, a second entry is queued (e.g. concurrent sign-out / PT401).
    await storage.setItem(signOutMod.STORAGE_KEYS.deviceId, "22222222-2222-4222-8222-222222222222");
    await storage.setItem(signOutMod.STORAGE_KEYS.pushToken, "ExponentPushToken[entry-2]");
    await signOutMod.queuePendingPushTokenClear(storage, { requirePushToken: true });

    releaseFirstRpc();
    await expect(flushPromise).resolves.toBe(false);

    // entry-1 was cleared and removed, while entry-2 added during the flush survived intact.
    expect(JSON.parse(values.get(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY) ?? "null")).toEqual({
      deviceId: "22222222-2222-4222-8222-222222222222",
      pushToken: "ExponentPushToken[entry-2]",
    });

    const secondRpc = jest.fn(async () => ({ error: null }));
    await expect(signOutMod.flushPendingPushTokenClear(storage, secondRpc)).resolves.toBe(true);
    expect(secondRpc).toHaveBeenCalledWith("clear_user_device_push_token_v1", {
      p_device_id: "22222222-2222-4222-8222-222222222222",
      p_push_token: "ExponentPushToken[entry-2]",
    });
    expect(values.has(signOutMod.PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY)).toBe(false);
  });
});
