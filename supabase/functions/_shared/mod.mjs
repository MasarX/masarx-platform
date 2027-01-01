const SECRETISH_ENV_KEY_PATTERN = /(token|jwt|key|password|secret)/i;

const sanitizeEnvValue = (key, value) => {
  const raw = String(value ?? "");
  if (!raw) return "";

  let out = raw.trim();
  // Strip control chars that break fetch Headers and other protocol parsers.
  out = out.replace(/[\u0000-\u001F\u007F]/g, "");

  if (SECRETISH_ENV_KEY_PATTERN.test(String(key || ""))) {
    // Secret material should be whitespace-free and ASCII-safe.
    out = out
      .replace(/[\u200B-\u200D\u2060\uFEFF\u2028\u2029]/g, "")
      .replace(/\s+/g, "")
      .replace(/[^\x20-\x7E]/g, "");
  }

  return out.trim();
};

export const readEnv = (primary, fallbacks = []) => {
  const getter = typeof globalThis.Deno?.env?.get === "function"
    ? (key) => globalThis.Deno.env.get(key)
    : () => "";
  // Production Edge deployments receive canonical EDGE_* addresses from the
  // release secret file. Generic URL aliases are local/CI-only so a stale
  // SUPABASE_URL or API_URL cannot silently retarget a production function.
  const unsafeProductionAliases = new Set([
    "SUPABASE_URL", "API_URL", "NEXT_PUBLIC_SUPABASE_URL", "VITE_SUPABASE_URL",
  ]);
  const keys = getter("EDGE_ENVIRONMENT") === "prod"
    ? [primary, ...fallbacks.filter((key) => !unsafeProductionAliases.has(key))]
    : [primary, ...fallbacks];
  for (const key of keys) {
    const value = sanitizeEnvValue(key, getter(key));
    if (value && value.length > 0) {
      return value;
    }
  }
  return "";
};

// The smoke shortcut answers before authentication, so staging and production ignore a flag left on by mistake.
export const isEdgeSmokeRequest = (req) =>
  !["stg", "prod"].includes(readEnv("EDGE_ENVIRONMENT")) &&
  readEnv("EDGE_SMOKE_ALLOW") === "1" &&
  req.headers.get("x-smoke-test") === "edge-allow";

// The inbound gateway and the worker's configured gateway can be on different networks.
export const resolveSupabaseUrl = (configuredUrl) => {
  try {
    return new URL(configuredUrl).origin;
  } catch {
    return configuredUrl.replace(/\/+$/g, "");
  }
};

// Prefer over-redaction to prevent accidental credential leakage in structured logs.
// Match common secret-bearing keys including prefixed header names (e.g. x-webhook-token, x-signature, x-hub-signature-256).
const LOG_SENSITIVE_KEY_PATTERN =
  /(authorization|cookie|set-cookie|x-api-key|api[_-]?key|password|secret|token|signature|private[_-]?key)/i;
const LOG_PRIVATE_DATA_KEY_PATTERN =
  /(?:^(?:.*(?:name|email|phone|address|contact|payload|headers|body|path|url)|query[_-]?(?:string|params)|content[_-]?type|rpc[_-]?error|error[_-]?stack)$|(?:^|[_-])(?:email|e[_-]?mail|phone|mobile|tel(?:ephone)?|address|street|contact|full[_-]?name|first[_-]?name|last[_-]?name|customer[_-]?name|recipient[_-]?name|sender[_-]?name|driver[_-]?name|user[_-]?name|person[_-]?name|national[_-]?id|iqama|iban|card[_-]?number|date[_-]?of[_-]?birth|birth[_-]?date|dob|ssn|passport|medical|diagnosis|symptom|allerg(?:y|ies)|prescription|blood[_-]?type|disability|injury|illness|fit[_-]?to[_-]?drive|health[_-]?(?:status|detail|details|condition|note|notes|record|info|data|history))(?:$|[_-]))/i;
const LOG_JWT_PATTERN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const LOG_BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9+/=._-]+\b/gi;
const LOG_EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const LOG_PROTECTED_ID_SPAN_PATTERN =
  /\b(?:[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})\b/gi;
const LOG_PHONE_PATTERN =
  /(^|[^A-Za-z0-9_\u0660-\u0669\u06F0-\u06F9-])((?:\+|[0\u0660\u06F0]{2})[ \t\u00A0]?[0-9\u0660-\u0669\u06F0-\u06F9][0-9\u0660-\u0669\u06F0-\u06F9 \t\u00A0().-]{6,18}[0-9\u0660-\u0669\u06F0-\u06F9]|[0\u0660\u06F0][5\u0665\u06F5][0-9\u0660-\u0669\u06F0-\u06F9 \t\u00A0-]{7,12}[0-9\u0660-\u0669\u06F0-\u06F9]|[9\u0669\u06F9][6\u0666\u06F6]{2}[ \t\u00A0-]?[5\u0665\u06F5][0-9\u0660-\u0669\u06F0-\u06F9 \t\u00A0-]{7,12}[0-9\u0660-\u0669\u06F0-\u06F9]|[\u0660-\u0669\u06F0-\u06F9][\u0660-\u0669\u06F0-\u06F9 \t\u00A0().-]{6,16}[\u0660-\u0669\u06F0-\u06F9])(?=$|[^A-Za-z0-9_\u0660-\u0669\u06F0-\u06F9-])/g;
const LOG_KV_SECRET_PATTERN =
  /(^|[^a-z0-9_-])((?:["']?)(?:authorization|cookie|set-cookie|x-api-key|(?:[a-z0-9]+[_-])*(?:api[_-]?key|password|secret|token|signature|private[_-]?key))["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}]+)/gi;
