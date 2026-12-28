const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');
const { checkHealth } = require('../../../scripts/deploy/dev-health.cjs');
const { checkStagingHealth, requiredStagingPublishers } = require('../../../scripts/deploy/stg-health.cjs');
const { verifyStartup } = require('../../../scripts/qa/verify-dev-edge-startup.cjs');
const { functionsForDeploy } = require('../../../scripts/edge/functions-registry');
const { functions } = require('../../../config/edge/functions.json');

const workflow = name => parse(readFileSync(resolve(__dirname, `../../../.github/workflows/${name}.yml`), 'utf8'));
const deployWorkflow = workflow('deploy');
const { jobs } = deployWorkflow;
const stage = { DEPLOY_ENV: 'stg', DEPLOY_TARGET_ENV: 'stg' };
const origin = `https://${['fixture-ingress', 'fixture', 'workers', 'dev'].join('.')}`;

test('blocks a staging release when the shared ingress health probe receives HTTP 503', async () => {
  const request = jest.fn(async () => new Response(null, { status: 503 }));
  await expect(checkStagingHealth('ingress', { ...stage, STG_HEALTH_ORIGIN: origin }, target =>
    checkHealth(target, request, jest.fn()))).rejects.toThrow('http-503');
  expect(request.mock.calls.every(([url]) => url.href === `${origin}/healthz`)).toBe(true);
});

test('refuses a missing publication or mismatched environment without calling the health probe', async () => {
  const probe = jest.fn();
  await expect(checkStagingHealth('ingress', stage, probe)).rejects.toThrow('missing staging publication');
  await expect(checkStagingHealth('ingress', { ...stage, DEPLOY_TARGET_ENV: 'dev' }, probe))
    .rejects.toThrow('staging target required');
  expect(probe).not.toHaveBeenCalled();
});

test.each([
  ['ingress', { ...stage, STG_HEALTH_ORIGIN: 'https://private.example.invalid' }, 'Staging ingress health failed reason=missing staging publication'],
  ['console', { ...stage, DEPLOY_ENV: 'dev' }, 'Staging console health failed reason=staging target required'],
  ['private-surface', stage, 'Staging unknown health failed reason=missing staging publication'],
])('the %s staging check exits with a reason and no address', (surface, env, message) => {
  const result = spawnSync(process.execPath, ['scripts/deploy/stg-health.cjs', surface], {
    cwd: resolve(__dirname, '../../..'), env: { PATH: process.env.PATH, ...env }, encoding: 'utf8',
  });
  expect(result).toMatchObject({ status: 1, stdout: '', stderr: message + '\n' });
});

test('checks only the Edge inventory deployed to staging and rejects a platform failure', async () => {
  const ref = 'a'.repeat(20);
  const anon = ['header', Buffer.from(JSON.stringify({ role: 'anon', ref })).toString('base64url'), 'signature'].join('.');
  const request = jest.fn(async () => new Response(null, { status: 503 }));
  const results = await verifyStartup(ref, anon, request, 'stg');
  expect(results.map(({ name }) => name)).toEqual(functionsForDeploy(functions, 'stg').map(({ name }) => name));
  expect(results.every(({ passed }) => !passed)).toBe(true);
});

test('the staging caller inherits the required health checks from the deploy workflow', () => {
  const staging = workflow('deploy-stg');
  expect(staging.jobs.deploy.uses).toBe('./.github/workflows/deploy.yml');
  expect(staging.jobs['qualify-landing'].needs).toEqual(['admit', 'deploy']);
  for (const name of ['database', 'console', 'portal', 'landing', 'ingress']) {
    const step = jobs[name].steps.find(candidate => candidate.run?.includes(`scripts/deploy/stg-health.cjs ${name}`));
    if (name === 'console' || name === 'portal') {
      expect(step.run).toContain(`if [[ "$DEPLOY_ENV" == stg ]]; then\n  STG_HEALTH_ORIGIN="$url" node scripts/deploy/stg-health.cjs ${name}`);
      expect(step.id).toBe('deploy');
      expect(jobs[name].outputs.staging_healthy).toBe("${{ steps.deploy.outcome == 'success' }}");
    } else {
      expect(step.if).toContain("env.DEPLOY_ENV == 'stg'");
      if (name !== 'database') {
        expect(step.id).toBe('staging-health');
        const publisher = name === 'landing' ? 'landing-stg' : name;
        expect(jobs[publisher].outputs.staging_healthy).toBe("${{ steps.staging-health.outcome == 'success' }}");
      }
    }
    expect(step['continue-on-error']).toBeUndefined();
  }
  expect(jobs.database.steps.find(step => step.name === 'Check staging database and Edge health').run)
    .toContain('verify-dev-edge-startup.cjs stg');
  expect(jobs['landing-stg'].steps.some(step => step.run?.includes('scripts/deploy/stg-health.cjs landing'))).toBe(true);
});

