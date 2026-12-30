import type { KeyValueStore, OutboxEnqueueInput, OutboxEntry, OutboxStore } from "@masarx/mobile-core";
import { stableStringify } from "@masarx/mobile-core";

/** The authenticated identity that owns a local delta cursor or outbox row. */
export type FieldOpsSyncScope = {
  readonly userId: string;
  readonly organizationId: string;
};

export type FieldOpsDeltaPage<T> = {
  /** An opaque, monotonically advancing server cursor. */
  readonly watermark: string;
  readonly changes: readonly T[];
  /** False means the cursor is complete. Omitted means another page is needed only when full. */
  readonly hasMore?: boolean;
};

export type FieldOpsDeltaReadInput = {
  readonly watermark: string | null;
  readonly limit: number;
  readonly signal?: AbortSignal;
};

export type FieldOpsDeltaReader<T> = (input: FieldOpsDeltaReadInput) => Promise<FieldOpsDeltaPage<T>>;
export type FieldOpsDeltaApplier<T> = (change: T) => Promise<void>;

export type FieldOpsDeltaSyncOptions<T> = {
  readonly scope: FieldOpsSyncScope;
  readonly stream: string;
  readonly store: KeyValueStore;
  readonly read: FieldOpsDeltaReader<T>;
  readonly apply: FieldOpsDeltaApplier<T>;
  readonly dedupeKey?: (change: T) => string | null | undefined;
  readonly assertCurrent?: () => Promise<void>;
  readonly pageSize?: number;
  readonly maxPages?: number;
  readonly maxAttempts?: number;
  readonly backoff?: { readonly baseMs?: number; readonly maxMs?: number };
  readonly shouldRetry?: (error: unknown) => boolean;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly signal?: AbortSignal;
  /** Optional bounded telemetry sink. It receives no change payloads. */
  readonly telemetry?: (event: {
    readonly event_type: "mobile.sync";
    readonly captured_at: string;
    readonly metadata: Record<string, unknown>;
    readonly network_state?: "online" | "offline" | "unknown";
    readonly offline?: boolean;
    readonly retry_count?: number;
    readonly sync_state: "success" | "failure";
    readonly sync_duration_ms: number;
    readonly device_cohort?: string;
    readonly app_version?: string;
    readonly traceparent?: string;
  }) => void;
  readonly telemetryDimensions?: {
    readonly networkState?: "online" | "offline" | "unknown";
    readonly deviceCohort?: string;
    readonly appVersion?: string;
    readonly traceparent?: string;
  };
};

export type FieldOpsDeltaSyncResult = {
  readonly previousWatermark: string | null;
  readonly watermark: string | null;
  readonly pages: number;
  readonly received: number;
  readonly applied: number;
  readonly skippedDuplicates: number;
};

const WATERMARK_VERSION = 1;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 100;
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_BACKOFF_BASE_MS = 250;
const DEFAULT_BACKOFF_MAX_MS = 8_000;
const inFlightDeltaSync = new Map<string, Promise<FieldOpsDeltaSyncResult>>();

function requireScope(scope: FieldOpsSyncScope): void {
  if (!scope || typeof scope.userId !== "string" || typeof scope.organizationId !== "string"
    || !scope.userId.trim() || !scope.organizationId.trim()) {
    throw new Error("FieldOps sync requires an authenticated user and organization.");
  }
}

function requireStream(stream: string): string {
  if (typeof stream !== "string") throw new Error("FieldOps sync requires a valid stream.");
  const value = stream.trim();
  if (!value || value.length > 120 || !/^[a-z0-9_.:-]+$/i.test(value)) {
    throw new Error("FieldOps sync requires a valid stream.");
  }
  return value;
}

function watermarkKey(scope: FieldOpsSyncScope, stream: string): string {
  return `fieldops:sync-watermark:v${WATERMARK_VERSION}:${encodeURIComponent(scope.userId)}:${encodeURIComponent(scope.organizationId)}:${encodeURIComponent(stream)}`;
}

