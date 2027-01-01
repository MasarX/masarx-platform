import { bindMobileTelemetryScope } from "../../../apps/fieldops/src/mobile-telemetry";
import { createMemoryKeyValueStore, createMemoryOutboxStore } from "../../../apps/fieldops/src/mobile-memory-store";
import {
  coalesceFieldOpsOutboxBatch,
  createFieldOpsOutboxEntryId,
  createFieldOpsSyncScheduler,
  enqueueFieldOpsOutboxBatch,
  type FieldOpsDeltaSyncOptions,
  syncFieldOpsDelta,
} from "../../../apps/fieldops/src/mobile-fieldops-sync";

const scope = { userId: "user-1", organizationId: "org-1" } as const;

test("resumes delta pages from the committed watermark and applies each page in order", async () => {
  const store = createMemoryKeyValueStore();
  const requests: Array<string | null> = [];
  const applied: string[] = [];
  let calls = 0;
  const read = async ({ watermark }: { watermark: string | null }) => {
    requests.push(watermark);
    calls += 1;
    return calls === 1
      ? { watermark: "w-1", changes: [{ id: "a" }, { id: "b" }], hasMore: true as const }
      : { watermark: "w-2", changes: [{ id: "c" }], hasMore: false as const };
  };

  const first = await syncFieldOpsDelta({
    scope,
    stream: "route",
    store,
    read,
    apply: async change => { applied.push(change.id); },
    dedupeKey: change => change.id,
    pageSize: 2,
  });

  expect(first).toEqual({ previousWatermark: null, watermark: "w-2", pages: 2, received: 3, applied: 3, skippedDuplicates: 0 });
  expect(requests).toEqual([null, "w-1"]);
  expect(applied).toEqual(["a", "b", "c"]);

  const resumedRequests: Array<string | null> = [];
  const resumed = await syncFieldOpsDelta({
    scope,
    stream: "route",
    store,
    read: async ({ watermark }) => {
      resumedRequests.push(watermark);
      return { watermark: "w-2", changes: [], hasMore: false as const };
    },
    apply: async () => undefined,
  });
  expect(resumed.previousWatermark).toBe("w-2");
  expect(resumedRequests).toEqual(["w-2"]);
});

test("does not advance a watermark when applying a page fails", async () => {
  const store = createMemoryKeyValueStore();
  await expect(syncFieldOpsDelta({
    scope,
    stream: "route",
    store,
    read: async () => ({ watermark: "w-bad", changes: [{ id: "x" }], hasMore: false as const }),
    apply: async () => { throw new Error("local write failed"); },
  })).rejects.toThrow("local write failed");

  const next = await syncFieldOpsDelta({
    scope,
    stream: "route",
    store,
    read: async ({ watermark }) => ({ watermark: watermark ?? "w-retry", changes: [], hasMore: false as const }),
    apply: async () => undefined,
  });
  expect(next.previousWatermark).toBeNull();
});

test("suppresses duplicate changes while retaining ordered unique changes", async () => {
  const applied: string[] = [];
  const result = await syncFieldOpsDelta({
    scope,
    stream: "events",
    store: createMemoryKeyValueStore(),
    pageSize: 3,
    read: async () => ({
      watermark: "w-1",
      changes: [{ id: "a" }, { id: "a" }, { id: "b" }],
      hasMore: false as const,
    }),
    dedupeKey: change => change.id,
    apply: async change => { applied.push(change.id); },
  });
  expect(applied).toEqual(["a", "b"]);
  expect(result).toMatchObject({ received: 3, applied: 2, skippedDuplicates: 1 });
});

test("retries delta reads with bounded exponential delays", async () => {
  const delays: number[] = [];
  let attempts = 0;
  const result = await syncFieldOpsDelta({
    scope,
    stream: "retry",
    store: createMemoryKeyValueStore(),
    read: async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("temporary network failure");
      return { watermark: "w-ok", changes: [], hasMore: false as const };
    },
    apply: async () => undefined,
    maxAttempts: 3,
    backoff: { baseMs: 10, maxMs: 15 },
    sleep: async milliseconds => { delays.push(milliseconds); },
  });
  expect(result.watermark).toBe("w-ok");
  expect(attempts).toBe(3);
  expect(delays).toEqual([10, 15]);
});

