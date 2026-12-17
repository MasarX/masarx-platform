const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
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
  const reader = ci.jobs.unit;
  const writerSetup = writer.steps.find(step => step.id === 'node');
  const readerSetup = reader.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
  const writerInstall = writer.steps.find(step => step.name === 'Populate the workspace and npm caches');
  const readerInstall = reader.steps.find(step => step.id === 'install');
  const cacheSetup = yaml.parse(read(`${readerInstall.uses}/action.yml`)).runs.steps;
  const cacheKeys = cacheSetup.find(step => step.id === 'keys');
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
        'tooling/apps/deploy/package-lock.json',
        'scripts/ops/ci/supabase-cli-asset.js',
        '.github/actions/pinned-supabase/action.yml',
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
        'apps/fieldops/app.config.ts',
        'apps/fieldops/plugins/**',
        'config/ci/fieldops-android.json',
        '**/*.gradle',
        '**/*.gradle.kts',
        '**/gradle.properties',
        '**/gradle-wrapper.properties',
        '**/gradle.lockfile',
        '**/libs.versions.toml',
        'scripts/ops/mobile/fieldops-android-ci.sh',
        'scripts/ops/mobile/fieldops-detox-archive.cjs',
        'tests/e2e/fieldops-e2e-detox/build-fixture-apks.sh',
        '.github/workflows/fieldops-android-ci.yml',
        '.github/workflows/fieldops-android-detox.yml',
        '.github/actions/fieldops-gradle-cache/action.yml',
        'config/ci/load-performance.json',
        'scripts/ci-hosted/load-performance.cjs',
        '.github/actions/k6-go-modules/action.yml',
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
  expect(cacheKeys.env.NPM_CACHE_KEY).toBe("node-cache-${{ runner.os }}-x64-npm-${{ hashFiles('package-lock.json') }}");
  expect(restoreDownloads.with.key).toBe('${{ steps.keys.outputs.npm }}');
  expect(restoreDownloads.if).toContain("steps.workspace.outputs.cache-hit != 'true'");
  expect(writerInstall.uses).toBe(readerInstall.uses);
  expect(writerInstall.with).toEqual({ save: 'true', 'download-cache-restored': "${{ steps.node.outputs.cache-hit == 'true' }}" });
  expect(restoreWorkspace.uses).toMatch(/^actions\/cache\/restore@[a-f0-9]{40}$/);
  expect(cacheKeys.env.WORKSPACE_CACHE_KEY).toContain("hashFiles('package-lock.json', '**/package.json', '**/.npmrc', '.nvmrc',");
  expect(restoreWorkspace.with.key).toBe('${{ steps.keys.outputs.workspace }}');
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
  const pinnedVersion = manager.slice('npm@'.length);
  const npmArgs = ['--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=0'];
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-tasks-install-'));
  try {
    fs.writeFileSync(path.join(temp, 'package.json'), JSON.stringify({ packageManager: manager }));
    await install(checked, false, { currentNpmVersion: () => '10.0.0', cwd: temp });
    expect(checked.mock.calls).toEqual([
      ['npm', ['install', '--global', manager, ...npmArgs]],
      ['npm', ['ci', ...npmArgs]],
    ]);

    checked.mockClear();
    await install(checked, false, { currentNpmVersion: () => null, cwd: temp });
    expect(checked.mock.calls).toEqual([
      ['npm', ['install', '--global', manager, ...npmArgs]],
      ['npm', ['ci', ...npmArgs]],
    ]);

    checked.mockClear();
    await install(checked, false, { currentNpmVersion: () => pinnedVersion, cwd: temp });
    expect(checked.mock.calls).toEqual([['npm', ['ci', ...npmArgs]]]);

    checked.mockClear();
    await expect(install(checked, true, { currentNpmVersion: () => pinnedVersion, cwd: temp }))
      .rejects.toThrow('Restored npm workspace is incomplete');
    expect(checked.mock.calls).toEqual([]);

    fs.mkdirSync(path.join(temp, 'node_modules'));
    fs.writeFileSync(path.join(temp, 'node_modules/.package-lock.json'), '{}');

    checked.mockClear();
    await install(checked, true, { currentNpmVersion: () => pinnedVersion, cwd: temp });
    expect(checked.mock.calls).toEqual([]);

    checked.mockClear();
    await install(checked, true, { currentNpmVersion: () => '10.0.0', cwd: temp });
    expect(checked.mock.calls).toEqual([['npm', ['install', '--global', manager, ...npmArgs]]]);

    fs.writeFileSync(path.join(temp, 'package.json'), JSON.stringify({ packageManager: 'npm@^11.0.0' }));
    checked.mockClear();
    await expect(install(checked, true, { currentNpmVersion: () => pinnedVersion, cwd: temp }))
      .rejects.toThrow('Exact npm packageManager required');
    expect(checked.mock.calls).toEqual([]);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('database and browser jobs restore service archives before startup and only main pushes save verified misses', () => {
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
  const { fieldops: browser } = yaml.parse(read('.github/workflows/signed-in-browser.yml')).jobs;
  const browserRestore = browser.steps.findIndex(step => step.uses === action);
  expect(browserRestore).toBeGreaterThan(-1);
  expect(browserRestore).toBeLessThan(browser.steps.findIndex(step => step.id === 'backend'));
  expect(browser.steps[browserRestore]).not.toHaveProperty('if');
  expect(browser.steps[browserRestore]).not.toHaveProperty('with');
  expect(browser['runs-on']).toBe(warmer['runs-on']);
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

test('warms one checksummed Gradle dependency cache on main pushes and restores it before both builds', () => {
  const action = './.github/actions/fieldops-gradle-cache';
  const parse = file => yaml.parse(read(file));
  const warm = parse('.github/workflows/warm-ci-npm-cache.yml').jobs['warm-fieldops-gradle'];
  const android = parse('.github/workflows/fieldops-android-ci.yml').jobs.build;
  const detox = parse('.github/workflows/fieldops-android-detox.yml').jobs;
  const restoreAt = job => job.steps.findIndex(step => step.uses === action);
  const buildAt = job => job.steps.findIndex(step => step.name?.startsWith('Build'));
  for (const job of [android, detox['fixture-detox']]) {
    expect(restoreAt(job)).toBeGreaterThanOrEqual(0);
    expect(restoreAt(job)).toBeLessThan(buildAt(job));
    expect(job.steps.filter(step => step.uses === action)).toHaveLength(1);
    if (job === android) {
      expect(job.steps[restoreAt(job)].if).toBeUndefined();
    } else {
      expect(job.steps[restoreAt(job)].if).toBe("steps.fixture_apks.outputs.cache-hit != 'true'");
    }
  }
  expect(restoreAt(detox.detox)).toBe(-1);
  const androidBuild = android.steps[buildAt(android)];
  expect(android.steps[restoreAt(android)].id).toBe('gradle_cache');
  expect(androidBuild.env.FIELDOPS_GRADLE_CACHE_HIT).toBe('${{ steps.gradle_cache.outputs.cache-hit }}');
  expect(androidBuild.run).toContain('if [[ "$FIELDOPS_GRADLE_CACHE_HIT" == true ]]; then\n  gradle_args+=(--offline)');
  expect(androidBuild.run).toContain('android/gradlew -p android --no-daemon "${gradle_args[@]}"');
  const build = detox['fixture-detox'].steps[buildAt(detox['fixture-detox'])];
  expect(build.env.FIELDOPS_GRADLE_CACHE_HIT).toBe('${{ steps.gradle_cache.outputs.cache-hit }}');
  const buildScript = read('tests/e2e/fieldops-e2e-detox/build-fixture-apks.sh');
  expect(buildScript).toContain('if [[ "${FIELDOPS_GRADLE_CACHE_HIT:-}" == true ]]; then\n  gradle_args+=(--offline)');
  const trusted = "github.event_name == 'push' && github.ref == 'refs/heads/main'";
  expect(warm.if).toContain(trusted);
  expect(warm.steps[restoreAt(warm)].with).toEqual({ 'lookup-only': 'true' });
  expect(warm.steps.at(-2).run).toContain('build-fixture-apks.sh --warm-cache');
  expect(warm.steps.at(-1)).toEqual({
    uses: action,
    if: "steps.gradle_cache.outputs.cache-hit != 'true'",
    with: { 'save-key': '${{ steps.gradle_cache.outputs.cache-key }}' },
  });

  const cacheAction = parse(action + '/action.yml');
  const { steps } = cacheAction.runs;
  const [scope, key, restore, verify, checksum, save] = steps;
  expect(cacheAction.outputs['cache-hit'].value).toBe('${{ steps.verify.outputs.cache-hit }}');
  expect(verify.id).toBe('verify');
  expect(scope.run).toContain('caches/modules-2,wrapper/dists,cache.sha256');
  expect(restore.uses).toBe('actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
  expect(restore.with.path).toBe('${{ steps.scope.outputs.paths }}');
  expect(restore.with.key).toBe('${{ steps.key.outputs.value }}');
  expect(cacheAction.outputs['cache-key'].value).toBe(restore.with.key);
  expect(key.env.GRADLE_CACHE_KEY).toContain("hashFiles('package-lock.json', '.nvmrc'");
  expect(key.env.GRADLE_CACHE_KEY).toContain("'scripts/ops/mobile/fieldops-detox-archive.cjs'");
  for (const gradleInput of ['**/*.gradle', '**/*.gradle.kts', '**/gradle.properties',
    '**/gradle-wrapper.properties', '**/gradle.lockfile']) {
    expect(key.env.GRADLE_CACHE_KEY).toContain("'" + gradleInput + "'");
  }
  expect(restore.with['restore-keys']).toBeUndefined();
  expect(restore.env.SEGMENT_DOWNLOAD_TIMEOUT_MINS).toBe('1');
  expect(verify.run).toContain('sha256sum --check --strict --quiet cache.sha256');
  expect(checksum.if).toContain(trusted);
  expect(checksum.if).toBe("inputs.keys-only != 'true' && inputs.save-key != '' && " + trusted);
  expect(save.if).toBe("steps.checksum.outcome == 'success'");
  expect(save.uses).toBe('actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
  expect(save.with).toEqual({ path: restore.with.path, key: '${{ inputs.save-key }}' });
});

test.each([
  ['verified hit', 'true', 'false', 'Gradle cache hit: 1 MiB verified and unpacked.'],
  ['checksum mismatch', 'false', 'false', 'The restored Gradle cache failed verification.'],
  ['incomplete restore', 'false', 'false', 'The restored Gradle cache failed verification.'],
  ['cache miss', 'false', 'false', 'Gradle cache miss: no usable files restored.'],
  ['lookup', 'true', 'true', 'Gradle cache lookup found the exact archive without downloading it.'],
])('reports a %s and exposes only usable hits to Gradle', (scenario, expectedHit, lookupOnly, message) => {
  const { steps } = yaml.parse(read('.github/actions/fieldops-gradle-cache/action.yml')).runs;
  const verify = steps.find(step => step.id === 'verify');
  const checksum = steps.find(step => step.id === 'checksum');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldops-gradle-cache-'));
  const gradleHome = path.join(temp, 'gradle');
  const output = path.join(temp, 'output');
  const run = (step, env = {}) => execFileSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], {
    encoding: 'utf8',
    env: { ...process.env, GRADLE_USER_HOME: gradleHome, GITHUB_OUTPUT: output, ...env },
    timeout: 5000,
  });

  try {
    if (lookupOnly === 'false') {
      const modules = path.join(gradleHome, 'caches/modules-2');
      const wrapper = path.join(gradleHome, 'wrapper/dists');
      fs.mkdirSync(modules, { recursive: true });
      fs.mkdirSync(wrapper, { recursive: true });
      const artifact = path.join(modules, 'dependency.jar');
      const distribution = path.join(wrapper, 'gradle.zip');
      fs.writeFileSync(artifact, 'dependency');
      fs.writeFileSync(distribution, 'distribution');
      for (const volatile of [path.join(modules, 'modules-2.lock'), path.join(modules, 'gc.properties'),
        path.join(wrapper, 'gradle.zip.lck')]) {
        fs.writeFileSync(volatile, 'temporary');
      }
      run(checksum);
      expect(fs.readdirSync(modules)).toEqual(['dependency.jar']);
      expect(fs.readdirSync(wrapper)).toEqual(['gradle.zip']);
      if (scenario === 'checksum mismatch') fs.writeFileSync(artifact, 'changed dependency');
      if (scenario === 'incomplete restore') fs.rmSync(distribution);
    }

    const log = run(verify, {
      GRADLE_CACHE_HIT: scenario === 'cache miss' ? '' : 'true',
      GRADLE_CACHE_LOOKUP: lookupOnly,
    });
    expect(log).toContain(message);
    expect(fs.readFileSync(output, 'utf8')).toBe('cache-hit=' + expectedHit + '\n');
    expect(fs.existsSync(gradleHome)).toBe(scenario === 'verified hit');
    if (expectedHit === 'false') expect(log).toContain('Gradle will resolve dependencies online.');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('every cache warmer job saves only from main', () => {
  // PRs and merge groups read the default branch's cache scope, so a branch save only adds storage.
  const { jobs } = yaml.parse(read('.github/workflows/warm-ci-npm-cache.yml'));
  expect(Object.keys(jobs).length).toBeGreaterThanOrEqual(5);
  for (const [id, job] of Object.entries(jobs)) {
    expect([id, job.if]).toEqual([id, expect.stringContaining("github.ref == 'refs/heads/main'")]);
    expect([id, job.if]).not.toEqual([id, expect.stringMatching(/\|\|/)]);
  }
});

test('restores the k6 Go modules before each k6 build and only the trusted warmer saves them', () => {
  const action = './.github/actions/k6-go-modules';
  const { jobs } = yaml.parse(read('.github/workflows/public-ci.yml'));
  for (const id of ['database-build', 'database-replay-build']) {
    const { steps } = jobs[id];
    const restore = steps.findIndex(step => step.uses === action);
    expect(restore).toBeGreaterThan(steps.findIndex(step => step.uses === './.github/actions/ci-pgtap-images'));
    expect(restore).toBeLessThan(steps.findIndex(step => step.id === 'qualification'));
    expect(steps[restore].if).toBe("steps.image_preflight.outputs.pinned == 'true' && env.LOAD_PERFORMANCE_REQUESTED == 'true'");
    expect(steps[restore].with).toBeUndefined();
  }
  const nightly = yaml.parse(read('.github/workflows/load-performance.yml')).jobs['load-performance'].steps;
  expect(nightly.findIndex(step => step.uses === action))
    .toBe(nightly.findIndex(step => step.run === 'node scripts/ci-hosted/backend.cjs performance') - 1);

  const warmFile = yaml.parse(read('.github/workflows/warm-ci-npm-cache.yml'));
  const warmer = warmFile.jobs['warm-k6-modules'];
  expect(warmer.needs).toEqual(['warm', 'warm-pgtap-images']);
  expect(warmer.if).toBe("${{ !cancelled() && github.ref == 'refs/heads/main' }}");
  expect(warmer.permissions).toEqual({ actions: 'read', contents: 'read' });
  const [populate, confirm, readback] = warmer.steps.slice(-3);
  expect(populate).toMatchObject({ id: 'k6', uses: action, with: { warm: 'true' } });
  // A warm that leaves no restorable main entry fails the warmer instead of the next merge group.
  // The YAML parser drops the version comment, so the value is the bare pinned SHA.
  expect(confirm.uses).toMatch(/^actions\/cache\/restore@[0-9a-f]{40}$/);
  expect(confirm.with).toEqual({
    path: '${{ steps.k6.outputs.path }}', key: '${{ steps.k6.outputs.key }}',
    'lookup-only': 'true', 'fail-on-cache-miss': 'true',
  });
  expect(readback.env).toEqual({ GH_TOKEN: '${{ github.token }}', CACHE_KEY: '${{ steps.k6.outputs.key }}' });
  expect(readback.run).toContain('select(.key == env.CACHE_KEY) | .size_in_bytes');
  expect(readback.run).toContain('ref=refs/heads/main');
  expect(warmFile.on.push.paths).toEqual(expect.arrayContaining([
    'config/ci/load-performance.json', 'scripts/ci-hosted/load-performance.cjs', '.github/actions/k6-go-modules/action.yml',
  ]));

  const composite = yaml.parse(read(action + '/action.yml'));
  expect(composite.outputs).toEqual({
    key: { description: expect.any(String), value: '${{ steps.modules.outputs.key }}' },
    path: { description: expect.any(String), value: '${{ steps.modules.outputs.path }}' },
  });
  const [key, verified] = composite.runs.steps;
  expect(key.run).toBe('node scripts/ci-hosted/load-performance.cjs cache-key');
  expect(verified).toEqual({
    name: 'Use verified k6 Go modules',
    uses: './.github/actions/ci-verified-cache',
    with: {
      path: '${{ steps.modules.outputs.path }}',
      key: '${{ steps.modules.outputs.key }}',
      run: 'node scripts/ci-hosted/load-performance.cjs cache-verify',
      warm: '${{ inputs.warm }}',
      'lookup-only': '${{ inputs.warm }}',
    },
  });
});

test('keys the k6 module cache on the reviewed pins and verifies a restore offline, treating a failure as one miss', async () => {
  const { goEnvironment, moduleCacheKey, verifyModuleCache } = require('../../../scripts/ci-hosted/load-performance.cjs');
  const { toolchain } = JSON.parse(read('config/ci/load-performance.json'));
  const { createHash } = require('node:crypto');
  expect(moduleCacheKey()).toBe('k6-go-modules-' + createHash('sha256').update(JSON.stringify(toolchain)).digest('hex'));
  // Verification never reaches the proxy or checksum database; the build keeps the reviewed online settings.
  expect(goEnvironment({ HOME: '/h', PATH: '/bin' }, { offline: true })).toMatchObject({ GOPROXY: 'off', GOSUMDB: 'off' });
  expect(goEnvironment({ HOME: '/h', PATH: '/bin' })).toMatchObject({
    GOPROXY: toolchain.goProxy, GOSUMDB: toolchain.checksumDatabase, GOPATH: path.join('/h', 'go'),
  });

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'k6-modules-'));
  try {
    // The cache holds only the module archives and checksum lookups, not the extracted module trees.
    const output = path.join(home, 'github-output');
    execFileSync(process.execPath, [path.join(root, 'scripts/ci-hosted/load-performance.cjs'), 'cache-key'], {
      env: { PATH: process.env.PATH, HOME: home, GITHUB_OUTPUT: output },
    });
    expect(fs.readFileSync(output, 'utf8')).toBe('key=' + moduleCacheKey() + '\npath<<K6_GO_PATHS\n'
      + path.join(home, 'go/pkg/mod/cache/download') + '\n' + path.join(home, 'go/pkg/sumdb') + '\nK6_GO_PATHS\n');

    const rows = [toolchain.builder, ...toolchain.modules];
    const manifest = path.join(home, 'go.mod');
    fs.writeFileSync(manifest, 'module example.test/fixture\n');
    // A restored cache that lacks a module makes the file proxy fail without a network fallback.
    const download = ({ sum, missing } = {}) => jest.fn(async args => {
      if (args[0] !== 'mod') return '';
      const row = rows.find(candidate => args[3] === candidate.module + '@' + candidate.version);
      if (row === missing) throw new Error(`go: ${args[3]}: missing from the file proxy`);
      return JSON.stringify({ Path: row.module, Version: row.version, Sum: sum ?? row.checksum, GoMod: manifest, Dir: home });
    });
    const runner = go => jest.fn(() => go);
    const env = hit => ({ HOME: home, PATH: process.env.PATH, VERIFIED_CACHE_HIT: hit, VERIFIED_CACHE_WARM: 'false' });
    const build = jest.fn();
    const log = jest.fn();
    expect(await verifyModuleCache(env(''), { goFor: runner(download()), build, log })).toBe('miss');
    const hit = runner(download());
    expect(await verifyModuleCache(env('true'), { goFor: hit, build, log })).toBe('verified');
    expect(hit).toHaveBeenCalledWith(expect.anything(), { offline: true, verificationCache: expect.any(String) });
    const options = hit.mock.calls[0][1];
    expect(goEnvironment(env('true'), options)).toMatchObject({
      GOPROXY: pathToFileURL(path.join(home, 'go/pkg/mod/cache/download')).href,
      GOSUMDB: 'off',
      GOMODCACHE: options.verificationCache,
    });
    expect(fs.existsSync(options.verificationCache)).toBe(false);
    expect(hit.mock.results[0].value.mock.calls.map(([args, timeout]) => [args[3], timeout]))
      .toEqual(rows.map(row => [row.module + '@' + row.version, 10_000]));
    expect(await verifyModuleCache({ ...env('true'), VERIFIED_CACHE_WARM: 'true' }, { goFor: runner(download()), build, log }))
      .toBe('present');
    expect(build).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();

    // A checksum mismatch stops at the first pin; a missing second pin stops after two lookups.
    for (const [go, lookups] of [[download({ sum: 'h1:tampered=' }), 1], [download({ missing: rows[1] }), 2]]) {
      log.mockClear();
      fs.mkdirSync(path.join(home, 'go', 'pkg', 'sumdb'), { recursive: true });
      expect(await verifyModuleCache(env('true'), { goFor: runner(go), build, log })).toBe('rejected');
      // One failed lookup, then cleanup: no module is fetched again before the build's own download.
      const calls = go.mock.calls.map(([args]) => args.join(' '));
      expect(calls).toEqual([...rows.slice(0, lookups).map(row => `mod download -json ${row.module}@${row.version}`),
        'clean -modcache']);
      expect(go).toHaveBeenLastCalledWith(['clean', '-modcache'], 60_000);
      expect(fs.existsSync(path.join(home, 'go', 'pkg', 'sumdb'))).toBe(false);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('::warning::Treating the restored k6 Go module cache as a miss'));
    }
    expect(build).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test.each([
  ['matching archive', 'verified'],
  ['changed archive contents', 'rejected'],
  ['changed standalone go.mod', 'rejected'],
])('uses native Go to check the pinned contents of a restored %s', async (fixture, expected) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'k6-integrity-'));
  const module = 'example.test/fixture';
  const version = 'v1.0.0';
  const spec = module + '@' + version;
  const goMod = `module ${module}\n\ngo 1.21\n`;
  const proxy = path.join(home, 'proxy');
  const source = path.join(proxy, module, '@v', version);
  const env = { HOME: home, PATH: process.env.PATH, VERIFIED_CACHE_HIT: 'true' };
  const goEnv = { HOME: home, PATH: env.PATH, GOPATH: path.join(home, 'go'),
    GOENV: 'off', GOSUMDB: 'off', GOTOOLCHAIN: 'local', GOFLAGS: '-modcacherw',
    GOPROXY: pathToFileURL(proxy).href, GOWORK: 'off' };
  const go = args => execFileSync('go', args, { cwd: home, env: goEnv, encoding: 'utf8' });
  const writeArchive = (file, content) => {
    execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', `
import sys
from zipfile import ZipFile

filename, module_version, manifest, content = sys.argv[1:]
with ZipFile(filename, 'w') as archive:
    archive.writestr(module_version + '/go.mod', manifest)
    archive.writestr(module_version + '/README.md', content)
`, file, spec, goMod, content]);
  };
  const config = '../../../config/ci/load-performance.json';
  try {
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source + '.mod', goMod);
    fs.writeFileSync(source + '.info', JSON.stringify({ Version: version, Time: '2025-01-01T00:00:00Z' }));
    writeArchive(source + '.zip', 'Reviewed fixture contents.\n');
    const downloaded = JSON.parse(go(['mod', 'download', '-json', spec]));
    // The workflow saves archives and metadata. It never saves the extracted module tree.
    fs.rmSync(downloaded.Dir, { recursive: true, force: true });
    if (fixture === 'changed archive contents') writeArchive(downloaded.Zip, 'Different fixture contents.\n');
    if (fixture === 'changed standalone go.mod') fs.appendFileSync(downloaded.GoMod, '\n// Different fixture metadata.\n');

    let verifyModuleCache;
    jest.isolateModules(() => {
      jest.doMock(config, () => {
        const actual = jest.requireActual(config);
        return { ...actual, toolchain: { ...actual.toolchain,
          builder: { module, version, checksum: downloaded.Sum }, modules: [] } };
      });
      ({ verifyModuleCache } = require('../../../scripts/ci-hosted/load-performance.cjs'));
    });
    const log = jest.fn();
    expect(await verifyModuleCache(env, { log })).toBe(expected);
    expect(fs.existsSync(downloaded.Zip)).toBe(expected === 'verified');
    if (expected === 'rejected') expect(log).toHaveBeenCalledTimes(1);
    else expect(log).not.toHaveBeenCalled();
  } finally {
    jest.dontMock(config);
    try { go(['clean', '-modcache']); } finally { fs.rmSync(home, { recursive: true, force: true }); }
  }
});

const pinnedNpm = () => JSON.parse(read('package.json')).packageManager.slice(4);
const npmFailure = output => Object.assign(new Error('npm exited'), { failure: { output } });

test.each(['npm error code EUSAGE\nlockfile mismatch', 'npm error code EINTEGRITY',
  'npm error code E401', 'unknown failure mentioning ECONNRESET', 'npm error code ECONNRESET\nnpm error code EUSAGE'])(
  'npm ci stops on the first deterministic or ambiguous failure: %s', async output => {
    const checked = jest.fn().mockRejectedValue(npmFailure(output));
    const wait = jest.fn();
    await expect(install(checked, false, { currentNpmVersion: pinnedNpm, wait })).rejects.toThrow('npm exited');
    expect(checked).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

test.each(['EIDLETIMEOUT', 'ECONNRESET', 'E503'])('npm ci logs and bounds a retry for %s', async code => {
  const checked = jest.fn().mockRejectedValue(npmFailure(`npm error code ${code}\n`));
  const wait = jest.fn();
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await expect(install(checked, false, { currentNpmVersion: pinnedNpm, wait })).rejects.toThrow('npm exited');
    expect(checked).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`npm ci: retrying (${code})`));
  } finally { log.mockRestore(); }
});

test('deploy and CI share verified cache readers and only the main warmer requests saves', () => {
  const jobs = name => yaml.parse(read(`.github/workflows/${name}.yml`)).jobs;
  const warm = jobs('warm-ci-npm-cache').warm.steps;
  const publicCi = jobs('public-ci');
  const deploy = jobs('deploy');
  const cli = './.github/actions/pinned-supabase';
  const deps = './.github/actions/ci-workspace-dependencies';
  expect(warm).toContainEqual(expect.objectContaining({ uses: cli, with: { save: 'true' } }));
  expect(warm).toContainEqual(expect.objectContaining({ uses: deps, with: { 'deploy-tools': 'only', save: 'true' } }));
  for (const job of [publicCi['database-build'], publicCi['database-pgtap'], deploy.database, deploy['database-dry-run']]) {
    expect(job.steps.find(step => step.uses === cli)).toBeDefined();
    expect(job.steps.find(step => step.uses === cli).with?.save).toBeUndefined();
  }
  const action = yaml.parse(read(`${cli}/action.yml`)).runs.steps;
  expect(action[0].run).toContain('hostedCliAsset().sha256');
  expect(action[1]).toMatchObject({ uses: './.github/actions/ci-verified-cache',
    with: { key: '${{ steps.pin.outputs.key }}', run: 'node scripts/ci-hosted/backend.cjs cli-archive' } });
  expect(action[2].run).toContain('tar -xzf "$SUPABASE_CLI_ARCHIVE"');
  for (const workflow of ['deploy', 'verify-console-v2-worker', 'verify-prebuilt']) {
    const steps = Object.values(jobs(workflow)).flatMap(job => job.steps || []);
    expect(steps.some(step => step.uses === deps && step.with?.['deploy-tools'] === 'include')).toBe(true);
    expect(read(`.github/workflows/${workflow}.yml`)).not.toMatch(/for attempt in|npm ci\b|supabase\/cli\/releases/);
  }
});

test('a corrupted CLI cache fails before extraction and is never replaced by a download', async () => {
  const { installHostedCli, verifiedCliArchive } = require('../../../scripts/ci-hosted/backend.cjs');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-archive-'));
  const archive = path.join(temp, 'archive');
  const checked = jest.fn();
  try {
    fs.writeFileSync(archive, 'fixture');
    const sha256 = require('node:crypto').createHash('sha256').update('fixture').digest('hex');
    await expect(verifiedCliArchive(archive, undefined, { sha256 })).resolves.toBe(sha256);
    await expect(installHostedCli(checked, { SUPABASE_CLI_ARCHIVE: archive }, temp, temp)).rejects.toThrow('checksum mismatch');
    expect(checked).not.toHaveBeenCalled();
    expect(fs.readFileSync(archive, 'utf8')).toBe('fixture');
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test.each([[503, 2], [404, 1]])('the archive installer classifies HTTP %i without logging response content', async (status, attempts) => {
  const { prepareCliArchive } = require('../../../scripts/ci-hosted/backend.cjs');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-download-'));
  const archive = path.join(temp, 'archive');
  const fetch = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('private response', { status }));
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  const wait = jest.fn();
  try {
    await expect(prepareCliArchive(archive, wait)).rejects.toThrow(`HTTP ${status}`);
    expect(fetch).toHaveBeenCalledTimes(attempts);
    expect(wait).toHaveBeenCalledTimes(attempts - 1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`HTTP ${status}`));
    expect(log.mock.calls.flat().join(' ')).not.toContain('private response');
    expect(fs.existsSync(archive)).toBe(false);
  } finally {
    fetch.mockRestore();
    log.mockRestore();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
