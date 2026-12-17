'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { outputTail, redactAddresses, sanitize } = require('../ci-hosted/diagnostics.cjs');

const statuses = ['green', 'red', 'error'];
const shaPattern = /^[0-9a-f]{40}$/;
const exclusions = require('../../config/ci/nightly-out-of-scope.json');

function validExclusion(row) {
  return row != null && ['name', 'reason', 'covered_by'].every(key =>
    typeof row[key] === 'string' && row[key].trim().length > 0);
}

function configuredExclusions(rows = exclusions) {
  if (!Array.isArray(rows) || !rows.every(row => validExclusion(row)
      && (row.flags === undefined || Array.isArray(row.flags) && row.flags.every(flag => /^RUN_[A-Z0-9_]+$/.test(flag)))
      && ['suites', 'files'].every(key => row[key] === undefined ||
        Array.isArray(row[key]) && row[key].every(value => typeof value === 'string' && /^[\w.\/:-]+$/.test(value))))
      || new Set(rows.map(row => row.name)).size !== rows.length) throw new Error('Invalid nightly exclusions');
  return rows;
}

function isDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function isTimestamp(value) {
  const date = new Date(value);
  return typeof value === 'string' && !Number.isNaN(date.valueOf()) && date.toISOString() === value;
}

function validResult(result) {
  return result != null && isDay(result.date) && statuses.includes(result.status)
    && (typeof result.sha === 'string' && shaPattern.test(result.sha) && result.sha.length === 40
      || result.sha === null && result.status === 'error')
    && isTimestamp(result.started) && isTimestamp(result.finished)
    && result.started.startsWith(result.date) && result.finished >= result.started
    && Array.isArray(result.suites) && result.suites.length <= 100
    && result.suites.every(suite => suite != null && (suite.status === 'out-of-scope' ? validExclusion(suite)
      : typeof suite.name === 'string' && suite.name.length > 0 && suite.name.length <= 120
      && statuses.includes(suite.status) && Array.isArray(suite.failed_tests) && suite.failed_tests.length <= 100
      && (suite.skipped === undefined || Number.isSafeInteger(suite.skipped) && suite.skipped >= 0)
      && suite.failed_tests.every(name => typeof name === 'string' && name.length <= 200)))
    && (result.status !== 'green' || result.suites.some(suite => suite.status === 'green')
      && result.suites.every(suite => suite.status === 'green' || suite.status === 'out-of-scope'));
}

function browserTests(suites) {
  return suites.flatMap(suite => [
    ...(suite.specs || []).flatMap(spec => (spec.tests || []).map(test =>
      ({ file: spec.file || suite.file, name: spec.title, status: test.status, line: spec.line,
        browser: true, project: test.projectName, outcome: test.results?.at(-1)?.status }))),
    ...browserTests(suite.suites || []),
  ]);
}

function browserCaseOutcomes(file) {
  const { suites } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const outcomes = new Set(['passed', 'failed', 'timedOut', 'skipped', 'interrupted']);
  return browserTests(suites || []).flatMap(({ file: spec, line, project, outcome }) => {
    if (typeof spec !== 'string' || !/^(?:[\w-]+\/)*[\w.-]+\.spec\.ts$/.test(spec) ||
        !Number.isSafeInteger(line) || line <= 0 || typeof project !== 'string' || !/^[\w-]+$/.test(project)) return [];
    const location = sanitize(`${project} ${spec}`);
    return [`${location}:${line} ${outcomes.has(outcome) ? outcome : 'not-run'}`];
  });
}

function readSuiteReport(file, excluded = configuredExclusions(), env = process.env) {
  if (!file) return { failedTests: [], skipped: 0, unexplained: 0, noPassed: false };
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(report) && !Array.isArray(report.suites) && !Array.isArray(report.testResults)) {
    throw new Error('Invalid nightly test report');
  }
  const tests = Array.isArray(report) ? report.map(row => ({ ...row, name: row.file }))
    : [...browserTests(report.suites || []), ...(report.suites || report.testResults || []).flatMap(suite =>
      (suite.tests || suite.assertionResults || []).map(test =>
        ({ file: suite.file || suite.name, name: test.fullName, status: test.status })))];
  const names = tests.filter(test => test.status === 'failed' || test.status === 'unexpected').map(test => test.name);
  const skippedTests = tests.filter(test => ['pending', 'skipped', 'todo', 'disabled', 'cancelled', 'interrupted'].includes(test.status)
    || (test.browser && test.status === 'expected' && test.outcome !== 'passed'));
  const passedBrowser = tests.filter(test => test.status === 'expected' && test.outcome === 'passed').length;
  // Only a reviewed disabled provider leg can explain a pending integration
  // case. Browser annotations are supplied by the test itself.
  const allowed = new Set(excluded.filter(row => row.flags?.length
    && row.flags.every(flag => [undefined, '0', 'false'].includes(env[flag]))).flatMap(row => row.files || []));
  const explained = skippedTests.filter(test => !test.browser && test.status === 'pending' && typeof test.file === 'string'
    && allowed.has((path.isAbsolute(test.file) ? path.relative(process.cwd(), test.file) : test.file).replaceAll('\\', '/'))).length;
  const pending = (report.numPendingTests || 0) + (report.numTodoTests || 0);
  const skipped = Math.max(skippedTests.length, report.skipped || 0, report.stats?.skipped || 0, pending);
  // Redact each whole name before cutting it, so a secret that crosses the cut still matches exactly.
  return { failedTests: [...new Set(names.filter(name => typeof name === 'string').map(name => sanitize(name).slice(0, 200)))].slice(0, 100),
    skipped, unexplained: skipped - explained, noPassed: skippedTests.some(test => test.browser) && passedBrowser === 0 };
}

