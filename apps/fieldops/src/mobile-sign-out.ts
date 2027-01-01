import { Platform } from "react-native";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import type { KeyValueStore, OutboxStore } from "@masarx/mobile-core";

import { MOBILE_ATTESTATION_KEY_ID_STORAGE_KEY } from "./mobile-attestation-envelope";
import { stopBackgroundLocationTracking } from "./mobile-background-location";
import { setMobileCrashReportingUser } from "./mobile-crash-reporting";
import { logDebugFailure } from "./mobile-debug";
import { mobileTelemetryScope } from "./mobile-telemetry-scope";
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

/** Upper bound for server push-token clear/flush RPCs so weak networks never stall sign-out or startup. */
export const DEFAULT_PUSH_TOKEN_CLEAR_TIMEOUT_MS = 4_000;

const MAX_PENDING_PUSH_TOKEN_CLEARS = 8;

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

function parseSinglePendingClear(value: unknown): PendingPushTokenClear | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const deviceId = normalizeNonEmpty(record.deviceId);
  const pushToken = normalizeNonEmpty(record.pushToken);
  if (!deviceId && !pushToken) return null;
  return { deviceId, pushToken };
}

function samePendingClear(a: PendingPushTokenClear, b: PendingPushTokenClear): boolean {
  return a.deviceId === b.deviceId && a.pushToken === b.pushToken;
}

function parsePendingPushTokenClears(raw: string | null): PendingPushTokenClear[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const out: PendingPushTokenClear[] = [];
    for (const item of items) {
      const entry = parseSinglePendingClear(item);
      if (!entry) continue;
      if (!out.some((existing) => samePendingClear(existing, entry))) {
        out.push(entry);
      }
    }
    return out.slice(-MAX_PENDING_PUSH_TOKEN_CLEARS);
  } catch {
    return [];
  }
}

async function writePendingPushTokenClears(
  storage: MobileStorageAdapter,
  entries: PendingPushTokenClear[],
): Promise<void> {
  if (entries.length === 0) {
    await storage.removeItem(PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY).catch(() => undefined);
    return;
  }
  const bounded = entries.slice(-MAX_PENDING_PUSH_TOKEN_CLEARS);
  const serialized = bounded.length === 1 ? JSON.stringify(bounded[0]) : JSON.stringify(bounded);
  await storage.setItem(PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY, serialized).catch(() => undefined);
}

async function enqueuePendingPushTokenClearEntry(
  storage: MobileStorageAdapter,
  entry: PendingPushTokenClear,
): Promise<void> {
  const raw = await storage.getItem(PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY).catch(() => null);
  const existing = parsePendingPushTokenClears(raw);
  if (!existing.some((item) => samePendingClear(item, entry))) {
    existing.push(entry);
  }
  await writePendingPushTokenClears(storage, existing);
}

async function removePendingPushTokenClearEntries(
  storage: MobileStorageAdapter,
  entriesToRemove: PendingPushTokenClear[],
): Promise<boolean> {
  const raw = await storage.getItem(PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY).catch(() => null);
  const existing = parsePendingPushTokenClears(raw);
  if (entriesToRemove.length === 0) {
    return existing.length === 0;
  }
  const remaining = existing.filter(
    (item) => !entriesToRemove.some((done) => samePendingClear(item, done)),
  );
  await writePendingPushTokenClears(storage, remaining);
  return remaining.length === 0;
}

async function removePendingPushTokenClearEntry(
  storage: MobileStorageAdapter,
  entry: PendingPushTokenClear,
): Promise<void> {
  await removePendingPushTokenClearEntries(storage, [entry]);
}

export async function rememberStoredPushToken(
  storage: MobileStorageAdapter,
  pushToken: string | null | undefined,
): Promise<void> {
  const normalized = normalizeNonEmpty(pushToken);
  if (!normalized) return;
  await storage.setItem(STORAGE_KEYS.pushToken, normalized);
}

/**
 * Resolves only the active signed-in session's device/token pair; never mixes a
 * current driver's device id with an unrelated prior driver's queued token.
 */
async function resolveCurrentSessionPushTokenTarget(
  storage: MobileStorageAdapter,
): Promise<PendingPushTokenClear | null> {
  const [rawDeviceId, rawPushToken] = await Promise.all([
    storage.getItem(STORAGE_KEYS.deviceId).catch(() => null),
    storage.getItem(STORAGE_KEYS.pushToken).catch(() => null),
  ]);
  const deviceId = normalizeNonEmpty(rawDeviceId);
  const pushToken = normalizeNonEmpty(rawPushToken);
  if (!deviceId && !pushToken) return null;
  return { deviceId, pushToken };
}