test("coalesces duplicate outbox writes and preserves first-seen order", async () => {
  const first = { rpc: "record_scan_event_v1", args: { p_scan: { id: "scan-1" } } };
  const duplicate = { rpc: "record_scan_event_v1", args: { p_scan: { id: "scan-1" } } };
  const second = { rpc: "record_scan_event_v1", args: { p_scan: { id: "scan-2" } } };
  const batch = coalesceFieldOpsOutboxBatch([first, duplicate, second]);
  expect(batch).toHaveLength(2);
  expect(batch.map(entry => entry.id)).toEqual([
    createFieldOpsOutboxEntryId(first),
    createFieldOpsOutboxEntryId(second),
  ]);

  const store = createMemoryOutboxStore();
  const entries = await enqueueFieldOpsOutboxBatch(store, [first, duplicate, second]);
  expect(entries).toHaveLength(2);
  expect(entries.map(entry => entry.args.p_scan)).toEqual([{ id: "scan-1" }, { id: "scan-2" }]);
  expect(await store.countPending()).toBe(2);
});

test("keeps a large reconnect burst bounded to its unique durable writes", async () => {
  const burst = Array.from({ length: 1_000 }, (_, index) => ({
    rpc: "record_scan_event_v1",
    args: { p_scan: { id: `scan-${index % 25}` } },
  }));
  const batch = coalesceFieldOpsOutboxBatch(burst);
  expect(batch).toHaveLength(25);
});

test("coalesces reconnect triggers off the current turn into one run", async () => {
  jest.useFakeTimers();
  try {
    let runs = 0;
    const scheduler = createFieldOpsSyncScheduler(async () => {
      runs += 1;
      return runs;
    });
    const first = scheduler.schedule();
    const second = scheduler.schedule();
    expect(second).toBe(first);
    expect(runs).toBe(0);
    jest.advanceTimersByTime(0);
    await Promise.resolve();
    await Promise.resolve();
    await expect(first).resolves.toBe(1);
    expect(runs).toBe(1);
  } finally {
    jest.useRealTimers();
  }
});

test("rejects a stored cursor from a different tenant scope", async () => {
  const store = createMemoryKeyValueStore();
  await store.set("fieldops:sync-watermark:v1:user-1:org-1:route", {
    version: 1,
    userId: "user-2",
    organizationId: "org-2",
    stream: "route",
    watermark: "w-cross-tenant",
  });
  await expect(syncFieldOpsDelta({
    scope,
    stream: "route",
    store,
    read: async () => ({ watermark: "w", changes: [], hasMore: false as const }),
    apply: async () => undefined,
  })).rejects.toThrow(/different authenticated scope/);
});

test("reports bounded sync success and failure telemetry without changing sync outcomes", async () => {
  type SyncTelemetry = Parameters<NonNullable<FieldOpsDeltaSyncOptions<unknown>["telemetry"]>>[0];
  const events: SyncTelemetry[] = [];
  const owner = { ...scope, device_cohort: "android" };
  const common = { scope, store: createMemoryKeyValueStore(), apply: async () => undefined,
    telemetry: (event: SyncTelemetry) => events.push(event) };
  await bindMobileTelemetryScope(owner);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const stale = syncFieldOpsDelta({ ...common, stream: "stale",
    read: async () => { await gate; return { watermark: "old", changes: [] }; },
  });
  await bindMobileTelemetryScope(null);
  await bindMobileTelemetryScope(owner);
  release();
  await stale;
  expect(events).toEqual([]);
  const result = await syncFieldOpsDelta({
    ...common, stream: "telemetry",
    read: async () => ({ watermark: "w-telemetry", changes: [], hasMore: false as const }),
    telemetryDimensions: { networkState: "online", deviceCohort: "android", appVersion: "2.4.1" },
  });
  expect(result.watermark).toBe("w-telemetry");
  expect(events[0]).toMatchObject({ event_type: "mobile.sync", sync_state: "success", network_state: "online", device_cohort: "android", app_version: "2.4.1" });
  expect(events[0].sync_duration_ms).toEqual(expect.any(Number));

  await expect(syncFieldOpsDelta({
    ...common, stream: "telemetry-failure", maxAttempts: 1,
    read: async () => { throw new Error("offline"); },
    telemetryDimensions: { networkState: "offline" },
  })).rejects.toThrow("offline");
  expect(events[1]).toMatchObject({ event_type: "mobile.sync", sync_state: "failure", offline: true });
});
