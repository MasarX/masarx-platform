'use strict';
const { createHash } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cli, issueForDay, publish, safeLabel, screenIssue } = require('../../../scripts/ci/nightly-report.cjs');
const { configuredExclusions, failedTests, failureReasons, readSuiteReport, validResult, writeResult } = require('../../../scripts/ci/nightly-result.cjs');
const { checkInventory, coverageGaps } = require('../../../scripts/ci/nightly-coverage.cjs');
const { assertPublishedPorts, assertFreshMain, stackEnvironment } = require('../../../scripts/ci/nightly-local.cjs');
const NightlyBrowserReporter = require('../../../scripts/ci/nightly-browser-reporter.cjs');

const day = '2026-01-01';
const started = day + 'T00:30:00.000Z';
const finished = day + 'T01:00:00.000Z';
const now = new Date(day + 'T06:00:00.000Z');
const sha = 'a'.repeat(40);
const opts = { sha, started, finished };
const failedSuite = { name: 'Jest unit', status: 'red', failed_tests: ['handles empty input'] };
const greenSuite = { name: 'Jest unit', status: 'green', failed_tests: [] };
const exclusion = { name: 'Live provider tests', status: 'out-of-scope', reason: 'Real credentials', covered_by: 'Opt in' };
let root;
let daily;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-suite-test-'));
  daily = path.join(root, day);
  fs.mkdirSync(daily);
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('nightly results preserve the valid result shape and explicit exclusions without turning green red', () => {
  const file = path.join(daily, 'result.json');
  const result = writeResult(file, { ...opts, code: '0', suites: [greenSuite, exclusion] });
  expect(result).toEqual({ date: day, sha, status: 'green', started, finished, suites: [greenSuite, exclusion] });
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(result);
  expect(validResult(result)).toBe(true);
  expect(configuredExclusions().length).toBeGreaterThan(0);
  expect(() => configuredExclusions([{ ...exclusion, flags: ['PATH'] }])).toThrow('Invalid nightly exclusions');
  expect(issueForDay(daily, day, now)).toBeNull();
});

test('missing nightly result is reported only after the UTC deadline', () => {
  expect(issueForDay(daily, day, new Date(day + 'T05:59:59.999Z'))).toBeNull();
  expect(issueForDay(daily, day, now)).toMatchObject({
    title: 'Nightly missing on main: ' + day + ' unknown', body: expect.stringContaining('missing at 06:00 UTC'),
  });
});

test('malformed nightly result creates a dry-run issue without quoting its contents', () => {
  fs.writeFileSync(path.join(daily, 'result.json'), '{ private fixture detail');
  const [issue] = cli([daily, '--dry-run'], {}, now);
  expect(issue.title).toBe('Nightly error on main: ' + day + ' unknown');
  expect(issue.body).toContain('could not be validated');
  expect(issue.body).not.toContain('private fixture detail');
});

test('nightly error result includes only bounded failing-suite markers and safe test names', () => {
  writeResult(path.join(daily, 'result.json'), { ...opts, code: '1', suites: [exclusion,
    { ...failedSuite, status: 'error', failed_tests: ['handles empty input', 'PATH=not-public', '/private/file'] }] });
  fs.writeFileSync(path.join(daily, 'nightly.log'), 'unused log output\n'.repeat(10000) +
    '[nightly] green Other suite\n[nightly] error Jest unit\nPATH=not-public\n/private/file\n');
  const issue = issueForDay(daily, day, now);
  expect(issue.title).toBe('Nightly error on main: ' + day + ' aaaaaaaa');
  expect(issue.body).toContain('was error');
  expect(issue.body).toContain('[nightly] error Jest unit');
  expect(issue.body).toContain('handles empty input');
  expect(issue.body).not.toMatch(/Live provider|Other suite|unused log|PATH|private.file/);
});

test('nightly publishing deduplicates exact titles and sends identical content to screening and the App', () => {
  writeResult(path.join(daily, 'result.json'), { ...opts, code: '1', suites: [failedSuite] });
  const issue = issueForDay(daily, day, now);
  const url = 'https://github.com/example/project/issues/1';
  const screen = jest.fn();
  const options = { repo: 'example/project', screen };
  const duplicate = jest.fn().mockReturnValue(JSON.stringify([{ title: issue.title, url }]));
  expect(publish(issue, { ...options, run: duplicate })).toBe(url);
  expect(duplicate).toHaveBeenCalledTimes(1);
  expect(screen).not.toHaveBeenCalled();
  const run = jest.fn().mockReturnValueOnce('[]').mockReturnValueOnce('[]').mockReturnValueOnce(url);
  expect(publish(issue, { ...options, run })).toBe(url);
  expect(screen).toHaveBeenCalledWith(issue);
  expect(JSON.parse(run.mock.calls[2][2])).toEqual({ title: issue.title, labels: issue.labels, body: issue.body });
  const reject = jest.fn().mockReturnValue('[]');
  expect(() => publish(issue, { ...options, run: reject, screen: () => { throw new Error('Rejected'); } })).toThrow('Rejected');
  expect(reject).toHaveBeenCalledTimes(2);
});

test('nightly privacy checker receives the exact body and requires a completed clean receipt', () => {
  const issue = { title: 'Nightly red on main: ' + day + ' aaaaaaaa', sha, body: 'Safe test label' };
  const run = (cmd, args) => {
    if (cmd === 'git') return args[0] === 'config' ? '' : sha;
    const [id, base, head, branch, title, file] = args[1].split('|');
    expect([base, head, branch, title]).toEqual([sha, sha, 'main', issue.title]);
    expect(fs.readFileSync(file, 'utf8')).toBe(issue.body);
    return id + ': 2026-01-01T06:00:00Z END PR-' + id + ' try1 rc=0 hits=0 elapsed=0 COMPLETE';
  };
  expect(() => screenIssue(issue, { NIGHTLY_DENY_CHECK: 'deny.sh' }, run)).not.toThrow();
  expect(() => screenIssue(issue, { NIGHTLY_DENY_CHECK: 'deny.sh' },
    (cmd, args) => cmd === 'git' ? args[0] === 'config' ? '' : sha : 'No receipt')).toThrow('privacy receipt is missing');
});

test('nightly result reads failed browser test names from nested suites', () => {
  const file = path.join(daily, 'browser.json');
  fs.writeFileSync(file, JSON.stringify({ suites: [{ suites: [{ specs: [
    { title: 'opens a shipment', tests: [{ status: 'unexpected' }] },
    { title: 'loads a list', tests: [{ status: 'expected' }] },
  ] }] }] }));
  expect(failedTests(file)).toEqual(['opens a shipment']);
});

test('nightly failure reasons give each failed test its first redacted error lines within bounds', () => {
  const file = path.join(daily, 'browser.json');
  const jwt = ['{"alg":"HS256"}', '{"sub":"synthetic"}', 'synthetic signature']
    .map(value => Buffer.from(value).toString('base64url')).join('.');
  const failing = index => ({ title: `opens screen ${index}`, line: index, tests: [{ status: 'unexpected', results: [{
    error: { message: `\u001b[31mError: expect(locator).toBeVisible() failed\u001b[39m\n\nLocator: getByTestId('screen-${index}')\n` +
      `Expected: visible\nReceived: <element(s) not found>\nCall log: ${jwt}` },
  }] }] });
  fs.writeFileSync(file, JSON.stringify({ suites: [{ file: 'shell.spec.ts', suites: [{ specs: [
    failing(1),
    { title: 'loads a list', tests: [{ status: 'expected', results: [{ error: { message: 'not reported' } }] }] },
    { title: '##[group]runner command', line: 9, tests: [{ status: 'unexpected', results: [{ errors: [{ message: 'x'.repeat(500) }] }] }] },
  ] }] }] }));
  const reasons = failureReasons(file);
  expect(reasons).toEqual([
    'failed shell.spec.ts:1 › opens screen 1',
    '  Error: expect(locator).toBeVisible() failed',
    "  Locator: getByTestId('screen-1')",
    '  Expected: visible',
    '  Received: <element(s) not found>',
    'failed shell.spec.ts:9 › ##[group]runner command',
    '  ' + 'x'.repeat(197) + '…',
  ]);
  expect(reasons.join('\n')).not.toContain('not reported');

  fs.writeFileSync(file, JSON.stringify({ suites: [{ file: 'many.spec.ts', specs:
    Array.from({ length: 30 }, (_, index) => ({ ...failing(index), tests: [{ status: 'unexpected', results: [{
      error: { message: `Call log: ${jwt}\n${'é'.repeat(150)}` } }] }] })) }] }));
  const bounded = failureReasons(file);
  expect(bounded.join('\n')).toContain('[REDACTED_JWT]');
  expect(bounded.join('\n')).not.toContain(jwt);
  expect(Buffer.byteLength(bounded.map(line => line + '\n').join(''))).toBeLessThanOrEqual(4096);
  expect(bounded[0]).toBe('failed many.spec.ts:0 › opens screen 0');

  fs.writeFileSync(file, JSON.stringify({ testResults: [{ name: 'tests/unit/one.test.js', assertionResults: [
    { status: 'failed', fullName: 'adds rows', failureMessages: ['Error: expected 2\n    at one.test.js:4:5\n    at a\n    at b\n    at c'] },
    { status: 'passed', fullName: 'reads rows', failureMessages: [] },
  ] }] }));
  expect(failureReasons(file)).toEqual([
    'failed tests/unit/one.test.js › adds rows', '  Error: expected 2', '  at one.test.js:4:5', '  at a', '  at b',
  ]);
  expect(failureReasons(path.join(daily, 'absent.json'))).toEqual([]);
  fs.writeFileSync(file, '{');
  expect(failureReasons(file)).toEqual(['report: missing or invalid test report']);
});

