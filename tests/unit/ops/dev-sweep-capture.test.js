const { randomBytes } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');
const { accountKeys, journeyAccounts } = require('../../../scripts/deploy/dev-journey-accounts.cjs');
const { readServedSha } = require('../../../scripts/ci-hosted/dev-journeys.cjs');
const { compilePolicy, resolveArtifactRule } = require('../../../scripts/ops/ci/prune-actions-artifacts.js');
const sweep = require('../../../scripts/ci-hosted/dev-sweep-capture.cjs');
const { SCREENS, screenPath } = require('../../../scripts/ci-hosted/dev-sweep-browser.cjs');

const root = resolve(__dirname, '../../..');
const read = path => readFileSync(join(root, path), 'utf8');
const workflowText = read('.github/workflows/scheduled-security-health.yml');
const workflow = parse(workflowText);
const job = workflow.jobs['dev-sweep-capture'];
const jobText = JSON.stringify(job);
const sha = 'a'.repeat(40);
const projectRef = 'abcdefghijklmnopqrst';
const passingProof = () => ({
  checks: ['private_target_denial', 'controlled_public_probe', 'exact_test_cleanup'].map(id => ({ id, status: 'passed' })),
  failedTests: [],
});
const synthetic = () => randomBytes(24).toString('hex');

describe('DEV sweep capture workflow', () => {
  test('runs on manual dispatch from main in MasarX on free hosted runners only', () => {
    // No schedule maps to this lane.
    expect(workflow.on.workflow_dispatch.inputs.operation.options).toContain('dev-sweep-capture');
    expect(workflow.jobs.admit.steps[0].run).not.toMatch(/schedule:.*lane=dev-sweep-capture/);
    expect(job.if).toBe("needs.admit.outputs.lane == 'dev-sweep-capture' && needs.select-dev-target.outputs.route == format('managed:{0}', github.run_attempt) && github.repository == 'MasarX/masarx-platform'");
    expect(job['runs-on']).toBe('ubuntu-24.04');
    expect(job.environment).toEqual({ name: 'dev', deployment: false });
    expect(job['continue-on-error']).toBeUndefined();
    expect(job.concurrency).toEqual({ group: 'dev-release', 'cancel-in-progress': false });
  });

  test('uses least privilege, pinned actions and no install scripts', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(job.permissions).toEqual({ actions: 'read', contents: 'read' });
    expect(workflow.env.NPM_CONFIG_IGNORE_SCRIPTS).toBe('true');
    const deployPins = new Set(read('.github/workflows/main.yml').match(/uses: \S+@[a-f0-9]{40}/g));
    for (const { uses } of job.steps.filter(step => step.uses)) {
      if (uses.startsWith('./')) continue;
      expect(uses).toMatch(/^[\w-]+\/[\w-]+@[a-f0-9]{40}$/);
      expect(deployPins).toContain('uses: ' + uses);
    }
    expect(job.steps[0]).toMatchObject({ with: { ref: '${{ github.sha }}', 'persist-credentials': false } });
    expect(job.steps.find(step => step.run?.startsWith('npm ')).run).toBe('npm ci --ignore-scripts --no-audit --no-fund');
  });

  test('reads only the DEV sweep journey secret and the workflow token, in one step', () => {
    const secretSteps = job.steps.filter(step => JSON.stringify(step).includes('secrets.'));
    expect(secretSteps).toHaveLength(1);
    expect(secretSteps[0].run).toBe('node scripts/ci-hosted/dev-sweep-capture.cjs');
    expect(secretSteps[0].env).toMatchObject({
      DEV_SWEEP_JOURNEY_PASSWORDS: '${{ secrets.DEV_SWEEP_JOURNEY_PASSWORDS }}',
      GH_TOKEN: '${{ github.token }}',
    });
    expect(jobText.match(/secrets\.\w+/g)).toEqual(['secrets.DEV_SWEEP_JOURNEY_PASSWORDS']);
    expect(jobText).not.toMatch(/dev-api-caller-egress-receipt|dev-sweep-credentials|dev-sweep-users|\.cms\b/);
  });

  test('uploads one bounded artifact per run and keeps it for 7 days', () => {
    const uploads = job.steps.filter(step => step.uses?.startsWith('actions/upload-artifact@'));
    expect(uploads).toHaveLength(1);
    const [upload] = uploads;
    expect(upload.if).toBe("${{ !cancelled() && steps.sweep.outputs.evidence_ready == 'true' }}");
    expect(upload.with).toEqual({
      name: 'dev-sweep-capture-${{ github.run_id }}-${{ github.run_attempt }}',
      path: '${{ runner.temp }}/dev-sweep-capture/report.json\n${{ runner.temp }}/dev-sweep-capture/screens/*.png\n',
      'if-no-files-found': 'error',
      'include-hidden-files': false,
      'retention-days': 7,
    });
  });

  test('the artifact retention policy prunes sweep captures after 168 hours', () => {
    const policy = compilePolicy(require('../../../config/ci/actions-artifact-retention-policy.json'));
    const rule = resolveArtifactRule('dev-sweep-capture-123-1', policy);
    expect(rule).toMatchObject({ name: 'dev_sweep_capture', maxAgeHours: 168 });
    const days = job.steps.find(step => step.uses?.startsWith('actions/upload-artifact@')).with['retention-days'];
    expect(days * 24).toBe(rule.maxAgeHours);
    expect(resolveArtifactRule('dev-api-caller-proof-results-1-1', policy).name).toBe('default');
  });
});

