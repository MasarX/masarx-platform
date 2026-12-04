const { existsSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { parse } = require('yaml');

jest.mock('../../../scripts/utils/load-env.js', () => ({ loadEnv: jest.fn() }));

const root = path.resolve(__dirname, '../../..');
const read = (file) => readFileSync(path.join(root, file), 'utf8');

test('the signed-in workflow selects the disposable driver spec', () => {
  const workflow = parse(read('.github/workflows/signed-in-browser.yml'));
  expect(Object.keys(workflow.on)).toEqual(['workflow_call']);
  const journey = workflow.jobs.fieldops.steps.find((step) => step.id === 'journey');
  expect(journey.env.FIELDOPS_HOSTED_JOURNEY).toBe('1');
  expect(journey.env.FIELDOPS_PR_HEAD).toBe('${{ github.event.pull_request.head.sha || github.sha }}');
  expect(journey.run).toMatch(/\btest -c playwright\.fieldops\.config\.ts\b/);

  const env = jest.replaceProperty(process, 'env', { ...journey.env, RUNNER_TEMP: tmpdir() });
  try {
    jest.doMock('@playwright/test', () => ({ defineConfig: (config) => config, devices: {} }));
    jest.doMock('node:path', () => ({ ...path, __esModule: true, default: path }));
    jest.isolateModules(() => {
      const { default: config } = require('../../../playwright.fieldops.config.ts');
      expect(config.testDir).toBe('./tests/fieldops-e2e');
      expect(config.testMatch).toBe('**/fieldops-driver-smoke.spec.ts');
      expect(existsSync(path.join(root, config.testDir, 'fieldops-driver-smoke.spec.ts'))).toBe(true);
      const desktop = config.projects.find(({ name }) => name === 'desktop-light');
      expect(desktop.grepInvert.test('@disposable-backend @scan')).toBe(false);
      expect(config.projects.filter(({ grep, grepInvert }) => {
        const proof = '@disposable-backend @proof';
        return (!grep || grep.test(proof)) && !grepInvert?.test(proof);
      }).map(({ name }) => name)).toEqual(['desktop-light']);
    });
  } finally {
    jest.dontMock('@playwright/test');
    jest.dontMock('node:path');
    env.restore();
  }
});

test('the signed-in workflow selects Console V2 live readiness and uploads its results', () => {
  const workflow = parse(read('.github/workflows/signed-in-browser.yml'));
  const { steps } = workflow.jobs.fieldops;
  const readiness = steps.find((step) => step.id === 'console_readiness');
  expect(readiness.env.E2E_CONSOLE_LIVE).toBe('1');
  expect(readiness.run).toContain('node scripts/ci-hosted/console-v2-readiness-fixture.cjs');
  expect(readiness.run).toContain('test -c scripts/ci-hosted/playwright.console-live.config.cjs');
  const upload = steps.find((step) => step.name === 'Upload Console V2 readiness results');
  expect(upload.if).toContain("steps.console_readiness.outcome == 'failure'");
  expect(upload.with.path).toBe('${{ runner.temp }}/console-v2-readiness.json');
});

test('includes the signed-in journey and both Android lanes in the full CI gate', () => {
  const { jobs } = parse(read('.github/workflows/public-ci.yml'));
  const signedIn = jobs['signed-in-browser'];
  const android = jobs['fieldops-android-detox'];
  expect(signedIn.uses).toBe('./.github/workflows/signed-in-browser.yml');
  expect(android.uses).toBe('./.github/workflows/fieldops-android-detox.yml');
  expect(android.with).toEqual({ run_smoke: true, run_writes: true });
  for (const name of ['signed-in-browser', 'fieldops-android-detox']) {
    expect(jobs[name].if).toBe(jobs['ci-gate'].env.DATABASE_REQUESTED);
    expect(jobs['ci-gate'].needs).toContain(name);
  }
});

test('the strict verifier does not call the disposable-only spec', () => {
  expect(read('scripts/ops/verify-mobile-fieldops-strict.cjs')).not.toContain('test:e2e:fieldops');
});
