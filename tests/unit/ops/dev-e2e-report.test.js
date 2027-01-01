const { spawnSync } = require('node:child_process');
const { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');
const { checkInstallPolicy } = require('../../../scripts/ci-hosted/install-policy.cjs');
const {
  isPreviewOrigin, anonymousSpecs, checkPreviews, runPreviewCheck, validateAnonymousReport,
} = require('../../../scripts/ci-hosted/dev-e2e-previews.cjs');
const DevE2EReporter = require('../../../scripts/ci-hosted/dev-e2e-reporter.cjs');
const { specs: journeySpecs, describeCase } = require('../../../scripts/ci-hosted/signed-in-journeys.cjs');

const root = resolve(__dirname, '../../..');
const workflowsDir = '.github/workflows';
const workflowPath = `${workflowsDir}/main.yml`;
const read = file => readFileSync(join(root, file), 'utf8');
const source = read(workflowPath);
const workflow = parse(source);
const job = workflow.jobs['e2e-report'];
const consoleOrigin = 'https://fixture-console-a1b2c3d4e-example-team.vercel.app';
const portalOrigin = 'https://fixture-portal-f5g6h7i8j-example-team.vercel.app';
const previews = [consoleOrigin, portalOrigin];

test.each([
  [true, true, []],
  [true, false, ['DEV_PORTAL_HEALTH_BYPASS']],
  [false, true, ['DEV_CONSOLE_HEALTH_BYPASS']],
  [false, false, ['DEV_CONSOLE_HEALTH_BYPASS', 'DEV_PORTAL_HEALTH_BYPASS']],
])('requires both preview credentials (Console %s, Portal %s)', (console, portal, missing) => {
  const step = job.steps.find(step => step.name === 'Require scoped DEV preview access');
  expect(step.env).toEqual({
    DEV_CONSOLE_HEALTH_BYPASS_CONFIGURED: "${{ secrets.DEV_CONSOLE_HEALTH_BYPASS != '' }}",
    DEV_PORTAL_HEALTH_BYPASS_CONFIGURED: "${{ secrets.DEV_PORTAL_HEALTH_BYPASS != '' }}",
  });
  const dir = mkdtempSync(join(tmpdir(), 'dev-preview-access-'));
  const summary = join(dir, 'summary');
  try {
    writeFileSync(summary, '');
    const result = spawnSync('bash', ['--noprofile', '--norc', '-c', step.run], {
      encoding: 'utf8',
      env: {
        ...process.env, GITHUB_STEP_SUMMARY: summary,
        DEV_CONSOLE_HEALTH_BYPASS_CONFIGURED: String(console),
        DEV_PORTAL_HEALTH_BYPASS_CONFIGURED: String(portal),
      },
    });
    expect(result.status).toBe(missing.length ? 1 : 0);
    expect(readFileSync(summary, 'utf8').match(/^DEV_\w+_HEALTH_BYPASS$/gm) ?? []).toEqual(missing);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DEV browser report fails closed and depends on both deploy jobs on main', () => {
  expect(job.needs).toEqual(['admit', 'select-dev-target', 'console', 'portal']);
  expect(job['continue-on-error']).toBeUndefined();
  expect(job.if).toBe("${{ needs.admit.outputs.lane == 'train' && !cancelled() && "
    + "needs.select-dev-target.result == 'success' && needs.select-dev-target.outputs.route == format('managed:{0}', github.run_attempt) && needs.console.result == 'success' && needs.portal.result == 'success' }}");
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
  expect(job.concurrency).toEqual({ group: 'dev-e2e-report', 'cancel-in-progress': false });
  const otherJobs = Object.values(workflow.jobs).filter(candidate => candidate !== job);
  expect(otherJobs.map(candidate => candidate.concurrency?.group)).not.toContain(job.concurrency.group);
  const origins = {
    CONSOLE_BASE_URL: '${{ needs.console.outputs.preview_origin }}',
    PORTAL_BASE_URL: '${{ needs.portal.outputs.preview_origin }}',
  };
  const markers = {
    CONSOLE_BUILD_MARKER: '${{ needs.console.outputs.served_build_marker }}',
    PORTAL_BUILD_MARKER: '${{ needs.portal.outputs.served_build_marker }}',
  };
  expect(job.steps.find(step => step.id === 'previews')).toMatchObject({
    env: { ...origins, ...markers,
      DEV_CONSOLE_HEALTH_BYPASS: '${{ secrets.DEV_CONSOLE_HEALTH_BYPASS }}',
      DEV_PORTAL_HEALTH_BYPASS: '${{ secrets.DEV_PORTAL_HEALTH_BYPASS }}' },
    run: 'node scripts/ci-hosted/dev-e2e-previews.cjs prepare',
  });
  const browser = job.steps.find(step => step.run?.includes('playwright.dev-report.config.ts'));
  expect(browser.env).toEqual({
    ...origins, E2E_PREVIEW_COOKIE_FILE: '${{ runner.temp }}/dev-e2e-preview-state.json', E2E_REQUIRE_BASE_URLS: 'true',
  });
  expect(browser.run.endsWith('> /dev/null 2>&1')).toBe(true);
  expect(job.steps.find(step => step.id === 'report')).toMatchObject({
    env: { ...origins, ...markers }, run: 'node scripts/ci-hosted/dev-e2e-previews.cjs verify',
  });
  const credentialSteps = job.steps.filter(step => JSON.stringify(step).includes('secrets.'));
  expect(credentialSteps.map(step => step.name)).toEqual([
    'Require scoped DEV preview access', 'Verify and open the two DEV preview sessions',
  ]);
  expect(workflow.jobs['select-dev-target'].outputs).toEqual({ route: '${{ steps.select.outputs.route }}' });
  for (const name of ['console', 'portal']) {
    expect(job.needs).toContain(name);
    expect(workflow.jobs[name].outputs.served_build_marker).toBe('${{ steps.deploy.outputs.served_build_marker }}');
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
  const newContext = jest.fn();
  for (const origin of rejected) {
    expect(isPreviewOrigin(origin)).toBe(false);
    await expect(checkPreviews('prepare', { CONSOLE_BASE_URL: consoleOrigin, PORTAL_BASE_URL: origin }, newContext))
      .rejects.toThrow('Invalid DEV preview origins');
  }
  expect(newContext).not.toHaveBeenCalled();
});

function fixtureEnv(dir) {
  return {
    CONSOLE_BASE_URL: consoleOrigin, PORTAL_BASE_URL: portalOrigin,
    CONSOLE_BUILD_MARKER: '_next/static/dev-build-19-1.txt', PORTAL_BUILD_MARKER: '_next/static/dev-build-19-1.txt',
    DEV_CONSOLE_HEALTH_BYPASS: 'synthetic-console-bypass', DEV_PORTAL_HEALTH_BYPASS: 'synthetic-portal-bypass',
    GITHUB_RUN_ID: '19', GITHUB_SHA: 'a'.repeat(40), RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: join(dir, 'summary'),
  };
}

function previewContexts(env, { redirect, sha = env.GITHUB_SHA, refuse = false, insecure = false } = {}) {
  const contexts = [];
  const requests = [];
  const newContext = jest.fn(async ({ storageState }) => {
    const context = { cookies: [...storageState.cookies], dispose: jest.fn(async () => {}) };
    context.storageState = async () => ({ cookies: context.cookies });
    context.get = async (url, options) => {
      const target = new URL(url);
      requests.push([target.origin, options]);
      if (options.headers['x-vercel-set-bypass-cookie']) {
        if (refuse) return { status: () => 401, headers: () => ({}) };
        context.cookies.push({
          name: 'fixture', value: 'synthetic-cookie', domain: '.' + target.hostname,
          path: '/', secure: !insecure, httpOnly: true, expires: -1, sameSite: 'Lax',
        });
        return { status: () => 307, headers: () => ({ location: redirect || target.pathname }) };
      }
      return { status: () => context.cookies.length ? 200 : 401, text: async () => sha + '\n' };
    };
    contexts.push(context);
    return context;
  });
  return { newContext, requests, contexts };
}

function completeReport() {
  return { status: 'passed', failedSpecs: [], specs: Object.values(anonymousSpecs).map(spec =>
    ({ spec, passed: 5, failed: 0, skipped: 0, incomplete: 0 })) };
}

test('uses each bypass header once and verifies the same held publications on cookies alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-preview-binding-'));
  const env = fixtureEnv(dir);
  const { newContext, requests, contexts } = previewContexts(env);
  try {
    await checkPreviews('prepare', env, newContext);
    const state = JSON.parse(readFileSync(join(dir, 'dev-e2e-preview-state.json'), 'utf8'));
    expect(state.cookies.map(cookie => cookie.domain)).toEqual(previews.map(origin => new URL(origin).hostname));
    expect(JSON.stringify(state)).not.toContain(env.DEV_CONSOLE_HEALTH_BYPASS);
    expect(JSON.stringify(state)).not.toContain(env.DEV_PORTAL_HEALTH_BYPASS);
    const summary = '## DEV browser report\n';
    writeFileSync(join(dir, 'dev-e2e-report.json'), JSON.stringify(completeReport()));
    writeFileSync(join(dir, 'dev-e2e-summary.md'), summary);
    const final = previewContexts(env);
    await checkPreviews('verify', env, final.newContext);
    expect(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')).toBe(summary);
    const changed = previewContexts(env, { sha: 'b'.repeat(40) });
    await expect(checkPreviews('verify', env, changed.newContext)).rejects.toThrow('DEV build marker mismatch');
    const [, initialConsole, , initialPortal] = requests;
    expect(requests.map(([origin, options]) => [origin, options.headers['x-vercel-protection-bypass']])).toEqual([
      [consoleOrigin, env.DEV_CONSOLE_HEALTH_BYPASS], [consoleOrigin, undefined],
      [portalOrigin, env.DEV_PORTAL_HEALTH_BYPASS], [portalOrigin, undefined],
    ]);
    expect(final.requests).toEqual([initialConsole, initialPortal]);
    expect(final.newContext.mock.calls.map(([options]) => options.storageState.cookies.map(cookie => cookie.domain)))
      .toEqual(previews.map(origin => [new URL(origin).hostname]));
    for (const [, options] of requests) expect(options.maxRedirects).toBe(0);
    for (const context of [...contexts, ...final.contexts]) expect(context.dispose).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  [{ redirect: portalOrigin + '/login' }, 'Invalid DEV preview access redirect', 307, 1],
  [{ redirect: 'https://vercel.com/login?next=%2F' }, 'Invalid DEV preview access redirect', 307, 1],
  [{ refuse: true }, 'Invalid DEV preview access redirect', 401, 1],
  [{ insecure: true }, 'Invalid DEV preview access cookie', 307, 1],
  [{ sha: 'b'.repeat(40) }, 'DEV build marker mismatch', 200, 2],
])('holds the report on invalid protected publication (%j)', async (options, error, status, count) => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-preview-binding-'));
  const env = fixtureEnv(dir);
  const { newContext, requests } = previewContexts(env, options);
  try {
    await expect(checkPreviews('prepare', env, newContext))
      .rejects.toThrow(`${error} (preview=console, HTTP status=${status})`);
    expect(requests.map(([origin, request]) => [origin, request.maxRedirects]))
      .toEqual(Array.from({ length: count }, () => [consoleOrigin, 0]));
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prints only the fixed preview reason, surface and status on a rejected bypass redirect', async () => {
  const env = fixtureEnv(tmpdir());
  const location = `${portalOrigin}/login?value=${env.DEV_CONSOLE_HEALTH_BYPASS}`;
  const { newContext } = previewContexts(env, { redirect: location });
  const log = { error: jest.fn() };
  await expect(runPreviewCheck('prepare', env, newContext, log)).resolves.toBe(false);
  expect(log.error.mock.calls).toEqual([[
    'DEV preview binding failed. Invalid DEV preview access redirect (preview=console, HTTP status=307)',
  ]]);
  const [line] = log.error.mock.calls[0];
  for (const value of [consoleOrigin, portalOrigin, location, env.DEV_CONSOLE_HEALTH_BYPASS, 'synthetic-cookie']) {
    expect(line).not.toContain(value);
  }
});

test('redacts provider errors while identifying the failed Portal preview', async () => {
  const env = fixtureEnv(tmpdir());
  const { newContext } = previewContexts(env);
  const context = await newContext({ storageState: { cookies: [], origins: [] } });
  newContext.mockResolvedValueOnce(context);
  newContext.mockRejectedValueOnce(new Error(`${portalOrigin} ${env.DEV_PORTAL_HEALTH_BYPASS}`));
  const log = { error: jest.fn() };
  await expect(runPreviewCheck('prepare', env, newContext, log)).resolves.toBe(false);
  expect(log.error.mock.calls).toEqual([[
    'DEV preview binding failed. DEV preview request failed (preview=portal, HTTP status=unavailable)',
  ]]);
});

test('requires five executed cases per fixed spec and accepts redacted failing-case counts', () => {
  const complete = completeReport();
  expect(() => validateAnonymousReport(complete)).not.toThrow();
  const [consoleResults, portalResults] = complete.specs;
  const failing = { ...complete, status: 'failed', failedSpecs: [consoleResults.spec],
    specs: [{ ...consoleResults, passed: 4, failed: 1 }, portalResults] };
  expect(() => validateAnonymousReport(failing)).not.toThrow();
  for (const row of [
    { ...consoleResults, passed: 0 }, { ...consoleResults, passed: 4, skipped: 1 },
    { ...consoleResults, passed: 4, incomplete: 1 }, { ...consoleResults, passed: 6 },
    { ...consoleResults, passed: '5' }, { ...portalResults }, { ...consoleResults, diagnostics: 'private' },
  ]) {
    expect(() => validateAnonymousReport({ ...complete, specs: [row, portalResults] })).toThrow();
  }
  expect(() => validateAnonymousReport({ ...failing, status: 'passed' })).toThrow();
});

test('DEV browser report uses the locked install policy and uploads only the redacted report', () => {
  expect(workflow.env.NPM_CONFIG_IGNORE_SCRIPTS).toBe('true');
  expect(job.steps).toContainEqual({
    name: 'Install locked dependencies',
    uses: './.github/actions/ci-workspace-dependencies',
    with: { fresh: 'true' },
  });
  const stepIndex = name => job.steps.findIndex(step => step.name === name);
  expect(stepIndex('Require scoped DEV preview access')).toBeLessThan(stepIndex('Install locked dependencies'));
  expect(stepIndex('Install lockfile-selected Chromium')).toBeLessThan(stepIndex('Verify and open the two DEV preview sessions'));
  expect(stepIndex('Verify and open the two DEV preview sessions')).toBeLessThan(stepIndex('Run anonymous Console and Portal specs'));
  expect(job.steps.find(step => step.id === 'report').if)
    .toBe("${{ !cancelled() && steps.previews.outcome == 'success' }}");
  expect(job.steps.find(step => step.name === 'Remove temporary preview session').if).toBe('always()');
  expect(checkInstallPolicy(new Map([[workflowPath, source]]))).toEqual([]);
  const actions = job.steps.filter(step => step.uses);
  expect(actions.map(step => step.uses)).toEqual([
    expect.stringMatching(/^actions\/checkout@[a-f0-9]{40}$/),
    expect.stringMatching(/^actions\/setup-node@[a-f0-9]{40}$/),
    './.github/actions/ci-workspace-dependencies',
    './.github/actions/ci-chromium-dependencies',
    expect.stringMatching(/^actions\/upload-artifact@[a-f0-9]{40}$/),
  ]);
  expect(actions[1].with).toEqual({ 'node-version-file': '.nvmrc', 'package-manager-cache': false });
  expect(actions[3]).toEqual({
    name: 'Install lockfile-selected Chromium',
    uses: './.github/actions/ci-chromium-dependencies',
  });
  expect(actions[4].if).toBe("${{ !cancelled() && steps.report.outcome == 'success' }}");
  expect(actions[4].with).toEqual({
    name: 'dev-e2e-playwright-report',
    path: '${{ runner.temp }}/dev-e2e-report.json',
    'if-no-files-found': 'error',
    'retention-days': 1,
    'include-hidden-files': false,
  });
  const config = read('playwright.dev-report.config.ts');
  expect(config).toContain('trace: "off", screenshot: "off", video: "off"');
  expect(config).toContain('storageState: process.env.E2E_PREVIEW_COOKIE_FILE');
  expect(config).not.toContain('extraHTTPHeaders');
  expect(config).toContain('summaryPath: join(process.env.RUNNER_TEMP, "dev-e2e-summary.md")');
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
      timeout: 9_000,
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
}, 15_000);

test('normalizes fixed categories without exposing unknown error text', () => {
  const { describeCase } = require('../../../scripts/ci-hosted/signed-in-journeys.cjs');
  expect(describeCase({
    spec: journeySpecs[0],
    title: 'finance viewer can open the Console Dashboard',
    variant: 'desktop-light',
    outcome: 'failed',
    error: { message: 'SIGN_IN_FAILED/SHELL_NOT_READY' },
  })).toMatchObject({ failureCategory: 'SIGN_IN_FAILED/SHELL_NOT_READY' });
  const result = describeCase({
    spec: journeySpecs[2],
    title: 'Portal sender sees the loaded shipment list (rows)',
    variant: 'desktop-light',
    outcome: 'failed',
    error: { message: 'Error: private sentinel text' },
  });
  expect(result).toMatchObject({ failureCategory: 'UNKNOWN' });
  expect(JSON.stringify(result)).not.toContain('sentinel');
});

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
    expect(safeDiagnosticLine('TimeoutError: locator.click: Timeout 15000ms exceeded.'))
      .toBe('TimeoutError: locator.click: Timeout 15000ms exceeded.');
    expect(safeDiagnosticLine(`Error: locator.click: Error: strict mode violation: getByText('${contact}')`))
      .toBe('Error: locator.click: Error: strict mode violation: [redacted]');
    expect(JSON.stringify(failed)).not.toContain(contact);
    expect(JSON.stringify(failed)).not.toContain(token);
  } finally {
    stdout.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
