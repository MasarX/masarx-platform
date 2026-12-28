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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function hasNonEmptyText(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Returns true if a persisted KV row holds local operational evidence without an accepted server
 * receipt (staged pending-evidence photos/signatures, unaccepted completions, return scans, or
 * incident readbacks). Fails safe (returns true) on unrecognized/malformed shapes under those prefixes.
 */
export function hasUnsyncedFieldOpsCacheRow(key: string, value: unknown): boolean {
  if (value == null) return false;
  if (key.startsWith("pending-evidence:v1:")) {
    const rec = asRecord(value);
    if (!rec || !Array.isArray(rec.records)) return true;
    return rec.records.length > 0;
  }
  if (
    key.startsWith("fieldops:completion-readback:") &&
    !key.startsWith("fieldops:completion-readback-target:")
  ) {
    const rec = asRecord(value);
    if (!rec) return true;
    const accepted = asRecord(rec.accepted);
    return !(accepted && hasNonEmptyText(accepted.taskEventId));
  }
  if (key.startsWith("fieldops:return-scan:v1:")) {
    const rec = asRecord(value);
    if (!rec) return true;
    if (rec.version === 2 && Array.isArray(rec.scans)) {
      return rec.scans.some((entry) => {
        const row = asRecord(entry);
        return !(row && hasNonEmptyText(row.scanEventId));
      });
    }
    if (rec.version === 1) {
      return !hasNonEmptyText(rec.scanEventId);
    }
    return true;
  }
  if (key.startsWith("fieldops:incident-readback:v1:")) {
    const rec = asRecord(value);
    if (!rec || !Array.isArray(rec.records)) return true;
    return rec.records.some((entry) => {
      const row = asRecord(entry);
      const accepted = asRecord(row?.accepted);
      return !(accepted && hasNonEmptyText(accepted.taskEventId));
    });
  }
  return false;
}

export interface FieldOpsRevokedSessionCleanupSteps {
  readonly hasOfflineScope: boolean;
  readonly outboxStore: Pick<OutboxStore, "list" | "clear" | "clearIfSynced">;
  readonly cacheStore: Pick<KeyValueStore, "clear">;
  readonly storage: MobileStorageAdapter;
  readonly clearQueryCache: () => void;
}

/**
 * Cleans up local session state when the server ends the session (PT401).
 * Atomically checks (in one SQLite transaction where supported) for any non-succeeded outbox row
 * (including `dead`) or local evidence without an accepted server receipt. Preserves owner-scoped
 * SQLite rows locked to this driver whenever unsynced work exists; wipes SQLite only when fully synced.
 */
export async function runFieldOpsRevokedSessionCleanup(
  steps: FieldOpsRevokedSessionCleanupSteps
): Promise<{ preservedUnsyncedWork: boolean }> {
  let preservedUnsyncedWork = false;
  if (steps.hasOfflineScope) {
    try {
      if (typeof steps.outboxStore.clearIfSynced === "function") {
        const outcome = await steps.outboxStore.clearIfSynced({
          hasUnsyncedKeyValue: hasUnsyncedFieldOpsCacheRow,
        });
        preservedUnsyncedWork = outcome.preservedUnsyncedWork;
      } else {
        const unsynced = await steps.outboxStore.list({
          status: ["queued", "in_flight", "failed", "dead"],
          limit: 1,
        });
        if (unsynced.length > 0) {
          preservedUnsyncedWork = true;
        } else {
          await Promise.allSettled([steps.outboxStore.clear(), steps.cacheStore.clear()]);
        }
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
