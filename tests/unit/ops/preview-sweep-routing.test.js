const { readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve } = require('node:path');
const { parse } = require('yaml');
const { select } = require('../../../scripts/ci-hosted/changes.cjs');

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
    .toBe("${{ !cancelled() && env.UI_REQUESTED == 'true' && steps.install.outcome == 'success' && env.FULL_CI == 'true' }}");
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
