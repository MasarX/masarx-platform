import { redactOutboxErrorText } from "@masarx/mobile-core";

const SENSITIVE_MOBILE_LOG_KEY_RE =
  /(?:^|[_.-])(?:token|secret|password|passwd|pwd|authorization|cookie|cookies|apikey|api_key|jwt|signature|otp|pin|credential|credentials|phone|mobile|email|address|street|customer_name|recipient|full_name|first_name|last_name|driver_name|contact_name|sender_name|consignee_name|receiver_name|display_name|user_name|username|national_id|iqama|iban|latitude|longitude|lat|lng|coords|coordinates|last_location|current_location|gps_location|driver_location|delivery_location|drop_location|pickup_location|geo_point|geo_location|geolocation|ip_address)(?:$|[_.-])/i;

const BARE_SENSITIVE_KEY_RE = /^(?:name|location|geo)$/i;
const SAFE_ERROR_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const NON_PHONE_ID_KEY_RE =
  /^(?:tracking|tracking_number|tracking_code|awb|waybill|reference|reference_number|external_reference|digest|version|app_version|os_version|build|build_number|runtime_version|sdk_version|status|status_code|code|duration_ms|captured_at|timestamp|created_at|updated_at|expires_at|traceparent)$|(?:^|_)id$/i;

const CONTACT_OR_LOCATION_URL_RE = /^(?:tel|sms|mailto|geo):/i;
const CONTACT_HOST_RE = /^(?:wa\.me|api\.whatsapp\.com|web\.whatsapp\.com)$/i;
const MAPS_HOST_RE = /^(?:www\.)?(?:google\.com|maps\.google\.com|maps\.apple\.com|waze\.com)$/i;
const VERSIONED_RPC_PATH_RE = /^\/rest\/v1\/rpc\/[a-zA-Z0-9_]+$/;
const SAFE_RPC_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,127}$/;
const SAFE_DIAGNOSTIC_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 _.:/-]{0,119}$/;
const LONG_UNBROKEN_TOKEN_RE = /[A-Za-z0-9+/=_-]{24,}/;
const TRUNCATION_SUFFIX = "…[truncated]";
const ASCII_TRUNCATION_MARKER = "...[truncated]";
const MAX_LOG_REDACTION_INPUT_CHARS = 8192;

// All patterns below avoid regex lookbehind so older Safari/WebKit builds load cleanly.
const EMAIL_LOCAL_CHAR_RE = /[A-Za-z0-9._%+-]/;
const EMAIL_DOMAIN_CHAR_RE = /[A-Za-z0-9.-]/;
const EMAIL_DOMAIN_VALID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}$/;
const PHONE_SPAN_RE =
  /(?:(?:%2[bB]|\+)[ \t]*)?(?:\([0-9\u0660-\u0669\u06F0-\u06F9]{1,4}\)[ \t./-]*|[0-9\u0660-\u0669\u06F0-\u06F9])(?:[ \t()./-]*[0-9\u0660-\u0669\u06F0-\u06F9]){4,14}/g;
const DIGIT_RE = /[0-9\u0660-\u0669\u06F0-\u06F9]/g;
const PROTECTED_SPAN_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}\b|\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/gi;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COMPACT_DATE_RE = /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;
const DOTTED_DATE_RE = /^(?:19|20)\d{2}\.(?:0?[1-9]|1[0-2])\.(?:0?[1-9]|[12]\d|3[01])$/;
const DECIMAL_FLOAT_RE = /^\d+\.\d+$/;
const EPOCH_MS_RE = /^(?:1[5-9]\d{11}|2\d{12})$/;
const HTTP_STATUS_RUN_RE = /^[1-5]\d{2}(?:[ \t]+[1-5]\d{2}){2,}$/;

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

function isNonPhoneIdKey(keyHint?: string): boolean {
  if (!keyHint) return false;
  const normalized = normalizeKeyForSensitivityCheck(keyHint);
  return NON_PHONE_ID_KEY_RE.test(normalized);
}

function scrubFreeTextEmails(text: string): string {
  if (!text.includes("@") && !/%40/i.test(text)) return text;
  const out: string[] = [];
  let cursor = 0;
  let i = 0;
  while (i < text.length) {
    let sepLen = 0;
    if (text[i] === "@") {
      sepLen = 1;
    } else if (
      text[i] === "%" &&
      text[i + 1] === "4" &&
      text[i + 2] === "0"
    ) {
      sepLen = 3;
    }
    if (sepLen === 0) {
      i += 1;
      continue;
    }

    let localStart = i;
    while (localStart > cursor && EMAIL_LOCAL_CHAR_RE.test(text[localStart - 1])) {
      localStart -= 1;
    }
    // Avoid swallowing a percent-encoding prefix before an encoded @ or stripping URL userinfo (`user:pass@host`).
    if (
      localStart < i &&
      !(localStart > 0 && text[localStart - 1] === ":" && localStart >= 2 && /[A-Za-z0-9._-]/.test(text[localStart - 2]))
    ) {
      let domainEnd = i + sepLen;
      while (domainEnd < text.length && EMAIL_DOMAIN_CHAR_RE.test(text[domainEnd])) {
        domainEnd += 1;
      }
      while (domainEnd > i + sepLen && (text[domainEnd - 1] === "." || text[domainEnd - 1] === "-")) {
        domainEnd -= 1;
      }
      const domain = text.slice(i + sepLen, domainEnd);
      if (EMAIL_DOMAIN_VALID_RE.test(domain)) {
        out.push(text.slice(cursor, localStart), "[REDACTED]");
        cursor = domainEnd;
        i = domainEnd;
        continue;
      }
    }
    i += sepLen;
  }
  if (cursor === 0) return text;
  out.push(text.slice(cursor));
  return out.join("");
}

