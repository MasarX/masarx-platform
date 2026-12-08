'use strict';
const { constants: { signals } } = require('node:os');
const credentialName = /(?:key|token|password|passwd|secret|credential|authorization|cookie|session(?:_?id)?|sid|jwt|(?:db|database)_?url|connection_?string|dsn)/i;
const sqlLiteral = String.raw`(?:\bE'(?:\\[\s\S]|''|[^'\\])*'|'(?:''|[^'])*'|(?<tag>\$(?:[a-z_]\w*)?\$)[\s\S]*?\k<tag>)`;
const rolePassword = new RegExp(String.raw`(\b(?:CREATE|ALTER)\s+(?:ROLE|USER)\s+(?:"(?:[^"]|"")*"|[\w$]+)\s+(?:[^;'\r\n]|'(?:''|[^'])*')*?\bPASSWORD\s+)${sqlLiteral}`, 'gi');
const bindParameters = /(\bDETAIL:[ \t]+parameters:[ \t]*)(?=\$\d+[ \t]*=)(?:[^'\r\n]|'(?:''|[^'])*')+/gi;

function redactSqlArguments(text) {
  const calls = /\b(?:vault\s*\.\s*(?:create_secret|update_secret)|crypt|pgp_sym_encrypt|(set_config))\s*\(/gi;
  const tokens = new RegExp(String.raw`(${sqlLiteral})|"(?:[^"]|"")*"|\r?\n(?=\S)|[(),;]`, 'gi');
  let clean = '';
  let cursor = 0;
  for (let call; (call = calls.exec(text));) {
    const argsStart = calls.lastIndex;
    tokens.lastIndex = argsStart;
    let depth = 0;
    let argument = 0;
    let sensitiveSetting = false;
    for (let token; (token = tokens.exec(text));) {
      const value = token[0];
      if (value === '(') depth++;
      if (value === ')' && depth-- === 0) break;
      if (value === ';' || value.endsWith('\n')) break;
      if (call[1] && value === ',' && depth === 0 && ++argument === 2) break;
      if (!token[1]) continue;
      if (call[1] && argument === 0) sensitiveSetting ||= /claims|jwt|token|secret|password/i.test(value);
      else if (!call[1] || sensitiveSetting) {
        clean += text.slice(cursor, token.index) + "'[REDACTED]'";
        cursor = tokens.lastIndex;
      }
    }
    if (cursor > argsStart && tokens.lastIndex) calls.lastIndex = tokens.lastIndex;
  }
  return clean + text.slice(cursor);
}

function environmentSecrets(env = process.env) {
  return Object.entries(env).filter(([key, value]) => credentialName.test(key) && typeof value === 'string' && value.length >= 8).map(([, value]) => value);
}
function sanitize(value, secrets = environmentSecrets()) {
  let text = String(value ?? '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  text = redactSqlArguments(text.replace(rolePassword, "$1'[REDACTED]'").replace(bindParameters, '$1[REDACTED]'));
  for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(secret).join('[REDACTED]');
  return text
    .replace(/\b(?:postgres(?:ql)?|mysql|redis(?:s)?|mongodb(?:\+srv)?):\/\/[^\s<>"'`]+/gi, '[REDACTED_CONNECTION]')
    .replace(/\bhttps?:\/\/[^\s/@]+:[^\s/@]+@[^\s<>"'`]+/gi, '[REDACTED_CONNECTION]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9_+/=.-]+/gi, '[REDACTED_AUTH]')
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_JWT]')
    .replace(/\b(?:sb_(?:secret|publishable)_|gh[pousr]_|github_pat_|sk[-_](?:live_|test_|proj-)?)[A-Za-z0-9_-]+/g, '[REDACTED_TOKEN]')
    .replace(/\b([A-Za-z0-9_.-]*(?:key|token|password|passwd|secret|credential|authorization|cookie|session(?:_?id)?|sid|jwt|(?:db|database)_?url|connection_?string|dsn)[A-Za-z0-9_.-]*["']?\s*(?:=>|[:=|│])\s*)(?:\[REDACTED(?:_[A-Z]+)?\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;|│\[\]{}()]+)/gi, '$1[REDACTED]')
    .replace(/([?&](?:[^=\s&]*(?:key|token|password|secret|credential|signature|sig))=)[^\s&#"']+/gi, '$1[REDACTED]')
    // Email addresses are personal data. Bounded parts keep long unbroken log text linear.
    .replace(/\b[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,63}\b/g, '[REDACTED_EMAIL]')
    .replace(/\b[a-f0-9]{32,}\b/gi, '[REDACTED_OPAQUE]')
    .replace(/\b(?=[A-Za-z0-9_+/=-]*[A-Z])(?=[A-Za-z0-9_+/=-]*[a-z])(?=[A-Za-z0-9_+/=-]*[0-9])[A-Za-z0-9_+/=-]{32,}/g, '[REDACTED_OPAQUE]');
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
