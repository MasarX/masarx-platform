'use strict';
const fs = require('node:fs');
const { sanitize } = require('./diagnostics.cjs');
const { parseEntries, retainedEntries, shardOption } = require('./jest.cjs');
const { prLayout } = require('./shard-completeness.cjs');
const { git, targetFile } = require('./target-policy.cjs');

const MAX_FAILURES = 10;
const MAX_NAME_LENGTH = 180;
const BASELINE = 'config/ci/known-failures.txt';
const RUN_ARTIFACT = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+\/artifacts\/\d+$/;
const PRIVATE_TITLE = /(?:\b[a-z][a-z\d+.-]*:\/\/|\b(?:[\w-]+\.)+[a-z][\w-]*\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:[a-f\d]{0,4}:){2,}[a-f\d:.]*|(?:^|[^\w])(?:[a-z]:[\\/]|\\\\|\/)|\b(?:host(?:name)?|server)\s*[:=]\s*['"]?[\w-]+)/i;

function displayName(value) {
  const line = sanitize(value).normalize('NFKC').replace(/\p{Cf}/gu, '')
    .replace(/[\p{Cc}\p{Cs}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (PRIVATE_TITLE.test(line)) return '[name redacted]';
  const bounded = Array.from(line).slice(0, MAX_NAME_LENGTH).join('') || '[name unavailable]';
  return bounded.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function committedTitles(sha, file) {
  const titles = new Set();
  let source;
  try {
    source = git(['show', sha + ':' + file]);
  } catch {
    return null;
  }
  const ts = require('typescript');
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  function collect(statements, scope) {
    // Only literal describe blocks establish a known Jest scope.
    for (const statement of statements) {
      if (!ts.isExpressionStatement(statement)) continue;
      const call = statement.expression;
      if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) continue;
      const [label, callback] = call.arguments;
      if (!label || !ts.isStringLiteralLike(label)) continue;
      const name = call.expression.text;
      const title = [...scope, label.text];
      if (name === 'test' || name === 'it') titles.add(title.join(' '));
      else if (name === 'describe' && callback
        && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && ts.isBlock(callback.body)) {
        collect(callback.body.statements, title);
      }
    }
  }
  collect(tree.statements, []);
  return titles;
}

function retainedFailures(report, lane) {
  return report.expected ? retainedEntries(
    parseEntries(targetFile(BASELINE, report.baselineSource), lane),
    parseEntries(fs.readFileSync(BASELINE, 'utf8'), lane),
  ) : new Map();
}

function unexpectedFailures(report, isUnexpected) {
  const seen = new Set();
  const listed = [];
  for (const suite of report.suites) {
    const file = /^[\w.-]+(?:\/[\w.-]+)+$/.test(suite.file) && suite.file.length <= 180
      && !suite.file.split('/').some(segment => segment === '.' || segment === '..')
      ? suite.file : null;
    let titles;
    for (const test of suite.tests) {
      if (test.status !== 'failed' || seen.has(test.id) || !isUnexpected(test.id)) continue;
      seen.add(test.id);
      if (listed.length >= MAX_FAILURES) continue;
      if (titles === undefined) titles = file ? committedTitles(report.sha, file) : null;
      // Runtime-composed titles can contain private values with no recognizable format.
      const name = titles?.has(test.fullName) ? displayName(test.fullName) : '[name redacted]';
      listed.push((titles ? file : '[path unavailable]') + ' - ' + name);
    }
  }
  // The authoritative gate count also covers reports from a base that predates this reporter.
  if (seen.size !== report.unexpected) throw new Error('Jest failure count did not match the gate');
  return listed;
}

function perFileResults(suites) {
  return suites.map(suite => {
    let passed = 0;
    let failed = 0;
    for (const test of suite.tests) {
      if (test.status === 'passed') passed++;
      if (test.status === 'failed') failed++;
    }
    const skipped = suite.tests.length - passed - failed;
    // The path is literal text inside <pre>. Keep it on one line and inert in the Actions log too.
    const file = suite.file.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
      .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('[', '&#91;');
    const status = suite.status === 'failed' ? 'FAIL' : 'PASS';
    return `${status} ${file} (${passed} passed, ${failed} failed, ${skipped} not run)`;
  });
}

function main() {
  const lane = process.argv[2];
  if (!['unit', 'ui'].includes(lane) || !process.env.GITHUB_STEP_SUMMARY) return;
  const shard = shardOption(process.env.JEST_SHARD);
  const directFile = 'ci-reports/jest-results.' + lane + (shard ? '.' + shard.replace('/', '-of-') : '') + '.json';
  const targetShards = lane === 'unit' && shard === '1/1' && !fs.existsSync(directFile)
    ? prLayout.unit.legs.map((_, index) => `${index + 1}/${prLayout.unit.legs.length}`)
    : [shard];
  const reports = [];
  for (const partShard of targetShards) {
    const suffix = partShard ? '.' + partShard.replace('/', '-of-') : '';
    const file = 'ci-reports/jest-results.' + lane + suffix + '.json';
    if (!fs.existsSync(file)) continue;
    const report = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (report.lane !== lane || report.shard !== partShard || report.proposedDiagnostics
      || report.sha !== process.env.GITHUB_SHA || !/^[a-f\d]{40}$/.test(report.sha)) continue;
    reports.push(report);
  }
  if (!reports.length) return;
  if (process.argv[3] === '--per-file') {
    const lines = reports.flatMap(report => perFileResults(report.suites));
    if (!lines.length) return;
    const rows = lines.join('\n');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Unit Jest per-file results\n\n<pre>\n${rows}\n</pre>\n`);
    console.log(rows);
    return;
  }
  const failing = reports.filter(report => report.unexpected);
  if (!failing.length) return;
  const inGate = process.argv[3] === '--gate';
  // A PR can still run a target-base gate that predates the in-step summary.
  if (inGate || process.env.JEST_FAILURE_ROWS_REPORTED !== 'true') {
    const failures = inGate ? new Set(JSON.parse(fs.readFileSync(0, 'utf8'))) : null;
    for (const report of failing) {
      const retained = inGate ? null : retainedFailures(report, lane);
      const listed = unexpectedFailures(report, id => inGate ? failures.has(id) : !retained.has(id));
      const omitted = report.unexpected - listed.length;
      const artifactName = process.env.JEST_ARTIFACT_NAME;
      const overflow = omitted ? '\n' + omitted + ' additional unexpected failures omitted.'
        + (/^[\w-]+$/.test(artifactName ?? '') ? ' See artifact `' + artifactName + '`.' : '') + '\n' : '';
      const body = '### Unexpected Jest assertion failures (' + report.unexpected + ')\n\n<pre>\n'
        + listed.join('\n') + '\n</pre>\n' + overflow;
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
    }
  }
  if (inGate) {
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'jest_failure_rows_reported=true\n');
    return;
  }
  const artifactUrl = process.env.JEST_ARTIFACT_URL;
  if (RUN_ARTIFACT.test(artifactUrl ?? '')) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '\n[Complete Jest result artifact](' + artifactUrl + ')\n');
  }
}

if (require.main === module) {
  try { main(); } catch {
    if (process.argv[3] === '--gate') process.exitCode = 1;
    else console.log('Jest summary unavailable');
  }
}
module.exports = { perFileResults };