test('nightly failure reasons redact environment secrets before clipping or splitting lines', () => {
  // Lowercase letters from g to z only, so no pattern rule hides the value and only the exact match can remove it.
  const synthetic = length => Array.from(require('node:crypto').randomBytes(length), byte => String.fromCharCode(103 + byte % 20)).join('');
  const token = synthetic(48);
  // Build the PEM boundary lines at runtime so no credential-shaped literal is committed.
  const boundary = edge => `-----${edge} ${['PRIVATE', 'KEY'].join(' ')}-----`;
  const pem = [boundary('BEGIN'), synthetic(64), synthetic(64), synthetic(40), boundary('END')].join('\n');
  const names = ['NIGHTLY_SYNTHETIC_TOKEN', 'NIGHTLY_SYNTHETIC_PRIVATE_KEY'];
  const saved = names.map(name => process.env[name]);
  [process.env[names[0]], process.env[names[1]]] = [token, pem];
  try {
    const file = path.join(daily, 'secret.json');
    // The token starts before and ends after the 200-character clip point; the PEM value spans several lines.
    fs.writeFileSync(file, JSON.stringify({ suites: [{ file: 'secret.spec.ts', specs: [
      { title: 'x'.repeat(180) + token, line: 1, tests: [{ status: 'unexpected', results: [{
        error: { message: 'x'.repeat(180) + token + ' end' } }] }] },
      { title: 'signs in', line: 2, tests: [{ status: 'unexpected', results: [{ error: { message: `Error: bad key\n${pem}\nat signIn` } }] }] },
    ] }] }));
    const output = failureReasons(file).join('\n');
    expect(output).toContain('[REDACTED]');
    for (const printed of [output, failedTests(file).join('\n')]) {
      for (const value of [token, ...pem.split('\n')]) {
        for (let start = 0; start + 8 <= value.length; start++) expect(printed).not.toContain(value.slice(start, start + 8));
      }
    }
  } finally {
    names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
  }
});

test('names every browser outcome with structured failure phases and only safe accessibility evidence', () => {
  const file = path.join(root, 'outcomes.jsonl');
  const reporter = new NightlyBrowserReporter();
  reporter.file = file;
  reporter.suite = 'Browser';
  const location = { file: path.resolve(__dirname, '../../e2e/a11y.spec.ts'), line: 78, column: 5 };
  const email = ['fixture', 'example.invalid'].join('@');
  const url = new URL('/route?opaque=private-fixture-id', 'https://example.invalid');
  const fakeFrame = path.join(path.dirname(location.file), 'private-fixture-id.ts');
  const error = { stack: `Error: private page content\n    at fake (${fakeFrame}:12:9)\n    at case (${location.file}:83:9)` };
  const attachment = (name, data) => ({ name, contentType: 'application/json', body: Buffer.from(JSON.stringify(data)) });
  const spec = (title, outcome = 'unexpected') => ({
    location, expectedStatus: 'passed', outcome: () => outcome, parent: { project: () => ({ name: 'chromium' }) },
    titlePath: () => ['', 'chromium', 'a11y.spec.ts', title],
  });
  const tests = Array.from({ length: 25 }, (_, index) => spec(`baseline ${index} for ${email} at ${url}`));
  const unstarted = spec('test left unstarted', 'skipped');
  const passing = spec('passing test', 'expected');
  passing.parent.type = 'file';
  passing.parent.location = { file: path.resolve(__dirname, '../../e2e/portal.performance-page-load.spec.ts'), line: 0 };
  passing.location = { file: path.resolve(__dirname, '../../e2e/utils/page-load-performance.ts'), line: 87, column: 7 };
  reporter.onBegin({}, { allTests: () => [...tests, unstarted, passing] });
  for (const [index, testCase] of tests.entries()) {
    const title = ['Accessibility readiness', 'Axe scan'][index] ?? 'Axe assertion';
    const step = { category: 'test.step', title, error, location, steps: [] };
    reporter.onTestEnd(testCase, {
      status: 'failed', error, steps: [step], attachments: [
        attachment('accessibility-state', ['console-auth-required', url.href, email]),
        ...(index < 2 ? [] : [attachment('axe-violations', []), attachment('axe-violations', [
          { id: 'color-contrast', impact: 'serious', nodeCount: 2, nodes: [{ html: 'private page content' }] },
          { id: url.href, impact: 'minor', nodeCount: 4 },
        ])]),
        attachment('trace', { url: url.href }),
      ],
    });
  }
  reporter.onTestEnd(passing, { status: 'passed', steps: [], attachments: [] });
  reporter.onError({ message: url.href });
  reporter.onEnd();

  const contents = fs.readFileSync(file, 'utf8');
  const rows = contents.trim().split('\n').map(line => JSON.parse(line));
  expect(rows).toHaveLength(28);
  expect(rows[0]).toMatchObject({
    spec: 'tests/e2e/a11y.spec.ts', test: 'baseline 0 for [REDACTED_EMAIL] at [REDACTED_URL]',
    project: 'chromium', phase: 'readiness', status: 'failed', pageStates: ['console-auth-required'],
    location: { file: 'tests/e2e/a11y.spec.ts', line: 83, column: 9 },
  });
  expect(rows[0]).not.toHaveProperty('axeViolations');
  expect(rows[1]).toMatchObject({ phase: 'axe-scan', pageStates: ['console-auth-required'] });
  expect(rows[1]).not.toHaveProperty('axeViolations');
  expect(rows[24]).toMatchObject({ phase: 'axe-assertion', axeViolations: [{ id: 'color-contrast', impact: 'serious', nodeCount: 2 }] });
  expect(rows[25]).toMatchObject({
    spec: 'tests/e2e/portal.performance-page-load.spec.ts',
    declaration: { file: 'tests/e2e/utils/page-load-performance.ts', line: 87, column: 7 },
    test: 'passing test', status: 'passed', phase: null,
  });
  expect(rows[26]).toMatchObject({ test: null, status: 'error', phase: 'runner' });
  expect(rows[27]).toMatchObject({ test: 'test left unstarted', status: 'not-run', phase: null });
  for (const privateValue of [root, email, url.hostname, 'private-fixture-id', 'private page content']) {
    expect(contents).not.toContain(privateValue);
  }
});

test('nightly diagnostics keep opted-in browser phases ahead of a long failure list', () => {
  const file = path.join(daily, 'phases.json');
  const failed = index => ({ title: `other test ${index}`, tests: [{ status: 'unexpected' }] });
  fs.writeFileSync(file, JSON.stringify({ suites: [{ file: 'portal.spec.ts', specs: [
    ...Array.from({ length: 25 }, (_, index) => failed(index)),
    { title: 'checks the landed route', line: 7, tags: ['nightly-phases'], tests: [{
      status: 'unexpected', results: [{ status: 'failed', steps: [
        { title: 'Sign in', duration: 25 },
        { title: 'Landed resource state', duration: 3, error: { message: 'Portal resource is blocked\nextra details' } },
      ] }],
    }] },
    { title: 'measures a ready route', line: 18, tags: ['nightly-phases'], tests: [{
      status: 'expected', results: [{ status: 'passed', steps: [{ title: 'Measured navigation', duration: 60 }] }],
    }] },
    { title: 'ordinary browser test', tests: [{ status: 'expected', results: [{
      status: 'passed', steps: [{ title: 'Unselected step', duration: 12 }],
    }] }] },
  ] }] }));

  const lines = failureReasons(file);
  expect(lines.slice(0, 5)).toEqual([
    'phases portal.spec.ts:7 › checks the landed route (failed)',
    '  passed Sign in (25 ms)',
    '  failed Landed resource state (3 ms) — Portal resource is blocked',
    'phases portal.spec.ts:18 › measures a ready route (passed)',
    '  passed Measured navigation (60 ms)',
  ]);
  expect(lines.join('\n')).not.toContain('Unselected step');
});

