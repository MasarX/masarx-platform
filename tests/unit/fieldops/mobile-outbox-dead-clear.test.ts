import { randomUUID } from "node:crypto";
import { createOutbox, type OutboxEntry } from "@masarx/mobile-core";
import { createMemoryOutboxStore } from "../../../apps/fieldops/src/mobile-memory-store";
import {
  clearDeadOutboxEntries, deadOutboxRecordArgs, deadOutboxRecordId, DEAD_OUTBOX_RECORD_RPC,
} from "../../../apps/fieldops/src/mobile-outbox-dead-clear";

// Synthetic ids, generated per run.
const [shipment, stop, run, task] = Array.from({ length: 4 }, () => randomUUID());
const queuedAt = "2026-12-08T09:00:00.000Z";
const failedAt = "2026-12-08T09:05:00.000Z";

function entry(id: string, rpc: string, args: Record<string, unknown>, patch: Partial<OutboxEntry> = {}): OutboxEntry {
  return { id, rpc, transport: "rpc", args, status: "dead", created_at: queuedAt, updated_at: failedAt,
    attempt_count: 3, next_attempt_at: null, last_error: "[REDACTED: message withheld] (permission)", ...patch };
}

const scan = entry("scan-1", "record_scan_event_v1", {
  p_scan: { idempotency_key: "scan-1", barcode: "PGT-BARCODE", shipment_id: shipment, route_stop_id: stop,
    route_run_id: run, metadata: { recipient_note: "synthetic private note" } },
});
const completion = entry("task-1", "ui_execute_command_v1", {
  p_action_key: "tasks.complete", p_resource_key: "tasks", p_selection_id: task, p_selection_ids: [task],
  p_params: { payload: { signature_name: "Synthetic Recipient" } },
}, { last_error: "Network request failed" });
const telemetry = entry("boot-1", "ui_log_events_v1", { p_events: [{ event_type: "mobile_boot" }], p_app: "mobile" });
const queued = entry("queued-1", "record_scan_event_v1", { p_scan: { shipment_id: shipment } }, { status: "queued" });

test("record arguments carry only kind, codes, times and work references", () => {
  expect(deadOutboxRecordArgs(scan)).toEqual({ p_entry: {
    entry_id: "scan-1", kind: "record_scan_event_v1", failure_reason: "permission",
    queued_at: queuedAt, failed_at: failedAt, shipment_id: shipment, route_stop_id: stop, route_run_id: run,
  } });
  expect(deadOutboxRecordArgs(completion)).toEqual({ p_entry: {
    entry_id: "task-1", kind: "ui_execute_command_v1", action_key: "tasks.complete", failure_reason: "network",
    queued_at: queuedAt, failed_at: failedAt, task_id: task,
  } });
  expect(deadOutboxRecordArgs({ ...scan, last_error: "Validation failed" })?.p_entry.failure_reason).toBe("unknown");
  const serialized = JSON.stringify([deadOutboxRecordArgs(scan), deadOutboxRecordArgs(completion)]);
  for (const value of ["PGT-BARCODE", "synthetic private note", "Synthetic Recipient", "idempotency_key"])
    expect(serialized).not.toContain(value);
});

test("entries without assigned work and dead records are cleared without a new record", () => {
  expect(deadOutboxRecordArgs(telemetry)).toBeNull();
  expect(deadOutboxRecordArgs(entry("r", DEAD_OUTBOX_RECORD_RPC, { p_entry: { shipment_id: shipment } }))).toBeNull();
  expect(deadOutboxRecordArgs(entry("bad", "Not An RPC", { shipment_id: shipment }))).toBeNull();
});

test("records are queued and sent before the local delete", async () => {
  const store = createMemoryOutboxStore([scan, completion, telemetry, queued]);
  let atSend: string[] = [];
  const send = jest.fn(async () => { atSend = store.snapshot().map(item => item.id); });

  await expect(clearDeadOutboxEntries(store, send)).resolves.toEqual({ cleared: 3, recorded: 2 });

  expect(send).toHaveBeenCalledTimes(1);
  expect(atSend).toEqual(expect.arrayContaining(["scan-1", "task-1", "boot-1",
    deadOutboxRecordId("scan-1"), deadOutboxRecordId("task-1")]));
  const left = store.snapshot();
  expect(left.filter(item => item.status === "dead")).toEqual([]);
  expect(left.map(item => item.id).sort()).toEqual(
    [deadOutboxRecordId("scan-1"), deadOutboxRecordId("task-1"), "queued-1"].sort());
  expect(left.find(item => item.id === deadOutboxRecordId("scan-1"))).toMatchObject({
    rpc: DEAD_OUTBOX_RECORD_RPC, transport: "rpc", status: "queued", args: deadOutboxRecordArgs(scan),
  });
});

test("an offline send still clears locally and the record goes out on the next sync", async () => {
  const store = createMemoryOutboxStore([scan, telemetry]);
  const send = jest.fn().mockRejectedValue(new TypeError("Network request failed"));

  await expect(clearDeadOutboxEntries(store, send)).resolves.toEqual({ cleared: 2, recorded: 1 });
  expect(store.snapshot().map(item => [item.id, item.status])).toEqual([[deadOutboxRecordId("scan-1"), "queued"]]);

  const executor = jest.fn(async () => ({ recorded: true }));
  const result = await createOutbox(store).sync(executor);
  expect(result).toMatchObject({ attempted: 1, succeeded: 1 });
  expect(executor).toHaveBeenCalledWith(DEAD_OUTBOX_RECORD_RPC, deadOutboxRecordArgs(scan), "rpc");
  expect(store.snapshot()).toEqual([]);
});

test("clearing again reuses the queued record for the same entry id", async () => {
  const store = createMemoryOutboxStore([scan]);
  const send = jest.fn().mockRejectedValue(new Error("offline"));
  await clearDeadOutboxEntries(store, send);
  await store.enqueue({ id: "scan-1", rpc: scan.rpc, args: scan.args });
  await store.update("scan-1", { status: "dead", last_error: scan.last_error });
  await clearDeadOutboxEntries(store, send);
  expect(store.snapshot().map(item => item.id)).toEqual([deadOutboxRecordId("scan-1")]);
});

test("nothing is deleted when the record cannot be stored on the device", async () => {
  const store = createMemoryOutboxStore([scan]);
  const failing = { ...store, enqueue: jest.fn().mockRejectedValue(new Error("disk full")) };
  const send = jest.fn();
  await expect(clearDeadOutboxEntries(failing, send)).rejects.toThrow("disk full");
  expect(send).not.toHaveBeenCalled();
  expect(store.snapshot().map(item => [item.id, item.status])).toEqual([["scan-1", "dead"]]);
});

test("no send is attempted when no cleared entry needs a record", async () => {
  const store = createMemoryOutboxStore([telemetry]);
  const send = jest.fn();
  await expect(clearDeadOutboxEntries(store, send)).resolves.toEqual({ cleared: 1, recorded: 0 });
  expect(send).not.toHaveBeenCalled();
  expect(store.snapshot()).toEqual([]);
});
