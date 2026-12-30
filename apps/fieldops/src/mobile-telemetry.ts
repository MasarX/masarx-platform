import { sanitizeMobileLogRecord } from "./mobile-log-redaction";
import {
  newMobileV2TraceContext,
  requireValidMobileV2Traceparent,
  type MobileV2TraceContext,
} from "./mobile-v2-trace-context";

export type MobileTelemetryEvent = {
  event_type: string;
  captured_at: string;
  metadata: Record<string, unknown>;
  idempotency_key?: string;
  device_cohort?: string;
  app_version?: string;
  network_state?: "online" | "offline" | "unknown";
  offline?: boolean;
  retry_count?: number;
  sync_state?: "success" | "failure" | "pending";
  outbox_state?: "success" | "failure" | "pending";
  sync_duration_ms?: number;
  outbox_depth?: number;
  traceparent?: string;
};

const TELEMETRY_KEY = "fieldops_telemetry_events_v1";
const MAX_EVENTS = 50;
const MAX_STRING_CHARS = 4000;
const TELEMETRY_REDACTION_DEPTH = 32;

type SecureStoreModule = {
  getItemAsync: (key: string) => Promise<string | null>;
  setItemAsync: (key: string, value: string) => Promise<void>;
  deleteItemAsync: (key: string) => Promise<void>;
};

const inMemoryTelemetry = {
  events: [] as MobileTelemetryEvent[],
};

function newTelemetryIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

let secureStorePromise: Promise<SecureStoreModule | null> | null = null;

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function truncateString(value: unknown, maxChars = MAX_STRING_CHARS): string | null {
  if (typeof value !== "string") return null;
  if (value.length <= maxChars) return value;
  return value.slice(0, maxChars);
}

function isTestRuntime(): boolean {
  const env = typeof process !== "undefined" ? process.env : null;
  if (!env) return false;
  if (env.JEST_WORKER_ID) return true;
  return String(env.NODE_ENV || "").trim().toLowerCase() === "test";
}

