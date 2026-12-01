const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('yaml');

const root = path.resolve(__dirname, '../../..');
const workflow = yaml.parse(fs.readFileSync(path.join(root, '.github/workflows/fieldops-android-detox.yml'), 'utf8'));
const image = workflow.env.FIELDOPS_ANDROID_SYSTEM_IMAGE;
const restore = workflow.jobs.detox.steps.find(step => step.id === 'android_sdk_cache');
const install = workflow.jobs.detox.steps.find(step => step.name === 'Install verified Android emulator packages');
const save = workflow.jobs.detox.steps.find(step => step.uses?.startsWith('actions/cache/save@'));
const buildTools = workflow.jobs['fixture-detox'].env.ANDROID_BUILD_TOOLS;

test('both Detox legs restore exact SDK pins and save verified misses only from trusted main runs', () => {
  for (const job of Object.values(workflow.jobs)) {
    expect(job.steps.slice(2, 5)).toEqual([restore, install, save]);
  }
  const packages = ['EMULATOR', 'SYSTEM_IMAGE', 'PLATFORM', 'BUILD_TOOLS', 'NDK', 'CMAKE'];
  expect(restore.uses).toMatch(/^actions\/cache\/restore@[a-f0-9]{40}$/);
  expect(restore.with).toEqual({
    path: install.env.SDK_ARCHIVES,
    key: "${{ format('fieldops-sdk-v1-{0}-{1}-{2}-{3}-{4}-{5}-{6}-{7}-{8}', " +
      'runner.os, runner.arch, github.job, ' + packages.map(name => 'env.' + name + '_SHA1').join(', ') + ') }}',
  });
  for (const prefix of packages) {
    expect(workflow.env[prefix + '_URL']).toMatch(/^https:\/\/dl\.google\.com\/.+-\w+\.zip$/);
    expect(workflow.env[prefix + '_SHA1']).toMatch(/^[a-f0-9]{40}$/);
  }
  expect(install.name).toBe('Install verified Android emulator packages');
  expect(install.if).toBeUndefined();
  expect(install.env.SDK_CACHE_HIT).toBe('${{ steps.android_sdk_cache.outputs.cache-hit }}');
  expect(save.uses).toBe(restore.uses.replace('/restore@', '/save@'));
  expect(save.with).toEqual({ path: restore.with.path, key: '${{ steps.android_sdk_cache.outputs.cache-primary-key }}' });
  expect(save.if).toBe("${{ github.ref == 'refs/heads/main' && " +
    "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && " +
    "steps.android_sdk_cache.outputs.cache-hit != 'true' }}");
  expect(install.env.KEEP_SDK_ARCHIVES).toBe(save.if);
});

function installWithFixtures(badPackage, job = 'detox', cacheHit = false) {
  const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldops-sdk-'));
  const digest = text => createHash('sha1').update(text).digest('hex');
  try {
    if (cacheHit) {
      const archives = path.join(sdk, 'archives');
      fs.mkdirSync(archives);
      fs.writeFileSync(path.join(archives, 'emulator.zip'), 'emulator');
      fs.writeFileSync(path.join(archives, image.split(';').at(-1) + '.zip'), badPackage === 'image' ? 'truncated' : 'image');
    }
    const existingBuildTools = path.join(sdk, 'build-tools', buildTools, 'source.properties');
    if (job === 'fixture-detox') {
      fs.mkdirSync(path.dirname(existingBuildTools), { recursive: true });
      fs.writeFileSync(existingBuildTools, 'runner copy');
    }
    const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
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
  folder=$(basename "$2" .zip)
  printf 'unpacked %s\n' "$folder"
  if [[ "$folder" == package ]]; then folder=.; fi
  mkdir -p "$4/$folder"
  printf 'Pkg.Revision=1.2.3\n' > "$4/$folder/source.properties"
}
` + install.run,
      env: {
        ...process.env,
        BASH_ENV: '',
        ANDROID_HOME: '.',
        SDK_ARCHIVES: 'archives',
        SDK_CACHE_HIT: String(cacheHit),
        KEEP_SDK_ARCHIVES: 'false',
        GITHUB_JOB: job,
        FIELDOPS_ANDROID_SYSTEM_IMAGE: image,
        EMULATOR_URL: 'https://example.invalid/emulator',
        EMULATOR_SHA1: digest('emulator'),
        SYSTEM_IMAGE_URL: 'https://example.invalid/image',
        SYSTEM_IMAGE_SHA1: digest('image'),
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
  const result = installWithFixtures('', 'detox', true);
  expect(result).toMatchObject({ status: 0, installedImage: true });
  expect(result.output).not.toContain('downloaded ');
});

test('rejects a corrupted cached archive before unpacking it', () => {
  const result = installWithFixtures('image', 'detox', true);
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
