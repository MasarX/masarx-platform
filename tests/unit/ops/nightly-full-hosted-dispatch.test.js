'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { issueForDay, safeLabel } = require('../../../scripts/ci/nightly-report.cjs');
const { validResult, writeResult } = require('../../../scripts/ci/nightly-result.cjs');
const { day, now, opts, runNightlyShell, sha } = require('./nightly-full.fixture');

let root;
let daily;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-suite-test-'));
  daily = path.join(root, day);
  fs.mkdirSync(daily);
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('hosted nightly runs both property files with the recorded seed and extended case count', () => {
  const npmFixture = [
    'if [[ "$1 $2" == "run test:unit" ]]; then',
    '  printf "%s\\n" "$PROPERTY_TEST_SEED" "$PROPERTY_TEST_RUNS" "$@" > property-invocation',
    'fi',
  ].join('\n');
  const run = runNightlyShell(root, ':', ':', { hosted: true, npmFixture });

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
  const run = runNightlyShell(root, ':', ':', { hosted: true, hostedEnv: {
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/ci/nightly', NIGHTLY_DISPATCH_SHA: 'b'.repeat(40),
  } });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('Extended tests off main require a manual dispatch pinned to the branch commit.');
  expect(fs.existsSync(path.join(root, 'result.json'))).toBe(false);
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
    '    [[ -z "${DATABASE_URL+x}${DATABASE_URL_DIRECT+x}${SUPABASE_SERVICE_ROLE_KEY+x}${WEBHOOK_DB_JWT+x}" ]] || exit 18',
    '    cat "$E2E_CONSOLE_AUTH_MANIFEST" > console-manifest-used ;;',
    '  console-v2-visual.json)',
    '    echo "unexpected visual invocation without specs" >&2',
    '    exit 19 ;;',
    'esac',
    'if [[ -n "$PLAYWRIGHT_JSON_OUTPUT_NAME" ]]; then echo \'{"suites":[]}\' > "$PLAYWRIGHT_JSON_OUTPUT_NAME"; fi',
  ].join('\n');
  const run = runNightlyShell(root, ':', ':', { hosted: true, npmFixture, hostedEnv: {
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

test('hosted nightly records an unexpected setup exit in the result and summary', () => {
  const run = runNightlyShell(root, ':', ':', { hosted: true, reportDirectoryExitCode: 19 });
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
    const run = runNightlyShell(root, ':', ':', {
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
  const run = runNightlyShell(root, ':', ':', {
    hosted: true, hostedEnv: { ...branchDispatch, ...overrides },
  });
  expect(run.status).toBe(1);
  expect(run.stderr).toMatch(/^Extended tests /);
  expect(fs.readdirSync(root).some(name => name.startsWith('.nightly-'))).toBe(false);
});