const failedTests = file => readSuiteReport(file).failedTests;

const reasonLimits = { tests: 20, lines: 4, chars: 200, bytes: 4096 };

function browserPhaseLines(suites, clean, file) {
  const stepLines = steps => (steps || []).flatMap(step => {
    const status = step.error ? 'failed' : step.duration < 0 ? 'incomplete' : 'passed';
    const duration = Number.isFinite(step.duration) && step.duration >= 0 ? ` (${step.duration} ms)` : '';
    const error = step.error?.message && clean(step.error.message).split(/\r?\n/, 1)[0];
    return [`  ${status} ${step.title}${duration}${error ? ` — ${error}` : ''}`, ...stepLines(step.steps)];
  });
  return suites.flatMap(suite => [
    ...(suite.specs || []).filter(spec => spec.tags?.includes('nightly-phases')).flatMap(spec =>
      (spec.tests || []).flatMap(test => (test.results || []).map(result => [
        `phases ${spec.file || suite.file || file}:${spec.line ?? '?'} › ${spec.title} (${result.status})`,
        ...stepLines(result.steps),
      ])),
    ),
    ...browserPhaseLines(suite.suites || [], clean, suite.file || file),
  ]);
}

function reportFailures(report) {
  const firstError = test => (test.results || []).flatMap(result => [result.error, ...(result.errors || [])])
    .find(error => error?.message)?.message;
  const browser = (suites, file) => suites.flatMap(suite => [
    ...(suite.specs || []).flatMap(spec => (spec.tests || [])
      .filter(test => test.status === 'unexpected' || test.status === 'failed')
      .map(test => ({ where: `${spec.file || suite.file || file}:${spec.line ?? '?'}`, name: spec.title,
        message: firstError(test) }))),
    ...browser(suite.suites || [], suite.file || file),
  ]);
  const unit = (report.testResults || []).flatMap(suite => (suite.assertionResults || [])
    .filter(test => test.status === 'failed')
    .map(test => ({ where: suite.name, name: test.fullName, message: (test.failureMessages || [])[0] })));
  return [...browser(report.suites || []), ...unit];
}

// Each failed test's first error lines from its report; the output tail alone ends at the failed-test list.
function failureReasons(file, secrets) {
  if (!file || !fs.existsSync(file)) return [];
  let report;
  let failures;
  try {
    report = JSON.parse(fs.readFileSync(file, 'utf8'));
    failures = reportFailures(report);
  } catch {
    return ['report: missing or invalid test report'];
  }
  // Redact each whole value first: a secret that crosses a line break or the clip point no longer matches exactly.
  const clean = value => sanitize(String(value ?? '?'), secrets);
  const clip = text => text.length > reasonLimits.chars ? text.slice(0, reasonLimits.chars - 1) + '…' : text;
  const relative = where => where.replace(process.cwd() + path.sep, '');
  const lines = failures.slice(0, reasonLimits.tests).flatMap(({ where, name, message }) => [
    clip(`failed ${relative(clean(where))} › ${clean(name)}`),
    ...clean(message ?? 'no error message').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      .slice(0, reasonLimits.lines).map(line => clip('  ' + line)),
  ]);
  if (failures.length > reasonLimits.tests) lines.push(`… ${failures.length - reasonLimits.tests} more failed tests`);
  const kept = [];
  let bytes = 0;
  // A test name can hold a line break; split again so every output line gets its own prefix.
  for (const line of lines.join('\n').split('\n')) {
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > reasonLimits.bytes) break;
    kept.push(line);
  }
  // Opt-in step summaries have their own cap so a long failure list cannot hide them.
  const phases = browserPhaseLines(report.suites || [], clean).slice(0, reasonLimits.tests);
  const phaseLines = phases.flatMap(lines => lines.map(line => clip(clean(line).replace(/[\r\n]+/g, ' '))));
  let phaseBytes = 0;
  const keptPhases = [];
  for (const line of phaseLines) {
    phaseBytes += Buffer.byteLength(line) + 1;
    if (phaseBytes > reasonLimits.bytes) break;
    keptPhases.push(line);
  }
  return [...keptPhases, ...kept];
}

