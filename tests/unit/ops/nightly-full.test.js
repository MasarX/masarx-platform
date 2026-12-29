'use strict';
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cli, issueForDay, publish, safeLabel, screenIssue } = require('../../../scripts/ci/nightly-report.cjs');
const { configuredExclusions, failedTests, failureReasons, readSuiteReport, validResult, writeResult } = require('../../../scripts/ci/nightly-result.cjs');
const { checkInventory, coverageGaps } = require('../../../scripts/ci/nightly-coverage.cjs');
const { assertPublishedPorts, assertFreshMain, stackEnvironment } = require('../../../scripts/ci/nightly-local.cjs');
const NightlyBrowserReporter = require('../../../scripts/ci/nightly-browser-reporter.cjs');
const {
  day, exclusion, failedSuite, finished, greenSuite, now, opts, runNightlyShell: runShell, sha, started,
} = require('./nightly-full.fixture');

let root;
let daily;
const runNightlyShell = (signal, supabase, options) => runShell(root, signal, supabase, options);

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

test.each([
  ['40P01', 'green', ['start', 'stop', 'start']],
  ['42P01', 'error', ['start']],
])('nightly rebuilds the local stack once after SQLSTATE %s only when it is a deadlock', (code, status, calls) => {
  const run = runNightlyShell(':', [
    'for argument in "$@"; do case "$argument" in start|stop) echo "$argument" >> supabase-calls; break ;; esac; done',
    '[[ " $* " != *" start "* || $(grep -c start supabase-calls) != 1 ]] && exit 0',
    `echo "ERROR: synthetic (SQLSTATE ${code})" >&2`,
    'exit 1',
  ].join('\n'));
  expect(run.error).toBeUndefined();
  expect(run.stdout).toContain(`[nightly] ${status} Start local Supabase`);
  const made = fs.readFileSync(path.join(root, 'supabase-calls'), 'utf8').trim().split('\n');
  expect(made.slice(0, calls.length)).toEqual(calls);
  expect(made.filter(call => call === 'start')).toHaveLength(calls.filter(call => call === 'start').length);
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

test('nightly stack applies the registered public Edge function settings once', () => {
  const repo = path.resolve(__dirname, '../../..');
  const { integrationFunctionConfig } = require('../../../scripts/ci-hosted/integration.cjs');
  execFileSync(process.execPath, ['scripts/ci/nightly-local.cjs', 'prepare', root], { cwd: repo });
  const config = fs.readFileSync(path.join(root, 'supabase', 'config.toml'), 'utf8').replaceAll('\r\n', '\n');
  const configured = config.match(/^\[functions\.[\w-]+\]\nverify_jwt = false$/gm);
  const expected = integrationFunctionConfig().join('\n').match(/^\[functions\.[\w-]+\]\nverify_jwt = false$/gm);
  expect(configured.sort()).toEqual(expected.sort());
  expect(config).toContain('PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS = "env(PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS)"');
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
