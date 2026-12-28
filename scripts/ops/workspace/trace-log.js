const crypto = require('crypto');

const DEFAULT_REDACTION_REPLACEMENT = '[REDACTED]';
const TRUNCATED_VALUE = '[TRUNCATED]';
const CIRCULAR_VALUE = '[CIRCULAR]';
const DEFAULT_MAX_DEPTH = 6;
const RESERVED_TRACE_FIELDS = new Set([
  'ts',
  'level',
  'operation',
  'trace_id',
  'span_id',
  'trace_flags',
  'traceparent',
]);
const DEFAULT_SENSITIVE_KEY_PATTERNS = [
  /pass(word|code)?/i,
  /secret/i,
  /token/i,
  /api[_-]?key/i,
  /authorization/i,
  /cookie/i,
  /jwt/i,
  /private[_-]?key/i,
  /connection[_-]?string/i,
  /service[_-]?role[_-]?key/i,
  /anon[_-]?key/i,
  /(?:^|[_-])(?:email|e[_-]?mail|phone|mobile|tel(?:ephone)?|address|street|contact|full[_-]?name|first[_-]?name|last[_-]?name|customer[_-]?name|recipient[_-]?name|sender[_-]?name|driver[_-]?name|user[_-]?name|person[_-]?name|national[_-]?id|iqama|iban|card[_-]?number|date[_-]?of[_-]?birth|birth[_-]?date|dob|ssn|passport|medical|diagnosis|symptom|allerg(?:y|ies)|prescription|blood[_-]?type|disability|injury|illness|fit[_-]?to[_-]?drive|health[_-]?(?:status|detail|details|condition|note|notes|record|info|data|history))(?:$|[_-])/i,
];
const JWT_LIKE_RE = /\beyJ[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}\b/g;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi;
const BASIC_AUTH_RE = /\bBasic\s+[A-Za-z0-9+/=]+/gi;
const CREDENTIAL_URL_RE = /((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?):\/\/[^:\s\/]+:)([^@\s\/]+)(@)/gi;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PROTECTED_ID_SPAN_RE =
  /\b(?:[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})\b/gi;
const PHONE_RE =
  /(^|[^A-Za-z0-9_\u0660-\u0669\u06F0-\u06F9-])((?:\+|[0\u0660\u06F0]{2})[ \t\u00A0]?[0-9\u0660-\u0669\u06F0-\u06F9][0-9\u0660-\u0669\u06F0-\u06F9 \t\u00A0().-]{6,18}[0-9\u0660-\u0669\u06F0-\u06F9]|[0\u0660\u06F0][5\u0665\u06F5][0-9\u0660-\u0669\u06F0-\u06F9 \t\u00A0-]{7,12}[0-9\u0660-\u0669\u06F0-\u06F9]|[9\u0669\u06F9][6\u0666\u06F6]{2}[ \t\u00A0-]?[5\u0665\u06F5][0-9\u0660-\u0669\u06F0-\u06F9 \t\u00A0-]{7,12}[0-9\u0660-\u0669\u06F0-\u06F9]|[\u0660-\u0669\u06F0-\u06F9][\u0660-\u0669\u06F0-\u06F9 \t\u00A0().-]{6,16}[\u0660-\u0669\u06F0-\u06F9])(?=$|[^A-Za-z0-9_\u0660-\u0669\u06F0-\u06F9-])/g;

function nowIso() {
  return new Date().toISOString();
}

function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

function normalizeHex(value, len) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  if (!/^[0-9a-f]+$/.test(raw)) return '';
  if (raw.length === len) return raw;
  if (raw.length > len) return raw.slice(raw.length - len);
  return raw.padStart(len, '0');
}

function parseTraceparent(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const parts = raw.split('-');
  if (parts.length !== 4) return null;
  const [version, traceId, spanId, flags] = parts;
  const normVersion = normalizeHex(version, 2);
  const normTraceId = normalizeHex(traceId, 32);
  const normSpanId = normalizeHex(spanId, 16);
  const normFlags = normalizeHex(flags, 2);
  if (!normVersion || !normTraceId || !normSpanId || !normFlags) return null;
  if (normTraceId === '00000000000000000000000000000000') return null;
  if (normSpanId === '0000000000000000') return null;
  return {
    version: normVersion,
    traceId: normTraceId,
    parentSpanId: normSpanId,
    traceFlags: normFlags,
    traceparent: `${normVersion}-${normTraceId}-${normSpanId}-${normFlags}`,
  };
}

