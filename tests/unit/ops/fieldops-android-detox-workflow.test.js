const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('yaml');

const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
const root = path.resolve(__dirname, '../../..');
const source = fs.readFileSync(path.join(root, '.github/workflows/fieldops-android-detox.yml'), 'utf8');
const workflow = yaml.parse(source);
const image = workflow.env.FIELDOPS_ANDROID_SYSTEM_IMAGE;
const install = workflow.jobs.detox.steps.find(step => step.name === 'Install verified Android emulator packages');
const buildTools = workflow.jobs['fixture-detox'].env.ANDROID_BUILD_TOOLS;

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
    const installsAt = 2 + jobPackages.length;
    expect(steps[installsAt]).toEqual(install);
    expect(steps.filter(step => step.uses?.startsWith('actions/cache/'))).toHaveLength(2 * jobPackages.length);
    for (const [index, prefix] of jobPackages.entries()) {
      const restore = steps[2 + index];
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
      expect(save.if).toBe("${{ env.KEEP_SDK_ARCHIVES == 'true' && steps." +
        stepId + ".outputs.cache-hit != 'true' }}");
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
  if [[ "$*" == 'scripts/ci-hosted/disposable-backend.cjs start' ]]; then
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
  expect(result.stdout).toContain('disposable-backend.cjs start');
  expect(result.stdout.includes('fieldops-fixture.cjs seed')).toBe(backendStatus === 0);
  expect(result.stdout.includes('fieldops-fixture.cjs attestation off')).toBe(backendStatus === 0);
  expect(result.stdout.includes('fieldops-fixture.cjs onboard')).toBe(backendStatus === 0);
  expect(result.stderr).toContain('Android emulator boot:');
  expect(result.stderr).toContain('Disposable backend setup:');
  expect(setup.run).toMatch(/\) &\nboot_pid=\$!/);
  expect(writesSteps[writesSteps.indexOf(setup) + 1].run).toBe('bash tests/e2e/fieldops-e2e-detox/build-fixture-apks.sh');
});
