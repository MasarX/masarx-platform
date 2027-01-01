import type { SupabaseClient } from "@supabase/supabase-js";
import { resolvePolicyRow } from "./mobile-policy-row";

export const MOBILE_SYNC_POLICY_RPC = "resolve_mobile_sync_policy" as const;
export const MOBILE_SYNC_POLICY_STALE_TIME_MS = 60_000;

export type MobileSyncPolicyClient = Pick<SupabaseClient<any, any, any, any, any>, "rpc">;

export type MobileSyncTrigger = "auto" | "reconnect" | "manual";

export type MobileSyncOutboxOptions = {
  limit: number;
  maxAttempts: number;
  backoff: { base: number; max: number };
};

export type MobileSyncPolicy = {
  enabled: boolean;
  degradedPendingThreshold: number;
  staleSyncAfterSeconds: number;
  maxRetryAttempts: number;
  retryBaseDelaySeconds: number;
  retryMaxDelaySeconds: number;
  syncBatchSize: number;
  autoSyncOnReconnect: boolean;
  showDegradedBanner: boolean;
};

export const DEFAULT_MOBILE_SYNC_POLICY: MobileSyncPolicy = {
  enabled: true,
  degradedPendingThreshold: 10,
  staleSyncAfterSeconds: 180,
  maxRetryAttempts: 5,
  retryBaseDelaySeconds: 5,
  retryMaxDelaySeconds: 120,
  syncBatchSize: 50,
  autoSyncOnReconnect: true,
  showDegradedBanner: true,
};

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

// Both the direct proof RPC and the tracked replay preserve PostgREST details.
// The background executor can omit HTTP status. Other rate limits keep their normal budget.
export function isDeferredFieldOpsProof(error: unknown, rpc: string): boolean {
  const { code, details } = asRecord(error);
  return rpc === "submit_fieldops_proof_v1" && code === "PT429" && details === "route_stop_closeout_deferred";
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function readPositiveInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const next = Math.floor(value);
  if (next < 1) return fallback;
  return next;
}

export function normalizeMobileSyncPolicy(value: unknown): MobileSyncPolicy {
  const input = asRecord(value);
  const retryBaseDelaySeconds = readPositiveInt(
    input.retry_base_delay_seconds,
    DEFAULT_MOBILE_SYNC_POLICY.retryBaseDelaySeconds
  );
  const retryMaxDelaySeconds = Math.max(
    retryBaseDelaySeconds,
    readPositiveInt(input.retry_max_delay_seconds, DEFAULT_MOBILE_SYNC_POLICY.retryMaxDelaySeconds)
  );

  return {
    enabled: readBoolean(input.enabled, DEFAULT_MOBILE_SYNC_POLICY.enabled),
    degradedPendingThreshold: readPositiveInt(
      input.degraded_pending_threshold,
      DEFAULT_MOBILE_SYNC_POLICY.degradedPendingThreshold
    ),
    staleSyncAfterSeconds: readPositiveInt(
      input.stale_sync_after_seconds,
      DEFAULT_MOBILE_SYNC_POLICY.staleSyncAfterSeconds
    ),
    maxRetryAttempts: readPositiveInt(
      input.max_retry_attempts,
      DEFAULT_MOBILE_SYNC_POLICY.maxRetryAttempts
    ),
    retryBaseDelaySeconds,
    retryMaxDelaySeconds,
    syncBatchSize: readPositiveInt(input.sync_batch_size, DEFAULT_MOBILE_SYNC_POLICY.syncBatchSize),
    autoSyncOnReconnect: readBoolean(
      input.auto_sync_on_reconnect,
      DEFAULT_MOBILE_SYNC_POLICY.autoSyncOnReconnect
    ),
    showDegradedBanner: readBoolean(
      input.show_degraded_banner,
      DEFAULT_MOBILE_SYNC_POLICY.showDegradedBanner
    ),
  };
}

export function normalizeMobileSyncPolicyRow(row: unknown): MobileSyncPolicy {
  return normalizeMobileSyncPolicy(asRecord(row).value ?? null);
}

export async function readMobileSyncPolicyRow(
  client: MobileSyncPolicyClient,
  policyContext: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  const row = await resolvePolicyRow(client, MOBILE_SYNC_POLICY_RPC, policyContext, signal);
  return row && typeof row === "object" && !Array.isArray(row)
    ? (row as Record<string, unknown>)
    : null;
}

export async function readMobileSyncPolicy(
  client: MobileSyncPolicyClient,
  policyContext: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<MobileSyncPolicy> {
  const row = await readMobileSyncPolicyRow(client, policyContext, signal);
  return normalizeMobileSyncPolicyRow(row);
}

export function canRunMobileSync(
  policy: MobileSyncPolicy,
  trigger: MobileSyncTrigger = "manual",
): boolean {
  if (!policy.enabled) return false;
  if (trigger === "reconnect" || trigger === "auto") {
    return policy.autoSyncOnReconnect;
  }
  return true;
}

export function resolveMobileSyncOutboxOptions(policy: MobileSyncPolicy): MobileSyncOutboxOptions {
  return {
    limit: policy.syncBatchSize,
    maxAttempts: policy.maxRetryAttempts,
    backoff: {
      base: policy.retryBaseDelaySeconds * 1_000,
      max: policy.retryMaxDelaySeconds * 1_000,
    },
  };
}
