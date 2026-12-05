const { readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve } = require('node:path');
const { parse } = require('yaml');
const { select } = require('../../../scripts/ci-hosted/changes.cjs');
const { loopback, origin, ports } = require('../../../scripts/ci-hosted/preview-sweep-fixture.cjs');

const backendUrl = origin(ports.fixture);
const portalDetailEnv = {
  SWEEP_PORTAL_DETAIL: '1',
  SWEEP_LOCALE: 'ar',
  SUPABASE_URL: backendUrl,
  SUPABASE_ANON_KEY: 'fixture',
};

jest.mock('@playwright/test', () => ({ defineConfig: config => config }));

function loadSweepConfig(event, overrides, check) {
  const env = jest.replaceProperty(process, 'env', {
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: event,
    RUNNER_ENVIRONMENT: 'github-hosted',
    RUNNER_TEMP: tmpdir(),
    SWEEP_LOCALE: 'en',
    ...overrides,
  });
  try {
    jest.isolateModules(() => check(() => require('../../../scripts/ci-hosted/preview-sweep.config.cjs')));
  } finally {
    env.restore();
  }
}

test.each(['merge_group', 'push', 'schedule', 'workflow_dispatch'])(
  'loads all preview modes for %s without a pull request payload',
  event => {
    loadSweepConfig(event, { SWEEP_LOCALE: 'ar' }, load => {
      expect(load().testDir).toBe(resolve(__dirname, '../../../tests/preview-sweep'));
    });
    loadSweepConfig(event, { SWEEP_CONSOLE_JOURNEYS: '1' }, load => {
      expect(load().testDir).toBe(resolve(__dirname, '../../../tests/e2e'));
    });
    loadSweepConfig(event, {
      SWEEP_PORTAL_JOURNEYS: '1',
      SUPABASE_URL: 'http://127.0.0.1:54321',
      SUPABASE_ANON_KEY: 'listing-only',
    }, load => {
      const config = load();
      expect(config.testDir).toBe(resolve(__dirname, '../../../tests/e2e'));
      expect(config.testMatch).toBe('**/portal-tracking-flow.spec.ts');
      expect(config.projects).toHaveLength(4);
    });
  },
);

test.each([
  { GITHUB_ACTIONS: 'false' },
  { GITHUB_EVENT_NAME: 'pull_request' },
  { GITHUB_EVENT_NAME: 'pull_request', SWEEP_PORTAL_JOURNEYS: '1' },
  { RUNNER_ENVIRONMENT: 'local' },
  { RUNNER_TEMP: '' },
  { SWEEP_LOCALE: '' },
])('rejects a preview job with invalid context %j', overrides => {
  loadSweepConfig('merge_group', overrides, load => {
    expect(load).toThrow('Preview sweep requires a GitHub-hosted full CI job');
  });
});

test('loads the Arabic shipment detail mode with the disposable backend', () => {
  loadSweepConfig('merge_group', portalDetailEnv, load => {
    const { testDir, testMatch, webServer } = load();
    expect(testDir).toBe(resolve(__dirname, '../../../tests/e2e'));
    expect(testMatch.test('tests/e2e/sender-shipment-detail.spec.ts')).toBe(true);
    expect(testMatch.test('tests/e2e/other-sender-shipment-detail.spec.ts')).toBe(false);
    expect(process.env.E2E_SWEEP_CREDENTIALS_FILE)
      .toBe(resolve(tmpdir(), 'disposable-backend/portal-shipment-detail.json'));
    expect(webServer).toHaveLength(2);
    expect(webServer[1].env).toMatchObject({
      NEXT_PUBLIC_LOCALE: 'ar',
      NEXT_PUBLIC_SUPABASE_URL: portalDetailEnv.SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: portalDetailEnv.SUPABASE_ANON_KEY,
    });
  });
});

test.each([
  ['a non-loopback backend', { SUPABASE_URL: backendUrl.replace(loopback, [192, 0, 2, 1].join('.')) }],
  ['a non-HTTP backend', { SUPABASE_URL: backendUrl.replace('http:', 'https:') }],
  ['a backend without a port', { SUPABASE_URL: backendUrl.replace(/:\d+$/, '') }],
  ['a path-bearing backend URL', { SUPABASE_URL: backendUrl + '/storage' }],
  ['a backend URL with a query', { SUPABASE_URL: backendUrl + '?source=fixture' }],
  ['a missing key', { SUPABASE_ANON_KEY: undefined }],
  ['a non-Arabic locale', { SWEEP_LOCALE: 'en' }],
])('refuses shipment detail mode with %s', (_reason, overrides) => {
  loadSweepConfig('merge_group', { ...portalDetailEnv, ...overrides }, load => {
    expect(load).toThrow('Shipment detail requires the Arabic disposable backend');
  });
});

