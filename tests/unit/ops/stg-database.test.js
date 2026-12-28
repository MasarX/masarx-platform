const { createHash } = require('node:crypto');
const { stagingTarget, cleanupRecord, emptyCandidateStorage, runStagingDatabase } = require('../../../scripts/deploy/stg-database.cjs');

const ref = 'a'.repeat(20);
const digest = value => createHash('sha256').update(value).digest('hex');
const tag = 'refs/tags/v0.3.0-rc.12';
const env = {
  GITHUB_ACTIONS: 'true',
  GITHUB_EVENT_NAME: 'push',
  GITHUB_RUN_ATTEMPT: '1',
  GITHUB_REF: tag,
  GITHUB_REPOSITORY: 'fixture/repo',
  GITHUB_WORKFLOW_REF: 'fixture/repo/.github/workflows/main.yml@' + tag,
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

test('accepts a main-train push from the consolidated workflow', async () => {
  const request = jest.fn(async () => Response.json([marker('stg')]));
  await expect(stagingTarget({
    ...env,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_WORKFLOW_REF: 'fixture/repo/.github/workflows/main.yml@refs/heads/main',
  }, { request })).resolves.toMatchObject({ binding: digest(ref) });
});

test.each([
  ['DEV environment configuration', { DEPLOY_TARGET_ENV: 'dev' }],
  ['production environment configuration', { DEPLOY_TARGET_ENV: 'prod' }],
  ['another project URL', { NEXT_PUBLIC_SUPABASE_URL: 'https://other.example.invalid' }],
  ['a changed project binding', { STG_DATABASE_BINDING: digest('b'.repeat(20)) }],
  ['a missing project binding', { STG_DATABASE_BINDING: '' }],
  ['a final release tag', { GITHUB_REF: 'refs/tags/v0.3.0' }],
  ['a branch with a candidate name', { GITHUB_REF: 'refs/heads/v0.3.0-rc.12' }],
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
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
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
  const run = (overrides = {}) => spawnSync('bash', [script, 'previous'], {
    cwd: directory,
    env: {
      ...process.env, RUNNER_TEMP: directory, GITHUB_STEP_SUMMARY: summary, GITHUB_REF_NAME: 'v0.3.0-rc.12',
      GITHUB_OUTPUT: join(directory, 'outputs'), ...overrides,
    },
    encoding: 'utf8',
    windowsHide: true,
  });

  try {
    git('init', '--initial-branch=main');
    mkdirSync(join(directory, 'supabase/migrations'), { recursive: true });
    copyFileSync(join(root, 'supabase/config.toml'), join(directory, 'supabase/config.toml'));
    mkdirSync(join(directory, 'supabase/templates'));
    for (const template of ['invite.html', 'recovery.html']) {
      copyFileSync(join(root, 'supabase/templates', template), join(directory, 'supabase/templates', template));
    }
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
    const stagedProject = resolve(destination, '../..');
    const config = readFileSync(join(stagedProject, 'supabase/config.toml'), 'utf8');
    const paths = [...config.matchAll(/^content_path = "\.\/(supabase\/templates\/[^"]+)"\r?$/gm)].map(([, filename]) => filename);
    expect(paths).toEqual(['supabase/templates/invite.html', 'supabase/templates/recovery.html']);
    for (const filename of paths) {
      expect(readFileSync(join(stagedProject, filename))).toEqual(readFileSync(join(root, filename)));
    }
    expect(readFileSync(summary, 'utf8')).toContain('Previous release baseline: v0.2.0 (' + git('rev-parse', 'v0.2.0^{commit}').trim() + ')');
    rmSync(join(directory, 'stg-previous-release'), { recursive: true, force: true });
    writeFileSync(join(directory, 'outputs'), '');
    expect(run({ GITHUB_REF_NAME: 'main' })).toMatchObject({ status: 0 });
    expect(readdirSync(destination)).toEqual(['20261101000000_base.sql']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('existing Storage objects stop both admission and mutation authorization', async () => {
  const storage = [{ bucket_id: 'fixture', name: 'pre-existing' }];
  const request = jest.fn(async url => {
    if (url.endsWith('/secrets')) return Response.json([marker('stg')]);
    if (url.endsWith('/database/query')) return Response.json(storage);
    throw new Error('Unexpected mutation or cleanup receipt');
  });
  for (const mode of ['open', 'start']) {
    await expect(runStagingDatabase(mode, {
      ...env, GH_TOKEN: 'github-fixture', GITHUB_RUN_ID: '11', GITHUB_SHA: 'b'.repeat(40),
    }, request)).rejects.toThrow('Storage contains existing objects');
  }
  expect(request.mock.calls.map(([url]) => new URL(url).hostname)).toEqual(Array(4).fill('api.supabase.com'));
  expect(request.mock.calls.filter(([url]) => url.endsWith('/database/query')).map(([, options]) =>
    JSON.parse(options.body).query)).toEqual(Array(2).fill('SELECT bucket_id, name FROM storage.objects ORDER BY bucket_id, name'));
});

test('removes only inventoried candidate objects through the bound project Storage API and verifies zero remaining', async () => {
  const object = { bucket_id: 'fixtures', name: 'candidate/example.txt' };
  const token = ['synthetic', Buffer.from(JSON.stringify({ ref, role: 'service_role' })).toString('base64url'), 'synthetic'].join('.');
  const management = jest.fn()
    .mockResolvedValueOnce([object])
    .mockResolvedValueOnce([{ name: 'service_role', api_key: token }])
    .mockResolvedValueOnce([]);
  const request = jest.fn(async () => Response.json([object]));
  await emptyCandidateStorage(management, ref, request);
  expect(request).toHaveBeenCalledWith('https://' + ref + '.supabase.co/storage/v1/object/fixtures', expect.objectContaining({
    method: 'DELETE', body: JSON.stringify({ prefixes: [object.name] }), redirect: 'error',
  }));
  expect(management.mock.calls.map(([path]) => path)).toEqual(['/database/query', '/api-keys?reveal=true', '/database/query']);
  management.mockResolvedValueOnce([object]).mockResolvedValueOnce([{ name: 'service_role', api_key: token }]).mockResolvedValueOnce([object]);
  await expect(emptyCandidateStorage(management, ref, request)).rejects.toThrow('Storage contains existing objects');
});

test('a lost reset runner leaves a durable hold until the wipe settles the admitted obligation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'stg-cleanup-fixture-'));
  const settings = {
    ...env, GH_TOKEN: 'github-fixture', GITHUB_RUN_ID: '11', GITHUB_SHA: 'b'.repeat(40), STG_CLEANUP_ID: '14',
    GITHUB_STEP_SUMMARY: join(directory, 'summary'),
  };
  const binding = env.STG_DATABASE_BINDING;
  const deployment = {
    id: 14, task: 'staging-database-cleanup', sha: settings.GITHUB_SHA, environment: 'stg',
    payload: { binding, run: settings.GITHUB_RUN_ID },
  };
  let latest;
  const request = jest.fn(async (url, options) => {
    const path = new URL(url).pathname;
    if (options.method === 'POST' && path.endsWith('/statuses')) {
      latest = JSON.parse(options.body);
      return Response.json(latest, { status: 201 });
    }
    if (path.endsWith('/statuses')) return Response.json(latest ? [latest] : []);
    if (path.endsWith('/deployments/14')) return Response.json(deployment);
    if (path.endsWith('/deployments') && options.method === 'POST') return Response.json({ id: 15 }, { status: 201 });
    if (path.endsWith('/deployments')) return Response.json([deployment]);
    throw new Error('Unexpected request');
  });

  try {
    await cleanupRecord(settings, binding, request).start();
    const later = cleanupRecord({ ...settings, GITHUB_RUN_ID: '12' }, binding, request);
    await expect(later.open()).rejects.toThrow('unresolved cleanup obligation');
    expect(readFileSync(settings.GITHUB_STEP_SUMMARY, 'utf8')).toContain('prior deployment record 14 has no verified cleanup');
    // A new runner needs only the admitted record. The reset runner supplies no outputs.
    const wipe = cleanupRecord(settings, binding, request);
    await expect(wipe.current()).resolves.toEqual({ id: 14, active: true });
    await wipe.close();
    expect(latest).toEqual({ state: 'inactive', description: 'Staging database cleanup verified', auto_inactive: false });
    await expect(later.open()).resolves.toBe(15);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
