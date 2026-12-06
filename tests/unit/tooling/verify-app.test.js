const { spawnSync } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { resolvePlan, run } = require('../../../scripts/tests/verify-app');

const root = resolve(__dirname, '../../..');
const sweepConfig = 'scripts/ci-hosted/preview-sweep.config.cjs';

test.each([
  ['console-v2', 'scripts/ci-hosted/playwright.console-seed.config.cjs', ['apps/console-v2/tests/e2e/console.e2e.spec.ts']],
  ['console', sweepConfig, ['tests/e2e/console-signed-in-coverage.spec.ts', 'tests/e2e/console-pickup-batch2.spec.ts']],
  ['portal', sweepConfig, ['tests/e2e/portal-signed-in-coverage.spec.ts']],
  ['landing', 'scripts/ci-hosted/playwright.landing.config.cjs', ['tests/landing-e2e/landing-tenant-signup.spec.ts']],
  ['fieldops', 'playwright.fieldops.config.ts', ['tests/fieldops-e2e/fieldops-driver-smoke.spec.ts']],
])('%s selects an existing runner and journey', (app, config, specs) => {
  const plan = resolvePlan(['--app', app]);
  expect(plan.config).toBe(config);
  const source = readFileSync(join(root, config), 'utf8');
  for (const spec of specs) expect(existsSync(join(root, spec))).toBe(true);

  if (config === sweepConfig) {
    const signedIn = require('../../../scripts/ci-hosted/signed-in-journeys.cjs');
    expect(plan.childEnv.SWEEP_CONSOLE_JOURNEYS).toBe('1');
    expect(source).toContain('consoleJourneys && { testMatch, projects }');
    expect(signedIn.projects.map(project => project.name)).toEqual([
      'desktop-light', 'desktop-dark', 'phone-light', 'phone-dark',
    ]);
    expect(plan.sweepSpecs.map(spec => `tests/e2e/${spec}`)).toEqual(specs);
  }
  if (app === 'landing') expect(source).toContain("projects: [{ name: 'landing' }]");
  if (app === 'fieldops') {
    expect(plan.childEnv.FIELDOPS_HOSTED_JOURNEY).toBe('1');
    expect(source).toContain('hostedJourney ? hostedJourneyConfig()');
    expect(source).toContain('name: "auth"');
    expect(source).toContain('testMatch: "**/fieldops-driver-smoke.spec.ts"');
  }
});

test.each([
  [[], 'Choose a valid app'],
  [['--app'], '--app requires a value'],
  [['--app', 'unknown'], 'Choose a valid app'],
  [['--app', 'constructor'], 'Choose a valid app'],
])('invalid app arguments %j exit with a usage error', (args, message) => {
  const result = spawnSync(process.execPath, ['scripts/tests/verify-app.js', ...args], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(message);
  expect(result.stderr).toContain('console-v2|console|portal|landing|fieldops');
});

test('uses a single deterministic report path and overrides an inherited reporter destination', () => {
  const env = { PLAYWRIGHT_JSON_OUTPUT_FILE: 'old.json' };
  const args = ['--app', 'landing'];
  const standard = resolvePlan(args, env);
  const custom = resolvePlan([...args, '--out', 'test-results/nested/custom.json'], env);
  expect(standard.outputFile).toBe(join(root, 'test-results/verification/landing.json'));
  expect(standard.childEnv.PLAYWRIGHT_JSON_OUTPUT_FILE).toBe(standard.outputFile);
  expect(custom.outputFile).toBe(join(root, 'test-results/nested/custom.json'));
  expect(custom.childEnv.PLAYWRIGHT_JSON_OUTPUT_FILE).toBe(custom.outputFile);
  expect(env.PLAYWRIGHT_JSON_OUTPUT_FILE).toBe('old.json');
});

test.each(['--reporter=list', '--add-reporter=html', '--config=other.ts', '-xcother.ts', '--test-list=other.txt'])(
  'rejects Playwright overrides such as %s', flag => {
    expect(() => resolvePlan(['--app', 'landing', flag])).toThrow('The launcher selects the config');
  },
);

describe('running verification', () => {
  let directory;
  let out;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'verify-app-test-'));
    out = join(directory, 'nested', 'result.json');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  test.each([0, 7])('passes literal arguments without a shell and returns child status %s', status => {
    const extra = ['--grep', 'checks a value $(echo sample) && sample', '--workers=1'];
    const spawn = jest.fn((_, args, options) => {
      expect(args.slice(-extra.length)).toEqual(extra);
      expect(args.filter(arg => arg.startsWith('--reporter'))).toEqual(['--reporter=json']);
      expect(options).toMatchObject({ cwd: root, shell: false, stdio: 'ignore' });
      expect(options.env.PLAYWRIGHT_JSON_OUTPUT_FILE).toBe(out);
      writeFileSync(out, JSON.stringify({ suites: [] }));
      return { status };
    });
    expect(run(['--app', 'landing', '--out', out, ...extra], { env: {}, spawn })).toBe(status);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledTimes(status === 0 ? 0 : 1);
  });

  test('scopes each signed-in run to an app and gives the fixture a fresh temporary directory', () => {
    const scratchDirs = [];
    const spawn = jest.fn((_, args, options) => {
      const scratch = options.env.RUNNER_TEMP;
      const testList = args[args.indexOf('--test-list') + 1];
      expect(readFileSync(testList, 'utf8')).toBe('portal-signed-in-coverage.spec.ts\n');
      expect(options.env.SWEEP_LOCALE).toBe('ar');
      expect(scratch).not.toBe(directory);
      scratchDirs.push(scratch);
      writeFileSync(out, JSON.stringify({ suites: [] }));
      return { status: 0 };
    });
    const args = ['--app', 'portal', '--out', out];
    const deps = { env: { RUNNER_TEMP: directory, SWEEP_LOCALE: 'ar' }, spawn };
    expect(run(args, deps)).toBe(0);
    expect(run(args, deps)).toBe(0);
    expect(new Set(scratchDirs).size).toBe(2);
    expect(scratchDirs.some(dir => existsSync(dir))).toBe(false);
  });

  test('does not accept a stale report when the next run produces no result', () => {
    const args = ['--app', 'landing', '--out', join(directory, 'previous.json')];
    writeFileSync(args[3], JSON.stringify({ suites: [] }));
    const spawn = jest.fn().mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({ status: 9 });
    expect(run(args, { env: {}, spawn })).toBe(1);
    expect(run(args, { env: {}, spawn })).toBe(9);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('did not write a valid JSON result'));
    expect(existsSync(args[3])).toBe(false);
  });

  test('dry-run avoids starting Playwright, creating reports or exposing arguments and environment', () => {
    const spawn = jest.fn();
    const value = 'example private value';
    const args = ['--app', 'fieldops', '--out', out, '--dry-run', '--grep', value];
    expect(run(args, { env: { EXAMPLE_SECRET: value }, spawn })).toBe(0);
    expect(spawn).not.toHaveBeenCalled();
    expect(existsSync(out)).toBe(false);
    expect(console.log).toHaveBeenCalledWith('fieldops uses playwright.fieldops.config.ts with the JSON reporter.');
  });
});
