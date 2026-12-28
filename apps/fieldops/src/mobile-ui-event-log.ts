import {
  redactMobileLogText,
  sanitizeMobileLogRecord,
  sanitizeMobileLogValue,
} from "./mobile-log-redaction";

type JsonRecord = Record<string, unknown>;

export type MobileUiEventLogResult = {
  readonly status:
    | "synced"
    | "queued_offline"
    | "queued_pending_sync"
    | "retryable_failure"
    | "readback_mismatch";
  readonly eventCount: number;
  readonly recordedAt: string;
  readonly eventType: string | null;
};

function asRecord(value: unknown): JsonRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as JsonRecord;
}

function coerceText(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || null;
  }
  return null;
}

export function normalizeMobileUiEvent(input: JsonRecord): JsonRecord | null {
  const eventType = coerceText(input.type) ?? coerceText(input.event_type);
  if (!eventType) return null;

  const meta = sanitizeMobileLogRecord({
    ...asRecord(input.meta),
    ...asRecord(input.metadata),
  }, { depth: 3 });
  const capturedAt = coerceText(input.captured_at);
  if (capturedAt && !("captured_at" in meta)) {
    meta.captured_at = capturedAt;
  }
  const rawMessage = coerceText(input.message);
  const rawContext = coerceText(input.context);

  return {
    type: eventType,
    context: rawContext ? String(sanitizeMobileLogValue(rawContext, {}, "context")) : undefined,
    name: coerceText(input.name) ?? undefined,
    message: rawMessage ? redactMobileLogText(rawMessage) : undefined,
    digest: coerceText(input.digest) ?? undefined,
    meta,
  };
}

export function normalizeMobileUiEvents(events: ReadonlyArray<JsonRecord>): JsonRecord[] {
  return events
    .map((event) => normalizeMobileUiEvent(event))
    .filter((event): event is JsonRecord => event !== null);
}

/**
 * Sanitizes UI log events before outbox enqueue (`ui_log_events_v1`) using the same
 * PII/credential filter while preserving the caller's envelope keys (`event_type`/`metadata` or `type`/`meta`).
 */
export function sanitizeMobileUiEventForEnqueue(input: JsonRecord): JsonRecord | null {
  const eventType = coerceText(input.type) ?? coerceText(input.event_type);
  if (!eventType) return null;

  const out: JsonRecord = {};
  if (coerceText(input.type)) out.type = coerceText(input.type);
  if (coerceText(input.event_type)) out.event_type = coerceText(input.event_type);
  if (coerceText(input.captured_at)) out.captured_at = coerceText(input.captured_at);
  if (coerceText(input.context)) {
    out.context = sanitizeMobileLogValue(coerceText(input.context), {}, "context");
  }
  if (coerceText(input.name)) out.name = coerceText(input.name);
  if (coerceText(input.digest)) out.digest = coerceText(input.digest);
  if (coerceText(input.message)) {
    out.message = redactMobileLogText(coerceText(input.message)!);
  }
  if (input.metadata && typeof input.metadata === "object" && !Array.isArray(input.metadata)) {
    out.metadata = sanitizeMobileLogRecord(input.metadata as JsonRecord, { depth: 3 });
  }
  if (input.meta && typeof input.meta === "object" && !Array.isArray(input.meta)) {
    out.meta = sanitizeMobileLogRecord(input.meta as JsonRecord, { depth: 3 });
  }
  return out;
}

export function sanitizeMobileUiEventsForEnqueue(events: ReadonlyArray<JsonRecord>): JsonRecord[] {
  return events
    .map((event) => sanitizeMobileUiEventForEnqueue(event))
    .filter((event): event is JsonRecord => event !== null);
}

export function firstMobileUiEventType(events: ReadonlyArray<JsonRecord>): string | null {
  for (const event of events) {
    const eventType = coerceText(event.type) ?? coerceText(event.event_type);
    if (eventType) return eventType;
  }
  return null;
}

export function resolveMobileUiEventLogReadback(input: {
  readonly data: unknown;
  readonly expectedEventCount: number;
  readonly recordedAt: string;
  readonly eventType: string | null;
}): MobileUiEventLogResult {
  const rawCount = typeof input.data === "number" ? input.data : Number(input.data ?? 0);
  const eventCount = Number.isFinite(rawCount) ? rawCount : 0;
  return {
    status: eventCount >= input.expectedEventCount ? "synced" : "readback_mismatch",
    eventCount,
    recordedAt: input.recordedAt,
    eventType: input.eventType,
  };
}
