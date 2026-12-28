import { Platform } from "react-native";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";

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
  pushToken: "fieldops_push_token_v1",
  offlineOwner: "fieldops_offline_owner_v1",
  activeOpsSession: MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY,
} as const;

/** Persists across sign-out when the device was offline so push-token removal completes on reconnect. */
export const PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY = "fieldops_pending_push_token_clear_v1";

export type FieldOpsPushClearRpc = (
  fn: string,
  args: Record<string, unknown>,
) => PromiseLike<{ error?: unknown } | unknown>;

type PendingPushTokenClear = {
  deviceId: string | null;
  pushToken: string | null;
};

function normalizeNonEmpty(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parsePendingPushTokenClear(raw: string | null): PendingPushTokenClear | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const deviceId = normalizeNonEmpty(record.deviceId);
    const pushToken = normalizeNonEmpty(record.pushToken);
    if (!deviceId && !pushToken) return null;
    return { deviceId, pushToken };
  } catch {
    return null;
  }
}

export async function rememberStoredPushToken(
  storage: MobileStorageAdapter,
  pushToken: string | null | undefined,
): Promise<void> {
  const normalized = normalizeNonEmpty(pushToken);
  if (!normalized) return;
  await storage.setItem(STORAGE_KEYS.pushToken, normalized);
}

async function resolvePushTokenClearTarget(
  storage: MobileStorageAdapter,
): Promise<PendingPushTokenClear | null> {
  const [rawDeviceId, rawPushToken, rawPending] = await Promise.all([
    storage.getItem(STORAGE_KEYS.deviceId).catch(() => null),
    storage.getItem(STORAGE_KEYS.pushToken).catch(() => null),
    storage.getItem(PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY).catch(() => null),
  ]);
  const pending = parsePendingPushTokenClear(rawPending);
  const deviceId = normalizeNonEmpty(rawDeviceId) ?? pending?.deviceId ?? null;
  const pushToken = normalizeNonEmpty(rawPushToken) ?? pending?.pushToken ?? null;
  if (!deviceId && !pushToken) return null;
  return { deviceId, pushToken };
}

export async function queuePendingPushTokenClear(
  storage: MobileStorageAdapter,
  options: { requirePushToken?: boolean } = {},
): Promise<boolean> {
  const target = await resolvePushTokenClearTarget(storage);
  if (!target) return false;
  if (options.requirePushToken && !target.pushToken) return false;
  await storage.setItem(PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY, JSON.stringify(target));
  return true;
}

async function invokeClearPushTokenRpc(
  rpc: FieldOpsPushClearRpc,
  target: PendingPushTokenClear,
): Promise<boolean> {
  try {
    const result = await rpc("clear_user_device_push_token_v1", {
      p_device_id: target.deviceId,
      p_push_token: target.pushToken,
    });
    if (result && typeof result === "object" && "error" in result && (result as { error?: unknown }).error) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Attempts to clear the server-side push token before local sign-out ends the session.
 * If the phone is offline or the RPC fails, queues the target for automatic cleanup on reconnect.
 */
export async function clearOrQueuePushTokenOnSignOut(
  storage: MobileStorageAdapter,
  rpc: FieldOpsPushClearRpc,
): Promise<{ status: "noop" | "cleared" | "queued" }> {
  const target = await resolvePushTokenClearTarget(storage);
  if (!target) return { status: "noop" };

  const cleared = await invokeClearPushTokenRpc(rpc, target);
  if (cleared) {
    await storage.removeItem(PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY).catch(() => undefined);
    return { status: "cleared" };
  }

  await storage.setItem(PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY, JSON.stringify(target)).catch(() => undefined);
  return { status: "queued" };
}

/** Flushes a push-token removal that was queued during an offline sign-out. */
export async function flushPendingPushTokenClear(
  storage: MobileStorageAdapter,
  rpc: FieldOpsPushClearRpc,
): Promise<boolean> {
  const raw = await storage.getItem(PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY).catch(() => null);
  const pending = parsePendingPushTokenClear(raw);
  if (!pending) return false;

  const cleared = await invokeClearPushTokenRpc(rpc, pending);
  if (!cleared) return false;

  await storage.removeItem(PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY).catch(() => undefined);
  return true;
}

export async function clearStoredDeviceState(storage: MobileStorageAdapter) {
  await storage.removeItem(STORAGE_KEYS.deviceId);
  await storage.removeItem(STORAGE_KEYS.deviceInstallId);
  await storage.removeItem(STORAGE_KEYS.attestationKeyId);
  await storage.removeItem(STORAGE_KEYS.pushToken);
  await storage.removeItem(STORAGE_KEYS.offlineOwner);
  await storage.removeItem(STORAGE_KEYS.activeOpsSession);
}

/** What each shell binds to its own stores; the order and failure handling live in runFieldOpsLocalSignOut. */
export interface FieldOpsLocalSignOutSteps {
  /** Best-effort server push-token deregistration (or offline queueing) run while the session is still active. */
  readonly clearServerPushToken?: () => Promise<unknown>;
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
    if (steps.clearServerPushToken) {
      try {
        await steps.clearServerPushToken();
      } catch (error) {
        logDebugFailure("failed to clear push token during sign out", error);
      }
    }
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
