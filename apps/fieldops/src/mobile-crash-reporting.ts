import * as Sentry from "@sentry/react-native";

import type { MobileRequestFailureContext } from "@masarx/auth/mobile";

import { normalizeDebugMessage } from "./mobile-debug";
import {
  isSensitiveMobileLogKey,
  redactMobileLogText,
  sanitizeMobileLogRecord,
  sanitizeMobileLogUrl,
} from "./mobile-log-redaction";

type MobileCrashReportingInitParams = {
  dsn: string | null | undefined;
  environment?: string | null | undefined;
  release?: string | null | undefined;
  enabledInDev?: boolean;
};

type MobileCrashReportingUser = {
  id: string;
  email?: string | null;
};

let crashReportingInitialized = false;
let crashReportingEnabled = false;

function coerceString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

const SAFE_SENTRY_NAMED_CONTEXTS = new Set(["os", "runtime", "browser", "app", "device"]);

function redactDiagnosticData(
  data: Record<string, unknown>,
  depth = 2,
  preserveKeys?: ReadonlyArray<string>,
): Record<string, unknown> {
  return sanitizeMobileLogRecord(data, {
    depth,
    ...(preserveKeys ? { preserveKeys } : {}),
  });
}

function redactBreadcrumb(breadcrumb: Sentry.Breadcrumb): Sentry.Breadcrumb {
  if (!breadcrumb) return breadcrumb;
  const next: Sentry.Breadcrumb = { ...breadcrumb };
  if (typeof next.message === "string") {
    next.message = redactMobileLogText(next.message);
  }
  if (typeof next.category === "string" && /auth/i.test(next.category)) {
    next.data = {};
  }
  if (next.data && typeof next.data === "object") {
    next.data = redactDiagnosticData(next.data);
  }
  return next;
}

function redactUser(user: Sentry.User): Sentry.User {
  const id = coerceString(user.id);
  return id ? { id } : {};
}

function redactTags(tags: Record<string, unknown>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(tags)) {
    if (isSensitiveMobileLogKey(key)) continue;
    if (typeof value === "string") out[key] = redactMobileLogText(value);
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
  }
  return out;
}

function redactContexts(contexts: Record<string, Record<string, unknown> | undefined>): Record<string, Record<string, unknown> | undefined> {
  const out: Record<string, Record<string, unknown> | undefined> = {};
  for (const [key, value] of Object.entries(contexts)) {
    if (isSensitiveMobileLogKey(key)) continue;
    const preserveKeys = SAFE_SENTRY_NAMED_CONTEXTS.has(key.toLowerCase()) ? ["name"] : undefined;
    out[key] =
      value && typeof value === "object"
        ? redactDiagnosticData(value, 2, preserveKeys)
        : value;
  }
  return out;
}

function redactErrorEvent(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  const next: Sentry.ErrorEvent = { ...event };

  if (next.user && typeof next.user === "object") {
    next.user = redactUser(next.user);
  }

  if (next.request) {
    // Never send request headers/cookies/body or URL query parameters.
    const { url, method } = next.request;
    next.request = {
      ...(url ? { url: sanitizeMobileLogUrl(url) } : {}),
      ...(method ? { method: redactMobileLogText(method) } : {}),
    };
  }

  if (typeof next.message === "string") {
    next.message = redactMobileLogText(next.message);
  }

  if (next.breadcrumbs) next.breadcrumbs = next.breadcrumbs.map(redactBreadcrumb);
  if (next.extra) next.extra = redactDiagnosticData(next.extra);
  if (next.contexts && typeof next.contexts === "object") {
    next.contexts = redactContexts(next.contexts as Record<string, Record<string, unknown> | undefined>);
  }
  if (next.tags && typeof next.tags === "object") {
    next.tags = redactTags(next.tags as Record<string, unknown>);
  }

  if (next.exception?.values) {
    next.exception = {
      ...next.exception,
      values: next.exception.values.map((value) => {
        const updated = { ...value };
        if (typeof updated.value === "string") updated.value = redactMobileLogText(updated.value);
        if (typeof updated.type === "string") updated.type = redactMobileLogText(updated.type);
        return updated;
      }),
    };
  }

  return next;
}

export function initMobileCrashReporting(params: MobileCrashReportingInitParams) {
  if (crashReportingInitialized) return crashReportingEnabled;
  crashReportingInitialized = true;

  const dsn = coerceString(params.dsn);
  const enabledInDev = params.enabledInDev === true;
  const shouldEnable = Boolean(dsn) && (enabledInDev || !__DEV__);
  if (!shouldEnable || !dsn) {
    crashReportingEnabled = false;
    return false;
  }

  crashReportingEnabled = true;
  Sentry.init({
    dsn,
    environment: coerceString(params.environment) ?? undefined,
    release: coerceString(params.release) ?? undefined,
    sendDefaultPii: false,
    enableNative: true,
    enableAutoSessionTracking: true,
    beforeBreadcrumb: redactBreadcrumb,
    beforeSend: redactErrorEvent,
  });

  Sentry.setTag("surface", "fieldops");
  Sentry.setTag("platform", "mobile");
  return true;
}

export function isMobileCrashReportingEnabled() {
  return crashReportingEnabled;
}

export function setMobileCrashReportingUser(user: MobileCrashReportingUser | null) {
  if (!crashReportingEnabled) return;
  if (!user) {
    Sentry.setUser(null);
    return;
  }
  Sentry.setUser({
    id: user.id,
  });
}

export function addMobileNetworkFailureBreadcrumb(context: MobileRequestFailureContext) {
  if (!crashReportingEnabled) return;
  Sentry.addBreadcrumb({
    category: "http",
    level: "error",
    message: `${context.method} ${sanitizeMobileLogUrl(context.url)}`,
    data: {
      status: context.status ?? null,
      statusText: context.statusText ?? null,
      correlationId: context.correlationId,
      traceparent: context.traceparent,
      ...(context.error ? { error: redactMobileLogText(context.error) } : {}),
    },
  });
}

export function captureMobileException(
  error: unknown,
  extra?: Record<string, unknown>,
  tags?: Record<string, string>
) {
  if (!crashReportingEnabled) return;
  const exception = error instanceof Error ? error : new Error(normalizeDebugMessage(error));
  Sentry.captureException(exception, {
    extra,
    tags,
  });
}
