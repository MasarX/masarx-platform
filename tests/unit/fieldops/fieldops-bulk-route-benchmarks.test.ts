import * as os from "node:os";

import { createOutbox } from "@masarx/mobile-core";
import {
  appendRapidScan,
  createRapidScanBuffer,
  matchStopForBarcode,
  validateBarcode,
  type StopSnapshotLike,
} from "../../../apps/fieldops/src/mobile-scan-rapid";
import { applyFilterPredicate } from "../../../apps/fieldops/src/list-filter-policy";
import { applySort, STATIC_LIST_SORT } from "../../../apps/fieldops/src/list-sort-policy";
import { createMemorySqlite } from "./sqlite-memory-db";

/**
 * Deterministic bulk-route baselines.
 *
 * The fixtures and operation counts are fixed so a later run is comparable to
 * this one. Timings are observations, not pass/fail thresholds. The suite
 * reports raw milliseconds, throughput, Node, and platform for each proxy.
 * SQLite is the real in-memory SQLite adapter used by the FieldOps unit tests.
 */

const STOP_COUNT = 2_000;
const HUB_SCAN_COUNT = 200;
const OUTBOX_COUNT = 200;
const ROUTE_ID = "synthetic-route-2026-01";
const SCAN_POLICY = { pattern: "^MX-[0-9]{6}$", min_length: 9, max_length: 9 } as const;

type BenchmarkResult = {
  benchmark: string;
  operations: number;
  elapsed_ms: number;
  operations_per_second: number;
  node: string;
  platform: string;
  arch: string;
  os_release: string;
  cpu_model: string;
  cpu_count: number;
};

function elapsedMilliseconds<T>(operation: () => T): { value: T; elapsedMs: number } {
  const started = process.hrtime.bigint();
  const value = operation();
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
  return { value, elapsedMs };
}

async function elapsedMillisecondsAsync<T>(operation: () => Promise<T>): Promise<{ value: T; elapsedMs: number }> {
  const started = process.hrtime.bigint();
  const value = await operation();
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
  return { value, elapsedMs };
}

function report(benchmark: string, operations: number, elapsedMs: number): BenchmarkResult {
  const result: BenchmarkResult = {
    benchmark,
    operations,
    elapsed_ms: Number(elapsedMs.toFixed(3)),
    operations_per_second: Number((operations / Math.max(elapsedMs / 1_000, Number.EPSILON)).toFixed(2)),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    os_release: os.release(),
    cpu_model: os.cpus()[0]?.model ?? "unknown",
    cpu_count: os.cpus().length,
  };
  // Keep a machine-readable raw baseline in the Jest output for CI artifacts.
  console.info(`[fieldops-benchmark] ${JSON.stringify(result)}`);
  return result;
}

function makeRouteStops(): Array<StopSnapshotLike & {
  routeRunId: string;
  sequenceOrder: number;
  status: string;
  dueAt: string;
}> {
  return Array.from({ length: STOP_COUNT }, (_, index) => {
    const sequenceOrder = index + 1;
    return {
      stopId: `stop-${String(sequenceOrder).padStart(4, "0")}`,
      reference: `REF-${String(sequenceOrder).padStart(6, "0")}`,
      shipmentId: `shipment-${String(sequenceOrder).padStart(6, "0")}`,
      parcelBarcodes: [`MX-${String(sequenceOrder).padStart(6, "0")}`],
      routeRunId: ROUTE_ID,
      sequenceOrder,
      status: sequenceOrder % 4 === 0 ? "en_route" : sequenceOrder % 3 === 0 ? "completed" : "pending",
      dueAt: `2026-12-${String((sequenceOrder % 28) + 1).padStart(2, "0")}T08:00:00.000Z`,
    };
  });
}

