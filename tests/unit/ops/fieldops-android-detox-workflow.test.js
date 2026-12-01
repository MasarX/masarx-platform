const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('yaml');

const root = path.resolve(__dirname, '../../..');
const workflow = yaml.parse(fs.readFileSync(path.join(root, '.github/workflows/fieldops-android-detox.yml'), 'utf8'));
const image = workflow.env.FIELDOPS_ANDROID_SYSTEM_IMAGE;
const install = workflow.jobs.detox.steps.find(step => step.name === 'Install verified Android emulator packages');

test('both Detox legs verify the same pinned emulator SDK before installing dependencies', () => {
  for (const job of Object.values(workflow.jobs)) {
    expect(job.steps[2]).toEqual(install);
  }
  for (const prefix of ['EMULATOR', 'SYSTEM_IMAGE']) {
    expect(install.env[prefix + '_URL']).toMatch(/^https:\/\/dl\.google\.com\/.+-\w+\.zip$/);
    expect(install.env[prefix + '_SHA1']).toMatch(/^[a-f0-9]{40}$/);
  }
});

function installWithFixtures(badPackage) {
  const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldops-sdk-'));
  const digest = text => createHash('sha1').update(text).digest('hex');
  try {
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
  mkdir -p "$4/$folder"
  printf 'Pkg.Revision=1.2.3\n' > "$4/$folder/source.properties"
}
` + install.run,
      env: {
        ...process.env,
        BASH_ENV: '',
        ANDROID_HOME: '.',
        FIELDOPS_ANDROID_SYSTEM_IMAGE: image,
        EMULATOR_URL: 'https://example.invalid/emulator',
        EMULATOR_SHA1: digest('emulator'),
        SYSTEM_IMAGE_URL: 'https://example.invalid/image',
        SYSTEM_IMAGE_SHA1: digest('image'),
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