function findProtectedRanges(text: string): Array<[number, number]> {
  if (!text.includes("-")) return [];
  const ranges: Array<[number, number]> = [];
  PROTECTED_SPAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PROTECTED_SPAN_RE.exec(text)) !== null) {
    ranges.push([match.index, match.index + match[0].length]);
  }
  return ranges;
}

function overlapsProtectedRange(start: number, end: number, ranges: ReadonlyArray<[number, number]>): boolean {
  for (const [rangeStart, rangeEnd] of ranges) {
    if (start < rangeEnd && end > rangeStart) return true;
  }
  return false;
}

function scrubFreeTextPhones(text: string): string {
  const protectedRanges = findProtectedRanges(text);
  return text.replace(PHONE_SPAN_RE, (match, offset: number, full: string) => {
    const end = offset + match.length;
    if (protectedRanges.length > 0 && overlapsProtectedRange(offset, end, protectedRanges)) {
      return match;
    }
    const prev = offset > 0 ? full[offset - 1] : "";
    const next = end < full.length ? full[end] : "";
    if (prev && /[A-Za-z0-9_]/.test(prev)) return match;
    if (next && /[A-Za-z0-9_]/.test(next)) return match;

    const trimmed = match.trim();
    const hasPlusPrefix = trimmed.startsWith("+") || /^%2b/i.test(trimmed);
    const digits = trimmed.match(DIGIT_RE);
    if (!digits || digits.length < 8 || digits.length > 15) return match;

    if (!hasPlusPrefix) {
      if (prev === "#") return match;
      if (prev === "-" && offset >= 2 && /[A-Za-z]/.test(full[offset - 2])) return match;
      if (prev === "." && trimmed.includes(".") && offset >= 2 && /[A-Za-z0-9]/.test(full[offset - 2])) {
        return match;
      }
      if (
        ISO_DATE_RE.test(trimmed) ||
        COMPACT_DATE_RE.test(trimmed) ||
        DOTTED_DATE_RE.test(trimmed) ||
        DECIMAL_FLOAT_RE.test(trimmed) ||
        EPOCH_MS_RE.test(trimmed) ||
        HTTP_STATUS_RUN_RE.test(trimmed)
      ) {
        return match;
      }
    }
    return "[REDACTED]";
  });
}