describe('DEV sweep job context', () => {
  const context = {
    GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', GITHUB_REPOSITORY: 'MasarX/masarx-platform',
    GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: sha, GITHUB_RUN_ID: '9', GITHUB_RUN_ATTEMPT: '1',
    GITHUB_WORKFLOW_REF: 'MasarX/masarx-platform/.github/workflows/scheduled-security-health.yml@refs/heads/main',
  };

  test('accepts only a manual run of this workflow on main', () => {
    expect(sweep.isSweepCaptureWorkflow(context)).toBe(true);
    expect(sweep.isSweepCaptureWorkflow({ ...context, GITHUB_EVENT_NAME: 'schedule' })).toBe(false);
    for (const change of [
      { GITHUB_EVENT_NAME: 'pull_request_target' }, { GITHUB_REF: 'refs/heads/feature' },
      { GITHUB_REPOSITORY: 'example/other-repo' }, { RUNNER_ENVIRONMENT: 'other' },
      { GITHUB_WORKFLOW_REF: 'MasarX/masarx-platform/.github/workflows/main.yml@refs/heads/main' },
    ]) expect(sweep.isSweepCaptureWorkflow({ ...context, ...change })).toBe(false);
  });

  test('refuses an invalid context before reading the passwords and prints no secret', async () => {
    const secret = synthetic();
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await sweep.main({ ...context, GITHUB_REF: 'refs/heads/feature', DEV_SWEEP_JOURNEY_PASSWORDS: secret });
      expect(process.exitCode).toBe(1);
      expect(error).toHaveBeenCalledWith('DEV sweep capture failed during job context.');
      expect(log).not.toHaveBeenCalled();
      expect(JSON.stringify(error.mock.calls)).not.toContain(secret);
    } finally {
      process.exitCode = 0;
      error.mockRestore();
      log.mockRestore();
    }
  });

  test('derives the three DEV origins from configuration and rejects malformed values', () => {
    const env = {
      CONSOLE_V2_DEV_ORIGIN: 'https://console-v2.example.test', CLOUDFLARE_PAGES_PROJECT_LANDING: 'masarx-landing',
      DEV_WEB_ORIGINS: 'https://console-dev.example.test,https://portal-dev.example.test',
    };
    expect(sweep.sweepOrigins(env)).toEqual({
      landing: 'https://dev.masarx-landing.pages.dev',
      'console-v2': 'https://console-v2.example.test',
      portal: 'https://portal-dev.example.test',
    });
    expect(() => sweep.sweepOrigins({ ...env, CONSOLE_V2_DEV_ORIGIN: 'http://console-v2.example.test' })).toThrow();
    expect(() => sweep.sweepOrigins({ ...env, CLOUDFLARE_PAGES_PROJECT_LANDING: '../x' })).toThrow();
    expect(() => sweep.sweepOrigins({ ...env, DEV_WEB_ORIGINS: '' })).toThrow();
  });
});