test('nightly inventory rejects a new gate, test command and browser configuration until declared', () => {
  expect(coverageGaps(['RUN_NEW_E2E', 'test:new', 'playwright.new.config.ts'], '', []))
    .toEqual(['RUN_NEW_E2E', 'test:new', 'playwright.new.config.ts']);
  expect(checkInventory()).toEqual([]);
});

test('nightly status counts Jest skips and rejects unexplained skips or missing results', () => {
  const file = path.join(daily, 'jest.json');
  fs.writeFileSync(file, JSON.stringify({ skipped: 2, suites: [
    { file: 'tests/integration/one.test.js', tests: [{ status: 'pending', fullName: 'one' }] },
    { file: 'tests/integration/two.test.js', tests: [{ status: 'pending', fullName: 'two' }, { status: 'failed', fullName: 'three' }] },
  ] }));
  const disabled = [{ flags: ['RUN_PROVIDER'], files: ['tests/integration/one.test.js'] }];
  expect(readSuiteReport(file, disabled, { RUN_PROVIDER: 'true' }).unexplained).toBe(2);
  expect(readSuiteReport(file, disabled, { RUN_PROVIDER: 'false' }))
    .toEqual({ failedTests: ['three'], skipped: 2, unexplained: 1, noPassed: false });
  expect(() => readSuiteReport(path.join(daily, 'absent.json'))).toThrow();
  expect(failedTests(file)).toEqual(['three']);
  fs.writeFileSync(file, JSON.stringify([{ file: 'one.sql', status: 'passed' }, { file: 'two.sql', status: 'failed' }]));
  expect(failedTests(file)).toEqual(['two.sql']);
});

test('nightly rejects self-declared Playwright skips even beside passed tests', () => {
  const file = path.join(daily, 'browser.json');
  const journal = path.join(daily, 'journal');
  const skipped = { status: 'skipped', expectedStatus: 'skipped', results: [{ status: 'skipped' }] };
  const conditional = { ...skipped, annotations: [{ type: 'skip', description: 'Requires a deployed target' }] };
  const declared = { ...skipped, annotations: [{ type: 'skip', location: { line: 2 } }] };
  const report = { stats: { skipped: 60 }, suites: [
    { file: 'shared.spec.ts', specs: [{ title: 'Provisioning unavailable', line: 2, tests: [declared] }] },
    { file: 'portal.spec.ts', suites: [{ specs: [
      { title: 'conditional', file: 'portal.spec.ts', tests: Array(59).fill(conditional) },
      { title: 'active', tests: Array(40).fill({ status: 'expected', results: [{ status: 'passed' }] }) },
    ] }] },
  ] };
  fs.writeFileSync(file, JSON.stringify(report));
  const record = () => execFileSync(process.execPath, [
    'scripts/ci/nightly-result.cjs', 'record', journal, 'Portal', 'green', file,
  ], { encoding: 'utf8' }).trim();
  expect(record()).toBe('red');
  expect(JSON.parse(fs.readFileSync(journal, 'utf8'))).toEqual({
    name: 'Portal', status: 'red', skipped: 60, failed_tests: ['Unexplained skips: 60'],
  });
  for (const invalid of [skipped, { ...conditional, expectedStatus: 'passed' },
    { ...conditional, results: [] }, { ...conditional, annotations: [{ type: 'fixme' }] }]) {
    report.suites[0].specs[0].tests = [invalid];
    fs.writeFileSync(file, JSON.stringify(report));
    expect(readSuiteReport(file).unexplained).toBe(60);
  }
  expect(record()).toBe('red');

  const allSkippedJournal = path.join(daily, 'all-skipped-journal');
  fs.writeFileSync(file, JSON.stringify({ stats: { skipped: 3 }, suites: [
    { file: 'portal.spec.ts', specs: [{ title: 'skipped', line: 2, tests: Array(3).fill(conditional) }] },
  ] }));
  expect(readSuiteReport(file)).toEqual({ failedTests: [], skipped: 3, unexplained: 3, noPassed: true });
  expect(execFileSync(process.execPath, [
    'scripts/ci/nightly-result.cjs', 'record', allSkippedJournal, 'Portal', 'green', file,
  ], { encoding: 'utf8' }).trim()).toBe('red');
  expect(JSON.parse(fs.readFileSync(allSkippedJournal, 'utf8'))).toEqual({
    name: 'Portal', status: 'red', skipped: 3, failed_tests: ['Unexplained skips: 3', 'No passed tests'],
  });
});

test('nightly browser skips are counted from the Playwright report and fail closed if unnamed', () => {
  const file = path.join(daily, 'browser.json');
  fs.writeFileSync(file, JSON.stringify({ stats: { skipped: 2 }, suites: [
    { file: 'one.spec.ts', specs: [{ title: 'one', tests: [{ status: 'skipped' }] }] },
  ] }));
  expect(readSuiteReport(file, [{ files: ['one.spec.ts'] }])).toMatchObject({ skipped: 2, unexplained: 2 });
});