function getWebStorage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    if (!window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

async function loadSecureStore(): Promise<SecureStoreModule | null> {
  if (secureStorePromise) return secureStorePromise;
  secureStorePromise = (async () => {
    try {
      const mod = (await import("expo-secure-store")) as unknown as Partial<SecureStoreModule>;
      if (
        typeof mod.getItemAsync !== "function" ||
        typeof mod.setItemAsync !== "function" ||
        typeof mod.deleteItemAsync !== "function"
      ) {
        return null;
      }
      return mod as SecureStoreModule;
    } catch {
      return null;
    }
  })();
  return secureStorePromise;
}

function normalizeEvent(
  value: unknown,
  options: { preSanitizedKeys?: ReadonlyArray<string> } = {},
): MobileTelemetryEvent | null {
  const input = asRecord(value);
  const eventType = truncateString(input.event_type);
  const capturedAt = truncateString(input.captured_at) ?? new Date().toISOString();
  if (!eventType) return null;
  const metadata = asRecord(input.metadata);
  const safeMetadata = sanitizeMobileLogRecord(metadata, {
    // Telemetry is the durable and outbound trust boundary. Walk unknown
    // nested values deeply enough to redact their keys and free text instead
    // of relying on the server's smaller allowlist as a second scrubber.
    depth: TELEMETRY_REDACTION_DEPTH,
    maxStringChars: MAX_STRING_CHARS,
    maxKeyChars: 120,
  });
  const safeScalar = (value: string): string => {
    const sanitized = sanitizeMobileLogRecord({ value }).value;
    return typeof sanitized === "string" && sanitized ? sanitized : value;
  };
  const requestedTraceparent = truncateString(input.traceparent, 160);
  let traceparent: string | undefined;
  if (requestedTraceparent) {
    try {
      traceparent = requireValidMobileV2Traceparent(requestedTraceparent);
    } catch {
      // Invalid caller-supplied trace context is never persisted or sent.
    }
  }
  const rawIdempotencyKey = truncateString(input.idempotency_key, 160);
  const output: MobileTelemetryEvent = {
    event_type: safeScalar(eventType),
    captured_at: safeScalar(capturedAt),
    metadata: safeMetadata,
    idempotency_key: rawIdempotencyKey ? safeScalar(rawIdempotencyKey) : newTelemetryIdempotencyKey(),
  };
  const dimensions = ["device_cohort", "app_version", "network_state", "sync_state", "outbox_state"] as const;
  for (const key of dimensions) {
    const value = truncateString(input[key], 160);
    if (value) (output as Record<string, unknown>)[key] = safeScalar(value);
  }
  if (traceparent) output.traceparent = traceparent;
  const boundedNumbers = ["retry_count", "sync_duration_ms", "outbox_depth"] as const;
  for (const key of boundedNumbers) {
    const value = input[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      (output as Record<string, unknown>)[key] = Math.floor(value);
    }
  }
  if (typeof input.offline === "boolean") output.offline = input.offline;
  return output;
}

function normalizeEvents(value: unknown): MobileTelemetryEvent[] {
  if (!Array.isArray(value)) return [];
  const out: MobileTelemetryEvent[] = [];
  for (const entry of value) {
    const normalized = normalizeEvent(entry);
    if (normalized) out.push(normalized);
  }
  return out;
}

async function readStoredEvents(): Promise<MobileTelemetryEvent[]> {
  try {
    const webStorage = getWebStorage();
    if (webStorage) {
      const raw = webStorage.getItem(TELEMETRY_KEY);
      if (!raw) return [];
      return normalizeEvents(JSON.parse(raw));
    }

    if (isTestRuntime()) {
      return inMemoryTelemetry.events.slice();
    }

    const secureStore = await loadSecureStore();
    if (!secureStore) return [];
    const raw = await secureStore.getItemAsync(TELEMETRY_KEY);
    if (!raw) return [];
    return normalizeEvents(JSON.parse(raw));
  } catch {
    return [];
  }
}

async function writeStoredEvents(events: MobileTelemetryEvent[]) {
  const payload = JSON.stringify(events.slice(-MAX_EVENTS));
  const webStorage = getWebStorage();
  if (webStorage) {
    try {
      webStorage.setItem(TELEMETRY_KEY, payload);
    } catch {
      // Ignore.
    }
    return;
  }

  if (isTestRuntime()) {
    inMemoryTelemetry.events = normalizeEvents(events).slice(-MAX_EVENTS);
    return;
  }

  const secureStore = await loadSecureStore();
  if (!secureStore) return;
  try {
    await secureStore.setItemAsync(TELEMETRY_KEY, payload);
  } catch {
    // Ignore.
  }
}

async function clearStoredEvents() {
  const webStorage = getWebStorage();
  if (webStorage) {
    try {
      webStorage.removeItem(TELEMETRY_KEY);
    } catch {
      // Ignore.
    }
    return;
  }

  if (isTestRuntime()) {
    inMemoryTelemetry.events = [];
    return;
  }

  const secureStore = await loadSecureStore();
  if (!secureStore) return;
  try {
    await secureStore.deleteItemAsync(TELEMETRY_KEY);
  } catch {
    // Ignore.
  }
}

// ponytail: Serialize this JS runtime only; SecureStore is not a cross-process
// transaction or an audit ledger. The existing bounded diagnostic cap still applies.
let telemetryOperation: Promise<void> = Promise.resolve();

function serializeTelemetry<T>(operation: () => Promise<T>): Promise<T> {
  const result = telemetryOperation.then(operation);
  telemetryOperation = result.then(() => undefined, () => undefined);
  return result;
}

export function clearMobileTelemetryEvents(): Promise<void> {
  return serializeTelemetry(clearStoredEvents);
}

export function bufferMobileTelemetryEvent(
  event: MobileTelemetryEvent,
  options: { preSanitizedKeys?: ReadonlyArray<string> } = {},
): Promise<void> {
  const normalized = normalizeEvent(event, options);
  if (!normalized) return Promise.resolve();
  return serializeTelemetry(async () => {
    const existing = await readStoredEvents();
    existing.push(normalized);
    await writeStoredEvents(existing);
  });
}

export function flushMobileTelemetryEvents(params: {
  enqueue: (events: MobileTelemetryEvent[]) => Promise<void>;
}): Promise<number> {
  return serializeTelemetry(async () => {
    const existing = await readStoredEvents();
    if (existing.length === 0) return 0;
    await params.enqueue(existing);
    await clearStoredEvents();
    return existing.length;
  });
}

export type FieldOpsTelemetryRpcClient = {
  rpc: (name: string, params: Record<string, unknown>) => PromiseLike<{
    data: unknown;
    error: { message?: string } | null;
  }>;
  schema?: (schema: "api") => FieldOpsTelemetryRpcClient;
};

/** Flushes the durable local queue through the authenticated, idempotent RPC. */
export function flushFieldOpsMobileTelemetryEvents(params: {
  supabase: FieldOpsTelemetryRpcClient;
  traceContext?: MobileV2TraceContext;
}): Promise<number> {
  let traceparent: string;
  try {
    traceparent = requireValidMobileV2Traceparent(
      (params.traceContext ?? newMobileV2TraceContext()).traceparent,
    );
  } catch (error) {
    return Promise.reject(error);
  }
  const client = typeof params.supabase.schema === "function"
    ? params.supabase.schema("api")
    : params.supabase;
  return flushMobileTelemetryEvents({
    enqueue: async events => {
      const { error } = await client.rpc("ingest_fieldops_mobile_telemetry_v1", {
        p_events: events.map(event => ({ ...event, traceparent })),
      });
      if (error) throw new Error(error.message || "FieldOps mobile telemetry ingestion failed");
    },
  });
}
