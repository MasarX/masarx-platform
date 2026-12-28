import { redactOutboxErrorText } from "@masarx/mobile-core";

const SENSITIVE_MOBILE_LOG_KEY_RE =
  /(?:^|[_.-])(?:token|secret|password|passwd|pwd|authorization|cookie|cookies|apikey|api_key|jwt|signature|otp|pin|credential|credentials|phone|mobile|email|address|street|customer_name|recipient|full_name|first_name|last_name|driver_name|contact_name|sender_name|consignee_name|receiver_name|display_name|user_name|username|national_id|iqama|iban|card_number|date_of_birth|dob|ssn|passport|medical|diagnosis|symptom|allergy|allergies|prescription|blood_type|disability|injury|illness|fit_to_drive|health_status|health_detail|health_details|health_condition|health_note|health_notes|health_record|health_info|health_data|health_history|latitude|longitude|lat|lng|coords|coordinates|last_location|current_location|gps_location|driver_location|delivery_location|drop_location|pickup_location|geo_point|geo_location|geolocation|ip_address)(?:$|[_.-])/i;

const BARE_SENSITIVE_KEY_RE = /^(?:name|location|geo)$/i;
const SAFE_ERROR_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const NON_PHONE_ID_KEY_RE =
  /^(?:tracking|tracking_number|tracking_code|awb|waybill|reference|reference_number|external_reference|digest|version|app_version|os_version|build|build_number|runtime_version|sdk_version|status|status_code|code|duration_ms|captured_at|timestamp|created_at|updated_at|expires_at|traceparent)$|(?:^|_)id$/i;
const EXPLICIT_PHONE_PREFIX_RE = /^(?:\+|%2[bB]|00966|\u0660\u0660\u0669\u0666\u0666|\u06F0\u06F0\u06F9\u06F6\u06F6)/;
const WORD_CONTEXT_RE = /(?:[A-Za-z\u0600-\u06FF]\s|\s[A-Za-z\u0600-\u06FF])/;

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
const DIGIT_CLUSTER_RE =
  /(?:(?:%2[bB]|\+)[ \t]*)?(?:\([0-9\u0660-\u0669\u06F0-\u06F9]{1,4}\)|[0-9\u0660-\u0669\u06F0-\u06F9])(?:[ \t()./-]*[0-9\u0660-\u0669\u06F0-\u06F9])+/g;
const CLUSTER_SUBPART_RE = /([ \t/]+)/;
const DASH_SUBPART_RE = /(-)/;
const DIGIT_RE = /[0-9\u0660-\u0669\u06F0-\u06F9]/g;
const PROTECTED_SPAN_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}\b|\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/gi;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COMPACT_DATE_RE = /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;
const DOTTED_DATE_RE = /^(?:19|20)\d{2}\.(?:0?[1-9]|1[0-2])\.(?:0?[1-9]|[12]\d|3[01])$/;
const DECIMAL_FLOAT_RE = /^\d+\.\d+$/;
const EPOCH_MS_RE = /^(?:1[5-9]\d{11}|2\d{12})$/;
const HTTP_STATUS_RUN_RE = /^[1-5]\d{2}(?:[ \t]+[1-5]\d{2}){2,}$/;
const ORDER_PREFIX_RE = /\b(?:order|ref|reference|tracking|shipment|invoice|awb|waybill)[ \t]+#?$/i;
const LIKELY_PHONE_PREFIX_RE = /^(?:05|00|9665|\u0660\u0665|\u0660\u0660|\u06F0\u06F5|\u06F0\u06F0)/;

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

