import { Platform } from "react-native";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import type { KeyValueStore, OutboxStore } from "@masarx/mobile-core";

import { MOBILE_ATTESTATION_KEY_ID_STORAGE_KEY } from "./mobile-attestation-envelope";
import { stopBackgroundLocationTracking } from "./mobile-background-location";
import { setMobileCrashReportingUser } from "./mobile-crash-reporting";
import { logDebugFailure } from "./mobile-debug";
import { clearMobileTelemetryEvents } from "./mobile-telemetry";
import { MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY } from "./mobile-v2-driver-shift";

export const STORAGE_KEYS = {
  deviceInstallId: "fieldops_device_install_id_v1",
  deviceId: "fieldops_device_id_v1",
  attestationKeyId: MOBILE_ATTESTATION_KEY_ID_STORAGE_KEY,
  offlineOwner: "fieldops_offline_owner_v1",
  activeOpsSession: MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY,
} as const;

export async function clearStoredDeviceState(storage: MobileStorageAdapter) {
  await storage.removeItem(STORAGE_KEYS.deviceId);
  await storage.removeItem(STORAGE_KEYS.deviceInstallId);
  await storage.removeItem(STORAGE_KEYS.attestationKeyId);
  await storage.removeItem(STORAGE_KEYS.offlineOwner);
  await storage.removeItem(STORAGE_KEYS.activeOpsSession);
}

/** What each shell binds to its own stores; the order and failure handling live in runFieldOpsLocalSignOut. */
export interface FieldOpsLocalSignOutSteps {
  /** Clears queued work, cached data and pending evidence. A throw stops sign-out before logout. */
  readonly clearLocalData: () => Promise<unknown>;
  readonly signOutLocal: () => Promise<{ error: unknown }>;
  /** Runs after clearing, whether or not clearing succeeded. */
  readonly afterClear?: () => Promise<unknown>;
  readonly clearStoredState: () => Promise<void>;
  readonly clearQueryCache: () => void;
}

/**
 * The FieldOps sign-out lifecycle shared by the older screens and the V2 shell (#986).
 * Resolves true only when the local session ended; rejects when local data could not be cleared.
 */
export async function runFieldOpsLocalSignOut(steps: FieldOpsLocalSignOutSteps): Promise<boolean> {
  let signedOut = false;
  try {
    await steps.clearLocalData();
    try {
      const result = await steps.signOutLocal();
      if (result.error) throw result.error;
      signedOut = true;
    } catch (error) {
      logDebugFailure("failed to sign out", error);
    }
  } finally {
    await steps.afterClear?.();
  }
  if (Platform.OS !== "web") {
    try {
      await stopBackgroundLocationTracking();
    } catch (error) {
      logDebugFailure("failed to stop background location tracking", error);
    }
  }
  setMobileCrashReportingUser(null);
  try {
    await clearMobileTelemetryEvents();
  } catch (error) {
    logDebugFailure("failed to clear telemetry during sign out", error);
  }
  await steps.clearStoredState();
  steps.clearQueryCache();
  return signedOut;
}

export interface FieldOpsRevokedSessionCleanupSteps {
  readonly hasOfflineScope: boolean;
  readonly outboxStore: Pick<OutboxStore, "list" | "clear">;
  readonly cacheStore: Pick<KeyValueStore, "clear">;
  readonly storage: MobileStorageAdapter;
  readonly clearQueryCache: () => void;
}

/**
 * Cleans up local session state when the server ends the session (PT401).
 * Keeps owner-scoped SQLite outbox/cache rows intact when unsynced deliveries exist so
 * they remain locked to this driver until they sign in again; wipes SQLite rows when
 * no unsynced work remains.
 */
export async function runFieldOpsRevokedSessionCleanup(
  steps: FieldOpsRevokedSessionCleanupSteps
): Promise<{ preservedUnsyncedWork: boolean }> {
  let preservedUnsyncedWork = false;
  if (steps.hasOfflineScope) {
    try {
      const unsynced = await steps.outboxStore.list({
        status: ["queued", "in_flight", "failed"],
        limit: 1,
      });
      if (unsynced.length > 0) {
        preservedUnsyncedWork = true;
      } else {
        await Promise.allSettled([steps.outboxStore.clear(), steps.cacheStore.clear()]);
      }
    } catch {
      preservedUnsyncedWork = true;
    }
  }
  if (Platform.OS !== "web") {
    try {
      await stopBackgroundLocationTracking();
    } catch (error) {
      logDebugFailure("failed to stop background location tracking on session revocation", error);
    }
  }
  setMobileCrashReportingUser(null);
  await Promise.allSettled([clearMobileTelemetryEvents(), clearStoredDeviceState(steps.storage)]);
  steps.clearQueryCache();
  return { preservedUnsyncedWork };
}
