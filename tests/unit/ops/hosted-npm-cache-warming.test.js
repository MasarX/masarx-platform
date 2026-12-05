const fs = require('node:fs');
const path = require('node:path');
const yaml = require('yaml');
const { install } = require('../../../scripts/ci-hosted/tasks.cjs');

const root = path.resolve(__dirname, '../../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('warms the shared workspace and npm caches from main on push, schedule, and dispatch', () => {
  const warmFile = '.github/workflows/warm-ci-npm-cache.yml';
  expect(fs.existsSync(path.join(root, warmFile))).toBe(true);
  const workflow = yaml.parse(read(warmFile));
  const ci = yaml.parse(read('.github/workflows/public-ci.yml'));
  const writer = workflow.jobs.warm;
  const reader = ci.jobs.lint;
  const writerSetup = writer.steps.find(step => step.id === 'node');
  const readerSetup = reader.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
  const writerInstall = writer.steps.find(step => step.name === 'Populate the workspace and npm caches');
  const readerInstall = reader.steps.find(step => step.id === 'install');
  const cacheSetup = yaml.parse(read(`${readerInstall.uses}/action.yml`)).runs.steps;
  const restoreWorkspace = cacheSetup.find(step => step.id === 'workspace');
  const restoreDownloads = cacheSetup.find(step => step.id === 'downloads');
  const saveWorkspace = cacheSetup.find(step => step.uses?.startsWith('actions/cache/save@'));

  expect(workflow.on).toEqual({
    push: {
      branches: ['main'],
      paths: [
        'package-lock.json',
        '**/package.json',
        '**/.npmrc',
        '.nvmrc',
        'scripts/ci-hosted/tasks.cjs',
        '.github/actions/ci-workspace-dependencies/action.yml',
        '.github/actions/ci-chromium/action.yml',
        'scripts/ci-hosted/chromium-dependencies.cjs',
        '.github/actions/ci-chromium-dependencies/action.yml',
        '.github/actions/ci-verified-cache/action.yml',
        'config/ci/deploy-cli-contract.json',
        'scripts/edge/verify-label-renderer-preview.cjs',
        'scripts/edge/runtime-image-contract.cjs',
        '.github/actions/label-renderer-runtime/action.yml',
        'scripts/edge/install-pinned-deno.sh',
        '.github/actions/pinned-deno/action.yml',
        'config/ci/hosted-supabase-images.json',
        'config/ci/hosted-integration-images.json',
        'scripts/ci-hosted/backend.cjs',
        'scripts/ci-hosted/images.cjs',
        '.github/actions/ci-pgtap-image/action.yml',
        '.github/actions/ci-pgtap-images/action.yml',
        warmFile,
      ],
    },
    schedule: [{ cron: '17 5 * * *' }],
    workflow_dispatch: null,
  });
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(writer.if).toBe("github.ref == 'refs/heads/main'");
  expect(writer['runs-on']).toBe(reader['runs-on']);
  expect(writerSetup.uses).toBe(readerSetup.uses);
  expect(writerSetup.with['node-version-file']).toBe(readerSetup.with['node-version-file']);
  expect(writerSetup.with.cache).toBe('npm');
  expect(writerSetup.with['cache-dependency-path']).toBe('package-lock.json');
  expect(writerSetup.env.NPM_CONFIG_CACHE).toBe(restoreDownloads.with.path);
  expect(restoreDownloads.with.key).toBe("node-cache-${{ runner.os }}-x64-npm-${{ hashFiles('package-lock.json') }}");
  expect(restoreDownloads.if).toContain("steps.workspace.outputs.cache-hit != 'true'");
  expect(writerInstall.uses).toBe(readerInstall.uses);
  expect(writerInstall.with).toEqual({ save: 'true', 'download-cache-restored': "${{ steps.node.outputs.cache-hit == 'true' }}" });
  expect(restoreWorkspace.uses).toMatch(/^actions\/cache\/restore@[a-f0-9]{40}$/);
  expect(restoreWorkspace.with.key).toContain("hashFiles('package-lock.json', '**/package.json', '**/.npmrc', '.nvmrc',");
  expect(restoreWorkspace.with['restore-keys']).toBeUndefined();
  expect(saveWorkspace.uses).toMatch(/^actions\/cache\/save@[a-f0-9]{40}$/);
  expect(saveWorkspace.with).toEqual({ path: restoreWorkspace.with.path, key: '${{ steps.workspace.outputs.cache-primary-key }}' });
  expect(saveWorkspace.if).toContain("inputs.save == 'true'");
});

test('warms the verified Deno archive from main on push, schedule, and dispatch', () => {
  const workflow = yaml.parse(read('.github/workflows/warm-ci-npm-cache.yml'));
  const writer = workflow.jobs.warm;
  expect(writer.if).toBe("github.ref == 'refs/heads/main'");
  expect(writer.steps.find(step => step.name === 'Populate the pinned Deno cache')).toEqual({
    name: 'Populate the pinned Deno cache',
    uses: './.github/actions/pinned-deno',
    with: { save: 'true' },
  });
});