function syncIdentity(scope: FieldOpsSyncScope, stream: string): string {
  return `${scope.userId}\u0000${scope.organizationId}\u0000${stream}`;
}

function parseStoredWatermark(value: unknown, scope: FieldOpsSyncScope, stream: string): string | null {
  if (value === null || value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("FieldOps sync watermark is invalid; retained data was not changed.");
  }
  const row = value as Record<string, unknown>;
  if (row.version !== WATERMARK_VERSION || row.stream !== stream || row.userId !== scope.userId || row.organizationId !== scope.organizationId) {
    throw new Error("FieldOps sync watermark belongs to a different authenticated scope.");
  }
  if (typeof row.watermark !== "string" || !row.watermark.trim()) {
    throw new Error("FieldOps sync watermark is invalid; retained data was not changed.");
  }
  return row.watermark;
}

async function readWatermark(store: KeyValueStore, scope: FieldOpsSyncScope, stream: string): Promise<string | null> {
  await store.init();
  return parseStoredWatermark(await store.get(watermarkKey(scope, stream)), scope, stream);
}

async function writeWatermark(store: KeyValueStore, scope: FieldOpsSyncScope, stream: string, watermark: string): Promise<void> {
  if (!watermark.trim()) throw new Error("FieldOps sync response omitted its watermark.");
  await store.set(watermarkKey(scope, stream), {
    version: WATERMARK_VERSION,
    userId: scope.userId,
    organizationId: scope.organizationId,
    stream,
    watermark,
  });
}

function abortIfNeeded(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error("The FieldOps sync was cancelled.");
    error.name = "AbortError";
    throw error;
  }
}

function boundedInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(maximum, Math.max(minimum, Math.floor(value)))
    : fallback;
}

async function defaultSleep(milliseconds: number): Promise<void> {
  await new Promise<void>(resolve => setTimeout(resolve, milliseconds));
}

async function readWithRetry<T>(
  read: () => Promise<T>,
  options: Pick<FieldOpsDeltaSyncOptions<T>, "maxAttempts" | "backoff" | "shouldRetry" | "sleep">,
): Promise<T> {
  const maxAttempts = boundedInteger(options.maxAttempts, DEFAULT_MAX_ATTEMPTS, 1, 10);
  const baseMs = boundedInteger(options.backoff?.baseMs, DEFAULT_BACKOFF_BASE_MS, 1, DEFAULT_BACKOFF_MAX_MS);
  const maxMs = boundedInteger(options.backoff?.maxMs, DEFAULT_BACKOFF_MAX_MS, baseMs, 60_000);
  const shouldRetry = options.shouldRetry ?? (() => true);
  const sleep = options.sleep ?? defaultSleep;
  let attempt = 0;
  while (true) {
    try {
      return await read();
    } catch (error) {
      attempt += 1;
      if (attempt >= maxAttempts || !shouldRetry(error)) throw error;
      await sleep(Math.min(maxMs, baseMs * 2 ** (attempt - 1)));
    }
  }
}

/**
 * Resumes one tenant's stream from its last committed cursor. A cursor is
 * committed only after every change in its page has been applied, so a crash
 * cannot skip unapplied work. Changes are applied in server order.
 */
