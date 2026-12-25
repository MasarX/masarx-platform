'use strict';
const { constants: { signals } } = require('node:os');
const credentialName = /(?:key|token|password|passwd|secret|credential|authorization|cookie|session(?:_?id)?|sid|jwt|(?:db|database)_?url|connection_?string|dsn)/i;
// Each rule below runs in linear time on any input: a long log line must never stall the failure capture.
const bindParameters = /(\bDETAIL:[ \t]+parameters:[ \t]*)(?=\$\d+[ \t]*=)(?:[^'\r\n]|'(?:''|[^'])*')+/gi;
// Limit the start to one per mailbox run and allow IDNA separators and contextual characters.
const domainCharacter = String.raw`\p{L}\p{M}\p{N}\u00b7\u0375\u05f3\u05f4\u200c\u200d\u30fb-`;
const domainDot = String.raw`.\u3002\uff0e\uff61`;
const emailDomain = new RegExp(
  String.raw`[${domainDot}${domainCharacter}]+[${domainDot}][\p{L}\p{M}]{2}[${domainCharacter}]*`,
  'uy',
);

// A mailbox can overlap another address's domain or split an opaque value. Mark both on the
// original text so replacing one cannot prevent the other from matching.
function redactEmailsAndOpaqueValues(text) {
  const opaque = 1;
  const email = 2;
  const mask = new Uint8Array(text.length);
  for (const match of text.matchAll(/\b[a-f0-9]{32,}\b/gi)) {
    mask.fill(opaque, match.index, match.index + match[0].length);
  }
  for (const match of text.matchAll(/[\w+/=-]+/g)) {
    const run = match[0];
    const start = run.search(/\w/);
    if (start >= 0 && run.length - start >= 32 && /[A-Z]/.test(run) && /[a-z]/.test(run) && /\d/.test(run)) {
      mask.fill(opaque, match.index + start, match.index + run.length);
    }
  }

  // Keep query delimiters outside the mailbox. Each domain scan stops before the next @ or %,
  // and each mailbox run is marked once, even when it contains many encoded separators.
  const encodedAt = /%(?:25)*40/g;
  for (const match of text.matchAll(/[\p{L}\p{M}\p{N}_.!#$%'*+^`{|}~-]+/gu)) {
    const run = match[0];
    const end = match.index + run.length;
    let until = 0;
    // Each further encoding of the percent sign inserts another 25. Keep offsets in the original text.
    encodedAt.lastIndex = 1;
    while (encodedAt.test(run)) {
      emailDomain.lastIndex = match.index + encodedAt.lastIndex;
      if (emailDomain.test(text)) until = emailDomain.lastIndex;
    }
    if (text[end] === '@') {
      emailDomain.lastIndex = end + 1;
      if (emailDomain.test(text)) until = emailDomain.lastIndex;
    }
    if (until) mask.fill(email, match.index, until);
  }

  let clean = '';
  let cursor = 0;
  for (let at = 0; at < mask.length;) {
    if (!mask[at]) {
      at++;
      continue;
    }
    clean += text.slice(cursor, at);
    let kind = opaque;
    while (mask[at]) kind = Math.max(kind, mask[at++]);
    clean += kind === email ? '[REDACTED_EMAIL]' : '[REDACTED_OPAQUE]';
    cursor = at;
  }
  return clean + text.slice(cursor);
}

const sqlCall = String.raw`\b(?:vault\s*\.\s*(?:create_secret|update_secret)|crypt|pgp_sym_encrypt|(set_config))\s*\(`;

// Exclusive ends of SQL literals and quoted names at every possible start. A zero means no match.
// Reading backwards lets each quote reuse the end after a doubled quote or escape. A dollar tag uses
// the closest matching tag, or the one after it when the two would share a delimiter character.
function sqlLiteralEnds(text) {
  const ends = new Int32Array(text.length);
  const tag = /\$(?:[a-z_]\w*)?\$/iy;
  const nextTags = new Map();
  let single = -1;
  let double = -1;
  let escapedNext = 0;
  let escapedAfterNext = 0;
  for (let at = text.length - 1; at >= 0; at--) {
    const char = text[at];
    let escapedEnd = escapedNext;
    if (char === "'") {
      ends[at] = (text[single + 1] === "'" && ends[single + 1]) || single + 1;
      single = at;
      if (/[Ee]/.test(text[at - 1] || '') && !/\w/.test(text[at - 2] || '')) ends[at - 1] = escapedNext;
      escapedEnd = (text[at + 1] === "'" && escapedAfterNext) || at + 1;
    } else if (char === '"') {
      ends[at] = (text[double + 1] === '"' && ends[double + 1]) || double + 1;
      double = at;
    } else if (char === '\\') {
      escapedEnd = escapedAfterNext;
    } else if (char === '$') {
      tag.lastIndex = at;
      const delimiter = tag.exec(text)?.[0].toLowerCase();
      if (delimiter) {
        const [next = -1, afterNext = -1] = nextTags.get(delimiter) || [];
        const close = next >= at + delimiter.length ? next : afterNext;
        if (close >= 0) ends[at] = close + delimiter.length;
        nextTags.set(delimiter, [at, next]);
      }
    }
    escapedAfterNext = escapedNext;
    escapedNext = escapedEnd;
  }
  return ends;
}

// CREATE/ALTER ROLE ... PASSWORD <literal>. Cache the next eligible value from each offset so even
// overlapping statement candidates reuse the same scan of the options.
function redactRolePasswords(text) {
  const roles = /\b(?:CREATE|ALTER)\s+(?:ROLE|USER)\s+/gi;
  let role = roles.exec(text);
  if (!role) return text;
  const ends = sqlLiteralEnds(text);
  const password = /\bPASSWORD\s+/iy;
  const name = /[\w$]+/y;
  const whitespace = /\s+/y;
  const optionsByNameEnd = new Map();
  const values = new Int32Array(text.length + 1);
  let quote = text.length;
  for (let at = text.length - 1; at >= 0; at--) {
    const char = text[at];
    if (char === "'") {
      values[at] = values[quote + 1] || 0;
      quote = at;
    } else if (char !== ';' && char !== '\r' && char !== '\n') {
      values[at] = values[at + 1];
      if (char === 'P' || char === 'p') {
        password.lastIndex = at;
        if (password.test(text) && text[password.lastIndex] !== '"' && ends[password.lastIndex]) {
          values[at] = password.lastIndex;
        }
      }
    }
  }

  let clean = '';
  let cursor = 0;
  for (; role; role = roles.exec(text)) {
    const start = roles.lastIndex;
    name.lastIndex = start;
    const end = text[start] === '"' ? ends[start] : (name.test(text) ? name.lastIndex : 0);
    if (!end) continue;
    let options = optionsByNameEnd.get(end);
    if (options === undefined) {
      whitespace.lastIndex = end;
      options = whitespace.test(text) ? whitespace.lastIndex : 0;
      optionsByNameEnd.set(end, options);
    }
    const value = values[options];
    if (!value) continue;
    clean += text.slice(cursor, value) + "'[REDACTED]'";
    cursor = ends[value];
    roles.lastIndex = cursor;
  }
  return clean + text.slice(cursor);
}

// Cache the bounds of every argument and parenthesized group. A literal is one token from the
// enclosing call's point of view. A separate search can still find a call starting inside that token.
function sqlArgumentBounds(text, ends) {
  const groups = new Int32Array(text.length + 1);
  const args = new Int32Array(text.length + 1);
  const settings = new Int32Array(text.length + 1);
  const settingName = /claims|jwt|token|secret|password/iy;
  groups[text.length] = args[text.length] = settings[text.length] = text.length;
  let keyword = text.length;
  for (let at = text.length - 1; at >= 0; at--) {
    const char = text[at];
    const afterToken = ends[at] || at + 1;
    settingName.lastIndex = at;
    if (settingName.test(text)) keyword = at;
    settings[at] = ends[at] && char !== '"' && keyword < afterToken ? at : settings[afterToken];
    if (char === ')' || char === ';' || (char === '\n' && /\S/.test(text[at + 1] || ''))) {
      groups[at] = args[at] = at;
    } else if (char === '(') {
      const close = groups[afterToken];
      const afterGroup = text[close] === ')' ? close + 1 : close;
      groups[at] = groups[afterGroup];
      args[at] = args[afterGroup];
    } else {
      groups[at] = groups[afterToken];
      args[at] = char === ',' ? at : args[afterToken];
    }
  }
  return { groups, args, settings };
}

function redactSqlArguments(text) {
  const calls = new RegExp(sqlCall, 'gi');
  let call = calls.exec(text);
  if (!call) return text;
  const ends = sqlLiteralEnds(text);
  const { groups, args, settings } = sqlArgumentBounds(text, ends);
  const activeUntil = new Int32Array(text.length + 1);
  for (; call; call = calls.exec(text)) {
    const start = calls.lastIndex;
    if (call[1]) {
      const nameEnd = args[start];
      if (text[nameEnd] === ',' && settings[start] < nameEnd) {
        const value = nameEnd + 1;
        activeUntil[value] = Math.max(activeUntil[value], args[value]);
      }
    } else {
      activeUntil[start] = Math.max(activeUntil[start], groups[start]);
    }
  }

  // Each call follows the same token boundaries once it reaches a shared offset. Merge those scans
  // at that offset and write the union of their redaction ranges, including overlapping literals.
  let clean = '';
  let cursor = 0;
  let redactionStart = -1;
  let redactionEnd = -1;
  for (let at = 0; at < text.length; at++) {
    const stop = activeUntil[at];
    if (at >= stop) continue;
    const afterToken = ends[at] || at + 1;
    activeUntil[afterToken] = Math.max(activeUntil[afterToken], stop);
    if (!ends[at] || text[at] === '"') continue;
    if (at >= redactionEnd) {
      if (redactionStart >= 0) {
        clean += text.slice(cursor, redactionStart) + "'[REDACTED]'";
        cursor = redactionEnd;
      }
      redactionStart = at;
    }
    redactionEnd = Math.max(redactionEnd, afterToken);
  }
  if (redactionStart >= 0) {
    clean += text.slice(cursor, redactionStart) + "'[REDACTED]'";
    cursor = redactionEnd;
  }
  return clean + text.slice(cursor);
}

function redactSql(text) {
  return redactSqlArguments(redactRolePasswords(text).replace(bindParameters, '$1[REDACTED]'));
}

function redactAssignments(text) {
  return text.replace(/(?<![\w.-])(?=[\w.-]*?(?:key|token|password|passwd|secret|credential|authorization|cookie|session(?:_?id)?|sid|jwt|(?:db|database)_?url|connection_?string|dsn))([\w.-]+["']?\s*(?:=>|[:=|│])\s*)(?:\[REDACTED(?:_[A-Z]+)?\]|"(?:\\.|[^"\\])*"|'(?:\\.|''|[^'\\])*'|[^\s,;|│\[\]{}()]+)/gi, '$1[REDACTED]');
}

function environmentSecrets(env = process.env) {
  return Object.entries(env).filter(([key, value]) => credentialName.test(key) && typeof value === 'string' && value.length >= 8).map(([, value]) => value);
}
function sanitize(value, secrets = environmentSecrets()) {
  let text = String(value ?? '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  // Check disjoint bodies once, without recursion. Leave the closing quote available as
  // another start when a stray quote or empty literal precedes a quoted statement.
  if (text.includes("''")) {
    text = text.replace(/'([^']*''(?:''|[^'])*)(?=')/g, (literal, body) => {
      const statement = body.replaceAll("''", "'");
      return redactAssignments(redactSql(statement)) === statement ? literal : "'[REDACTED]";
    });
  }
  text = redactSql(text);
  for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(secret).join('[REDACTED]');
  // A JWT or credential name could start at many places inside one run of name characters. Each rule
  // starts only at the run's first place (a lookbehind), finds its start with a lookahead that cannot backtrack and
  // keeps the skipped prefix in `$1`.
  text = text
    .replace(/\b(?:postgres(?:ql)?|mysql|redis(?:s)?|mongodb(?:\+srv)?):\/\/[^\s<>"'`]+/gi, '[REDACTED_CONNECTION]')
    .replace(/\bhttps?:\/\/[^\s/@][^\s/@:]*:[^\s/@]+@[^\s<>"'`]+/gi, '[REDACTED_CONNECTION]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9_+/=.-]+/gi, '[REDACTED_AUTH]')
    .replace(/(?<![\w-])(?=([\w-]*?)\beyJ)\1eyJ[\w-]*\.[\w-]+\.[\w-]+/g, '$1[REDACTED_JWT]')
    .replace(/\b(?:sb_(?:secret|publishable)_|gh[pousr]_|github_pat_|sk[-_](?:live_|test_|proj-)?)[A-Za-z0-9_-]+/g, '[REDACTED_TOKEN]');
  text = redactAssignments(text)
    .replace(/([?&](?:[^=\s&?]*(?:key|token|password|secret|credential|signature|sig))=)[^\s&#"']+/gi, '$1[REDACTED]');
  return redactEmailsAndOpaqueValues(text);
}
function outputTail(value, secrets, lines = 80, bytes = 16384) {
  const tail = Buffer.from(sanitize(value, secrets).split(/\r?\n/).slice(-lines).join('\n'));
  let start = Math.max(0, tail.length - bytes);
  while ((tail[start] & 0xc0) === 0x80) start++;
  return tail.toString('utf8', start);
}
// Network addresses in child output (container or host IPs, with an optional port) are not published.
const octet = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const ipv4 = new RegExp(String.raw`(?<![\w.])${octet}(?:\.${octet}){3}(?::\d{1,5})?(?!\w|\.\d)`, 'g');
const hextet = '[0-9a-f]{1,4}';
const ipv6 = new RegExp(String.raw`(?<![\w:.])(?:(?:${hextet}:){7}${hextet}|(?:${hextet}:){1,6}(?::${hextet}){1,6}|(?:${hextet}:){1,7}:|::(?:${hextet}(?::${hextet}){0,6})?)(?:%\w+)?(?![\w:])`, 'gi');
function redactAddresses(value) {
  return String(value ?? '').replace(ipv4, '[REDACTED_ADDRESS]').replace(ipv6, '[REDACTED_ADDRESS]');
}
function failureDetails(result, secrets) {
  return { exitCode: result.status ?? null, signal: result.signal ?? null,
    timeout: result.error?.code === 'ETIMEDOUT', errorCode: result.error?.code || null,
    outputTail: outputTail(`${result.stdout || ''}\n${result.stderr || ''}`, secrets) };
}
class ClassifiedFailure extends Error {
  constructor(message, classification) {
    super(message);
    this.classification = classification;
  }
}

const systemFailures = new Set([
  'EACCES', 'EADDRINUSE', 'ECONNREFUSED', 'ECONNRESET', 'EEXIST', 'EIO', 'ENOENT', 'ENOSPC', 'EPERM',
  'ERR_INVALID_URL', 'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND',
]);

// Project only fixed classifications and structured process metadata into public logs.
function failureClass(error) {
  if (error instanceof ClassifiedFailure) return error.classification;
  const { exitCode = error?.status, signal = error?.signal, timeout, errorCode } = error?.failure || {};
  const code = errorCode ?? error?.code ?? error?.cause?.code;
  if (timeout || error?.name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT'
    || error?.message === 'Query read timeout' || error?.message === 'timeout expired') return 'timeout';
  if (Number.isInteger(exitCode)) return `exit ${exitCode}`;
  if (typeof signal === 'string' && Object.hasOwn(signals, signal)) return `signal ${signal}`;
  if (systemFailures.has(code)) return code;
  if (code === 'ERR_ASSERTION') return 'validation failed';
  if (error?.name === 'SyntaxError') return 'invalid data';
  if (error?.name === 'TypeError' && ['fetch failed', 'terminated'].includes(error.message)) return 'network request failed';
  return 'operation error';
}
module.exports = { sanitize, environmentSecrets, outputTail, redactAddresses, failureDetails, ClassifiedFailure, failureClass };
