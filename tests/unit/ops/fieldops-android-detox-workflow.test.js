const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runInNewContext } = require('node:vm');
const yaml = require('yaml');

const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
const root = path.resolve(__dirname, '../../..');
const source = fs.readFileSync(path.join(root, '.github/workflows/fieldops-android-detox.yml'), 'utf8');
const workflow = yaml.parse(source);
const image = workflow.env.FIELDOPS_ANDROID_SYSTEM_IMAGE;
const install = workflow.jobs.detox.steps.find(step => step.name === 'Install verified Android emulator packages');
const buildTools = workflow.jobs['fixture-detox'].env.ANDROID_BUILD_TOOLS;

test('refreshes the signed APK on main twice a week within its artifact retention window', () => {
  const signing = yaml.parse(fs.readFileSync(path.join(root, '.github/workflows/fieldops-android-ci.yml'), 'utf8'));
  expect(signing.on.workflow_dispatch).toBeNull();
  expect(signing.on.schedule).toEqual([{ cron: expect.stringMatching(/^[0-5]?\d (?:[01]?\d|2[0-3]) \* \* 1,4$/) }]);
  expect(signing.jobs.build.if).toBe("github.ref == 'refs/heads/main'");
  expect(signing.jobs.sign.steps.find(step => step.with?.name?.startsWith('fieldops-android-ci-'))
    .with['retention-days']).toBe(7);
  expect(signing.jobs.build.steps.find(step => step.id === 'build').run).toContain(':app:bundleRelease');
  expect(signing.jobs.sign.steps.find(step => step.name === 'Verify both signatures and write the receipt').run)
    .toContain('fieldops.aab');
  expect(signing.jobs.sign.steps.find(step => step.name === 'Verify both signatures and write the receipt').run)
    .toContain('aab_sha256');
});

const repository = 'example/fieldops';
const commit = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const archiveReader = 'scripts/ops/mobile/fieldops-detox-archive.cjs';
const verifyReceipt = workflow.jobs.detox.steps.find(step => step.name === 'Verify signed-build receipt');

test('workflow_run smoke tests align with the commit that produced the signed APK', () => {
  const checkout = workflow.jobs.detox.steps.find(step => step.uses?.startsWith('actions/checkout@'));
  expect(checkout?.with?.ref).toBe('${{ github.sha }}');
  const align = workflow.jobs.detox.steps.find(step => step.name === 'Align workflow-run tests with the signed APK source');
  expect(align?.if).toBe("github.event_name == 'workflow_run'");
  expect(align?.env?.APK_SOURCE_SHA).toBe('${{ github.event.workflow_run.head_sha }}');
  expect(align?.run).toContain('git fetch --no-tags --depth=1 origin "$APK_SOURCE_SHA"');
  expect(align?.run).toContain('git checkout --detach "$APK_SOURCE_SHA"');
});

test('the signing build and smoke verification use the same locked Detox archive reader', () => {
  const source = fs.readFileSync(path.join(root, '.github/workflows/fieldops-android-ci.yml'), 'utf8');
  const signing = yaml.parse(source);
  const build = signing.jobs.build.steps.find(step => step.id === 'build');
  expect(build['working-directory']).toBe('apps/fieldops');
  expect(build.env.DETOX_VERSION).toBeUndefined();
  expect(build.env.DETOX_ARCHIVE_SHA512).toBeUndefined();
  expect(build.run).toContain(`detox_archive=$(node ../../${archiveReader} --json)`);
  expect(build.run).toContain('DETOX_VERSION=$(jq -er .version <<< "$detox_archive")');
  expect(build.run).toContain('DETOX_ARCHIVE_URL=$(jq -er .url <<< "$detox_archive")');
  expect(build.run).toContain('DETOX_ARCHIVE_SHA512=$(jq -er .sha512 <<< "$detox_archive")');
  expect(build.run).toContain('"$DETOX_ARCHIVE_URL" --output "$archive"');
  expect(build.run).toContain('"$DETOX_ARCHIVE_SHA512" "$archive" | sha512sum --check');
  expect(build.run.indexOf('sha512sum --check')).toBeLessThan(build.run.indexOf('tar -xzf'));
  expect(build.run).toContain('"$DETOX_VERSION" >> "$GITHUB_OUTPUT"');
  expect(signing.jobs.build.outputs.detox_version).toBe('${{ steps.build.outputs.detox_version }}');
  expect(verifyReceipt.run).toContain(`version=$(node ${archiveReader} --version)`);
});

