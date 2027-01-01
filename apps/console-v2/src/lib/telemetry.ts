// telemetry.ts — production telemetry plumbing.
// Forwards web-vitals + ErrorBoundary catches + UI events to api.ui_log_event_v1.
// Development keeps the same no-console behavior as production.
// Sentry is opt-in via VITE_SENTRY_DSN — when set, errors and breadcrumbs are forwarded
// (but the SDK itself is dynamically imported only when DSN is set so the dev bundle stays small).
import type { Metric } from 'web-vitals';
import * as api from './api';
import { resolveRumRelease, sanitizeRumRoute } from '@masarx/ui/web-rum';

export interface TelemetryEvent {
  kind: string;
  // Free-form payload. Should not contain PII.
  payload: Record<string, unknown>;
  // Optional correlation. Useful for joining UI events to backend decision_log entries.
  correlation_id?: string;
}

const TELEMETRY_SENSITIVE_KEY_RE =
  /(?:pass(?:word|code)?|secret|token|api[_-]?key|authorization|cookie|jwt|private[_-]?key|signature|stack|(?:^|[_-])(?:email|e[_-]?mail|phone|mobile|tel(?:ephone)?|address|street|contact|full[_-]?name|first[_-]?name|last[_-]?name|customer[_-]?name|recipient[_-]?name|sender[_-]?name|driver[_-]?name|user[_-]?name|person[_-]?name|national[_-]?id|iqama|iban|card[_-]?number|date[_-]?of[_-]?birth|birth[_-]?date|dob|ssn|passport|medical|diagnosis|symptom|allerg(?:y|ies)|prescription|blood[_-]?type|disability|injury|illness|fit[_-]?to[_-]?drive|health[_-]?(?:status|detail|details|condition|note|notes|record|info|data|history))(?:$|[_-]))/i;
const TELEMETRY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TELEMETRY_TRACE_ID_RE = /^[0-9a-f]{32}$/i;
const TELEMETRY_TRACEPARENT_RE = /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i;
const TELEMETRY_PROTECTED_ID_SPAN_RE =
  /\b(?:[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})\b/gi;
const TELEMETRY_BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9+/=_-]+(?:\.[A-Za-z0-9_-]+)*/gi;
const TELEMETRY_JWT_RE = /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const TELEMETRY_PREFIXED_SECRET_RE =
  /\b(?:sk_(?:live|test)|rk_(?:live|test)|pk_(?:live|test)|whsec|sb_secret|sbp|gh[pousr]|github_pat|glpat|xox[baprs])[_-][A-Za-z0-9_-]{16,}\b/g;
const TELEMETRY_SECRET_PREFIX_RE =
  /^(?:sk|rk|pk|whsec|sb_secret|sb_publishable|sbp|gh[pousr]|github_pat|glpat|xox[baprs]|akia|aiza|sq0[a-z]{3})[_-]/i;
const TELEMETRY_SNAKE_SEGMENT_RE = /^(?:[a-z]{1,20}|[a-z]{1,12}\d{1,4}|\d{1,4}[a-z]{1,12}|\d{1,6})$/i;
const TELEMETRY_OPAQUE_TOKEN_RE = /[A-Za-z0-9+/=_-]{32,}/g;
const TELEMETRY_EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const TELEMETRY_PHONE_RE =
  /(^|[^A-Za-z0-9_\u0660-\u0669\u06F0-\u06F9-])((?:\+|[0\u0660\u06F0]{2})[ \t\u00A0]?[0-9\u0660-\u0669\u06F0-\u06F9][0-9\u0660-\u0669\u06F0-\u06F9 \t\u00A0().-]{6,18}[0-9\u0660-\u0669\u06F0-\u06F9]|[0\u0660\u06F0][5\u0665\u06F5][0-9\u0660-\u0669\u06F0-\u06F9 \t\u00A0-]{7,12}[0-9\u0660-\u0669\u06F0-\u06F9]|[9\u0669\u06F9][6\u0666\u06F6]{2}[ \t\u00A0-]?[5\u0665\u06F5][0-9\u0660-\u0669\u06F0-\u06F9 \t\u00A0-]{7,12}[0-9\u0660-\u0669\u06F0-\u06F9]|[\u0660-\u0669\u06F0-\u06F9][\u0660-\u0669\u06F0-\u06F9 \t\u00A0().-]{6,16}[\u0660-\u0669\u06F0-\u06F9])(?=$|[^A-Za-z0-9_\u0660-\u0669\u06F0-\u06F9-])/g;
