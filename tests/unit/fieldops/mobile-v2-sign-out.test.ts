/** FieldOps V2 sign-out runs the shared local-data cleanup lifecycle (#986). Synthetic data only. */

jest.mock("react-native", () => ({ Platform: { OS: "android" } }));
jest.mock("../../../apps/fieldops/src/mobile-background-location", () => ({ stopBackgroundLocationTracking: jest.fn() }));
jest.mock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({ setMobileCrashReportingUser: jest.fn() }));
jest.mock("../../../apps/fieldops/src/mobile-debug", () => ({ logDebugFailure: jest.fn() }));
jest.mock("../../../apps/fieldops/src/mobile-telemetry", () => ({ clearMobileTelemetryEvents: jest.fn() }));

import { stopBackgroundLocationTracking } from "../../../apps/fieldops/src/mobile-background-location";
import { setMobileCrashReportingUser } from "../../../apps/fieldops/src/mobile-crash-reporting";
import { logDebugFailure } from "../../../apps/fieldops/src/mobile-debug";
import { clearMobileTelemetryEvents } from "../../../apps/fieldops/src/mobile-telemetry";
import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import { runFieldOpsLocalSignOut, STORAGE_KEYS } from "../../../apps/fieldops/src/mobile-sign-out";
import { MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY } from "../../../apps/fieldops/src/mobile-v2-driver-shift";
import { MOBILE_V2_SIGN_OUT_INCOMPLETE, signOutMobileV2 } from "../../../apps/fieldops/src/mobile-v2-sign-out";

import { createMemorySqlite } from "./sqlite-memory-db";

const THEME_KEY = "synthetic_theme_pref_v1";

function device(options: { clearCacheFails?: boolean; signOutError?: unknown } = {}) {
  const steps: string[] = [];
  const values = new Map<string, string>([
    [STORAGE_KEYS.deviceId, "device-synthetic-1"],
    [STORAGE_KEYS.deviceInstallId, "install-synthetic-1"],
    [STORAGE_KEYS.attestationKeyId, "attest-synthetic-1"],
    [MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY, JSON.stringify({ opsSessionId: "ops-synthetic-1", openedAt: "2026-01-01T08:00:00Z" })],
    [THEME_KEY, "dark"],
  ]);
  const storage = {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => { values.set(key, value); },
    removeItem: async (key: string) => { steps.push(`remove:${key}`); values.delete(key); },
  };
  const outboxStore = { clear: jest.fn(async () => { steps.push("outbox"); return 2; }) };
  const cacheStore = {
    clear: jest.fn(async () => {
      if (options.clearCacheFails) throw new Error("synthetic cache failure");
      steps.push("cache");
    }),
  };
  const auth = {
    signOut: jest.fn(async (_options: { scope: "local" }) => {
      steps.push("signOut");
      return { error: options.signOutError ?? null };
    }),
  };
  const appQueryClient = { clear: jest.fn(() => { steps.push("appQuery"); }) };
  const shellQueryClient = { clear: jest.fn(() => { steps.push("shellQuery"); }) };
  const run = () => signOutMobileV2({ auth, stores: { outboxStore, cacheStore, appQueryClient }, storage, shellQueryClient });
  return { steps, values, auth, outboxStore, cacheStore, appQueryClient, shellQueryClient, run };
}

beforeEach(() => jest.clearAllMocks());