function buildTraceparent({ traceId, parentSpanId, traceFlags } = {}) {
  const version = '00';
  const normalizedTraceId = normalizeHex(traceId, 32) || randomHex(16);
  const normalizedParentSpanId = normalizeHex(parentSpanId, 16) || randomHex(8);
  const normalizedTraceFlags = normalizeHex(traceFlags, 2) || '01';
  return `${version}-${normalizedTraceId}-${normalizedParentSpanId}-${normalizedTraceFlags}`;
}

function resolveTraceContext(options = {}) {
  const parsed = parseTraceparent(options.traceparent || options.traceParent || process.env.TRACEPARENT || '');
  const traceId = normalizeHex(options.traceId, 32) || parsed?.traceId || randomHex(16);
  const traceFlags = normalizeHex(options.traceFlags, 2) || parsed?.traceFlags || '01';
  const parentSpanId = normalizeHex(options.parentSpanId, 16) || parsed?.parentSpanId || '';
  const spanId = randomHex(8);
  const operation = String(options.operation || '').trim() || 'workspace.operation';
  return {
    traceId,
    spanId,
    parentSpanId,
    traceFlags,
    operation,
    traceparent: buildTraceparent({ traceId, parentSpanId: spanId, traceFlags }),
  };
}

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseCustomSensitiveKeys(raw) {
  const source = String(raw || '').trim();
  if (!source) return [];
  return source
    .split(',')
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .map((token) => new RegExp(escapeRegExp(token).replace(/_/g, '[_-]?'), 'i'));
}

function resolveRedactionConfig(options = {}) {
  const replacement = String(
    options.replacement || process.env.TRACE_LOG_REDACTION_VALUE || DEFAULT_REDACTION_REPLACEMENT,
  ).trim() || DEFAULT_REDACTION_REPLACEMENT;
  const maxDepthRaw = Number(options.maxDepth ?? process.env.TRACE_LOG_REDACTION_MAX_DEPTH);
  const maxDepth = Number.isFinite(maxDepthRaw) && maxDepthRaw > 0 ? Math.floor(maxDepthRaw) : DEFAULT_MAX_DEPTH;
  const customPatterns = parseCustomSensitiveKeys(
    options.redactKeys ?? process.env.TRACE_LOG_REDACT_KEYS ?? '',
  );
  return {
    replacement,
    maxDepth,
    sensitiveKeyPatterns: [...DEFAULT_SENSITIVE_KEY_PATTERNS, ...customPatterns],
  };
}

function normalizeTraceKey(key) {
  return String(key || '')
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

function normalizeTraceDigits(value) {
  return value.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (ch) => {
    const code = ch.charCodeAt(0);
    if (code >= 0x0660 && code <= 0x0669) return String(code - 0x0660);
    if (code >= 0x06f0 && code <= 0x06f9) return String(code - 0x06f0);
    return ch;
  });
}

