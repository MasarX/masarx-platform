const fs = require('node:fs');
const { readFileSync } = fs;
const { spawnSync } = require('node:child_process');
const { resolve } = require('node:path');
const { parse } = require('yaml');
const { evaluate } = require('../../../scripts/deploy/apply-guard.cjs');

jest.mock('../../../scripts/ops/backfill-ingress-persisted-redaction', () => ({
  drainIngressRedaction: jest.fn(),
}));

const { proveIngressRedaction } = require('../../../scripts/deploy/prove-ingress-redaction.cjs');
const { drainIngressRedaction } = require('../../../scripts/ops/backfill-ingress-persisted-redaction');

const { jobs } = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/deploy.yml'), 'utf8'));
const deploy = jobs.database.steps.find(step => step.id === 'deploy');
const completion = jobs.database.steps.find(step => step.id === 'record_apply_completion');

test.each([
  ['Edge publication failed after database apply', 'success', 'allow', 'G2: previous apply at run 42 concluded success'],
  ['database write was attempted and did not complete', 'skipped', 'refused', 'G2: previous apply failed at run 42; re-arm required'],
])('G2 handles a failed deployment when %s', async (_case, conclusion, expected, decision) => {
  const sha = 'a'.repeat(40);
  const replies = {
    '/git/ref/heads/main': { object: { sha } },
    '/actions/workflows/deploy.yml/runs': { workflow_runs: [{ id: 42, run_attempt: 1 }] },
    '/actions/runs/42/attempts/1/jobs': { jobs: [{
      name: 'database', status: 'completed', conclusion: 'failure', completed_at: '2026-01-01T00:00:00Z',
      steps: [
        { name: deploy.name, conclusion: 'failure' },
        { name: 'Record database push attempt', conclusion: 'success' },
        { name: completion.name, conclusion },
      ],
    }] },
  };
  const record = jest.fn();
  const get = path => replies[path.split('?')[0]];
  const env = { GITHUB_SHA: sha, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ID: '43', GITHUB_RUN_ATTEMPT: '1' };

  await expect(evaluate(get, env, record)).resolves.toBe(expected);
  expect(record).toHaveBeenCalledWith(decision);
});

test('records database completion before publishing Edge and keeps a failed upload fatal to Console promotion', () => {
  const checkpoint = deploy.run.indexOf(`printf 'apply_completed=true\\n' >> "$GITHUB_OUTPUT"`);
  const sync = deploy.run.indexOf('bash scripts/deploy/sync-outbound-wake-endpoint.sh');
  expect(sync).toBeGreaterThan(deploy.run.indexOf('"$cli" db push --linked'));
  expect(checkpoint).toBeGreaterThan(sync);
  expect(deploy.run.indexOf('"$cli" functions deploy')).toBeGreaterThan(checkpoint);
  expect(completion.if).toBe("${{ always() && steps.deploy.outputs.apply_completed == 'true' }}");
  expect(deploy['continue-on-error']).toBeUndefined();
  expect(jobs.database.outputs.edge_publication).toContain('steps.deploy.outcome');
  expect(jobs.console.if).toContain("needs.database.result == 'success'");
});

test('holds publication when deploy database configuration is absent', () => {
  const gate = jobs.database.steps.find(step => step.name === 'Require database configuration for ingress redaction');
  expect(gate.if).toBe("steps.guard.outputs.configured != 'true'");
  expect(gate.run).toContain('exit 1');
  for (const name of ['console', 'console-v2', 'console-v2-stg', 'portal', 'landing', 'landing-stg', 'ingress']) {
    expect(jobs[name].needs).toContain('database');
    expect(jobs[name].if).toContain("needs.database.result == 'success'");
  }
});

test.each(['dev', 'stg'])('blocks %s publishing when the ingress redaction drain is incomplete', async environment => {
  const projectRef = 'a'.repeat(20);
  const poolerHost = ['aws-0-us-east-1', 'pooler', 'supabase', 'com'].join('.');
  const readLink = jest.spyOn(fs, 'readFileSync')
    .mockReturnValueOnce('postgresql://postgres.' + projectRef + '@' + poolerHost + ':5432/postgres');
  drainIngressRedaction.mockResolvedValueOnce({ status: 'incomplete' });
  try {
    await expect(proveIngressRedaction({
      DEPLOY_ENV: environment,
      SUPABASE_PROJECT_REF: projectRef,
      SUPABASE_DB_PASSWORD: 'generated fixture',
    })).rejects.toThrow('Ingress redaction drain did not complete');
    expect(readLink).toHaveBeenCalledWith('supabase/.temp/pooler-url', 'utf8');
  } finally {
    readLink.mockRestore();
  }

  const command = 'node scripts/deploy/prove-ingress-redaction.cjs';
  expect(deploy.run.indexOf(command)).toBeGreaterThan(deploy.run.indexOf('apply_completed=true'));
  expect(deploy.run.indexOf(command)).toBeLessThan(deploy.run.indexOf('"$cli" secrets set'));
  const gate = deploy.run.split('\n').find(line => line.startsWith(command));
  const bash = process.platform === 'win32' ? resolve(process.env.ProgramFiles, 'Git/bin/bash.exe') : 'bash';
  const outcome = spawnSync(bash, ['--noprofile', '--norc', '-s'], {
    input: [deploy.run.split('\n')[0], 'node() { return 1; }', gate, 'echo published'].join('\n'),
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  expect(outcome.error).toBeUndefined();
  expect(outcome.status).toBe(1);
  expect(outcome.stdout).toBe('');
});
