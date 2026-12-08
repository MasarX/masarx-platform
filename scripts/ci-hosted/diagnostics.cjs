'use strict';
const { constants: { signals } } = require('node:os');
const credentialName = /(?:key|token|password|passwd|secret|credential|authorization|cookie|session(?:_?id)?|sid|jwt|(?:db|database)_?url|connection_?string|dsn)/i;
// Each rule below runs in linear time on any input: a long log line must never stall the failure capture.
const bindParameters = /(\bDETAIL:[ \t]+parameters:[ \t]*)(?=\$\d+[ \t]*=)(?:[^'\r\n]|'(?:''|[^'])*')+/gi;
const sqlCall = String.raw`\b(?:vault\s*\.\s*(?:create_secret|update_secret)|crypt|pgp_sym_encrypt|(set_config))\s*\(`;

// The end of the SQL string literal ('...', E'...' or $tag$...$tag$) that starts at `start`, or -1. Dollar tags are
// indexed once, so unterminated tags never rescan the rest of the text.
function sqlLiteralEnds(text) {
  const quoted = /\bE'(?:\\[\s\S]|''|[^'\\])*'|'(?:''|[^'])*'/iy;
  const tag = /\$(?:[a-z_]\w*)?\$/iy;
  const tagAt = at => { tag.lastIndex = at; return tag.exec(text)?.[0].toLowerCase(); };
  let tags;
  return start => {
    if (text[start] !== '$') {
      quoted.lastIndex = start;
      return quoted.test(text) ? quoted.lastIndex : -1;
    }
    const open = tagAt(start);
    if (!open) return -1;
    if (!tags) {
      tags = new Map();
      for (let at = text.indexOf('$'); at >= 0; at = text.indexOf('$', at + 1)) {
        const found = tagAt(at);
        if (found) tags.set(found, tags.get(found) || []).get(found).push(at);
      }
    }
    const positions = tags.get(open);
    let low = 0;
    for (let high = positions.length; low < high;) {
      const middle = (low + high) >> 1;
      if (positions[middle] < start + open.length) low = middle + 1; else high = middle;
    }
    return low < positions.length ? positions[low] + open.length : -1;
  };
}

// CREATE/ALTER ROLE ... PASSWORD <literal>, reading the options up to the end of the statement line. A position is
// outside a literal when the quotes before it have the same parity as at the options' start, so once a statement
// finds no PASSWORD before a stop, a later statement with the same parity that starts before that stop finds none.
function redactRolePasswords(text) {
  const literalEnd = sqlLiteralEnds(text);
  const roles = /\b(?:CREATE|ALTER)\s+(?:ROLE|USER)\s+(?:"[^"]*"(?:"[^"]*")*|[\w$]+)\s+/gi;
  const password = /\bPASSWORD\s+/iy;
  const lastQuote = text.lastIndexOf("'");
  const searched = [[0, 0], [0, 0]];
  let clean = '';
  let cursor = 0;
  let counted = 0;
  let parity = 0;
  for (let role; (role = roles.exec(text));) {
    for (; counted < role.index; counted++) if (text[counted] === "'") parity ^= 1;
    const phase = (parity + role[0].split("'").length - 1) % 2;
    const options = roles.lastIndex;
    roles.lastIndex = role.index + 1;
    if (options >= searched[phase][0] && options < searched[phase][1]) continue;
    let at = options;
    let value = -1;
    let end = -1;
    for (; at < text.length; at++) {
      const char = text[at];
      if (char === "'") {
        if (at >= lastQuote) break;
        at = text.indexOf("'", at + 1);
      } else if (char === ';' || char === '\r' || char === '\n') {
        break;
      } else if (char === 'P' || char === 'p') {
        password.lastIndex = at;
        if (password.test(text) && (end = literalEnd(password.lastIndex)) >= 0) {
          value = password.lastIndex;
          break;
        }
      }
    }
    if (value < 0) {
      searched[phase] = [options, at];
      continue;
    }
    clean += text.slice(cursor, value) + "'[REDACTED]'";
    cursor = end;
    roles.lastIndex = end;
  }
  return clean + text.slice(cursor);
}

// Arguments of secret-bearing calls. One pass reads a call's arguments; calls nested in them open frames in the same
// pass, so nested calls never rescan. A set_config value is secret when its setting name looks like one.
function redactSqlArguments(text) {
  const literalEnd = sqlLiteralEnds(text);
  const quotedName = /"(?:[^"]|"")*"/y;
  const quotedNameEnd = start => { quotedName.lastIndex = start; return quotedName.test(text) ? quotedName.lastIndex : -1; };
  const calls = new RegExp(sqlCall, 'gi');
  const tokens = new RegExp(String.raw`(?<call>${sqlCall})|(?<literal>\bE'|'|\$(?:[a-z_]\w*)?\$)|"|\r?\n(?=\S)|[(),;]`, 'gi');
  let clean = '';
  let cursor = 0;
  for (let call; (call = calls.exec(text));) {
    const frames = [];
    const unnamed = [];
    let level = 0;
    let redactAll = 0;
    let redacting = 0;
    const open = setConfig => {
      const frame = { setConfig, level: ++level, argument: 0, sensitive: false };
      frames.push(frame);
      if (setConfig) unnamed.push(frame); else redactAll++;
    };
    const close = () => {
      const frame = frames.pop();
      if (!frame.setConfig) redactAll--;
      else if (frame.argument === 0) { if (unnamed.at(-1) === frame) unnamed.pop(); }
      else if (frame.sensitive) redacting--;
    };
    open(Boolean(call[1]));
    tokens.lastIndex = calls.lastIndex;
    while (frames.length) {
      const token = tokens.exec(text);
      if (!token) {
        tokens.lastIndex = text.length;
        break;
      }
      const value = token[0];
      if (token.groups.call) {
        open(Boolean(token[2]));
      } else if (token.groups.literal || value === '"') {
        const end = value === '"' ? quotedNameEnd(token.index) : literalEnd(token.index);
        if (end < 0) {
          tokens.lastIndex = token.index + 1;
          continue;
        }
        tokens.lastIndex = end;
        if (value === '"') continue;
        if (redactAll || redacting) {
          clean += text.slice(cursor, token.index) + "'[REDACTED]'";
          cursor = end;
        }
        if (unnamed.length && /claims|jwt|token|secret|password/i.test(text.slice(token.index, end))) {
          for (const frame of unnamed) frame.sensitive = true;
          unnamed.length = 0;
        }
      } else if (value === '(') {
        level++;
      } else if (value === ')') {
        if (level === frames.at(-1).level) close();
        level--;
      } else if (value === ',') {
        const frame = frames.at(-1);
        if (!frame.setConfig || level !== frame.level) continue;
        if (++frame.argument === 2) close();
        else if (frame.sensitive) redacting++;
        else if (unnamed.at(-1) === frame) unnamed.pop();
      } else {
        frames.length = 0; // `;` or a line that starts a new statement ends every open call
      }
    }
    calls.lastIndex = Math.max(calls.lastIndex, tokens.lastIndex);
  }
  return clean + text.slice(cursor);
}

