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
  const workflow = parse(read('.github/workflows/main.yml'));
  const backend = workflow.jobs['signed-in-browser'].steps.find((step) => step.id === 'backend');
  expect(backend.run).toContain('disposable-backend.cjs start --download-signer');
  const journey = workflow.jobs['signed-in-browser'].steps.find((step) => step.id === 'journey');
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
    const smoke = read('tests/fieldops-e2e/fieldops-driver-smoke.spec.ts');
    expect(smoke).toContain('let loaderPolicyRow: Awaited<ReturnType<typeof responseRow>>;');
    expect(smoke).toContain('if (matches) loaderPolicyRow = row;');
    expect(smoke).toContain('expect(loaderPolicyRow).toMatchObject({');
    expect(smoke).not.toContain('expect(await responseRow(loaderPolicy)).toMatchObject({');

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

test('the loader journey settles its policy read before switching roles', () => {
  const source = read('tests/fieldops-e2e/fieldops-driver-smoke.spec.ts');
  const loaderCase = source.indexOf("const name = 'loader-load-reload'");
  const policyRead = source.indexOf('resolve_mobile_loader_policy_v1', loaderCase);
  const roleSwitch = source.indexOf("page.waitForResponse(rpc('auth_set_active_role_v1'))", loaderCase);

  expect(loaderCase).toBeGreaterThanOrEqual(0);
  expect(policyRead).toBeGreaterThan(loaderCase);
  expect(roleSwitch).toBeGreaterThan(policyRead);
  expect(source.slice(loaderCase, roleSwitch)).toContain("row?.scope_id === organizationId");
  expect(source.slice(loaderCase, roleSwitch)).toContain("row?.settings_id === expectedLoaderPolicy.settings_id");
  expect(source.slice(policyRead, roleSwitch)).not.toContain('auth_set_active_role_v1');
});

test('the loader journey keeps auth and policy responses aligned', () => {
  const source = read('tests/fieldops-e2e/fieldops-driver-smoke.spec.ts');
  const loaderCase = source.indexOf("const name = 'loader-load-reload'");
  const roleSwitch = source.indexOf("page.waitForResponse(rpc('auth_set_active_role_v1'))", loaderCase);
  const setup = source.slice(loaderCase, roleSwitch);
  const tupleStart = setup.indexOf('const [navigation, loaderPolicy, auth] = await Promise.all([');
  const tuple = setup.slice(tupleStart, setup.indexOf(']);', tupleStart));

  expect(tupleStart).toBeGreaterThanOrEqual(0);
  expect(tuple.indexOf("page.waitForResponse(rpc('ui_navigation_v1'))")).toBeLessThan(tuple.indexOf('loaderPolicyResponse'));
  expect(tuple.indexOf('loaderPolicyResponse')).toBeLessThan(tuple.indexOf('submitFixturePassword(page, loader)'));
  expect(setup).toContain('const { access_token: loaderToken } = await auth.json();');
  expect(setup).toContain('expect.stringMatching(/\\S+/)');
});

test('the signed-in workflow selects both shipment specs and their evidence helpers', () => {
  const { jobs } = parse(read('.github/workflows/main.yml'));
  const shipment = jobs['signed-in-browser'].steps.find(step => step.id === 'shipments');
  expect(shipment.env.SHIPMENT_HOSTED_JOURNEY).toBe('1');
  expect(shipment.run).toMatch(/\btest -c playwright\.fieldops\.config\.ts\b/);
  const evidence = jobs['signed-in-browser'].steps.find(step => step.id === 'shipment_evidence');
  expect(evidence.run).toContain('scripts/ci-hosted/shipment-browser-evidence.py');

  withHostedPlaywrightConfig(shipment.env, config => {
    expect(config.testDir).toBe('./tests/e2e');
    expect(config.retries).toBe(0);
    const [console, consoleA11y, portal, cancel] = config.projects;
    expect(config.projects.map(project => project.name)).toEqual(['console', 'console-signed-in-a11y', 'portal', 'portal-cancel']);
    for (const project of [console, portal]) {
      const file = `${project.name}-shipment-amend-cancel.spec.ts`;
      expect(project.testMatch).toBe(`**/${file}`);
      expect(existsSync(path.join(root, config.testDir, file))).toBe(true);
    }
    // The legacy Console access pages are scanned signed in against the same built Console.
    expect(consoleA11y.testMatch).toEqual(['**/console-signed-in-a11y.spec.ts']);
    expect(consoleA11y.use.baseURL).toBe(console.use.baseURL);
    expect(existsSync(path.join(root, config.testDir, 'console-signed-in-a11y.spec.ts'))).toBe(true);
    expect(cancel.testMatch).toBe(portal.testMatch);
    expect(portal.grepInvert.test('@portal-cancel')).toBe(true);
    expect(cancel.grep.test('@portal-cancel')).toBe(true);
    for (const project of [config, ...config.projects]) {
      expect(project.repeatEach ?? 1).toBe(1);
    }
    expect(config.webServer.map(server => server.command)).toContain('node scripts/ci-hosted/deny-egress.cjs');
  });
});