test('refuses shipment detail and Console journeys together', () => {
  loadSweepConfig('merge_group', { ...portalDetailEnv, SWEEP_CONSOLE_JOURNEYS: '1' }, load => {
    expect(load).toThrow('Preview sweep modes are mutually exclusive');
  });
});

test('keeps UI unit checks selected by preview inputs', () => {
  for (const file of [
    'apps/console/app/page.tsx',
    'apps/console-v2/src/App.tsx',
    'apps/portal/app/page.tsx',
    'apps/shared/app-layout.tsx',
    'packages/ui/src/theme.tsx',
    'config/dev/sweep-roles.json',
    'tests/preview-sweep/signed-in.spec.cjs',
    'scripts/ci-hosted/preview-sweep.config.cjs',
  ]) {
    expect(select([file]).ui).toBe(true);
  }
});

test('selects only the UI job for changes under tests/preview-sweep/', () => {
  const affected = select(['tests/preview-sweep/additional-capture.spec.cjs']);
  expect(Object.keys(affected).filter(job => affected[job])).toEqual(['ui']);
});

test('requires full CI and an installed workspace for preview capture', () => {
  const { jobs } = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/public-ci.yml'), 'utf8'));
  const { env, steps } = jobs.ui;
  expect(env.FULL_CI).toBe(jobs['ci-gate'].env.DATABASE_REQUESTED);
  expect(steps.find(step => step.id === 'chromium').if)
    .toBe("${{ !cancelled() && matrix.shard == 2 && env.UI_REQUESTED == 'true' && steps.install.outcome == 'success' && env.FULL_CI == 'true' }}");
  expect(steps.find(step => step.id === 'preview-sweep').if)
    .toBe("${{ !cancelled() && steps.chromium.outcome == 'success' }}");
});

test('admits only fixed cell keys and numeric geometry in the preview workflow log', () => {
  const workflow = readFileSync(resolve(__dirname, '../../../.github/workflows/public-ci.yml'), 'utf8');
  const [, pattern] = workflow.match(/-e '\/(\^SWEEP-GEOM .+\$)\/p'/);
  const filter = new RegExp(pattern);
  const line = 'SWEEP-GEOM console-v2 ar dark phone empty 390 844 -42.125 100.000 960.000 60.000 0.406250000';
  expect(line).toMatch(filter);
  expect(line.replace('0.406250000', '1.000000000')).toMatch(filter);
  for (const rejected of [
    line + ' extra',
    line.replace('console-v2', 'custom'),
    line.replace('390', 'https://example.com'),
    line.replace('0.406250000', '1.100000000'),
  ]) expect(rejected).not.toMatch(filter);
});

test('keeps marker failure reasons while dropping DOM details and call logs', () => {
  const workflow = readFileSync(resolve(__dirname, '../../../.github/workflows/public-ci.yml'), 'utf8');
  const rules = [...workflow.matchAll(/-e 's\/(\^SWEEP-ERROR [^/]+)\/([^/]+)\/p'/g)];
  const messages = [
    'expect(locator).toBeVisible() failed',
    'Error: strict mode violation: getByTestId("portal-resource-error") resolved to 2 elements:',
    '    1) <p>Synthetic recipient</p>',
    'Timeout:  15000ms',
    '  - Target page, context or browser has been closed',
    '  - waiting for getByText("Synthetic recipient")',
    'Received: <element(s) not found>',
  ];
  const output = messages.flatMap(message => rules.flatMap(([, pattern, replacement]) => {
    const match = new RegExp(pattern).exec('SWEEP-ERROR ' + message);
    return match ? [replacement.replace(/\\([0-9])/g, (_, group) => match[Number(group)])] : [];
  }));
  expect(output).toEqual([
    'SWEEP-ERROR expect(locator).toBeVisible() failed',
    'SWEEP-ERROR strict mode violation: resolved to 2 elements',
    'SWEEP-ERROR Timeout:  15000ms',
    'SWEEP-ERROR Target page, context or browser has been closed',
  ]);
});
