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

const sleepPatterns = {
  shell: /(?:^|[;&|({]|\b(?:then|do|else|if))\s*(?:command\s+)?(?:\/(?:usr\/)?bin\/)?sleep\s+[^\s(]/,
  python: /\b(?:time|asyncio)\s*\.\s*sleep\s*\(/,
  sql: /\bpg_sleep\s*\(/i,
};
const reason = /^(?:observable-polling|diagnostic-deadline)\s+--\s+\S+\s+\S+/;

function nativeViolations(file, code) {
  if (!/sleep/i.test(code)) return [];
  const language = file.endsWith('.sql') ? 'sql' : file.endsWith('.py') ? 'python' : 'shell';
  const sql = language === 'sql';
  const marker = sql ? '--' : '#';
  const pattern = sleepPatterns[language];
  const violations = [];
  // pgTAP assertions can search function bodies for the literal 'pg_sleep('.
  const literals = sql ? /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'/g : /#[^\n]*|"(?:\\.|[^"\\\n])*"|'[^'\n]*'/g;
  const lines = code.replace(literals, (match) => {
    if (match.startsWith(marker)) return match;
    return match.replace(/[^\n]/g, match.startsWith('/*') ? ' ' : '_');
  }).split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const statement = line.split(marker, 1)[0];
    if (!pattern.test(statement) && !(sql && /\bpg_sleep\s*$/i.test(statement)
      && lines[index + 1]?.trimStart().startsWith('('))) continue;
    const previous = lines[index - 1]?.trim() ?? '';
    if (previous.startsWith(marker) && reason.test(previous.slice(marker.length).trim())) continue;
    violations.push(`${file}:${index + 1}: fixed sleep without an observable poll or diagnostic deadline`);
  }
  return violations;
}

// Keep the Playwright bypass guard even if a nearby directive suppresses no
// diagnostic (for example, on the line where a bound alias is declared).
function browserBypasses(file, code) {
  if (!code.includes('waitForTimeout')) return [];
  const lines = code.split(/\r?\n/);
  return lines.flatMap((line, index) => {
    if (!/eslint-disable(?:-next-line|-line)?.*\b(?:no-restricted-syntax|timing\/no-indirect-wait)\b/.test(line)) return [];
    return /\bwaitForTimeout\b/.test(lines.slice(index, index + 3).join('\n'))
      ? [`${file}:${index + 1}: timing suppression around waitForTimeout`] : [];
  });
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
        if (isBrowser) violations.push(...browserBypasses(file, code));
      } else {
        violations.push(...nativeViolations(file, code));
      }
    }
  }
  walk('');
  return { files, candidates, violations };
}

module.exports = { browserBypasses, collectTimingFiles, helperName, nativeViolations, timingCandidate, timingFile };