function environmentSecrets(env = process.env) {
  return Object.entries(env).filter(([key, value]) => credentialName.test(key) && typeof value === 'string' && value.length >= 8).map(([, value]) => value);
}
function sanitize(value, secrets = environmentSecrets()) {
  let text = String(value ?? '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  text = redactSqlArguments(redactRolePasswords(text).replace(bindParameters, '$1[REDACTED]'));
  for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(secret).join('[REDACTED]');
  // A JWT, credential name or opaque value could start at many places inside one run of name characters. Each rule
  // starts only at the run's first place (a lookbehind), finds its start with a lookahead that cannot backtrack and
  // keeps the skipped prefix in `$1`.
  return text
    .replace(/\b(?:postgres(?:ql)?|mysql|redis(?:s)?|mongodb(?:\+srv)?):\/\/[^\s<>"'`]+/gi, '[REDACTED_CONNECTION]')
    .replace(/\bhttps?:\/\/[^\s/@][^\s/@:]*:[^\s/@]+@[^\s<>"'`]+/gi, '[REDACTED_CONNECTION]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9_+/=.-]+/gi, '[REDACTED_AUTH]')
    .replace(/(?<![\w-])(?=([\w-]*?)\beyJ)\1eyJ[\w-]*\.[\w-]+\.[\w-]+/g, '$1[REDACTED_JWT]')
    .replace(/\b(?:sb_(?:secret|publishable)_|gh[pousr]_|github_pat_|sk[-_](?:live_|test_|proj-)?)[A-Za-z0-9_-]+/g, '[REDACTED_TOKEN]')
    .replace(/(?<![\w.-])(?=[\w.-]*?(?:key|token|password|passwd|secret|credential|authorization|cookie|session(?:_?id)?|sid|jwt|(?:db|database)_?url|connection_?string|dsn))([\w.-]+["']?\s*(?:=>|[:=|│])\s*)(?:\[REDACTED(?:_[A-Z]+)?\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;|│\[\]{}()]+)/gi, '$1[REDACTED]')
    .replace(/([?&](?:[^=\s&?]*(?:key|token|password|secret|credential|signature|sig))=)[^\s&#"']+/gi, '$1[REDACTED]')
    // Email addresses are personal data, also with an underscore in the local part, a percent-encoded @ or an
    // internationalized or punycode domain. Bounded parts keep long unbroken log text linear.
    .replace(/\b[\w.%+-]{1,64}(?:@|%40)(?:[\p{L}\p{M}\p{N}-]{1,63}\.){1,8}(?:[Xx][Nn]--[A-Za-z0-9-]{1,59}|[\p{L}\p{M}]{2,63})(?![\p{L}\p{M}0-9_])/gu, '[REDACTED_EMAIL]')
    .replace(/\b[a-f0-9]{32,}\b/gi, '[REDACTED_OPAQUE]')
    .replace(/(?<![\w+/=-])(?=([+/=-]*))\1(?=[\w+/=-]*[A-Z])(?=[\w+/=-]*[a-z])(?=[\w+/=-]*[0-9])[\w+/=-]{32,}/g, '$1[REDACTED_OPAQUE]');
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
