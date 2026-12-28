import {
  buildChannelUrl,
  buildNavigationUrl,
} from "../../../apps/fieldops/src/mobile-shell-surface-helpers";
import { MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY } from "../../../apps/fieldops/src/mobile-v2-driver-shift";
import { createMemorySqlite } from "./sqlite-memory-db";

describe("FieldOps storage, session revocation, and external URL hardening", () => {
  afterEach(() => {
    jest.resetModules();
    jest.restoreAllMocks();
  });

  test("native SecureStore writes set AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY to keep tokens out of iOS backups", async () => {
    const secureStore = {
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 2,
      getItemAsync: jest.fn(async () => null),
      setItemAsync: jest.fn(async () => undefined),
      deleteItemAsync: jest.fn(async () => undefined),
    };
    jest.doMock("react-native", () => ({ Platform: { OS: "ios" } }), { virtual: true });
    jest.doMock("expo-secure-store", () => secureStore, { virtual: true });

    const { createFieldOpsStorage } = require("../../../apps/fieldops/src/mobile-storage");
    const storage = createFieldOpsStorage();
    await storage.setItem("sb-synthetic-auth-token", JSON.stringify({ access_token: "synthetic" }));

    expect(secureStore.setItemAsync).toHaveBeenCalledWith(
      "sb-synthetic-auth-token",
      JSON.stringify({ access_token: "synthetic" }),
      { keychainAccessible: 2 },
    );
  });

  test("SQLite offline stores enable secure_delete and truncate WAL after clearing rows", async () => {
    const memory = createMemorySqlite();
    const execCalls: string[] = [];
    const baseOpen = memory.expoSqlite().openDatabaseAsync;
    jest.doMock(
      "expo-sqlite",
      () => ({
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
      }),
      { virtual: true },
    );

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
    jest.doMock("react-native", () => ({ Platform: { OS: "android" } }), { virtual: true });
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

  test("createMobileClient invokes onSessionRevoked cleanup before local sign-out on PT401", async () => {
    const events: string[] = [];
    const signOut = jest.fn(async () => {
      events.push("signOut");
      return { error: null };
    });
    const getSession = jest.fn(async () => ({
      data: { session: { access_token: "revoked-token" } },
    }));
    let capturedFetch: ((input: string, init?: RequestInit) => Promise<Response>) | null = null;

    jest.doMock(
      "@supabase/supabase-js",
      () => ({
        createClient: (_url: string, _key: string, options: { global?: { fetch?: typeof capturedFetch } }) => {
          capturedFetch = options?.global?.fetch ?? null;
          return { auth: { getSession, signOut } };
        },
      }),
      { virtual: true },
    );

    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () =>
      new Response(JSON.stringify({ code: "PT401" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof fetch;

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
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(onSessionRevoked).toHaveBeenCalledTimes(1);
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
    jest.doMock(
      "react-native",
      () => ({
        Platform: { OS: "android" },
        Linking: { openURL, canOpenURL },
        Share: { share: jest.fn() },
      }),
      { virtual: true },
    );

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