function writeResult(file, { sha, started, finished, code, suites }) {
  const status = !sha || suites.some(suite => suite.status === 'error') ? 'error'
    : code !== '0' ? 'red' : 'green';
  const result = { date: started.slice(0, 10), sha: sha || null, status, started, finished, suites };
  if (!validResult(result)) throw new Error('Invalid nightly result');
  const temp = file + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, file);
  return result;
}

function outcomeLabel(label) {
  // Titles are test declarations, which sometimes interpolate a fixture identity.
  return sanitize(redactAddresses(label))
    .replace(/(?:[a-z][\w+.-]*:)?\/\/[^\s<>"']+|\?[^\s<>"'=]+=\S+/gi, '[REDACTED_URL]')
    .replace(/(?<!\w)\+?\d(?:[ .()-]*\d){6,}(?!\w)/g, '[REDACTED_NUMBER]')
    .replace(/[\p{C}\r\n]+/gu, ' ')
    .trim();
}

function appendOutcome(file, row) {
  fs.appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 });
}

function recordSuiteOutcome(suite, status, exitCode, phase) {
  const file = process.env.NIGHTLY_OUTCOMES_FILE;
  if (!file) return;
  fs.appendFileSync(path.join(path.dirname(file), 'summary.txt'), `${status} ${suite} (exit code ${exitCode})\n`);
  appendOutcome(file, { suite, spec: null, test: null, phase, status, exitCode: Number(exitCode) });
}

if (require.main === module) {
  const [command, journal, ...args] = process.argv.slice(2);
  if (command === 'record') {
    const [name, initial, report, exitCode, phase] = args;
    let status = initial;
    let failed_tests = [];
    let skipped = 0;
    try {
      const counts = readSuiteReport(report);
      failed_tests = counts.failedTests;
      skipped = counts.skipped;
      if (status === 'green' && (counts.unexplained || counts.noPassed || failed_tests.length)) status = 'red';
      if (counts.unexplained) failed_tests = [...failed_tests.slice(0, 99), 'Unexplained skips: ' + counts.unexplained];
      if (counts.noPassed) failed_tests = [...failed_tests.slice(0, 99), 'No passed tests'];
    } catch {
      status = 'error';
      failed_tests = ['Missing or invalid test report'];
    }
    fs.appendFileSync(journal, JSON.stringify({ name, status, failed_tests, skipped }) + '\n');
    if (phase) recordSuiteOutcome(name, status, exitCode, status === 'error' && report ? 'runner' : phase);
    console.log(status);
  } else if (command === 'failure-output') {
    const [name, code, failureLog, report] = args;
    const output = fs.readFileSync(journal, 'utf8').replace(/\r\n?/g, '\n');
    const tail = outputTail(output, undefined, 12, 4096).trimEnd().replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
    const reasons = failureReasons(report).map(line => line.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''));
    // Prefix every line so child output cannot issue runner commands.
    const lines = [...(tail ? tail.split('\n') : []), ...reasons].map(line => '| ' + line.replaceAll('##[', '# #['));
    const diagnostic = [`[nightly] ${name} exited with code ${code}`, ...lines].join('\n');
    console.error(diagnostic);
    if (failureLog) fs.appendFileSync(failureLog, diagnostic + '\n');
  } else if (command === 'suite-outcome') {
    const [status, exitCode, phase] = args;
    recordSuiteOutcome(journal, status, exitCode, phase);
  } else if (command === 'browser-cases') {
    for (const line of browserCaseOutcomes(journal)) console.log(line);
  } else if (command === 'finish') {
    const [sha, started, code] = args;
    const suites = fs.readFileSync(journal, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    suites.push(...configuredExclusions().map(({ name, reason, covered_by }) =>
      ({ name, status: 'out-of-scope', reason, covered_by })));
    writeResult('result.json', { sha, started, code, finished: new Date().toISOString(), suites });
  } else {
    throw new Error('Unknown nightly result command');
  }
}

module.exports = { appendOutcome, configuredExclusions, failedTests, failureReasons, isDay, outcomeLabel, readSuiteReport,
  validResult, writeResult };
