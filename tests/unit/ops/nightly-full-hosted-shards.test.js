'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runNightlyShell } = require('./nightly-full.fixture');

let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-suite-test-'));
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('hosted nightly skips non-spec visual directory contents and runs fail-closed once a visual spec exists', () => {
  const npmFixture = [
    'if [[ "${PLAYWRIGHT_JSON_OUTPUT_NAME##*/}" == "console-v2-visual.json" ]]; then',
    '  echo "visual ran" > visual-ran',
    '  echo \'{"suites":[]}\' > "$PLAYWRIGHT_JSON_OUTPUT_NAME"',
    '  exit 29',
    'fi',
    'if [[ -n "$PLAYWRIGHT_JSON_OUTPUT_NAME" ]]; then echo \'{"suites":[]}\' > "$PLAYWRIGHT_JSON_OUTPUT_NAME"; fi',
  ].join('\n');
  const skipped = runNightlyShell(root, ':', ':', { hosted: true, npmFixture, visualFiles: ['README.md'] });
  expect(skipped.status).toBe(0);
  expect(fs.existsSync(path.join(root, 'visual-ran'))).toBe(false);
  expect(skipped.stdout).toContain('[nightly] skip Console V2 visual (no visual spec files under apps/console-v2/tests/visual; #683)\n');

  fs.rmSync(path.join(root, 'result.json'));
  fs.rmSync(path.join(root, 'nightly.log'));
  fs.rmSync(path.join(root, 'ci-reports'), { recursive: true, force: true });
  const executed = runNightlyShell(root, ':', ':', { hosted: true, npmFixture, visualFiles: ['overview.spec.ts'] });
  expect(executed.status).toBe(1);
  expect(fs.readFileSync(path.join(root, 'visual-ran'), 'utf8')).toBe('visual ran\n');
  expect(fs.readFileSync(path.join(root, 'visual-args'), 'utf8'))
    .toMatch(/^visual-compare --forbid-only --retries=0 --reporter=list,json,\S+\/scripts\/ci\/nightly-browser-reporter\.cjs$/);
  expect(executed.stdout).toContain('[nightly] red Console V2 visual\n');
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
  const run = runNightlyShell(root, ':', ':', { hosted: true, npmFixture, fixtureValue, visualFiles: ['dashboard.spec.ts'] });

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

test('hosted nightly partitions extended suites exactly 1-to-1 across the 2 shards and rejects unknown shards', () => {
  const bad = runNightlyShell(root, ':', ':', { hosted: true, extendedShard: 'unknown' });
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
    const run = runNightlyShell(root, ':', ':', {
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
    'Verify Console V2 exception event',
    'Console V2 visual',
  ]);
  expect(shardSummaries['portal-fieldops-v2']).toContain('portal portal-smoke.spec.ts:7 passed\n');
  const allSharded = Object.values(shardSuites).flat();
  expect(new Set(allSharded).size).toBe(allSharded.length);
});