function shouldSkipPhoneRedactionForField(keyHint: string | undefined, value: string): boolean {
  if (!keyHint) return false;
  const normalized = normalizeKeyForSensitivityCheck(keyHint);
  if (!NON_PHONE_ID_KEY_RE.test(normalized)) return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (EXPLICIT_PHONE_PREFIX_RE.test(trimmed)) return false;
  if (WORD_CONTEXT_RE.test(trimmed)) return false;
  return true;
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

function countDigits(value: string): number {
  const digits = value.match(DIGIT_RE);
  return digits ? digits.length : 0;
}

function isProtectedSinglePhoneCandidate(
  candidate: string,
  start: number,
  end: number,
  full: string,
): boolean {
  const prev = start > 0 ? full[start - 1] : "";
  const next = end < full.length ? full[end] : "";
  if (prev && /[A-Za-z0-9_]/.test(prev)) return true;
  if (next && /[A-Za-z0-9_]/.test(next)) return true;

  const trimmed = candidate.trim();
  const hasPlusPrefix = trimmed.startsWith("+") || /^%2b/i.test(trimmed);
  if (hasPlusPrefix) return false;

  if (prev === "#") return true;
  if (prev === "-" && start >= 2 && /[A-Za-z]/.test(full[start - 2])) return true;
  if (prev === "." && trimmed.includes(".") && start >= 2 && /[A-Za-z0-9]/.test(full[start - 2])) {
    return true;
  }
  if (
    ISO_DATE_RE.test(trimmed) ||
    COMPACT_DATE_RE.test(trimmed) ||
    DOTTED_DATE_RE.test(trimmed) ||
    DECIMAL_FLOAT_RE.test(trimmed) ||
    EPOCH_MS_RE.test(trimmed) ||
    HTTP_STATUS_RUN_RE.test(trimmed)
  ) {
    return true;
  }
  if (
    !LIKELY_PHONE_PREFIX_RE.test(trimmed) &&
    /^\d{8,12}$/.test(trimmed) &&
    ORDER_PREFIX_RE.test(full.slice(Math.max(0, start - 24), start))
  ) {
    return true;
  }
  return false;
}

function isPhoneCandidate(
  candidate: string,
  start: number,
  end: number,
  full: string,
): boolean {
  const digitCount = countDigits(candidate);
  if (digitCount < 8 || digitCount > 15) return false;
  return !isProtectedSinglePhoneCandidate(candidate, start, end, full);
}

function scrubSplitParts(
  parts: string[],
  baseOffset: number,
  full: string,
): string {
  // parts alternates: [atom0, sep0, atom1, sep1, atom2, ...]
  const offsets: number[] = [];
  let pos = baseOffset;
  for (const part of parts) {
    offsets.push(pos);
    pos += part.length;
  }

  const out: string[] = [];
  let i = 0;
  while (i < parts.length) {
    if (i % 2 === 1) {
      out.push(parts[i]);
      i += 1;
      continue;
    }
    const atom = parts[i];
    const atomStart = offsets[i];
    const atomEnd = atomStart + atom.length;
    const atomDigits = countDigits(atom);

    if (atomDigits > 15 && atom.includes("-")) {
      out.push(scrubSplitParts(atom.split(DASH_SUBPART_RE), atomStart, full));
      i += 1;
      continue;
    }

    if (atomDigits >= 8) {
      if (isPhoneCandidate(atom, atomStart, atomEnd, full)) {
        out.push("[REDACTED]");
      } else {
        out.push(atom);
      }
      i += 1;
      continue;
    }

    // Shorter atom (< 8 digits): try combining consecutive atoms (up to 4 parts, <= 15 digits)
    // to catch a spaced/formatted phone number immediately following an order number or date.
    let matchedEndIdx = -1;
    let combined = atom;
    let combinedDigits = atomDigits;
    for (let j = i + 2; j < parts.length && j <= i + 8; j += 2) {
      const nextAtom = parts[j];
      const nextDigits = countDigits(nextAtom);
      if (nextDigits >= 8 && combinedDigits < 8 && j === i + 2) {
        // Don't merge a tiny prefix into an already-complete standalone phone/ID unless prefix is country/area code.
        if (!/^(?:\+|%2[bB]|\(|00|\d{1,4}$)/.test(atom)) break;
      }
      combined += parts[j - 1] + nextAtom;
      combinedDigits += nextDigits;
      if (combinedDigits > 15) break;
      const spanEnd = offsets[j] + nextAtom.length;
      if (isPhoneCandidate(combined, atomStart, spanEnd, full)) {
        matchedEndIdx = j;
      }
    }

    if (matchedEndIdx !== -1) {
      out.push("[REDACTED]");
      i = matchedEndIdx + 1;
    } else {
      out.push(atom);
      i += 1;
    }
  }
  return out.join("");
}

function scrubPhoneCluster(cluster: string, offset: number, full: string): string {
  const end = offset + cluster.length;
  const totalDigits = countDigits(cluster);
  if (totalDigits < 8) return cluster;

  if (totalDigits <= 15) {
    if (isPhoneCandidate(cluster, offset, end, full)) {
      return "[REDACTED]";
    }
    // Single protected value (e.g. HTTP status run, decimal float, YYYYMMDD, Android build, order #10048213)
    // without an extra phone attached: leave intact.
    const parts = cluster.split(CLUSTER_SUBPART_RE);
    if (parts.length <= 1) return cluster;
    if (HTTP_STATUS_RUN_RE.test(cluster.trim())) return cluster;
    // Check if an order number / date prefix caused the whole cluster to be rejected while a phone follows.
    const firstAtom = parts[0];
    if (isProtectedSinglePhoneCandidate(firstAtom, offset, offset + firstAtom.length, full)) {
      return scrubSplitParts(parts, offset, full);
    }
    return cluster;
  }

  // Cluster has > 15 digits (e.g. adjacent phones separated by space/slash/dash, or ID + phone):
  // split into shorter digit groups and scrub each candidate independently.
  const spaceSlashParts = cluster.split(CLUSTER_SUBPART_RE);
  if (spaceSlashParts.length > 1) {
    return scrubSplitParts(spaceSlashParts, offset, full);
  }
  if (cluster.includes("-")) {
    return scrubSplitParts(cluster.split(DASH_SUBPART_RE), offset, full);
  }
  return cluster;
}

function scrubPhonesInSegment(segment: string): string {
  return segment.replace(DIGIT_CLUSTER_RE, (cluster, offset: number, full: string) =>
    scrubPhoneCluster(cluster, offset, full),
  );
}

function scrubFreeTextPhones(text: string): string {
  const protectedRanges = findProtectedRanges(text);
  if (protectedRanges.length === 0) {
    return scrubPhonesInSegment(text);
  }
  const out: string[] = [];
  let cursor = 0;
  for (const [start, end] of protectedRanges) {
    if (start > cursor) {
      out.push(scrubPhonesInSegment(text.slice(cursor, start)));
    }
    out.push(text.slice(start, end));
    cursor = end;
  }
  if (cursor < text.length) {
    out.push(scrubPhonesInSegment(text.slice(cursor)));
  }
  return out.join("");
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
 * while staying idempotent across repeated passes, capping input at 8 KB, preserving the
 * truncation signal for credential redaction at the 8 KB edge, and keeping embedded/trailing
 * truncation markers from triggering withhold.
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
  // Run credential redaction FIRST on the exact 8 KB prefix (with an explicit over-cap marker
  // whenever truncated) so earlier phone/email shortening can never hide a half-token at the edge.
  const outboxInput = overCap
    ? `${asciiMarkers.slice(0, MAX_LOG_REDACTION_INPUT_CHARS)} `
    : asciiMarkers;
  const credentialRedacted = redactOutboxErrorText(outboxInput);
  if (credentialRedacted.startsWith("[REDACTED:")) {
    return credentialRedacted;
  }

  const outboxTruncated = credentialRedacted.endsWith(TRUNCATION_SUFFIX);
  const credentialBody = outboxTruncated
    ? credentialRedacted.slice(0, -TRUNCATION_SUFFIX.length)
    : credentialRedacted;
  const piiScrubbed = scrubFreeTextPii(credentialBody, options);
  if (
    (hasTruncationSuffix || overCap || outboxTruncated) &&
    !piiScrubbed.endsWith(TRUNCATION_SUFFIX) &&
    !piiScrubbed.startsWith("[REDACTED:")
  ) {
    return `${piiScrubbed}${TRUNCATION_SUFFIX}`;
  }
  return piiScrubbed;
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
  let rawMessage = "Error";
  try {
    rawMessage = typeof error.message === "string" && error.message ? error.message : "Error";
  } catch {
    rawMessage = "Error";
  }
  const out: Record<string, unknown> = {
    name: SAFE_ERROR_NAME_RE.test(rawName) ? rawName : "Error",
    message: truncateText(redactMobileLogText(rawMessage), options.maxStringChars),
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
        skipPhoneRedaction: field !== "hint" && shouldSkipPhoneRedactionForField(field, fieldValue),
      });
      out[field] = truncateText(cleaned, options.maxStringChars);
    }
  }

  // Supabase FunctionsHttpError stores HTTP status on `error.context.status`.
  if (out.status === undefined) {
    try {
      const ctx = record.context;
      if (ctx && typeof ctx === "object" && !Array.isArray(ctx)) {
        const ctxStatus = (ctx as Record<string, unknown>).status;
        if (typeof ctxStatus === "number" && Number.isFinite(ctxStatus)) {
          out.status = ctxStatus;
        }
      }
    } catch {
      // Ignore throwing context getters.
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
        skipPhoneRedaction: shouldSkipPhoneRedactionForField(keyHint, value),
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
