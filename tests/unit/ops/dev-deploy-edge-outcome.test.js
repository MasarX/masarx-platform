const fs = require('node:fs');
const { readFileSync } = fs;
const { spawnSync } = require('node:child_process');
const { resolve } = require('node:path');
const { parse } = require('yaml');
const { evaluate } = require('../../../scripts/deploy/apply-guard.cjs');

jest.mock('../../../scripts/ops/backfill-ingress-persisted-redaction', () => ({
  drainIngressRedaction: jest.fn(),
}));

const { runIngressRedactionGate } = require('../../../scripts/deploy/prove-ingress-redaction.cjs');
const { drainIngressRedaction } = require('../../../scripts/ops/backfill-ingress-persisted-redaction');

const { jobs } = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/main.yml'), 'utf8'));
const deploy = jobs.database.steps.find(step => step.id === 'deploy');
const completion = jobs.database.steps.find(step => step.id === 'record_apply_completion');

test.each([
  ['Edge publication failed after database apply', 'success', 'allow', 'G2: previous apply at run 42 concluded success'],
  ['database write was attempted and did not complete', 'skipped', 'refused', 'G2: previous apply failed at run 42; re-arm required'],
])('G2 handles a failed deployment when %s', async (_case, conclusion, expected, decision) => {
  const sha = 'a'.repeat(40);
  const replies = {
    '/git/ref/heads/main': { object: { sha } },
    '/actions/workflows/main.yml/runs': {
      workflow_runs: [{ id: 42, run_attempt: 1, head_sha: sha, check_suite_id: 123 }],
    },
    '/check-suites/123/check-runs': { total_count: 1, check_runs: [{
      id: 456, head_sha: sha, app: { slug: 'github-actions' }, check_suite: { id: 123 },
      name: 'database', status: 'completed', conclusion: 'failure', completed_at: '2026-01-01T00:00:00Z',
    }] },
    '/actions/jobs/456': {
      id: 456, run_id: 42, run_attempt: 1, head_sha: sha,
      name: 'database', status: 'completed', conclusion: 'failure', completed_at: '2026-01-01T00:00:00Z',
      steps: [
        { name: deploy.name, conclusion: 'failure' },
        { name: 'Record database push attempt', conclusion: 'success' },
        { name: completion.name, conclusion },
      ],
    },
  };
  const record = jest.fn();
  // Retired workflows have no applies in this window.
  const get = path => replies[path.split('?')[0]] ?? { workflow_runs: [] };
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
  expect(jobs.database.outputs).not.toHaveProperty('not_configured');
  for (const [database, surfaces] of [
    ['database', ['console', 'console-v2', 'portal', 'landing', 'ingress']],
    ['stg-database', ['stg-console', 'console-v2-stg', 'stg-portal', 'landing-stg', 'stg-ingress']],
  ]) for (const name of surfaces) {
    expect(jobs[name].needs).toContain(database);
    expect(jobs[name].if).toContain(`needs.${database}.result == 'success'`);
    expect(jobs[name].if).not.toContain('not_configured');
  }
});

test('staging uses the same gated database publication steps as DEV', () => {
  expect(jobs['stg-database'].steps).toEqual(jobs.database.steps);
  expect(jobs['stg-database']).toMatchObject({ environment: 'stg', env: { DEPLOY_ENV: 'stg' } });
});

const projectRef = 'a'.repeat(20);
const poolerHost = ['aws-0-us-east-1', 'pooler', 'supabase', 'com'].join('.');
const poolerUrl = 'postgresql://postgres.' + projectRef + '@' + poolerHost + ':5432/postgres';
const password = ['synthetic', '%25', ' @:/?#', 'é'].join('');

function deployGateStatus(status) {
  const command = 'node scripts/deploy/prove-ingress-redaction.cjs';
  expect(deploy.run.indexOf(command)).toBeGreaterThan(deploy.run.indexOf('apply_completed=true'));
  expect(deploy.run.indexOf(command)).toBeLessThan(deploy.run.indexOf('"$cli" secrets set'));
  const gate = deploy.run.split('\n').find(line => line.startsWith(command));
  const bash = process.platform === 'win32' ? resolve(process.env.ProgramFiles, 'Git/bin/bash.exe') : 'bash';
  return spawnSync(bash, ['--noprofile', '--norc', '-s'], {
    input: [deploy.run.split('\n')[0], 'node() { return ' + status + '; }', gate, 'echo published'].join('\n'),
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
}

async function runGate(env, link) {
  const readLink = jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
    if (link instanceof Error) throw link;
    return link;
  });
  const logger = { error: jest.fn(), log: jest.fn() };
  try {
    const code = await runIngressRedactionGate(env, logger);
    return { code, errors: logger.error.mock.calls.flat(), messages: logger.log.mock.calls.flat(), reads: readLink.mock.calls };
  } finally {
    readLink.mockRestore();
  }
}

