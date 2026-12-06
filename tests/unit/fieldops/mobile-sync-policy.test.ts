import {
  canRunMobileSync,
  DEFAULT_MOBILE_SYNC_POLICY,
  MOBILE_SYNC_POLICY_RPC,
  normalizeMobileSyncPolicy,
  normalizeMobileSyncPolicyRow,
  readMobileSyncPolicy,
  readMobileSyncPolicyRow,
  resolveMobileSyncOutboxOptions,
  type MobileSyncPolicyClient,
} from "../../../apps/fieldops/src/mobile-sync-policy";

describe("mobile sync policy normalization", () => {
  test("returns defaults when policy is missing", () => {
    expect(normalizeMobileSyncPolicy(null)).toEqual(DEFAULT_MOBILE_SYNC_POLICY);
  });

  test("normalizes numeric thresholds and enforces retry max >= retry base", () => {
    const normalized = normalizeMobileSyncPolicy({
      enabled: true,
      degraded_pending_threshold: 3,
      stale_sync_after_seconds: 45,
      max_retry_attempts: 2,
      retry_base_delay_seconds: 20,
      retry_max_delay_seconds: 5,
      sync_batch_size: 11,
      auto_sync_on_reconnect: false,
      show_degraded_banner: false,
    });

    expect(normalized.enabled).toBe(true);
    expect(normalized.degradedPendingThreshold).toBe(3);
    expect(normalized.staleSyncAfterSeconds).toBe(45);
    expect(normalized.maxRetryAttempts).toBe(2);
    expect(normalized.retryBaseDelaySeconds).toBe(20);
    expect(normalized.retryMaxDelaySeconds).toBe(20);
    expect(normalized.syncBatchSize).toBe(11);
    expect(normalized.autoSyncOnReconnect).toBe(false);
    expect(normalized.showDegradedBanner).toBe(false);
  });

  test("keeps offline sync thresholds safe when policy rows are malformed", () => {
    const normalized = normalizeMobileSyncPolicy({
      enabled: "true",
      degraded_pending_threshold: 0,
      stale_sync_after_seconds: Number.NaN,
      max_retry_attempts: -1,
      retry_base_delay_seconds: 0,
      retry_max_delay_seconds: Number.POSITIVE_INFINITY,
      sync_batch_size: 0,
      auto_sync_on_reconnect: "false",
      show_degraded_banner: "false",
    });

    expect(normalized).toEqual(DEFAULT_MOBILE_SYNC_POLICY);
  });

  test("gates reconnect, auto, and manual sync triggers from the shared policy", () => {
    const allEnabled = normalizeMobileSyncPolicy({ enabled: true, auto_sync_on_reconnect: true });
    expect(canRunMobileSync(allEnabled, "reconnect")).toBe(true);
    expect(canRunMobileSync(allEnabled, "auto")).toBe(true);
    expect(canRunMobileSync(allEnabled, "manual")).toBe(true);

    const manualOnly = normalizeMobileSyncPolicy({ enabled: true, auto_sync_on_reconnect: false });
    expect(canRunMobileSync(manualOnly, "reconnect")).toBe(false);
    expect(canRunMobileSync(manualOnly, "auto")).toBe(false);
    expect(canRunMobileSync(manualOnly, "manual")).toBe(true);

    const disabled = normalizeMobileSyncPolicy({ enabled: false, auto_sync_on_reconnect: true });
    expect(canRunMobileSync(disabled, "reconnect")).toBe(false);
    expect(canRunMobileSync(disabled, "auto")).toBe(false);
    expect(canRunMobileSync(disabled, "manual")).toBe(false);
  });

  test("maps resolved sync policy parameters into outbox sync options", () => {
    const policy = normalizeMobileSyncPolicy({
      sync_batch_size: 12,
      max_retry_attempts: 4,
      retry_base_delay_seconds: 8,
      retry_max_delay_seconds: 45,
    });
    expect(resolveMobileSyncOutboxOptions(policy)).toEqual({
      limit: 12,
      maxAttempts: 4,
      backoff: { base: 8_000, max: 45_000 },
    });
  });

  test("reads and normalizes policy rows via resolve_mobile_sync_policy, falling back on missing rows and throwing on errors", async () => {
    const policyContext = { organization_id: "tenant-1" };
    const rpc = jest.fn().mockResolvedValue({
      data: [{ value: { enabled: false, auto_sync_on_reconnect: false, sync_batch_size: 9 } }],
      error: null,
    });
    const client = { rpc } as unknown as MobileSyncPolicyClient;

    const row = await readMobileSyncPolicyRow(client, policyContext);
    expect(rpc).toHaveBeenCalledWith(MOBILE_SYNC_POLICY_RPC, { p_context: policyContext });
    expect(normalizeMobileSyncPolicyRow(row)).toMatchObject({
      enabled: false,
      autoSyncOnReconnect: false,
      syncBatchSize: 9,
    });

    rpc.mockResolvedValueOnce({ data: [], error: null });
    await expect(readMobileSyncPolicy(client, policyContext)).resolves.toEqual(DEFAULT_MOBILE_SYNC_POLICY);

    rpc.mockResolvedValueOnce({
      data: null,
      error: { message: "Could not find the function public.resolve_mobile_sync_policy" },
    });
    await expect(readMobileSyncPolicy(client, policyContext)).resolves.toEqual(DEFAULT_MOBILE_SYNC_POLICY);

    const rpcError = { message: "permission denied" };
    rpc.mockResolvedValueOnce({ data: null, error: rpcError });
    await expect(readMobileSyncPolicy(client, policyContext)).rejects.toEqual(rpcError);
  });
});