test('nightly accepts only explicit IPv4 loopback bindings and the fresh public main checkout', () => {
  expect(() => assertPublishedPorts([{ '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '54322' }] }])).not.toThrow();
  expect(() => assertPublishedPorts([{ '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: '54322' }] }])).toThrow();
  expect(() => assertPublishedPorts([{}, {}])).toThrow();
  const query = jest.fn().mockReturnValueOnce('https://github.com/example/project.git').mockReturnValueOnce('')
    .mockReturnValueOnce('').mockReturnValueOnce(sha + '\trefs/heads/main\n');
  expect(() => assertFreshMain(sha, 'https://github.com/example/project.git', query)).not.toThrow();
  const stale = jest.fn().mockReturnValueOnce('https://github.com/example/project.git').mockReturnValueOnce('')
    .mockReturnValueOnce('').mockReturnValueOnce('b'.repeat(40) + '\trefs/heads/main\n');
  expect(() => assertFreshMain(sha, 'https://github.com/example/project.git', stale)).toThrow(/main/);
});

test('nightly public labels handle Unicode, SQL filenames, denied keywords and exact length limits', () => {
  expect(safeLabel('A'.repeat(120))).toBe('A'.repeat(120));
  expect(safeLabel('A'.repeat(121))).toBeNull();
  expect(safeLabel('سجل.sql')).toBe('سجل.sql');
  expect(safeLabel('A'.repeat(117) + '.sql')).toBeNull();
  expect(safeLabel('secret key')).toBeNull();
});

test('nightly report includes gaps between delivered dates and ignores future folders', () => {
  fs.mkdirSync(path.join(root, '2026-01-04'));
  const dates = cli([root, '--dry-run'], {}, new Date('2026-01-03T06:00:00.000Z')).map(issue => issue.date);
  expect(dates).toEqual(['2026-01-01', '2026-01-02', '2026-01-03']);
});

test('nightly privacy screening fails closed when Git cannot fetch or prove report ancestry', () => {
  const issue = { title: 'Nightly red on main', sha, body: 'Safe scope' };
  const fetchFailure = jest.fn((command, args) => {
    if (args.includes('fetch')) throw new Error('fetch failed');
    return '';
  });
  expect(() => screenIssue(issue, { GITHUB_REPOSITORY: 'example/project' }, fetchFailure)).toThrow('fetch failed');
  expect(fetchFailure.mock.calls[1][1]).toContain('fetch');
  const orphan = jest.fn((command, args) => {
    if (args.includes('--is-ancestor')) throw new Error('outside main');
    return args[0] === 'config' ? '' : sha;
  });
  expect(() => screenIssue(issue, { GITHUB_REPOSITORY: 'example/project' }, orphan)).toThrow('outside main');
  expect(orphan.mock.calls.every(([command]) => command === 'git')).toBe(true);
});

test('nightly publication comments on the active issue for the same suite failure', () => {
  writeResult(path.join(daily, 'result.json'), { ...opts, code: '1', suites: [failedSuite] });
  const issue = issueForDay(daily, day, now);
  const existing = { number: 1, title: 'Nightly red on main: 2025-12-31 bbbbbbbb',
    body: issue.body, url: 'public issue' };
  const lists = [[], [existing]].map(value => JSON.stringify(value));
  const screen = jest.fn();
  const run = jest.fn().mockReturnValueOnce(lists[0]).mockReturnValueOnce(lists[1])
    .mockReturnValueOnce('[]').mockReturnValueOnce('');
  expect(publish(issue, { repo: 'example/project', screen, run })).toBe(existing.url);
  expect(run.mock.calls[3][1]).toContain('repos/example/project/issues/1/comments');
  expect(JSON.parse(run.mock.calls[3][2]).body).toBe(screen.mock.calls[0][0].body);
  const duplicate = jest.fn().mockReturnValueOnce(lists[0]).mockReturnValueOnce(lists[1])
    .mockReturnValueOnce(JSON.stringify([[{ body: issue.body }]]));
  expect(publish(issue, { repo: 'example/project', screen, run: duplicate })).toBe(existing.url);
  expect(duplicate).toHaveBeenCalledTimes(3);
  expect(screen).toHaveBeenCalledTimes(1);
});

test('nightly result properties reject identity drift and green summaries with failed suites', () => {
  for (let index = 1; index <= 128; index++) {
    const commit = createHash('sha1').update(String(index)).digest('hex');
    const result = { date: day, sha: commit, status: 'green', started, finished, suites: [greenSuite] };
    if (!validResult(result) || validResult({ ...result, sha: commit + '\n' })
        || validResult({ ...result, suites: [failedSuite] })) throw new Error('Nightly result property failed');
  }
});

test('nightly Supabase binding admits only local service addresses and no DSN query overrides', () => {
  const status = { DB_URL: 'postgresql://fixture@127.0.0.1:54322/postgres', API_URL: 'http://127.0.0.1:54321',
    ANON_KEY: 'fixture-anon', SERVICE_ROLE_KEY: 'fixture-service' };
  expect(stackEnvironment(status)).toMatchObject({ DATABASE_URL: status.DB_URL, NEXT_PUBLIC_SUPABASE_URL: status.API_URL });
  expect(() => stackEnvironment({ ...status, DB_URL: status.DB_URL + '?host=example.org' })).toThrow();
  expect(() => stackEnvironment({ ...status, API_URL: 'https://example.org' })).toThrow();
});

test('nightly TERM still writes an error result after an earlier failing suite', () => {
  const run = runNightlyShell('kill -TERM "$PPID"');
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(143);
  const result = JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8'));
  expect(validResult(result)).toBe(true);
  expect(result.status).toBe('error');
  expect(result.suites).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'Jest unit', status: 'red' }),
    expect.objectContaining({ name: 'Nightly interrupted', status: 'error' }),
  ]));
});

test('nightly shell preserves later suite results after a test failure and records a missing prerequisite', () => {
  const run = runNightlyShell(':');
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(1);
  const result = JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8'));
  expect(validResult(result)).toBe(true);
  expect(result.status).toBe('error');
  expect(result.suites).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'Frozen Edge lock fixture', status: 'green' }),
    expect.objectContaining({ name: 'Jest unit', status: 'red' }),
    expect.objectContaining({ name: 'pgTAP shard 1 of 2', status: 'green' }),
    expect.objectContaining({ name: 'pgTAP shard 2 of 2', status: 'green' }),
    expect.objectContaining({ name: 'Start local Supabase', status: 'error' }),
    expect.objectContaining({ name: 'Landing E2E', status: 'green' }),
  ]));
});

test('local nightly database reports pass the hosted coverage validator', () => {
  const run = runNightlyShell(':', ':', { validateDatabase: true });
  expect(run.error).toBeUndefined();
  expect(run.stdout).toContain('[nightly] green Complete database coverage');
  const log = fs.readFileSync(path.join(root, 'nightly.log'), 'utf8');
  expect(log).toContain('pgTAP executed coverage: PASS');
});

test('nightly stages shared Edge modules before Supabase starts', () => {
  const run = runNightlyShell(':', 'test -f supabase/functions/example/_shared/mod.mjs');
  expect(run.error).toBeUndefined();
  expect(run.stdout).toContain('[nightly] green Start local Supabase');
});

test('nightly prints only a bounded, sanitized tail of a failed Supabase start', () => {
  const secret = Buffer.from('synthetic local fixture').toString('base64');
  const start = [
    'echo earliest-startup-output',
    'for ((line = 0; line < 30; line++)); do echo image-pull-progress; done',
    'echo "Authorization: Bearer ' + secret + '"',
    'echo "::warning::Supabase service health check failed" >&2',
    'echo "##[warning]Legacy runner command" >&2',
    'exit 17',
  ].join('\n');
  const run = runNightlyShell(':', start);
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(1);
  expect(run.stdout).toContain('[nightly] error Start local Supabase');
  expect(run.stderr).toContain('[nightly] Start local Supabase exited with code 17');
  expect(run.stderr).toContain('| ::warning::Supabase service health check failed');
  expect(run.stderr).toContain('| # #[warning]Legacy runner command');
  expect(run.stderr).toContain('Authorization: [REDACTED]');
  expect(run.stderr).not.toContain(secret);
  expect(run.stderr).not.toContain('earliest-startup-output');
  expect(fs.readFileSync(path.join(root, 'nightly.log'), 'utf8')).toContain('earliest-startup-output');
});

test('nightly caps the published setup output at 4096 UTF-8 bytes', () => {
  const output = 'é'.repeat(3000) + '!';
  const run = runNightlyShell(':', "printf '%s\\n' '" + output + "'; exit 17");
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(1);
  const tail = run.stderr.split(/\r?\n/).find(line => line.startsWith('| '));
  // The unformatted tail fits 2047 two-byte characters, the marker, and the final newline.
  expect(tail).toBe('| ' + 'é'.repeat(2047) + '!');
});

test('nightly TERM during Supabase startup preserves captured setup output', () => {
  const start = [
    'echo interrupted-startup-stdout',
    'echo interrupted-startup-stderr >&2',
    'kill -TERM "$PPID"',
  ].join('\n');
  const run = runNightlyShell(':', start);
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(143);
  expect(run.stderr).toContain('[nightly] Nightly interrupted exited with code 143');
  expect(run.stderr).toContain('| interrupted-startup-stdout\n| interrupted-startup-stderr');
  const log = fs.readFileSync(path.join(root, 'nightly.log'), 'utf8');
  expect(log).toContain('interrupted-startup-stdout');
  expect(log).toContain('interrupted-startup-stderr');
  const result = JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8'));
  expect(result.suites).toContainEqual(expect.objectContaining({ name: 'Nightly interrupted', status: 'error' }));
});

test('hosted nightly runs both property files with the recorded seed and extended case count', () => {
  const npmFixture = [
    'if [[ "$1 $2" == "run test:unit" ]]; then',
    '  printf "%s\\n" "$PROPERTY_TEST_SEED" "$PROPERTY_TEST_RUNS" "$@" > property-invocation',
    'fi',
  ].join('\n');
  const run = runNightlyShell(':', ':', { hosted: true, npmFixture });

  expect(run.error).toBeUndefined();
  const [seed, runs, ...args] = fs.readFileSync(path.join(root, 'property-invocation'), 'utf8').trim().split(/\r?\n/);
  expect(seed).toBe(String(Number.parseInt(sha.slice(0, 8), 16)));
  expect(runs).toMatch(/^[1-9][0-9]*$/);
  expect(Number(runs)).toBeGreaterThanOrEqual(1000);
  expect(args).toContain('--runTestsByPath');
  expect(args.slice(args.indexOf('--runTestsByPath') + 1)).toEqual([
    'tests/unit/ops/nightly-calendar-properties.test.js',
    'tests/unit/property-contracts.test.js',
  ]);
  const name = 'Calendar properties and production contracts';
  const settingsLine = `[nightly] property settings PROPERTY_TEST_SEED=${seed} PROPERTY_TEST_RUNS=${runs}\n`;
  const log = fs.readFileSync(path.join(root, 'nightly.log'), 'utf8');
  expect(safeLabel(name)).toBe(name);
  expect(log).toContain(settingsLine);
  expect(run.stdout).toContain(settingsLine);
  expect(log).toContain(`[nightly] start ${name}\n`);
  expect(run.stdout).toContain(`[nightly] green ${name}\n`);

  const suite = { name, status: 'red', failed_tests: ['outbox limit normalization rejects non-positive input'] };
  const secondDay = path.join(root, '2026-01-02');
  fs.mkdirSync(secondDay);
  fs.writeFileSync(path.join(daily, 'nightly.log'), `[nightly] red ${name}\n`);
  fs.writeFileSync(path.join(secondDay, 'nightly.log'), `[nightly] red ${name}\n`);
  writeResult(path.join(daily, 'result.json'), { ...opts, sha: 'a'.repeat(40), code: '1', suites: [suite] });
  writeResult(path.join(secondDay, 'result.json'), {
    sha: 'b'.repeat(40), started: '2026-01-02T00:30:00.000Z', finished: '2026-01-02T01:00:00.000Z', code: '1', suites: [suite],
  });
  const firstIssue = issueForDay(daily, day, now);
  const secondIssue = issueForDay(secondDay, '2026-01-02', new Date('2026-01-02T06:00:00.000Z'));
  expect(firstIssue?.body).toContain(name);
  expect(firstIssue?.body).toContain(`[nightly] red ${name}`);
  expect(firstIssue?.signature).toBeTruthy();
  expect(secondIssue?.signature).toBe(firstIssue?.signature);
});

