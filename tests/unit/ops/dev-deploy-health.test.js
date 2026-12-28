const { spawnSync } = require('node:child_process');
const { mkdtempSync, readdirSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');
const {
  checkHealth, readPublication, recordPublication, restoreWorker, runHealth,
} = require('../../../scripts/deploy/dev-health.cjs');
const { restoreDevAlias } = require('../../../scripts/ops/vercel/validate-build');

const root = resolve(__dirname, '../../..');
const workflows = join(root, '.github/workflows');
const deploy = parse(readFileSync(join(workflows, 'deploy.yml'), 'utf8'));
const origin = `https://${['console-dev', 'fixture', 'invalid'].join('.')}`;

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test.each(['console', 'portal'])('sets the %s dev job limit from its timed deploy sample', (name) => {
  const { deploy: { web_deploy_sample: sample } } = require('../../../.github/ci-timings.json');
  const minutes = Math.ceil(sample.jobs[name].p95_minutes * 1.25);
  expect(deploy.jobs[name]['timeout-minutes']).toContain(` || ${minutes} }}`);
});

test('checks only dev deployments from main, after every deploy job and the renderer check', () => {
  const job = deploy.jobs['dev-health'];
  expect(job.environment).toEqual({ name: 'dev', deployment: false });
  expect(job.needs).toEqual(['database', 'label-render-probe', 'console', 'console-v2', 'portal', 'landing', 'ingress']);
  expect(job.if).toContain("inputs.environment == 'dev' && github.ref == 'refs/heads/main'");
  for (const name of job.needs.filter(name => name !== 'label-render-probe')) {
    expect(job.if).toContain(`needs.${name}.outputs.publication != ''`);
  }
  expect(deploy.concurrency).toMatchObject({ 'cancel-in-progress': false });
  expect(job.steps.at(-1).env).not.toHaveProperty('DEV_WEB_ORIGINS');
  expect(Object.values(job.steps.at(-1).env)).not.toContain('${{ toJSON(needs) }}');
});

test('the DEV health job never receives a Supabase management credential', () => {
  const job = deploy.jobs['dev-health'];
  const bindings = JSON.stringify({ inheritedEnv: deploy.env, job });
  expect(bindings.match(/\bSUPABASE_\w*(?:ACCESS|MANAGEMENT)\w*TOKEN\b/i)).toBeNull();
  expect(bindings).not.toMatch(/toJSON\(\s*secrets\s*\)/i);
});

test('only the database receipt step binds the preview bypass in the database job', () => {
  const database = deploy.jobs.database;
  const producer = database.steps.find(step => step.id === 'database-receipt');
  const consumer = deploy.jobs['dev-health'].steps.find(step => step.run === 'node scripts/deploy/dev-health.cjs check');
  const secret = '${{ secrets.DEV_CONSOLE_HEALTH_BYPASS }}';
  expect(producer.env.DEV_CONSOLE_HEALTH_BYPASS).toBe(secret);
  expect(consumer.env.DEV_CONSOLE_HEALTH_BYPASS).toBe(secret);
  expect(JSON.stringify({ env: database.env, steps: database.steps.filter(step => step !== producer) }))
    .not.toContain('DEV_CONSOLE_HEALTH_BYPASS');
  expect(producer.if).toContain("env.DEPLOY_ENV == 'dev'");
  expect(database.outputs.publication).toBe('${{ steps.database-receipt.outputs.publication }}');
  expect(consumer.env.DATABASE_PUBLICATION).toBe('${{ needs.database.outputs.publication }}');
});

test('DEV database jobs run in sequence, including when the label probe fails or skips', () => {
  const ordered = ['database', 'label-render-probe', 'console-v2', 'dev-health', 'api-caller-proof', 'signed-in-journeys'];
  for (const [index, job] of ordered.slice(1).entries()) {
    expect([deploy.jobs[job].needs].flat()).toContain(ordered[index]);
  }
  expect(deploy.jobs['console-v2'].if).toContain('!cancelled()');
  expect(deploy.jobs['console-v2'].if).not.toMatch(/needs\.label-render-probe|success\(\)/);
});

test('DEV apply, diagnostics and manual database jobs share the non-cancelling release queue', () => {
  const lock = { group: 'dev-release', 'cancel-in-progress': false, queue: 'max' };
  const deployLock = {
    group: `\${{ (inputs.environment || 'dev') == 'dev' && '${lock.group}' || format('deploy-run-{0}', github.run_id) }}`,
    'cancel-in-progress': false,
  };
  const backendBinding = /\b(?:vars|secrets)\s*(?:\.\s*|\[\s*['"])\w*(?:SUPABASE_\w+|DATABASE_URL\w*|DEV_SWEEP_JOURNEY_PASSWORDS)\b/i;
  const candidates = readdirSync(workflows).filter(file => /\.ya?ml$/i.test(file))
    .map(file => [file, parse(readFileSync(join(workflows, file), 'utf8'))]);
  const databaseWorkflows = candidates.filter(([, workflow]) => {
    const targets = workflow.on?.workflow_dispatch?.inputs?.environment?.options ?? [];
    return Object.values(workflow.jobs).some(job => {
      const environment = job.environment?.name ?? job.environment ?? '';
      const targetsDev = environment === 'dev' || (environment.includes('inputs.environment') &&
        (environment.includes("'dev'") || targets.includes('dev')));
      if (!targetsDev) return false;
      const steps = job.steps ?? [];
      const bindings = [workflow.env, job.env, ...steps.flatMap(step => [step.env, step.with])]
        .flatMap(values => Object.values(values ?? {}));
      return [...bindings, ...steps.map(step => step.run)].some(value => backendBinding.test(value));
    });
  });
  expect(Object.fromEntries(databaseWorkflows.map(([file, workflow]) => [file, workflow.concurrency])))
    .toEqual({
      ...Object.fromEntries(databaseWorkflows.map(([file]) => [file, lock])),
      'deploy.yml': deployLock,
    });
});

test('the DEV Edge startup probe binds to the completed Tier 3 deploy', () => {
  const workflow = parse(readFileSync(join(workflows, 'dev-edge-startup.yml'), 'utf8'));
  const probe = workflow.jobs.startup.steps.find(step => step.run?.includes('verify-dev-edge-startup.cjs'));
  expect(probe.run).toContain('workflows/nightly.yml/runs?branch=main&status=completed&per_page=1');
  expect(probe.run).toContain('.head_branch == "main"');
  expect(probe.run).toContain('IN("promote-dev / database", "tier3 / promote-dev / database")');
});

test('keeps deploy workflow permissions read-only', () => {
  expect(deploy.permissions).toEqual({ contents: 'read' });
  expect(Object.fromEntries(Object.entries(deploy.jobs)
    .filter(([, job]) => job.permissions).map(([name, job]) => [name, job.permissions])))
    .toEqual({
      database: { actions: 'read', attestations: 'read', checks: 'read', contents: 'read' },
      console: { actions: 'read', contents: 'read' },
      'console-v2': { actions: 'read', contents: 'read' },
      'console-v2-stg': { actions: 'read', contents: 'read' },
      portal: { actions: 'read', contents: 'read' },
      landing: { actions: 'read', contents: 'read' },
      'landing-stg': { actions: 'read', contents: 'read' },
    });
});

test('accepts a main page after a same-origin redirect and an API health response with status 200', async () => {
  const request = jest.fn()
    .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: '/sign-in' } }))
    .mockResolvedValueOnce(new Response('sign-in'))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  await checkHealth({ origin }, request);
  await checkHealth({ origin, path: '/healthz' }, request);
  expect(request.mock.calls.map(([url]) => url.pathname)).toEqual(['/', '/sign-in', '/healthz']);
  expect(request.mock.calls[2][1]).toMatchObject({ redirect: 'manual', signal: expect.any(AbortSignal) });
});