function withDetoxCheckout(lockVersion, run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldops-detox-checkout-'));
  try {
    const helper = path.join(directory, archiveReader);
    fs.mkdirSync(path.dirname(helper), { recursive: true });
    fs.copyFileSync(path.join(root, archiveReader), helper);
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ devDependencies: { detox: '1.2.3' } }));
    fs.writeFileSync(path.join(directory, 'package-lock.json'), JSON.stringify({
      packages: {
        'node_modules/detox': {
          version: lockVersion,
          resolved: `https://registry.npmjs.org/detox/-/detox-${lockVersion}.tgz`,
          integrity: 'sha512-' + Buffer.alloc(64).toString('base64'),
        },
      },
    }));
    return run(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test.each([
  ['matching pins and receipt', '1.2.3', '1.2.3', 0],
  ['a different receipt version', '1.2.3', '1.2.2', 1],
  ['manifest and lockfile drift even with a matching receipt', '1.2.4', '1.2.3', 1],
])('signed-build receipt verification handles %s', (_label, lockVersion, receiptVersion, status) => {
  const result = withDetoxCheckout(lockVersion, directory => {
    const apk = 'synthetic APK';
    const sha256 = createHash('sha256').update(apk).digest('hex');
    for (const name of ['fieldops.apk', 'fieldops-androidTest.apk']) {
      fs.writeFileSync(path.join(directory, name), apk);
    }
    fs.writeFileSync(path.join(directory, 'receipt.json'), JSON.stringify({
      commit, tree, detox_version: receiptVersion, apk_sha256: sha256, test_apk_sha256: sha256,
    }));
    return spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-s'], {
      cwd: directory,
      input: 'git() { [[ "$*" == "rev-parse HEAD" ]] && printf "test-source\\n"; }\n' + verifyReceipt.run,
      env: { ...process.env, BASH_ENV: '', APK_COMMIT: commit, APK_TREE: tree, FIELDOPS_DETOX_APK_DIR: directory },
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(status);
  if (status === 0) {
    expect(result.stdout).toContain('fieldops-androidTest.apk: OK');
  } else {
    expect(result.stdout).toBe('');
  }
  if (lockVersion !== '1.2.3') expect(result.stderr).toContain('must match the Detox version');
});

test('the fixture build rejects an installed Detox version that differs from the shared pin', () => {
  const result = withDetoxCheckout('1.2.3', directory => {
    const installed = path.join(directory, 'node_modules/detox');
    fs.mkdirSync(installed, { recursive: true });
    fs.writeFileSync(path.join(installed, 'package.json'), JSON.stringify({ version: '1.2.4' }));
    return spawnSync(bash, [path.join(root, 'tests/e2e/fieldops-e2e-detox/build-fixture-apks.sh'), '--warm-cache'], {
      cwd: directory,
      env: { ...process.env, BASH_ENV: '', GITHUB_WORKSPACE: directory, RUNNER_TEMP: directory },
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('Installed Detox version does not match the root lockfile.');
});

const signingRun = (id, event, fields = {}) => ({
  id, event, run_attempt: 2, head_sha: commit, head_branch: 'main', conclusion: 'success',
  head_repository: { full_name: repository }, created_at: '2026-12-01T00:00:00Z',
  ...fields,
});
const untrustedRuns = [
  ['push event', { event: 'push' }],
  ['non-main branch', { head_branch: 'other' }],
  ['other repository', { head_repository: { full_name: 'example/fork' } }],
  ['failed run', { conclusion: 'failure' }],
];

test.each([
  ['manual run', signingRun(101, 'workflow_dispatch'), true],
  ['scheduled run', signingRun(101, 'schedule'), true],
  ...untrustedRuns.map(([label, fields]) => [label, signingRun(101, 'workflow_dispatch', fields), false]),
])('workflow_run smoke admission for a %s', (_label, producer, admitted) => {
  expect(runInNewContext(workflow.jobs.detox.if, {
    github: { repository, event_name: 'workflow_run', event: { workflow_run: producer } },
    inputs: {},
  })).toBe(admitted);
});

const selectApks = workflow.jobs.detox.steps.find(step => step.name === 'Select the signed APK pair');
const artifact = (run, expired = false) => ({ name: 'fieldops-android-ci-' + run.run_attempt, expired });
function selectWithFixtures({ runs = [], artifacts = {}, producer, sourceTree = tree }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldops-apk-'));
  try {
    fs.writeFileSync(path.join(directory, 'runs.json'), JSON.stringify({ workflow_runs: runs }));
    fs.writeFileSync(path.join(directory, 'artifacts.json'), JSON.stringify(artifacts));
    fs.writeFileSync(path.join(directory, 'event.json'), JSON.stringify({ workflow_run: producer }));
    const result = spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-s'], {
      cwd: directory,
      input: String.raw`
gh() {
  local endpoint="$2" response run
  [[ "$1" == api && "$endpoint" == "repos/$GITHUB_REPOSITORY/"* ]] || return 1
  printf '%s\n' "$endpoint" >> requests
  case "$endpoint" in
    */actions/workflows/fieldops-android-ci.yml/runs\?*) response=$(cat runs.json) ;;
    */actions/runs/*/artifacts\?name=fieldops-android-ci-*)
      run=$(cut -d / -f 6 <<< "$endpoint")
      response=$(jq --arg run "$run" '{artifacts: (.[$run] // [])}' artifacts.json) ;;
    */git/commits/*) response=$(jq -n --arg sha "$SOURCE_TREE" '{tree: {sha: $sha}}') ;;
    *) return 1 ;;
  esac
  if [[ "$#" == 4 && "$3" == --jq ]]; then
    jq -r "$4" <<< "$response"
  else
    printf '%s\n' "$response"
  fi
}
` + selectApks.run,
      env: {
        ...process.env, BASH_ENV: '', GITHUB_REPOSITORY: repository, GITHUB_OUTPUT: 'outputs',
        GITHUB_EVENT_NAME: producer ? 'workflow_run' : 'merge_group', GITHUB_EVENT_PATH: 'event.json',
        SOURCE_TREE: sourceTree,
      },
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    const read = file => fs.existsSync(path.join(directory, file)) ? fs.readFileSync(path.join(directory, file), 'utf8') : '';
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    return { status: result.status, log: result.stdout, outputs: read('outputs'), requests: read('requests') };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const selectedOutputs = run => 'run=' + run.id + '\nname=' + artifact(run).name +
  '\ncommit=' + commit + '\ntree=' + tree + '\n';
const recovery = /::error::.*signed FieldOps APK artifact.*(expired|missing).*Dispatch fieldops-android-ci\.yml on main/;

test.each(['schedule', 'workflow_dispatch'])('selects the newest fresh %s artifact', event => {
  const older = signingRun(101, event === 'schedule' ? 'workflow_dispatch' : 'schedule');
  const newest = signingRun(102, event, { created_at: '2026-12-02T00:00:00Z' });
  const result = selectWithFixtures({ runs: [older, newest], artifacts: { 101: [artifact(older)], 102: [artifact(newest)] } });
  expect(result).toMatchObject({ status: 0, outputs: selectedOutputs(newest) });
  expect(result.requests).toContain('/actions/runs/102/artifacts?name=' + artifact(newest).name);
  expect(result.requests).not.toContain('/actions/runs/101/artifacts');
});

test('falls back when the newest attempt has expired and ignores artifacts from other attempts', () => {
  const older = signingRun(101, 'schedule');
  const newest = signingRun(102, 'workflow_dispatch', { created_at: '2026-12-02T00:00:00Z' });
  const wrongAttempt = artifact({ ...newest, run_attempt: 1 });
  const result = selectWithFixtures({
    runs: [newest, older], artifacts: { 101: [artifact(older)], 102: [artifact(newest, true), wrongAttempt] },
  });
  expect(result).toMatchObject({ status: 0, outputs: selectedOutputs(older) });
  expect(result.requests).toMatch(/runs\/102\/artifacts[^\n]+\n[^\n]+runs\/101\/artifacts/);
});

test('reports recovery when every recent signed APK artifact is missing or expired', () => {
  const expired = signingRun(101, 'workflow_dispatch');
  const missing = signingRun(102, 'schedule');
  const result = selectWithFixtures({ runs: [expired, missing], artifacts: { 101: [artifact(expired, true)] } });
  expect(result).toMatchObject({ status: 1, log: expect.stringMatching(recovery), outputs: '' });
  expect(result.requests).not.toContain('/git/commits/');
});

test.each([
  ...untrustedRuns,
  ['invalid run ID', { id: 'invalid' }],
  ['invalid attempt', { run_attempt: 0 }],
  ['invalid commit', { head_sha: 'invalid' }],
])('does not look up artifacts for a candidate with %s', (_label, fields) => {
  const run = signingRun(101, 'workflow_dispatch', fields);
  const result = selectWithFixtures({ runs: [run], artifacts: { [run.id]: [artifact(run)] } });
  expect(result).toMatchObject({ status: 1, outputs: '' });
  expect(result.requests).not.toContain('/actions/runs/');
});

test('workflow_run selects only the triggering run and requires its fresh artifact', () => {
  const producer = signingRun(102, 'schedule');
  const fresh = selectWithFixtures({ producer, artifacts: { 102: [artifact(producer)] } });
  expect(fresh).toMatchObject({ status: 0, outputs: selectedOutputs(producer) });
  const unavailable = selectWithFixtures({ producer, runs: [signingRun(101, 'workflow_dispatch')] });
  expect(unavailable).toMatchObject({ status: 1, log: expect.stringMatching(recovery), outputs: '' });
  expect(unavailable.requests).not.toContain('/actions/workflows/');
  expect(unavailable.requests).not.toContain('/git/commits/');
});

test('rejects a malformed tree SHA before exposing the APK outputs', () => {
  const producer = signingRun(102, 'workflow_dispatch');
  expect(selectWithFixtures({
    producer, artifacts: { 102: [artifact(producer)] }, sourceTree: 'invalid',
  })).toMatchObject({ status: 1, outputs: '' });
});

const digest = text => createHash('sha1').update(text).digest('hex');
const smokePackages = ['EMULATOR', 'SYSTEM_IMAGE'];

test.each([
  ['detox', 'Run the native Detox suite'],
  ['fixture-detox', 'Start and seed the disposable backend while the emulator boots'],
])('%s installs the locked workspace through the shared action', (jobId, consumerName) => {
  const { steps } = workflow.jobs[jobId];
  const setupNode = steps.find(step => step.uses?.startsWith('actions/setup-node@'));
  const installs = steps.filter(step => step.uses === './.github/actions/ci-workspace-dependencies');
  expect(installs).toHaveLength(1);
  const [workspaceInstall] = installs;
  expect(setupNode?.with).toMatchObject({ 'node-version-file': '.nvmrc', 'package-manager-cache': false });
  expect(workspaceInstall.if).toBeUndefined();
  expect(workspaceInstall.with).toBeUndefined();
  expect(steps.indexOf(setupNode)).toBeLessThan(steps.indexOf(workspaceInstall));
  expect(steps.indexOf(workspaceInstall)).toBeLessThan(steps.findIndex(step => step.name === consumerName));
});

test('the Detox workflow has no direct npm ci command', () => {
  expect(source).not.toMatch(/\bnpm\s+ci\b/);
});

test('both Detox legs restore exact shared SDK pins and save verified misses only from trusted main runs', () => {
  const packages = [...smokePackages, 'PLATFORM', 'BUILD_TOOLS', 'NDK', 'CMAKE'];
  expect(Object.keys(workflow.jobs).sort()).toEqual(['detox', 'fixture-detox']);
  expect(workflow.jobs.detox['runs-on']).toBe(workflow.jobs['fixture-detox']['runs-on']);
  const cachePin = '55cc8345863c7cc4c66a329aec7e433d2d1c52a9';
  expect(workflow.env.KEEP_SDK_ARCHIVES).toBe("${{ github.ref == 'refs/heads/main' && " +
    "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') }}");
  expect(install.name).toBe('Install verified Android emulator packages');
  expect(install.if).toBeUndefined();
  expect(install.env.SDK_ARCHIVES).toBe('${{ runner.temp }}/${{ env.SDK_ARCHIVE_DIR }}');
  for (const prefix of packages) {
    expect(workflow.env[prefix + '_URL']).toMatch(/^https:\/\/dl\.google\.com\/.+-\w+\.zip$/);
    expect(workflow.env[prefix + '_SHA1']).toMatch(/^[a-f0-9]{40}$/);
  }
  for (const [jobId, jobPackages] of [['detox', smokePackages], ['fixture-detox', packages]]) {
    const steps = workflow.jobs[jobId].steps;
    const checkoutAlignment = steps.some(step => step.name === 'Align workflow-run tests with the signed APK source');
    const cacheStart = 2 + Number(checkoutAlignment);
    const installsAt = cacheStart + jobPackages.length;
    expect(steps[installsAt]).toEqual(install);
    const sdkCacheSteps = steps.filter(step => step.uses?.startsWith('actions/cache/') &&
      (step.id?.startsWith('sdk_') || step.with?.key?.includes('steps.sdk_')));
    expect(sdkCacheSteps).toHaveLength(2 * jobPackages.length);
    for (const [index, prefix] of jobPackages.entries()) {
      const restore = steps[cacheStart + index];
      const save = steps[installsAt + 1 + index];
      const stepId = 'sdk_' + prefix.toLowerCase();
      const sha = '${{ env.' + prefix + '_SHA1 }}';
      expect(restore.id).toBe(stepId);
      expect(restore.if).toBeUndefined();
      expect(restore.uses).toBe('actions/cache/restore@' + cachePin);
      expect(restore.with).toEqual({
        path: install.env.SDK_ARCHIVES + '/' + sha + '.zip',
        key: 'fieldops-sdk-v1-${{ runner.os }}-${{ runner.arch }}-' + sha,
      });
      expect(install.env[prefix + '_CACHE_HIT']).toBe('${{ steps.' + stepId + '.outputs.cache-hit }}');
      expect(save.uses).toBe(restore.uses.replace('/restore@', '/save@'));
      expect(save.with).toEqual({
        path: restore.with.path,
        key: '${{ steps.' + stepId + '.outputs.cache-primary-key }}',
      });
      const expectedSaveIf = jobId === 'fixture-detox' && smokePackages.includes(prefix)
        ? "${{ env.KEEP_SDK_ARCHIVES == 'true' && !inputs.run_smoke && steps." + stepId + ".outputs.cache-hit != 'true' }}"
        : "${{ env.KEEP_SDK_ARCHIVES == 'true' && steps." + stepId + ".outputs.cache-hit != 'true' }}";
      expect(save.if).toBe(expectedSaveIf);
    }
  }
});

function installWithFixtures(badPackage, job = 'detox', cachedPackages = [], keepArchives = false) {
  const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldops-sdk-'));
  const archives = path.join(sdk, 'archives');
  try {
    if (cachedPackages.length) {
      fs.mkdirSync(archives);
      for (const fixture of cachedPackages) {
        fs.writeFileSync(path.join(archives, digest(fixture) + '.zip'), badPackage === fixture ? 'truncated' : fixture);
      }
    }
    const existingBuildTools = path.join(sdk, 'build-tools', buildTools, 'source.properties');
    if (job === 'fixture-detox') {
      fs.mkdirSync(path.dirname(existingBuildTools), { recursive: true });
      fs.writeFileSync(existingBuildTools, 'runner copy');
    }
    const result = spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-s'], {
      cwd: sdk,
      input: String.raw`
curl() {
  while (( $# > 2 )); do shift; done
  local file="$1" package
  package=$(basename "$2")
  printf 'downloaded %s\n' "$package"
  if [[ "$package" == "$BAD_PACKAGE" ]]; then
    printf 'truncated' > "$file"
  else
    printf '%s' "$package" > "$file"
  fi
}
unzip() {
  local folder
  case "$(basename "$2" .zip)" in
    "$EMULATOR_SHA1") folder=emulator ;;
    "$SYSTEM_IMAGE_SHA1") folder="$SYSTEM_IMAGE_ROOT" ;;
    "$PLATFORM_SHA1") folder=android-36 ;;
    "$BUILD_TOOLS_SHA1") folder=android-16 ;;
    "$NDK_SHA1") folder=android-ndk-r27b ;;
    "$CMAKE_SHA1") folder=. ;;
    *) return 1 ;;
  esac
  printf 'unpacked %s\n' "$folder"
  mkdir -p "$4/$folder"
  printf 'Pkg.Revision=1.2.3\n' > "$4/$folder/source.properties"
}
` + install.run,
      env: {
        ...process.env,
        BASH_ENV: '',
        ANDROID_HOME: '.',
        SDK_ARCHIVES: 'archives',
        EMULATOR_CACHE_HIT: String(cachedPackages.includes('emulator')),
        SYSTEM_IMAGE_CACHE_HIT: String(cachedPackages.includes('image')),
        KEEP_SDK_ARCHIVES: String(keepArchives),
        GITHUB_JOB: job,
        FIELDOPS_ANDROID_SYSTEM_IMAGE: image,
        EMULATOR_URL: 'https://example.invalid/emulator',
        EMULATOR_SHA1: digest('emulator'),
        SYSTEM_IMAGE_URL: 'https://example.invalid/image',
        SYSTEM_IMAGE_SHA1: digest('image'),
        SYSTEM_IMAGE_ROOT: image.split(';').at(-1),
        PLATFORM_URL: 'https://example.invalid/platform',
        PLATFORM_SHA1: digest('platform'),
        ANDROID_BUILD_TOOLS: buildTools,
        BUILD_TOOLS_URL: 'https://example.invalid/build-tools',
        BUILD_TOOLS_SHA1: digest('build-tools'),
        NDK_URL: 'https://example.invalid/ndk',
        NDK_SHA1: digest('ndk'),
        CMAKE_URL: 'https://example.invalid/cmake',
        CMAKE_SHA1: digest('cmake'),
        BAD_PACKAGE: badPackage,
      },
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    expect(fs.readdirSync(sdk).filter(name => name.startsWith('.fieldops-sdk.'))).toEqual([]);
    const emulatorPackage = path.join(sdk, 'emulator/package.xml');
    return {
      status: result.status,
      output: result.stdout,
      keptArchives: fs.existsSync(archives) ? fs.readdirSync(archives).sort() : [],
      emulatorPackage: fs.existsSync(emulatorPackage) ? fs.readFileSync(emulatorPackage, 'utf8') : null,
      installedImage: fs.existsSync(path.join(sdk, ...image.split(';'), 'source.properties')),
      buildToolsProperties: fs.existsSync(existingBuildTools) ? fs.readFileSync(existingBuildTools, 'utf8') : null,
      installedBuildSdk: ['platforms/android-36', 'ndk/27.1.12297006', 'cmake/3.22.1']
        .every(directory => fs.existsSync(path.join(sdk, directory, 'source.properties'))),
    };
  } finally {
    fs.rmSync(sdk, { recursive: true, force: true });
  }
}

test.each([
  ['emulator', 'emulator', 'emulator'],
  ['image', image, image.split(';').at(-1)],
])('rejects a truncated %s archive before unpacking it', (fixture, packageId, folder) => {
  const result = installWithFixtures(fixture);
  expect(result.status).toBe(1);
  expect(result.output).toContain('Checksum mismatch for Android SDK package ' + packageId + '.');
  expect(result.output.match(new RegExp('downloaded ' + fixture, 'g'))).toHaveLength(1);
  expect(result.output).not.toContain('unpacked ' + folder);
  expect(Boolean(result.emulatorPackage)).toBe(fixture === 'image');
  expect(result.installedImage).toBe(false);
});

test('installs both archives in the SDK after their checksums match', () => {
  const result = installWithFixtures('');
  expect(result).toMatchObject({ status: 0, installedImage: true });
  expect(result.emulatorPackage).toContain('<localPackage path="emulator">');
  expect(result.emulatorPackage).toMatch(/<major>1<\/major>\s+<minor>2<\/minor>\s+<micro>3<\/micro>/);
});

test('installs both verified archives on a cache hit without downloading them', () => {
  const result = installWithFixtures('', 'detox', ['emulator', 'image']);
  expect(result).toMatchObject({ status: 0, installedImage: true });
  expect(result.output).not.toContain('downloaded ');
});

test('rejects a corrupted cached archive before unpacking it', () => {
  const result = installWithFixtures('image', 'detox', ['emulator', 'image']);
  expect(result).toMatchObject({ status: 1, installedImage: false });
  expect(result.output).toContain('Checksum mismatch for Android SDK package ' + image + '.');
  expect(result.output).not.toContain('downloaded ');
  expect(result.output).not.toContain('unpacked ' + image.split(';').at(-1));
});

test('rejects a truncated Build-Tools archive before unpacking or replacing the runner copy', () => {
  const result = installWithFixtures('build-tools', 'fixture-detox');
  expect(result.status).toBe(1);
  expect(result.output).toContain(`Checksum mismatch for Android SDK package build-tools;${buildTools}.`);
  expect(result.output.match(/downloaded build-tools/g)).toHaveLength(1);
  expect(result.output).not.toContain('unpacked android-16');
  expect(result.buildToolsProperties).toBe('runner copy');
});

test('the persisted-writes leg installs the verified build toolchain in SDK paths', () => {
  const result = installWithFixtures('', 'fixture-detox');
  expect(result).toMatchObject({ status: 0, installedBuildSdk: true, buildToolsProperties: 'Pkg.Revision=1.2.3\n' });
});

test('the persisted-writes leg restores the shared archives and keeps only verified downloads for saving', () => {
  const result = installWithFixtures('', 'fixture-detox', ['emulator', 'image'], true);
  const misses = ['platform', 'build-tools', 'ndk', 'cmake'];
  expect(result).toMatchObject({
    status: 0,
    installedImage: true,
    installedBuildSdk: true,
    buildToolsProperties: 'Pkg.Revision=1.2.3\n',
    keptArchives: misses.map(fixture => digest(fixture) + '.zip').sort(),
  });
  expect(result.output.match(/^downloaded .+$/gm)).toEqual(misses.map(fixture => 'downloaded ' + fixture));
});

const writesSteps = workflow.jobs['fixture-detox'].steps;
const setup = writesSteps.find(step => step.id === 'backend');

test.each([
  [0, 0, 0],
  [1, 0, 1],
  [0, 124, 124],
])('the writes setup waits for backend (%i) and emulator (%i) before building', (backendStatus, bootStatus, expected) => {
  const result = spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-s'], {
    input: String.raw`
timeout() {
  [[ "$*" == '3m bash tests/e2e/fieldops-e2e-detox/boot-emulator.sh' ]]
  printf 'emulator started\n'
  return "$BOOT_STATUS"
}
node() {
  printf '%s\n' "$*"
  if [[ "$*" == 'scripts/ci-hosted/disposable-backend.cjs start --deterministic-loopback-auth' ]]; then
    return "$BACKEND_STATUS"
  fi
}
` + setup.run,
    env: { ...process.env, BASH_ENV: '', BACKEND_STATUS: String(backendStatus), BOOT_STATUS: String(bootStatus) },
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(expected);
  expect(result.stdout).toContain('emulator started');
  expect(result.stdout).toContain('disposable-backend.cjs start --deterministic-loopback-auth');
  expect(result.stdout.includes('fieldops-fixture.cjs seed')).toBe(backendStatus === 0);
  expect(result.stdout.includes('fieldops-fixture.cjs attestation off')).toBe(backendStatus === 0);
  expect(result.stdout.includes('fieldops-fixture.cjs onboard')).toBe(backendStatus === 0);
  expect(result.stderr).toContain('Android emulator boot:');
  expect(result.stderr).toContain('Disposable backend setup:');
  expect(setup.run).toMatch(/\) &\nboot_pid=\$!/);
  expect(writesSteps[writesSteps.indexOf(setup) + 1].run).toBe('bash tests/e2e/fieldops-e2e-detox/build-fixture-apks.sh');
});

test('fixture-detox caches verified deterministic fixture APKs and fails closed on corruption', () => {
  const { deterministicLoopbackJwtSecret } = require('../../../scripts/ci-hosted/disposable-backend.cjs');
  expect(deterministicLoopbackJwtSecret()).toMatch(/^[a-f0-9]{64}$/);
  expect(deterministicLoopbackJwtSecret()).toBe(deterministicLoopbackJwtSecret());

  const fixtureJob = workflow.jobs['fixture-detox'];
  expect(fixtureJob.env.FIELDOPS_FIXTURE_EMULATOR_SUPABASE_URL).toBe('http://127.0.0.1:54321');
  const restore = writesSteps.find(step => step.id === 'fixture_apks_cache');
  const verify = writesSteps.find(step => step.id === 'fixture_apks');
  const setupJava = writesSteps.find(step => step.name === "Use the runner's preinstalled JDK 17");
  const gradleCache = writesSteps.find(step => step.id === 'gradle_cache');
  const buildApks = writesSteps.find(step => step.id === 'build_apks');
  const save = writesSteps.find(step => step.name === 'Save verified fixture APKs cache');
  expect(restore.uses).toBe('actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
  expect(restore.with.key).toContain('fieldops-fixture-apks-v1-${{ runner.os }}-${{ runner.arch }}-');
  for (const input of [
    'package-lock.json',
    '.nvmrc',
    'apps/fieldops/**',
    'packages/**',
    'tests/e2e/fieldops-e2e-detox/**',
    'config/ci/fieldops-android.json',
    'config/ci/mobile-fieldops-release-env-contract.json',
    'scripts/utils/load-public-env.js',
    'scripts/utils/env-file.js',
    'scripts/ops/fieldops-release-contract.js',
    'scripts/ops/mobile/fieldops-expo-peer-resolver.cjs',
    'scripts/ci-hosted/disposable-backend.cjs',
    '.github/workflows/fieldops-android-detox.yml',
  ]) {
    expect(restore.with.key).toContain(`'${input}'`);
  }
  expect(restore.with.path).toContain('apks.sha256');
  for (const step of [setupJava, gradleCache, buildApks]) {
    expect(step.if).toBe("steps.fixture_apks.outputs.cache-hit != 'true'");
  }
  expect(save.uses).toBe('actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
  expect(save.if).toContain("github.ref == 'refs/heads/main'");
  expect(save.if).toContain('github.event.repository.fork == false');
  expect(save.if).toContain("steps.fixture_apks.outputs.cache-hit != 'true'");
  expect(save.if).toContain("steps.build_apks.outcome == 'success'");
  expect(save.with.key).toBe('${{ steps.fixture_apks_cache.outputs.cache-primary-key }}');

  const runVerify = ({ hit, corrupt = false, badCert = false }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldops-apk-cache-'));
    try {
      const apkDir = path.join(dir, 'apks');
      const toolsDir = path.join(dir, 'sdk', 'build-tools', buildTools);
      const output = path.join(dir, 'github-output');
      fs.mkdirSync(apkDir, { recursive: true });
      fs.mkdirSync(toolsDir, { recursive: true });
      fs.writeFileSync(output, '');
      const files = ['fieldops.apk', 'fieldops-androidTest.apk', 'location-fixture.apk'];
      const lines = files.map(file => {
        const content = `synthetic-${file}`;
        fs.writeFileSync(path.join(apkDir, file), corrupt && file === 'fieldops.apk' ? 'corrupted' : content);
        return `${createHash('sha256').update(content).digest('hex')}  ${file}`;
      });
      fs.writeFileSync(path.join(apkDir, 'apks.sha256'), lines.join('\n') + '\n');
      fs.writeFileSync(path.join(toolsDir, 'apksigner'), [
        '#!/usr/bin/env bash',
        'if [[ "$3" == *androidTest.apk && "$BAD_CERT" == true ]]; then',
        '  echo "Signer #1 certificate SHA-256 digest: ' + 'b'.repeat(64) + '"',
        'else',
        '  echo "Signer #1 certificate SHA-256 digest: ' + 'a'.repeat(64) + '"',
        'fi',
      ].join('\n'), { mode: 0o700 });
      fs.writeFileSync(path.join(toolsDir, 'aapt'), [
        '#!/usr/bin/env bash',
        'if [[ "$2" == badging ]]; then',
        '  if [[ "$3" == *location-fixture.apk ]]; then echo "package: name=\'com.masarx.fieldops.locationfixture\'";',
        '  else echo "package: name=\'com.masarx.fieldops.ci\'"; fi',
        'else',
        '  echo \'A: android:name="androidx.test.runner.AndroidJUnitRunner"\'',
        '  echo \'A: android:targetPackage(0x01010021)="com.masarx.fieldops.ci"\'',
        'fi',
      ].join('\n'), { mode: 0o700 });
      const res = spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-s'], {
        input: verify.run,
        env: {
          ...process.env,
          BASH_ENV: '',
          ANDROID_HOME: path.join(dir, 'sdk'),
          ANDROID_BUILD_TOOLS: buildTools,
          FIELDOPS_DETOX_APK_DIR: apkDir,
          NEXT_PUBLIC_ANDROID_PACKAGE_FIELDOPS: 'com.masarx.fieldops.ci',
          FIXTURE_APKS_CACHE_HIT: String(hit),
          BAD_CERT: String(badCert),
          GITHUB_OUTPUT: output,
        },
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
      expect(res.error).toBeUndefined();
      expect(res.status).toBe(0);
      return {
        output: fs.readFileSync(output, 'utf8').trim(),
        dirExists: fs.existsSync(apkDir),
        stdout: res.stdout,
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  expect(runVerify({ hit: true })).toMatchObject({ output: 'cache-hit=true', dirExists: true });
  expect(runVerify({ hit: true, corrupt: true })).toMatchObject({ output: 'cache-hit=false', dirExists: false });
  expect(runVerify({ hit: true, badCert: true })).toMatchObject({ output: 'cache-hit=false', dirExists: false });
  expect(runVerify({ hit: false })).toMatchObject({ output: 'cache-hit=false', dirExists: false });
});
