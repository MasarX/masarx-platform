import { redactOutboxErrorText } from "@masarx/mobile-core";

const SENSITIVE_MOBILE_LOG_KEY_RE =
  /(?:^|[_.-])(?:token|secret|password|passwd|pwd|authorization|cookie|cookies|apikey|api_key|jwt|signature|otp|pin|credential|credentials|phone|mobile|email|address|street|customer_name|recipient|full_name|first_name|last_name|driver_name|contact_name|sender_name|consignee_name|national_id|iqama|iban|latitude|longitude|lat|lng|coords|coordinates|location|geo|ip_address|username)(?:$|[_.-])/i;

const BARE_SENSITIVE_KEY_RE = /^name$/i;
const CONTACT_OR_LOCATION_URL_RE = /^(?:tel|sms|mailto|geo):/i;
const CONTACT_HOST_RE = /^(?:wa\.me|api\.whatsapp\.com|web\.whatsapp\.com)$/i;
const MAPS_HOST_RE = /^(?:www\.)?(?:google\.com|maps\.google\.com|maps\.apple\.com|waze\.com)$/i;
const VERSIONED_RPC_PATH_RE = /^\/rest\/v1\/rpc\/[a-zA-Z0-9_]+$/;
const SAFE_RPC_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,127}$/;
const SAFE_DIAGNOSTIC_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 _.:/-]{0,119}$/;
const LONG_UNBROKEN_TOKEN_RE = /[A-Za-z0-9+/=_-]{24,}/;
const TRUNCATION_SUFFIX = "…[truncated]";

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE_CANDIDATE_RE =
  /(?<![A-Za-z0-9_:-])(?:\+?\s*(?:[0-9\u0660-\u0669\u06F0-\u06F9]|\([0-9\u0660-\u0669\u06F0-\u06F9]{1,4}\))(?:[\s().-]*[0-9\u0660-\u0669\u06F0-\u06F9]){7,14})(?![A-Za-z0-9_:-])/g;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DIGIT_RE = /[0-9\u0660-\u0669\u06F0-\u06F9]/g;

function normalizeKeyForSensitivityCheck(key: string): string {
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

export function isSensitiveMobileLogKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return true;
  if (/token|secret|password|authorization/i.test(trimmed)) return true;
  const normalized = normalizeKeyForSensitivityCheck(trimmed);
  if (BARE_SENSITIVE_KEY_RE.test(normalized)) return true;
  return SENSITIVE_MOBILE_LOG_KEY_RE.test(normalized);
}

function scrubFreeTextPii(value: string): string {
  const withoutEmails = value.replace(EMAIL_RE, "[REDACTED]");
  return withoutEmails.replace(PHONE_CANDIDATE_RE, (match) => {
    const trimmed = match.trim();
    if (ISO_DATE_RE.test(trimmed)) return match;
    const digits = trimmed.match(DIGIT_RE);
    if (!digits || digits.length < 8 || digits.length > 15) return match;
    return "[REDACTED]";
  });
}

function isSafeDiagnosticLabel(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (!SAFE_DIAGNOSTIC_LABEL_RE.test(trimmed)) return false;
  if (trimmed.includes("://") || trimmed.includes("..") || LONG_UNBROKEN_TOKEN_RE.test(trimmed)) {
    return false;
  }
  const digits = trimmed.match(DIGIT_RE);
  if (digits && digits.length >= 8) return false;
  return true;
}

/**
 * Redacts credentials and free-text PII (emails, phone numbers including Arabic digits)
 * while staying idempotent across repeated passes and preserving the `…[truncated]` suffix.
 */
export function redactMobileLogText(value: string): string {
  const hasTruncationSuffix = value.endsWith(TRUNCATION_SUFFIX);
  const body = hasTruncationSuffix ? value.slice(0, -TRUNCATION_SUFFIX.length) : value;
  const piiScrubbed = scrubFreeTextPii(body);
  const redacted = redactOutboxErrorText(piiScrubbed);
  if (hasTruncationSuffix && !redacted.endsWith(TRUNCATION_SUFFIX) && !redacted.startsWith("[REDACTED:")) {
    return `${redacted}${TRUNCATION_SUFFIX}`;
  }
  return redacted;
}