describe.each(['dev', 'stg'])('%s ingress redaction publication gate', environment => {
  const env = {
    DEPLOY_ENV: environment,
    SUPABASE_PROJECT_REF: projectRef,
    SUPABASE_DB_PASSWORD: password,
  };
  beforeEach(() => drainIngressRedaction.mockReset());

  test.each([
    ['an unsupported environment', { DEPLOY_ENV: 'prod' }, poolerUrl],
    ['a malformed project reference', { SUPABASE_PROJECT_REF: 'invalid' }, poolerUrl],
    ['an absent password', { SUPABASE_DB_PASSWORD: '' }, poolerUrl],
    ['an unreadable link', {}, new Error('synthetic file read failure')],
    ['an unparsable link', {}, 'invalid'],
    ['the wrong protocol', {}, poolerUrl.replace('postgresql:', 'https:')],
    ['another project in the link', {}, poolerUrl.replace(projectRef, 'b'.repeat(20))],
    ['a transaction pooler port', {}, poolerUrl.replace(':5432', ':6543')],
    ['the wrong database', {}, poolerUrl.replace('/postgres', '/other')],
    ['a nonregional pooler host', {}, poolerUrl.replace('aws-0-us-east-1', 'nonregional')],
    ['a host outside the pooler domain', {}, poolerUrl.replace(poolerHost, 'example.invalid')],
  ])('refuses %s before calling the drain', async (_name, override, link) => {
    const { code, errors, messages } = await runGate({ ...env, ...override }, link);
    expect(code).toBe(1);
    expect(errors).toEqual(['::error::Ingress redaction drain failed (reason=invalid_target).']);
    expect(messages).toEqual([]);
    expect(drainIngressRedaction).not.toHaveBeenCalled();
  });

  test.each([
    ['connection_failed', 'connection_failed'],
    ['lock_held', 'lock_held'],
    ['deadline', 'deadline'],
    ['incomplete', 'incomplete'],
    ['synthetic detail outside the allowlist', 'batch_error'],
    [undefined, 'batch_error'],
  ])('logs a fixed reason for a drain rejection (%s)', async (reason, expected) => {
    const error = Object.assign(new Error('synthetic connection detail'), { ingressRedactionReason: reason });
    drainIngressRedaction.mockRejectedValueOnce(error);
    const { code, errors, messages } = await runGate(env, poolerUrl);
    expect(code).toBe(1);
    expect(errors).toEqual(['::error::Ingress redaction drain failed (reason=' + expected + ').']);
    expect(messages).toEqual([]);
  });

  test.each([[{ status: 'incomplete' }], [undefined]])('blocks publication for drain result %j', async result => {
    drainIngressRedaction.mockResolvedValueOnce(result);
    const { code, errors, messages, reads } = await runGate(env, poolerUrl);
    expect(code).toBe(1);
    expect(errors).toEqual(['::error::Ingress redaction drain failed (reason=incomplete).']);
    expect(messages).toEqual([]);
    expect(reads).toContainEqual(['supabase/.temp/pooler-url', 'utf8']);
    const outcome = deployGateStatus(code);
    expect(outcome.error).toBeUndefined();
    expect(outcome.status).toBe(1);
    expect(outcome.stdout).toBe('');
  });

  test('allows publication after the drain completes on the linked session pooler', async () => {
    drainIngressRedaction.mockResolvedValueOnce({ status: 'complete' });
    const { code, errors, messages, reads } = await runGate(env, poolerUrl);
    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(messages).toEqual(['ingress_redaction_backfill=complete']);
    expect(reads).toContainEqual(['supabase/.temp/pooler-url', 'utf8']);
    expect(drainIngressRedaction).toHaveBeenCalledTimes(1);
    const target = new URL(drainIngressRedaction.mock.calls[0][0].connectionString);
    expect({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      username: target.username,
      pathname: target.pathname,
      sslmode: target.searchParams.get('sslmode'),
      sslrootcert: target.searchParams.get('sslrootcert'),
    }).toEqual({
      protocol: 'postgresql:',
      hostname: poolerHost,
      port: '5432',
      username: 'postgres.' + projectRef,
      pathname: '/postgres',
      sslmode: 'verify-full',
      sslrootcert: resolve(__dirname, '../../../config/certs/supabase-prod-ca-2021.crt'),
    });
    expect(decodeURIComponent(target.password) === password).toBe(true);
    const outcome = deployGateStatus(code);
    expect(outcome.error).toBeUndefined();
    expect(outcome.status).toBe(0);
    expect(outcome.stdout).toBe('published\n');
  });
});
