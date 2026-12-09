const { existsSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { parse } = require('yaml');

jest.mock('../../../scripts/utils/load-env.js', () => ({ loadEnv: jest.fn() }));

const root = path.resolve(__dirname, '../../..');
const read = (file) => readFileSync(path.join(root, file), 'utf8');

function withHostedPlaywrightConfig(journeyEnv, verify, load = () => require('../../../playwright.fieldops.config.ts')) {
  const env = jest.replaceProperty(process, 'env', { ...journeyEnv, RUNNER_TEMP: tmpdir() });
  try {
    jest.doMock('@playwright/test', () => ({ defineConfig: (config) => config, devices: {} }));
    jest.doMock('node:path', () => ({ ...path, __esModule: true, default: path }));
    jest.isolateModules(() => {
      verify(load().default);
    });
  } finally {
    jest.dontMock('@playwright/test');
    jest.dontMock('node:path');
    env.restore();
  }
}

test('the signed-in workflow selects the disposable driver spec', () => {
  const workflow = parse(read('.github/workflows/signed-in-browser.yml'));
  expect(Object.keys(workflow.on)).toEqual(['workflow_call']);
  const backend = workflow.jobs.fieldops.steps.find((step) => step.id === 'backend');
  expect(backend.run).toContain('disposable-backend.cjs start --download-signer');
  const journey = workflow.jobs.fieldops.steps.find((step) => step.id === 'journey');
  expect(journey.env.FIELDOPS_HOSTED_JOURNEY).toBe('1');
  expect(journey.env.FIELDOPS_PR_HEAD).toBe('${{ github.event.pull_request.head.sha || github.sha }}');
  expect(journey.run).toMatch(/\btest -c playwright\.fieldops\.config\.ts\b/);

  withHostedPlaywrightConfig(journey.env, config => {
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
    expect(config.projects.filter(({ grep, grepInvert }) => {
      const damage = '@disposable-backend @damage';
      return (!grep || grep.test(damage)) && !grepInvert?.test(damage);
    }).map(({ name }) => name)).toEqual(['desktop-light']);
  });
});

test('the signed-in workflow selects both shipment specs and their evidence helpers', () => {
  const { jobs } = parse(read('.github/workflows/signed-in-browser.yml'));
  const shipment = jobs.fieldops.steps.find(step => step.id === 'shipments');
  expect(shipment.env.SHIPMENT_HOSTED_JOURNEY).toBe('1');
  expect(shipment.run).toMatch(/\btest -c playwright\.fieldops\.config\.ts\b/);
  const evidence = jobs.fieldops.steps.find(step => step.id === 'shipment_evidence');
  expect(evidence.run).toContain('scripts/ci-hosted/shipment-browser-evidence.py');

  withHostedPlaywrightConfig(shipment.env, config => {
    expect(config.testDir).toBe('./tests/e2e');
    expect(config.retries).toBe(0);
    const [console, portal, cancel] = config.projects;
    expect(config.projects.map(project => project.name)).toEqual(['console', 'portal', 'portal-cancel']);
    for (const project of [console, portal]) {
      const file = `${project.name}-shipment-amend-cancel.spec.ts`;
      expect(project.testMatch).toBe(`**/${file}`);
      expect(existsSync(path.join(root, config.testDir, file))).toBe(true);
    }
    expect(cancel.testMatch).toBe(portal.testMatch);
    expect(portal.grepInvert.test('@portal-cancel')).toBe(true);
    expect(cancel.grep.test('@portal-cancel')).toBe(true);
    expect(cancel.repeatEach).toBe(10);
    expect(config.webServer.map(server => server.command)).toContain('node scripts/ci-hosted/deny-egress.cjs');
  });
});

test('the signed-in workflow selects the disposable Portal sender spec', () => {
  const workflow = parse(read('.github/workflows/signed-in-browser.yml'));
  const journey = workflow.jobs.fieldops.steps.find((step) => step.id === 'portal-journeys');
  expect(journey.env.SWEEP_PORTAL_JOURNEYS).toBe('1');
  expect(journey.run).toContain('node scripts/ci-hosted/portal-sender-fixture.cjs');
  expect(journey.run).toContain('test -c scripts/ci-hosted/preview-sweep.config.cjs');
});

test('the signed-in workflow runs tenant invitations using the shared backend, build and Chromium', () => {
  const { jobs } = parse(read('.github/workflows/signed-in-browser.yml'));
  const { steps, env } = jobs.fieldops;
  const backend = steps.find(step => step.id === 'backend');
  const invite = steps.find(step => step.id === 'tenant_invite');
  const teardown = steps.find(step => step.run === 'node scripts/ci-hosted/disposable-backend.cjs stop');
  expect(backend.env.DEPLOY_ENV).toBe('ci');
  expect(invite.env.DEPLOY_ENV).toBe(backend.env.DEPLOY_ENV);
  for (const dependency of ['backend', 'chromium', 'shipment_build']) {
    expect(invite.if).toContain(`steps.${dependency}.outcome == 'success'`);
  }
  expect(invite.run).toContain('source "$RUNNER_TEMP/disposable-backend/connection.env"');
  expect(invite.run).toContain('npm run test:e2e:tenant-invite 2>&1 |');
  expect(steps.indexOf(invite)).toBeLessThan(steps.indexOf(teardown));
  expect(steps.filter(step => step.uses?.startsWith('actions/upload-artifact@'))
    .some(step => JSON.stringify(step).includes('tenant_invite'))).toBe(false);

  withHostedPlaywrightConfig({ ...env, ...invite.env, GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' }, config => {
    expect(config.use).toMatchObject({ baseURL: env.CI_INVITE_CALLBACK_ORIGIN, trace: 'off', screenshot: 'off', video: 'off' });
    expect(config.projects.map(project => project.name)).toEqual(['console']);
    expect(config.reporter).toBe('list');
    const consoleServer = config.webServer.find(server => server.url === env.CI_INVITE_CALLBACK_ORIGIN);
    expect(consoleServer).toMatchObject({
      reuseExistingServer: false,
      env: { CONSOLE_BASE_URL: env.CI_INVITE_CALLBACK_ORIGIN, DATABASE_URL: '', DATABASE_URL_DIRECT: '' },
    });
  }, () => require('../../../playwright.tenant-invite.config.ts'));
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

test('uploads only named Portal shipment detail files and tracks every checkpoint', async () => {
  const workflow = parse(read('.github/workflows/signed-in-browser.yml'));
  const { steps } = workflow.jobs.fieldops;
  const run = steps.find((step) => step.id === 'portal-shipment-detail');
  const filtered = run.run.match(/ROUTE_ASSERTION_FAILED\\\/portal-detail-\(([a-z|-]+)\)\)\$/)[1].split('|');
  const spec = read('tests/e2e/sender-shipment-detail.spec.ts');
  const named = [...spec.matchAll(/(?:await check\()"([a-z-]+)"/g)].map((match) => match[1]);
  expect(named).toEqual([
    'open', 'url', 'locale', 'detail-record', 'timeline', 'evidence',
    'proof-link', 'proof-signing', 'proof-bytes', 'sibling-refused',
  ]);
  expect(filtered).toEqual(named);
  const { runPortalShipmentDetailCheckpoint } = require('../../e2e/utils/portal-shipment-detail.ts');
  const progress = { checkpoint: 'open', completed: [] };
  for (const label of named.slice(0, -1)) {
    await runPortalShipmentDetailCheckpoint(progress, label, () => Promise.resolve());
  }
  const last = named.at(-1);
  const failure = new Error('Fixture assertion failed');
  await expect(runPortalShipmentDetailCheckpoint(progress, last, async () => {
    throw failure;
  })).rejects.toBe(failure);
  expect(progress).toEqual({ checkpoint: last, completed: named.slice(0, -1) });
  await runPortalShipmentDetailCheckpoint(progress, last, async () => {});
  expect(progress).toEqual({ checkpoint: last, completed: named });
  const upload = steps.find((step) => step.name === 'Upload Portal shipment detail evidence');
  expect(upload.if).toBe(
    "${{ !cancelled() && (steps.portal-shipment-detail.outcome == 'success' || steps.portal-shipment-detail.outcome == 'failure') }}",
  );
  expect(upload.with['if-no-files-found']).toBe("${{ steps.portal-shipment-detail.outcome == 'success' && 'error' || 'warn' }}");
  const { projects } = require('../../../scripts/ci-hosted/signed-in-journeys.cjs');
  const files = ['portal-detail-failure.png', 'portal-detail-failure.json'];
  for (const { name } of projects) {
    const base = 'sender_user-portal-shipments-' + name;
    files.push(base + '.png', base + '.json', base + '-not-in-view.json');
  }
  expect(upload.with.path.trim().split('\n').sort()).toEqual(
    files.map(file => '${{ runner.temp }}/portal-shipment-detail-results/*/' + file).sort(),
  );
});

test('the signed-in workflow selects Console V2 live readiness and uploads its results', () => {
  const workflow = parse(read('.github/workflows/signed-in-browser.yml'));
  const { steps } = workflow.jobs.fieldops;
  const backend = steps.find((step) => step.id === 'backend');
  expect(backend.run).toContain('disposable-backend.cjs start --download-signer label-designer-assets');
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
    expect(jobs[name].needs).toBe('merge-group-migrations');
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