function scrubFreeTextPii(value: string, options?: { skipPhoneRedaction?: boolean }): string {
  const withoutEmails = scrubFreeTextEmails(value);
  if (options?.skipPhoneRedaction) return withoutEmails;
  return scrubFreeTextPhones(withoutEmails);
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

export type RedactMobileLogTextOptions = {
  skipPhoneRedaction?: boolean;
};

/**
 * Redacts credentials and free-text PII (emails, phone numbers including Arabic digits)
 * while staying idempotent across repeated passes, capping input before pattern matching,
 * and keeping embedded/trailing truncation markers from triggering withhold.
 */
export function redactMobileLogText(
  value: string,
  options: RedactMobileLogTextOptions = {},
): string {
  const hasTruncationSuffix = value.endsWith(TRUNCATION_SUFFIX);
  const withoutSuffix = hasTruncationSuffix ? value.slice(0, -TRUNCATION_SUFFIX.length) : value;
  const asciiMarkers = withoutSuffix.includes(TRUNCATION_SUFFIX)
    ? withoutSuffix.split(TRUNCATION_SUFFIX).join(ASCII_TRUNCATION_MARKER)
    : withoutSuffix;

  const overCap = asciiMarkers.length > MAX_LOG_REDACTION_INPUT_CHARS;
  const bounded = overCap ? asciiMarkers.slice(0, MAX_LOG_REDACTION_INPUT_CHARS) : asciiMarkers;
  const piiScrubbed = scrubFreeTextPii(bounded, options);
  const outboxInput = overCap && piiScrubbed.length >= MAX_LOG_REDACTION_INPUT_CHARS
    ? `${piiScrubbed} `
    : piiScrubbed;
  const redacted = redactOutboxErrorText(outboxInput);
  if (
    (hasTruncationSuffix || overCap) &&
    !redacted.endsWith(TRUNCATION_SUFFIX) &&
    !redacted.startsWith("[REDACTED:")
  ) {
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
  preserveKeys?: ReadonlyArray<string>;
};

function truncateText(value: string, maxStringChars?: number): string {
  if (typeof maxStringChars !== "number" || value.length <= maxStringChars) return value;
  return value.slice(0, maxStringChars);
}

function safeSerializeNestedError(error: Error, options: SanitizeMobileLogOptions): Record<string, unknown> {
  const rawName = typeof error.name === "string" ? error.name.trim() : "";
  const out: Record<string, unknown> = {
    name: SAFE_ERROR_NAME_RE.test(rawName) ? rawName : "Error",
    message: truncateText(redactMobileLogText(error.message || "Error"), options.maxStringChars),
  };

  const record = error as unknown as Record<string, unknown>;
  for (const field of ["code", "status", "statusCode", "hint"] as const) {
    let fieldValue: unknown;
    try {
      fieldValue = record[field];
    } catch {
      continue;
    }
    if (typeof fieldValue === "number" || typeof fieldValue === "boolean") {
      out[field] = fieldValue;
    } else if (typeof fieldValue === "string" && fieldValue.trim()) {
      const cleaned = redactMobileLogText(fieldValue, {
        skipPhoneRedaction: field !== "hint",
      });
      out[field] = truncateText(cleaned, options.maxStringChars);
    }
  }

  let stackValue: unknown;
  try {
    stackValue = error.stack;
  } catch {
    stackValue = undefined;
  }
  if (typeof stackValue === "string" && stackValue.trim()) {
    out.stack = truncateText(redactMobileLogText(stackValue), options.maxStringChars);
  }
  return out;
}

function sanitizeValueInternal(
  value: unknown,
  options: SanitizeMobileLogOptions,
  keyHint: string | undefined,
  seen: WeakSet<object>,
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
      cleaned = redactMobileLogText(value, {
        skipPhoneRedaction: isNonPhoneIdKey(keyHint),
      });
    }
    return truncateText(cleaned, options.maxStringChars);
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "symbol") {
    return value.toString();
  }
  if (value instanceof Error) {
    if (options.formatError) {
      return truncateText(options.formatError(value), options.maxStringChars);
    }
    return safeSerializeNestedError(value, options);
  }
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  if (depth === 0) return Array.isArray(value) ? "[Array]" : "[Object]";

  seen.add(value);
  const nextOptions: SanitizeMobileLogOptions = {
    ...options,
    depth: depth - 1,
    preserveKeys: undefined,
  };
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValueInternal(item, nextOptions, undefined, seen));
    }
    return sanitizeRecordInternal(value as Record<string, unknown>, nextOptions, seen);
  } finally {
    seen.delete(value);
  }
}

function shouldKeepBareName(
  data: Record<string, unknown>,
  value: unknown,
  preserveSet: Set<string> | null,
): boolean {
  if (preserveSet?.has("name")) return true;
  const looksLikeError = "message" in data || "stack" in data;
  if (looksLikeError && typeof value === "string" && SAFE_ERROR_NAME_RE.test(value.trim())) {
    return true;
  }
  return false;
}

function sanitizeRecordInternal(
  data: Record<string, unknown>,
  options: SanitizeMobileLogOptions,
  seen: WeakSet<object>,
): Record<string, unknown> {
  const dropSet = options.dropKeys
    ? new Set(options.dropKeys.map((entry) => entry.trim().toLowerCase()))
    : null;
  const preserveSet = options.preserveKeys
    ? new Set(options.preserveKeys.map((entry) => entry.trim().toLowerCase()))
    : null;
  const out: Record<string, unknown> = {};
  const childOptions: SanitizeMobileLogOptions = {
    ...options,
    preserveKeys: undefined,
  };

  let keys: string[];
  try {
    keys = Object.keys(data);
  } catch {
    return out;
  }

  for (const key of keys) {
    const trimmedKey = key.trim();
    if (!trimmedKey) continue;
    if (typeof options.maxKeyChars === "number" && trimmedKey.length > options.maxKeyChars) {
      continue;
    }
    const lowerKey = trimmedKey.toLowerCase();
    if (dropSet?.has(lowerKey)) continue;

    let value: unknown;
    try {
      value = data[key];
    } catch {
      continue;
    }

    if (lowerKey === "name") {
      if (!shouldKeepBareName(data, value, preserveSet)) continue;
      out[trimmedKey] = sanitizeValueInternal(value, childOptions, trimmedKey, seen);
      continue;
    }

    if (isSensitiveMobileLogKey(trimmedKey)) continue;
    out[trimmedKey] = sanitizeValueInternal(value, childOptions, trimmedKey, seen);
  }
  return out;
}

export function sanitizeMobileLogValue(
  value: unknown,
  options: SanitizeMobileLogOptions = {},
  keyHint?: string,
): unknown {
  return sanitizeValueInternal(value, options, keyHint, new WeakSet<object>());
}

export function sanitizeMobileLogRecord(
  data: Record<string, unknown>,
  options: SanitizeMobileLogOptions = {},
): Record<string, unknown> {
  const seen = new WeakSet<object>();
  seen.add(data);
  return sanitizeRecordInternal(data, options, seen);
}