test('hosted nightly rejects a branch dispatch pinned to a different commit before starting suites', () => {
  const run = runNightlyShell(':', ':', { hosted: true, hostedEnv: {
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/ci/nightly', NIGHTLY_DISPATCH_SHA: 'b'.repeat(40),
  } });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('Extended tests off main require a manual dispatch pinned to the branch commit.');
  expect(fs.existsSync(path.join(root, 'result.json'))).toBe(false);
});

test('nightly stack applies the registered public Edge function settings once', () => {
  const repo = path.resolve(__dirname, '../../..');
  const { integrationFunctionConfig } = require('../../../scripts/ci-hosted/integration.cjs');
  execFileSync(process.execPath, ['scripts/ci/nightly-local.cjs', 'prepare', root], { cwd: repo });
  const config = fs.readFileSync(path.join(root, 'supabase', 'config.toml'), 'utf8').replaceAll('\r\n', '\n');
  const configured = config.match(/^\[functions\.[\w-]+\]\nverify_jwt = false$/gm);
  const expected = integrationFunctionConfig().join('\n').match(/^\[functions\.[\w-]+\]\nverify_jwt = false$/gm);
  expect(configured.sort()).toEqual(expected.sort());
});

test('hosted nightly builds the Next apps before browser tests and preserves the other browser lanes', () => {
  const npmFixture = [
    'if [[ "$*" == "run build --workspace @masarx/console --workspace @masarx/portal" ]]; then',
    '  [[ "$SUPABASE_URL" == http://127.0.0.1:54321 && "$NEXT_TELEMETRY_DISABLED" == 1 ]] || exit 20',
    '  touch next-build-ready',
    'fi',
    'case "${PLAYWRIGHT_JSON_OUTPUT_NAME##*/}" in',
    '  console-portal.json)',
    '    [[ -f next-build-ready && "$NIGHTLY_LOCAL_E2E" == 1 && -z "${CI+x}" ]] || exit 21',
    '    [[ "$DEMO_ACCOUNTS_PATH" == "$NIGHTLY_JOB/browser-accounts.json" && -s "$DEMO_ACCOUNTS_PATH" ]] || exit 22',
    '    echo \'{"suites":[{"specs":[{"file":"console-session.spec.ts","line":12,"tests":[' +
      '{"projectName":"console","status":"expected","results":[{"status":"passed"}]}]}]}]}\' > "$PLAYWRIGHT_JSON_OUTPUT_NAME"',
    '    exit 0 ;;',
    '  fieldops.json)',
    '    [[ -d "$FIELDOPS_WEB_EXPORT_DIR" && -z "${FIELDOPS_PWA_SMOKE:-}" ]] || exit 16',
    '    printf "%s\\n" "$FIELDOPS_WEB_EXPORT_DIR" > fieldops-export-used ;;',
    '  fieldops-pwa.json)',
    '    [[ -d "$FIELDOPS_WEB_EXPORT_DIR" && "$FIELDOPS_PWA_SMOKE" == 1 ]] || exit 17',
    '    cat "$NIGHTLY_JOB/browser-install" > pwa-browser-install ;;',
    '  console-v2-backend.json)',
    '    [[ "$E2E_CONSOLE_LIVE" == 1 && "$VITE_USE_SEED" == false ]] || exit 18',
    '    cat "$E2E_CONSOLE_AUTH_MANIFEST" > console-manifest-used ;;',
    '  console-v2-visual.json)',
    '    echo "unexpected visual invocation without specs" >&2',
    '    exit 19 ;;',
    'esac',
    'if [[ -n "$PLAYWRIGHT_JSON_OUTPUT_NAME" ]]; then echo \'{"suites":[]}\' > "$PLAYWRIGHT_JSON_OUTPUT_NAME"; fi',
  ].join('\n');
  const run = runNightlyShell(':', ':', { hosted: true, npmFixture, hostedEnv: {
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/ci/nightly', NIGHTLY_DISPATCH_SHA: sha,
  } });
  expect(run.status).toBe(0);
  const { devices } = require('@playwright/test');
  expect(fs.readFileSync(path.join(root, 'fieldops-export-used'), 'utf8').trim()).toMatch(/\/fieldops-web$/);
  expect(fs.readFileSync(path.join(root, 'pwa-browser-install'), 'utf8').trim().split(' ')).toEqual([
    'install', '--with-deps', devices['iPhone 13'].defaultBrowserType,
  ]);
  expect(fs.readFileSync(path.join(root, 'console-manifest-used'), 'utf8')).toBe('readiness fixture\n');
  expect(run.stdout).toContain('[nightly] skip Console V2 visual (no visual spec files under apps/console-v2/tests/visual; #683)\n');
  const artifact = path.join(root, 'ci-reports', 'nightly-extended');
  expect(fs.readdirSync(artifact).sort()).toEqual(['outcomes.jsonl', 'summary.txt']);
  const summary = fs.readFileSync(path.join(artifact, 'summary.txt'), 'utf8');
  expect(summary).toContain('green Build Console and Portal against disposable Supabase (exit code 0)\n');
  expect(summary).toContain('console console-session.spec.ts:12 passed\n');
  expect(summary).toContain('green FieldOps E2E (exit code 0)\n');
  expect(summary).toContain('green FieldOps PWA (exit code 0)\n');
  expect(summary).toContain('skip Console V2 visual (exit code 0)\n');
  const result = JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8'));
  expect(validResult(result)).toBe(true);
  expect(result.status).toBe('green');
});

test('hosted nightly skips non-spec visual directory contents and runs fail-closed once a visual spec exists', () => {
  const npmFixture = [
    'if [[ "${PLAYWRIGHT_JSON_OUTPUT_NAME##*/}" == "console-v2-visual.json" ]]; then',
    '  echo "visual ran" > visual-ran',
    '  echo \'{"suites":[]}\' > "$PLAYWRIGHT_JSON_OUTPUT_NAME"',
    '  exit 29',
    'fi',
    'if [[ -n "$PLAYWRIGHT_JSON_OUTPUT_NAME" ]]; then echo \'{"suites":[]}\' > "$PLAYWRIGHT_JSON_OUTPUT_NAME"; fi',
  ].join('\n');
  const skipped = runNightlyShell(':', ':', { hosted: true, npmFixture, visualFiles: ['README.md'] });
  expect(skipped.status).toBe(0);
  expect(fs.existsSync(path.join(root, 'visual-ran'))).toBe(false);
  expect(skipped.stdout).toContain('[nightly] skip Console V2 visual (no visual spec files under apps/console-v2/tests/visual; #683)\n');

  fs.rmSync(path.join(root, 'result.json'));
  fs.rmSync(path.join(root, 'nightly.log'));
  fs.rmSync(path.join(root, 'ci-reports'), { recursive: true, force: true });
  const executed = runNightlyShell(':', ':', { hosted: true, npmFixture, visualFiles: ['overview.spec.ts'] });
  expect(executed.status).toBe(1);
  expect(fs.readFileSync(path.join(root, 'visual-ran'), 'utf8')).toBe('visual ran\n');
  expect(fs.readFileSync(path.join(root, 'visual-args'), 'utf8'))
    .toMatch(/^visual-compare --forbid-only --retries=0 --reporter=list,json,\S+\/scripts\/ci\/nightly-browser-reporter\.cjs$/);
  expect(executed.stdout).toContain('[nightly] red Console V2 visual\n');
});