export async function syncFieldOpsDelta<T>(options: FieldOpsDeltaSyncOptions<T>): Promise<FieldOpsDeltaSyncResult> {
  requireScope(options.scope);
  const stream = requireStream(options.stream);
  const identity = syncIdentity(options.scope, stream);
  const current = inFlightDeltaSync.get(identity);
  if (current) return current;

  const runStartedAt = Date.now();
  const reportTelemetry = (event: Parameters<NonNullable<FieldOpsDeltaSyncOptions<T>["telemetry"]>>[0]) => {
    try { options.telemetry?.(event); } catch { /* telemetry cannot change sync truth */ }
  };
  let retryCount = 0;
  const run = (async (): Promise<FieldOpsDeltaSyncResult> => {
    const pageSize = boundedInteger(options.pageSize, DEFAULT_PAGE_SIZE, 1, 500);
    const maxPages = boundedInteger(options.maxPages, DEFAULT_MAX_PAGES, 1, 1_000);
    const previousWatermark = await readWatermark(options.store, options.scope, stream);
    let watermark = previousWatermark;
    let pages = 0;
    let received = 0;
    let applied = 0;
    let skippedDuplicates = 0;
    let complete = false;
    const seen = new Set<string>();
    const seenPageWatermarks = new Set<string>();

    while (pages < maxPages) {
      abortIfNeeded(options.signal);
      await options.assertCurrent?.();
      const page = await readWithRetry(
        () => options.read({ watermark, limit: pageSize, signal: options.signal }),
        {
          ...options,
          shouldRetry: error => {
            const shouldRetry = options.shouldRetry?.(error) ?? true;
            if (shouldRetry) retryCount += 1;
            return shouldRetry;
          },
        },
      );
      if (!page || typeof page !== "object" || !Array.isArray(page.changes) || typeof page.watermark !== "string") {
        throw new Error("FieldOps sync response is invalid; retained data was not changed.");
      }
      if (page.changes.length > 0 && (page.watermark === watermark || seenPageWatermarks.has(page.watermark))) {
        throw new Error("FieldOps sync returned a repeated watermark.");
      }
      seenPageWatermarks.add(page.watermark);
      pages += 1;
      received += page.changes.length;

      for (const change of page.changes) {
        abortIfNeeded(options.signal);
        await options.assertCurrent?.();
        const key = options.dedupeKey?.(change);
        if (key !== undefined && key !== null && key !== "") {
          if (seen.has(key)) {
            skippedDuplicates += 1;
            continue;
          }
          seen.add(key);
        }
        await options.apply(change);
        applied += 1;
      }

      // The server cursor is opaque. It is committed after the ordered page,
      // and never overwritten by a failed apply or a changed identity.
      await options.assertCurrent?.();
      if (page.watermark !== watermark) {
        await writeWatermark(options.store, options.scope, stream, page.watermark);
        watermark = page.watermark;
      }
      if (page.hasMore === false || page.changes.length === 0) {
        complete = true;
        break;
      }
      if (page.hasMore !== true && page.changes.length < pageSize) {
        complete = true;
        break;
      }
    }

    if (!complete) throw new Error("FieldOps sync exceeded its page limit; retained data was not changed.");
    const result = { previousWatermark, watermark, pages, received, applied, skippedDuplicates };
    reportTelemetry({
      event_type: "mobile.sync",
      captured_at: new Date().toISOString(),
      metadata: { stream, pages, received, applied, skippedDuplicates },
      network_state: options.telemetryDimensions?.networkState ?? "unknown",
      offline: options.telemetryDimensions?.networkState === "offline",
      sync_state: "success",
      sync_duration_ms: Math.max(0, Date.now() - runStartedAt),
      retry_count: retryCount,
      ...(options.telemetryDimensions?.deviceCohort ? { device_cohort: options.telemetryDimensions.deviceCohort } : {}),
      ...(options.telemetryDimensions?.appVersion ? { app_version: options.telemetryDimensions.appVersion } : {}),
      ...(options.telemetryDimensions?.traceparent ? { traceparent: options.telemetryDimensions.traceparent } : {}),
    });
    return result;
  })().catch(error => {
    try {
      reportTelemetry({
        event_type: "mobile.sync",
        captured_at: new Date().toISOString(),
        metadata: { stream, error: error instanceof Error ? error.name : "unknown" },
        network_state: options.telemetryDimensions?.networkState ?? "unknown",
        offline: options.telemetryDimensions?.networkState === "offline",
        sync_state: "failure",
        sync_duration_ms: Math.max(0, Date.now() - runStartedAt),
        retry_count: retryCount,
        ...(options.telemetryDimensions?.deviceCohort ? { device_cohort: options.telemetryDimensions.deviceCohort } : {}),
        ...(options.telemetryDimensions?.appVersion ? { app_version: options.telemetryDimensions.appVersion } : {}),
        ...(options.telemetryDimensions?.traceparent ? { traceparent: options.telemetryDimensions.traceparent } : {}),
      });
    } catch {
      // Telemetry must never mask the sync failure.
    }
    throw error;
  });

  inFlightDeltaSync.set(identity, run);
  try {
    return await run;
  } finally {
    if (inFlightDeltaSync.get(identity) === run) inFlightDeltaSync.delete(identity);
  }
}

