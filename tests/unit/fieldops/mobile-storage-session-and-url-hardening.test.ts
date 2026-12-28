import {
  buildChannelUrl,
  buildNavigationUrl,
} from "../../../apps/fieldops/src/mobile-shell-surface-helpers";
import { MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY } from "../../../apps/fieldops/src/mobile-v2-driver-shift";
import { createMemorySqlite } from "./sqlite-memory-db";

async function flushMicrotasks(turns = 6) {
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

  test("iOS Keychain migration recovers from an interrupted write and never drops a readable token on migration failure", async () => {
    const keychain = new Map<string, string>([
      ["sb-interrupted-token.kcmig", JSON.stringify({ access_token: "recovered-token" })],
      ["sb-readonly-token", JSON.stringify({ access_token: "kept-token" })],
    ]);
    const secureStore = {
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 2,
      getItemAsync: jest.fn(async (key: string) => keychain.get(key) ?? null),
      setItemAsync: jest.fn(async (key: string, value: string) => {
        if (key === "sb-readonly-token.kcmig") throw new Error("temporary keychain busy");
        keychain.set(key, value);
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

    await expect(storage.getItem("sb-interrupted-token")).resolves.toBe(
      JSON.stringify({ access_token: "recovered-token" }),
    );
    expect(keychain.get("sb-interrupted-token")).toBe(JSON.stringify({ access_token: "recovered-token" }));
    expect(keychain.has("sb-interrupted-token.kcmig")).toBe(false);

    await expect(storage.getItem("sb-readonly-token")).resolves.toBe(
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
      await kv.set("pending-evidence:v1:test", { bytes: "synthetic" });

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

  test("runFieldOpsRevokedSessionCleanup preserves unsynced deliveries locked to the driver and wipes SQLite when empty", async () => {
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
      const { runFieldOpsRevokedSessionCleanup } = require("../../../apps/fieldops/src/mobile-sign-out");

      const driverA = { userId: "driver-a", organizationId: "org-1" };
      const driverB = { userId: "driver-b", organizationId: "org-1" };
      const outboxA = createSqliteOutboxStore({ owner: driverA });
      const cacheA = createSqliteKeyValueStore({ owner: driverA });
      const outboxB = createSqliteOutboxStore({ owner: driverB });
      const cacheB = createSqliteKeyValueStore({ owner: driverB });
      await outboxA.init();
      await cacheA.init();

      // Include a failed entry with a future backoff next_attempt_at (which countPending() excludes).
      await outboxA.enqueue({ id: "delivery-1", rpc: "submit_fieldops_proof_v1", args: { p_stop_id: "s-1" } });
      await outboxA.update("delivery-1", {
        status: "failed",
        next_attempt_at: "2099-01-01T00:00:00.000Z",
        updated_at: "2026-12-28T00:00:00.000Z",
      });
      await cacheA.set("pending-evidence:v1:delivery-1", { media: "synthetic" });

      const removedKeys: string[] = [];
      const clearQueryCache = jest.fn();
      const storage = {
        getItem: async () => null,
        setItem: async () => undefined,
        removeItem: async (key: string) => { removedKeys.push(key); },
      };

      const preservedResult = await runFieldOpsRevokedSessionCleanup({
        hasOfflineScope: true,
        outboxStore: outboxA,
        cacheStore: cacheA,
        storage,
        clearQueryCache,
      });

      expect(preservedResult).toEqual({ preservedUnsyncedWork: true });
      // Driver A's unsynced delivery and evidence stay intact until Driver A signs in again.
      expect(await outboxA.list()).toMatchObject([{ id: "delivery-1", status: "failed" }]);
      expect(await cacheA.get("pending-evidence:v1:delivery-1")).toEqual({ media: "synthetic" });
      // Driver B on the same phone cannot see Driver A's preserved data.
      expect(await outboxB.list()).toEqual([]);
      expect(await cacheB.get("pending-evidence:v1:delivery-1")).toBeNull();
      // Ephemeral/device/location/query state is still cleared immediately.
      expect(stopBackgroundLocationTracking).toHaveBeenCalledTimes(1);
      expect(setMobileCrashReportingUser).toHaveBeenCalledWith(null);
      expect(clearMobileTelemetryEvents).toHaveBeenCalledTimes(1);
      expect(clearQueryCache).toHaveBeenCalledTimes(1);
      expect(removedKeys).toEqual(expect.arrayContaining(["fieldops_device_id_v1", "fieldops_offline_owner_v1"]));

      // Once no unsynced deliveries remain (e.g. only dead/succeeded history), SQLite is wiped cleanly.
      await outboxA.update("delivery-1", { status: "succeeded", updated_at: "2026-12-28T00:01:00.000Z" });
      const wipedResult = await runFieldOpsRevokedSessionCleanup({
        hasOfflineScope: true,
        outboxStore: outboxA,
        cacheStore: cacheA,
        storage,
        clearQueryCache,
      });
      expect(wipedResult).toEqual({ preservedUnsyncedWork: false });
      expect(await outboxA.list()).toEqual([]);
      expect(await cacheA.get("pending-evidence:v1:delivery-1")).toBeNull();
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
      // 1. Expired JWT (not PT401)
      new Response(JSON.stringify({ code: "PGRST301" }), { status: 401, headers: { "content-type": "application/json" } }),
      // 2. Transient gateway/HTML 401
      new Response("<html>401 Unauthorized</html>", { status: 401, headers: { "content-type": "text/html" } }),
      // 3. PT401 from an untrusted third-party origin
      new Response(JSON.stringify({ code: "PT401" }), { status: 401, headers: { "content-type": "application/json" } }),
      // 4. PT401 for an older/mismatched bearer token
      new Response(JSON.stringify({ code: "PT401" }), { status: 401, headers: { "content-type": "application/json" } }),
      // 5 & 6. Two concurrent real PT401 responses for the active session (must deduplicate)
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
      // Non-PT401, non-JSON, wrong-origin, and mismatched-token 401s must never trigger wipe.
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

      // Two concurrent real PT401 responses invoke cleanup + signOut exactly once, in order.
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