test('warms Chromium system packages only on a main push or schedule', () => {
  const workflow = yaml.parse(read('.github/workflows/warm-ci-npm-cache.yml'));
  const deploy = yaml.parse(read('.github/workflows/deploy.yml'));
  const writer = workflow.jobs.warm;
  const setup = './.github/actions/ci-chromium-dependencies';
  expect(writer.if).toBe("github.ref == 'refs/heads/main'");
  expect(writer.steps.find(step => step.uses === setup)).toEqual({
    name: 'Populate the verified Chromium dependency cache',
    if: "github.event_name == 'push' || github.event_name == 'schedule'",
    uses: setup,
    with: { warm: 'true' },
  });
  const readers = Object.values(deploy.jobs).flatMap(job => job.steps ?? [])
    .filter(step => step.name === 'Install lockfile-selected Chromium');
  expect(readers).toHaveLength(5);
  for (const reader of readers) {
    expect(reader.uses).toBe(setup);
    expect(reader.with).toBeUndefined();
  }
  const action = yaml.parse(read(setup + '/action.yml'));
  expect(action.inputs.warm.default).toBe('false');
  const [plan, cache] = action.runs.steps;
  expect(plan.run).toBe('node scripts/ci-hosted/chromium-dependencies.cjs plan');
  expect(cache.uses).toBe('./.github/actions/ci-verified-cache');
  expect(cache.with).toEqual({
    path: '${{ runner.temp }}/chromium-debs',
    key: '${{ steps.deps.outputs.key }}',
    run: 'node scripts/ci-hosted/chromium-dependencies.cjs install',
    warm: '${{ inputs.warm }}',
    'lookup-only': '${{ inputs.warm }}',
  });
});

test('keeps pinned npm on cache hits and uses the locked install on misses', async () => {
  const checked = jest.fn().mockResolvedValue(undefined);
  const manager = JSON.parse(read('package.json')).packageManager;
  const npmArgs = ['--ignore-scripts', '--no-audit', '--no-fund'];
  await install(checked);
  expect(checked.mock.calls).toEqual([
    ['npm', ['install', '--global', manager, ...npmArgs]],
    ['npm', ['ci', ...npmArgs]],
  ]);
  checked.mockClear();
  await install(checked, true);
  expect(checked.mock.calls).toEqual([['npm', ['install', '--global', manager, ...npmArgs]]]);
});

test('database jobs restore every applicable pin before setup and only main pushes save verified misses', () => {
  const action = './.github/actions/ci-pgtap-images';
  const { jobs } = yaml.parse(read('.github/workflows/public-ci.yml'));
  const warmer = yaml.parse(read('.github/workflows/warm-ci-npm-cache.yml')).jobs['warm-pgtap-images'];
  for (const id of ['database-build', 'database-replay-build', 'database-pgtap']) {
    const job = jobs[id];
    const restore = job.steps.findIndex(step => step.uses === action);
    expect(restore).toBeGreaterThan(-1);
    expect(restore).toBeLessThan(job.steps.findIndex(step => step.id === 'qualification'));
    expect(job.steps[restore].with).toEqual(id === 'database-pgtap'
      ? undefined : { integration: '${{ env.LOAD_PERFORMANCE_REQUESTED }}' });
    expect(warmer['runs-on']).toBe(job['runs-on']);
  }
  expect(jobs['database-build'].env.LOAD_PERFORMANCE_REQUESTED).toBe(
    "${{ github.event_name != 'pull_request' }}",
  );
  expect(jobs['database-replay-build'].env.LOAD_PERFORMANCE_REQUESTED).toBe(
    "${{ github.event_name != 'pull_request' }}",
  );
  expect(warmer.steps.at(-1)).toEqual({ uses: action, with: { warm: 'true' } });
  const trusted = "github.event_name == 'push' && github.ref == 'refs/heads/main'";
  expect(warmer.if).toContain(trusted);
  const roles = name => JSON.parse(read('config/ci/hosted-' + name + '-images.json')).map(pin => pin.role);
  const { steps } = yaml.parse(read(action + '/action.yml')).runs;
  expect(steps.filter(step => !step.if).map(step => step.with.role)).toEqual(roles('supabase'));
  expect(steps.filter(step => step.if === "inputs.integration == 'true'").map(step => step.with.role))
    .toEqual(roles('integration'));
  const image = yaml.parse(read(steps[0].uses + '/action.yml')).runs.steps;
  const restore = image.find(step => step.id === 'archive');
  const fill = image.find(step => step.id === 'fill');
  const save = image.find(step => step.uses?.startsWith('actions/cache/save@'));
  expect(restore.uses).toMatch(/^actions\/cache\/restore@[a-f0-9]{40}$/);
  expect(restore.with['restore-keys']).toBeUndefined();
  expect(fill.if).toContain(trusted);
  expect(fill.if).toContain("steps.archive.outputs.cache-hit != 'true'");
  expect(save.if).toContain(trusted);
  expect(save.if).toContain("steps.fill.outcome == 'success'");
  expect(save.uses).toBe(restore.uses.replace('/restore@', '/save@'));
  expect(save.with).toEqual({ path: restore.with.path, key: restore.with.key });
});