const TELEMETRY_KV_SECRET_RE =
  /(^|[^a-z0-9_-])((?:["']?)(?:authorization|cookie|set-cookie|x-api-key|(?:[a-z0-9]+[_-])*(?:api[_-]?key|password|secret|token|signature|private[_-]?key))["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}]+)/gi;

function normalizeTelemetryKey(key: string): string {
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

function normalizeTelemetryDigits(value: string): string {
  return value.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (ch) => {
    const code = ch.charCodeAt(0);
    if (code >= 0x0660 && code <= 0x0669) return String(code - 0x0660);
    if (code >= 0x06f0 && code <= 0x06f9) return String(code - 0x06f0);
    return ch;
  });
}

function redactTelemetryPhonesInSegment(segment: string): string {
  return segment.replace(TELEMETRY_PHONE_RE, (full, prefix: string, phone: string) => {
    const normalized = normalizeTelemetryDigits(phone);
    if (/^(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(normalized)) {
      return full;
    }
    const digitCount = normalized.replace(/\D/g, '').length;
    if (digitCount < 8 || digitCount > 15) {
      return full;
    }
    return `${prefix}[redacted]`;
  });
}

function redactTelemetryPhones(text: string): string {
  let result = '';
  let lastIndex = 0;
  TELEMETRY_PROTECTED_ID_SPAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TELEMETRY_PROTECTED_ID_SPAN_RE.exec(text)) !== null) {
    result += redactTelemetryPhonesInSegment(text.slice(lastIndex, match.index));
    result += match[0];
    lastIndex = match.index + match[0].length;
  }
  result += redactTelemetryPhonesInSegment(text.slice(lastIndex));
  return result;
}

function isSnakeCaseIdentifier(token: string): boolean {
  if (!token.includes('_')) return false;
  if (TELEMETRY_SECRET_PREFIX_RE.test(token)) return false;
  const isLower = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(token);
  const isUpper = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(token);
  if (!isLower && !isUpper) return false;
  return token.split('_').every((segment) => TELEMETRY_SNAKE_SEGMENT_RE.test(segment));
}

function sanitizeTelemetryString(value: string): string {
  const trimmed = value.trim();
  if (
    TELEMETRY_UUID_RE.test(trimmed) ||
    TELEMETRY_TRACE_ID_RE.test(trimmed) ||
    TELEMETRY_TRACEPARENT_RE.test(trimmed)
  ) {
    return trimmed;
  }
  return redactTelemetryPhones(
    value
      .replace(TELEMETRY_BEARER_RE, '$1 [redacted]')
      .replace(TELEMETRY_KV_SECRET_RE, '$1$2[redacted]')
      .replace(TELEMETRY_JWT_RE, '[redacted]')
      .replace(TELEMETRY_PREFIXED_SECRET_RE, '[redacted]')
      .replace(TELEMETRY_EMAIL_RE, '[redacted]')
      .replace(TELEMETRY_OPAQUE_TOKEN_RE, (token) => {
        if (
          TELEMETRY_UUID_RE.test(token) ||
          TELEMETRY_TRACE_ID_RE.test(token) ||
          TELEMETRY_TRACEPARENT_RE.test(token) ||
          isSnakeCaseIdentifier(token)
        ) {
          return token;
        }
        return '[redacted]';
      }),
  );
}

function isSensitiveTelemetryKey(key: string, value?: unknown): boolean {
  const normalized = normalizeTelemetryKey(key);
  if (!normalized) return false;
  if (/^has[_-]/i.test(normalized) && typeof value === 'boolean') return false;
  return TELEMETRY_SENSITIVE_KEY_RE.test(normalized);
}

function sanitizeTelemetryValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 5) return '[truncated]';
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return sanitizeTelemetryString(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeTelemetryValue(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const normalizedKey = normalizeTelemetryKey(k);
      if (normalizedKey === 'stack' || normalizedKey === 'component_stack') continue;
      out[k] = isSensitiveTelemetryKey(k, v) ? '[redacted]' : sanitizeTelemetryValue(v, depth + 1);
    }
    return out;
  }
  return '[redacted]';
}

function extractCorrelationId(error: unknown, context?: Record<string, unknown>): string | undefined {
  const candidates: unknown[] = [context?.correlation_id, context?.request_id];
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    candidates.push(rec.correlation_id, rec.request_id, rec.trace_id, rec.digest);
  }
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const match = candidate.trim().match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (match) return match[0].toLowerCase();
  }
  return undefined;
}

export function reportEvent(event: TelemetryEvent) {
  try {
    const sanitized: TelemetryEvent = {
      ...event,
      payload: (sanitizeTelemetryValue(event.payload) as Record<string, unknown>) ?? {},
    };
    api.ui_log_event_v1?.(sanitized, 'console-v2');
  } catch {
    // never throw from telemetry
  }
}

export function reportError(error: Error, context?: Record<string, unknown>) {
  const correlation_id = extractCorrelationId(error, context);
  reportEvent({
    kind: 'ui.error',
    ...(correlation_id ? { correlation_id } : {}),
    payload: {
      error_name: error.name || 'Error',
      message: error.message || 'Unexpected error', // i18n-literal-ok: internal telemetry log fallback
      ...context,
    },
  });
}

function reportVital(route: string, metric: Metric) {
  reportEvent({
    kind: `web_vital.${metric.name.toLowerCase()}`,
    payload: {
      value: metric.value,
      rating: metric.rating, // 'good' | 'needs-improvement' | 'poor'
      delta: metric.delta,
      navigation_type: metric.navigationType,
      id: metric.id,
      surface: 'console-v2',
      route,
      release: resolveRumRelease(import.meta.env.VITE_RELEASE ?? import.meta.env.VITE_COMMIT_SHA),
    },
  });
}

export function startTelemetry() {
  // Web Vitals describe the initial document, even when reported after client-side navigation.
  const route = sanitizeRumRoute(window.location.pathname, import.meta.env.VITE_RUM_ROUTES ?? '');
  const handleVital = (metric: Metric) => reportVital(route, metric);
  // Core Web Vitals — always on. The observers read buffered entries, so loading them after
  // the first screen's code misses nothing that happened before.
  import('web-vitals').then(
    ({ onCLS, onFCP, onINP, onLCP, onTTFB }) => {
      onCLS(handleVital);
      onFCP(handleVital);
      onINP(handleVital);
      onLCP(handleVital);
      onTTFB(handleVital);
    },
    () => {
      // never fail the app over telemetry
    },
  );

  // Sentry — opt-in via env. The package is NOT in dependencies; consumers who want
  // Sentry must `npm install @sentry/react` themselves AND set VITE_SENTRY_DSN.
  // We construct the module name as a runtime string so Vite's static import-analysis
  // never sees the literal "@sentry/react" — that prevents both dev-mode resolution
  // failures and production bundling attempts when the package is absent.
  const dsn = import.meta.env.VITE_SENTRY_DSN as string | undefined;
  if (dsn) {
    const moduleName = ['@', 'sentry', '/', 'react'].join('');
    const dynImport = new Function('s', 'return import(s)') as (s: string) => Promise<unknown>;
    dynImport(moduleName)
      .then((mod) => {
        const Sentry = mod as { init?: (options: Record<string, unknown>) => void };
        Sentry.init?.({
          dsn,
          tracesSampleRate: Number(import.meta.env.VITE_SENTRY_TRACES_SAMPLE) || 0.1,
          environment: import.meta.env.MODE,
        });
      })
      .catch(() => {
        // @sentry/react not installed — that's OK. We still log to api.ui_log_event_v1.
      });
  }
}