describe("FieldOps V2 sign-out (#986)", () => {
  test("clears queued work, cache and device keys, then ends only the local session", async () => {
    const d = device();
    await expect(d.run()).resolves.toBeUndefined();

    expect(d.auth.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(d.steps.indexOf("outbox")).toBeLessThan(d.steps.indexOf("signOut"));
    expect(d.steps.indexOf("cache")).toBeLessThan(d.steps.indexOf("signOut"));
    expect(stopBackgroundLocationTracking).toHaveBeenCalledTimes(1);
    expect(setMobileCrashReportingUser).toHaveBeenCalledWith(null);
    expect(clearMobileTelemetryEvents).toHaveBeenCalledTimes(1);
    expect([...d.values.keys()]).toEqual([THEME_KEY]);
    expect(d.shellQueryClient.clear).toHaveBeenCalledTimes(1);
    expect(d.appQueryClient.clear).toHaveBeenCalledTimes(1);
  });

  test("clears only the signed-in driver's native work and keeps another driver's unsent scans", async () => {
    const memory = createMemorySqlite();
    try {
      let createSqliteKeyValueStore!: typeof import("@masarx/mobile-core/sqlite").createSqliteKeyValueStore;
      let createSqliteOutboxStore!: typeof import("@masarx/mobile-core/sqlite").createSqliteOutboxStore;
      jest.isolateModules(() => {
        jest.doMock("expo-sqlite", memory.expoSqlite, { virtual: true });
        ({ createSqliteKeyValueStore, createSqliteOutboxStore } =
          require("@masarx/mobile-core/sqlite") as typeof import("@masarx/mobile-core/sqlite"));
      });
      const open = async (userId: string) => {
        const owner = { userId, organizationId: "org-synthetic" };
        const outboxStore = createSqliteOutboxStore({ owner });
        const cacheStore = createSqliteKeyValueStore({ owner });
        await outboxStore.init();
        await cacheStore.init();
        return { outboxStore, cacheStore };
      };
      const first = await open("driver-a");
      await first.outboxStore.enqueue({ id: "scan-a", rpc: "scan", args: {} });
      const second = await open("driver-b");
      await second.outboxStore.enqueue({ id: "scan-b", rpc: "scan", args: {} });
      await second.cacheStore.set("shipment", "b");

      const d = device();
      await signOutMobileV2({
        auth: d.auth, storage: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
        stores: { ...second, appQueryClient: d.appQueryClient }, shellQueryClient: d.shellQueryClient,
      });
      expect(await second.outboxStore.list()).toEqual([]);
      expect(await second.cacheStore.get("shipment")).toBeNull();
      expect(await first.outboxStore.list()).toMatchObject([{ id: "scan-a", status: "queued" }]);
    } finally {
      memory.db.close();
      jest.dontMock("expo-sqlite");
    }
  });

  test("keeps the session and device state when local data cannot be cleared", async () => {
    const d = device({ clearCacheFails: true });
    await expect(d.run()).rejects.toThrow("synthetic cache failure");

    expect(d.auth.signOut).not.toHaveBeenCalled();
    expect(d.values.get(STORAGE_KEYS.deviceId)).toBe("device-synthetic-1");
    expect(d.values.has(MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY)).toBe(true);
    expect(stopBackgroundLocationTracking).not.toHaveBeenCalled();
    expect(d.appQueryClient.clear).not.toHaveBeenCalled();
  });

  test("rejects so the driver is told and can retry when the local sign-out is refused", async () => {
    const d = device({ signOutError: new Error("synthetic auth refusal") });
    await expect(d.run()).rejects.toThrow(MOBILE_V2_SIGN_OUT_INCOMPLETE);

    expect(logDebugFailure).toHaveBeenCalledWith("failed to sign out", expect.any(Error));
    expect(d.outboxStore.clear).toHaveBeenCalledTimes(1);
    expect(d.values.has(STORAGE_KEYS.deviceId)).toBe(false);
  });

  test("the shared lifecycle always runs the older screens' after-clear step", async () => {
    const afterClear = jest.fn(async () => undefined);
    const base = {
      signOutLocal: async () => ({ error: null }),
      afterClear,
      clearStoredState: async () => undefined,
      clearQueryCache: () => undefined,
    };
    await expect(runFieldOpsLocalSignOut({ ...base, clearLocalData: async () => undefined })).resolves.toBe(true);
    await expect(runFieldOpsLocalSignOut({ ...base, clearLocalData: async () => { throw new Error("synthetic"); } }))
      .rejects.toThrow("synthetic");
    expect(afterClear).toHaveBeenCalledTimes(2);
  });

  test("the retry prompt is translated in English and Arabic", () => {
    for (const strings of [EN_STRINGS, AR_STRINGS]) {
      expect(strings.confirm.signOutFailedTitle.trim()).not.toBe("");
      expect(strings.confirm.signOutFailedMessage.trim()).not.toBe("");
      expect(strings.liveReads.retry.trim()).not.toBe("");
    }
    expect(AR_STRINGS.confirm.signOutFailedTitle).not.toBe(EN_STRINGS.confirm.signOutFailedTitle);
    expect(AR_STRINGS.confirm.signOutFailedMessage).not.toBe(EN_STRINGS.confirm.signOutFailedMessage);
  });
});
