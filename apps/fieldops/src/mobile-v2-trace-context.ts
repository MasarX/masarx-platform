// Mobile V2 trace-context helper — RN-compatible parallel of
// `scripts/utils/trace-context.js` (which is Node CommonJS and not bundleable
// into the FE). Produces a W3C-format `traceparent` plus a UUID
// `correlation_id` per RPC call so mobile decisions can be linked back to
// `decision_log` rows server-side and to other surfaces in the trace stream.
//
// Closes the engineering audit's MINOR follow-up:
//   "callRpc still calls client.rpc(name, params) directly with no
//    x-correlation-id / traceparent headers. AGENTS.md trace-context
//    end-to-end propagation applies to scripts; mobile-FE propagation is a
//    follow-up."
//
// supabase-js v2 does not expose a per-call HTTP header hook, so we publish
// the correlation_id + traceparent via:
//   1. The existing `p_idempotency_key` body parameter — server-side already
//      maps it to `decision_log.correlation_id` (see
//      202605120300_fieldops_mobile_v2_write_rpcs_pack_v1.sql:245).
//   2. A structured console.debug event under tag MV2-RPC so the local
//      log stream picks it up and aggregators can group by traceId.
//
// All helpers are pure; safe to import from any RN target (Web / iOS /
// Android via Hermes).

import { sanitizeMobileLogRecord } from "./mobile-log-redaction";

/** RFC 4122 UUID v4 string. */
export type MobileV2Uuid = string;

/** W3C traceparent string: `00-<traceId>-<parentId>-<flags>`. */
export type MobileV2Traceparent = string;

export interface MobileV2TraceContext {
  readonly correlationId: MobileV2Uuid;
  readonly traceId: string;
  readonly parentId: string;
  readonly traceparent: MobileV2Traceparent;
}

/** Headers for one outbound mobile call. A new context should be created for
 * each call so retries can be correlated without reusing a span id. */
export type MobileV2TraceHeaders = Readonly<{
  traceparent: string;
  "x-correlation-id": MobileV2Uuid;
}>;

const UUID_CANONICAL_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

export function isValidMobileV2Uuid(value: unknown): value is MobileV2Uuid {
  return typeof value === "string" && UUID_CANONICAL_RE.test(value.trim());
}

export function requireValidMobileV2Uuid(value: unknown): MobileV2Uuid {
  if (!isValidMobileV2Uuid(value)) throw new Error("Invalid mobile correlation id");
  return value.trim().toLowerCase();
}

/** Validate a W3C traceparent before it crosses a transport boundary. */
export function isValidMobileV2Traceparent(value: unknown): value is MobileV2Traceparent {
  if (typeof value !== "string") return false;
  const match = TRACEPARENT_RE.exec(value.trim());
  return match !== null && !/^0+$/.test(match[1]!) && !/^0+$/.test(match[2]!);
}

export function requireValidMobileV2Traceparent(value: unknown): MobileV2Traceparent {
  if (!isValidMobileV2Traceparent(value)) throw new Error("Invalid mobile traceparent");
  return value.trim().toLowerCase();
}

/** Generate a random RFC 4122 v4 UUID. Hermes (RN 0.74+) ships
 *  crypto.randomUUID; we fall back to a getRandomValues path for older
 *  environments (Jest jsdom, legacy RN). */
