const { execFileSync } = require('node:child_process');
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
      expect(config.testMatch).toEqual(['**/portal-tracking-flow.spec.ts']);
      expect(config.projects).toHaveLength(4);
    });
    loadSweepConfig(event, {
      SWEEP_CONSOLE_LABEL_PRINT: '1',
      SUPABASE_URL: backendUrl,
      SUPABASE_ANON_KEY: 'listing-only',
    }, load => {
      const config = load();
      expect(config.testDir).toBe(resolve(__dirname, '../../../tests/e2e'));
      expect(config.testMatch).toEqual(/(^|[\\\/])operator-(label-print|shipments-one-search)\.spec\.ts$/);
      expect(config.retries).toBe(0);
      expect(config.projects.map(project => project.name)).toEqual([
        'desktop-light', 'desktop-dark', 'phone-light', 'phone-dark',
      ]);
      expect(config.webServer).toHaveLength(2);
      expect(config.webServer[1]).toMatchObject({
        command: 'npm run start --workspace @masarx/console -- --hostname ' + loopback,
        env: { NEXT_PUBLIC_SUPABASE_URL: backendUrl, NEXT_PUBLIC_AUTH_METHODS: 'password' },
      });
      expect(process.env.E2E_EXPECTED_AUTH_ORIGIN).toBe(backendUrl);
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
    .toBe("${{ !cancelled() && steps.self_gate.outputs.ui != 'false' && steps.install.outcome == 'success' && env.FULL_CI == 'true' }}");
  expect(steps.find(step => step.id === 'preview-sweep').if)
    .toBe("${{ !cancelled() && matrix.shard == 2 && steps.chromium.outcome == 'success' }}");
});

function parseSedArgs(run) {
  const commands = [...run.matchAll(/^[ \t]*sed(?=[ \t\\]|$)/gm)];
  if (commands.length !== 1) {
    throw new Error('Expected one sed command in the preview sweep step');
  }

  const [command] = commands;
  const argsSource = run.slice(command.index + command[0].length);
  // A shell line continuation disappears, so a separator still needs a space or tab.
  const whitespace = String.raw`(?:[ \t]|\\\n)*`;
  const separator = String.raw`(?:\\\n)*[ \t]${whitespace}`;
  const expression = String.raw`(-e)${separator}'([^'\n]*)'`;
  const argsPattern = new RegExp(
    String.raw`^${separator}(-u)${separator}(-nE)((?:${separator}${expression})+)${whitespace}(?=\n|$)`,
  );
  const args = argsSource.match(argsPattern);
  if (!args) {
    throw new Error('Expected sed -u -nE with only single-quoted -e arguments in the preview sweep step');
  }

  const [, unbuffered, quietExtendedRegex, expressions] = args;
  const expressionArgs = [...expressions.matchAll(new RegExp(expression, 'g'))]
    .flatMap(([, flag, script]) => [flag, script]);
  return [unbuffered, quietExtendedRegex, ...expressionArgs];
}

function previewSweepSedArgs() {
  const { jobs } = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/public-ci.yml'), 'utf8'));
  const { run } = jobs.ui.steps.find(step => step.id === 'preview-sweep');
  return parseSedArgs(run);
}

function filterPreviewLog(args, lines) {
  return execFileSync('sed', args, {
    encoding: 'utf8',
    input: lines.join('\n') + '\n',
    shell: false,
  });
}

test('admits only fixed cell keys and numeric geometry in the preview workflow log', () => {
  const line = 'SWEEP-GEOM console-v2 ar dark phone empty 390 844 -42.125 100.000 960.000 60.000 0.406250000';
  const accepted = [line, line.replace('0.406250000', '1.000000000')];
  const lines = [
    ...accepted,
    line + ' extra',
    line.replace('console-v2', 'custom'),
    line.replace('390', 'https://example.com'),
    line.replace('0.406250000', '1.100000000'),
  ];
  expect(filterPreviewLog(previewSweepSedArgs(), lines)).toEqual(accepted.join('\n') + '\n');
});

test('admits only fixed checkpoints and failure stages in the preview workflow log', () => {
  const checkpoint = 'SWEEP portal en light desktop complete';
  const failure = 'SWEEP-FAIL console ar dark phone loading marker-in-view';
  const lines = [
    checkpoint,
    checkpoint.replace('complete', 'unexpected-stage'),
    failure,
    failure.replace('marker-in-view', 'unexpected-stage'),
  ];
  expect(filterPreviewLog(previewSweepSedArgs(), lines)).toEqual(`${checkpoint}\n${failure}\n`);
});

test('keeps marker failure reasons while dropping DOM details and call logs', () => {
  const args = previewSweepSedArgs();
  const pageText = 'SWEEP-ERROR Unexpected <p>Synthetic recipient</p>';
  const messages = [
    'expect(locator).toBeVisible() failed',
    'Error: strict mode violation: getByTestId("portal-resource-error") resolved to 2 elements:',
    '    1) <p>Synthetic recipient</p>',
    'Timeout:  15000ms',
    '  - Target page, context or browser has been closed',
    '  - waiting for getByText("Synthetic recipient")',
    'Received: <element(s) not found>',
    'Received: hidden',
  ];
  const lines = [...messages.map(message => 'SWEEP-ERROR ' + message), pageText];
  const expected = [
    'SWEEP-ERROR expect(locator).toBeVisible() failed',
    'SWEEP-ERROR strict mode violation: resolved to 2 elements',
    'SWEEP-ERROR Timeout:  15000ms',
    'SWEEP-ERROR Target page, context or browser has been closed',
  ].join('\n') + '\n';
  expect(filterPreviewLog(args, lines)).toEqual(expected);

  const broadOutput = filterPreviewLog([...args, '-e', '/^SWEEP-ERROR .*/p'], lines);
  expect(broadOutput.split('\n')).toContain(pageText);
  expect(broadOutput).not.toEqual(expected);
});
