import {
  buildChannelUrl,
  buildNavigationUrl,
} from "../../../apps/fieldops/src/mobile-shell-surface-helpers";
import { MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY } from "../../../apps/fieldops/src/mobile-v2-driver-shift";
import { createMemorySqlite } from "./sqlite-memory-db";

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe("FieldOps storage, session revocation, and external URL hardening", () => {
  afterEach(() => {
    jest.dontMock("react-native");
    jest.dontMock("expo-secure-store");
    jest.dontMock("expo-sqlite");
    jest.dontMock("@supabase/supabase-js");
    jest.dontMock("../../../apps/fieldops/src/mobile-background-location");
    jest.dontMock("../../../apps/fieldops/src/mobile-crash-reporting");
    jest.dontMock("../../../apps/fieldops/src/mobile-debug");
    jest.dontMock("../../../apps/fieldops/src/mobile-telemetry");
    jest.resetModules();
    jest.restoreAllMocks();
  });

  test("native SecureStore writes set AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY and migrate legacy iOS entries without losing tokens", async () => {
    // Model real iOS SecureStoreModule.swift: SecItemUpdate keeps the original kSecAttrAccessible
    // unless the key is deleted and re-added.
    const keychain = new Map<string, { value: string; accessible: number }>();
    const WHEN_UNLOCKED = 6;
    const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY = 2;
    keychain.set("sb-synthetic-auth-token", {
      value: JSON.stringify({ access_token: "existing-ios-token" }),
      accessible: WHEN_UNLOCKED,
    });

    const secureStore = {
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
      getItemAsync: jest.fn(async (key: string) => keychain.get(key)?.value ?? null),
      setItemAsync: jest.fn(async (key: string, value: string, options?: { keychainAccessible?: number }) => {
        const existing = keychain.get(key);
        if (existing) {
          keychain.set(key, { value, accessible: existing.accessible });
        } else {
          keychain.set(key, { value, accessible: options?.keychainAccessible ?? WHEN_UNLOCKED });
        }
      }),
      deleteItemAsync: jest.fn(async (key: string) => {
        keychain.delete(key);
      }),
    };
    jest.resetModules();
    jest.doMock("react-native", () => ({ Platform: { OS: "ios" } }));
    jest.doMock("expo-secure-store", () => secureStore);

    const { createFieldOpsStorage } = require("../../../apps/fieldops/src/mobile-storage");
    const storage = createFieldOpsStorage();

    // Reading an existing iOS token returns it (no sign-out) AND migrates accessibility in place.
    const readValue = await storage.getItem("sb-synthetic-auth-token");
    expect(readValue).toBe(JSON.stringify({ access_token: "existing-ios-token" }));
    expect(keychain.get("sb-synthetic-auth-token")).toEqual({
      value: JSON.stringify({ access_token: "existing-ios-token" }),
      accessible: AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    });
    expect(keychain.has("sb-synthetic-auth-token.kcmig")).toBe(false);

    // Subsequent write updates directly without re-running delete+add migration.
    const deleteCallsAfterMigration = secureStore.deleteItemAsync.mock.calls.length;
    await storage.setItem("sb-synthetic-auth-token", JSON.stringify({ access_token: "refreshed-token" }));
    expect(keychain.get("sb-synthetic-auth-token")).toEqual({
      value: JSON.stringify({ access_token: "refreshed-token" }),
      accessible: AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    });
    expect(secureStore.deleteItemAsync.mock.calls.length).toBe(deleteCallsAfterMigration);
  });

  test("readSecureItem recovers an interrupted iOS migration and concurrent app/background writes never overwrite a newer token", async () => {
    const keychain = new Map<string, string>([
      ["sb-startup-token.kcmig", JSON.stringify({ user: { id: "driver-a" } })],
      ["sb-concurrent-token", "old-token"],
      ["sb-readonly-token", JSON.stringify({ access_token: "kept-token" })],
    ]);

    let releaseMigrationStage!: () => void;
    const holdMigrationStage = new Promise<void>((resolve) => {
      releaseMigrationStage = resolve;
    });
    let stageEntered!: () => void;
    const migrationStageEntered = new Promise<void>((resolve) => {
      stageEntered = resolve;
    });
    let firstConcurrentStage = true;

    const secureStore = {
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 2,
      getItemAsync: jest.fn(async (key: string) => keychain.get(key) ?? null),
      setItemAsync: jest.fn(async (key: string, value: string) => {
        if (key === "sb-readonly-token.kcmig") throw new Error("temporary keychain busy");
        if (firstConcurrentStage && key === "sb-concurrent-token.kcmig") {
          firstConcurrentStage = false;
          stageEntered();
          await holdMigrationStage;
        }
        keychain.set(key, value);
      }),
      deleteItemAsync: jest.fn(async (key: string) => {
        keychain.delete(key);
      }),
    };
    jest.resetModules();
    jest.doMock("react-native", () => ({ Platform: { OS: "ios" } }));
    jest.doMock("expo-secure-store", () => secureStore);

    const { createFieldOpsStorage, readSecureItem } = require("../../../apps/fieldops/src/mobile-storage");

    // Start-up readSecureItem recovers the staged token if a prior migration was interrupted.
    await expect(readSecureItem("sb-startup-token")).resolves.toBe(
      JSON.stringify({ user: { id: "driver-a" } }),
    );
    expect(keychain.get("sb-startup-token")).toBe(JSON.stringify({ user: { id: "driver-a" } }));
    expect(keychain.has("sb-startup-token.kcmig")).toBe(false);

    // Concurrent background refresh during app read migration must keep the refreshed token.
    const appStorage = createFieldOpsStorage();
    const bgStorage = createFieldOpsStorage();
    const reading = appStorage.getItem("sb-concurrent-token");
    await migrationStageEntered;
    await bgStorage.setItem("sb-concurrent-token", "new-token");
    releaseMigrationStage();
    await reading;
    expect(keychain.get("sb-concurrent-token")).toBe("new-token");

    // Failed staging never drops an existing readable token.
    await expect(appStorage.getItem("sb-readonly-token")).resolves.toBe(
      JSON.stringify({ access_token: "kept-token" }),
    );
    expect(keychain.get("sb-readonly-token")).toBe(JSON.stringify({ access_token: "kept-token" }));
  });

  test("SQLite offline stores enable secure_delete and truncate WAL after clearing rows", async () => {
    const memory = createMemorySqlite();
    const execCalls: string[] = [];
    const baseOpen = memory.expoSqlite().openDatabaseAsync;
    jest.resetModules();
    jest.doMock("expo-sqlite", () => ({
      openDatabaseAsync: async () => {
        const adapter = await baseOpen();
        return {
          ...adapter,
          execAsync: async (sql: string) => {
            execCalls.push(sql);
            return adapter.execAsync(sql);
          },
        };
      },
    }));

    try {
      const { createSqliteKeyValueStore, createSqliteOutboxStore } =
        require("../../../packages/mobile-core/src/sqlite") as typeof import("../../../packages/mobile-core/src/sqlite");
      const owner = { userId: "driver-a", organizationId: "org-1" };
      const outbox = createSqliteOutboxStore({ owner });
      const kv = createSqliteKeyValueStore({ owner });
      await outbox.init();
      await kv.init();

      const pragmaRow = memory.db.prepare("PRAGMA secure_delete").get() as { secure_delete?: number };
      expect(pragmaRow.secure_delete).toBe(1);

      await outbox.enqueue({ id: "entry-1", rpc: "submit_fieldops_proof_v1", args: { p_stop_id: "s-1" } });
      await kv.set("pending-evidence:v1:test", { version: 1, records: [{ id: "photo-1" }] });

      expect(await outbox.clear()).toBe(1);
      expect(await kv.clear()).toBe(1);
      expect(execCalls.filter((sql) => /PRAGMA\s+wal_checkpoint\s*\(\s*TRUNCATE\s*\)/i.test(sql)).length).toBeGreaterThanOrEqual(2);
    } finally {
      memory.db.close();
      jest.dontMock("expo-sqlite");
    }
  });

  test("clearStoredDeviceState removes offline owner and active shift session keys alongside device keys", async () => {
    jest.resetModules();
    jest.doMock("react-native", () => ({ Platform: { OS: "android" } }));
    jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({ stopBackgroundLocationTracking: jest.fn() }));
    jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({ setMobileCrashReportingUser: jest.fn() }));
    jest.doMock("../../../apps/fieldops/src/mobile-debug", () => ({ logDebugFailure: jest.fn() }));
    jest.doMock("../../../apps/fieldops/src/mobile-telemetry", () => ({ clearMobileTelemetryEvents: jest.fn() }));
    const { clearStoredDeviceState } = require("../../../apps/fieldops/src/mobile-sign-out");

    const removed: string[] = [];
    const storage = {
      getItem: async () => null,
      setItem: async () => undefined,
      removeItem: async (key: string) => {
        removed.push(key);
      },
    };

    await clearStoredDeviceState(storage);

    expect(removed).toEqual(
      expect.arrayContaining([
        "fieldops_device_id_v1",
        "fieldops_device_install_id_v1",
        "fieldops_attestation_key_id_v1",
        "fieldops_offline_owner_v1",
        MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY,
      ]),
    );
  });

  test("PT401 during one-row and two-row sync requeues deliveries and preserves dead rows, local evidence, and concurrent enqueues atomically", async () => {
    const memory = createMemorySqlite();
    const stopBackgroundLocationTracking = jest.fn(async () => undefined);
    const setMobileCrashReportingUser = jest.fn();
    const clearMobileTelemetryEvents = jest.fn(async () => undefined);

    jest.resetModules();
    jest.doMock("react-native", () => ({ Platform: { OS: "android" } }));
    jest.doMock("expo-sqlite", memory.expoSqlite);
    jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({ stopBackgroundLocationTracking }));
    jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({ setMobileCrashReportingUser }));
    jest.doMock("../../../apps/fieldops/src/mobile-debug", () => ({ logDebugFailure: jest.fn() }));
    jest.doMock("../../../apps/fieldops/src/mobile-telemetry", () => ({ clearMobileTelemetryEvents }));

    try {
      const { createSqliteKeyValueStore, createSqliteOutboxStore } =
        require("../../../packages/mobile-core/src/sqlite") as typeof import("../../../packages/mobile-core/src/sqlite");
      const { createOutbox } =
        require("../../../packages/mobile-core/src/outbox") as typeof import("../../../packages/mobile-core/src/outbox");
      const { runFieldOpsRevokedSessionCleanup } = require("../../../apps/fieldops/src/mobile-sign-out");

      const driverA = { userId: "driver-a", organizationId: "org-1" };
      const driverB = { userId: "driver-b", organizationId: "org-1" };
      const outboxStoreA = createSqliteOutboxStore({ owner: driverA });
      const cacheStoreA = createSqliteKeyValueStore({ owner: driverA });
      const outboxStoreB = createSqliteOutboxStore({ owner: driverB });
      const cacheStoreB = createSqliteKeyValueStore({ owner: driverB });
      await outboxStoreA.init();
      await cacheStoreA.init();

      const storage = {
        getItem: async () => null,
        setItem: async () => undefined,
        removeItem: async () => undefined,
      };
      const clearQueryCache = jest.fn();
      const runCleanup = () =>
        runFieldOpsRevokedSessionCleanup({
          hasOfflineScope: true,
          outboxStore: outboxStoreA,
          cacheStore: cacheStoreA,
          storage,
          clearQueryCache,
        });

      // 1. PT401 during sync puts rows back to `queued` (not `dead`), and cleanup preserves them.
      const outboxA = createOutbox(outboxStoreA);
      await outboxA.enqueue({ id: "delivery-1", rpc: "submit_fieldops_proof_v1", args: { p_stop_id: "s-1" } });
      await outboxA.enqueue({ id: "delivery-2", rpc: "submit_fieldops_proof_v1", args: { p_stop_id: "s-2" } });
      await outboxA.sync(
        async () => {
          throw Object.assign(new Error("Auth session revoked"), { code: "PT401" });
        },
        { shouldRetry: () => false },
      );
      const afterPt401Sync = await outboxStoreA.list();
      expect(afterPt401Sync).toHaveLength(2);
      expect(afterPt401Sync.every((row) => row.status === "queued")).toBe(true);
      await expect(runCleanup()).resolves.toEqual({ preservedUnsyncedWork: true });
      expect(await outboxStoreA.list()).toHaveLength(2);

      // 2. Existing `dead` ("Needs review") delivery survives PT401 cleanup, still hidden from Driver B.
      await outboxStoreA.remove("delivery-2");
      await outboxStoreA.update("delivery-1", { status: "dead", updated_at: "2026-12-28T00:00:00.000Z" });
      await expect(runCleanup()).resolves.toEqual({ preservedUnsyncedWork: true });
      expect(await outboxStoreA.list()).toMatchObject([{ id: "delivery-1", status: "dead" }]);
      expect(await outboxStoreB.list()).toEqual([]);

      // 3. Staged local evidence without an accepted receipt survives even when outbox is empty.
      await outboxStoreA.remove("delivery-1");
      for (const [key, value] of [
        ["pending-evidence:v1:stop-1", { version: 1, records: [{ id: "photo-1" }] }],
        ["fieldops:completion-readback:q-1", { version: 1, queueId: "q-1" }],
        ["fieldops:return-scan:v1:[\"driver-a\",\"org-1\"]", { version: 2, scans: [{ queueId: "r-1", barcode: "BC1" }] }],
        ["fieldops:incident-readback:v1:[\"driver-a\",\"org-1\"]", { version: 1, records: [{ version: 1, queueId: "i-1" }] }],
      ] as const) {
        await cacheStoreA.set(key, value);
        await expect(runCleanup()).resolves.toEqual({ preservedUnsyncedWork: true });
        expect(await cacheStoreA.get(key)).toEqual(value);
        expect(await cacheStoreB.get(key)).toBeNull();
        await cacheStoreA.remove(key);
      }

      // 4. Concurrent enqueue racing with atomic clearIfSynced never loses the newly queued delivery.
      await cacheStoreA.set("route-cache:v1", { stops: [] });
      await Promise.all([
        runCleanup(),
        outboxA.enqueue({ id: "delivery-concurrent", rpc: "submit_fieldops_proof_v1", args: { p_stop_id: "s-3" } }),
      ]);
      expect(await outboxStoreA.list()).toMatchObject([{ id: "delivery-concurrent", status: "queued" }]);

      // 5. Once only `succeeded` rows and accepted receipts remain, SQLite is wiped cleanly.
      await outboxStoreA.update("delivery-concurrent", { status: "succeeded", updated_at: "2026-12-28T00:05:00.000Z" });
      await cacheStoreA.set("fieldops:completion-readback:q-ok", {
        version: 1,
        queueId: "q-ok",
        accepted: { taskId: "t-1", taskEventId: "e-1", status: "completed", reason: null },
      });
      await cacheStoreA.set("route-cache:v1", { stops: [] });
      await expect(runCleanup()).resolves.toEqual({ preservedUnsyncedWork: false });
      expect(await outboxStoreA.list()).toEqual([]);
      expect(await cacheStoreA.get("route-cache:v1")).toBeNull();
      expect(stopBackgroundLocationTracking).toHaveBeenCalled();
      expect(setMobileCrashReportingUser).toHaveBeenCalledWith(null);
      expect(clearMobileTelemetryEvents).toHaveBeenCalled();
      expect(clearQueryCache).toHaveBeenCalled();
    } finally {
      memory.db.close();
      jest.dontMock("expo-sqlite");
    }
  });

  test("createMobileClient invokes onSessionRevoked once before local sign-out on PT401 and ignores temporary/misread 401s", async () => {
    const events: string[] = [];
    let resolveSignOut!: () => void;
    const signOutDone = new Promise<void>((resolve) => {
      resolveSignOut = resolve;
    });
    const signOut = jest.fn(async () => {
      events.push("signOut");
      resolveSignOut();
      return { error: null };
    });
    const getSession = jest.fn(async () => ({
      data: { session: { access_token: "revoked-token" } },
    }));
    let capturedFetch: ((input: string, init?: RequestInit) => Promise<Response>) | null = null;

    jest.resetModules();
    jest.doMock("@supabase/supabase-js", () => ({
      createClient: (_url: string, _key: string, options: { global?: { fetch?: typeof capturedFetch } }) => {
        capturedFetch = options?.global?.fetch ?? null;
        return { auth: { getSession, signOut } };
      },
    }));

    const responses: Response[] = [
      new Response(JSON.stringify({ code: "PGRST301" }), { status: 401, headers: { "content-type": "application/json" } }),
      new Response("<html>401 Unauthorized</html>", { status: 401, headers: { "content-type": "text/html" } }),
      new Response(JSON.stringify({ code: "PT401" }), { status: 401, headers: { "content-type": "application/json" } }),
      new Response(JSON.stringify({ code: "PT401" }), { status: 401, headers: { "content-type": "application/json" } }),
      new Response(JSON.stringify({ code: "PT401" }), { status: 401, headers: { "content-type": "application/json" } }),
      new Response(JSON.stringify({ code: "PT401" }), { status: 401, headers: { "content-type": "application/json" } }),
    ];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => responses.shift()!) as unknown as typeof fetch;

    try {
      const { createMobileClient } = require("../../../packages/auth/src/mobile");
      const onSessionRevoked = jest.fn(async () => {
        events.push("onSessionRevoked");
      });
      createMobileClient({
        supabaseUrl: "https://synthetic.supabase.co",
        supabaseAnonKey: "synthetic-anon-key",
        storage: {
          getItem: async () => null,
          setItem: async () => undefined,
          removeItem: async () => undefined,
        },
        onSessionRevoked,
      });

      expect(capturedFetch).not.toBeNull();
      await capturedFetch!("https://synthetic.supabase.co/rest/v1/rpc/ui_me_v1", {
        method: "POST",
        headers: { Authorization: "Bearer revoked-token" },
      });
      await capturedFetch!("https://synthetic.supabase.co/rest/v1/rpc/ui_me_v1", {
        method: "POST",
        headers: { Authorization: "Bearer revoked-token" },
      });
      await capturedFetch!("https://other-host.invalid/rest/v1/rpc/ui_me_v1", {
        method: "POST",
        headers: { Authorization: "Bearer revoked-token" },
      });
      await capturedFetch!("https://synthetic.supabase.co/rest/v1/rpc/ui_me_v1", {
        method: "POST",
        headers: { Authorization: "Bearer older-token" },
      });
      await flushMicrotasks();
      expect(onSessionRevoked).not.toHaveBeenCalled();
      expect(signOut).not.toHaveBeenCalled();

      await Promise.all([
        capturedFetch!("https://synthetic.supabase.co/rest/v1/rpc/ui_me_v1", {
          method: "POST",
          headers: { Authorization: "Bearer revoked-token" },
        }),
        capturedFetch!("https://synthetic.supabase.co/rest/v1/rpc/ui_list_resource_v1", {
          method: "POST",
          headers: { Authorization: "Bearer revoked-token" },
        }),
      ]);
      await signOutDone;
      await flushMicrotasks();

      expect(onSessionRevoked).toHaveBeenCalledTimes(1);
      expect(signOut).toHaveBeenCalledTimes(1);
      expect(signOut).toHaveBeenCalledWith({ scope: "local" });
      expect(events).toEqual(["onSessionRevoked", "signOut"]);
    } finally {
      globalThis.fetch = originalFetch;
      jest.dontMock("@supabase/supabase-js");
    }
  });

  test("openMobileV2Url allows only safe external URL schemes and rejects dangerous schemes", async () => {
    const openURL = jest.fn(async () => undefined);
    const canOpenURL = jest.fn(async () => true);
    jest.resetModules();
    jest.doMock("react-native", () => ({
      Platform: { OS: "android" },
      Linking: { openURL, canOpenURL },
      Share: { share: jest.fn() },
    }));

    const { openMobileV2Url } = require("../../../apps/fieldops/src/mobile-v2-intents");

    for (const blocked of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<script>alert(1)</script>",
      "intent://scan/#Intent;scheme=zxing;end",
      "http://maps.example.invalid/?q=1",
      "https://user:pass@maps.example.invalid/?q=1",
    ]) {
      const result = await openMobileV2Url(blocked);
      expect(result).toEqual({ ok: false, reason: "unsupported" });
    }
    expect(openURL).not.toHaveBeenCalled();

    const okResult = await openMobileV2Url(
      "https://www.google.com/maps/dir/?api=1&destination=24.7136%2C46.6753&travelmode=driving",
    );
    expect(okResult).toEqual({ ok: true });
    expect(openURL).toHaveBeenCalledTimes(1);
  });

  test("buildNavigationUrl uses HTTPS for Apple Maps and buildChannelUrl strips non-dialable characters", () => {
    const appleUrl = buildNavigationUrl({
      provider: "apple_maps",
      platform: "ios",
      latitude: 24.7136,
      longitude: 46.6753,
    });
    expect(appleUrl).toMatch(/^https:\/\/maps\.apple\.com\/\?daddr=/);

    expect(
      buildChannelUrl({
        channel: "call",
        phone: "+966 50 000 0001?body=injected#123",
      }),
    ).toBe("tel:+966500000001");
    expect(
      buildChannelUrl({
        channel: "sms",
        phone: "+966-50-000-0001;postd=999",
        message: "Arrived",
      }),
    ).toBe("sms:+966500000001?body=Arrived");
    expect(buildChannelUrl({ channel: "call", phone: "*#06#" })).toBeNull();
  });
});
