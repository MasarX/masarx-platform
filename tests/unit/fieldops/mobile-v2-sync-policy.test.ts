// FieldOps V2 offline outbox sync policy (#990).
//
// Verifies that the V2 drainer (useMobileV2OutboxDrainer) and manual sync path
// (drainMobileV2Outbox / MobileV2NativeShell) share apps/fieldops/src/mobile-sync-policy.ts
// with the older shell (apps/fieldops/App.tsx) and honor tenant mobile_sync_policy
// across reconnect, manual sync, missing-row fallback, and fail-closed RPC errors.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";

import { getStrings } from "../../../apps/fieldops/src/i18n";
import {
  DEFAULT_MOBILE_SYNC_POLICY,
  MOBILE_SYNC_POLICY_RPC,
  readMobileSyncPolicy,
} from "../../../apps/fieldops/src/mobile-sync-policy";
import {
  drainMobileV2Outbox,
  type MobileV2OutboxDrainBundle,
  type MobileV2OutboxEntryView,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

type RecordedCall = {
  readonly schema: "public" | "api";
  readonly name: string;
  readonly params: Record<string, unknown>;
};

type SyncOptionsSnapshot = {
  readonly limit?: number;
  readonly force?: boolean;
  readonly backoff?: { readonly base: number; readonly max: number };
  readonly maxAttempts?: number;
};

type PolicyResponse =
  | { readonly data: unknown; readonly error: null }
  | { readonly data: null; readonly error: { readonly message: string } };

function makeClient(policyResponse: () => PolicyResponse) {
  const calls: RecordedCall[] = [];
  const handle = async (
    schema: RecordedCall["schema"],
    name: string,
    params: Record<string, unknown>,
  ) => {
    calls.push({ schema, name, params });
    if (name === MOBILE_SYNC_POLICY_RPC) {
      return policyResponse();
    }
    return { data: [{ ok: true }], error: null };
  };
  const client = {
    calls,
    rpc: (name: string, params: Record<string, unknown>) => handle("public", name, params),
    schema: () => ({
      rpc: (name: string, params: Record<string, unknown>) => handle("api", name, params),
    }),
  };
  return client as unknown as SupabaseClient & { readonly calls: RecordedCall[] };
}

function createMemoryOutbox() {
  const entries: Array<{ rpc: string; args: Record<string, unknown> }> = [];
  const syncCalls: SyncOptionsSnapshot[] = [];

  const bundle: MobileV2OutboxDrainBundle & {
    readonly entries: Array<{ rpc: string; args: Record<string, unknown> }>;
    readonly syncCalls: SyncOptionsSnapshot[];
  } = {
    entries,
    syncCalls,
    enqueue: async (input) => {
      entries.push({ rpc: input.rpc, args: input.args });
      return input;
    },
    countPending: async () => entries.length,
    sync: async (executor, options) => {
      syncCalls.push({
        limit: options?.limit,
        force: options?.force,
        backoff: options?.backoff,
        maxAttempts: options?.maxAttempts,
      });
      const batchLimit = options?.limit ?? entries.length;
      const batch = entries.splice(0, batchLimit);
      let succeeded = 0;
      let failed = 0;
      const requeued: Array<{ rpc: string; args: Record<string, unknown> }> = [];
      for (const entry of batch) {
        try {
          const value = await executor(entry.rpc, entry.args);
          succeeded += 1;
          await options?.onSucceeded?.(entry as MobileV2OutboxEntryView, value);
        } catch {
          failed += 1;
          requeued.push(entry);
        }
      }
      if (requeued.length > 0) entries.unshift(...requeued);
      return { attempted: batch.length, succeeded, failed, dead: 0 };
    },
  };
  return bundle;
}

function readTraceSteps(debugSpy: jest.SpyInstance): string[] {
  const steps: string[] = [];
  for (const call of debugSpy.mock.calls) {
    if (call[0] !== "MV2-RPC" || typeof call[1] !== "string") continue;
    try {
      const parsed = JSON.parse(call[1]) as { step?: unknown };
      if (typeof parsed.step === "string") steps.push(parsed.step);
    } catch {
      // Ignore non-JSON debug calls.
    }
  }
  return steps;
}

function dispatchOnlineEvent(): void {
  const win = globalThis.window as unknown as {
    dispatchEvent: (event: Event) => boolean;
    Event: new (type: string) => Event;
  };
  win.dispatchEvent(new win.Event("online"));
}

const POLICY_CONTEXT = { organization_id: "tenant-sync-990" };

describe("FieldOps V2 reconnect outbox drainer honors mobile_sync_policy (#990)", () => {
  async function mountDrainerHarness(params: {
    readonly policyResponse: () => PolicyResponse;
    readonly initialOnline: boolean;
    readonly queueCount?: number;
    readonly queueEventLog?: boolean;
  }) {
    const { installJsdomForHooks } = require("./jsdom-hook-env") as typeof import("./jsdom-hook-env");
    const restoreGlobals = installJsdomForHooks();
    const debugSpy = jest.spyOn(console, "debug").mockImplementation(() => {});
    try {
      const ReactRuntime = require("react") as typeof import("react");
      const { renderHook, waitFor } = require("@testing-library/react") as typeof import("@testing-library/react");
      const { QueryClient, QueryClientProvider } =
        require("@tanstack/react-query") as typeof import("@tanstack/react-query");
      const { readMobileSyncPolicy: readPolicyRuntime } =
        require("../../../apps/fieldops/src/mobile-sync-policy") as typeof import("../../../apps/fieldops/src/mobile-sync-policy");
      const { MobileV2RpcProvider, useMobileV2OutboxDrainer } =
        require("../../../apps/fieldops/src/mobile-v2-rpc-hooks") as typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks");

      const client = makeClient(params.policyResponse);
      const outbox = createMemoryOutbox();
      const count = params.queueCount ?? 1;
      if (params.queueEventLog === true) {
        await outbox.enqueue({ rpc: "ui_log_events_v1", args: { p_events: [], p_app: "mobile" } });
      }
      for (let idx = 1; idx <= count; idx += 1) {
        await outbox.enqueue({
          rpc: "submit_fieldops_proof_v1",
          args: { p_stop_id: `stop-${idx}`, p_outcome: "delivered" },
        });
      }

      const readSyncPolicy = jest.fn(() => readPolicyRuntime(client, POLICY_CONTEXT));
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const invalidate = jest.spyOn(queryClient, "invalidateQueries");
      const wrapper = ({ children }: { readonly children: import("react").ReactNode }) =>
        ReactRuntime.createElement(
          QueryClientProvider,
          { client: queryClient },
          ReactRuntime.createElement(MobileV2RpcProvider, {
            value: {
              supabase: client,
              activeRole: "driver",
              policyContext: POLICY_CONTEXT,
              readSyncPolicy,
            },
            children,
          }),
        );

      const hook = renderHook(
        ({ online }: { readonly online: boolean }) =>
          useMobileV2OutboxDrainer({ outbox, tickMs: 60_000, online }),
        { initialProps: { online: params.initialOnline }, wrapper },
      );

      return {
        client,
        outbox,
        invalidatedKeys: () => invalidate.mock.calls.map(([filters]) => filters?.queryKey),
        readSyncPolicy,
        debugSpy,
        waitFor,
        rerenderOnline: (online: boolean) => hook.rerender({ online }),
        cleanup: () => {
          hook.unmount();
          queryClient.clear();
          debugSpy.mockRestore();
          restoreGlobals();
        },
      };
    } catch (error) {
      debugSpy.mockRestore();
      restoreGlobals();
      throw error;
    }
  }

  test.each([
    ["an event log alone refreshes only the queue state", 0,
      [["mobile-v2", "native-shell", "outbox-count"], ["mobile-v2", "native-shell", "outbox-entries"]]],
    ["a driver write sent beside an event log refreshes every screen", 1, [["mobile-v2"]]],
  ])("%s", async (_name, queueCount, keys) => {
    const harness = await mountDrainerHarness({
      initialOnline: true, queueCount, queueEventLog: true, policyResponse: () => ({ data: [], error: null }),
    });
    try {
      await harness.waitFor(() => expect(harness.invalidatedKeys()).toEqual(keys));
    } finally {
      harness.cleanup();
    }
  });

  test("drains queued work on reconnect using resolved batch size and retry parameters when automatic sync is enabled", async () => {
    const harness = await mountDrainerHarness({
      initialOnline: false,
      queueCount: 3,
      policyResponse: () => ({
        data: [
          {
            value: {
              enabled: true,
              auto_sync_on_reconnect: true,
              sync_batch_size: 2,
              max_retry_attempts: 3,
              retry_base_delay_seconds: 10,
              retry_max_delay_seconds: 45,
            },
          },
        ],
        error: null,
      }),
    });
    try {
      expect(harness.readSyncPolicy).not.toHaveBeenCalled();
      expect(harness.outbox.syncCalls).toHaveLength(0);
      expect(harness.outbox.entries).toHaveLength(3);

      harness.rerenderOnline(true);

      await harness.waitFor(() =>
        expect(harness.client.calls.filter((c) => c.name === "submit_fieldops_proof_v1")).toHaveLength(2),
      );
      expect(harness.readSyncPolicy).toHaveBeenCalledTimes(1);
      expect(harness.client.calls[0]).toEqual({
        schema: "public",
        name: MOBILE_SYNC_POLICY_RPC,
        params: { p_context: POLICY_CONTEXT },
      });
      expect(harness.outbox.syncCalls).toEqual([
        {
          limit: 2,
          force: false,
          maxAttempts: 3,
          backoff: { base: 10_000, max: 45_000 },
        },
      ]);
      // Batch size 2 drained 2 of 3 queued writes cleanly.
      expect(harness.outbox.entries).toHaveLength(1);
    } finally {
      harness.cleanup();
    }
  });

  test("drains queued work on web online event when automatic sync is enabled", async () => {
    const harness = await mountDrainerHarness({
      initialOnline: false,
      queueCount: 1,
      policyResponse: () => ({
        data: [{ value: { enabled: true, auto_sync_on_reconnect: true, sync_batch_size: 4 } }],
        error: null,
      }),
    });
    try {
      dispatchOnlineEvent();

      await harness.waitFor(() => expect(harness.outbox.entries).toHaveLength(0));
      expect(harness.outbox.syncCalls[0]?.limit).toBe(4);
      expect(harness.client.calls.filter((c) => c.name === "submit_fieldops_proof_v1")).toHaveLength(1);
    } finally {
      harness.cleanup();
    }
  });

  test("does NOT auto-drain on reconnect when auto_sync_on_reconnect is false", async () => {
    const harness = await mountDrainerHarness({
      initialOnline: false,
      queueCount: 2,
      policyResponse: () => ({
        data: [{ value: { enabled: true, auto_sync_on_reconnect: false, sync_batch_size: 10 } }],
        error: null,
      }),
    });
    try {
      harness.rerenderOnline(true);
      await harness.waitFor(() =>
        expect(readTraceSteps(harness.debugSpy)).toContain("rpc.outbox.drain.skipped_policy"),
      );

      expect(harness.readSyncPolicy).toHaveBeenCalledTimes(1);
      expect(harness.outbox.syncCalls).toHaveLength(0);
      expect(harness.outbox.entries).toHaveLength(2);
      expect(harness.client.calls.filter((c) => c.name === "submit_fieldops_proof_v1")).toHaveLength(0);
    } finally {
      harness.cleanup();
    }
  });

  test("does NOT auto-drain on web online event when auto_sync_on_reconnect is false", async () => {
    const harness = await mountDrainerHarness({
      initialOnline: false,
      queueCount: 1,
      policyResponse: () => ({
        data: [{ value: { enabled: true, auto_sync_on_reconnect: false, sync_batch_size: 10 } }],
        error: null,
      }),
    });
    try {
      dispatchOnlineEvent();
      await harness.waitFor(() =>
        expect(readTraceSteps(harness.debugSpy)).toContain("rpc.outbox.drain.skipped_policy"),
      );

      expect(harness.readSyncPolicy).toHaveBeenCalledTimes(1);
      expect(harness.outbox.syncCalls).toHaveLength(0);
      expect(harness.outbox.entries).toHaveLength(1);
      expect(harness.client.calls.filter((c) => c.name === "submit_fieldops_proof_v1")).toHaveLength(0);
    } finally {
      harness.cleanup();
    }
  });

  test("does NOT auto-drain on reconnect when tenant sync policy disables sync overall", async () => {
    const harness = await mountDrainerHarness({
      initialOnline: false,
      queueCount: 1,
      policyResponse: () => ({
        data: [{ value: { enabled: false, auto_sync_on_reconnect: true } }],
        error: null,
      }),
    });
    try {
      harness.rerenderOnline(true);
      await harness.waitFor(() =>
        expect(readTraceSteps(harness.debugSpy)).toContain("rpc.outbox.drain.skipped_policy"),
      );

      expect(harness.outbox.syncCalls).toHaveLength(0);
      expect(harness.outbox.entries).toHaveLength(1);
      expect(harness.client.calls.filter((c) => c.name === "submit_fieldops_proof_v1")).toHaveLength(0);
    } finally {
      harness.cleanup();
    }
  });

  test("fails closed on reconnect when policy load fails without crashing or losing queued work", async () => {
    const harness = await mountDrainerHarness({
      initialOnline: false,
      queueCount: 2,
      policyResponse: () => ({
        data: null,
        error: { message: "mobile_sync_policy unavailable" },
      }),
    });
    try {
      harness.rerenderOnline(true);
      await harness.waitFor(() =>
        expect(readTraceSteps(harness.debugSpy)).toContain("rpc.outbox.drain.policy_error"),
      );

      expect(harness.outbox.syncCalls).toHaveLength(0);
      expect(harness.outbox.entries).toHaveLength(2);
      expect(harness.client.calls.filter((c) => c.name === "submit_fieldops_proof_v1")).toHaveLength(0);
    } finally {
      harness.cleanup();
    }
  });

  test("falls back to DEFAULT_MOBILE_SYNC_POLICY on reconnect when policy row is absent (older shell contract)", async () => {
    const harness = await mountDrainerHarness({
      initialOnline: false,
      queueCount: 1,
      policyResponse: () => ({ data: [], error: null }),
    });
    try {
      harness.rerenderOnline(true);
      await harness.waitFor(() => expect(harness.outbox.entries).toHaveLength(0));

      expect(harness.outbox.syncCalls).toEqual([
        {
          limit: DEFAULT_MOBILE_SYNC_POLICY.syncBatchSize,
          force: false,
          maxAttempts: DEFAULT_MOBILE_SYNC_POLICY.maxRetryAttempts,
          backoff: {
            base: DEFAULT_MOBILE_SYNC_POLICY.retryBaseDelaySeconds * 1_000,
            max: DEFAULT_MOBILE_SYNC_POLICY.retryMaxDelaySeconds * 1_000,
          },
        },
      ]);
    } finally {
      harness.cleanup();
    }
  });
});

describe("FieldOps V2 manual sync honors mobile_sync_policy (#990)", () => {
  test("drains queued items on manual sync when enabled=true even if auto_sync_on_reconnect=false", async () => {
    const client = makeClient(() => ({
      data: [
        {
          value: {
            enabled: true,
            auto_sync_on_reconnect: false,
            sync_batch_size: 7,
            max_retry_attempts: 4,
            retry_base_delay_seconds: 8,
            retry_max_delay_seconds: 30,
          },
        },
      ],
      error: null,
    }));
    const outbox = createMemoryOutbox();
    await outbox.enqueue({
      rpc: "submit_fieldops_proof_v1",
      args: { p_stop_id: "stop-manual-1", p_outcome: "delivered" },
    });

    const result = await drainMobileV2Outbox({
      supabase: client,
      outbox,
      force: true,
      trigger: "manual",
      readSyncPolicy: () => readMobileSyncPolicy(client, POLICY_CONTEXT),
    });

    expect(result).toEqual({ attempted: 1, succeeded: 1, failed: 0, dead: 0 });
    expect(result.skippedByPolicy).toBeUndefined();
    expect(outbox.entries).toHaveLength(0);
    expect(outbox.syncCalls).toEqual([
      {
        limit: 7,
        force: true,
        maxAttempts: 4,
        backoff: { base: 8_000, max: 30_000 },
      },
    ]);
  });

  test("blocks manual sync cleanly when enabled=false without losing queued items", async () => {
    const client = makeClient(() => ({
      data: [{ value: { enabled: false, auto_sync_on_reconnect: true } }],
      error: null,
    }));
    const outbox = createMemoryOutbox();
    await outbox.enqueue({
      rpc: "submit_fieldops_proof_v1",
      args: { p_stop_id: "stop-disabled-1", p_outcome: "delivered" },
    });

    const result = await drainMobileV2Outbox({
      supabase: client,
      outbox,
      force: true,
      trigger: "manual",
      readSyncPolicy: () => readMobileSyncPolicy(client, POLICY_CONTEXT),
    });

    expect(result).toEqual({
      attempted: 0,
      succeeded: 0,
      failed: 0,
      dead: 0,
      skippedByPolicy: true,
    });
    expect(outbox.syncCalls).toHaveLength(0);
    expect(outbox.entries).toHaveLength(1);
    expect(client.calls.filter((c) => c.name === "submit_fieldops_proof_v1")).toHaveLength(0);
    expect(getStrings("en").actionAccessibility.syncPolicy.length).toBeGreaterThan(0);
    expect(getStrings("ar").actionAccessibility.syncPolicy.length).toBeGreaterThan(0);
  });

  test("fails closed on manual sync when policy RPC errors and preserves queued items", async () => {
    const policyError = { message: "503 service unavailable" };
    const client = makeClient(() => ({ data: null, error: policyError }));
    const outbox = createMemoryOutbox();
    await outbox.enqueue({
      rpc: "submit_fieldops_proof_v1",
      args: { p_stop_id: "stop-err-1", p_outcome: "delivered" },
    });

    await expect(
      drainMobileV2Outbox({
        supabase: client,
        outbox,
        force: true,
        trigger: "manual",
        readSyncPolicy: () => readMobileSyncPolicy(client, POLICY_CONTEXT),
      }),
    ).rejects.toEqual(policyError);

    expect(outbox.syncCalls).toHaveLength(0);
    expect(outbox.entries).toHaveLength(1);
    expect(client.calls.filter((c) => c.name === "submit_fieldops_proof_v1")).toHaveLength(0);
  });

  test("falls back to default policy on manual sync when resolver RPC is missing (older shell contract)", async () => {
    const client = makeClient(() => ({
      data: null,
      error: { message: "Could not find the function public.resolve_mobile_sync_policy" },
    }));
    const outbox = createMemoryOutbox();
    await outbox.enqueue({
      rpc: "submit_fieldops_proof_v1",
      args: { p_stop_id: "stop-fallback-1", p_outcome: "delivered" },
    });

    const result = await drainMobileV2Outbox({
      supabase: client,
      outbox,
      force: true,
      trigger: "manual",
      readSyncPolicy: () => readMobileSyncPolicy(client, POLICY_CONTEXT),
    });

    expect(result).toEqual({ attempted: 1, succeeded: 1, failed: 0, dead: 0 });
    expect(outbox.entries).toHaveLength(0);
    expect(outbox.syncCalls[0]?.limit).toBe(DEFAULT_MOBILE_SYNC_POLICY.syncBatchSize);
  });
});

describe("Older shell and V2 shell share the mobile sync policy module (#990)", () => {
  test("App.tsx and mobile-v2-preview-screen.tsx both wire the shared policy reader and gate", () => {
    const fieldopsRoot = join(__dirname, "../../../apps/fieldops");
    const appSource = readFileSync(join(fieldopsRoot, "App.tsx"), "utf8");
    const v2Source = readFileSync(join(fieldopsRoot, "src/mobile-v2-preview-screen.tsx"), "utf8");

    expect(appSource).toContain("readMobileSyncPolicyRow(client, policyContext)");
    expect(appSource).toContain("normalizeMobileSyncPolicyRow(mobileSyncPolicyQuery.data)");
    expect(appSource).toContain('canRunMobileSync(mobileSyncPolicy, "reconnect")');

    expect(v2Source).toContain("readMobileSyncPolicy(supabase, policyContext)");
    expect(v2Source).toContain("useMobileV2OutboxDrainer({ outbox, deviceId, online: connectivity.online })");
    expect(v2Source).toContain('trigger: "manual"');
    expect(v2Source).toContain("readSyncPolicy: rpcCtx.readSyncPolicy");
    expect(v2Source).toContain("result.skippedByPolicy === true");
    expect(v2Source).toContain("strings.actionAccessibility.syncPolicy");
  });
});
