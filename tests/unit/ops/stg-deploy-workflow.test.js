const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');
const { evaluate } = require('../../../scripts/deploy/apply-guard.cjs');

const root = resolve(__dirname, '../../..');
const workflow = parse(readFileSync(resolve(root, '.github/workflows/deploy.yml'), 'utf8'));
const staging = parse(readFileSync(resolve(root, '.github/workflows/deploy-stg.yml'), 'utf8'));
const { database, summary } = workflow.jobs;
const deploy = database.steps.find(step => step.id === 'deploy');
const refGuard = summary.steps[0].run;
const deployJobs = ['database', 'console', 'portal', 'landing', 'ingress'];

test('release candidate pushes and exact-SHA dispatches share the serialized staging caller', () => {
  expect(staging.on).toEqual({
    push: { tags: ['v*-rc.*'] },
    workflow_dispatch: { inputs: { expected_sha: expect.objectContaining({ type: 'string', required: true }) } },
  });
  expect(staging.permissions).toEqual({ contents: 'read' });
  expect(staging.jobs).toEqual({
    deploy: {
      permissions: { actions: 'read', checks: 'read', contents: 'read' },
      concurrency: { group: 'deploy-stg', 'cancel-in-progress': false, queue: 'max' },
      uses: './.github/workflows/deploy.yml',
      with: { environment: 'stg', mode: 'deploy', expected_sha: '${{ inputs.expected_sha }}' },
    },
    'qualify-landing': expect.objectContaining({
      needs: 'deploy',
      permissions: { contents: 'read', attestations: 'write', 'id-token': 'write' },
    }),
  });
});

test('reuses deploy jobs with a target environment and the release evidence permission', () => {
  expect(workflow.on.workflow_call.inputs).toEqual({
    environment: { type: 'string', required: true },
    mode: { type: 'string', default: 'deploy' },
    expected_sha: { type: 'string' },
  });
  expect(database.permissions.checks).toBe('read');
  for (const name of deployJobs) {
    const job = workflow.jobs[name];
    expect(job.environment).toBe(workflow.env.DEPLOY_ENV);
    expect(job.concurrency).toEqual({
      group: `deploy-${workflow.env.DEPLOY_ENV}-${name}`,
      'cancel-in-progress': false,
    });
    expect(job.steps[0].run.startsWith(refGuard)).toBe(true);
    expect(job.env.DEPLOY_TARGET_ENV).toBe('${{ vars.DEPLOY_TARGET_ENV }}');
    expect(Object.keys(job.steps[0].env)).toEqual(['CONFIGURED']);
  }
});

test.each([
  ['dev', 'refs/heads/main', 0],
  ['dev', 'refs/tags/v0.2.0-rc.1', 1],
  ['stg', 'refs/tags/v0.2.0-rc.1', 0],
  ['stg', 'refs/tags/v10.21.32-rc.40', 0],
  ['stg', 'refs/heads/main', 1],
  ['stg', 'refs/heads/v0.2.0-rc.1', 1],
  ['stg', 'refs/tags/v00.2.0-rc.1', 1],
  ['stg', 'refs/tags/v0.2.0-rc.01', 1],
  ['stg', 'refs/tags/v0.2.0-rc.1-extra', 1],
  ['stg', 'refs/tags/v0.2.0', 1],
  ['prod', 'refs/tags/v0.2.0-rc.1', 1],
])('deploy ref admission for %s and %s exits %i', (environment, ref, status) => {
  const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', refGuard], {
    env: { ...process.env, DEPLOY_ENV: environment, GITHUB_REF: ref, STG_RELEASE_REF_PATTERN: workflow.env.STG_RELEASE_REF_PATTERN },
    encoding: 'utf8',
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(status);
});

