import { redactOutboxErrorText } from "@masarx/mobile-core";

const SENSITIVE_MOBILE_LOG_KEY_RE =
  /(?:^|[_.-])(?:token|secret|password|passwd|pwd|authorization|cookie|cookies|apikey|api_key|jwt|signature|otp|pin|credential|credentials|phone|mobile|email|address|street|customer_name|recipient|full_name|national_id|iban|latitude|longitude|lat|lng|coords|coordinates|ip_address|username)(?:$|[_.-])/i;

const CONTACT_OR_LOCATION_URL_RE = /^(?:tel|sms|mailto):/i;
const CONTACT_HOST_RE = /^(?:wa\.me|api\.whatsapp\.com)$/i;
const MAPS_HOST_RE = /^(?:www\.)?(?:google\.com|maps\.google\.com|maps\.apple\.com|waze\.com)$/i;

export function isSensitiveMobileLogKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return true;
  if (/token|secret|password|authorization/i.test(trimmed)) return true;
  return SENSITIVE_MOBILE_LOG_KEY_RE.test(trimmed);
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
    if (MAPS_HOST_RE.test(host) && (parsed.pathname.includes("/maps") || host !== "www.google.com" && host !== "google.com")) {
      return `${parsed.origin}${parsed.pathname}`;
    }
    const hadTrailingSlash = /^https?:\/\/[^/?#]+\//.test(trimmed);
    const pathname = parsed.pathname === "/" && !hadTrailingSlash ? "" : parsed.pathname;
    return redactOutboxErrorText(`${parsed.origin}${pathname}`);
  } catch {
    return redactOutboxErrorText(trimmed.replace(/[?#][\s\S]*$/, ""));
  }
}

export type SanitizeMobileLogOptions = {
  depth?: number;
  maxStringChars?: number;
  maxKeyChars?: number;
  formatError?: (error: Error) => string;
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
  if (typeof value === "string") {
    const cleaned =
      keyHint && /^url$/i.test(keyHint.trim())
        ? sanitizeMobileLogUrl(value)
        : redactOutboxErrorText(value);
    return truncateText(cleaned, options.maxStringChars);
  }
  if (value instanceof Error) {
    const formatted = options.formatError
      ? options.formatError(value)
      : redactOutboxErrorText(value.message || "Error");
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
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    const trimmedKey = key.trim();
    if (!trimmedKey) continue;
    if (typeof options.maxKeyChars === "number" && trimmedKey.length > options.maxKeyChars) {
      continue;
    }
    if (isSensitiveMobileLogKey(trimmedKey)) continue;
    out[trimmedKey] = sanitizeMobileLogValue(value, options, trimmedKey);
  }
  return out;
}
