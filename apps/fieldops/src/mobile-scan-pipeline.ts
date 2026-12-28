import type { OutboxEnqueueInput, OutboxStore } from "@masarx/mobile-core";

export type FieldOpsScanLookupRow = {
  readonly tenantId: string;
  readonly barcode: string;
  readonly parcelId: string;
  readonly stopId: string;
};

export type FieldOpsScanLookup = ReadonlyMap<string, FieldOpsScanLookupRow>;

export type FieldOpsScanEvent = {
  readonly id: string;
  readonly tenantId: string;
  readonly barcode: string;
  readonly parcelId: string;
  readonly stopId: string;
  readonly sequence: number;
  readonly capturedAt: string;
  readonly payload: Record<string, unknown>;
};

export type FieldOpsScanResult =
  | { readonly kind: "accepted"; readonly event: FieldOpsScanEvent }
  | { readonly kind: "unknown"; readonly barcode: string }
  | { readonly kind: "duplicate"; readonly barcode: string; readonly event: FieldOpsScanEvent };

export type FieldOpsScanPersistence = {
  /** Implementations must write the array in order and must not make this call synchronous. */
  persistBatch(events: readonly FieldOpsScanEvent[]): Promise<void>;
};

export type FieldOpsScanPipelineOptions = {
  readonly tenantId: string;
  readonly lookup: FieldOpsScanLookup;
  readonly persistence: FieldOpsScanPersistence;
  /** Barcodes already confirmed by the server when this screen opened. */
  readonly initialBarcodes?: readonly string[];
  readonly batchSize?: number;
  readonly now?: () => string;
  readonly createId?: (sequence: number) => string;
  /** Injected by tests so a flush can be driven deterministically. */
  readonly schedule?: (flush: () => void) => void;
};

function normalizeBarcode(value: string): string {
  return value.trim().toLowerCase();
}

/** Builds the O(1) parcel map used by the scan hot path. */
export function createFieldOpsScanLookup(rows: readonly FieldOpsScanLookupRow[]): FieldOpsScanLookup {
  const lookup = new Map<string, FieldOpsScanLookupRow>();
  for (const row of rows) {
    const tenantId = row.tenantId.trim();
    const barcode = normalizeBarcode(row.barcode);
    if (!tenantId || !barcode || !row.parcelId || !row.stopId || lookup.has(`${tenantId}\u0000${barcode}`)) continue;
    lookup.set(`${tenantId}\u0000${barcode}`, { ...row, tenantId, barcode });
  }
  return lookup;
}

function buildScanStorageKey(sequence: number): string {
  return `fieldops-scan-${sequence}`;
}

function lookupKey(tenantId: string, barcode: string): string {
  return `${tenantId}\u0000${normalizeBarcode(barcode)}`;
}

/**
 * Synchronous scan acceptance with deferred persistence. Duplicate checks and
 * lookup are memory-only. Disk and network work happens in `flush`, after the
 * scanner event has returned to the UI thread.
 */
export function createFieldOpsScanPipeline(options: FieldOpsScanPipelineOptions) {
  const tenantId = options.tenantId.trim();
  if (!tenantId) throw new Error("FieldOps scan pipeline requires a tenant.");
  const maxBatchSize = Number.isInteger(options.batchSize) && options.batchSize! > 0
    ? options.batchSize!
    : 200;
  const now = options.now ?? (() => new Date().toISOString());
  const createId = options.createId ?? buildScanStorageKey;
  const schedule = options.schedule ?? ((flush) => queueMicrotask(flush));
  const accepted = new Map<string, FieldOpsScanEvent>();
  let pending: FieldOpsScanEvent[] = [];
  let sequence = 0;
  let scheduled = false;
  let flushing: Promise<void> | null = null;

  for (const barcode of options.initialBarcodes ?? []) {
    const normalized = normalizeBarcode(barcode);
    const row = options.lookup.get(lookupKey(tenantId, normalized));
    if (!row || accepted.has(normalized)) continue;
    accepted.set(normalized, Object.freeze({
      id: `existing-${normalized}`,
      tenantId,
      barcode: row.barcode,
      parcelId: row.parcelId,
      stopId: row.stopId,
      sequence: 0,
      capturedAt: now(),
      payload: {},
    }));
  }

  const requestFlush = () => {
    if (scheduled) return;
    scheduled = true;
    schedule(() => {
      scheduled = false;
      void flush().catch(() => {
        // The failed batch remains queued. The outbox/reconnect owner can call
        // flush again without losing ordering or acknowledging the scan.
      });
    });
  };

  const flush = async (): Promise<void> => {
    if (flushing !== null) return flushing;
    if (pending.length === 0) return;
    const batch = pending.splice(0, maxBatchSize);
    flushing = options.persistence.persistBatch(batch).catch((error: unknown) => {
      pending = batch.concat(pending);
      throw error;
    }).finally(() => {
      flushing = null;
      if (pending.length > 0) requestFlush();
    });
    return flushing;
  };

  return {
    accept(input: {
      readonly id?: string;
      readonly barcode: string;
      readonly capturedAt?: string;
      readonly payload: Record<string, unknown>;
    }): FieldOpsScanResult {
      const barcode = normalizeBarcode(input.barcode);
      const row = options.lookup.get(lookupKey(tenantId, barcode));
      if (!row) return { kind: "unknown", barcode };
      const prior = accepted.get(barcode);
      if (prior) return { kind: "duplicate", barcode, event: prior };
      sequence += 1;
      const event: FieldOpsScanEvent = Object.freeze({
        id: input.id?.trim() || createId(sequence),
        tenantId,
        barcode: row.barcode,
        parcelId: row.parcelId,
        stopId: row.stopId,
        sequence,
        capturedAt: input.capturedAt ?? now(),
        payload: input.payload,
      });
      accepted.set(barcode, event);
      pending.push(event);
      requestFlush();
      return { kind: "accepted", event };
    },
    flush,
    pendingCount: () => pending.length,
    acceptedCount: () => accepted.size,
  };
}

/**
 * Adapts the app's owner-scoped outbox. The store is SQLite in the native
 * shell, and each call is deferred and grouped with the rest of the scan
 * batch. The caller supplies the complete RPC entry so tenant and auth
 * metadata remain server-enforced.
 */
export function createFieldOpsScanOutboxPersistence(
  outbox: Pick<OutboxStore, "enqueue">,
  buildEntry: (event: FieldOpsScanEvent) => OutboxEnqueueInput,
): FieldOpsScanPersistence {
  return {
    persistBatch: async (events) => {
      // SQLite insert completion order is part of scan ordering. Keep this
      // loop async so the scanner event remains non-blocking, while avoiding
      // Promise.all's nondeterministic commit order.
      for (const event of events) await outbox.enqueue(buildEntry(event));
    },
  };
}