test('requests the web root as a document so the Console V2 SPA fallback can serve it', async () => {
  const request = jest.fn(async (_url, { headers }) =>
    new Response(null, { status: headers?.Accept === 'text/html' ? 200 : 404 }));
  await expect(checkHealth({ origin }, request, jest.fn())).resolves.toBeUndefined();
  expect(request.mock.calls.map(([url]) => url.pathname)).toEqual(['/']);
});

test('backs off and stops after three failures without exposing the address or following an external redirect', async () => {
  const request = jest.fn()
    .mockRejectedValueOnce(new Error(`Could not reach ${origin}`))
    .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: `${origin.replace('console', 'other')}/` } }));
  const wait = jest.fn();
  await expect(checkHealth({ origin }, request, wait)).rejects.toThrow(/^cross-origin-redirect$/);
  expect(wait.mock.calls).toEqual([[5000], [15000]]);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls.every(([url]) => url.origin === origin)).toBe(true);
});

test.each([
  ['invalid-redirect', 'https://['],
  ['credentialed-redirect', origin.replace('://', '://fixture-user@')],
  ['redirect-limit', '/sign-in'],
])('reports %s for a rejected redirect', async (reason, location) => {
  const request = jest.fn(async () => new Response(null, { status: 302, headers: { location } }));
  await expect(checkHealth({ origin }, request, jest.fn())).rejects.toHaveProperty('message', reason);
});