export function newMobileV2Uuid(): MobileV2Uuid {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  let bytes: Uint8Array;
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    bytes = crypto.getRandomValues(new Uint8Array(16));
  } else {
    bytes = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Convert a canonical UUID into a 32-char hex trace-id (W3C). */
export function uuidToTraceId(uuid: MobileV2Uuid): string {
  if (!UUID_CANONICAL_RE.test(uuid)) {
    throw new Error(`uuidToTraceId: not a canonical UUID: ${uuid}`);
  }
  return uuid.replace(/-/g, "").toLowerCase();
}

/** Generate a 16-char hex span/parent id (random). */
export function newSpanId(): string {
  let bytes: Uint8Array;
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    bytes = crypto.getRandomValues(new Uint8Array(8));
  } else {
    bytes = new Uint8Array(8);
    for (let i = 0; i < 8; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Build a complete trace context for one RPC invocation. */
export function newMobileV2TraceContext(): MobileV2TraceContext {
  const correlationId = newMobileV2Uuid();
  const traceId = uuidToTraceId(correlationId);
  const parentId = newSpanId();
  const flags = "01"; // sampled
  return Object.freeze({
    correlationId,
    traceId,
    parentId,
    traceparent: `00-${traceId}-${parentId}-${flags}`,
  });
}

/** Build the W3C trace headers for a single FieldOps request. */
export function createMobileV2TraceHeaders(
  context: MobileV2TraceContext = newMobileV2TraceContext(),
): MobileV2TraceHeaders {
  const traceparent = requireValidMobileV2Traceparent(context.traceparent);
  const correlationId = requireValidMobileV2Uuid(context.correlationId);
  return Object.freeze({
    traceparent,
    "x-correlation-id": correlationId,
  });
}

/** Merge per-call trace headers without discarding caller-provided headers. */
export function injectMobileV2TraceHeaders(
  headers: HeadersInit | undefined,
  context: MobileV2TraceContext = newMobileV2TraceContext(),
): Record<string, string> {
  const merged: Record<string, string> = {};
  if (headers !== undefined) {
    if (typeof Headers !== "undefined" && headers instanceof Headers) {
      headers.forEach((value, key) => { merged[key] = value; });
    } else if (Array.isArray(headers)) {
      for (const [key, value] of headers) merged[String(key)] = String(value);
    } else {
      for (const [key, value] of Object.entries(headers)) merged[key] = String(value);
    }
  }
  for (const key of Object.keys(merged)) {
    const normalized = key.toLowerCase();
    if (normalized === "traceparent" || normalized === "x-correlation-id") delete merged[key];
  }
  const traceHeaders = createMobileV2TraceHeaders(context);
  merged.traceparent = traceHeaders.traceparent;
  merged["x-correlation-id"] = traceHeaders["x-correlation-id"];
  return merged;
}

/** RequestInit helper for transports that expose per-call headers. */
export function withMobileV2TraceHeaders(
  init: RequestInit = {},
  context: MobileV2TraceContext = newMobileV2TraceContext(),
): RequestInit {
  return { ...init, headers: injectMobileV2TraceHeaders(init.headers, context) };
}

/** Emit a structured trace event to the local log stream. Tag is
 *  `MV2-RPC` so aggregators can group/filter cleanly. Sensitive values
 *  (auth tokens, signed URLs) should never be passed — caller is
 *  responsible for upstream redaction. */
export type MobileV2TraceEventStep =
  | "rpc.start"
  | "rpc.end"
  | "rpc.error"
  | "rpc.outbox.enqueued"
  | "rpc.outbox.enqueue_failed"
  | "rpc.outbox.drain.start"
  | "rpc.outbox.drain.end"
  | "rpc.outbox.drain.error"
  | "rpc.outbox.drain.skipped_policy"
  | "rpc.outbox.drain.policy_error"
  | "loader.submit.press"
  | "loader.submit.blocked"
  | "loader.submit.route_load.start"
  | "loader.submit.route_load.readback"
  | "stop_scan.result";

export function emitMobileV2TraceEvent(
  step: MobileV2TraceEventStep,
  fields: Readonly<Record<string, unknown>>,
): void {
  // Use console.debug so RN's prod log filter can suppress these by level
  // without losing them in development. Single-line JSON keeps the stream
  // grep-friendly.
  try {
    const safeFields = sanitizeMobileLogRecord(fields as Record<string, unknown>, { depth: 2 });
    // eslint-disable-next-line no-console
    console.debug(
      "MV2-RPC",
      JSON.stringify({ step, ...safeFields, ts: new Date().toISOString() }),
    );
  } catch {
    /* never propagate a logging failure into the caller */
  }
}
