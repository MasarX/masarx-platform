const { createHash } = require('node:crypto');
const { stagingTarget } = require('../../../scripts/deploy/stg-database.cjs');

const ref = 'a'.repeat(20);
const digest = value => createHash('sha256').update(value).digest('hex');
const tag = 'refs/tags/v0.3.0-rc.12';
const env = {
  GITHUB_ACTIONS: 'true',
  GITHUB_EVENT_NAME: 'push',
  GITHUB_RUN_ATTEMPT: '1',
  GITHUB_REF: tag,
  GITHUB_REPOSITORY: 'fixture/repo',
  GITHUB_WORKFLOW_REF: 'fixture/repo/.github/workflows/deploy-stg.yml@' + tag,
  DEPLOY_TARGET_ENV: 'stg',
  SUPABASE_PROJECT_REF: ref,
  SUPABASE_ACCESS_TOKEN: 'token-fixture',
  NEXT_PUBLIC_SUPABASE_URL: 'https://' + ref + '.supabase.co',
  STG_DATABASE_BINDING: digest(ref),
};
const marker = value => ({ name: 'EDGE_ENVIRONMENT', value: digest(value) });

test('binds a staging candidate to the independently marked Supabase project', async () => {
  const request = jest.fn(async () => Response.json([marker('stg')]));
  await expect(stagingTarget({ ...env, STG_DATABASE_BINDING: '' }, { bind: true, request }))
    .resolves.toMatchObject({ binding: digest(ref) });
  await expect(stagingTarget(env, { request })).resolves.toMatchObject({ binding: digest(ref) });
  expect(request).toHaveBeenLastCalledWith(
    'https://api.supabase.com/v1/projects/' + ref + '/secrets',
    expect.objectContaining({ redirect: 'error' }),
  );
});

test.each([
  ['DEV environment configuration', { DEPLOY_TARGET_ENV: 'dev' }],
  ['production environment configuration', { DEPLOY_TARGET_ENV: 'prod' }],
  ['another project URL', { NEXT_PUBLIC_SUPABASE_URL: 'https://other.example.invalid' }],
  ['a changed project binding', { STG_DATABASE_BINDING: digest('b'.repeat(20)) }],
  ['a missing project binding', { STG_DATABASE_BINDING: '' }],
  ['a final release tag', { GITHUB_REF: 'refs/tags/v0.3.0' }],
  ['a branch with a candidate name', { GITHUB_REF: 'refs/heads/v0.3.0-rc.12' }],
  ['a dispatch', { GITHUB_EVENT_NAME: 'workflow_dispatch' }],
  ['a partial rerun', { GITHUB_RUN_ATTEMPT: '2' }],
  ['a different workflow', { GITHUB_WORKFLOW_REF: 'fixture/repo/.github/workflows/other.yml@' + tag }],
])('rejects %s before reaching Supabase', async (_name, overrides) => {
  const request = jest.fn();
  await expect(stagingTarget({ ...env, ...overrides }, { request })).rejects.toThrow('Staging database');
  expect(request).not.toHaveBeenCalled();
});

test.each([
  ['DEV', [marker('dev')]],
  ['production', [marker('prod')]],
  ['unmarked', []],
  ['ambiguous', [marker('stg'), marker('dev')]],
])('refuses to bind a %s Supabase project even when the local configuration agrees', async (_name, markers) => {
  const request = jest.fn(async () => Response.json(markers));
  await expect(stagingTarget(env, { bind: true, request })).rejects.toThrow('did not identify the target project as staging');
  expect(request).toHaveBeenCalledTimes(1);
});

const { execFileSync, spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const root = resolve(__dirname, '../../..');
const script = join(root, 'scripts/deploy/stg-database.sh');

test('replays the prior final tag and keeps candidate-only migrations out of the baseline', () => {
  const directory = mkdtempSync(join(tmpdir(), 'stg-release-fixture-'));
  const summary = join(directory, 'summary');
  const destination = join(directory, 'stg-previous-release/supabase/migrations');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'tag.gpgSign=false', ...args], { cwd: directory, encoding: 'utf8', windowsHide: true });
  const migration = name => join(directory, 'supabase/migrations', name);
  const run = () => spawnSync('bash', [script, 'previous'], {
    cwd: directory,
    env: { ...process.env, RUNNER_TEMP: directory, GITHUB_STEP_SUMMARY: summary, GITHUB_REF_NAME: 'v0.3.0-rc.12' },
    encoding: 'utf8',
    windowsHide: true,
  });

  try {
    git('init', '--initial-branch=main');
    mkdirSync(join(directory, 'supabase/migrations'), { recursive: true });
    writeFileSync(join(directory, 'supabase/config.toml'), 'project_id = "test"\\n');
    writeFileSync(migration('20261101000000_base.sql'), 'select 1;\\n');
    git('add', 'supabase');
    git('commit', '-m', 'base');
    expect(run()).toMatchObject({ status: 0 });
    expect(existsSync(destination)).toBe(false);
    expect(readFileSync(summary, 'utf8')).toContain('Previous release baseline: zero migrations');

    git('tag', '-a', 'v0.2.0', '-m', 'release');
    writeFileSync(migration('20261102000000_candidate.sql'), 'select 2;\\n');
    git('add', 'supabase');
    git('commit', '-m', 'candidate changes');
    git('tag', '-a', 'v0.3.0-rc.11', '-m', 'an earlier candidate');
    expect(run()).toMatchObject({ status: 0 });
    expect(readdirSync(destination)).toEqual(['20261101000000_base.sql']);
    expect(readFileSync(summary, 'utf8')).toContain('Previous release baseline: v0.2.0 (' + git('rev-parse', 'v0.2.0^{commit}').trim() + ')');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
