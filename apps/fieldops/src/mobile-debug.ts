import { emitMobileV2RpcTrace } from "./mobile-v2-trace-context";
import { redactOutboxErrorText } from "@masarx/mobile-core";
import { redactMobileLogText, sanitizeMobileLogValue } from "./mobile-log-redaction";
import { bufferMobileTelemetryEvent } from "./mobile-telemetry";

const MOBILE_DEBUG_FAILURE_EVENT = "mobile.debug_failure";

// HTTP completion is transport evidence, not business-operation acceptance.
export function logMobileRequestTrace(event: import("@masarx/auth/mobile").MobileRequestTraceEvent) {
  emitMobileV2RpcTrace(event);
  if (event.url.endsWith("/rest/v1/rpc/ingest_fieldops_mobile_telemetry_v1")) return;
  void bufferMobileTelemetryEvent({
    traceparent: event.traceparent,
    event_type: "mobile.http." + event.phase,
    captured_at: new Date().toISOString(),
    metadata: {
      method: event.method, url: event.url, correlationId: event.correlationId,
      traceparent: event.traceparent, status: event.status ?? null,
      durationMs: event.durationMs ?? null,
    },
  }).catch(() => { /* Telemetry must not affect transport. */ });
}

type MobileGlobalErrorUtils = {
  getGlobalHandler?: () => ((error: unknown, isFatal?: boolean) => void) | undefined;
  setGlobalHandler?: (handler: (error: unknown, isFatal?: boolean, details?: unknown) => void) => void;
};

type MobileUnhandledRejectionEvent = {
  reason?: unknown;
  promise?: unknown;
  preventDefault?: () => void;
};

type MobileCrashHandlerDisposer = () => void;
type MobileUnhandledRejectionDisposer = () => void;

export type MobileDebugFailure = {
  event: string;
  context: string;
  message: string;
  timestamp: string;
  namespace: string;
};

export type MobileCrashContext = {
  isFatal?: boolean;
  details?: unknown;
};

const DEBUG_CREDENTIAL_KEY_RE =
  /token|secret|password|passwd|pwd|authorization|cookie|apikey|api_key|jwt|credential/i;

function hasCredentialKey(value: unknown, depth = 3, seen = new WeakSet<object>()): boolean {
  if (!value || typeof value !== "object" || depth < 0) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.some((item) => hasCredentialKey(item, depth - 1, seen));
    let keys: string[];
    try {
      keys = Object.keys(value as Record<string, unknown>);
    } catch {
      return false;
    }
    for (const key of keys) {
      if (DEBUG_CREDENTIAL_KEY_RE.test(key)) return true;
      let entry: unknown;
      try {
        entry = (value as Record<string, unknown>)[key];
      } catch {
        continue;
      }
      if (hasCredentialKey(entry, depth - 1, seen)) return true;
    }
    return false;
  } finally {
    seen.delete(value);
  }
}

export function normalizeDebugMessage(error: unknown): string {
  if (error instanceof Error) {
    return redactMobileLogText(`${error.message}${error.stack ? `\n${error.stack}` : ""}`);
  }
  if (error && typeof error === "object") {
    try {
      if (hasCredentialKey(error)) {
        const rawRedacted = redactOutboxErrorText(JSON.stringify(error));
        if (rawRedacted.startsWith("[REDACTED:")) return rawRedacted;
      }
      const sanitized = sanitizeMobileLogValue(error, {
        depth: 3,
        dropKeys: ["details"],
      });
      return redactMobileLogText(JSON.stringify(sanitized));
    } catch {
      return redactMobileLogText(String(error));
    }
  }
  return redactMobileLogText(String(error));
}

export function buildDebugFailurePayload(
  context: string,
  error: unknown,
  namespace: string
): MobileDebugFailure {
  return {
    event: MOBILE_DEBUG_FAILURE_EVENT,
    namespace,
    context,
    message: normalizeDebugMessage(error),
    timestamp: new Date().toISOString(),
  };
}

export function logDebugFailure(context: string, error: unknown, namespace = "fieldops") {
  const payload = buildDebugFailurePayload(context, error, namespace);
  if (typeof __DEV__ !== "undefined" && __DEV__) {
    console.warn(`[${namespace}]`, payload);
  }

  void bufferMobileTelemetryEvent(
    {
      event_type: payload.event,
      captured_at: payload.timestamp,
      metadata: {
        namespace: payload.namespace,
        context: payload.context,
        message: payload.message,
      },
    },
    { preSanitizedKeys: ["message"] },
  );
}

const reportedUncataloguedKeys = new Set<string>();

/**
 * A server row key with no FieldOps catalog label (a new tile id or stage): report it once per key, so the caller can
 * show the row's own text as a last resort. Callers use the catalog whenever it has the key.
 */
export function reportUncataloguedLabel(context: string, key: string): void {
  const id = `${context}:${key}`;
  if (reportedUncataloguedKeys.has(id)) return;
  reportedUncataloguedKeys.add(id);
  logDebugFailure(context, `No catalog label for key "${key}"`);
}

export function installGlobalCrashHandler(
  callback: (error: unknown, context: MobileCrashContext) => void
): MobileCrashHandlerDisposer | null {
  const errorUtils = (globalThis as { ErrorUtils?: MobileGlobalErrorUtils }).ErrorUtils;
  if (!errorUtils?.setGlobalHandler || !errorUtils.getGlobalHandler) {
    return null;
  }

  const previous = errorUtils.getGlobalHandler();
  errorUtils.setGlobalHandler((error, isFatal, details) => {
    callback(error, { isFatal, details });
    if (previous) {
      previous(error as Error, isFatal as boolean);
    }
  });

  return () => {
    if (errorUtils.setGlobalHandler) {
      errorUtils.setGlobalHandler(previous ?? (() => undefined));
    }
  };
}

export function installUnhandledRejectionHandler(
  callback: (reason: unknown, promise?: unknown) => void
): MobileUnhandledRejectionDisposer | null {
  const globalError = globalThis as {
    addEventListener?: (type: string, listener: (event: MobileUnhandledRejectionEvent) => void) => void;
    removeEventListener?: (
      type: string,
      listener: (event: MobileUnhandledRejectionEvent) => void
    ) => void;
    onunhandledrejection?: (event: unknown) => void;
  };

  const listener = (event: MobileUnhandledRejectionEvent) => {
    callback(event?.reason, event?.promise);
    if (typeof event.preventDefault === "function") {
      event.preventDefault();
    }
  };

  if (
    typeof globalError.addEventListener === "function" &&
    typeof globalError.removeEventListener === "function"
  ) {
    globalError.addEventListener("unhandledrejection", listener);
    return () => {
      globalError.removeEventListener?.("unhandledrejection", listener);
    };
  }

  if (!("onunhandledrejection" in globalError)) {
    return null;
  }

  const previous = globalError.onunhandledrejection;
  globalError.onunhandledrejection = (event: unknown) => {
    const parsedEvent = event as MobileUnhandledRejectionEvent;
    listener(parsedEvent);
    if (previous) {
      previous(event);
    }
  };

  return () => {
    globalError.onunhandledrejection = previous;
  };
}
