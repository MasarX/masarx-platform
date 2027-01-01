import { newMobileV2Uuid } from "./mobile-v2-trace-context";
import { sanitizeMobileLogRecord } from "./mobile-log-redaction";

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

type SecureStoreModule = {
  getItemAsync: (key: string) => Promise<string | null>;
  setItemAsync: (key: string, value: string) => Promise<void>;
  deleteItemAsync: (key: string) => Promise<void>;
};

const inMemoryTelemetry = {
  events: [] as MobileTelemetryEvent[],
};

// Switch storage only between serialized operations. An in-flight flush must
// never clear the next account's queue or upload unowned pre-login diagnostics.
let storageKey = TELEMETRY_KEY;
let queueOwner: { organization_id: string; user_id: string } | null = null;
let scopeDimensions: Pick<MobileTelemetryEvent, "device_cohort" | "app_version"> = {};

export function bindMobileTelemetryScope(scope: {
  userId: string; organizationId: string; device_cohort: string; app_version?: string;
} | null) {
  return serializeTelemetry(async () => {
    storageKey = scope ? `${TELEMETRY_KEY}.${scope.organizationId}.${scope.userId}` : TELEMETRY_KEY;
    queueOwner = scope ? { organization_id: scope.organizationId, user_id: scope.userId } : null;
    scopeDimensions = scope ? { device_cohort: scope.device_cohort, app_version: scope.app_version } : {};
  });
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
    depth: 3,
    maxStringChars: MAX_STRING_CHARS,
    maxKeyChars: 120,
    ...(options.preSanitizedKeys ? { skipRedactionKeys: options.preSanitizedKeys } : {}),
  });
  const output: MobileTelemetryEvent = {
    ...scopeDimensions,
    event_type: eventType,
    captured_at: capturedAt,
    metadata: safeMetadata,
    idempotency_key: truncateString(input.idempotency_key, 160) ?? newMobileV2Uuid(),
  };
  const dimensions = ["device_cohort", "app_version", "network_state", "sync_state", "outbox_state", "traceparent"] as const;
  for (const key of dimensions) {
    const value = truncateString(input[key], 160);
    if (value) (output as Record<string, unknown>)[key] = value;
  }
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
      const raw = webStorage.getItem(storageKey);
      if (!raw) return [];
      return normalizeEvents(JSON.parse(raw));
    }

    if (isTestRuntime()) {
      return inMemoryTelemetry.events.slice();
    }

    const secureStore = await loadSecureStore();
    if (!secureStore) return [];
    const raw = await secureStore.getItemAsync(storageKey);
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
      webStorage.setItem(storageKey, payload);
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
    await secureStore.setItemAsync(storageKey, payload);
  } catch {
    // Ignore.
  }
}

async function clearStoredEvents() {
  const webStorage = getWebStorage();
  if (webStorage) {
    try {
      webStorage.removeItem(storageKey);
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
    await secureStore.deleteItemAsync(storageKey);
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
  return serializeTelemetry(async () => {
    const normalized = normalizeEvent(event, options);
    if (!normalized) return;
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
};

/** Flushes the durable local queue through the authenticated, idempotent RPC. */
export function flushFieldOpsMobileTelemetryEvents(params: {
  supabase: FieldOpsTelemetryRpcClient;
  assertCurrent: () => Promise<void>;
}): Promise<number> {
  return flushMobileTelemetryEvents({
    enqueue: async events => {
      if (!queueOwner) throw new Error("Mobile telemetry requires a signed-in owner");
      await params.assertCurrent();
      const { data, error } = await params.supabase.rpc("ingest_fieldops_mobile_telemetry_v1", {
        // Diagnostic messages, URLs and stacks stay on the device.
        p_events: events.map(({ metadata, ...event }) => ({
          ...event, ...queueOwner, metadata: { source: metadata.source, status: metadata.status },
        })),
      });
      if (error) throw new Error("FieldOps mobile telemetry ingestion failed");
      const { accepted, deduped, received } = asRecord(data);
      if (received !== events.length || typeof accepted !== "number" || typeof deduped !== "number" ||
          !Number.isSafeInteger(accepted) || !Number.isSafeInteger(deduped) ||
          accepted < 0 || deduped < 0 || accepted + deduped !== received) {
        throw new Error("Incomplete mobile telemetry acknowledgement");
      }
    },
  });
}
