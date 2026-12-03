const { spawnSync } = require('node:child_process');
const { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');
const { checkInstallPolicy } = require('../../../scripts/ci-hosted/install-policy.cjs');
const { isPreviewOrigin, previewStatus } = require('../../../scripts/ci-hosted/dev-e2e-previews.cjs');
const DevE2EReporter = require('../../../scripts/ci-hosted/dev-e2e-reporter.cjs');
const { specs: journeySpecs, describeCase } = require('../../../scripts/ci-hosted/signed-in-journeys.cjs');

const root = resolve(__dirname, '../../..');
const workflowsDir = '.github/workflows';
const workflowPath = `${workflowsDir}/deploy.yml`;
const read = file => readFileSync(join(root, file), 'utf8');
const source = read(workflowPath);
const workflow = parse(source);
const job = workflow.jobs['e2e-report'];
const consoleOrigin = 'https://fixture-console-a1b2c3d4e-example-team.vercel.app';
const portalOrigin = 'https://fixture-portal-f5g6h7i8j-example-team.vercel.app';
const previews = [consoleOrigin, portalOrigin];

test('DEV browser report is non-blocking and depends on both deploy jobs on main', () => {
  expect(workflow.on.push).toEqual({ branches: ['main'] });
  expect(job.needs).toEqual(['console', 'portal']);
  expect(job['continue-on-error']).toBe(true);
  expect(job.if).toBe([
    "success() && github.ref == 'refs/heads/main' &&",
    "(github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && inputs.mode == 'deploy'))",
  ].join(' '));
  expect(job.steps[0].with).toMatchObject({
    ref: '${{ github.sha }}',
    'persist-credentials': false,
  });
  expect(workflow.jobs.summary.needs).not.toContain('e2e-report');
});

test('DEV browser report uses a separate queue and reads only the deploy outputs', () => {
  expect(job.environment).toEqual({ name: 'dev', deployment: false });
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(job.permissions).toBeUndefined();
  expect(job.concurrency).toEqual({ group: 'dev-e2e-report', queue: 'max', 'cancel-in-progress': false });
  const otherJobs = Object.values(workflow.jobs).filter(candidate => candidate !== job);
  expect(otherJobs.map(candidate => candidate.concurrency?.group)).not.toContain(job.concurrency.group);
  expect(JSON.stringify(job)).not.toMatch(/\bsecrets\s*(?:\.|\[)/);
  const env = {
    CONSOLE_BASE_URL: '${{ needs.console.outputs.preview_origin }}',
    PORTAL_BASE_URL: '${{ needs.portal.outputs.preview_origin }}',
  };
  expect(job.steps.find(step => step.id === 'previews')).toMatchObject({
    env, run: 'node scripts/ci-hosted/dev-e2e-previews.cjs probe',
  });
  expect(job.steps.find(step => step.run?.includes('playwright.dev-report.config.ts'))).toMatchObject({
    env: { ...env, E2E_REQUIRE_BASE_URLS: 'true' },
    run: expect.stringMatching(/> \/dev\/null 2>&1$/),
  });
  for (const name of job.needs) {
    expect(workflow.jobs[name].outputs.preview_origin).toBe('${{ steps.deploy.outputs.preview_origin }}');
    const deploy = workflow.jobs[name].steps.find(step => step.id === 'deploy');
    expect(deploy.run).toContain('deploy --prebuilt --yes');
    expect(deploy.run).not.toContain('--prod');
    expect(deploy.run).toContain('printf \'%s\' "$url" | node scripts/ci-hosted/dev-e2e-previews.cjs capture');
  }
});

test('workflows avoid DEV base URL variables and checkout of a workflow_run head', () => {
  const files = readdirSync(join(root, workflowsDir)).filter(name => /\.ya?ml$/i.test(name));
  expect(files).not.toContain('dev-e2e-report.yml');
  for (const file of files) {
    const text = read(join(workflowsDir, file));
    expect(text).not.toMatch(/\bvars\s*(?:\.\s*|\[\s*['"])(?:CONSOLE|PORTAL)_BASE_URL\b/i);
    const candidate = parse(text);
    const triggers = typeof candidate.on === 'string' ? [candidate.on] :
      Array.isArray(candidate.on) ? candidate.on : Object.keys(candidate.on ?? {});
    if (!triggers.includes('workflow_run')) continue;
    for (const step of Object.values(candidate.jobs).flatMap(candidateJob => candidateJob.steps ?? [])) {
      if (!step.uses?.startsWith('actions/checkout@')) continue;
      const ref = String(step.with?.ref ?? '').replace(/\[\s*['"](\w+)['"]\s*\]/g, '.$1').replace(/\s/g, '');
      expect({ file, ref }).toEqual({ file, ref: expect.not.stringMatching(/\bworkflow_run\.head_(?:sha|branch)\b/i) });
    }
  }
});

test('preview guard accepts only generated HTTPS Vercel deployment origins', async () => {
  expect(previews.every(isPreviewOrigin)).toBe(true);
  const rejected = [
    'https://fixture-console.example.test',
    'https://fixture-console.vercel.app',
    'https://fixture-console-git-dev-example-team.vercel.app',
    '', `${consoleOrigin}/`, `${consoleOrigin}/login`, `${consoleOrigin}:443`, `${consoleOrigin}:444`,
    `${consoleOrigin}?target=fixture`, `${consoleOrigin}#fixture`, `${consoleOrigin}\n`,
    `${consoleOrigin}.example.test`, consoleOrigin.replace('https:', 'http:'),
  ];
  const request = jest.fn();
  for (const origin of rejected) {
    expect(isPreviewOrigin(origin)).toBe(false);
    await expect(previewStatus([consoleOrigin, origin], request)).resolves.toBe('preview_unavailable');
  }
  expect(request).not.toHaveBeenCalled();
});

test.each([401, 403])('preview probe recognizes a Vercel authentication page with HTTP %i', async status => {
  const request = jest.fn(async origin => origin === consoleOrigin
    ? new Response('<title>Authentication Required</title>Vercel Authentication', { status })
    : new Response('app'));
  await expect(previewStatus(previews, request)).resolves.toBe('preview_protected');
});

test('preview probe reads login redirects without following them', async () => {
  const request = jest.fn(async origin => origin === portalOrigin
    ? Response.redirect('https://vercel.com/login?next=%2F')
    : Response.redirect(`${consoleOrigin}/login`));
  await expect(previewStatus(previews, request)).resolves.toBe('preview_protected');
  expect(request.mock.calls.map(([origin, options]) => [origin, options.redirect])).toEqual([
    [consoleOrigin, 'manual'], [portalOrigin, 'manual'],
  ]);
});

test('preview probe leaves unrelated app responses for the anonymous specs', async () => {
  await expect(previewStatus(previews, async origin => origin === consoleOrigin
    ? Response.redirect(`${consoleOrigin}/login`)
    : new Response('app forbidden', { status: 403, headers: { server: 'Vercel' } }))).resolves.toBe('ready');
  await expect(previewStatus(previews, async () => Response.redirect('https://vercel.com.example.test/login')))
    .resolves.toBe('preview_unavailable');
  await expect(previewStatus(previews, async () => { throw new Error('fixture request failed'); }))
    .resolves.toBe('preview_unreachable');
});

test('DEV browser report uses the locked install policy and uploads only the redacted report', () => {
  expect(workflow.env.NPM_CONFIG_IGNORE_SCRIPTS).toBe('true');
  expect(job.steps).toContainEqual({
    name: 'Install locked dependencies',
    if: "steps.previews.outputs.ready == 'true'",
    run: 'node scripts/ci-hosted/tasks.cjs install',
  });
  for (const step of job.steps.slice(3, 6)) expect(step.if).toBe("steps.previews.outputs.ready == 'true'");
  expect(job.steps.find(step => step.id === 'report').if)
    .toBe("${{ !cancelled() && (steps.previews.outputs.ready == 'true' || steps.previews.outcome == 'skipped') }}");
  expect(checkInstallPolicy(new Map([[workflowPath, source]]))).toEqual([]);
  const actions = job.steps.filter(step => step.uses);
  expect(actions.map(step => step.uses)).toEqual([
    expect.stringMatching(/^actions\/checkout@[a-f0-9]{40}$/),
    expect.stringMatching(/^actions\/setup-node@[a-f0-9]{40}$/),
    expect.stringMatching(/^actions\/upload-artifact@[a-f0-9]{40}$/),
  ]);
  expect(actions[1].with).toEqual({ 'node-version-file': '.nvmrc', 'package-manager-cache': false });
  expect(actions[2].if).toBe("${{ !cancelled() && steps.report.outcome == 'success' }}");
  expect(actions[2].with).toEqual({
    name: 'dev-e2e-playwright-report',
    path: '${{ runner.temp }}/dev-e2e-report.json',
    'if-no-files-found': 'error',
    'retention-days': 1,
  });
  expect(read('playwright.dev-report.config.ts')).toContain('use: { trace: "off", screenshot: "off", video: "off" }');
});

test('DEV Playwright report projects counts and spec names without runtime test data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-e2e-report-'));
  const reportPath = join(dir, 'report.json');
  const summaryPath = join(dir, 'summary.md');
  const consoleSpec = 'console-public-auth.spec.ts';
  const portalSpec = 'portal-public-auth.spec.ts';
  const privateData = `private-test-value-${dir.length}`;
  const result = status => ({
    location: { file: join(dir, 'shared-helper.ts') },
    title: privateData,
    results: status ? [{ status, errors: [privateData], stdout: [privateData], attachments: [privateData] }] : [],
  });
  const suite = files => ({ suites: [{ suites: files.map(([spec, ...statuses]) => ({
    location: { file: join(dir, privateData, spec) },
    allTests: () => statuses.map(result),
  })) }] });

  try {
    const reporter = new DevE2EReporter({ specs: [consoleSpec, portalSpec], reportPath, summaryPath });
    reporter.onBegin({}, suite([
      [consoleSpec, 'passed', 'skipped'],
      [portalSpec, 'timedOut', undefined],
      [`${privateData}.spec.ts`, 'failed'],
    ]));
    expect(reporter.onEnd({ status: 'failed' })).toEqual({ status: 'failed' });
    expect(JSON.parse(readFileSync(reportPath, 'utf8'))).toEqual({
      status: 'failed',
      specs: [
        { spec: consoleSpec, passed: 1, failed: 0, skipped: 1, incomplete: 0 },
        { spec: portalSpec, passed: 0, failed: 1, skipped: 0, incomplete: 1 },
      ],
      failedSpecs: [portalSpec],
    });
    const summary = readFileSync(summaryPath, 'utf8');
    expect(summary).toContain(`| \`${consoleSpec}\` | 1 | 0 | 1 | 0 |`);
    expect(summary).toContain(`| \`${portalSpec}\` | 0 | 1 | 0 | 1 |`);
    expect(summary).toContain(`Failed specs: \`${portalSpec}\``);
    expect(summary).not.toContain(privateData);

    const partial = new DevE2EReporter({ specs: [consoleSpec, portalSpec], reportPath, summaryPath });
    partial.onBegin({}, suite([[consoleSpec, 'passed']]));
    expect(partial.onEnd({ status: 'passed' })).toEqual({ status: 'failed' });
    expect(readFileSync(summaryPath, 'utf8')).toContain(`Specs without collected tests: \`${portalSpec}\``);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('protected DEV journey report retains only fixed per-case diagnostics', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-journey-report-'));
  const reportPath = join(dir, 'report.json');
  const summaryPath = join(dir, 'summary.md');
  const sentinel = 'private-test-sentinel';
  const reporter = new DevE2EReporter({
    specs: journeySpecs, reportPath, summaryPath, rejectSkipped: true, describeCase,
  });
  const browserCase = (title, status, message) => ({
    title,
    results: status ? [{
      status,
      errors: [{ message: message && 'Error: ' + message, stack: sentinel, location: { file: sentinel } }],
      stdout: [sentinel],
      stderr: [sentinel],
      attachments: [{ path: sentinel }],
    }] : [],
  });
  const file = (spec, ...tests) => ({ location: { file: join(dir, sentinel, spec) }, allTests: () => tests });

  try {
    const [consoleSpec, dispatchSpec, portalSpec] = journeySpecs;
    reporter.onBegin({}, { suites: [
      { title: 'desktop-light', suites: [
        file(consoleSpec, browserCase('finance viewer can open the Console Dashboard', 'failed',
          'SIGN_IN_FAILED/SHELL_NOT_READY')),
        file(dispatchSpec, browserCase('dispatcher can open the route workspace and review pickup ledgers',
          'failed', 'ROUTE_ASSERTION_FAILED/pickup-waves')),
        file(portalSpec,
          browserCase('Portal sender sees the loaded shipment list (rows)', 'failed',
            'ROUTE_ASSERTION_FAILED/pickup-waves ' + sentinel),
          browserCase('Portal sender sees the loaded shipment list (other-rows)', 'timedOut', sentinel),
          browserCase('Portal sender sees the loaded shipment list (empty)', 'skipped')),
      ] },
      { title: 'phone-dark', suites: [
        file(consoleSpec, browserCase('finance viewer can open the Console Dashboard', 'passed')),
        file(dispatchSpec, browserCase('dispatcher can open the route workspace and review pickup ledgers',
          'failed', 'EVIDENCE_FAILED/MASK_MISSING')),
        file(portalSpec, browserCase('Portal sender sees the loaded shipment list (rows)', 'failed',
          'SIGN_IN_FAILED/REJECTED_401')),
      ] },
      { title: sentinel, suites: [file(portalSpec, browserCase(sentinel, 'interrupted', sentinel))] },
    ] });
    expect(reporter.onEnd({ status: 'passed' })).toEqual({ status: 'failed' });

    const reportText = readFileSync(reportPath, 'utf8');
    expect(reportText).not.toContain(sentinel);
    expect(reportText).not.toContain('REJECTED_401');
    expect(readFileSync(summaryPath, 'utf8')).not.toContain(sentinel);
    expect(JSON.parse(reportText)).toEqual({
      status: 'failed',
      specs: [
        { spec: consoleSpec, passed: 1, failed: 1, skipped: 0, incomplete: 0 },
        { spec: dispatchSpec, passed: 0, failed: 2, skipped: 0, incomplete: 0 },
        { spec: portalSpec, passed: 0, failed: 3, skipped: 1, incomplete: 1 },
      ],
      failedSpecs: journeySpecs,
      cases: [
        { caseId: 'console-dashboard', variant: 'desktop-light', outcome: 'failed',
          failureCategory: 'SIGN_IN_FAILED/SHELL_NOT_READY' },
        { caseId: 'console-dispatch-and-pickups', variant: 'desktop-light', outcome: 'failed',
          failureCategory: 'ROUTE_ASSERTION_FAILED/pickup-waves' },
        { caseId: 'portal-shipments-rows', variant: 'desktop-light', outcome: 'failed', failureCategory: 'UNKNOWN' },
        { caseId: 'portal-shipments-other-rows', variant: 'desktop-light', outcome: 'timedOut', failureCategory: 'TIMEOUT' },
        { caseId: 'portal-shipments-empty', variant: 'desktop-light', outcome: 'skipped', failureCategory: null },
        { caseId: 'console-dashboard', variant: 'phone-dark', outcome: 'passed', failureCategory: null },
        { caseId: 'console-dispatch-and-pickups', variant: 'phone-dark', outcome: 'failed',
          failureCategory: 'EVIDENCE_FAILED/MASK_MISSING' },
        { caseId: 'portal-shipments-rows', variant: 'phone-dark', outcome: 'failed',
          failureCategory: 'SIGN_IN_FAILED/REJECTED' },
        { caseId: 'unknown-case', variant: 'unknown-variant', outcome: 'incomplete', failureCategory: null },
      ],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the pinned Playwright worker reports known errors without forwarding private details', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-journey-worker-'));
  const summary = join(dir, 'summary.md');
  const config = join(dir, 'playwright.config.cjs');
  const protectedConfig = join(root, 'scripts/ci-hosted/dev-journeys.config.cjs');
  const playwrightTest = require.resolve('@playwright/test');
  const sentinel = 'private-worker-sentinel';
  const failures = [
    ['finance viewer can open the Console Dashboard', 'SIGN_IN_FAILED/SHELL_NOT_READY'],
    ['dispatcher can open the route workspace and review pickup ledgers', 'EVIDENCE_FAILED/MASK_MISSING'],
    ['Portal sender sees the loaded shipment list (rows)', 'ROUTE_ASSERTION_FAILED/portal-shipments-rows ' + sentinel],
  ];

  try {
    writeFileSync(config, `
      const { dirname, resolve } = require('node:path');
      const path = ${JSON.stringify(protectedConfig)};
      const config = require(path);
      const [reporter, options] = config.reporter[0];
      module.exports = {
        ...config,
        testDir: __dirname,
        reporter: [[resolve(dirname(path), reporter), options]],
      };
    `);
    for (const [index, [title, message]] of failures.entries()) {
      writeFileSync(join(dir, journeySpecs[index]), `
        const { test } = require(${JSON.stringify(playwrightTest)});
        test(${JSON.stringify(title)}, async ({}, testInfo) => {
          const privateText = ${JSON.stringify(sentinel)};
          console.log(privateText);
          await testInfo.attach('private details', { body: privateText, contentType: 'text/plain' });
          throw new Error(${JSON.stringify(message)});
        });
      `);
    }
    const env = { ...process.env, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: summary };
    // The separate Playwright process must not inherit Jest's worker marker.
    delete env.JEST_WORKER_ID;
    const result = spawnSync(process.execPath, [
      require.resolve('@playwright/test/cli'), 'test', '--config', config, '--project', 'desktop-light',
    ], {
      env,
      stdio: 'ignore',
      timeout: 20_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);

    const text = readFileSync(join(dir, 'dev-journey-report.json'), 'utf8');
    expect(text).not.toContain(sentinel);
    expect(readFileSync(summary, 'utf8')).not.toContain(sentinel);
    const report = JSON.parse(text);
    expect(report.status).toBe('failed');
    expect(report.cases).toHaveLength(3);
    expect(report.cases).toEqual(expect.arrayContaining([
      { caseId: 'console-dashboard', variant: 'desktop-light', outcome: 'failed',
        failureCategory: 'SIGN_IN_FAILED/SHELL_NOT_READY' },
      { caseId: 'console-dispatch-and-pickups', variant: 'desktop-light', outcome: 'failed',
        failureCategory: 'EVIDENCE_FAILED/MASK_MISSING' },
      { caseId: 'portal-shipments-rows', variant: 'desktop-light', outcome: 'failed', failureCategory: 'UNKNOWN' },
    ]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('Console V2 reporter emits one public-safe line per case and retains projected diagnostics', () => {
  const {
    describeCase: describeReadiness, projectShipmentTable, safeDiagnosticLine,
  } = require('../../../scripts/ci-hosted/console-v2-readiness-report.cjs');
  const dir = mkdtempSync(join(tmpdir(), 'console-readiness-report-'));
  const reportPath = join(dir, 'report.json');
  const summaryPath = join(dir, 'summary.md');
  const spec = 'console.e2e.spec.ts';
  const contact = 'Example Customer';
  const token = ['example', 'opaque', 'token'].join('-');
  const table = projectShipmentTable([[contact, '—', 'Test Recipient', token]], 'Test Recipient', token);
  const browser = safeDiagnosticLine('Failed to load resource: the server responded with a status of 403 (Forbidden)');
  const stdout = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const reporter = new DevE2EReporter({
      specs: [spec], reportPath, summaryPath, casePrefix: 'CONSOLE_V2_CASE', describeCase: describeReadiness,
    });
    reporter.onBegin({}, { suites: [{ suites: [{
      location: { file: spec },
      allTests: () => [
        { title: 'Pass', location: { line: 10 }, results: [{ status: 'passed' }] },
        { title: 'Fail', location: { line: 20 }, results: [{ status: 'failed', errors: [{
          message: `\u001b[31mError: expect(locator).toContainText(expected) failed\u001b[0m\nReceived: ${contact}`,
          stack: `${spec}:24:5`,
        }], attachments: [
          { name: 'shipment-table-text', body: Buffer.from(table) },
          { name: 'lifecycle-browser-errors', body: Buffer.from(`console: ${browser}\npageerror: ${safeDiagnosticLine(`TypeError: Failed to fetch ${token}`)}`) },
        ] }] },
      ],
    }] }] });
    expect(reporter.onEnd({ status: 'failed' })).toEqual({ status: 'failed' });
    const [passed, failed] = JSON.parse(readFileSync(reportPath, 'utf8')).cases;
    expect(stdout.mock.calls).toEqual([
      [`CONSOLE_V2_CASE PASSED ${spec}:10 ${JSON.stringify(passed)}`],
      [`CONSOLE_V2_CASE FAILED ${spec}:24 ${JSON.stringify(failed)}`],
    ]);
    expect(failed).toMatchObject({
      firstErrorLine: 'Error: expect(locator).toContainText(expected) failed',
      browserErrors: [`console: ${browser}`, 'pageerror: TypeError: Failed to fetch [redacted]'],
      shipmentTableText: '1 rendered rows\n[redacted] | — | [test recipient] | [created shipment reference]',
    });
    expect(safeDiagnosticLine(`Log payload: ${contact} ${token}`)).toBe('[redacted]');
    expect(JSON.stringify(failed)).not.toContain(contact);
    expect(JSON.stringify(failed)).not.toContain(token);
  } finally {
    stdout.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
