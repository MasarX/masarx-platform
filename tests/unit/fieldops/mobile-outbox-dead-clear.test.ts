import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { classifyOutboxErrorText, createOutbox, MAX_OUTBOX_QUERY_LIMIT, type OutboxEntry, type RpcExecutor } from "@masarx/mobile-core";
import { drainMobileV2Outbox } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { createMemoryOutboxStore } from "../../../apps/fieldops/src/mobile-memory-store";
import {
  clearDeadOutboxEntries, createFieldOpsOutboxEntryExecutor, DEAD_OUTBOX_RECORD_RPC,
  EXECUTE_FIELDOPS_OUTBOX_RPC, isReportableOutboxEntry,
} from "../../../apps/fieldops/src/mobile-outbox-dead-clear";

const [device, stop, run, task, reportId] = Array.from({ length: 5 }, () => randomUUID());
const queuedAt = "2026-12-08T09:00:00.000Z";
const failedAt = "2026-12-08T09:05:00.000Z";
const accepted = { status: "accepted", report_id: reportId };

function entry(id: string, rpc: string, args: Record<string, unknown>, status: OutboxEntry["status"] = "dead"): OutboxEntry {
  return { id, rpc, transport: "rpc", args, status, created_at: queuedAt, updated_at: failedAt,
    attempt_count: 1, next_attempt_at: null, last_error: "Field action rejected." };
}

const proof = entry("proof-1", "submit_fieldops_proof_v1", {
  p_stop_id: stop, p_idempotency_key: randomUUID(), p_outcome: "failed", p_evidence: { note: "Synthetic proof note" },
});
const scan = entry("scan-1", "record_scan_event_v1", {
  p_scan: { route_stop_id: stop, device_id: device, barcode: "SYNTHETIC-BOX" },
});
const taskCommand = entry("task-1", "ui_execute_command_v1", {
  p_action_key: "tasks.complete", p_resource_key: "tasks", p_selection_id: task, p_selection_ids: [task],
});
const departure = entry("run-1", "ui_confirm_route_run_departure_v1", { p_input: { route_run_id: run } });
const telemetry = entry("boot-1", "ui_log_events_v1", { p_events: [{ event_type: "mobile_boot" }] });

test("recognizes queued proof p_stop_id and the existing task, scan and run shapes", () => {
  expect([proof, scan, taskCommand, departure].every(isReportableOutboxEntry)).toBe(true);
  expect(isReportableOutboxEntry({ ...proof, args: { p_stop_id: "invalid" } })).toBe(false);
  expect(isReportableOutboxEntry(telemetry)).toBe(false);
});

test("a terminal rejection in a completed sync batch leaves the original for a targeted clear", async () => {
  const store = createMemoryOutboxStore([{ ...proof, status: "queued" }]);
  const execute = jest.fn<ReturnType<RpcExecutor>, Parameters<RpcExecutor>>()
    .mockResolvedValueOnce({ state: "rejected", error: { code: "42501" } })
    .mockResolvedValueOnce({ status: "rejected" })
    .mockResolvedValueOnce(accepted);
  const executeEntry = createFieldOpsOutboxEntryExecutor({} as never, async () => device);
  await expect(createOutbox(store).sync(execute, { executeEntry, shouldRetry: () => false }))
    .resolves.toMatchObject({ attempted: 1, dead: 1, succeededIds: [] });
  expect(execute).toHaveBeenCalledWith(EXECUTE_FIELDOPS_OUTBOX_RPC, {
    p_device_id: device, p_entry_id: proof.id, p_queued_at: queuedAt, p_rpc: proof.rpc, p_args: proof.args,
  }, "rpc");

  await store.enqueue({ id: scan.id, rpc: scan.rpc, args: scan.args });
  await expect(clearDeadOutboxEntries(store, device, execute)).resolves.toEqual({ cleared: 0, retained: 1 });
  expect(await store.get(proof.id)).toMatchObject({ status: "dead" });
  await expect(clearDeadOutboxEntries(store, device, execute)).resolves.toEqual({ cleared: 1, retained: 0 });
  expect(execute.mock.calls.slice(1)).toEqual(Array.from({ length: 2 }, () => [
    DEAD_OUTBOX_RECORD_RPC, { p_entry: { entry_id: proof.id, device_id: device, queued_at: queuedAt } }, "rpc",
  ]));
  expect(store.snapshot().map(item => [item.id, item.status])).toEqual([[scan.id, "queued"]]);
});

test.each(["22023", "PGRST202"])("an attempt the tracker cannot take (%s) runs through its own RPC", async (code) => {
  const execute = jest.fn<ReturnType<RpcExecutor>, Parameters<RpcExecutor>>()
    .mockRejectedValueOnce(Object.assign(new Error("untracked"), { code }))
    .mockResolvedValueOnce([{ created: true }]);
  const executeEntry = createFieldOpsOutboxEntryExecutor({} as never, async () => device);
  await expect(executeEntry(scan, execute)).resolves.toEqual([{ created: true }]);
  expect(execute).toHaveBeenLastCalledWith(scan.rpc, scan.args, "rpc");

  execute.mockClear().mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "42501" }));
  await expect(executeEntry(scan, execute)).rejects.toMatchObject({ code: "42501" });
  expect(execute).toHaveBeenCalledTimes(1);
});