describe('DEV API caller proof binding', () => {
  const run = (id, extra = {}) => ({
    id, head_branch: 'main', head_sha: sha, event: 'push', path: '.github/workflows/main.yml', ...extra,
  });
  const artifact = (runId, attempt, extra = {}) => ({
    name: `dev-api-caller-proof-results-${runId}-${attempt}`, expired: false, workflow_run: { id: runId, head_sha: sha }, ...extra,
  });
  const api = (runs, artifacts) => jest.fn(async path => {
    if (path.startsWith('/actions/workflows/main.yml/runs?branch=main&status=completed')) return { workflow_runs: runs };
    const id = Number(/^\/actions\/runs\/(\d+)\/artifacts/.exec(path)[1]);
    return { artifacts: artifacts[id] || [] };
  });

  test('selects the newest main deploy run with its own proof artifact and newest attempt', async () => {
    const reader = api([run(30), run(20, { head_branch: 'feature' }), run(10)], {
      30: [artifact(30, 1, { expired: true }), artifact(29, 1), { name: 'dev-signed-in-journeys-30-1' }],
      20: [artifact(20, 1)],
      10: [artifact(10, 1), artifact(10, 2), artifact(10, 3, { workflow_run: { id: 10, head_sha: 'b'.repeat(40) } })],
    });
    await expect(sweep.selectProof(reader)).resolves.toEqual({
      runId: '10', attempt: 2, sha, artifactName: 'dev-api-caller-proof-results-10-2',
    });
    expect(reader).not.toHaveBeenCalledWith(expect.stringMatching(/^\/actions\/runs\/20\//));
  });

  test('fails closed when no proof artifact exists', async () => {
    await expect(sweep.selectProof(api([run(10, { event: 'pull_request' }), run(9)], {})))
      .rejects.toThrow('No DEV API caller proof artifact on main');
    await expect(sweep.selectProof(async () => ({}))).rejects.toThrow(sweep.BindingError);
  });

  test('requires the proof job of the bound attempt to have passed', async () => {
    const proof = { runId: '10', attempt: 2 };
    const jobs = conclusion => jest.fn(async () => ({ jobs: [
      { name: 'unit', conclusion: 'success' }, { name: 'api-caller-proof', conclusion },
    ] }));
    const passing = jobs('success');
    await expect(sweep.requireProofJob(passing, proof)).resolves.toBeUndefined();
    expect(passing).toHaveBeenCalledWith('/actions/runs/10/attempts/2/jobs?per_page=100&page=1');
    await expect(sweep.requireProofJob(jobs('failure'), proof)).rejects.toThrow('DEV API caller proof job did not pass');
    await expect(sweep.requireProofJob(async () => ({ jobs: [] }), proof)).rejects.toThrow(sweep.BindingError);
  });

  test('accepts only a fully passing redacted proof', () => {
    expect(sweep.parseProof(JSON.stringify(passingProof()))).toEqual({ checks: 3, failedTests: 0 });
    const failing = [
      ['{', 'is unreadable'],
      [JSON.stringify({ checks: [] }), 'is malformed'],
      [JSON.stringify({ ...passingProof(), failedTests: ['api caller e2e rejects private targets'] }), 'has failed tests'],
      [JSON.stringify({ ...passingProof(), checks: passingProof().checks.slice(1) }), 'checks did not pass'],
      [JSON.stringify({ ...passingProof(), checks: [...passingProof().checks, { id: 'extra', status: 'passed' }] }),
        'checks did not pass'],
      [JSON.stringify({ ...passingProof(), checks: passingProof().checks.map((check, index) =>
        index ? check : { ...check, status: 'not_run' }) }), 'checks did not pass'],
    ];
    for (const [text, reason] of failing) expect(() => sweep.parseProof(text)).toThrow('DEV API caller proof ' + reason);
  });

  test('downloads the bound artifact with only the workflow token and fails closed when it is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dev-sweep-proof-'));
    const token = synthetic();
    const proof = { runId: '10', artifactName: 'dev-api-caller-proof-results-10-2' };
    try {
      const download = jest.fn(() => ({ status: 0 }));
      expect(() => sweep.downloadProof(proof, dir, { GH_TOKEN: token, PATH: '/bin', OTHER: 'x' }, download))
        .toThrow('DEV API caller proof artifact is missing');
      expect(download).toHaveBeenCalledWith('gh', ['run', 'download', '10', '--repo', 'MasarX/masarx-platform',
        '--name', proof.artifactName, '--dir', dir], expect.objectContaining({ stdio: 'ignore' }));
      expect(download.mock.calls[0][2].env).toEqual({ GH_TOKEN: token, PATH: '/bin', HOME: undefined });
      writeFileSync(join(dir, 'api-caller-proof-results.json'), JSON.stringify(passingProof()));
      expect(sweep.downloadProof(proof, dir, { GH_TOKEN: token }, download)).toContain('private_target_denial');
      expect(() => sweep.downloadProof(proof, dir, { GH_TOKEN: token }, () => ({ status: 1 }))).toThrow(sweep.BindingError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('DEV served build markers', () => {
  const origins = { 'console-v2': 'https://console-v2.example.test', portal: 'https://portal-dev.example.test' };
  const serve = files => jest.fn(async url => url.href in files
    ? new Response(files[url.href]) : new Response('', { status: 404 }));

  test('the shared marker reader accepts the Console V2 Worker path and keeps the run binding', async () => {
    const request = jest.fn(async () => new Response(sha + '\n'));
    await expect(readServedSha(origins['console-v2'], '__deploy/dev-build-41-1.txt', '41', sha, request)).resolves.toBe(sha);
    for (const marker of ['__deploy/dev-build-42-1.txt', 'static/dev-build-41-1.txt', '__deploy/stg-build-41-1.txt']) {
      await expect(readServedSha(origins['console-v2'], marker, '41', sha, request)).rejects.toThrow('Invalid DEV build binding');
    }
  });

  test('binds Console V2 and Portal to the proof run, allowing an earlier attempt after a failed-job rerun', async () => {
    const request = serve({
      'https://console-v2.example.test/__deploy/dev-build-10-2.txt': sha + '\n',
      'https://portal-dev.example.test/_next/static/dev-build-10-1.txt': sha + '\n',
    });
    const proof = { runId: '10', attempt: 2, sha };
    const served = await sweep.findServedMarkers(origins, proof, request);
    expect(served).toEqual({ 'console-v2': '__deploy/dev-build-10-2.txt', portal: '_next/static/dev-build-10-1.txt' });
    await expect(sweep.recheckServedMarkers(origins, proof, served, request)).resolves.toBeUndefined();
    await expect(sweep.recheckServedMarkers(origins, proof, served, serve({})))
      .rejects.toThrow('DEV console-v2 changed build during the sweep');
  });

  test('rejects a mismatched commit or a build that is no longer served', async () => {
    const proof = { runId: '10', attempt: 1, sha };
    await expect(sweep.findServedMarkers(origins, proof, serve({
      'https://console-v2.example.test/__deploy/dev-build-10-1.txt': 'b'.repeat(40) + '\n',
    }))).rejects.toThrow('DEV console-v2 does not serve the proven build');
    await expect(sweep.findServedMarkers(origins, proof, serve({
      'https://console-v2.example.test/__deploy/dev-build-10-1.txt': sha + '\n',
    }))).rejects.toThrow('DEV portal does not serve the proven build');
  });
});

describe('DEV sweep findings', () => {
  test('flags raw ids, catalog keys and error text but not ordinary copy', () => {
    const id = '3f2b8c1a-0d4e-4f6a-9b7c-1e2d3c4b5a69';
    expect(sweep.scanText(`Shipment ${id} ui.resourcePage.table.empty TypeError: x is undefined [object Object]`)).toEqual([
      { check: 'uuid', count: 1, samples: [] },
      { check: 'raw-key', count: 1, samples: ['ui.resourcePage.table.empty'] },
      { check: 'raw-error', count: 3, samples: ['TypeError', 'undefined', '[object Object]'] },
    ]);
    expect(sweep.scanText('Track shipment MX-1042 · dispatcher@sweep.invalid · dev.masarx.pages.dev · 3.5 kg')).toEqual([]);
    expect(sweep.scanText('شحنة قيد التوصيل')).toEqual([]);
  });

  test('reports the axe 24px target-size rule separately and redacts ids in selectors', () => {
    const violations = [
      { id: 'target-size', impact: 'serious', nodes: [{ target: ['button.icon'] }] },
      { id: 'color-contrast', impact: null,
        nodes: [{ target: ['#row-3f2b8c1a-0d4e-4f6a-9b7c-1e2d3c4b5a69'] }, { target: ['a'] }, { target: ['b'] }, { target: ['c'] }] },
    ];
    expect(sweep.axeFindings(violations)).toEqual([
      { check: 'target-size', rule: 'target-size', impact: 'serious', count: 1, samples: ['button.icon'] },
      { check: 'axe', rule: 'color-contrast', impact: null, count: 4, samples: ['#row-<uuid>', 'a', 'b'] },
    ]);
    expect(sweep.AXE_TAGS).toEqual(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']);
  });

  test('covers Landing, Console V2 and Portal signed out and signed in across the full matrix', () => {
    expect(sweep.LOCALES).toEqual(['en', 'ar']);
    expect(sweep.THEMES).toEqual(['light', 'dark']);
    expect(sweep.VIEWPORTS).toEqual({ desktop: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } });
    expect(Object.keys(SCREENS)).toEqual(sweep.APPS);
    for (const entries of Object.values(SCREENS)) expect(entries.some(entry => !entry.role)).toBe(true);
    for (const app of ['console-v2', 'portal']) expect(SCREENS[app].some(entry => entry.role)).toBe(true);
    const roles = new Set(Object.values(SCREENS).flat().map(entry => entry.role).filter(Boolean));
    for (const role of roles) expect(accountKeys).toContain(role);
    expect(SCREENS['console-v2']).toContainEqual({ screen: 'pickups', path: '/operate/pickups', role: 'dispatcher' });
    expect(screenPath('landing', 'ar', '/track/')).toBe('/ar/track/');
    expect(screenPath('portal', 'ar', '/')).toBe('/');
  });
});

describe('DEV sweep report', () => {
  const capture = (extra = {}) => {
    const base = { app: 'console-v2', screen: 'pickups', locale: 'ar', theme: 'dark', viewport: 'phone', ...extra };
    const id = sweep.captureId(base);
    return {
      id, path: '/operate/pickups', signedIn: true, state: 'denied', screenshot: `screens/${id}.png`,
      findings: [{ check: 'overflow', count: 1, samples: ['412px > 390px'] }], ...base,
    };
  };
  const report = captures => sweep.buildReport({
    captures, gaps: [{ app: 'portal', screen: 'dashboard', locale: 'ar', reason: 'locale-not-served' }],
    generatedAt: '2026-12-17T00:00:00.000Z', run: { id: '1', attempt: '1', sha },
    binding: { proofRunId: '10', proofAttempt: 2, sha },
  });

  test('validates each capture against the report schema', () => {
    expect(sweep.validateCapture(capture())).toEqual(capture());
    expect(sweep.validateCapture(capture({ app: 'landing', screen: 'home' })).id).toBe('landing-home-ar-dark-phone');
    for (const bad of [
      { ...capture(), id: 'other' }, { ...capture(), state: 'unknown' }, { ...capture(), path: 'https://x.test/' },
      { ...capture(), findings: [{ check: 'other', count: 1, samples: [] }] }, { ...capture(), error: 'Error: boom' },
      { ...capture(), screenshot: '../x.png' }, { ...capture({ locale: 'fr' }) },
    ]) expect(() => sweep.validateCapture(bad)).toThrow('Invalid DEV sweep capture');
  });

  test('summarizes findings, errors and gaps per check', () => {
    const value = report([capture(), { ...capture({ theme: 'light' }), error: 'axe', screenshot: null, findings: [] }]);
    expect(value).toMatchObject({
      schema: 'masarx.dev-sweep-capture.v1',
      matrix: { apps: ['landing', 'console-v2', 'portal'], locales: ['en', 'ar'], themes: ['light', 'dark'] },
      summary: { captures: 2, errors: 1, gaps: 1, findings: { overflow: 1, axe: 0, 'target-size': 0, uuid: 0 } },
    });
    expect(value.captures.map(entry => entry.id)).toEqual(['console-v2-pickups-ar-dark-phone', 'console-v2-pickups-ar-light-phone']);
  });

  test('never serializes a sweep credential, the workflow token or a session token', () => {
    const passwords = Object.fromEntries(accountKeys.map(key => [key, synthetic()]));
    const accounts = journeyAccounts(projectRef, JSON.stringify(passwords));
    const token = synthetic();
    const secrets = Object.values(accounts).flatMap(({ email, password }) => [email, password]).concat(token);
    const clean = sweep.serializeReport(report([capture()]), secrets);
    expect(JSON.parse(clean).summary.captures).toBe(1);
    for (const secret of secrets) expect(clean).not.toContain(secret);
    const leaks = [
      accounts.dispatcher.password, accounts.sender_user.email, token,
      ['eyJ' + 'a'.repeat(12), 'b'.repeat(12), 'c'.repeat(12)].join('.'),
    ];
    for (const leak of leaks) {
      const leaked = capture({ screen: 'leak' });
      leaked.findings = [{ check: 'raw-key', count: 1, samples: [leak] }];
      expect(() => sweep.serializeReport(report([leaked]), secrets)).toThrow('DEV sweep report contains a credential');
    }
  });

  test('the browser half keeps passwords in Node and never logs form values', () => {
    const source = read('scripts/ci-hosted/dev-sweep-browser.cjs');
    expect(source).not.toMatch(/\.fill\(|\.type\(|console\.|writeFile/);
    expect(source).toContain('password: decoy');
    const runner = read('scripts/ci-hosted/dev-sweep-capture.cjs');
    expect(runner).toMatch(/delete browserEnv\.DEV_SWEEP_JOURNEY_PASSWORDS;\n\s+delete browserEnv\.GH_TOKEN;/);
    expect(runner).not.toMatch(/writeFileSync\([^)]*accounts/);
  });
});