test('every staging web deploy job declares its health outcome and is a direct summary dependency', () => {
  expect(requiredStagingPublishers(deployWorkflow)).toEqual(
    expect.arrayContaining(['console', 'console-v2-stg', 'portal', 'landing-stg', 'ingress', 'stg-release-journeys']),
  );
  expect(jobs.landing.environment).toBe('dev');
  expect(jobs.database.outputs.staging_publishers).toBe('${{ steps.staging-health.outputs.staging_publishers }}');
  expect(jobs.database.steps.find(step => step.id === 'staging-health').run)
    .toContain('node scripts/deploy/stg-health.cjs database');

  const consoleV2 = jobs['console-v2-stg'];
  const readout = consoleV2.steps.find(step => step.run === 'node scripts/deploy/console-v2-dev.mjs readout');
  expect(readout.if).toBe("steps.deploy.outputs.superseded != 'true'");
  expect(readout['continue-on-error']).toBeUndefined();
  expect(consoleV2.outputs.staging_healthy).toBe(
    "${{ steps.deploy.outcome == 'success' && steps.deploy.outputs.superseded != 'true' }}",
  );
});

test('a new staging publisher needs health evidence and a direct summary dependency regardless of step ID', () => {
  const extra = { environment: 'stg', steps: [{ id: 'publish', run: 'publish' }] };
  const candidate = { jobs: { ...jobs, extra, summary: { ...jobs.summary, needs: [...jobs.summary.needs, 'extra'] } } };

  expect(() => requiredStagingPublishers(candidate)).toThrow('staging publisher missing health output or summary dependency: extra');
  extra.outputs = { staging_healthy: "${{ steps.publish.outcome == 'success' }}" };
  candidate.jobs.summary.needs = jobs.summary.needs;
  expect(() => requiredStagingPublishers(candidate)).toThrow('staging publisher missing health output or summary dependency: extra');
  candidate.jobs.summary.needs = [...jobs.summary.needs, 'extra'];
  expect(requiredStagingPublishers(candidate)).toContain('extra');
});

test('staging admission requires database health and every publisher result and health outcome', () => {
  const gate = jobs.summary.steps.find(step => step.name === 'Require staging publishers and their health checks');
  expect(gate).toBeDefined();
  expect(gate.name).toBe('Require staging publishers and their health checks');
  expect(gate.if).toBe("env.DEPLOY_ENV == 'stg'");
  expect(gate['continue-on-error']).toBeUndefined();
  expect(gate.env).toEqual({
    DATABASE_READY: "${{ needs.database.result == 'success' && needs.database.outputs.edge_deployed == 'true' }}",
    STAGING_PUBLISHERS: '${{ needs.database.outputs.staging_publishers }}',
    STG_JOURNEYS_RESULT: '${{ needs.stg-release-journeys.result }}',
    STG_JOURNEYS_HEALTHY: '${{ needs.stg-release-journeys.outputs.staging_healthy }}',
    RESULTS: '${{ toJSON(needs) }}',
  });

  const publishers = requiredStagingPublishers(deployWorkflow);
  const healthy = { result: 'success', outputs: { staging_healthy: 'true' } };
  const results = Object.fromEntries(publishers.map(name => [name, healthy]));
  const [, script] = gate.run.match(/python3 - <<'PY'\n([\s\S]*?)\nPY/);
  const evaluate = overrides => spawnSync('python3', ['-c', script], {
    env: {
      ...process.env, DATABASE_READY: 'true', STAGING_PUBLISHERS: JSON.stringify(publishers),
      STG_JOURNEYS_RESULT: 'success', STG_JOURNEYS_HEALTHY: 'true',
      RESULTS: JSON.stringify(results), ...overrides,
    },
    encoding: 'utf8',
  });

  expect(evaluate().status).toBe(0);
  const extraSkipped = evaluate({
    STAGING_PUBLISHERS: JSON.stringify([...publishers, 'extra']),
    RESULTS: JSON.stringify({ ...results, extra: { result: 'skipped' } }),
  });
  expect(extraSkipped.status).toBe(1);
  expect(extraSkipped.stderr).toContain('Required staging publishers did not pass health checks: extra');
  expect(evaluate({ DATABASE_READY: 'false' }).status).toBe(1);
  expect(evaluate({ STAGING_PUBLISHERS: '' }).status).toBe(1);
  for (const name of publishers) {
    for (const state of [undefined, { result: 'skipped' }, { result: 'failure' }, { result: 'success' },
      { result: 'success', outputs: { staging_healthy: 'false' } }]) {
      const refusal = evaluate({ RESULTS: JSON.stringify({ ...results, [name]: state }) });
      expect(refusal.status).toBe(1);
      expect(refusal.stderr).toContain(`Required staging publishers did not pass health checks: ${name}`);
    }
  }
});