test.each([
  ["42501", "Task is not assigned to this driver", "permission"],
  ["23514", "route_load_not_planned", null],
])("a stored %s rejection keeps its code for the outbox display", async (code, message, category) => {
  const store = createMemoryOutboxStore([{ ...scan, status: "queued" }]);
  const executeEntry = createFieldOpsOutboxEntryExecutor({} as never, async () => device);
  await createOutbox(store).sync(async () => ({ state: "rejected", error: { code, message } }), { executeEntry, shouldRetry: () => false });
  const stored = (await store.get(scan.id))!.last_error!;
  expect(classifyOutboxErrorText(stored)).toBe(category);
  if (category === null) expect(stored).toBe(`${code}: ${message}`);
});

test("the V2 production drainer prepares the original proof before tracking the rejection", async () => {
  const store = createMemoryOutboxStore([{ ...proof, status: "queued" }]);
  const rpc = jest.fn(async () => ({
    data: { state: "rejected", error: { code: "command_rejected", message: "Command rejected after a policy timeout." } },
    error: null,
  }));
  const supabase = { schema: () => ({ rpc }) } as unknown as SupabaseClient;
  const attestRpc = jest.fn(async (_name: string, args: Record<string, unknown>) => args);

  const result = await drainMobileV2Outbox({ outbox: createOutbox(store), supabase, deviceId: device, attestRpc });
  expect(result).toMatchObject({ attempted: 1, dead: 1, succeeded: 0 });
  expect(attestRpc).toHaveBeenCalledWith(proof.rpc, proof.args);
  expect(rpc).toHaveBeenCalledWith(EXECUTE_FIELDOPS_OUTBOX_RPC, {
    p_device_id: device, p_entry_id: proof.id, p_queued_at: queuedAt, p_rpc: proof.rpc, p_args: proof.args,
  });
  expect(await store.get(proof.id)).toMatchObject({ status: "dead" });
});

test("offline and server-rejected reports retain their original rows alongside entries with no reference", async () => {
  const store = createMemoryOutboxStore([proof, scan, telemetry]);
  const execute = jest.fn(async () => { throw new TypeError("Failed to fetch RPC."); });
  await expect(clearDeadOutboxEntries(store, null, execute)).resolves.toEqual({ cleared: 0, retained: 3 });
  expect(execute).not.toHaveBeenCalled();
  await expect(clearDeadOutboxEntries(store, device, execute)).resolves.toEqual({ cleared: 0, retained: 3 });
  expect(execute).toHaveBeenCalledTimes(2);
  expect(store.snapshot()).toHaveLength(3);
});

test("only a receipt with an accepted state and a report id removes the corresponding row", async () => {
  const store = createMemoryOutboxStore([scan, proof, telemetry, entry("audit", DEAD_OUTBOX_RECORD_RPC, {})]);
  const execute: RpcExecutor = async (_rpc, args) =>
    JSON.stringify(args).includes(proof.id) ? { status: "accepted" } : accepted;
  await expect(clearDeadOutboxEntries(store, device, execute)).resolves.toEqual({ cleared: 1, retained: 3 });
  expect(store.snapshot().map(item => item.id)).toEqual([proof.id, telemetry.id, "audit"]);
});

test("a local deletion failure retains the entry for replay of the same report", async () => {
  const store = createMemoryOutboxStore([proof]);
  const remove = jest.fn().mockRejectedValueOnce(new Error("disk unavailable")).mockImplementation(store.remove);
  const execute = jest.fn(async () => accepted);
  await expect(clearDeadOutboxEntries({ ...store, remove }, device, execute)).rejects.toThrow("disk unavailable");
  expect(store.snapshot()).toEqual([proof]);
  await expect(clearDeadOutboxEntries({ ...store, remove }, device, execute)).resolves.toEqual({ cleared: 1, retained: 0 });
  expect(execute.mock.calls[0]).toEqual(execute.mock.calls[1]);
  expect(store.snapshot()).toEqual([]);
});

test("retained rows do not prevent clearing reportable entries on later pages", async () => {
  const noReferences = Array.from({ length: MAX_OUTBOX_QUERY_LIMIT }, (_, index) => ({ ...telemetry, id: `telemetry-${index}` }));
  const store = createMemoryOutboxStore([...noReferences, { ...proof, created_at: "2026-12-07T09:00:00.000Z" }]);
  await expect(clearDeadOutboxEntries(store, device, jest.fn(async () => accepted)))
    .resolves.toEqual({ cleared: 1, retained: MAX_OUTBOX_QUERY_LIMIT });
  expect(store.snapshot().map(item => item.id)).not.toContain(proof.id);
});

test("an accepted discard cannot delete a newer local row with the same key", async () => {
  const store = createMemoryOutboxStore([proof]);
  const execute = jest.fn(async () => {
    await store.remove(proof.id);
    await store.enqueue({ id: proof.id, rpc: proof.rpc, args: proof.args });
    return accepted;
  });
  await clearDeadOutboxEntries(store, device, execute);
  expect(await store.get(proof.id)).toMatchObject({ status: "queued" });
});
