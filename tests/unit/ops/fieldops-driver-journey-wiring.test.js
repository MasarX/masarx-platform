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
  const backend = workflow.jobs.fieldops.steps.find((step) => step.id === 'backend');
  expect(backend.run).toContain('disposable-backend.cjs start --download-signer');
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
      expect(config.projects.filter(({ grep, grepInvert }) => {
        const loader = '@disposable-backend @loader-session';
        return (!grep || grep.test(loader)) && !grepInvert?.test(loader);
      }).map(({ name }) => name)).toEqual(['desktop-light']);
    });
  } finally {
    jest.dontMock('@playwright/test');
    jest.dontMock('node:path');
    env.restore();
  }
});

test('the signed-in workflow selects the disposable Portal sender spec', () => {
  const workflow = parse(read('.github/workflows/signed-in-browser.yml'));
  const journey = workflow.jobs.fieldops.steps.find((step) => step.id === 'portal-journeys');
  expect(journey.env.SWEEP_PORTAL_JOURNEYS).toBe('1');
  expect(journey.run).toContain('node scripts/ci-hosted/portal-sender-fixture.cjs');
  expect(journey.run).toContain('test -c scripts/ci-hosted/preview-sweep.config.cjs');
});

test('uploads masked Portal evidence and the checkpoint trace after a browser failure', () => {
  const workflow = parse(read('.github/workflows/signed-in-browser.yml'));
  const upload = workflow.jobs.fieldops.steps.find((step) => step.name === 'Upload Portal sender journey evidence');
  expect(upload.if).toContain("steps.portal-journeys.outcome == 'failure'");
  expect(upload.with.path.trim().split('\n')).toEqual([
    '${{ runner.temp }}/portal-journey-results/*/sender_user-portal-tracking-*.png',
    '${{ runner.temp }}/portal-journey-results/*/sender_user-portal-tracking-*.json',
    '${{ runner.temp }}/portal-journey-results/*/portal-tracking-failure.png',
    '${{ runner.temp }}/portal-journey-results/*/portal-tracking-failure.json',
  ]);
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

test('runs the Portal sender detail in the signed-in journey before disposing of the backend', () => {
  const { jobs } = parse(read('.github/workflows/signed-in-browser.yml'));
  const { steps } = jobs.fieldops;
  const portal = steps.find(step => step.id === 'portal-shipment-detail');
  expect(portal.env).toMatchObject({ SWEEP_LOCALE: 'ar', SWEEP_PORTAL_DETAIL: '1' });
  expect(portal.run).toContain('node scripts/ci-hosted/portal-shipment-detail-fixture.cjs');
  expect(portal.run).toContain('test -c scripts/ci-hosted/preview-sweep.config.cjs');
  const teardown = steps.find(step => step.run === 'node scripts/ci-hosted/disposable-backend.cjs stop');
  expect(teardown).toBeDefined();
  expect(steps.indexOf(portal)).toBeLessThan(steps.indexOf(teardown));
});

test('the strict verifier does not call the disposable-only spec', () => {
  expect(read('scripts/ops/verify-mobile-fieldops-strict.cjs')).not.toContain('test:e2e:fieldops');
});
