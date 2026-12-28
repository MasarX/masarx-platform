import {
  createFieldOpsScanLookup,
  createFieldOpsScanOutboxPersistence,
  createFieldOpsScanPipeline,
  type FieldOpsScanEvent,
} from "../../../apps/fieldops/src/mobile-scan-pipeline";

function lookupRows(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    tenantId: "tenant-a",
    barcode: `parcel-${index}`,
    parcelId: `parcel-id-${index}`,
    stopId: `stop-${index}`,
  }));
}

describe("FieldOps scan pipeline", () => {
  test("accepts a rapid 200-scan batch without disk or network work on the hot path", async () => {
    const writes: FieldOpsScanEvent[][] = [];
    const scheduled: Array<() => void> = [];
    const pipeline = createFieldOpsScanPipeline({
      tenantId: "tenant-a",
      lookup: createFieldOpsScanLookup(lookupRows(200)),
      persistence: { persistBatch: async (events) => { writes.push([...events]); } },
      schedule: (flush) => { scheduled.push(flush); },
      now: () => "2026-12-27T00:00:00.000Z",
      createId: (sequence) => `scan-${sequence}`,
    });

    const results = lookupRows(200).map((row) => pipeline.accept({
      barcode: row.barcode,
      payload: { scan_type: "stop_parcel" },
    }));

    expect(results.every((result) => result.kind === "accepted")).toBe(true);
    expect(pipeline.pendingCount()).toBe(200);
    expect(writes).toEqual([]);
    expect(scheduled).toHaveLength(1);

    await pipeline.flush();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toHaveLength(200);
    expect(writes[0].map((event) => event.sequence)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    expect(pipeline.pendingCount()).toBe(0);
  });

  test("default outbox IDs retain the decimal sequence across the first ten scans", () => {
    const rows = lookupRows(10);
    const pipeline = createFieldOpsScanPipeline({
      tenantId: "tenant-a",
      lookup: createFieldOpsScanLookup(rows),
      persistence: { persistBatch: async () => {} },
      schedule: () => {},
    });

    rows.forEach(({ barcode }, index) => {
      expect(pipeline.accept({ barcode, payload: {} })).toMatchObject({
        kind: "accepted",
        event: { id: `fieldops-scan-${index + 1}` },
      });
    });
  });

  test("returns unknown and duplicate outcomes without persisting either", async () => {
    const writes: FieldOpsScanEvent[][] = [];
    const pipeline = createFieldOpsScanPipeline({
      tenantId: "tenant-a",
      lookup: createFieldOpsScanLookup(lookupRows(1)),
      persistence: { persistBatch: async (events) => { writes.push([...events]); } },
      schedule: () => {},
    });

    expect(pipeline.accept({ barcode: "missing", payload: {} })).toEqual({ kind: "unknown", barcode: "missing" });
    const accepted = pipeline.accept({ barcode: " PARCEL-0 ", payload: {} });
    expect(accepted.kind).toBe("accepted");
    const duplicate = pipeline.accept({ barcode: "parcel-0", payload: {} });
    expect(duplicate.kind).toBe("duplicate");
    if (accepted.kind === "accepted" && duplicate.kind === "duplicate") {
      expect(duplicate.event.sequence).toBe(accepted.event.sequence);
      expect(duplicate.event.id).toBe(accepted.event.id);
    }
    await pipeline.flush();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toHaveLength(1);
  });

  test("flush retries the same ordered batch after a persistence failure", async () => {
    let attempts = 0;
    const persisted: string[][] = [];
    const pipeline = createFieldOpsScanPipeline({
      tenantId: "tenant-a",
      lookup: createFieldOpsScanLookup(lookupRows(2)),
      persistence: {
        persistBatch: async (events) => {
          attempts += 1;
          if (attempts === 1) throw new Error("sqlite unavailable");
          persisted.push(events.map((event) => event.barcode));
        },
      },
      schedule: () => {},
    });
    pipeline.accept({ barcode: "parcel-0", payload: {} });
    pipeline.accept({ barcode: "parcel-1", payload: {} });

    await expect(pipeline.flush()).rejects.toThrow("sqlite unavailable");
    expect(pipeline.pendingCount()).toBe(2);
    await pipeline.flush();
    expect(persisted).toEqual([["parcel-0", "parcel-1"]]);
  });

  test("outbox adapter writes a batch asynchronously in scan order", async () => {
    const calls: string[] = [];
    const persistence = createFieldOpsScanOutboxPersistence(
      { enqueue: async (input) => {
        calls.push(String(input.id));
        return {
          id: String(input.id), rpc: input.rpc, args: input.args, status: "queued",
          created_at: "2026-12-27T00:00:00.000Z", updated_at: "2026-12-27T00:00:00.000Z",
          attempt_count: 0, next_attempt_at: null, last_error: null,
        };
      } },
      (event) => ({ id: event.id, rpc: "record_scan_event_v1", args: event.payload }),
    );
    const events = [
      { id: "scan-1", tenantId: "tenant-a", barcode: "a", parcelId: "p-a", stopId: "s-a", sequence: 1, capturedAt: "2026-12-27T00:00:00.000Z", payload: {} },
      { id: "scan-2", tenantId: "tenant-a", barcode: "b", parcelId: "p-b", stopId: "s-b", sequence: 2, capturedAt: "2026-12-27T00:00:00.000Z", payload: {} },
    ] satisfies readonly FieldOpsScanEvent[];

    await persistence.persistBatch(events);
    expect(calls).toEqual(["scan-1", "scan-2"]);
  });
});