function publicationFixture(surface, publication, key = 'fixture-key') {
  const directory = mkdtempSync(join(tmpdir(), 'dev-health-'));
  const env = { GITHUB_RUN_ID: '17', GITHUB_RUN_ATTEMPT: '2', GITHUB_OUTPUT: join(directory, 'output') };
  try {
    recordPublication(surface, publication, key, env);
    return { env, receipt: readFileSync(env.GITHUB_OUTPUT, 'utf8').trim().slice('publication='.length) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('the database handoff is encrypted and authenticated for the current run', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dev-database-receipt-'));
  const env = {
    GITHUB_RUN_ID: '17',
    GITHUB_RUN_ATTEMPT: '2',
    DEV_CONSOLE_HEALTH_BYPASS: 'fixture-preview-bypass',
  };
  const projectRef = 'a'.repeat(20);
  const apiKey = ['sb', 'publishable', 'fixture'].join('_');
  const target = { origin: `https://${projectRef}.supabase.co`, path: '/auth/v1/health', apiKey };
  const outputPath = join(directory, 'output');
  try {
    const producer = spawnSync(process.execPath, ['scripts/deploy/dev-health.cjs', 'database'], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...env,
        DEPLOY_ENV: 'dev',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_OUTPUT: outputPath,
        SUPABASE_PROJECT_REF: projectRef,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: apiKey,
      },
    });
    expect(producer).toMatchObject({ status: 0, stdout: '', stderr: '' });
    const output = readFileSync(outputPath, 'utf8');
    expect(output).toMatch(/^publication=2\.[\w-]+\n$/);
    const receipt = output.trim().slice('publication='.length);
    const [attempt, sealed] = receipt.split('.');
    const envelope = Buffer.from(sealed, 'base64url');
    const secret = env.DEV_CONSOLE_HEALTH_BYPASS;
    for (const value of [secret, projectRef, apiKey]) {
      expect(output).not.toContain(value);
      expect(envelope.includes(value)).toBe(false);
    }
    expect(readPublication('database', receipt, secret, env)).toEqual(target);
    expect(() => readPublication('database', receipt, secret, { ...env, GITHUB_RUN_ID: '18' })).toThrow();

    const request = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('healthy'));
    const log = { log: jest.fn(), error: jest.fn() };
    await expect(runHealth({ ...env, DATABASE_PUBLICATION: receipt }, log)).resolves.toBe(true);
    expect(request.mock.calls[0][0].href).toBe(target.origin + target.path);
    expect(request.mock.calls[0][1].headers).toEqual({ apikey: apiKey });
    expect(log.log.mock.calls).toEqual([['database health=passed']]);

    envelope[envelope.length - 1] ^= 1;
    const tampered = `${attempt}.${envelope.toString('base64url')}`;
    await expect(runHealth({ ...env, DATABASE_PUBLICATION: tampered }, log)).resolves.toBe(false);
    await expect(runHealth({ ...env, DATABASE_PUBLICATION: receipt, DEV_CONSOLE_HEALTH_BYPASS: 'wrong-key' }, log))
      .resolves.toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls).toEqual([
      ['database health=unreadable-publication'],
      ['database health=unreadable-publication'],
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('logs only surface outcomes and skips publication receipts from other attempts', async () => {
  const key = 'fixture-key';
  const { env, receipt } = publicationFixture('landing', { origin }, key);
  expect(receipt).not.toContain(origin);
  expect(readPublication('landing', receipt, key, env)).toEqual({ origin });
  expect(readPublication('landing', receipt, key, { ...env, GITHUB_RUN_ATTEMPT: '3' })).toBeNull();
  expect(() => readPublication('portal', receipt, key, env)).toThrow();
  const request = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('healthy'));
  const log = { log: jest.fn(), error: jest.fn() };
  const deployment = { ...env, LANDING_PUBLICATION: receipt, CLOUDFLARE_API_TOKEN: key };
  await expect(runHealth(deployment, log)).resolves.toBe(true);
  expect(log.log.mock.calls).toEqual([['landing health=passed']]);
  await expect(runHealth({ ...deployment, DEPLOY_FAILED: 'true' }, log)).resolves.toBe(false);
  expect(log.log.mock.calls.at(-1)).toEqual(['landing rollback=unavailable']);
  expect(log.error).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(1);
});

test('a failed-job rerun cannot report earlier publications as healthy', async () => {
  const key = 'fixture-key';
  const { env, receipt } = publicationFixture('landing', { origin }, key);
  const directory = mkdtempSync(join(tmpdir(), 'dev-health-summary-'));
  const summary = join(directory, 'summary.md');
  const request = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('healthy'));
  const log = { log: jest.fn(), error: jest.fn() };
  try {
    await expect(runHealth({
      ...env, GITHUB_RUN_ATTEMPT: '3', GITHUB_STEP_SUMMARY: summary,
      LANDING_PUBLICATION: receipt, CLOUDFLARE_API_TOKEN: key,
    }, log)).resolves.toBe(false);
    expect(readFileSync(summary, 'utf8')).toContain('| landing | failed (stale-publication) | unavailable |');
    expect(readFileSync(summary, 'utf8')).toContain('Needs an operator: landing.');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  expect(request).not.toHaveBeenCalled();
  expect(log.error.mock.calls).toEqual([['landing health=stale-publication']]);
  expect(log.log.mock.calls).toEqual([['landing rollback=unavailable']]);
});

test('fails if no surface was published', async () => {
  const log = { log: jest.fn(), error: jest.fn() };
  await expect(runHealth({ GITHUB_RUN_ATTEMPT: '1' }, log)).resolves.toBe(false);
  expect(log.error.mock.calls).toEqual([['health=no-publications']]);
});

test.each([
  ['a placeholder page', () => new Response('<html>ok</html>')],
  ['a not-ready response', () => Response.json({ ok: false })],
])('rejects HTTP 200 from /healthz with %s', async (_case, respond) => {
  const request = jest.fn(async () => respond());
  await expect(checkHealth({ origin, path: '/healthz' }, request, jest.fn())).rejects.toThrow(/^invalid-health-response$/);
  expect(request).toHaveBeenCalledTimes(3);
});

const responseBody = 'private response body';
test.each([
  ['http-503', () => new Response(responseBody, { status: 503 })],
  ['timeout', () => { throw new DOMException(origin, 'TimeoutError'); }],
  ['request-failed', () => { throw new Error(`Could not reach ${origin}`); }],
  ['cross-origin-redirect', () => new Response(null, {
    status: 302, headers: { location: `${origin.replace('console', 'other')}/` },
  })],
])('logs a failed probe as %s and records the rollback gap without printing request data', async (reason, respond) => {
  jest.useFakeTimers();
  const key = 'fixture-key';
  const { env, receipt } = publicationFixture('landing', { origin }, key);
  const request = jest.spyOn(global, 'fetch').mockImplementation(async () => respond());
  const log = { log: jest.fn(), error: jest.fn() };
  const outcome = runHealth({ ...env, LANDING_PUBLICATION: receipt, CLOUDFLARE_API_TOKEN: key }, log);
  await jest.advanceTimersByTimeAsync(20_000);
  await expect(outcome).resolves.toBe(false);
  expect(request).toHaveBeenCalledTimes(3);
  expect(log.error.mock.calls).toEqual([[`landing health=failed reason=${reason}`]]);
  expect(log.error.mock.calls.flat().some(line => line.includes(responseBody) || line.includes('://'))).toBe(false);
  expect(log.log.mock.calls).toEqual([['landing rollback=unavailable']]);
});

const rollbackId = '10000000-0000-4000-8000-000000000003';
const rollbackTraffic = versionId => [{ version_id: versionId, percentage: 100 }];

test('restores the replaced Worker version only while the failed candidate is still active', async () => {
  const previous = 'a'.repeat(8) + '-aaaa-aaaa-aaaa-' + 'a'.repeat(12);
  const candidate = previous.replaceAll('a', 'b');
  const version = version_id => ({ deployments: [{ versions: [{ version_id, percentage: 100 }] }] });
  const cf = jest.fn().mockResolvedValueOnce(version(candidate)).mockResolvedValueOnce({ id: rollbackId })
    .mockResolvedValueOnce({ id: rollbackId, versions: rollbackTraffic(previous) });
  await expect(restoreWorker({ previous, candidate }, cf)).resolves.toBe('restored');
  expect(cf.mock.calls).toEqual([
    ['/deployments'],
    ['/deployments', { strategy: 'percentage', versions: rollbackTraffic(previous) }],
    ['/deployments/' + rollbackId],
  ]);
  const different = jest.fn().mockResolvedValue(version(previous.replaceAll('a', 'c')));
  await expect(restoreWorker({ previous, candidate }, different)).rejects.toThrow('Active Worker version changed');
  expect(different).toHaveBeenCalledTimes(1);
});

test.each([
  ['no deployment ID', null, false],
  ['different deployment ID', '10000000-0000-4000-8000-000000000004', false],
  ['different Worker version', rollbackId, true],
])('fails closed when rollback returns %s', async (_case, readbackId, wrongVersion) => {
  const previous = 'a'.repeat(8) + '-aaaa-aaaa-aaaa-' + 'a'.repeat(12);
  const candidate = previous.replaceAll('a', 'b');
  const cf = jest.fn()
    .mockResolvedValueOnce({ deployments: [{ versions: rollbackTraffic(candidate) }] })
    .mockResolvedValueOnce(readbackId ? { id: rollbackId } : {})
    .mockResolvedValueOnce({ id: readbackId, versions: rollbackTraffic(wrongVersion ? candidate : previous) });
  await expect(restoreWorker({ previous, candidate }, cf)).rejects.toThrow('Could not confirm the restored Worker version');
  const paths = ['/deployments', '/deployments'];
  if (readbackId) paths.push('/deployments/' + rollbackId);
  expect(cf.mock.calls.map(([path]) => path)).toEqual(paths);
});

test.each([
  { failure: null },
  { failure: 'ingress-schedule-mismatch', publishedCrons: [] },
  { failure: 'ingress-version-mismatch', otherVersionActive: true },
  { failure: 'ingress-schedule-readback-failed', schedulesUnavailable: true },
  { failure: 'missing-ingress-schedule-evidence', missingEvidence: true },
])('checks the active ingress version and its published cron schedules ($failure)', async ({
  failure, publishedCrons = ['* * * * *'], otherVersionActive, schedulesUnavailable, missingEvidence,
}) => {
  const previous = 'a'.repeat(8) + '-aaaa-aaaa-aaaa-' + 'a'.repeat(12);
  const candidate = previous.replaceAll('a', 'b');
  const active = otherVersionActive ? previous.replaceAll('a', 'c') : candidate;
  const key = 'fixture-key';
  const account = 'a'.repeat(32);
  const { env, receipt } = publicationFixture('ingress', {
    name: 'ingress-dev', previous, candidate, origin, path: '/healthz',
    previousCrons: publishedCrons,
    expectedCrons: missingEvidence ? undefined : ['* * * * *'],
  }, key);
  const version = version_id => ({ deployments: [{ versions: [{ version_id, percentage: 100 }] }] });
  const response = result => Response.json({ success: true, result });
  const schedules = { schedules: publishedCrons.map(cron => ({ cron })) };
  const { cloudflareApi } = require('../../../config/ci/managed-hosting.json');
  const script = `${cloudflareApi}/accounts/${account}/workers/scripts/ingress-dev`;
  const verified = failure === null;
  const requests = missingEvidence ? [] : [
    [`${script}/deployments`, 'GET', response(version(active))],
    [`${script}/schedules`, 'GET', schedulesUnavailable ? new Response(responseBody, { status: 503 }) : response(schedules)],
  ];
  if (verified) {
    requests.push([`${origin}/healthz`, 'GET', Response.json({ ok: true })]);
  } else {
    requests.push([`${script}/deployments`, 'GET', response(version(active))]);
    if (!otherVersionActive) {
      requests.push(
        [`${script}/schedules`, 'GET', response(schedules)],
        [`${script}/deployments`, 'POST', response({ id: rollbackId })],
        [`${script}/deployments/${rollbackId}`, 'GET', response({ id: rollbackId, versions: rollbackTraffic(previous) })],
        [`${origin}/healthz`, 'GET', Response.json({ ok: true })],
      );
    }
  }
  const request = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Unexpected request'));
  for (const [, , result] of requests) request.mockResolvedValueOnce(result);

  const log = { log: jest.fn(), error: jest.fn() };
  await expect(runHealth({
    ...env, INGRESS_PUBLICATION: receipt,
    CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: key,
  }, log)).resolves.toBe(verified);
  expect(request.mock.calls.map(([url, { method = 'GET' }]) => [String(url), method]))
    .toEqual(requests.map(([url, method]) => [url, method]));
  expect(log.log.mock.calls.flat()).toEqual(verified
    ? ['ingress cron-schedules=verified', 'ingress health=passed']
    : otherVersionActive ? [] : ['ingress rollback=restored']);
  expect(log.error.mock.calls.flat()).toEqual([
    ...(verified ? [] : [`ingress health=failed reason=${failure}`]),
    ...(otherVersionActive ? ['ingress rollback=failed'] : []),
  ]);
});

test.each([
  { previousCrons: [] },
  { previousCrons: ['0 * * * *', '15 * * * *'] },
])('restores ingress schedules before rolling back a tagged partial publication ($previousCrons)', async ({ previousCrons }) => {
  const previous = 'a'.repeat(8) + '-aaaa-aaaa-aaaa-' + 'a'.repeat(12);
  const candidate = previous.replaceAll('a', 'b');
  const tag = 'dev-17-2';
  const key = 'fixture-key';
  const { env, receipt } = publicationFixture('ingress', { name: 'ingress-dev', previous, previousCrons, tag }, key);
  const schedules = previousCrons.map(cron => ({ cron }));
  const version = version_id => ({ deployments: [{ versions: [{ version_id, percentage: 100 }] }] });
  const response = result => Response.json({ success: true, result });
  const request = jest.spyOn(global, 'fetch')
    .mockResolvedValueOnce(response(version(candidate)))
    .mockResolvedValueOnce(response({ annotations: { 'workers/tag': tag } }))
    .mockResolvedValueOnce(response({ schedules: [{ cron: '* * * * *' }] }))
    .mockResolvedValueOnce(response({ schedules }))
    .mockResolvedValueOnce(response({ schedules: [...schedules].reverse() }))
    .mockResolvedValueOnce(response({ id: rollbackId }))
    .mockResolvedValueOnce(response({ id: rollbackId, versions: rollbackTraffic(previous) }));
  const log = { log: jest.fn(), error: jest.fn() };
  await expect(runHealth({
    ...env, INGRESS_PUBLICATION: receipt, DEPLOY_FAILED: 'true',
    CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: key,
  }, log)).resolves.toBe(false);
  const prefix = '/client/v4/accounts/' + 'a'.repeat(32) + '/workers/scripts/ingress-dev';
  expect(request.mock.calls.map(([url, options]) => [new URL(url).pathname, options.method])).toEqual([
    [prefix + '/deployments', 'GET'],
    [prefix + '/versions/' + candidate, 'GET'],
    [prefix + '/schedules', 'GET'],
    [prefix + '/schedules', 'PUT'],
    [prefix + '/schedules', 'GET'],
    [prefix + '/deployments', 'POST'],
    [prefix + '/deployments/' + rollbackId, 'GET'],
  ]);
  expect(JSON.parse(request.mock.calls[3][1].body)).toEqual(schedules);
  expect(log.log).toHaveBeenCalledWith('ingress rollback=restored-unverified');
  expect(log.error).not.toHaveBeenCalled();
});

test('keeps the scheduled handler deployed if ingress schedule restoration cannot be confirmed', async () => {
  const previous = 'a'.repeat(8) + '-aaaa-aaaa-aaaa-' + 'a'.repeat(12);
  const candidate = previous.replaceAll('a', 'b');
  const pending = { schedules: [{ cron: '* * * * *' }] };
  const cf = jest.fn()
    .mockResolvedValueOnce({ deployments: [{ versions: [{ version_id: candidate, percentage: 100 }] }] })
    .mockResolvedValueOnce(pending)
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce(pending);
  await expect(restoreWorker({ previous, candidate, previousCrons: [] }, cf))
    .rejects.toThrow('Could not confirm the restored Worker cron schedules');
  expect(cf.mock.calls).toEqual([
    ['/deployments'], ['/schedules'], ['/schedules', [], 'PUT'], ['/schedules'],
  ]);
});

test('reports a restored Worker that is still unhealthy', async () => {
  jest.useFakeTimers();
  const previous = 'a'.repeat(8) + '-aaaa-aaaa-aaaa-' + 'a'.repeat(12);
  const candidate = previous.replaceAll('a', 'b');
  const key = 'fixture-key';
  const { env, receipt } = publicationFixture('console-v2', { name: 'console-v2-dev', previous, candidate, origin }, key);
  jest.spyOn(global, 'fetch').mockImplementation(async (url, { method } = {}) => {
    const { pathname } = new URL(url);
    if (pathname === '/') return new Response(null, { status: 503 });
    const result = method === 'POST' ? { id: rollbackId }
      : pathname.endsWith(rollbackId) ? { id: rollbackId, versions: rollbackTraffic(previous) }
        : { deployments: [{ versions: rollbackTraffic(candidate) }] };
    return Response.json({ success: true, result });
  });
  const log = { log: jest.fn(), error: jest.fn() };
  const outcome = runHealth({
    ...env, CONSOLE_V2_PUBLICATION: receipt,
    CLOUDFLARE_CONSOLE_V2_API_TOKEN: key, CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID: 'a'.repeat(32),
  }, log);
  await jest.advanceTimersByTimeAsync(40_000);
  await expect(outcome).resolves.toBe(false);
  expect(log.log.mock.calls).toEqual([['console-v2 rollback=restored-unhealthy']]);
});

const aliasRow = deploymentId => ({ alias: new URL(origin).hostname, projectId: 'fixture-project', deploymentId });
const previousDeployment = { id: 'previous', projectId: 'fixture-project', readyState: 'READY', target: 'preview' };
test.each([
  ['the alias moved to another deployment', 'previous', [aliasRow('other')], 'Active DEV web alias moved'],
  ['there is no previous deployment', null, [aliasRow('candidate')], 'No previous DEV web deployment to restore'],
  ['the previous deployment is not ready', 'previous',
    [aliasRow('candidate'), { ...previousDeployment, readyState: 'ERROR' }], 'Previous DEV web deployment binding failed'],
  ['the readback still shows the candidate', 'previous',
    [aliasRow('candidate'), previousDeployment, {}, aliasRow('candidate')], 'Could not confirm the restored DEV web alias'],
])('alias rollback fails closed when %s', async (_case, previous, replies, message) => {
  const env = { VERCEL_ORG_ID: 'fixture-team', VERCEL_PROJECT_ID: 'fixture-project', VERCEL_TOKEN: 'fixture-key' };
  const domain = { name: new URL(origin).hostname, projectId: 'fixture-project', verified: true };
  const request = jest.fn();
  for (const reply of [domain, ...replies]) request.mockResolvedValueOnce(Response.json(reply));
  await expect(restoreDevAlias('console', { origin, candidate: 'candidate', previous }, env, request)).rejects.toThrow(message);
  expect(request).toHaveBeenCalledTimes(replies.length + 1);
});

test('reassigns the dev alias only to an earlier preview in the configured project', async () => {
  const projectId = 'fixture-project';
  const alias = new URL(origin).hostname;
  const env = { VERCEL_ORG_ID: 'fixture-team', VERCEL_PROJECT_ID: projectId, VERCEL_TOKEN: 'fixture-key' };
  const response = deploymentId => Response.json({ alias, projectId, deploymentId });
  const deployment = { origin, candidate: 'candidate', previous: 'previous' };
  const request = jest.fn().mockResolvedValueOnce(Response.json({ name: alias, projectId, verified: true }))
    .mockResolvedValueOnce(response('candidate'))
    .mockResolvedValueOnce(Response.json({ id: 'previous', projectId, readyState: 'READY', target: 'preview' }))
    .mockResolvedValueOnce(response('previous'))
    .mockResolvedValueOnce(response('previous'));
  await expect(restoreDevAlias('console', deployment, env, request)).resolves.toBe('restored');
  expect(request.mock.calls[3][0].pathname).toBe('/v2/deployments/previous/aliases');
  expect(request.mock.calls[3][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ alias }) });
});