test.each([
  ['dev', 'refs/heads/main', '', 'true', 'true', 0],
  ['dev', 'refs/heads/main', '', 'false', 'false', 0],
  ['stg', 'refs/tags/v0.2.0-rc.1', '', 'true', 'false', 1],
  ['stg', 'refs/tags/v0.2.0-rc.1', 'dev', 'true', 'false', 1],
  ['stg', 'refs/tags/v0.2.0-rc.1', 'stg', 'true', 'true', 0],
  ['stg', 'refs/tags/v0.2.0-rc.1', 'stg', 'false', 'false', 1],
])('deploy guard for %s on %s with target %j and credentials %s reports configured=%s and exits %i',
  (environment, ref, target, credentials, configured, status) => {
    const directory = mkdtempSync(join(tmpdir(), 'stg-deploy-guard-'));
    try {
      for (const name of deployJobs) {
        const output = join(directory, name);
        const guard = workflow.jobs[name].steps[0];
        const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', guard.run], {
          env: {
            ...process.env,
            CONFIGURED: credentials,
            DEPLOY_ENV: environment,
            DEPLOY_TARGET_ENV: target,
            GITHUB_JOB: name,
            GITHUB_OUTPUT: output,
            GITHUB_REF: ref,
            STG_RELEASE_REF_PATTERN: workflow.env.STG_RELEASE_REF_PATTERN,
          },
          encoding: 'utf8',
        });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(status);
        expect(readFileSync(output, 'utf8')).toBe(`configured=${configured}\n`);
        if (status === 1) {
          expect(result.stdout).toContain(`::error::${name} is not configured for staging.`);
        } else {
          expect(result.stdout).toBe(configured === 'false' ? `::notice::${name} skipped: not configured\n` : '');
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

test.each([
  ['stg', 'true', 0],
  ['dev', 'true', 1],
  ['stg', 'false', 1],
])('Console V2 staging guard with target %s and required settings %s exits %i',
  (target, configured, status) => {
    const guard = workflow.jobs['console-v2-stg'].steps[0];
    expect(guard.env.CONFIGURED).toMatch(/\bvars\.CONSOLE_V2_STG_ORIGIN != ''\s*&&/);
    expect(guard.env.CONFIGURED).not.toContain('CONSOLE_V2_DEV_ORIGIN');
    const directory = mkdtempSync(join(tmpdir(), 'stg-console-v2-guard-'));
    try {
      const output = join(directory, 'guard');
      const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', guard.run], {
        env: {
          ...process.env,
          CONFIGURED: configured,
          DEPLOY_ENV: 'stg',
          DEPLOY_TARGET_ENV: target,
          GITHUB_JOB: 'console-v2-stg',
          GITHUB_OUTPUT: output,
          GITHUB_REF: 'refs/tags/v0.2.0-rc.1',
          STG_RELEASE_REF_PATTERN: workflow.env.STG_RELEASE_REF_PATTERN,
        },
        encoding: 'utf8',
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(status);
      expect(readFileSync(output, 'utf8')).toBe(`configured=${status === 0}\n`);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

test.each([
  ['staging', deploy.run, [
    'elif [[ "$DEPLOY_ENV" == stg ]]; then',
    '  preapply_mode=renderer',
    'fi',
    'bash scripts/deploy/prepare-executor-plan.sh "$preapply_mode"',
  ].join('\n'), '"$cli" db push --linked --yes'],
  ['production', readFileSync(resolve(root, 'docs/ops/production-release.md'), 'utf8'),
    'DEPLOY_ENV=prod bash scripts/deploy/prepare-executor-plan.sh renderer', '"$SUPABASE_CLI" db push --linked --yes'],
])('%s uses the renderer pre-apply before migration push', (_environment, run, preapply, push) => {
  expect(run).toContain(preapply);
  expect(run.indexOf(preapply)).toBeLessThan(run.indexOf(push));
});

test('dev screens pending migrations without running an executor or renderer pre-apply', () => {
  const [dispatch] = deploy.run.match(/^preapply_mode=executor\n[\s\S]+?(?=^apply_status=1$)/m);
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eu', '-c', `bash() { printf '%s\\n' "$*"; }\n${dispatch}`], {
    env: { ...process.env, DEPLOY_ENV: 'dev' },
    encoding: 'utf8',
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('scripts/deploy/prepare-executor-plan.sh screen\n');
  const helper = readFileSync(resolve(root, 'scripts/deploy/prepare-executor-plan.sh'), 'utf8');
  expect(helper).toContain('-v "screen_only=$([[ $mode == screen ]] && echo true || echo false)"');
  expect(helper).toMatch(/\\if :screen_only\n\\echo screened\n\\elif :fresh/);
});

test.each(['console', 'portal'])('staging %s publishes its preview with stable alias assignment confined to DEV', surface => {
  const appDeploy = workflow.jobs[surface].steps.find(step => step.id === 'deploy');
  expect(appDeploy.run).toContain([
    'if [[ "$DEPLOY_ENV" == dev ]]; then',
    `  node scripts/ops/vercel/validate-build.js dev-alias ${surface} "$url" "$marker"`,
    'fi',
    'printf \'%s\' "$url" | node scripts/ci-hosted/dev-e2e-previews.cjs capture',
  ].join('\n'));
});

test.each(['match', 'mismatch', 'missing digest', 'missing local value'])(
  'staging reads back caller roles without an environment marker when the roles are %s', state => {
    const readBack = Array.from(deploy.run.matchAll(/secrets list[^\n]+\|\n\s+node -e '([\s\S]+?)' 2>\/dev\/null/g))
      .find(([, script]) => script.includes('EDGE_INTERNAL_CALLER_ROLES'));
    const callerRoles = 'EDGE_INTERNAL_CALLER_ROLES';
    const names = ['LABEL_RENDERER_SIGNING_KEY', 'LABEL_RENDERER_GATEWAY_JWT', callerRoles];
    const local = names.filter(name => state !== 'missing local value' || name !== callerRoles)
      .map(name => `${name}=fixture`).join('\n');
    const listed = names.filter(name => state !== 'missing digest' || name !== callerRoles)
      .map(name => ({
        name,
        value: createHash('sha256').update(name === callerRoles && state === 'mismatch' ? 'stale' : 'fixture').digest('hex'),
      }));
    const read = file => file === 0 ? JSON.stringify(listed) : local;
    const dependencies = name => name === 'node:fs' ? { readFileSync: read } : { createHash };
    const runtime = { env: { DEPLOY_ENV: 'stg', EDGE_SECRET_FILE: 'fixture.env' }, exit: jest.fn() };

    new Function('require', 'process', readBack[1])(dependencies, runtime);
    expect(runtime.exit.mock.calls).toEqual(state === 'match' ? [] : [[1]]);
  });

test.each([undefined, ''])('a tag dispatch with expected_sha=%j refuses before release evidence lookup', async expectedSha => {
  const sha = 'a'.repeat(40);
  const annotation = 'b'.repeat(40);
  const tag = 'v0.2.0-rc.1';
  const tagPath = '/git/ref/tags/' + tag;
  const annotationPath = '/git/tags/' + annotation;
  const get = jest.fn(async path => ({
    '/git/ref/heads/main': { object: { sha } },
    [tagPath]: { object: { type: 'tag', sha: annotation } },
    [annotationPath]: { object: { type: 'commit', sha } },
  })[path]);
  const record = jest.fn();
  const env = { GITHUB_REF: 'refs/tags/' + tag, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: sha, EXPECTED_SHA: expectedSha };

  await expect(evaluate(get, env, record)).resolves.toBe('refused');
  expect(record).toHaveBeenLastCalledWith('G3: expected_sha is required for a tag dispatch');
  expect(get.mock.calls.flat()).toEqual(['/git/ref/heads/main', tagPath, annotationPath]);
});