test('hosted nightly records an unexpected setup exit in the result and summary', () => {
  const run = runNightlyShell(':', ':', { hosted: true, reportDirectoryExitCode: 19 });
  expect(run.status).toBe(19);
  const result = JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8'));
  expect(result.suites).toContainEqual(expect.objectContaining({ name: 'Nightly setup', status: 'error' }));
  const summary = fs.readFileSync(path.join(root, 'ci-reports', 'nightly-extended', 'summary.txt'), 'utf8');
  expect(summary).toContain('error Nightly setup (exit code 19)\n');
});

const branchDispatch = {
  GITHUB_REF: 'refs/heads/diagnostics',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  NIGHTLY_DISPATCH_SHA: sha,
};

test.each(['refs/heads/diagnostics', 'refs/heads/MAIN', 'refs/heads/Main'])(
  'hosted nightly starts the extended runner on %s when pinned to the checkout', (ref) => {
    const run = runNightlyShell(':', ':', {
      hosted: true, hostedEnv: { ...branchDispatch, GITHUB_REF: ref }, reportDirectoryExitCode: 19,
    });
    expect(run.status).toBe(19);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8')).sha).toBe(sha);
  },
);

test.each([
  ['missing SHA', { NIGHTLY_DISPATCH_SHA: '' }],
  ['mismatched SHA', { NIGHTLY_DISPATCH_SHA: 'b'.repeat(40) }],
  ['SHA that differs only by case', { NIGHTLY_DISPATCH_SHA: sha.toUpperCase() }],
  ['push event', { GITHUB_EVENT_NAME: 'push' }],
  ['tag ref', { GITHUB_REF: 'refs/tags/diagnostics' }],
  ['unpinned uppercase main', { GITHUB_REF: 'refs/heads/MAIN', NIGHTLY_DISPATCH_SHA: '' }],
  ['non-dispatch mixed-case main', { GITHUB_REF: 'refs/heads/Main', GITHUB_EVENT_NAME: 'schedule' }],
  ['branch prefix that differs only by case', { GITHUB_REF: 'refs/Heads/diagnostics' }],
])('hosted nightly refuses a branch diagnostic with %s before fixture setup', (_case, overrides) => {
  const run = runNightlyShell(':', ':', {
    hosted: true, hostedEnv: { ...branchDispatch, ...overrides },
  });
  expect(run.status).toBe(1);
  expect(run.stderr).toMatch(/^Extended tests /);
  expect(fs.readdirSync(root).some(name => name.startsWith('.nightly-'))).toBe(false);
});

test('hosted nightly reports bounded, redacted output for every failed extended suite', () => {
  const bearer = Buffer.from('synthetic nightly fixture').toString('base64');
  const fixtureValue = ['disposable', 'suite', 'value'].join('-');
  const jwt = ['{"alg":"HS256"}', '{"sub":"synthetic"}', 'synthetic signature']
    .map(value => Buffer.from(value).toString('base64url')).join('.');
  const token = ['ghp', Buffer.from('synthetic token').toString('hex')].join('_');
  const connection = new URL('https://example.invalid/resource');
  connection.username = 'synthetic-user';
  connection.password = 'synthetic-password';
  const npmFixture = [
    'case "$*" in',
    '  "run test:edge-smoke")',
    '    echo earliest-edge-output',
    '    for ((line = 0; line < 30; line++)); do echo edge-progress; done',
    '    echo "Authorization: Bearer ' + bearer + '"',
    '    echo "fixture value $SUPABASE_SERVICE_ROLE_KEY"',
    '    echo "received ' + jwt + '"',
    '    echo "received ' + token + '"',
    '    echo "request ' + connection.href + '"',
    '    echo "::warning::edge fixture failed" >&2',
    '    exit 17 ;;',
    '  "run test:unit "*)',
    '    echo passing-calendar-stdout',
    '    echo passing-calendar-stderr >&2',
    '    exit 0 ;;',
    'esac',
    'if [[ -n "${PLAYWRIGHT_JSON_OUTPUT_NAME:-}" ]]; then',
    '  report=${PLAYWRIGHT_JSON_OUTPUT_NAME##*/}',
    '  echo "browser fixture output for $report" >&2',
    '  case "$report" in',
    '    console-portal.json) exit 0 ;;',
    '    fieldops-pwa.json) echo \'{"suites":[],"stats":{"skipped":1}}\' > "$PLAYWRIGHT_JSON_OUTPUT_NAME"; exit 0 ;;',
    '    console-v2-visual.json) echo "earliest-visual-output' + 'é'.repeat(3000) + '!" ;;',
    '  esac',
    '  echo \'{"suites":[]}\' > "$PLAYWRIGHT_JSON_OUTPUT_NAME"',
    '  exit 23',
    'fi',
  ].join('\n');
  const run = runNightlyShell(':', ':', { hosted: true, npmFixture, fixtureValue, visualFiles: ['dashboard.spec.ts'] });

  expect(run.error).toBeUndefined();
  expect(run.status).toBe(1);
  const artifact = path.join(root, 'ci-reports', 'nightly-extended');
  expect(fs.readdirSync(artifact).sort()).toEqual(['failure-tails.log', 'outcomes.jsonl', 'summary.txt']);
  const summary = fs.readFileSync(path.join(artifact, 'summary.txt'), 'utf8');
  const failureTails = fs.readFileSync(path.join(artifact, 'failure-tails.log'), 'utf8');
  expect(failureTails).toBe(run.stderr);
  const inventory = fs.readFileSync(path.join(artifact, 'outcomes.jsonl'), 'utf8');
  const outcomes = inventory.trim().split('\n').map(line => JSON.parse(line));
  for (const [name, status, code] of [
    ['Edge smoke', 'red', 17],
    ['Console Portal shared and accessibility E2E', 'error', 0],
    ['FieldOps E2E', 'red', 23],
    ['FieldOps mobile web E2E', 'red', 23],
    ['FieldOps PWA', 'red', 0],
    ['Console V2 backend E2E', 'red', 23],
    ['Console V2 visual', 'red', 23],
  ]) {
    expect(run.stdout).toContain(`[nightly] ${status} ${name}\n`);
    expect(summary).toContain(`${status} ${name} (exit code ${code})\n`);
    expect(run.stderr).toContain(`[nightly] ${name} exited with code ${code}\n| `);
    expect(outcomes).toContainEqual({ suite: name, spec: null, test: null,
      phase: status === 'error' ? 'runner' : 'suite', status, exitCode: code });
  }
  const edgeTail = run.stderr.split('[nightly] Edge smoke exited with code 17\n')[1].split('\n[nightly]')[0];
  expect(edgeTail.split('\n').length).toBeLessThanOrEqual(12);
  expect(edgeTail).toContain('| Authorization: [REDACTED]');
  expect(edgeTail).toContain('| fixture value [REDACTED]');
  expect(edgeTail).toContain('| ::warning::edge fixture failed');
  expect(run.stdout + run.stderr).not.toContain(bearer);
  expect(run.stdout + run.stderr).not.toContain(fixtureValue);
  expect(edgeTail).toContain('| received [REDACTED_JWT]');
  expect(edgeTail).toContain('| received [REDACTED_TOKEN]');
  expect(edgeTail).toContain('| request [REDACTED_CONNECTION]');
  for (const secret of [bearer, fixtureValue, jwt, token, connection.username, connection.password]) {
    expect(run.stdout + failureTails + run.stderr + inventory + summary).not.toContain(secret);
  }
  expect(run.stderr).not.toContain('earliest-edge-output');
  expect(run.stderr).not.toContain('earliest-visual-output');
  expect(run.stderr).toContain('| ' + 'é'.repeat(2047) + '!\n');
  expect(run.stdout).toContain('[nightly] green Calendar properties');
  expect(run.stdout + run.stderr).not.toMatch(/passing-calendar-(?:stdout|stderr)/);
  expect(run.stdout + failureTails + summary).not.toMatch(/passing-calendar-(?:stdout|stderr)/);
  expect(inventory + summary).not.toMatch(/passing-calendar-(?:stdout|stderr)|browser fixture output|edge fixture failed/);
  const localLog = fs.readFileSync(path.join(root, 'nightly.log'), 'utf8');
  expect(localLog).toContain('earliest-edge-output');
  expect(localLog).toContain('passing-calendar-stdout\npassing-calendar-stderr');
});

