'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ignored = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'coverage', '.turbo', '.vitest', '__screenshots__']);
const testDirectory = /(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|(?:[\w-]+-)?e2e)\//;
const testName = /\.(?:test|spec|e2e)\.|(?:^|[._-])fixtures?\./;
const nativeName = /(?:^|[._-])(?:tests?|spec|e2e)(?:[._-]|$)/;
const js = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const native = /\.(?:sh|bash|py|sql)$/;
const browser = /(?:^|\/)(?:[\w-]+-)?e2e\/|\.(?:e2e|spec)\.|^apps\/console-v2\/(?:tests|scripts)\//;
const helper = /(?:sleep(?:Ms|For|UntilNextRun)?|delay(?:Ms|For)?|pause(?:Ms|For)?|wait(?:For)?Ms)/;
const helperName = new RegExp(`^${helper.source}$`);
const helperMention = new RegExp(`\\b${helper.source}\\b`);

function timingFile(file) {
  const name = path.posix.basename(file);
  if (!js.test(name) && !native.test(name)) return false;
  return testDirectory.test(file) || testName.test(name)
    || (/\.(?:sh|bash|py)$/.test(name) && nativeName.test(name))
    || file.startsWith('apps/console-v2/scripts/')
    || /^config\/tooling\/jest[^/]*\.[cm]?[jt]s$/.test(file)
    || /^smoke[-_].*\.sh$/.test(name);
}