/** Strips query strings, fragments, userinfo, and contact/navigation targets from diagnostic URLs. */
export function sanitizeMobileLogUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (CONTACT_OR_LOCATION_URL_RE.test(trimmed)) {
    return "[redacted-contact-url]";
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (CONTACT_HOST_RE.test(host)) {
      return "[redacted-contact-url]";
    }
    if (MAPS_HOST_RE.test(host) && (parsed.pathname.includes("/maps") || (host !== "www.google.com" && host !== "google.com"))) {
      return `${parsed.origin}${parsed.pathname}`;
    }
    if ((parsed.protocol === "https:" || parsed.protocol === "http:") && VERSIONED_RPC_PATH_RE.test(parsed.pathname)) {
      return `${parsed.origin}${parsed.pathname}`;
    }
    const hadTrailingSlash = /^https?:\/\/[^/?#]+\//.test(trimmed);
    const pathname = parsed.pathname === "/" && !hadTrailingSlash ? "" : parsed.pathname;
    return redactMobileLogText(`${parsed.origin}${pathname}`);
  } catch {
    return redactMobileLogText(trimmed.replace(/[?#][\s\S]*$/, ""));
  }
}

export type SanitizeMobileLogOptions = {
  depth?: number;
  maxStringChars?: number;
  maxKeyChars?: number;
  formatError?: (error: Error) => string;
  dropKeys?: ReadonlyArray<string>;
  skipRedactionKeys?: ReadonlyArray<string>;
};

function truncateText(value: string, maxStringChars?: number): string {
  if (typeof maxStringChars !== "number" || value.length <= maxStringChars) return value;
  return value.slice(0, maxStringChars);
}

export function sanitizeMobileLogValue(
  value: unknown,
  options: SanitizeMobileLogOptions = {},
  keyHint?: string,
): unknown {
  const depth = options.depth ?? 2;
  const normalizedKeyHint = keyHint ? keyHint.trim().toLowerCase() : "";

  if (typeof value === "string") {
    if (
      normalizedKeyHint &&
      options.skipRedactionKeys?.some((entry) => entry.toLowerCase() === normalizedKeyHint)
    ) {
      return truncateText(value, options.maxStringChars);
    }
    let cleaned: string;
    if (normalizedKeyHint === "url") {
      cleaned = sanitizeMobileLogUrl(value);
    } else if (
      (normalizedKeyHint === "rpc" || normalizedKeyHint === "rpc_name") &&
      SAFE_RPC_NAME_RE.test(value.trim())
    ) {
      cleaned = value.trim();
    } else if (
      (normalizedKeyHint === "context" || normalizedKeyHint === "namespace") &&
      isSafeDiagnosticLabel(value)
    ) {
      cleaned = value;
    } else {
      cleaned = redactMobileLogText(value);
    }
    return truncateText(cleaned, options.maxStringChars);
  }
  if (value instanceof Error) {
    const formatted = options.formatError
      ? options.formatError(value)
      : redactMobileLogText(value.message || "Error");
    return truncateText(formatted, options.maxStringChars);
  }
  if (!value || typeof value !== "object") return value;
  if (depth === 0) return Array.isArray(value) ? "[Array]" : "[Object]";
  const nextOptions = { ...options, depth: depth - 1 };
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeMobileLogValue(item, nextOptions));
  }
  return sanitizeMobileLogRecord(value as Record<string, unknown>, nextOptions);
}

export function sanitizeMobileLogRecord(
  data: Record<string, unknown>,
  options: SanitizeMobileLogOptions = {},
): Record<string, unknown> {
  const dropSet = options.dropKeys
    ? new Set(options.dropKeys.map((entry) => entry.trim().toLowerCase()))
    : null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    const trimmedKey = key.trim();
    if (!trimmedKey) continue;
    if (typeof options.maxKeyChars === "number" && trimmedKey.length > options.maxKeyChars) {
      continue;
    }
    if (dropSet?.has(trimmedKey.toLowerCase())) continue;
    if (isSensitiveMobileLogKey(trimmedKey)) continue;
    out[trimmedKey] = sanitizeMobileLogValue(value, options, trimmedKey);
  }
  return out;
}