test('nightly reports fresh-checkout failure without publishing credentials or starting suites', () => {
  const secret = Buffer.from('synthetic checkout fixture').toString('base64');
  const run = runNightlyShell(':', ':', { preflightFixture: 'echo "token=' + secret + '"; exit 19' });
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(1);
  expect(run.stdout + run.stderr).not.toContain(secret);
  expect(run.stderr).toContain('[nightly] Fresh public main checkout exited with code 19\n| token=[REDACTED]');
  const result = JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8'));
  expect(result.suites.filter(suite => suite.status !== 'out-of-scope')).toEqual([
    expect.objectContaining({ name: 'Fresh public main checkout', status: 'error' }),
  ]);
});

test('hosted nightly partitions extended suites exactly 1-to-1 across the 2 shards and rejects unknown shards', () => {
  const bad = runNightlyShell(':', ':', { hosted: true, extendedShard: 'unknown' });
  expect(bad.status).toBe(1);
  expect(bad.stderr).toContain('Extended tests received an unknown shard: unknown');
  expect(fs.readdirSync(root).some(name => name.startsWith('.nightly-'))).toBe(false);

  const shardSuites = {};
  const sharedSetup = new Set([
    'Pinned Node version',
    'Nightly suite inventory',
    'Empty known failure baseline',
    'Loopback fixture safety',
    'Available local fixture ports',
    'Locked dependency install',
    'Disposable loopback fixture network',
    'Start local Supabase',
    'Seed synthetic integration fixtures',
    'Seed browser roles',
    'Install locked Chromium',
    'Stop local Supabase',
    'Remove local fixture network',
  ]);
  const browsers = path.join(root, 'browsers');
  fs.mkdirSync(browsers);
  fs.writeFileSync(path.join(browsers, 'chrome'), '');
  const shardNpmFixture = [
    'if [[ -n "$PLAYWRIGHT_JSON_OUTPUT_NAME" ]]; then',
    '  [[ "$*" == *"--forbid-only --retries=0 --reporter=list,json,$PWD/scripts/ci/nightly-browser-reporter.cjs" ]] || exit 24',
    '  [[ -n "$NIGHTLY_BROWSER_SUITE" && "$NIGHTLY_OUTCOMES_FILE" == "$PWD/ci-reports/nightly-extended/outcomes.jsonl" ]] || exit 25',
    'fi',
    'case "$*" in',
    '  "run build --workspace @masarx/console")',
    '    [[ "$SUPABASE_URL" == http://127.0.0.1:54321 && "$NEXT_TELEMETRY_DISABLED" == 1 ]] || exit 20',
    '    touch console-build-ready ;;',
    '  "run build --workspace @masarx/console --workspace @masarx/portal")',
    '    [[ "$SUPABASE_URL" == http://127.0.0.1:54321 && "$NEXT_TELEMETRY_DISABLED" == 1 ]] || exit 21',
    '    touch portal-build-ready ;;',
    'esac',
    'case "${PLAYWRIGHT_JSON_OUTPUT_NAME##*/}" in',
    '  console.json)',
    '    [[ -f console-build-ready && -s "$DEMO_ACCOUNTS_PATH" && "$NIGHTLY_LOCAL_E2E" == 1 && -z "${CI+x}" ]] || exit 22',
    '    echo \'{"suites":[{"specs":[{"file":"console-session.spec.ts","line":12,"tests":[' +
      '{"projectName":"console","status":"expected","results":[{"status":"passed"}]}]}]}]}\' > "$PLAYWRIGHT_JSON_OUTPUT_NAME"',
    '    exit 0 ;;',
    '  portal-a11y-shared.json)',
    '    [[ -f portal-build-ready && -s "$DEMO_ACCOUNTS_PATH" && "$NIGHTLY_LOCAL_E2E" == 1 && -z "${CI+x}" ]] || exit 23',
    '    echo \'{"suites":[{"specs":[{"file":"portal-smoke.spec.ts","line":7,"tests":[' +
      '{"projectName":"portal","status":"expected","results":[{"status":"passed"}]}]}]}]}\' > "$PLAYWRIGHT_JSON_OUTPUT_NAME"',
    '    exit 0 ;;',
    'esac',
    'if [[ -n "${PLAYWRIGHT_JSON_OUTPUT_NAME:-}" ]]; then echo \'{"suites":[]}\' > "$PLAYWRIGHT_JSON_OUTPUT_NAME"; fi',
  ].join('\n');
  const shardSummaries = {};
  for (const shard of ['console', 'portal-fieldops-v2']) {
    fs.rmSync(path.join(root, 'result.json'), { force: true });
    fs.rmSync(path.join(root, 'nightly.log'), { force: true });
    fs.rmSync(path.join(root, 'ci-reports'), { recursive: true, force: true });
    fs.rmSync(path.join(root, 'console-build-ready'), { force: true });
    fs.rmSync(path.join(root, 'portal-build-ready'), { force: true });
    const run = runNightlyShell(':', ':', {
      hosted: true,
      extendedShard: shard,
      hostedEnv: { NIGHTLY_WORKSPACE_CACHED: '1', PLAYWRIGHT_BROWSERS_PATH: browsers },
      npmFixture: shardNpmFixture,
      visualFiles: ['dashboard.spec.ts'],
    });
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(0);
    expect(fs.existsSync(path.join(root, 'tmp', 'demo-accounts.json'))).toBe(false);
    for (const job of fs.readdirSync(root).filter(name => name.startsWith('.nightly-'))) {
      expect(fs.existsSync(path.join(root, job, 'browser-accounts.json'))).toBe(false);
    }
    const result = JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8'));
    shardSuites[shard] = result.suites
      .filter(entry => entry.status !== 'out-of-scope' && !sharedSetup.has(entry.name))
      .map(entry => entry.name);
    const inventory = fs.readFileSync(path.join(root, 'ci-reports', 'nightly-extended', 'outcomes.jsonl'), 'utf8');
    const rows = inventory.trim().split('\n').map(line => JSON.parse(line));
    for (const suite of ['Locked dependency install', 'Install locked Chromium']) {
      expect(rows).toContainEqual({ suite, spec: null, test: null, phase: 'setup', status: 'skip', exitCode: 0 });
    }
    for (const suite of shardSuites[shard]) {
      expect(rows).toContainEqual(expect.objectContaining({ suite, status: 'green', exitCode: 0 }));
    }
    shardSummaries[shard] = fs.readFileSync(path.join(root, 'ci-reports', 'nightly-extended', 'summary.txt'), 'utf8');
  }
  expect(shardSuites.console).toEqual([
    'Build Console against disposable Supabase',
    'Console E2E',
  ]);
  expect(shardSummaries.console).toContain('console console-session.spec.ts:12 passed\n');
  expect(shardSuites['portal-fieldops-v2']).toEqual([
    'Calendar properties and production contracts',
    'Edge smoke',
    'Build Console and Portal against disposable Supabase',
    'Portal shared and accessibility E2E',
    'FieldOps mobile web E2E',
    'Build local FieldOps web export',
    'FieldOps E2E',
    'Install locked WebKit for FieldOps PWA',
    'FieldOps PWA',
    'Seed Console V2 live-readiness fixture',
    'Console V2 backend E2E',
    'Console V2 visual',
  ]);
  expect(shardSummaries['portal-fieldops-v2']).toContain('portal portal-smoke.spec.ts:7 passed\n');
  const allSharded = Object.values(shardSuites).flat();
  expect(new Set(allSharded).size).toBe(allSharded.length);
});