function redactTracePhonesInSegment(segment, replacement) {
  return segment.replace(PHONE_RE, (full, prefix, phone) => {
    const normalized = normalizeTraceDigits(phone);
    if (/^(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(normalized)) {
      return full;
    }
    const digitCount = normalized.replace(/\D/g, '').length;
    if (digitCount < 8 || digitCount > 15) {
      return full;
    }
    return `${prefix}${replacement}`;
  });
}

function redactTracePhones(text, replacement) {
  let result = '';
  let lastIndex = 0;
  PROTECTED_ID_SPAN_RE.lastIndex = 0;
  let match;
  while ((match = PROTECTED_ID_SPAN_RE.exec(text)) !== null) {
    result += redactTracePhonesInSegment(text.slice(lastIndex, match.index), replacement);
    result += match[0];
    lastIndex = match.index + match[0].length;
  }
  result += redactTracePhonesInSegment(text.slice(lastIndex), replacement);
  return result;
}

function redactSensitiveString(value, replacement) {
  const text = String(value || '');
  if (!text) return text;
  return redactTracePhones(
    text
      .replace(BEARER_TOKEN_RE, `Bearer ${replacement}`)
      .replace(BASIC_AUTH_RE, `Basic ${replacement}`)
      .replace(JWT_LIKE_RE, replacement)
      .replace(CREDENTIAL_URL_RE, `$1${replacement}$3`)
      .replace(EMAIL_RE, replacement),
    replacement,
  );
}

function isSensitiveKey(key, sensitiveKeyPatterns, value) {
  const raw = String(key || '').trim();
  if (!raw) return false;
  const normalized = normalizeTraceKey(raw);
  if (/^has[_-]/i.test(normalized) && typeof value === 'boolean') return false;
  return sensitiveKeyPatterns.some((pattern) => pattern.test(raw) || pattern.test(normalized));
}

function sanitizeValue(value, state, key) {
  const {
    replacement,
    sensitiveKeyPatterns,
    maxDepth,
    depth,
    seen,
  } = state;

  if (isSensitiveKey(key, sensitiveKeyPatterns, value)) return replacement;
  if (value == null) return value;
  if (depth > maxDepth) return TRUNCATED_VALUE;

  if (typeof value === 'string') return redactSensitiveString(value, replacement);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function') return `[Function:${value.name || 'anonymous'}]`;
  if (typeof value !== 'object') return value;

  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveString(value.message, replacement),
    };
  }

  if (seen.has(value)) return CIRCULAR_VALUE;
  seen.add(value);

  if (Array.isArray(value)) {
    const out = value.map((item) => sanitizeValue(item, {
      replacement,
      sensitiveKeyPatterns,
      maxDepth,
      depth: depth + 1,
      seen,
    }));
    seen.delete(value);
    return out;
  }

  const out = {};
  for (const [nestedKey, nestedValue] of Object.entries(value)) {
    out[nestedKey] = sanitizeValue(nestedValue, {
      replacement,
      sensitiveKeyPatterns,
      maxDepth,
      depth: depth + 1,
      seen,
    }, nestedKey);
  }
  seen.delete(value);
  return out;
}

function sanitizeLogFields(fields = {}, options = {}) {
  const base = fields && typeof fields === 'object' && !Array.isArray(fields)
    ? fields
    : { detail: fields };
  const cfg = resolveRedactionConfig(options);
  return sanitizeValue(base, {
    replacement: cfg.replacement,
    sensitiveKeyPatterns: cfg.sensitiveKeyPatterns,
    maxDepth: cfg.maxDepth,
    depth: 0,
    seen: new WeakSet(),
  });
}

function stripReservedTraceFields(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (RESERVED_TRACE_FIELDS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function emitTrace(context, level, fields = {}) {
  const ctx = context || resolveTraceContext();
  const sanitized = sanitizeLogFields(fields);
  const payload = stripReservedTraceFields(sanitized);
  const entry = {
    ...payload,
    ts: nowIso(),
    level: String(level || 'info').trim() || 'info',
    operation: ctx.operation,
    trace_id: ctx.traceId,
    span_id: ctx.spanId,
    trace_flags: ctx.traceFlags,
    traceparent: ctx.traceparent,
  };
  const line = JSON.stringify(entry);
  if (entry.level === 'error') {
    console.error(line);
  } else if (entry.level === 'warn' || entry.level === 'warning') {
    console.warn(line);
  } else {
    console.log(line);
  }
  return entry;
}

async function withTraceTiming(context, step, fn) {
  const ctx = context || resolveTraceContext();
  const name = String(step || '').trim() || 'step';
  const start = Date.now();
  emitTrace(ctx, 'info', { step: name, status: 'start' });
  try {
    const result = await fn();
    emitTrace(ctx, 'info', { step: name, status: 'ok', duration_ms: Date.now() - start });
    return result;
  } catch (err) {
    emitTrace(ctx, 'error', {
      step: name,
      status: 'error',
      duration_ms: Date.now() - start,
      error_message: String(err?.message || err || 'unknown error'),
    });
    throw err;
  }
}

module.exports = {
  parseTraceparent,
  buildTraceparent,
  resolveTraceContext,
  sanitizeLogFields,
  resolveRedactionConfig,
  redactSensitiveString,
  emitTrace,
  withTraceTiming,
};