test('the signed-in workflow selects the disposable Portal sender spec', () => {
  const workflow = parse(read('.github/workflows/main.yml'));
  const journey = workflow.jobs['signed-in-browser'].steps.find((step) => step.id === 'portal-journeys');
  expect(journey.env.SWEEP_PORTAL_JOURNEYS).toBe('1');
  expect(journey.run).toContain('node scripts/ci-hosted/portal-sender-fixture.cjs');
  expect(journey.run).toContain('test -c scripts/ci-hosted/preview-sweep.config.cjs');
});

test('the signed-in workflow runs tenant invitations using the shared backend, build and Chromium', () => {
  const { jobs } = parse(read('.github/workflows/main.yml'));
  const { steps, env } = jobs['signed-in-browser'];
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

test('Portal tracking opens on a fresh sender page and waits for the seeded card', () => {
  const spec = read('tests/e2e/portal-tracking-flow.spec.ts');
  const steps = [
    'await strictPortalSenderSignIn(context, "rows")',
    'new URL(route, signInPage.url())',
    'await signInPage.close()',
    'const page = await context.newPage()',
    'page.goto(target.href,',
    'input.fill(reference)',
    'submit.click()',
    'expect(card.getByText(reference, { exact: true })).toBeVisible()',
    'expect(cardStatus).toHaveText(PENDING_AR)',
  ];
  let cursor = 0;
  for (const step of steps) {
    const index = spec.indexOf(step, cursor);
    expect({ step, found: index >= cursor }).toEqual({ step, found: true });
    cursor = index + step.length;
  }
});

test('Portal shipment list assertions reach Playwright without a blanket catch', () => {
  const spec = read('tests/e2e/portal-signed-in-coverage.spec.ts');
  expect(spec).toContain('await expect(content).toBeVisible()');
  expect(spec).not.toMatch(/\bcatch\s*[({]|ROUTE_ASSERTION_FAILED/);
});

test('uploads masked Portal evidence and the checkpoint trace after a browser failure', () => {
  const workflow = parse(read('.github/workflows/main.yml'));
  const upload = workflow.jobs['signed-in-browser'].steps.find((step) => step.name === 'Upload Portal sender journey evidence');
  expect(upload.if).toContain("steps.portal-journeys.outcome == 'failure'");
  expect(upload.with.path.trim().split('\n')).toEqual([
    '${{ runner.temp }}/portal-journey-results/*/sender_user-portal-tracking-*.png',
    '${{ runner.temp }}/portal-journey-results/*/sender_user-portal-tracking-*.json',
    '${{ runner.temp }}/portal-journey-results/*/portal-tracking-failure.png',
    '${{ runner.temp }}/portal-journey-results/*/portal-tracking-failure.json',
  ]);
});

test('uploads only named Portal shipment detail files and tracks every checkpoint', async () => {
  const workflow = parse(read('.github/workflows/main.yml'));
  const { steps } = workflow.jobs['signed-in-browser'];
  const run = steps.find((step) => step.id === 'portal-shipment-detail');
  const filtered = run.run.match(/ROUTE_ASSERTION_FAILED\\\/portal-detail-\(([a-z|-]+)\)\)\$/)[1].split('|');
  const spec = read('tests/e2e/sender-shipment-detail.spec.ts');
  const named = [...spec.matchAll(/(?:await check\()"([a-z-]+)"/g)].map((match) => match[1]);
  expect(named).toEqual([
    'open', 'detail-record', 'url', 'language', 'direction', 'timeline', 'evidence',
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
  const workflow = parse(read('.github/workflows/main.yml'));
  const { steps } = workflow.jobs['signed-in-browser'];
  const backend = steps.find((step) => step.id === 'backend');
  expect(backend.run).toContain('disposable-backend.cjs start --download-signer label-designer-assets');
  const readiness = steps.find((step) => step.id === 'console_readiness');
  expect(readiness.env.E2E_CONSOLE_LIVE).toBe('1');
  expect(readiness.run).toContain('node scripts/ci-hosted/console-v2-readiness-fixture.cjs');
  expect(readiness.run).toContain('test -c scripts/ci-hosted/playwright.console-live.config.cjs');
  expect(readiness.run).toMatch(/unset [^\n]*DATABASE_URL[^\n]*SUPABASE_SERVICE_ROLE_KEY[\s\S]*playwright\.console-live\.config\.cjs\s+node scripts\/ci-hosted\/console-v2-readiness-fixture\.cjs verify-exception\s*$/);
  const map = steps.find((step) => step.name === 'Upload Console V2 tracking map screenshots');
  expect(map.if).toContain("steps.console_readiness.outcome == 'success'");
  const { projects } = require('../../../scripts/ci-hosted/signed-in-journeys.cjs');
  expect(map.with.path.trim().split('\n')).toEqual(projects.map(({ name }) =>
    '${{ runner.temp }}/console-v2-readiness-results/*/tracking-map-' + name + '.png',
  ));
  expect(map.with['include-hidden-files']).toBe(false);
  expect(map['continue-on-error']).toBe(true);
  expect(steps[steps.indexOf(map) + 1]).toMatchObject({
    if: "always() && steps." + map.id + ".outcome == 'failure'", run: 'exit 1',
  });
  expect(map.with['if-no-files-found']).toBe('error');
  expect(map.with['retention-days']).toBe(1);
  const upload = steps.find((step) => step.name === 'Upload Console V2 readiness results');
  expect(upload.if).toContain("steps.console_readiness.outcome == 'failure'");
  expect(upload.with.path).toBe('${{ runner.temp }}/console-v2-readiness.json');
});

test('readback requires the exact event from the Events tab and both saved resolution fields', async () => {
  const { randomUUID } = require('node:crypto');
  const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
  const dir = mkdtempSync(path.join(tmpdir(), 'exception-event-'));
  const manifest = path.join(dir, 'manifest.json');
  const event = {
    id: randomUUID(), task_id: randomUUID(), actor_user_id: randomUUID(), event_type: 'status_changed',
    to_status: 'completed', action: 'reattempt', notes: 'Confirmed delivery',
  };
  const db = { connect: jest.fn(), query: jest.fn(), end: jest.fn() };
  jest.doMock('pg', () => ({ Client: jest.fn(() => db) }));
  try {
    writeFileSync(manifest, JSON.stringify({
      dispatch: { operator: { id: event.actor_user_id } }, exception: { id: event.task_id, notes: event.notes },
    }));
    await jest.isolateModulesAsync(async () => {
      const { verifyExceptionEvent } = require('../../../scripts/ci-hosted/console-v2-readiness-fixture.cjs');
      const verify = () => verifyExceptionEvent({}, manifest);
      await expect(verify()).rejects.toMatchObject({ code: 'ENOENT' });
      for (const invalid of [event.id + 'x', 'z'.repeat(36)]) {
        writeFileSync(manifest + '.event-id', invalid);
        await expect(verify()).rejects.toMatchObject({ code: 'ERR_ASSERTION' });
        expect(existsSync(manifest + '.event-id')).toBe(false);
      }
      expect(db.connect).not.toHaveBeenCalled();
      writeFileSync(manifest + '.event-id', event.id);
      db.query.mockResolvedValueOnce({ rows: [event] });
      await verify();
      expect(existsSync(manifest + '.event-id')).toBe(false);
      expect(db.query).toHaveBeenCalledWith(expect.stringContaining('WHERE id = $1 AND task_id = $2'), [event.id, event.task_id]);
      for (const rows of [[], ...Object.keys(event).map(key => [{ ...event, [key]: 'different' }])]) {
        writeFileSync(manifest + '.event-id', event.id);
        db.query.mockResolvedValueOnce({ rows });
        await expect(verify()).rejects.toMatchObject({ code: 'ERR_ASSERTION' });
      }
      expect(existsSync(manifest + '.event-id')).toBe(false);
      expect(db.end).toHaveBeenCalledTimes(db.connect.mock.calls.length);
    });
  } finally {
    jest.dontMock('pg');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('includes the signed-in journey and both Android lanes in the full CI gate', () => {
  const { jobs } = parse(read('.github/workflows/main.yml'));
  expect(jobs['signed-in-browser'].needs).toEqual(['admit', 'database-replay-build']);
  for (const name of ['signed-in-browser', 'detox', 'fixture-detox']) {
    expect(jobs['ci-gate'].needs).toContain(name);
  }
});

test('runs the Portal sender detail in the signed-in journey before disposing of the backend', () => {
  const { jobs } = parse(read('.github/workflows/main.yml'));
  const { steps } = jobs['signed-in-browser'];
  const portal = steps.find(step => step.id === 'portal-shipment-detail');
  expect(portal.env).toMatchObject({ SWEEP_LOCALE: 'ar', SWEEP_PORTAL_DETAIL: '1' });
  expect(portal.run).toContain('node scripts/ci-hosted/portal-shipment-detail-fixture.cjs');
  expect(portal.run).toContain('test -c scripts/ci-hosted/preview-sweep.config.cjs');
  const teardown = steps.find(step => step.run === 'node scripts/ci-hosted/disposable-backend.cjs stop');
  expect(teardown).toBeDefined();
  expect(steps.indexOf(portal)).toBeLessThan(steps.indexOf(teardown));
});

test('the signed-in shards together run every suite once, each on its own disposable backend', () => {
  const { 'signed-in-browser': fieldops } = parse(read('.github/workflows/main.yml')).jobs;
  const { shard: shards } = fieldops.strategy.matrix;
  expect(fieldops.name).toBe('Signed-in journeys (${{ matrix.shard.name }})');
  expect(fieldops['timeout-minutes']).toBe('${{ matrix.shard.timeout }}');
  expect(shards.map(({ name }) => name)).toEqual(['fieldops', 'portal', 'console']);
  expect(fieldops.strategy['fail-fast']).toBe(false);
  const shardOf = step => [...String(step.if ?? '').matchAll(/matrix\.shard\.name == '([a-z-]+)'/g)].map(match => match[1]);
  const shared = fieldops.steps.filter(step => shardOf(step).length === 0);
  expect(shared.map(step => step.id)).toEqual(expect.arrayContaining(['backend', 'chromium']));
  expect(shared.some(step => step.run === 'node scripts/ci-hosted/disposable-backend.cjs stop')).toBe(true);

  const suites = fieldops.steps.filter(step => /playwright\/test\/cli\.js test|npm run test:e2e/.test(step.run ?? ''));
  const byShard = Object.fromEntries(shards.map(({ name }) => [name, []]));
  for (const step of suites) {
    expect(shardOf(step)).toHaveLength(1);
    byShard[shardOf(step)[0]].push(step.id);
  }
  expect(byShard).toEqual({
    fieldops: ['journey', 'delivery_journey_ar'],
    portal: ['portal-journeys', 'portal-shipment-detail'],
    console: ['console-label-print', 'shipments', 'tenant_invite', 'console_readiness', 'delivery_journey_en'],
  });
  expect(shardOf(fieldops.steps.find(step => step.name === 'Upload FieldOps driver evidence'))).toEqual(['fieldops']);

  // A suite may depend only on shared steps or steps of its own shard.
  const byId = Object.fromEntries(fieldops.steps.filter(step => step.id).map(step => [step.id, step]));
  for (const step of fieldops.steps.filter(candidate => shardOf(candidate).length)) {
    for (const [, id] of String(step.if).matchAll(/steps\.([a-z_-]+)\.outcome == 'success'/g)) {
      expect([[], shardOf(step)]).toContainEqual(shardOf(byId[id]));
    }
  }
});

test('the delivery journey runs the same commands in both languages before the backend is disposed of', () => {
  const { steps } = parse(read('.github/workflows/main.yml')).jobs['signed-in-browser'];
  const [ar, en] = ['ar', 'en'].map(language => steps.find(step => step.id === `delivery_journey_${language}`));
  expect([ar.env.JOURNEY_LOCALE, en.env.JOURNEY_LOCALE]).toEqual(['ar', 'en']);
  expect(ar.run).toBe(en.run);
  expect(ar.run).toContain('node scripts/ci-hosted/delivery-journey-fixture.cjs');
  expect(steps.find(step => step.id === 'journey_build').env.NEXT_PUBLIC_LOCALE).toBe('ar');
  expect(steps.find(step => step.id === 'shipment_build').env.NEXT_PUBLIC_LOCALE).toBe('en');
  const teardown = steps.findIndex(step => step.run === 'node scripts/ci-hosted/disposable-backend.cjs stop');
  expect(Math.max(steps.indexOf(ar), steps.indexOf(en))).toBeLessThan(teardown);
});

test('the strict verifier does not call the disposable-only spec', () => {
  expect(read('scripts/ops/verify-mobile-fieldops-strict.cjs')).not.toContain('test:e2e:fieldops');
});