function runNightlyShell(signal, supabase = 'exit 1', {
  validateDatabase = false, hosted = false, extendedShard = '', hostedEnv = {}, npmFixture = ':', fixtureValue = '', preflightFixture = ':', reportDirectoryExitCode = 0, visualFiles = [],
} = {}) {
  const bash = process.platform === 'win32'
    ? path.resolve(execFileSync('where.exe', ['git'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0],
      '../../bin/bash.exe')
    : 'bash';
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  for (const visualFile of visualFiles) {
    const visualPath = path.join(root, 'apps', 'console-v2', 'tests', 'visual', visualFile);
    fs.mkdirSync(path.dirname(visualPath), { recursive: true });
    fs.writeFileSync(visualPath, '// synthetic visual fixture\n');
  }
  const functions = path.join(root, 'supabase', 'functions');
  const shared = path.join(functions, '_shared');
  fs.mkdirSync(shared, { recursive: true });
  fs.mkdirSync(path.join(functions, 'example'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'mod.mjs'), 'export {};\n');
  for (const file of ['config/ci/nightly-out-of-scope.json', 'config/ci/nightly-target.json', 'scripts/ci/nightly-full.sh',
    'scripts/ci/nightly-suites.sh', 'scripts/ci/nightly-result.cjs', 'scripts/ci-hosted/diagnostics.cjs',
    'scripts/edge/sync-shared.js']) {
    const destination = path.join(root, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.resolve(__dirname, '../../..', file), destination);
  }
  const edgeFixture = path.join(root, 'scripts/edge/prepare-frozen-lock-fixture.sh');
  fs.mkdirSync(path.dirname(edgeFixture), { recursive: true });
  fs.writeFileSync(edgeFixture, [
    'set -eu',
    'touch "$RUNNER_TEMP/edge-lock-esbuild.tgz"',
    'printf "EDGE_LOCK_ESBUILD_ARCHIVE=%s/edge-lock-esbuild.tgz\\n" "$RUNNER_TEMP" >> "$GITHUB_ENV"',
    '',
  ].join('\n'));
  const command = (name, source) => {
    fs.writeFileSync(path.join(root, 'bin', name), '#!/usr/bin/env bash\n' + source + '\n', { mode: 0o700 });
  };
  if (reportDirectoryExitCode) {
    command('mkdir', 'if [[ "$*" == "-p ci-reports" ]]; then exit ' + reportDirectoryExitCode + '; fi\n' +
      'command -p mkdir "$@"');
  }
  command('git', 'case "$*" in\n  "rev-parse --show-toplevel") pwd ;;\n  "rev-parse HEAD") echo ' + sha + ' ;;\nesac');
  const realNode = JSON.stringify(process.execPath.replaceAll('\\', '/'));
  const playwright = path.join(root, 'node_modules', '@playwright', 'test');
  fs.mkdirSync(playwright, { recursive: true });
  fs.writeFileSync(path.join(playwright, 'cli.js'),
    'require("node:fs").writeFileSync(process.env.NIGHTLY_JOB + "/browser-install", process.argv.slice(2).join(" "));');
  const validator = require.resolve('../../../scripts/ci-hosted/database-result.cjs');
  if (validateDatabase) {
    const { rollbackChecks } = require('../../../scripts/ci-hosted/rollback.cjs');
    fs.writeFileSync(path.join(root, 'config/ci/pgtap-accepted-failures.json'), '[]');
    fs.mkdirSync(path.join(root, 'supabase/tests/pgtap'), { recursive: true });
    fs.writeFileSync(path.join(root, 'scripts/ci-hosted/database-result.cjs'), `module.exports = require(${JSON.stringify(validator)});`);
    // Stand in for the database only. The shell supplies all provenance and moves the reports.
    fs.writeFileSync(path.join(root, 'scripts/ci-hosted/backend.cjs'), `
      const fs = require('node:fs');
      const { PGTAP_SHARD: shard, GITHUB_SHA: sha, GATE_PROVENANCE } = process.env;
      const report = { sha, provenance: JSON.parse(GATE_PROVENANCE), ok: true, migrations: 1, migrationFailed: 0, migrationNotRun: 0 };
      if (shard) {
        const file = shard.split('/')[0] + '.sql';
        fs.writeFileSync('supabase/tests/pgtap/' + file, '');
        const files = [{ file, status: 'passed', source: 'file-wall', start: 10, end: 20, durationMs: 10 }];
        fs.writeFileSync('ci-reports/pgtap-files.json', JSON.stringify(files));
        Object.assign(report, { shard, files, selected: [file], notRun: [], run: 1, passed: 1, failed: 0 });
      } else {
        const stages = ${JSON.stringify(rollbackChecks)}.map(name => ({ name, status: 'passed' }));
        Object.assign(report, { migrationTotal: 1, lint: { ok: true }, stages });
      }
      fs.writeFileSync(shard ? 'ci-reports/pgtap.json' : 'ci-reports/backend.json', JSON.stringify(report));
    `);
  }
  command('node', [
    'case "$*" in',
    '  "scripts/ci/nightly-result.cjs record "*)',
    '    if [[ "$NIGHTLY_HOSTED_EXTENDED" == 1 ]]; then exec ' + realNode + ' "$@"; fi',
    '    printf \'{"name":"%s","status":"%s","failed_tests":[],"skipped":0}\\n\' "$4" "$5" >> "$3"; echo "$5" ;;',
    '  "scripts/ci/nightly-result.cjs "*|"-p new Date().toISOString()") exec ' + realNode + ' "$@" ;;',
    '  *"@playwright/test/cli"*) exec ' + realNode + ' "$@" ;;',
    // The containerized visual wrapper: record its arguments and hand them to the npm fixture.
    '  "scripts/ci-hosted/tasks.cjs visual-compare "*) printf "%s" "${*:2}" > visual-args; shift 2; exec npm run test:visual -- "$@" ;;',
    '  "scripts/ci/nightly-local.cjs fresh-main "*) ' + preflightFixture + ' ;;',
    '  "scripts/ci/nightly-local.cjs browser-accounts "*) echo "browser fixture" > "$3" ;;',
    '  "scripts/ci/nightly-local.cjs console-readiness "*) echo "readiness fixture" > "$3" ;;',
    '  "scripts/ci/nightly-local.cjs env") echo SUPABASE_URL=http://127.0.0.1:54321; ' +
      'echo ' + JSON.stringify('SUPABASE_SERVICE_ROLE_KEY=' + fixtureValue) + ' ;;',
    ...(validateDatabase ? [
      '  "-p new URL("*|"- database-"*|"- ci-gate"*) exec ' + realNode + ' "$@" ;;',
      '  "-p require("*|"scripts/ci-hosted/backend.cjs") exec ' + realNode + ' "$@" ;;',
      '  "scripts/ci-hosted/database-result.cjs") exec ' + realNode + ' ' + JSON.stringify(validator.replaceAll('\\', '/')) + ' ;;',
    ] : []),
    '  "-p require("*) echo 2 ;;',
    '  "scripts/ci-hosted/backend.cjs")',
    '    if [ -n "$PGTAP_SHARD" ]; then echo "[]" > ci-reports/pgtap-files.json',
    '    else echo "{}" > ci-reports/backend.json; fi ;;',
    '  "scripts/ci-hosted/jest.cjs unit") [ ! -f "$EDGE_LOCK_ESBUILD_ARCHIVE" ] || exit 7 ;;',
    'esac',
  ].join('\n'));
  command('npm', '[ -z "${NIGHTLY_PRIVATE_FIXTURE+x}" ] && [ "$HOME" = "$NIGHTLY_JOB/home" ] || exit 1\n' +
    npmFixture + '\n' +
    'case "$*" in\n' +
    '  "run edge:sync-shared") exec ' + realNode + ' scripts/edge/sync-shared.js ;;\n' +
    '  *"expo export --platform web --output-dir "*) mkdir -p -- "${@: -1}" ;;\n' +
    '  *test:ui:fieldops*) ' + signal + ' ;;\n' +
    '  *"playwright.landing.config.cjs --forbid-only --retries=0") [ "$PLAYWRIGHT_JSON_OUTPUT_NAME" = "$PWD/ci-reports/landing.json" ] || exit 2 ;;\n' +
    '  *playwright.landing.config.cjs*) exit 2 ;;\n' +
    'esac\nexit 0');
  command('docker', 'case "$1" in info) echo name=rootless ;; esac');
  command('setsid', 'exit 0');
  command('supabase', supabase);
  const env = { ...process.env, NIGHTLY_PRIVATE_FIXTURE: 'discarded' };
  if (hosted) Object.assign(env, {
    GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted',
    GITHUB_REF: 'refs/heads/main', GITHUB_SHA: sha,
  }, hostedEnv);
  const extendedArg = extendedShard ? `--hosted-extended=${extendedShard}` : '--hosted-extended';
  const invocation = hosted ? `bash -O nocasematch scripts/ci/nightly-full.sh ${extendedArg}`
    : 'bash scripts/ci/nightly-full.sh';
  return spawnSync(bash, ['-c', 'export PATH="$PWD/bin:$PATH"; ' + invocation], {
    cwd: root, encoding: 'utf8', timeout: 20000, windowsHide: true,
    env,
  });
}