// Only prune files that cannot match the ESLint rules. Parse actual calls with ESLint
// so comments, string fixtures and runner deadlines never count as test sleeps.
function sleepCandidate(code) {
  return /\b(?:waitForTimeout|(?<!\b(?:jest|test)\.)setTimeout|scheduler|Atomics|settle|timers\/promises)\b/.test(code)
    || helperMention.test(code)
    || /\bwait(?:For)?\s*\(\s*\d/.test(code);
}

function timingCandidate(code) {
  return sleepCandidate(code)
    || (/\bawait\b/.test(code) && /\bexpect\b/.test(code) && /(?:\.\s*count\b|['"]count['"])/.test(code));
}

const sqlSleep = /\bpg_sleep(?:_for|_until)?\s*\(/i;

function hasShellSleep(statement) {
  let expectCommand = true;
  let expectDuration = false;
  let expectKillAfter = false;
  let expectSleepArg = false;
  for (const [word] of statement.matchAll(/\S+/g)) {
    if (expectSleepArg && !word.startsWith('(')) return true;

    // A separator or keyword can start a command even inside a whitespace token.
    let start = expectCommand ? 0 : -1;
    for (const boundary of word.matchAll(/[;&|({]|\b(?:then|do|else|elif|if|while|exec)/g)) {
      start = boundary.index + boundary[0].length;
    }
    const command = start < 0 ? null : word.slice(start);
    expectSleepArg = command === 'sleep' || command === '/bin/sleep' || command === '/usr/bin/sleep';

    // A dash-prefixed word can be a flag or the duration. Carry both possibilities
    // forward once, including the separate value accepted by timeout -k.
    const operand = !/[;&|({]/.test(word);
    const flag = expectDuration && word.startsWith('-') && word.length > 1;
    expectCommand = command === '' || command === 'command' || (expectDuration && operand);
    expectDuration = command === 'timeout' || flag || (expectKillAfter && operand);
    expectKillAfter = flag && (word === '-k' || word === '--kill-after');
  }
  return false;
}

const reason = /^(?:observable-polling|diagnostic-deadline)\s+--\s+\S+\s+\S+/;

function pythonSleepPattern(code) {
  const modules = ['time', 'asyncio'];
  const bare = [];
  for (const match of code.matchAll(/\bimport\s+(?:time|asyncio)\s+as\s+([A-Za-z_]\w*)/g)) {
    modules.push(match[1]);
  }
  for (const match of code.matchAll(/\bfrom\s+(?:time|asyncio)\s+import\s+([^#\n;]+)/g)) {
    for (const part of match[1].split(',')) {
      const m = part.trim().match(/^sleep(?:\s+as\s+([A-Za-z_]\w*))?$/);
      if (m) bare.push(m[1] || 'sleep');
    }
  }
  const parts = [`\\b(?:${modules.join('|')})\\s*\\.\\s*sleep\\s*\\(`];
  if (bare.length) parts.push(`(?<![.\\w])(?:${bare.join('|')})\\s*\\(`);
  return new RegExp(parts.join('|'));
}

function nativeViolations(file, code) {
  if (!/sleep/i.test(code)) return [];
  const language = file.endsWith('.sql') ? 'sql' : file.endsWith('.py') ? 'python' : 'shell';
  const sql = language === 'sql';
  const marker = sql ? '--' : '#';
  const pattern = language === 'python' ? pythonSleepPattern(code) : sqlSleep;
  const violations = [];
  // pgTAP assertions can search function bodies for the literal 'pg_sleep('.
  const literals = sql ? /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'/g : /#[^\n]*|"(?:\\.|[^"\\\n])*"|'[^'\n]*'/g;
  const lines = code.replace(literals, (match) => {
    if (match.startsWith(marker)) return match;
    return match.replace(/[^\n]/g, match.startsWith('/*') ? ' ' : '_');
  }).split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const statement = line.split(marker, 1)[0];
    const sleep = language === 'shell' ? hasShellSleep(statement) : pattern.test(statement);
    if (!sleep && !(sql && /\bpg_sleep(?:_for|_until)?\s*$/i.test(statement)
      && lines[index + 1]?.trimStart().startsWith('('))) continue;
    const previous = lines[index - 1]?.trim() ?? '';
    if (previous.startsWith(marker) && reason.test(previous.slice(marker.length).trim())) continue;
    violations.push(`${file}:${index + 1}: fixed sleep without an observable poll or diagnostic deadline`);
  }
  return violations;
}

// Reject inline ESLint rule-configuration comments that disable/reconfigure timing
// rules, and keep the Playwright waitForTimeout bypass guard across file-level and
// local eslint-disable directives.
function eslintConfigBypasses(file, code) {
  const violations = [];
  const jsTokens = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g;
  for (const match of code.matchAll(jsTokens)) {
    const token = match[0];
    if (!token.startsWith('/*')) continue;
    const body = token.match(/^\/\*\s*eslint\s+([\s\S]*?)\*\/$/);
    if (!body || !/\b(?:no-restricted-syntax|timing\/no-indirect-wait)\b/.test(body[1])) continue;
    const line = code.slice(0, match.index).split(/\r?\n/).length;
    violations.push(`${file}:${line}: inline eslint rule configuration for timing rules`);
  }
  return violations;
}

function browserBypasses(file, code) {
  const violations = eslintConfigBypasses(file, code);
  if (!code.includes('waitForTimeout')) return violations;
  const lines = code.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (!/eslint-disable(?:-next-line|-line)?\b.*\b(?:no-restricted-syntax|timing\/no-indirect-wait)\b/.test(line)) continue;
    const isFileDisable = /\/\*\s*eslint-disable\b/.test(line) && !/eslint-disable-(?:next-line|line)/.test(line);
    if (isFileDisable || /\bwaitForTimeout\b/.test(lines.slice(index, index + 3).join('\n'))) {
      violations.push(`${file}:${index + 1}: timing suppression around waitForTimeout`);
    }
  }
  return violations;
}

function collectTimingFiles(root, { browserOnly = false } = {}) {
  const files = [];
  const candidates = [];
  const violations = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = path.posix.join(dir, entry.name);
      if (entry.isDirectory() && !ignored.has(entry.name)) walk(file);
      if (!entry.isFile() || !timingFile(file)) continue;
      const isJs = js.test(file);
      const isBrowser = isJs && browser.test(file);
      if (browserOnly && isJs && !isBrowser) continue;
      files.push(file);
      const code = fs.readFileSync(path.join(root, file), 'utf8');
      if (isJs) {
        if (browserOnly ? sleepCandidate(code) : timingCandidate(code)) candidates.push(file);
        violations.push(...(isBrowser ? browserBypasses(file, code) : eslintConfigBypasses(file, code)));
      } else {
        violations.push(...nativeViolations(file, code));
      }
    }
  }
  walk('');
  return { files, candidates, violations };
}

module.exports = { browserBypasses, collectTimingFiles, eslintConfigBypasses, helperName, nativeViolations, timingCandidate, timingFile };