export async function queuePendingPushTokenClear(
  storage: MobileStorageAdapter,
  options: { requirePushToken?: boolean } = {},
): Promise<boolean> {
  const target = await resolveCurrentSessionPushTokenTarget(storage);
  if (!target) return false;
  if (options.requirePushToken && !target.pushToken) return false;
  await enqueuePendingPushTokenClearEntry(storage, target);
  return true;
}

async function invokeClearPushTokenRpc(
  rpc: FieldOpsPushClearRpc,
  target: PendingPushTokenClear,
  timeoutMs = DEFAULT_PUSH_TOKEN_CLEAR_TIMEOUT_MS,
): Promise<boolean> {
  const boundedTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_PUSH_TOKEN_CLEAR_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const rpcPromise = Promise.resolve()
      .then(() =>
        rpc("clear_user_device_push_token_v1", {
          p_device_id: target.deviceId,
          p_push_token: target.pushToken,
        }),
      )
      .then((result) => {
        if (result && typeof result === "object" && "error" in result && (result as { error?: unknown }).error) {
          return false;
        }
        return true;
      })
      .catch(() => false);

    const timeoutPromise = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), boundedTimeoutMs);
      if (timer && typeof (timer as { unref?: () => void }).unref === "function") {
        (timer as { unref: () => void }).unref();
      }
    });

    return await Promise.race([rpcPromise, timeoutPromise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/**
 * Queues the active session's push-token clear FIRST (so force-closing the app mid-request
 * never drops it), then attempts a time-bounded RPC so sign-out never hangs on weak coverage.
 * Removes the queued entry only when the server confirms success.
 */
export async function clearOrQueuePushTokenOnSignOut(
  storage: MobileStorageAdapter,
  rpc: FieldOpsPushClearRpc,
  options: { timeoutMs?: number } = {},
): Promise<{ status: "noop" | "cleared" | "queued" }> {
  const target = await resolveCurrentSessionPushTokenTarget(storage);
  if (!target) return { status: "noop" };

  const shouldPersistForDelayedClear = target.pushToken !== null;
  if (shouldPersistForDelayedClear) {
    await enqueuePendingPushTokenClearEntry(storage, target);
  }

  const cleared = await invokeClearPushTokenRpc(rpc, target, options.timeoutMs);
  if (cleared) {
    if (shouldPersistForDelayedClear) {
      await removePendingPushTokenClearEntry(storage, target);
    }
    return { status: "cleared" };
  }

  return { status: shouldPersistForDelayedClear ? "queued" : "noop" };
}

/** Flushes push-token removals queued during prior offline/timed-out sign-outs with a bounded timeout. */
export async function flushPendingPushTokenClear(
  storage: MobileStorageAdapter,
  rpc: FieldOpsPushClearRpc,
  options: { timeoutMs?: number } = {},
): Promise<boolean> {
  const raw = await storage.getItem(PENDING_PUSH_TOKEN_CLEAR_STORAGE_KEY).catch(() => null);
  const pendingEntries = parsePendingPushTokenClears(raw);
  if (pendingEntries.length === 0) return false;

  const budgetMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_PUSH_TOKEN_CLEAR_TIMEOUT_MS;
  const deadline = Date.now() + budgetMs;
  const succeeded: PendingPushTokenClear[] = [];

  for (let i = 0; i < pendingEntries.length; i += 1) {
    const entry = pendingEntries[i];
    const remainingBudgetMs = deadline - Date.now();
    if (remainingBudgetMs <= 0) {
      break;
    }
    const cleared = await invokeClearPushTokenRpc(rpc, entry, remainingBudgetMs);
    if (cleared) {
      succeeded.push(entry);
    }
  }

  return removePendingPushTokenClearEntries(storage, succeeded);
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
  const telemetryScope = mobileTelemetryScope();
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
    await clearMobileTelemetryEvents(telemetryScope);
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
  const telemetryScope = mobileTelemetryScope();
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
  await queuePendingPushTokenClear(steps.storage, { requirePushToken: true }).catch(() => undefined);
  await Promise.allSettled([clearMobileTelemetryEvents(telemetryScope), clearStoredDeviceState(steps.storage)]);
  steps.clearQueryCache();
  return { preservedUnsyncedWork };
}
