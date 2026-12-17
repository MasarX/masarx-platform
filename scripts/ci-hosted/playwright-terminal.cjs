'use strict';
// Hosted Playwright legs list their selected cases, run with a JSON report and
// then prove that every selected ID reached exactly one terminal result (#2371).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { execFile, execFileSync, spawnSync } = require('node:child_process');
const { bounded, run } = require('./process.cjs');
const { caseKey, checkCollection, checkCommand } = require('./test-selection-guard.cjs');

const cli = () => require.resolve('@playwright/test/cli');

// JSON lists project defaults but omits suite overrides. Inspect the native
// case tree on both listing and execution, even if every first attempt passes.
class AttemptReporter {
  onBegin(config, suite) {
    this.valid = validProjects(config.projects) && suite.allTests().every(test => test.retries === 0 && test.repeatEachIndex === 0);
  }

  onEnd() {
    // Playwright catches reporter exceptions. Return a failed run explicitly.
    if (!this.valid) {
      console.error('Invalid Playwright attempt settings on a case');
      return { status: 'failed' };
    }
  }
}

function validProjects(projects) {
  return projects.every(project => project.retries === 0 && project.repeatEach === 1);
}

function listing(config, { filters = [], cwd = process.cwd(), env = process.env }) {
  checkCommand(filters.join(' '));
  // An inherited JSON destination would divert the listing away from stdout.
  const listEnv = { ...env };
  for (const name of ['PLAYWRIGHT_JSON_OUTPUT_NAME', 'PLAYWRIGHT_JSON_OUTPUT_FILE', 'PLAYWRIGHT_JSON_OUTPUT_DIR']) delete listEnv[name];
  return {
    args: [cli(), 'test', '-c', config, '--list', '--reporter=json,' + __filename, ...filters],
    options: { cwd, env: listEnv, timeout: 120000, maxBuffer: 8 * 1024 * 1024 },
  };
}

function parseListing(stdout, config) {
  const report = JSON.parse(stdout);
  assert(Array.isArray(report.config.projects) && report.config.projects.length, 'Missing Playwright projects in ' + config);
  return report;
}

