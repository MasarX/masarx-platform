const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readDetoxArchive, validateDetoxArchive } = require('../../../scripts/ops/mobile/fieldops-detox-archive.cjs');

const root = path.resolve(__dirname, '../../..');
const script = path.join(root, 'scripts/ops/mobile/fieldops-detox-archive.cjs');
const registryUrl = version => `https://registry.npmjs.org/detox/-/detox-${version}.tgz`;
const version = '1.2.3';
const manifest = { devDependencies: { detox: version } };
const base64 = Buffer.alloc(64, 0xab).toString('base64');
const entry = { version, resolved: registryUrl(version), integrity: 'sha512-' + base64 };
const lockWith = detox => ({ packages: { 'node_modules/detox': detox } });

test('reads the exact repository pin, tarball URL and 128-hex archive digest from apps/fieldops', () => {
  const pinned = require('../../../package.json').devDependencies.detox;
  const locked = require('../../../package-lock.json').packages['node_modules/detox'];
  const sha512 = Buffer.from(locked.integrity.slice('sha512-'.length), 'base64').toString('hex');
  const expected = { version: pinned, url: locked.resolved, sha512 };
  const run = mode => execFileSync(process.execPath, [script, mode], {
    cwd: path.join(root, 'apps/fieldops'),
    encoding: 'utf8',
  });

  expect(pinned).toBe(locked.version);
  expect(locked.resolved).toBe(registryUrl(pinned));
  expect(sha512).toMatch(/^[a-f0-9]{128}$/);
  expect(readDetoxArchive()).toEqual(expected);
  expect(run('--version')).toBe(pinned + '\n');
  expect(run('--json')).toBe(JSON.stringify(expected) + '\n');
});

test('the Detox test runner loads with the installed dependency versions', () => {
  // Detox needs the CommonJS files of stream-json 1.x. A root override to a newer major stops every run at startup.
  const load = "require('detox/internals'); require('./node_modules/detox/src/logger/utils/streams/DetoxJSONLParser.js')";
  expect(() => execFileSync(process.execPath, ['-e', load], { cwd: root, stdio: 'pipe' })).not.toThrow();
});

test('reads a supplied repository root and accepts exact prerelease and build identifiers', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldops-detox-lock-'));
  const prerelease = '20.52.0-rc.1+build.02';
  const url = registryUrl(prerelease);
  try {
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ devDependencies: { detox: prerelease } }));
    fs.writeFileSync(path.join(directory, 'package-lock.json'),
      JSON.stringify(lockWith({ ...entry, version: prerelease, resolved: url })));
    expect(readDetoxArchive(directory)).toEqual({ version: prerelease, url, sha512: 'ab'.repeat(64) });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each([undefined, null, 123, '', '^1.2.3', '~1.2.3', '>=1.2.3', '1.2', 'latest', 'v1.2.3',
  ' 1.2.3', '1.2.3\n', '01.2.3', '1.2.3-01', '1.2.3+'])('rejects a non-exact manifest pin %p', detox => {
  expect(() => validateDetoxArchive({ devDependencies: { detox } }, lockWith(entry))).toThrow(/exact SemVer pin/);
});

test.each([
  ['missing entry', undefined],
  ['different version', { ...entry, version: '1.2.4' }],
])('rejects a lockfile with a %s', (_label, detox) => {
  expect(() => validateDetoxArchive(manifest, lockWith(detox))).toThrow(/must match the Detox version/);
});

test.each([
  undefined,
  'https://example.com/detox/-/detox-1.2.3.tgz',
  entry.resolved.replace('https:', 'http:'),
  registryUrl('1.2.4'),
  entry.resolved + '?download=true',
  entry.resolved + '\n',
])('rejects an unexpected archive URL %p', resolved => {
  expect(() => validateDetoxArchive(manifest, lockWith({ ...entry, resolved }))).toThrow(/exact npm registry tarball/);
});

test.each([undefined, 'sha256-' + base64])('rejects integrity without the SHA-512 prefix (%p)', integrity => {
  expect(() => validateDetoxArchive(manifest, lockWith({ ...entry, integrity }))).toThrow(/must use SHA-512/);
});

test.each([
  ['a short digest', Buffer.alloc(63).toString('base64')],
  ['a long digest', Buffer.alloc(65).toString('base64')],
  ['garbage', 'not-base64!'],
  ['invalid trailing characters', base64 + '!'],
  ['trailing whitespace', base64 + '\n'],
  ['missing padding', base64.slice(0, -2)],
  ['extra padding', base64 + '='],
  ['nonzero padding bits', 'A'.repeat(85) + 'B=='],
])('rejects SHA-512 integrity with %s', (_label, value) => {
  const lock = lockWith({ ...entry, integrity: 'sha512-' + value });
  expect(() => validateDetoxArchive(manifest, lock)).toThrow(/canonical base64 SHA-512 digest/);
});
