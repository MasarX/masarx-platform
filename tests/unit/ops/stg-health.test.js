const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');
const { checkHealth } = require('../../../scripts/deploy/dev-health.cjs');
const { checkStagingHealth } = require('../../../scripts/deploy/stg-health.cjs');
const { verifyStartup } = require('../../../scripts/qa/verify-dev-edge-startup.cjs');
const { functionsForDeploy } = require('../../../scripts/edge/functions-registry');
const { functions } = require('../../../config/edge/functions.json');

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

test('checks only the Edge inventory deployed to staging and rejects a platform failure', async () => {
  const ref = 'a'.repeat(20);
  const anon = ['header', Buffer.from(JSON.stringify({ role: 'anon', ref })).toString('base64url'), 'signature'].join('.');
  const request = jest.fn(async () => new Response(null, { status: 503 }));
  const results = await verifyStartup(ref, anon, request, 'stg');
  expect(results.map(({ name }) => name)).toEqual(functionsForDeploy(functions, 'stg').map(({ name }) => name));
  expect(results.every(({ passed }) => !passed)).toBe(true);
});

test('the staging caller inherits the required health checks from the deploy workflow', () => {
  const work = name => parse(readFileSync(resolve(__dirname, `../../../.github/workflows/${name}.yml`), 'utf8'));
  expect(work('deploy-stg').jobs.deploy.uses).toBe('./.github/workflows/deploy.yml');
  const { jobs } = work('deploy');
  for (const name of ['database', 'console', 'portal', 'landing', 'ingress']) {
    const step = jobs[name].steps.find(candidate => candidate.run?.includes(`scripts/deploy/stg-health.cjs ${name}`));
    if (name === 'console' || name === 'portal') {
      expect(step.run).toContain(`if [[ "$DEPLOY_ENV" == stg ]]; then\n  STG_HEALTH_ORIGIN="$url" node scripts/deploy/stg-health.cjs ${name}`);
    } else {
      expect(step.if).toContain("env.DEPLOY_ENV == 'stg'");
    }
    expect(step['continue-on-error']).toBeUndefined();
  }
  expect(jobs.database.steps.find(step => step.name === 'Check staging database and Edge health').run)
    .toContain('verify-dev-edge-startup.cjs stg');
  expect(jobs.summary.steps.at(-1).name).toBe('Require staging publishers and their health checks');
  // Each publisher the staging gate requires must be a job that runs on staging.
  const gated = [...jobs.summary.steps.at(-1).env.WEB_READY.matchAll(/needs(?:\.([\w-]+)|\['([\w-]+)'\])\.result == 'success'/g)]
    .map(match => match[1] || match[2]);
  expect(gated).toEqual(['console', 'portal', 'console-v2-stg', 'landing-stg', 'ingress']);
  for (const name of gated) {
    expect(jobs.summary.needs).toContain(name);
    expect(jobs[name].if || '').not.toContain("inputs.environment != 'stg'");
  }
  expect(jobs['landing-stg'].steps.some(step => step.run?.includes('scripts/deploy/stg-health.cjs landing'))).toBe(true);
});