// Inventory readers are synchronous and own no servers.
function listPlaywrightReport(config, options = {}) {
  const list = listing(config, options);
  return parseListing(execFileSync(process.execPath, list.args, { ...list.options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), config);
}

// spec.file may point to a shared registration helper. The top-level suite
// names the tracked entry point that Playwright actually selected.
function nativeRows(report, config, leg) {
  const rows = [];
  const files = report.suites.map(suite => path.resolve(report.config.rootDir, suite.file));
  function collect(suite, file) {
    for (const spec of suite.specs) {
      assert(spec.tests.length, 'Empty Playwright case in ' + spec.file);
      for (const test of spec.tests) {
        assert(typeof test.projectName === 'string', 'Missing Playwright project');
        rows.push({ suite: 'playwright', job: config, project: test.projectName || 'default', leg,
          file, id: spec.id, title: spec.title, test });
      }
    }
    for (const child of suite.suites || []) collect(child, file);
  }
  report.suites.forEach((suite, index) => collect(suite, files[index]));
  return { rows, files };
}

function playwrightCases(report, config, leg, projects = []) {
  assert(validProjects(report.config.projects || []), 'Invalid Playwright attempt settings in ' + config);
  const { rows, files } = nativeRows(report, config, leg);
  const cases = rows.map(({ test, ...row }) => row);
  checkCollection({ cases, errors: report.errors, complete: report.stats?.skipped === cases.length }, files);
  if (projects.length) assert.deepEqual(new Set(cases.map(row => row.project)), new Set(projects), 'Empty or unexpected Playwright project');
  return cases;
}

const terminal = new Set(['passed', 'failed', 'timedOut']);

// Reasons are codes only: filtered hosted steps print them without case titles.
function reconcile(planned, report, exitCode, config, leg = config) {
  const reasons = new Set();
  const expected = new Set(planned.map(caseKey));
  if (!expected.size) reasons.add('EMPTY_PLANNED_TEST_IDS');
  if (expected.size !== planned.length) reasons.add('DUPLICATE_PLANNED_TEST_IDS');
  const seen = new Set();
  const executed = new Set();
  if (!report) reasons.add('MISSING_TERMINAL_REPORT');
  else {
    if (!Array.isArray(report.errors) || report.errors.length) reasons.add('RUN_ERRORS');
    try {
      if (!validProjects(report.config.projects || [])) reasons.add('INVALID_PLAYWRIGHT_ATTEMPTS');
      for (const { test, title, ...row } of nativeRows(report, config, leg).rows) {
        const key = caseKey(row);
        const results = Array.isArray(test.results) ? test.results : [];
        if (seen.has(key)) reasons.add('DUPLICATE_TEST_IDS');
        seen.add(key);
        if (!expected.has(key)) reasons.add('UNEXPECTED_TEST_IDS');
        if (results.some(result => result.status === 'interrupted')) reasons.add('INTERRUPTED_TEST_IDS');
        else if (!results.length || test.status === 'skipped' || results.some(result => result.status === 'skipped')) {
          reasons.add('SKIPPED_TEST_IDS');
        } else if (results.length > 1 || (results[0].retry !== undefined && results[0].retry !== 0)) {
          reasons.add('RETRIED_TEST_IDS');
        } else if (!terminal.has(results[0].status)) reasons.add('NON_TERMINAL_TEST_IDS');
        else {
          executed.add(key);
          if (test.expectedStatus !== 'passed' || test.status !== 'expected' || results[0].status !== 'passed') {
            reasons.add('FAILED_TEST_IDS');
          }
        }
      }
    } catch {
      reasons.add('INVALID_TERMINAL_REPORT');
    }
  }
  if ([...expected].some(key => !executed.has(key))) reasons.add('MISSING_TEST_IDS');
  if (exitCode !== 0) reasons.add('PLAYWRIGHT_EXIT_NONZERO');
  return { planned: expected.size, executed: executed.size, reasons: [...reasons].sort() };
}

const summary = proof => ['PLAYWRIGHT-TERMINAL', 'planned=' + proof.planned, 'executed=' + proof.executed,
  proof.reasons.length ? 'failed' : 'ok', ...proof.reasons].join(' ');

// `timeout` or `signal` uses the process-group runner; otherwise output streams unchanged.
async function runPlaywright(config, { args = [], env = process.env, leg = config, timeout, signal, startedAt = performance.now() } = {}) {
  signal?.throwIfAborted();
  const deadline = timeout === undefined ? Infinity : startedAt + bounded(timeout, 2 ** 31 - 1, 'process timeout');
  function remaining() {
    signal?.throwIfAborted();
    const ms = Math.floor(deadline - performance.now());
    if (ms < 1) throw new Error('Playwright step deadline exhausted');
    return ms;
  }
  // listing() refuses retry and repeat options before any child starts.
  const list = listing(config, { env, filters: ['--forbid-only', ...args] });
  // Standalone commands stay in the caller's process group. The server owner stops its own groups.
  const managed = timeout !== undefined || signal;
  const stdout = managed ? await run(process.execPath, list.args, {
    ...list.options, signal, quiet: true, printQuietFailure: false, verifyGroupExit: Boolean(signal),
    timeout: Math.min(list.options.timeout, remaining()),
  }) : (await promisify(execFile)(process.execPath, list.args, list.options)).stdout;
  signal?.throwIfAborted();
  const planned = playwrightCases(parseListing(stdout, config), config, leg);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'playwright-terminal-'));
  const output = path.join(temp, 'results.json');
  // Each hosted config appends ['json'] when this is set; Playwright writes the report here.
  // Playwright appends PW_TEST_REPORTER without replacing the configured
  // evidence reporters. A suite can register different options after --list.
  const childEnv = { ...env, PLAYWRIGHT_JSON_OUTPUT_NAME: output, PW_TEST_REPORTER: __filename };
  delete childEnv.PLAYWRIGHT_JSON_OUTPUT_FILE;
  delete childEnv.PLAYWRIGHT_JSON_OUTPUT_DIR;
  const command = [cli(), 'test', '-c', config, ...args];
  let failure;
  try {
    try {
      if (managed) {
        await run(process.execPath, command, { env: childEnv, signal, timeout: timeout === undefined ? undefined : remaining() });
      } else {
        const result = spawnSync(process.execPath, command, { env: childEnv, stdio: 'inherit' });
        if (result.error || result.status !== 0) throw result.error || new Error('Playwright failed (exit ' + result.status + ')');
      }
    } catch (error) { failure = error; }
    let report = null;
    try { report = JSON.parse(fs.readFileSync(output, 'utf8')); } catch {}
    const proof = reconcile(planned, report, failure ? 1 : 0, config, leg);
    console.log(summary(proof));
    if (failure) throw failure;
    if (proof.reasons.length) throw new Error('Playwright terminal IDs failed: ' + proof.reasons.join(', '));
    return proof;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function main(argv) {
  const [flag, config, ...args] = argv;
  assert(flag === '-c' && config, 'Usage: playwright-terminal.cjs -c <config> [playwright options]');
  await runPlaywright(config, { args });
}

if (require.main === module) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { default: AttemptReporter, listPlaywrightReport, playwrightCases, reconcile, runPlaywright, summary };