describe("FieldOps deterministic bulk-route benchmarks", () => {
  jest.setTimeout(30_000);

  test("ingests and queries 2,000 synthetic route stops in SQLite", () => {
    const memory = createMemorySqlite();
    try {
      memory.db.exec(`
        CREATE TABLE route_stops (
          route_run_id TEXT NOT NULL,
          route_stop_id TEXT PRIMARY KEY NOT NULL,
          sequence_order INTEGER NOT NULL,
          status TEXT NOT NULL,
          reference TEXT NOT NULL,
          due_at TEXT NOT NULL
        );
        CREATE INDEX route_stops_route_sequence_idx ON route_stops (route_run_id, sequence_order);
      `);
      const rows = makeRouteStops();
      const { elapsedMs: ingestMs } = elapsedMilliseconds(() => {
        memory.db.exec("BEGIN");
        const insert = memory.db.prepare(
          "INSERT INTO route_stops (route_run_id, route_stop_id, sequence_order, status, reference, due_at) VALUES (?, ?, ?, ?, ?, ?)",
        );
        for (const row of rows) {
          insert.run(row.routeRunId, row.stopId, row.sequenceOrder, row.status, row.reference, row.dueAt);
        }
        memory.db.exec("COMMIT");
      });
      const { value: queried, elapsedMs: queryMs } = elapsedMilliseconds(() => memory.db.prepare(
        "SELECT route_stop_id, sequence_order, status FROM route_stops WHERE route_run_id = ? ORDER BY sequence_order ASC",
      ).all(ROUTE_ID));

      expect(queried).toHaveLength(STOP_COUNT);
      expect(queried[0]).toMatchObject({ route_stop_id: "stop-0001", sequence_order: 1 });
      expect(queried[STOP_COUNT - 1]).toMatchObject({ route_stop_id: "stop-2000", sequence_order: STOP_COUNT });
      expect(memory.db.prepare("SELECT COUNT(*) AS count FROM route_stops").get()).toEqual({ count: STOP_COUNT });
      report("sqlite_route_stop_ingest", STOP_COUNT, ingestMs);
      report("sqlite_route_stop_query", STOP_COUNT, queryMs);
    } finally {
      memory.db.close();
    }
  });

  test("validates and resolves 200 rapid hub scans against synthetic stops", () => {
    const stops = makeRouteStops();
    const scans = Array.from({ length: HUB_SCAN_COUNT }, (_, index) => {
      const stopIndex = (index * 17) % STOP_COUNT;
      return ` MX-${String(stopIndex + 1).padStart(6, "0")} `;
    });
    const buffer = createRapidScanBuffer(HUB_SCAN_COUNT);
    const { value: finalBuffer, elapsedMs } = elapsedMilliseconds(() => {
      let current = buffer;
      for (const [index, rawBarcode] of scans.entries()) {
        const validation = validateBarcode(rawBarcode, SCAN_POLICY);
        if (!validation.ok) continue;
        const stop = matchStopForBarcode(validation.normalized, stops);
        current = appendRapidScan(current, {
          barcode: validation.normalized,
          at: 1_800_000_000_000 + index,
          scan_type: "hub_pickup",
          matched_stop_id: stop?.stopId ?? null,
        });
      }
      return current;
    });

    expect(finalBuffer.hits).toHaveLength(HUB_SCAN_COUNT);
    expect(finalBuffer.hits[0]).toMatchObject({ barcode: "MX-000001", matched_stop_id: "stop-0001" });
    expect(finalBuffer.hits.at(-1)).toMatchObject({ barcode: "MX-001384", matched_stop_id: "stop-1384" });
    expect(finalBuffer.hits.every((hit) => hit.matched_stop_id !== null)).toBe(true);
    report("rapid_hub_scan_validate_match_buffer", HUB_SCAN_COUNT, elapsedMs);
  });

  test("flushes 200 synthetic outbox entries through the SQLite-backed outbox", async () => {
    const memory = createMemorySqlite();
    jest.doMock("expo-sqlite", memory.expoSqlite, { virtual: true });
    try {
      const { createSqliteOutboxStore } = require("@masarx/mobile-core/sqlite") as typeof import("@masarx/mobile-core/sqlite");
      const store = createSqliteOutboxStore({
        databaseName: "fieldops-benchmark.db",
        tableName: "benchmark_outbox",
        owner: { userId: "synthetic-driver", organizationId: "synthetic-org" },
      });
      const outbox = createOutbox(store);
      await outbox.init();
      for (let index = 0; index < OUTBOX_COUNT; index += 1) {
        await outbox.enqueue({
          id: `scan-${String(index + 1).padStart(4, "0")}`,
          rpc: "record_scan_event_v1",
          args: { p_scan: { idempotency_key: `scan-${index + 1}`, barcode: `MX-${String(index + 1).padStart(6, "0")}` } },
        });
      }
      expect(await outbox.countPending()).toBe(OUTBOX_COUNT);
      const { value: result, elapsedMs } = await elapsedMillisecondsAsync(() =>
        outbox.sync(async () => ({ ok: true }), { limit: OUTBOX_COUNT }),
      );
      expect(result).toMatchObject({ attempted: OUTBOX_COUNT, succeeded: OUTBOX_COUNT, failed: 0, dead: 0 });
      expect(await outbox.countPending()).toBe(0);
      report("sqlite_outbox_flush", OUTBOX_COUNT, elapsedMs);
    } finally {
      jest.dontMock("expo-sqlite");
      memory.db.close();
    }
  });

  test("derives and projects a synthetic route list/render proxy", () => {
    const rows = makeRouteStops().map((row) => ({
      id: row.stopId,
      status: row.status,
      due_at: row.dueAt,
      priority: (STOP_COUNT - row.sequenceOrder) % 5,
      distance_m: row.sequenceOrder * 11,
      reference: row.reference,
    }));
    const { value: rendered, elapsedMs } = elapsedMilliseconds(() => {
      const visible = applyFilterPredicate(rows, { status_in: ["pending", "en_route"] });
      const sorted = applySort(visible, "due_asc", STATIC_LIST_SORT);
      return sorted.map((row) => ({
        key: row.id,
        label: `${row.reference} · ${row.status}`,
        accessibilityLabel: `Stop ${row.reference}`,
      }));
    });

    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered.length).toBeLessThan(STOP_COUNT);
    expect(rendered[0]).toEqual(expect.objectContaining({ key: expect.any(String), label: expect.any(String) }));
    report("route_list_filter_sort_render_proxy", STOP_COUNT, elapsedMs);
  });
});
