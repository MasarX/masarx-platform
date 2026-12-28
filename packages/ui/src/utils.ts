import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { findCapabilityLabel, getPublicConfig, resolveUiMessages } from "@masarx/config";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function normalizeLower(value: unknown) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

export function stableStringify(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (typeof value !== "object") {
    return JSON.stringify(value);
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries = keys.map(
    (key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`
  );
  return `{${entries.join(",")}}`;
}

// Classification uses the original message; render only formatUiError's result.
export function getUiErrorMessage(error: unknown): string | null {
  if (typeof error === "string") return error;
  if (!error || typeof error !== "object") return null;
  const record = error as Record<string, unknown>;
  for (const key of ["message", "details", "hint", "error_description", "error", "code"]) {
    if (typeof record[key] === "string" && record[key].trim()) return record[key];
  }
  return null;
}

// App-authored error whose message is meant to be shown; formatUiError shows it through formatUiMessage.
export class UiMessageError extends Error {}

// Reference fields of the shared Edge Function error envelope (buildErrorEnvelope), in display order.
const UI_ERROR_REFERENCE_KEYS = ["correlation_id", "request_id", "trace_id"] as const;
// Only a UUID or a short token passes, so free text and long values never reach the screen.
const UI_ERROR_REFERENCE_PATTERN =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9][A-Za-z0-9_-]{5,31})$/i;

export function getUiErrorReference(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const record = error as Record<string, unknown>;
  for (const key of UI_ERROR_REFERENCE_KEYS) {
    const value = typeof record[key] === "string" ? record[key].trim() : "";
    if (UI_ERROR_REFERENCE_PATTERN.test(value)) return value;
  }
  return null;
}

function uiLocale() {
  try {
    return getPublicConfig().locale || "en";
  } catch {
    return "en";
  }
}

// A ui.common catalog string in the app locale; null when the catalog has none.
function commonUiCopy(locale: string, key: string) {
  try {
    const ui = resolveUiMessages(locale).ui as { common?: Record<string, unknown> } | undefined;
    const template = ui?.common?.[key];
    return typeof template === "string" ? template : null;
  } catch {
    return null;
  }
}

// Isolates a Latin value (a capability key, a reference ID) inserted into app-language copy; RTL text needs it (DESIGN.md).
export function isolateForLocale(value: string, locale: string = uiLocale()) {
  return locale.toLowerCase().split("-")[0] === "ar" ? `\u2066${value}\u2069` : value;
}

// Appends the translated "Reference: {id}" line; without a catalog entry the fallback stands alone.
function withUiErrorReference(fallback: string, error: unknown) {
  const id = getUiErrorReference(error);
  if (!id) return fallback;
  const locale = uiLocale();
  const template = commonUiCopy(locale, "errorReference");
  return template === null ? fallback : `${fallback} ${template.replace("{id}", isolateForLocale(id, locale))}`;
}

// Classifies a capability denial from the original error; formatUiError's text is in the app language, so never classify that.
export function getCapabilityDenial(error: unknown): { capability: string | null } | null {
  if (error instanceof UiMessageError) return null;
  const message = sanitizeUiError(getUiErrorMessage(error));
  if (!message || isAuthorizationUiError(error) || !isCapabilityDeniedMessage(message)) return null;
  return { capability: extractCapabilityDeniedKey(message) };
}

// The capability-denial notice in the app language. It names the permission by its catalog label and never
// shows the key (#2319); a capability without a label gets the key-free sentence. The caller's fallback
// stands without a catalog entry. Every Next.js notice about a missing capability goes through here.
export function formatCapabilityDenied(capability: string | null, fallback: string, locale: string = uiLocale()) {
  const label = findCapabilityLabel(capability, locale);
  const template = commonUiCopy(locale, label ? "capabilityDeniedWithLabel" : "capabilityDenied");
  if (template === null) return fallback;
  return label ? template.replace("{permission}", label) : template;
}

// The server's refusal of a step or an input that a workflow of one client or sender may not use.
const WORKFLOW_LEVEL_ERROR_PATTERN = /\bworkflow_(?:step|input)_not_allowed\b/;

// Visible error text is the caller's translated fallback plus an opaque reference ID; backend text never passes through (#723).
export function formatUiError(error: unknown, fallback: string) {
  if (error instanceof UiMessageError) return formatUiMessage(error.message, fallback);
  // Retain blocked-state classification without exposing the rest of the message.
  const denial = getCapabilityDenial(error);
  if (denial) return formatCapabilityDenied(denial.capability, fallback);
  if (WORKFLOW_LEVEL_ERROR_PATTERN.test(getUiErrorMessage(error) ?? "")) return commonUiCopy(uiLocale(), "workflowNotForClients") ?? fallback;
  return withUiErrorReference(fallback, error);
}

// The explicit path for app-authored text meant to be shown; never pass backend text here.
export function formatUiMessage(message: unknown, fallback: string) {
  return (typeof message === "string" && sanitizeUiError(message)) || fallback;
}

export function isSchemaCacheFunctionUnavailableError(
  error: unknown,
  functionName?: string
) {
  const normalized = normalizeLower(getUiErrorMessage(error));
  if (!normalized) return false;
  const hasSchemaCacheMarker =
    normalized.includes("schema cache") ||
    normalized.includes("could not find the function");
  if (!hasSchemaCacheMarker) return false;
  if (!functionName) return true;
  return normalized.includes(functionName.trim().toLowerCase());
}

export function isCapabilityDeniedMessage(message: string | null): boolean {
  if (!message) return false;
  const normalized = message.toLowerCase();
  return (
    normalized.includes("capability denied") ||
    normalized.includes("missing required capability") ||
    normalized.includes("permission denied for capability")
  );
}

const AUTHORIZATION_UI_ERROR_CODES = new Set(["42501", "PGRST301", "PGRST302"]);
const AUTHORIZATION_UI_ERROR_PATTERN =
  /\bpermission denied for (?:table|function|schema|relation|view|sequence|column)\b|\bjwt\b|\bnot authenticated\b/i;

// Database permission or session failures; capability denials keep their own blocked state.
export function isAuthorizationUiError(error: unknown): boolean {
  const message = getUiErrorMessage(error);
  if (isCapabilityDeniedMessage(message)) return false;
  if (message && AUTHORIZATION_UI_ERROR_PATTERN.test(message)) return true;
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code != null && AUTHORIZATION_UI_ERROR_CODES.has(String(code).trim().toUpperCase());
}

// A read the server refused (database permission, session or capability), as opposed to a failure worth retrying.
export function isAccessRefusalUiError(error: unknown): boolean {
  return isAuthorizationUiError(error) || isCapabilityDeniedMessage(getUiErrorMessage(error));
}

function normalizeCapabilityKeyCandidate(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === "*") return trimmed;
  if (!/^[a-z0-9_.*-]+$/i.test(trimmed)) return null;
  if (!trimmed.includes(".")) return null;
  return trimmed;
}

const CAPABILITY_KEY_PATTERNS: RegExp[] = [
  /capability denied:\s*([a-z0-9_.*-]+)/i,
  /missing required capability:\s*([a-z0-9_.*-]+)/i,
  /requires?\s+([a-z0-9_.*-]+)\s+capability/i,
  /for capability\s+([a-z0-9_.*-]+)/i,
];

export function extractCapabilityDeniedKey(message: string | null): string | null {
  if (!message) return null;
  for (const pattern of CAPABILITY_KEY_PATTERNS) {
    const match = message.match(pattern);
    const candidate = normalizeCapabilityKeyCandidate(match?.[1] ?? null);
    if (candidate) return candidate;
  }
  return null;
}

export function isStatementTimeoutUiError(error: unknown): boolean {
  if (!error) return false;

  const normalizedMessage = normalizeLower(getUiErrorMessage(error));
  if (normalizedMessage?.includes("statement timeout")) return true;

  if (typeof error !== "object") return false;

  const typed = error as {
    code?: string | number;
    status?: string | number;
    details?: string;
    message?: string;
  };

  const normalizedDetails = normalizeLower(typed.details);
  if (normalizedDetails?.includes("statement timeout")) return true;

  const normalizedCode = typed.code ? String(typed.code).trim().toUpperCase() : null;
  if (normalizedCode === "57014") return true;

  const normalizedStatus = typed.status ? String(typed.status).trim().toUpperCase() : null;
  if (normalizedStatus === "57014") return true;

  return false;
}

const UI_SANITIZER_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UI_SANITIZER_TRACE_ID_PATTERN = /^(?!0{32}$)[0-9a-f]{32}$/i;
const UI_SANITIZER_TRACEPARENT_PATTERN =
  /^(?!ff-)[0-9a-f]{2}-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-[0-9a-f]{2}$/i;
const UI_SANITIZER_PROTECTED_ID_SPAN_PATTERN =
  /\b(?:(?!ff-)[0-9a-f]{2}-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-[0-9a-f]{2}|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|(?!0{32}\b)[0-9a-f]{32})\b/gi;
const UI_SANITIZER_PHONE_PATTERN =
  /(^|[^A-Za-z0-9_\u0660-\u0669\u06F0-\u06F9-])((?:\+|[0\u0660\u06F0]{2})[ \t\u00A0]?[0-9\u0660-\u0669\u06F0-\u06F9][0-9\u0660-\u0669\u06F0-\u06F9 \t\u00A0().-]{6,18}[0-9\u0660-\u0669\u06F0-\u06F9]|[0\u0660\u06F0][5\u0665\u06F5][0-9\u0660-\u0669\u06F0-\u06F9 \t\u00A0-]{7,12}[0-9\u0660-\u0669\u06F0-\u06F9]|[9\u0669\u06F9][6\u0666\u06F6]{2}[ \t\u00A0-]?[5\u0665\u06F5][0-9\u0660-\u0669\u06F0-\u06F9 \t\u00A0-]{7,12}[0-9\u0660-\u0669\u06F0-\u06F9]|[\u0660-\u0669\u06F0-\u06F9][\u0660-\u0669\u06F0-\u06F9 \t\u00A0().-]{6,16}[\u0660-\u0669\u06F0-\u06F9])(?=$|[^A-Za-z0-9_\u0660-\u0669\u06F0-\u06F9-])/g;

function normalizeUiSanitizerDigits(value: string) {
  return value.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (ch) => {
    const code = ch.charCodeAt(0);
    if (code >= 0x0660 && code <= 0x0669) return String(code - 0x0660);
    if (code >= 0x06f0 && code <= 0x06f9) return String(code - 0x06f0);
    return ch;
  });
}

function redactUiErrorPhonesInSegment(segment: string) {
  return segment.replace(UI_SANITIZER_PHONE_PATTERN, (full, prefix: string, phone: string) => {
    const normalized = normalizeUiSanitizerDigits(phone);
    if (/^(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(normalized)) {
      return full;
    }
    const digitCount = normalized.replace(/\D/g, "").length;
    if (digitCount < 8 || digitCount > 15) {
      return full;
    }
    return `${prefix}[redacted]`;
  });
}

function redactUiErrorPhones(text: string) {
  let result = "";
  let lastIndex = 0;
  UI_SANITIZER_PROTECTED_ID_SPAN_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = UI_SANITIZER_PROTECTED_ID_SPAN_PATTERN.exec(text)) !== null) {
    result += redactUiErrorPhonesInSegment(text.slice(lastIndex, match.index));
    result += match[0];
    lastIndex = match.index + match[0].length;
  }
  result += redactUiErrorPhonesInSegment(text.slice(lastIndex));
  return result;
}

export function sanitizeUiError(message: string | null) {
  if (!message) return null;
  let sanitized = message;
  sanitized = sanitized.replace(
    /(^|[^a-z0-9_-])(["']?(?:cookie|set-cookie)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+)/gi,
    "$1$2[redacted]"
  );
  sanitized = sanitized.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/=_-]+(?:\.[A-Za-z0-9_-]+)*/gi, "$1 [redacted]");
  sanitized = sanitized.replace(
    /(^|[^a-z0-9_-])((?:["']?)(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|(?:[a-z0-9]+[_-])*(?:api[_-]?key|password|secret|token|signature|private[_-]?key))["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}]+)/gi,
    "$1$2[redacted]"
  );
  sanitized = sanitized.replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted]");
  sanitized = sanitized.replace(
    /\b([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\b/g,
    (match, partOne, partTwo, partThree) => {
      const looksLikeJwt =
        match.length >= 50 &&
        String(partOne).length >= 8 &&
        String(partTwo).length >= 8 &&
        String(partThree).length >= 8;
      return looksLikeJwt ? "[redacted]" : match;
    }
  );
  sanitized = sanitized.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted]");
  sanitized = redactUiErrorPhones(sanitized);
  sanitized = sanitized.replace(/[A-Za-z0-9+/=_-]{32,}/g, (token) =>
    UI_SANITIZER_UUID_PATTERN.test(token) ||
    UI_SANITIZER_TRACE_ID_PATTERN.test(token) ||
    UI_SANITIZER_TRACEPARENT_PATTERN.test(token)
      ? token
      : "[redacted]"
  );
  return sanitized.trim() || null;
}

export { normalizeReviewDecisionOptions } from "./review-decision-options";