/**
 * Stable local identity for a queued action. It is intentionally a local
 * opaque hash and never sends or logs the action payload.
 */
export function createFieldOpsOutboxEntryId(input: Pick<OutboxEnqueueInput, "rpc" | "args" | "transport" | "id">): string {
  if (input.id?.trim()) return input.id;
  const explicit = input.args.p_idempotency_key ?? input.args.retry_key ?? input.args.idempotency_key;
  const material = explicit === undefined
    ? `${input.rpc}\u0000${input.transport ?? "rpc"}\u0000${stableStringify(input.args)}`
    : `${input.rpc}\u0000${input.transport ?? "rpc"}\u0000key:${String(explicit)}`;
  let hash = 2_166_136_261;
  for (let index = 0; index < material.length; index += 1) {
    hash ^= material.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619) >>> 0;
  }
  return `fieldops-outbox-${hash.toString(16).padStart(8, "0")}`;
}

export function withFieldOpsOutboxDedupeId(input: OutboxEnqueueInput): OutboxEnqueueInput {
  return { ...input, id: createFieldOpsOutboxEntryId(input) };
}

/** Deduplicates a burst while preserving the first-seen ordering of writes. */
export function coalesceFieldOpsOutboxBatch(inputs: readonly OutboxEnqueueInput[]): OutboxEnqueueInput[] {
  const seen = new Set<string>();
  const batch: OutboxEnqueueInput[] = [];
  for (const input of inputs) {
    const entry = withFieldOpsOutboxDedupeId(input);
    if (seen.has(entry.id!)) continue;
    seen.add(entry.id!);
    batch.push(entry);
  }
  return batch;
}

/** Writes a coalesced batch one row at a time so durable ordering is retained. */
export async function enqueueFieldOpsOutboxBatch(
  store: Pick<OutboxStore, "enqueue">,
  inputs: readonly OutboxEnqueueInput[],
): Promise<OutboxEntry[]> {
  const result: OutboxEntry[] = [];
  for (const input of coalesceFieldOpsOutboxBatch(inputs)) result.push(await store.enqueue(input));
  return result;
}

export type FieldOpsSyncScheduler<T, TInput = void> = {
  readonly schedule: (input?: TInput) => Promise<T>;
};

/** Coalesces reconnect/timer/manual triggers and starts work off the render turn. */
export function createFieldOpsSyncScheduler<T, TInput = void>(run: (input: TInput) => Promise<T>): FieldOpsSyncScheduler<T, TInput> {
  let scheduled: Promise<T> | null = null;
  let pendingInput: TInput | undefined;
  return {
    schedule: (input?: TInput) => {
      pendingInput = input;
      if (scheduled) return scheduled;
      scheduled = new Promise<T>((resolve, reject) => {
        setTimeout(() => {
          void run(pendingInput as TInput).then(resolve, reject).finally(() => { scheduled = null; });
        }, 0);
      });
      // Fire-and-forget callers (network listeners and timers) must not turn a
      // handled sync error into an unhandled rejection. The returned promise
      // still rejects for callers that explicitly await it.
      void scheduled.catch(() => undefined);
      return scheduled;
    },
  };
}