const INGRESS_SECRET_QUERY_PATTERN =
  /(^|[?&])(token|auth_token|api_key|apikey|secret|signature|hmac|x_signature|x-signature|x-hub-signature|x-hub-signature-256|key|password|credential)=([^&#\s]*)/gi;
const INGRESS_FORWARDED_PATH_HEADERS = new Set([
  "x-forwarded-path",
  "x-forwarded-url",
  "x-original-uri",
  "x-rewrite-url",
  "x-envoy-original-path",
  "referer",
]);
const UUID_CANONICAL_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_HEX_PATTERN = /^[0-9a-f]{32}$/i;
const SHARED_STORAGE_NAMESPACES = new Set(["global", "fonts"]);
const INVALID_STORAGE_KEY_CHARACTERS = /[\\\p{Cc}]/u;
const STORAGE_OBJECT_URL = /^https?:\/\/[^/?#\\]+\/storage\/v1\/object\/(?:public\/|sign\/|authenticated\/)?([^/?#]+)\/([^?#]+)(?:[?#].*)?$/i;

export const canonicalStorageKey = (value, organizationId, { write = false, allowShared = false } = {}) => {
  if (typeof value !== "string" || typeof organizationId !== "string" || !UUID_CANONICAL_PATTERN.test(organizationId) ||
    INVALID_STORAGE_KEY_CHARACTERS.test(value)) return null;

  let key;
  try {
    key = decodeURIComponent(value);
  } catch {
    return null;
  }

  const [namespace, ...segments] = key.split("/");
  if (segments.length === 0 || INVALID_STORAGE_KEY_CHARACTERS.test(key) ||
    segments.some((segment) => !segment || segment === "." || segment === "..")) return null;
  if (write) {
    return namespace === organizationId && key === value &&
        segments.every((segment) => /^[A-Za-z0-9._-]+$/.test(segment))
      ? key : null;
  }
  return namespace === organizationId || (allowShared && SHARED_STORAGE_NAMESPACES.has(namespace)) ? key : null;
};

export const isStorageBucketId = (value) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value);

export const parseStorageObjectUrl = (value) => {
  if (INVALID_STORAGE_KEY_CHARACTERS.test(value)) return null;
  // Inspect the supplied path before URL parsing can remove dot segments.
  const match = STORAGE_OBJECT_URL.exec(value);
  return match && isStorageBucketId(match[1]) ? { bucket: match[1], path: match[2] } : null;
};

const TRACEPARENT_VERSION_PATTERN = /^[0-9a-f]{2}$/i;
const TRACEPARENT_TRACE_ID_PATTERN = /^[0-9a-f]{32}$/i;
const TRACEPARENT_SPAN_ID_PATTERN = /^[0-9a-f]{16}$/i;
const TRACEPARENT_FLAGS_PATTERN = /^[0-9a-f]{2}$/i;

const trimToNull = (value) => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

export const redactIngressSecretText = (value) => {
  if (typeof value !== "string") return value;
  return value
    .replace(/(\/api-gateway\/t\/)[^/?#\s]+/gi, "$1[redacted]")
    .replace(/(\/api-gateway\/)(?!t(?:\/|$))[^/?#\s]+/gi, "$1[redacted]")
    .replace(INGRESS_SECRET_QUERY_PATTERN, "$1$2=[redacted]");
};

export const redactIngressForwardedHeaders = (headers = {}) => {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return {};
  const redacted = { ...headers };
  for (const [key, value] of Object.entries(redacted)) {
    if (!INGRESS_FORWARDED_PATH_HEADERS.has(String(key).toLowerCase())) continue;
    if (typeof value === "string") redacted[key] = redactIngressSecretText(value);
  }
  return redacted;
};

const TRACEPARENT_FULL_PATTERN = /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i;

const normalizeLogKey = (key) =>
  String(key ?? "")
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();

const normalizeLogDigits = (value) =>
  value.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (ch) => {
    const code = ch.charCodeAt(0);
    if (code >= 0x0660 && code <= 0x0669) return String(code - 0x0660);
    if (code >= 0x06f0 && code <= 0x06f9) return String(code - 0x06f0);
    return ch;
  });

const redactPhoneNumbersInSegment = (segment) =>
  segment.replace(LOG_PHONE_PATTERN, (full, prefix, phone) => {
    const normalized = normalizeLogDigits(phone);
    if (/^(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(normalized)) {
      return full;
    }
    const digitCount = normalized.replace(/\D/g, "").length;
    if (digitCount < 8 || digitCount > 15) {
      return full;
    }
    return `${prefix}[redacted]`;
  });

const redactPhoneNumbersForLog = (text) => {
  let result = "";
  let lastIndex = 0;
  LOG_PROTECTED_ID_SPAN_PATTERN.lastIndex = 0;
  let match;
  while ((match = LOG_PROTECTED_ID_SPAN_PATTERN.exec(text)) !== null) {
    result += redactPhoneNumbersInSegment(text.slice(lastIndex, match.index));
    result += match[0];
    lastIndex = match.index + match[0].length;
  }
  result += redactPhoneNumbersInSegment(text.slice(lastIndex));
  return result;
};

const redactStringForLog = (value) => {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (
    UUID_CANONICAL_PATTERN.test(trimmed) ||
    TRACEPARENT_TRACE_ID_PATTERN.test(trimmed) ||
    TRACEPARENT_FULL_PATTERN.test(trimmed)
  ) {
    return trimmed;
  }
  return redactPhoneNumbersForLog(
    redactIngressSecretText(value)
      .replace(LOG_BEARER_PATTERN, "$1 [redacted]")
      .replace(LOG_KV_SECRET_PATTERN, "$1$2[redacted]")
      .replace(LOG_JWT_PATTERN, "[redacted_jwt]")
      .replace(LOG_EMAIL_PATTERN, "[redacted]"),
  );
};

export const redactLogValue = (value, maxDepth = 6) => {
  const walk = (current, depth) => {
    if (current === null || current === undefined) return current;
    if (depth > maxDepth) return "[truncated]";

    if (typeof current === "string") {
      return redactStringForLog(current);
    }

    if (Array.isArray(current)) {
      return current.map((item) => walk(item, depth + 1));
    }

    if (typeof current === "object") {
      const out = {};
      for (const [key, rawValue] of Object.entries(current)) {
        const normalizedKey = normalizeLogKey(key);
        const isBooleanFlagKey = /^has[_-]/i.test(normalizedKey) && typeof rawValue === "boolean";
        if (!isBooleanFlagKey && (LOG_SENSITIVE_KEY_PATTERN.test(normalizedKey) || LOG_PRIVATE_DATA_KEY_PATTERN.test(normalizedKey))) {
          out[key] = "[redacted]";
        } else {
          out[key] = walk(rawValue, depth + 1);
        }
      }
      return out;
    }

    return current;
  };

  return walk(value, 0);
};

export const normalizeUuid = (value) => {
  const trimmed = trimToNull(value);
  if (!trimmed) return null;
  const raw = trimmed.toLowerCase();
  if (UUID_CANONICAL_PATTERN.test(raw)) return raw;
  if (UUID_HEX_PATTERN.test(raw)) {
    return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`;
  }
  return null;
};

const uuidToTraceId = (uuid) => {
  const normalized = normalizeUuid(uuid);
  const traceId = normalized?.replace(/-/g, "");
  return traceId && !/^0{32}$/.test(traceId) ? traceId : null;
};

const traceIdToUuid = (traceId) => {
  const trimmed = trimToNull(traceId);
  if (!trimmed) return null;
  const hex = trimmed.toLowerCase();
  if (!TRACEPARENT_TRACE_ID_PATTERN.test(hex)) return null;
  if (/^0{32}$/.test(hex)) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const bytesToHex = (bytes) =>
  Array.from(bytes).map((byte) => byte.toString(16).padStart(2, "0")).join("");

const generateUuidV4Fallback = () => {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
      const bytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(bytes);
      // RFC 4122 v4 variant.
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = bytesToHex(bytes);
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  } catch (_err) {
    // ignore
  }
  // Last-resort deterministic shape (still UUID-format); randomness quality may be weaker but stays parseable.
  const seed = `${Date.now()}${Math.random()}${Math.random()}`.replace(/[^0-9]/g, "").padEnd(32, "0").slice(0, 32);
  return `${seed.slice(0, 8)}-${seed.slice(8, 12)}-4000-8000-${seed.slice(20)}`;
};

export const parseTraceparent = (value) => {
  const trimmed = trimToNull(value);
  if (!trimmed) return null;
  const parts = trimmed.split("-");
  if (parts.length < 4) return null;

  const version = String(parts[0] || "").toLowerCase();
  const traceId = String(parts[1] || "").toLowerCase();
  const parentId = String(parts[2] || "").toLowerCase();
  const traceFlags = String(parts[3] || "").toLowerCase();

  if (!TRACEPARENT_VERSION_PATTERN.test(version)) return null;
  if (version === "ff") return null;
  if (!TRACEPARENT_TRACE_ID_PATTERN.test(traceId) || /^0{32}$/.test(traceId)) return null;
  if (!TRACEPARENT_SPAN_ID_PATTERN.test(parentId) || /^0{16}$/.test(parentId)) return null;
  if (!TRACEPARENT_FLAGS_PATTERN.test(traceFlags)) return null;

  // v00 forbids additional fields.
  if (version === "00" && parts.length !== 4) return null;

  return { version, traceId, parentId, traceFlags };
};

export const formatTraceparent = ({ version = "00", traceId, parentId, traceFlags = "01" }) => {
  const v = String(version || "").toLowerCase();
  const t = String(traceId || "").toLowerCase();
  const p = String(parentId || "").toLowerCase();
  const f = String(traceFlags || "").toLowerCase();
  if (!TRACEPARENT_VERSION_PATTERN.test(v) || v === "ff") return "";
  if (!TRACEPARENT_TRACE_ID_PATTERN.test(t) || /^0{32}$/.test(t)) return "";
  if (!TRACEPARENT_SPAN_ID_PATTERN.test(p) || /^0{16}$/.test(p)) return "";
  if (!TRACEPARENT_FLAGS_PATTERN.test(f)) return "";
  return `${v}-${t}-${p}-${f}`;
};

export const generateSpanId = () => {
  const bytes = new Uint8Array(8);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    // Best-effort fallback.
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  // Avoid invalid all-zero IDs.
  if (bytes.every((b) => b === 0)) bytes[7] = 1;
  return bytesToHex(bytes);
};

const sanitizeTracestate = (value) => {
  const trimmed = trimToNull(value);
  if (!trimmed) return null;
  // Per W3C Trace Context: propagate at least 512 characters (combined). Clamp to be safe.
  return trimmed.length > 512 ? trimmed.slice(0, 512) : trimmed;
};

const readRequestHeader = (req, name) => {
  try {
    return req?.headers?.get?.(name) || "";
  } catch {
    return "";
  }
};

// A contextual request is already inside the server span. Only a new inbound
// request starts a child, even when a legacy handler resolves the context again.
const invocationTraces = new WeakMap();
export const resolveTraceContext = (req, correlationId, sampleTrace) => {
  const existing = invocationTraces.get(req);
  if (existing) return existing;
  const parsed = parseTraceparent(readRequestHeader(req, "traceparent"));
  const traceId = parsed?.traceId || uuidToTraceId(correlationId) || uuidToTraceId(generateUuidV4Fallback());
  const spanId = generateSpanId();
  const flags = parseInt(parsed?.traceFlags ?? "01", 16);
  const sampled = Boolean(flags & 1) && (!sampleTrace || sampleTrace(traceId));
  return {
    traceparent: formatTraceparent({
      version: parsed?.version,
      traceId,
      parentId: spanId,
      traceFlags: (sampled ? flags : flags & ~1).toString(16).padStart(2, "0"),
    }),
    tracestate: sanitizeTracestate(readRequestHeader(req, "tracestate")),
    trace_id: traceId,
    span_id: spanId,
    parent_span_id: parsed?.parentId,
    sampled,
  };
};

export const resolveCorrelationId = (req, fallback = "") => {
  const fromCorrelationHeader = normalizeUuid(readRequestHeader(req, "x-correlation-id"));
  if (fromCorrelationHeader) return fromCorrelationHeader;

  const fromTraceparent = parseTraceparent(readRequestHeader(req, "traceparent"));
  if (fromTraceparent) {
    const asUuid = traceIdToUuid(fromTraceparent.traceId);
    if (asUuid) return asUuid;
  }

  const fromRequestId = normalizeUuid(readRequestHeader(req, "x-request-id"));
  if (fromRequestId) return fromRequestId;

  const fallbackValue = normalizeUuid(fallback);
  if (fallbackValue) return fallbackValue;

  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return normalizeUuid(globalThis.crypto.randomUUID()) || generateUuidV4Fallback();
  }

  return generateUuidV4Fallback();
};

/**
 * Builds the common response envelope used by Edge Functions.
 * Correlation and request IDs are returned in both headers and JSON so browser,
 * API, and structured-log callers can join the same request without trusting
 * an arbitrary caller supplied value.
 */
const passThroughResponses = new WeakSet();

/** Preserve exact domain receipts and upstream results while still attaching transport headers. */
export const markEdgeResponsePassThrough = (response) => {
  if (response instanceof Response) passThroughResponses.add(response);
  return response;
};

export const createEdgeResponseContext = (req, { baseHeaders = {} } = {}, sampleTrace) => {
  const correlationId = resolveCorrelationId(req);
  // A single validated transport identifier joins correlation, request, and trace
  // headers. Domain payload identifiers are preserved by the response normalizer.
  const requestId = correlationId;
  const trace = resolveTraceContext(req, correlationId, sampleTrace);
  const headers = new Headers(baseHeaders);
  headers.set("content-type", headers.get("content-type") || "application/json");
  headers.set("cache-control", headers.get("cache-control") || "no-store");
  headers.set("x-correlation-id", correlationId);
  headers.set("x-request-id", requestId);
  if (trace.traceparent) headers.set("traceparent", trace.traceparent);
  if (trace.tracestate) headers.set("tracestate", trace.tracestate);

  const json = (status, body = {}) => {
    const source = body && typeof body === "object" && !Array.isArray(body) ? body : { data: body };
    const envelope = {
      ...source,
    };
    // Preserve validated domain identifiers while keeping transport headers
    // canonical. Invalid or missing payload identifiers fall back to transport.
    setResponseIdentifiers(envelope, { correlationId, requestId, trace }, { preserveDomainIds: true });
    return new Response(JSON.stringify(envelope), { status, headers: new Headers(headers) });
  };
  const error = (status, code) => json(status, { ok: false, error: { code: safeResponseCode(code, status) } });
  const empty = (status) => new Response(null, { status, headers: new Headers(headers) });

  return { correlationId, requestId, trace, headers, json, error, empty };
};

const safeResponseCode = (value, status) => {
  const candidate = typeof value === "string" ? value.trim().toLowerCase() : "";
  // Only preserve an already-coded reason. Human-readable messages and
  // arbitrary upstream values must never become public error codes.
  if (candidate && candidate.length <= 96 && /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(candidate)) {
    return normalizeErrorCode(candidate, `http_${status}`);
  }
  return `http_${status}`;
};

const safeErrorResponse = (status, edge, code = `http_${status}`, headers = edge.headers) => {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("content-type", "application/json");
  return new Response(JSON.stringify({
    ok: false,
    error: { code: safeResponseCode(code, status) },
    correlation_id: edge.correlationId,
    request_id: edge.requestId,
    trace_id: edge.trace.trace_id || null,
  }), { status, headers: responseHeaders });
};

const isStableReasonCode = (value) =>
  typeof value === "string" && value.trim().length <= 96 && /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i.test(value.trim());

const isUnsafeErrorMessage = (value) => {
  if (typeof value !== "string") return true;
  return /(?:exception|stack|traceback|private|raw|database|postgres|supabase|sqlstate|unauthori[sz]ed|authentication|authorization|token|jwt|bearer|password|credential|secret|internal error|failed to fetch|cannot read|undefined|null)/i.test(value);
};

const sanitizeNestedErrorValue = (value) => {
  if (Array.isArray(value)) return value.map(sanitizeNestedErrorValue);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    const lowerKey = String(key).toLowerCase();
    if (["details", "hint", "raw", "stack", "cause"].includes(lowerKey)) continue;
    if (lowerKey === "message" && isUnsafeErrorMessage(nestedValue)) continue;
    out[key] = sanitizeNestedErrorValue(nestedValue);
  }
  return out;
};

const sanitizeErrorBody = (body, status) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: { code: `http_${status}` } };
  }
  // The webhook parser has a public string error alongside its structured
  // code. Rebuild that exact contract without forwarding parser diagnostics.
  if (status === 400 && body.code === "invalid_json_payload" && typeof body.error === "string") {
    const message = "Invalid JSON payload";
    if (body.error === message) return { status, code: body.code, message, error: message };
    return { status, code: body.code, error: { code: safeResponseCode(body.error, status) } };
  }
  // Preserve safe, locally-authored messages while recursively removing
  // diagnostics and unsafe messages from every nested object.
  const source = sanitizeNestedErrorValue(body);
  if (!source.code) source.ok = false;
  if (typeof source.error === "string") {
    source.error = { code: safeResponseCode(source.error, status) };
  } else if (source.error && typeof source.error === "object" && !Array.isArray(source.error)) {
    const code = safeResponseCode(source.error.code, status);
    const safeError = { code };
    for (const [key, value] of Object.entries(source.error)) {
      const lowerKey = String(key).toLowerCase();
      if (lowerKey === "code" || ["details", "hint", "raw", "stack", "cause"].includes(lowerKey)) continue;
      safeError[key] = sanitizeNestedErrorValue(value);
    }
    source.error = safeError;
  } else if (!source.code) {
    source.error = { code: `http_${status}` };
  }
  if (Object.prototype.hasOwnProperty.call(source, "code")) source.code = safeResponseCode(source.code, status);
  if (Array.isArray(source.error)) source.error = { code: `http_${status}` };
  return source;
};

const setResponseIdentifiers = (source, edge, { preserveDomainIds = false } = {}) => {
  const domainCorrelationId = preserveDomainIds ? normalizeUuid(source.correlation_id) : null;
  const domainRequestId = preserveDomainIds ? normalizeUuid(source.request_id) : null;
  source.correlation_id = domainCorrelationId || edge.correlationId;
  source.request_id = domainRequestId || edge.requestId;
  source.trace_id = edge.trace.trace_id || null;
  return source;
};

const requestWithResponseContext = (req, edge) => {
  try {
    if (!req?.headers) return null;
    // Deno.serve Request headers are immutable. Clone only the headers and
    // proxy the original request so its body stream is never consumed or teed.
    const headers = new Headers(req.headers);
    headers.set("x-correlation-id", edge.correlationId);
    headers.set("x-request-id", edge.requestId);
    if (edge.trace.traceparent) headers.set("traceparent", edge.trace.traceparent);
    if (edge.trace.tracestate) headers.set("tracestate", edge.trace.tracestate);

    const contextual = new Proxy(req, {
      get(target, property) {
        if (property === "headers") return headers;
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    invocationTraces.set(contextual, edge.trace);
    return contextual;
  } catch {
    return null;
  }
};

const withResponseContext = async (response, edge, { preserveJsonBody = false } = {}) => {
  if (!(response instanceof Response)) {
    return safeErrorResponse(500, edge, "invalid_edge_response");
  }

  const headers = new Headers(response.headers);
  const responseCorrelationId = normalizeUuid(response.headers.get("x-correlation-id"));
  const responseRequestId = normalizeUuid(response.headers.get("x-request-id"));
  headers.set("x-correlation-id", responseCorrelationId || edge.correlationId);
  headers.set("x-request-id", responseRequestId || edge.requestId);
  if (edge.trace.traceparent) headers.set("traceparent", edge.trace.traceparent);
  if (edge.trace.tracestate) headers.set("tracestate", edge.trace.tracestate);

  if (response.status === 204 || !response.body) {
    return new Response(null, { status: response.status, statusText: response.statusText, headers });
  }

  if (passThroughResponses.has(response)) {
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }

  const contentType = response.headers.get("content-type") || "";
  const isJson = /application\/(?:json|problem\+json)/i.test(contentType);
  if (!isJson) {
    // Textual error bodies are locally-owned ingress failures and must not
    // expose arbitrary upstream diagnostics. Binary payloads remain byte
    // stable because they cannot be safely reserialized here.
    if (response.status >= 400 && /^(?:text\/|application\/(?:xml|html))/i.test(contentType)) {
      return safeErrorResponse(response.status, edge, "edge.response.invalid_body", headers);
    }
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }

  try {
    const body = await response.clone().json();
    if (response.status >= 400) {
      const source = sanitizeErrorBody(body, response.status);
      setResponseIdentifiers(source, edge);
      if (responseCorrelationId) source.correlation_id = responseCorrelationId;
      if (responseRequestId) source.request_id = responseRequestId;
      headers.delete("content-length");
      return new Response(JSON.stringify(source), {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    if (Array.isArray(body)) {
      // Reuse the original stream so an existing content-length remains true
      // and array-shaped domain payloads are not rewritten.
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    if (preserveJsonBody) {
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    const source = body && typeof body === "object" ? body : { data: body };
    setResponseIdentifiers(source, edge, { preserveDomainIds: true });
    headers.delete("content-length");
    return new Response(JSON.stringify(source), { status: response.status, statusText: response.statusText, headers });
  } catch {
    if (response.status < 400) {
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    return safeErrorResponse(
      response.status >= 400 ? response.status : 502,
      edge,
      "edge.response.invalid_json",
      headers,
    );
  }
};

// Keep the optional exporter inside the packaged _shared tree. Never derive
// service or tenant labels from an inbound URL, token or unverified header.
async function invocationTelemetry(service) {
  const { resolveObservabilityConfig, createOtlpExporter, shouldSample } = await import("./observability.ts");
  const config = resolveObservabilityConfig({
    OTEL_EXPORTER_OTLP_ENDPOINT: readEnv("OTEL_EXPORTER_OTLP_ENDPOINT"),
    OTEL_EXPORTER_OTLP_HEADERS: readEnv("OTEL_EXPORTER_OTLP_HEADERS"),
    OTEL_EXPORTER_OTLP_TIMEOUT: readEnv("OTEL_EXPORTER_OTLP_TIMEOUT"),
    OTEL_TRACES_SAMPLER_ARG: readEnv("OTEL_TRACES_SAMPLER_ARG"),
    OTEL_SERVICE_NAME: service || readEnv("OTEL_SERVICE_NAME", ["EDGE_SERVICE_NAME"]) || "edge",
    APP_ENV: readEnv("EDGE_ENVIRONMENT"),
  });
  if (!config) throw new Error("invalid_telemetry_config");
  return {
    config, exportSignals: createOtlpExporter(config),
    sampleTrace: traceId => config.enabled && shouldSample(traceId, config.sampleRate),
  };
}

async function observeInvocation(req, edge, response, durationMs, tenantId, { config, exportSignals }) {
  const { trace_id: traceId, span_id: spanId, sampled, parent_span_id: parentSpanId } = edge.trace;
  const correlationId = normalizeUuid(response.headers.get("x-correlation-id")) || edge.correlationId;
  const statusCode = response.status;
  const deliveries = [exportSignals("edge.invocation", {
    traceId, spanId, sampled, parentSpanId,
  }, { durationMs, failed: statusCode >= 400, statusCode, tenantId, correlationId })];
  if (readEnv("EDGE_INVOCATION_METRICS_ENABLED") === "1") {
    const url = readEnv("EDGE_SUPABASE_URL", ["SUPABASE_URL", "API_URL"]);
    const authAttempts = buildRpcAuthAttempts({
      secretKey: readEnv("EDGE_SUPABASE_SECRET_KEY", ["SUPABASE_SERVICE_ROLE_KEY"]),
    });
    if (!url || !authAttempts.length) throw new Error("missing_metric_writer");
    deliveries.push(invokeSupabaseRpcWithAuthFallback({
      url: resolveSupabaseUrl(url) + "/rest/v1/rpc/record_edge_invocation_metric_v1",
      authAttempts, timeoutMs: config.timeoutMs, fetchInit: { redirect: "error" },
      body: {
        p_service: config.serviceName,
        p_operation: /^(GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE)$/.test(req.method) ? req.method : "OTHER",
        p_duration_ms: durationMs, p_status_code: statusCode, p_trace_id: traceId,
        p_correlation_id: correlationId, p_sampled: sampled, p_organization_id: tenantId,
      },
    }).then(result => result.ok));
  }
  if (!(await Promise.all(deliveries)).every(Boolean)) throw new Error("metric_export_failed");
}

// Apply the shared transport envelope around legacy handlers while preserving their domain payloads.
export const withEdgeResponseContext = (handler, options = {}) => async (req, serverInfo) => {
  const enabled = (readEnv("OTEL_EXPORTER_OTLP_ENDPOINT") || readEnv("EDGE_INVOCATION_METRICS_ENABLED") === "1")
    && !/^(true|1)$/i.test(readEnv("OTEL_SDK_DISABLED"));
  const telemetry = enabled ? await invocationTelemetry(options.service).catch(() => null) : null;
  const edge = createEdgeResponseContext(req, options, telemetry?.sampleTrace);
  if (enabled && !telemetry) logStructured("warn", "edge.telemetry.config_failed", {
    correlation_id: edge.correlationId, trace_id: edge.trace.trace_id, span_id: edge.trace.span_id,
  });
  const started = globalThis.performance?.now() ?? Date.now();
  let tenantId = null;
  let response;
  try {
    const contextualRequest = requestWithResponseContext(req, edge);
    response = contextualRequest
      ? await withResponseContext(await handler(contextualRequest, serverInfo, id => { tenantId = normalizeUuid(id); }), edge, options)
      : safeErrorResponse(500, edge, "request_context_failed");
  } catch {
    response = safeErrorResponse(500, edge, "internal_error");
  }
  if (telemetry) {
    const duration = Math.max(0, Math.round((globalThis.performance?.now() ?? Date.now()) - started));
    const task = observeInvocation(req, edge, response, duration, tenantId, telemetry)
      .catch(() => logStructured("warn", "edge.telemetry.failed", {
        correlation_id: edge.correlationId, trace_id: edge.trace.trace_id, span_id: edge.trace.span_id,
      }));
    if (globalThis.EdgeRuntime?.waitUntil) globalThis.EdgeRuntime.waitUntil(task);
    else await task;
  }
  return response;
};

/**
 * Process-local, bounded fixed-window limiter for public Edge ingress.
 * The key includes the validated client IP and Origin so one browser origin
 * cannot consume another origin's budget. The database/token guard remains the
 * authoritative limit for contactless signing attempts.
 */
export const createEdgeRateLimiter = ({ limit = 30, windowMs = 60_000, maxEntries = 4096 } = {}) => {
  const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 30;
  const safeWindowMs = Number.isInteger(windowMs) && windowMs > 0 ? windowMs : 60_000;
  const safeMaxEntries = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 4096;
  const buckets = new Map();

  const keyFor = (req) => {
    const origin = trimToNull(req?.headers?.get?.("origin")) || "(none)";
    const ip = readClientIp(req) || "(unknown)";
    return `${ip}|${origin}`;
  };
  const prune = (now, protectedKey) => {
    for (const [key, bucket] of buckets) {
      if (key !== protectedKey && bucket.resetAt <= now) buckets.delete(key);
    }
    while (buckets.size >= safeMaxEntries) {
      const oldest = [...buckets.keys()].find((key) => key !== protectedKey);
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  };

  return {
    check(req, now = Date.now()) {
      const key = keyFor(req);
      prune(now, key);
      let bucket = buckets.get(key);
      if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + safeWindowMs };
        buckets.set(key, bucket);
      }
      if (bucket.count >= safeLimit) {
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
      }
      bucket.count += 1;
      return { allowed: true, retryAfterSeconds: 0 };
    },
    size() { return buckets.size; },
    reset() { buckets.clear(); },
  };
};

const normalizeErrorCode = (value, fallback = "edge.request.failed") => {
  const source = trimToNull(value) || fallback;
  return String(source)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "") || "edge.request.failed";
};

const LOGGABLE_DATABASE_ERROR_CODES = new Set([
  "08006", "22P02", "23502", "23503", "23505", "23514",
  "40001", "40P01", "42501", "42883", "42P01", "53300", "57014", "P0001",
  "PGRST116", "PGRST202", "PGRST204", "PGRST205", "PGRST301", "PGRST302", "PGRST303",
]);

export const databaseErrorCodeForLog = (code) =>
  typeof code === "string" && LOGGABLE_DATABASE_ERROR_CODES.has(code) ? code : null;

export const buildErrorEnvelope = ({
  status,
  code,
  message,
  correlationId,
  traceId,
  requestId,
  details,
  legacyError,
} = {}) => {
  const httpStatus = Number.isFinite(Number(status)) ? Number(status) : 500;
  const errorMessage = trimToNull(message) || "Request failed";
  const envelope = {
    code: normalizeErrorCode(code, `http_${httpStatus}`),
    message: errorMessage,
    status: httpStatus,
    correlation_id: normalizeUuid(correlationId) || null,
    trace_id: trimToNull(traceId),
    request_id: trimToNull(requestId),
    error: trimToNull(legacyError) || errorMessage,
  };

  if (details && typeof details === "object") {
    const keys = Object.keys(details);
    if (keys.length > 0) {
      envelope.details = details;
    }
  }

  return envelope;
};

export const classifyError = (error) => {
  const text = typeof error === "string"
    ? error
    : (error && typeof error === "object" && "message" in error)
      ? String(error.message || "")
      : "";
  const lowered = text.toLowerCase();

  if (lowered.includes("timeout") || lowered.includes("timed out")) return "timeout";
  if (
    lowered.includes("unauthorized") ||
    lowered.includes("forbidden") ||
    lowered.includes("not allowed") ||
    lowered.includes("missing authorization")
  ) {
    return "auth";
  }
  if (
    lowered.includes("invalid") ||
    lowered.includes("malformed") ||
    lowered.includes("validation")
  ) {
    return "validation";
  }
  if (
    lowered.includes("upstream") ||
    lowered.includes("rpc") ||
    lowered.includes("network") ||
    lowered.includes("fetch")
  ) {
    return "external_dependency";
  }
  return "unexpected";
};

const normalizeErrorForLog = (error) => {
  if (!error) return null;
  const errorType = classifyError(error);
  const rawStatus = typeof error === "object" && "status" in error ? error.status : null;
  const status = typeof rawStatus === "string" ? Number(rawStatus) : rawStatus;
  return {
    error_type: errorType,
    error_message: errorType,
    ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { error_status: status } : {}),
  };
};

export const buildStructuredLogRecord = (level, event, context = {}) => {
  const service =
    trimToNull(context?.service) ||
    trimToNull(readEnv("EDGE_SERVICE_NAME", ["SERVICE_NAME"])) ||
    "edge-function";
  const environment =
    trimToNull(context?.environment) ||
    trimToNull(readEnv("APP_ENV", ["ENVIRONMENT", "NODE_ENV", "DENO_ENV"])) ||
    "unknown";
  const version =
    trimToNull(context?.version) ||
    trimToNull(
      readEnv("DENO_DEPLOYMENT_ID", [
        "RELEASE_VERSION",
        "GITHUB_SHA",
        "VERCEL_GIT_COMMIT_SHA",
      ]),
    ) ||
    null;
  const correlationId =
    trimToNull(context?.correlation_id) ||
    trimToNull(context?.request_id) ||
    null;
  const requestId = trimToNull(context?.request_id) || null;
  const traceId = uuidToTraceId(traceIdToUuid(context?.trace_id)) || (!requestId
    ? uuidToTraceId(resolveCorrelationId(undefined, correlationId))
    : null);
  const spanId = trimToNull(context?.span_id) || null;
  const errorContext = normalizeErrorForLog(context?.error);
  const cleanContext = { ...context };
  delete cleanContext.service;
  delete cleanContext.environment;
  delete cleanContext.version;
  delete cleanContext.trace_id;
  delete cleanContext.span_id;
  delete cleanContext.error;

  const base = {
    timestamp: new Date().toISOString(),
    level,
    event,
    environment,
    service,
    version,
    correlation_id: correlationId,
    request_id: requestId,
    ...(traceId ? { trace_id: traceId } : {}),
    ...(spanId ? { span_id: spanId } : {}),
  };

  const redacted = redactLogValue(cleanContext);
  return {
    ...redacted,
    ...base,
    ...(errorContext || {}),
  };
};

export const logStructured = (level, event, context = {}) => {
  const record = buildStructuredLogRecord(level, event, {
    ...context,
    request_id: normalizeUuid(context?.request_id),
    correlation_id: normalizeUuid(context?.correlation_id),
  });
  const line = JSON.stringify(record);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
  return record;
};

const FAILURE_DIAGNOSTIC_LOG_LEVELS = new Set(["warn", "error"]);
const LOGGABLE_FAILURE_DIAGNOSTIC_ENVELOPE_CODES = new Set([
  "request_not_pending",
  "service_role_required",
]);

const extractDatabaseErrorCode = (error) => {
  if (!error || typeof error !== "object") return "unclassified";
  const rawCode = "code" in error ? error.code : null;
  return databaseErrorCodeForLog(rawCode) ?? "unclassified";
};

const extractEnvelopeFailure = (data) => {
  const candidate = Array.isArray(data)
    ? (data.length === 1 ? data[0] : null)
    : data;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  return candidate.ok === false ? candidate : null;
};

const extractEnvelopeErrorCode = (envelope) => {
  const rawCode = envelope?.error && typeof envelope.error === "object" && "code" in envelope.error
    ? envelope.error.code
    : null;
  if (typeof rawCode !== "string") return "unclassified";
  const dbCode = databaseErrorCodeForLog(rawCode);
  if (dbCode) return dbCode;
  return LOGGABLE_FAILURE_DIAGNOSTIC_ENVELOPE_CODES.has(rawCode)
    ? rawCode
    : "unclassified";
};

const ENTITY_ID_KEY_PATTERN = /^[a-z][a-z0-9_]{1,47}_id$/;

const extractLoggableEntityIds = (entityIds) => {
  if (!entityIds || typeof entityIds !== "object" || Array.isArray(entityIds)) {
    return {};
  }
  const safe = {};
  for (const [key, value] of Object.entries(entityIds)) {
    if (!ENTITY_ID_KEY_PATTERN.test(key)) continue;
    if (key === "correlation_id" || key === "trace_id") continue;
    const uuid = normalizeUuid(value);
    if (uuid) {
      safe[key] = uuid;
    }
  }
  return safe;
};

export const recordFailureDiagnostic = async ({
  write,
  recordKind,
  correlationId = null,
  traceId = null,
  entityIds = null,
  service = "",
  level = "warn",
  logger = logStructured,
} = {}) => {
  const emit = typeof logger === "function" ? logger : logStructured;
  const logLevel = FAILURE_DIAGNOSTIC_LOG_LEVELS.has(level) ? level : "warn";
  const safeRecordKind = normalizeErrorCode(recordKind, "failure_diagnostic");
  const resolvedCorrelationId = normalizeUuid(correlationId) ||
    resolveCorrelationId(undefined);
  const resolvedTraceId = uuidToTraceId(traceIdToUuid(traceId));
  const safeEntityIds = extractLoggableEntityIds(entityIds);

  const emitFailure = (dbErrorCode) => {
    const context = {
      ...safeEntityIds,
      correlation_id: resolvedCorrelationId,
      ...(resolvedTraceId ? { trace_id: resolvedTraceId } : {}),
      record_kind: safeRecordKind,
      db_error_code: dbErrorCode,
    };
    const trimmedService = trimToNull(service);
    if (trimmedService) {
      context.service = trimmedService;
    }
    emit(logLevel, "edge.failure_diagnostic.write_failed", context);
    return {
      persisted: false,
      data: null,
      db_error_code: dbErrorCode,
    };
  };

  if (typeof write !== "function") {
    return emitFailure("unclassified");
  }

  try {
    const outcome = await write();
    if (outcome && typeof outcome === "object" && !Array.isArray(outcome) && outcome.ok === false) {
      return emitFailure(extractEnvelopeErrorCode(outcome));
    }
    if (outcome && typeof outcome === "object" && "error" in outcome && outcome.error) {
      return emitFailure(extractDatabaseErrorCode(outcome.error));
    }
    const data = outcome && typeof outcome === "object" && "data" in outcome
      ? (outcome.data ?? null)
      : (outcome ?? null);
    const envelopeFailure = extractEnvelopeFailure(data);
    if (envelopeFailure) {
      return emitFailure(extractEnvelopeErrorCode(envelopeFailure));
    }
    return {
      persisted: true,
      data,
      db_error_code: null,
    };
  } catch (caught) {
    return emitFailure(extractDatabaseErrorCode(caught));
  }
};

export const normaliseHeaders = (headers) => {
  const result = {};
  for (const [key, value] of headers.entries()) {
    result[key] = value;
  }
  return result;
};

export const toResponseBody = async (response) => {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (_err) {
    return text;
  }
};

export const normalizeHeaderKey = (key) => key?.trim().toLowerCase() ?? "";

export const extractToken = (req, options = {}) => {
  if (!req || typeof req.headers?.get !== "function") {
    return null;
  }

  const opts = options && typeof options === "object" ? options : {};
  const prefer = opts.prefer === "authorization" ? "authorization" : "webhook";
  const allowWebhookHeader = opts.allowWebhookHeader !== false;
  const allowAuthorization = opts.allowAuthorization !== false;
  const allowQueryParam = opts.allowQueryParam !== false;

  const readWebhookHeader = () => {
    if (!allowWebhookHeader) return null;
    const explicitToken = req.headers.get("x-webhook-token");
    if (explicitToken && explicitToken.trim().length > 0) {
      return explicitToken.trim();
    }
    return null;
  };

  const readAuthorizationHeader = () => {
    if (!allowAuthorization) return null;
    const authorization = req.headers.get("authorization");
    if (!authorization) return null;
    const [scheme, token] = authorization.split(" ");
    if (scheme && scheme.toLowerCase() === "bearer" && token && token.trim().length > 0) {
      return token.trim();
    }
    return null;
  };

  const readQueryParam = () => {
    if (!allowQueryParam) return null;
    try {
      const url = new URL(req.url);
      const token = url.searchParams.get("token");
      if (token && token.trim().length > 0) {
        return token.trim();
      }

      // Support token in path for webhook receiver style routes:
      // /functions/v1/webhook-receiver/<token>
      const parts = url.pathname.split("/").filter(Boolean);
      const webhookIdx = parts.indexOf("webhook-receiver");
      if (webhookIdx !== -1 && parts.length > webhookIdx + 1) {
        const pathToken = parts[webhookIdx + 1];
        if (pathToken && pathToken.trim().length > 0) {
          return decodeURIComponent(pathToken).trim();
        }
      }
    } catch (_err) {
      // ignore malformed URLs
    }
    return null;
  };

  const orderedReaders = prefer === "authorization"
    ? [readAuthorizationHeader, readWebhookHeader, readQueryParam]
    : [readWebhookHeader, readAuthorizationHeader, readQueryParam];

  for (const reader of orderedReaders) {
    const token = reader();
    if (token) return token;
  }

  return null;
};

const decodeJwtPart = (value) => {
  if (!value) return "";
  try {
    const normalized = String(value).replace(/-/g, "+").replace(/_/g, "/");
    const padLen = normalized.length % 4;
    const padded = padLen === 0 ? normalized : normalized + "=".repeat(4 - padLen);
    return atob(padded);
  } catch (_err) {
    return "";
  }
};

export const decodeJwtPayload = (token) => {
  if (!token) return null;
  const parts = String(token).split(".");
  if (parts.length < 2) return null;
  try {
    const payloadText = decodeJwtPart(parts[1] ?? "");
    return payloadText ? JSON.parse(payloadText) : null;
  } catch (_err) {
    return null;
  }
};

export const getJwtRole = (token) => {
  const payload = decodeJwtPayload(token);
  const role = payload?.role ?? payload?.user_role ?? null;
  return typeof role === "string" ? role : null;
};

const trimToEmpty = (value) => {
  if (typeof value !== "string") return "";
  return value.trim();
};

const isJwtLikeKey = (value) => {
  const token = trimToEmpty(value);
  return Boolean(token) && token.split(".").length === 3;
};

const formatRpcAuthAttempt = ({ apiKey, authorization, label }) => {
  const headers = {
    "content-type": "application/json",
    prefer: "tx=commit",
  };

  const key = trimToEmpty(apiKey);
  if (key) {
    headers.apikey = key;
  }

  const bearer = trimToEmpty(authorization);
  if (bearer) {
    headers.authorization = bearer.startsWith("Bearer ") ? bearer : `Bearer ${bearer}`;
  }

  return {
    label: String(label || "rpc_auth_attempt").trim() || "rpc_auth_attempt",
    headers,
  };
};

export const isRetryableRpcAuthError = (status, body) => {
  const code = Number(status || 0);
  // PostgREST documents 401; retain the existing 403 transport compatibility.
  if (code !== 401 && code !== 403) return false;
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  // Never promote permission/business errors based on words in their diagnostics.
  return ["PGRST301", "PGRST302", "PGRST303"].includes(body.code);
};

export const buildRpcAuthAttempts = ({
  dbJwt = "",
  secretKey = "",
  serviceRoleKey = "",
  anonKey = "",
} = {}) => {
  const attempts = [];
  const seen = new Set();
  const addAttempt = (label, apiKey, authorization = "") => {
    const key = trimToEmpty(apiKey);
    const bearer = trimToEmpty(authorization);
    const dedupeKey = `${key}::${bearer}`;
    if (!key || seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    attempts.push(formatRpcAuthAttempt({ label, apiKey: key, authorization: bearer }));
  };

  const jwtCandidate = trimToEmpty(dbJwt);
  if (isJwtLikeKey(jwtCandidate)) {
    addAttempt("db_jwt", jwtCandidate, jwtCandidate);
  }

  const explicitSecret = trimToEmpty(secretKey);
  if (explicitSecret) {
    if (isJwtLikeKey(explicitSecret)) {
      addAttempt("secret_jwt", explicitSecret, explicitSecret);
    } else {
      addAttempt("secret_key", explicitSecret);
    }
  }

  const serviceCandidate = trimToEmpty(serviceRoleKey);
  if (serviceCandidate) {
    if (isJwtLikeKey(serviceCandidate)) {
      addAttempt("service_role_jwt", serviceCandidate, serviceCandidate);
    } else {
      addAttempt("service_role_key", serviceCandidate);
    }
  }

  const anonCandidate = trimToEmpty(anonKey);
  if (anonCandidate) {
    if (isJwtLikeKey(anonCandidate)) {
      addAttempt("anon_jwt", anonCandidate, anonCandidate);
    } else {
      addAttempt("anon_key", anonCandidate);
    }
  }

  return attempts;
};

const parseBooleanPolicyValue = (value) => {
  const normalized = trimToEmpty(value).toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return null;
};

export const resolveIngressDbAuth = ({
  dbJwt = "", secretKey = "", serviceRoleKey = "",
  requireDbJwt = "", allowServiceRoleFallback = "",
} = {}) => {
  const requirePolicy = parseBooleanPolicyValue(requireDbJwt);
  const dbJwtRequired = requirePolicy === null ? true : requirePolicy;
  const breakglassRequested = parseBooleanPolicyValue(allowServiceRoleFallback) === true;
  const serviceRoleFallbackAllowed = !dbJwtRequired && breakglassRequested;
  const authAttempts = buildRpcAuthAttempts({
    dbJwt,
    secretKey: dbJwtRequired ? "" : secretKey,
    serviceRoleKey: serviceRoleFallbackAllowed ? serviceRoleKey : "",
  });
  return {
    dbJwtRequired, serviceRoleFallbackAllowed, authAttempts,
    internalJwt: trimToEmpty(dbJwt) || (serviceRoleFallbackAllowed ? trimToEmpty(serviceRoleKey) : ""),
  };
};

export const invokeSupabaseRpcWithAuthFallback = async ({
  url,
  body,
  authAttempts = [],
  fetchInit = {},
  schema = "api",
  timeoutMs,
} = {}) => {
  const numericTimeoutMs = Number(timeoutMs);
  if (!Number.isFinite(numericTimeoutMs) || numericTimeoutMs <= 0) {
    const error = new RangeError("invokeSupabaseRpcWithAuthFallback requires a finite timeoutMs greater than 0");
    error.code = "edge_invalid_timeout";
    throw error;
  }
  const rpcUrl = trimToEmpty(url);
  const attempts = Array.isArray(authAttempts) ? authAttempts.filter(Boolean) : [];
  const rpcSchema = trimToEmpty(schema);
  if (!rpcUrl) {
    throw new Error("invokeSupabaseRpcWithAuthFallback requires a url");
  }
  if (!attempts.length) {
    throw new Error("invokeSupabaseRpcWithAuthFallback requires authAttempts");
  }

  let lastResult = null;
  for (const attempt of attempts) {
    const headers = new Headers(fetchInit.headers || {});
    if (rpcSchema) {
      headers.set("accept-profile", rpcSchema);
      headers.set("content-profile", rpcSchema);
    }
    for (const [key, value] of Object.entries(attempt.headers || {})) {
      if (value !== undefined && value !== null && String(value).length > 0) {
        headers.set(key, String(value));
      }
    }

    let deadlineExpired = false;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      deadlineExpired = true;
      controller.abort();
    }, numericTimeoutMs);
    const requestSignal = fetchInit.signal
      ? AbortSignal.any([fetchInit.signal, controller.signal])
      : controller.signal;
    let response;
    try {
      response = await fetch(rpcUrl, {
        ...fetchInit,
        signal: requestSignal,
        method: "POST",
        headers,
        body: JSON.stringify(body ?? {}),
      });
    } catch (error) {
      clearTimeout(timer);
      const isAbort =
        deadlineExpired ||
        error?.name === "AbortError" ||
        /abort/i.test(String(error?.message ?? ""));
      if (deadlineExpired && isAbort) {
        return {
          ok: false,
          attempted: attempt,
          response: null,
          body: {
            code: "edge_rpc_timeout",
            message: `RPC request timed out after ${numericTimeoutMs}ms`,
          },
          authRetry: false,
          timedOut: true,
        };
      }
      throw error;
    }
    clearTimeout(timer);
    const responseBody = await toResponseBody(response);
    lastResult = { attempt, response, body: responseBody };
    if (response.ok) {
      return {
        ok: true,
        attempted: attempt,
        response,
        body: responseBody,
        authRetry: false,
      };
    }
    if (!isRetryableRpcAuthError(response.status, responseBody)) {
      return {
        ok: false,
        attempted: attempt,
        response,
        body: responseBody,
        authRetry: false,
      };
    }
  }

  return {
    ok: false,
    attempted: lastResult?.attempt ?? null,
    response: lastResult?.response ?? null,
    body: lastResult?.body ?? null,
    authRetry: Boolean(lastResult),
  };
};

// Counts the stream itself: Content-Length can be missing or wrong.
export const readRequestText = async (req, maxBytes) => {
  const reject = () => {
    const error = new Error(`Request body exceeds ${maxBytes} bytes`);
    error.status = 413;
    return error;
  };
  if (Number(req.headers?.get("content-length")) > maxBytes) throw reject();

  const reader = req.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let length = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel().catch(() => {});
      throw reject();
    }
    text += decoder.decode(value, { stream: true });
  }
};

// With maxBytes, a larger body throws an error whose status is 413.
export const parseRequestBody = async (req, { maxBytes } = {}) => {
  const raw = maxBytes ? await readRequestText(req, maxBytes) : await req.text();
  if (!raw) {
    return { raw: "", json: {} };
  }

  try {
    const json = JSON.parse(raw);
    if (json && typeof json === "object") {
      return { raw, json };
    }
    return { raw, json: { value: json } };
  } catch (error) {
    throw new Error(`Invalid JSON payload: ${error.message}`);
  }
};

const normalizeAudience = (value) => {
  if (typeof value === "string") return [value.trim().toLowerCase()].filter(Boolean);
  if (!Array.isArray(value)) return [];
  return value.map((entry) => String(entry || "").trim().toLowerCase()).filter(Boolean);
};

// Claim defense only: the native Supabase verify_jwt gate owns signature verification.
export const validateInternalEdgeClaims = (claims, role, options = {}) => {
  const nowSeconds = Number.isFinite(options.nowSeconds)
    ? Number(options.nowSeconds)
    : Math.floor(Date.now() / 1000);
  const expiresAt = Number(claims.exp);
  if (!Number.isFinite(expiresAt) || expiresAt <= nowSeconds) {
    return { ok: false, status: 401, message: "Expired Authorization token" };
  }

  if (claims.nbf !== undefined && claims.nbf !== null) {
    const notBefore = Number(claims.nbf);
    if (!Number.isFinite(notBefore) || notBefore > nowSeconds) {
      return { ok: false, status: 401, message: "Authorization token not active" };
    }
  }

  const audiences = normalizeAudience(claims.aud);
  const subject = String(claims.sub || "").trim().toLowerCase();
  if (role === "service_role") {
    if (audiences.length > 0 && !audiences.includes("authenticated")) {
      return { ok: false, status: 403, message: "Invalid audience claim" };
    }
    if (subject && subject !== "edge-function") {
      return { ok: false, status: 403, message: "Invalid subject claim" };
    }
  } else {
    if (!audiences.includes("authenticated")) {
      return { ok: false, status: 403, message: "Invalid audience claim" };
    }
    if (subject !== "edge-function") {
      return { ok: false, status: 403, message: "Invalid subject claim" };
    }
  }

  return { ok: true };
};

const IPV4_PATTERN = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;
const IPV6_HEX_GROUP = /^[0-9a-f]{1,4}$/i;

const isValidIpv4 = (value) => {
  if (!IPV4_PATTERN.test(value)) return false;
  return value.split(".").every((octet) => Number(octet) <= 255);
};

const isValidIpv6 = (value) => {
  if (!value.includes(":") || value.length > 45) return false;
  if (!/^[0-9a-f:.]+$/i.test(value)) return false;
  const doubleColonParts = value.split("::");
  if (doubleColonParts.length > 2) return false;

  const parseSide = (side, allowIpv4Tail) => {
    if (!side) return 0;
    const parts = side.split(":");
    let count = 0;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (!part) return -1;
      if (allowIpv4Tail && i === parts.length - 1 && part.includes(".")) {
        if (!isValidIpv4(part)) return -1;
        count += 2;
      } else if (IPV6_HEX_GROUP.test(part)) {
        count += 1;
      } else {
        return -1;
      }
    }
    return count;
  };

  if (doubleColonParts.length === 1) {
    return parseSide(doubleColonParts[0], true) === 8;
  }
  const leftCount = parseSide(doubleColonParts[0], false);
  const rightCount = parseSide(doubleColonParts[1], true);
  return leftCount >= 0 && rightCount >= 0 && (leftCount + rightCount) < 8;
};

const normalizeIpLiteral = (value) => {
  if (typeof value !== "string") return "";
  let candidate = value.trim();
  if (!candidate || candidate.length > 47 || candidate.includes(",") || /\s/.test(candidate)) {
    return "";
  }
  if (candidate.startsWith("[") && candidate.endsWith("]")) {
    candidate = candidate.slice(1, -1);
  }
  if (isValidIpv4(candidate)) return candidate;
  if (isValidIpv6(candidate)) return candidate.toLowerCase();
  return "";
};

// Prefer single-IP trusted proxy headers, then the rightmost proxy-appended X-Forwarded-For entry.
export const readClientIp = (req) => {
  if (!req || typeof req.headers?.get !== "function") return "";
  for (const headerName of ["cf-connecting-ip", "x-real-ip"]) {
    const ip = normalizeIpLiteral(req.headers.get(headerName));
    if (ip) return ip;
  }
  const forwarded = req.headers.get("x-forwarded-for");
  if (typeof forwarded === "string" && forwarded.trim()) {
    const entries = forwarded.split(",").map((part) => part.trim()).filter(Boolean);
    const last = entries.length > 0 ? entries[entries.length - 1] : "";
    const ip = normalizeIpLiteral(last);
    if (ip) return ip;
  }
  return "";
};
