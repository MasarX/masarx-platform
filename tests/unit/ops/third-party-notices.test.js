const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { syncNotices } = require('../../../scripts/tooling/third-party-notices');

const ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(ROOT, 'scripts/tooling/third-party-notices.js');
const ROOT_LOCK = 'package-lock.json';
const DEPLOY_LOCK = 'tooling/apps/deploy/package-lock.json';
const NOTICE = 'THIRD-PARTY-NOTICES';
const BEGIN = '<!-- BEGIN GENERATED NPM PACKAGE TABLE -->';
const END = '<!-- END GENERATED NPM PACKAGE TABLE -->';
const HEADER = 'Package | Version | Declared terms\r\n--- | --- | ---\r\n';
const PREFIX = `Hand-authored attribution © upstream contributors.\r\n\r\n${BEGIN}\r\n`;
const SUFFIX = `${END}\n\nUpstream license notice\nCopyright © upstream contributors.\n`;

function writeLock(root, file, packages) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...packages } }));
}

test('the CLI checks the real notice against both committed lockfiles', () => {
  const output = execFileSync(process.execPath, [SCRIPT, '--check'], { cwd: ROOT, encoding: 'utf8' });
  expect(output).toContain('THIRD-PARTY-NOTICES matches both npm lockfiles');
});

describe('generated package table', () => {
  let root;
  let notice;
  const alpha = { version: '1.0.0', license: 'MIT' };
  const beta = { version: '2.0.0', license: '(MIT OR Apache-2.0)' };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'third-party-notices-'));
    notice = path.join(root, NOTICE);
    writeLock(root, ROOT_LOCK, {
      '': { workspaces: ['packages/*'] },
      'node_modules/alpha': alpha,
      'node_modules/workspace': { link: true, resolved: 'packages/workspace' },
      'packages/workspace': { version: '3.0.0' },
      'packages/workspace/node_modules/alpha': alpha,
      'packages/workspace/node_modules/@scope/beta': beta,
    });
    writeLock(root, DEPLOY_LOCK, {
      'node_modules/alpha': { ...alpha, version: '1.1.0-rc.1+build.2' },
      'node_modules/deploy-only': { version: '4.0.0' },
      'node_modules/beta-alias': { ...beta, name: '@scope/beta' },
      'node_modules/linked': { link: true, resolved: 'vendor/linked' },
      'vendor/linked': { version: '1.0.0', license: 'ISC' },
    });
    fs.writeFileSync(notice, PREFIX + HEADER + SUFFIX);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('replaces only the marked table and deduplicates package declarations', () => {
    const expected = PREFIX + HEADER
      + '@scope/beta | 2.0.0 | (MIT OR Apache-2.0)\r\n'
      + 'alpha | 1.0.0 | MIT\r\n'
      + 'alpha | 1.1.0-rc.1+build.2 | MIT\r\n'
      + 'deploy-only | 4.0.0 | Not declared\r\n'
      + 'linked | 1.0.0 | ISC\r\n'
      + SUFFIX;

    expect(syncNotices(root, '--write')).toBe(5);
    expect(fs.readFileSync(notice)).toEqual(Buffer.from(expected));
    expect(syncNotices(root, '--check')).toBe(5);
    expect(syncNotices(root, '--write')).toBe(5);
    expect(fs.readFileSync(notice)).toEqual(Buffer.from(expected));
  });

  test('reports a missing deploy dependency without writing to the notice', () => {
    syncNotices(root, '--write');
    const incomplete = fs.readFileSync(notice, 'utf8').replace('deploy-only | 4.0.0 | Not declared\r\n', '');
    fs.writeFileSync(notice, incomplete);

    expect(() => syncNotices(root, '--check')).toThrow(/Missing entries \(1,.*\):\n  deploy-only \| 4\.0\.0 \| Not declared/);
    expect(fs.readFileSync(notice, 'utf8')).toBe(incomplete);
  });

  test.each([
    ['version', { version: '5.0.0' }, '5.0.0 | MIT'],
    ['license', { version: '4.0.0', license: 'ISC' }, '4.0.0 | ISC'],
  ])('reports both sides of deploy %s drift', (_field, change, expected) => {
    writeLock(root, DEPLOY_LOCK, { 'node_modules/deploy-only': { license: 'MIT', version: '4.0.0' } });
    syncNotices(root, '--write');
    writeLock(root, DEPLOY_LOCK, { 'node_modules/deploy-only': { license: 'MIT', ...change } });

    expect(() => syncNotices(root, '--check')).toThrow(
      `Missing entries (1, up to 5 shown):\n  deploy-only | ${expected}\nUnexpected entries (1, up to 5 shown):\n  deploy-only | 4.0.0 | MIT`
    );
  });

  test.each([
    ['missing', ROOT_LOCK, undefined, 'cannot read UTF-8 file (ENOENT)'],
    ['missing', DEPLOY_LOCK, undefined, 'cannot read UTF-8 file (ENOENT)'],
    ['invalid JSON in', ROOT_LOCK, '{', 'invalid JSON'],
    ['non-map packages in', DEPLOY_LOCK, '{"lockfileVersion":3,"packages":[]}', 'expected an npm v3 lockfile'],
    ['missing package version in', DEPLOY_LOCK, '{"lockfileVersion":3,"packages":{"":{},"node_modules/alpha":{"license":"MIT"}}}', 'node_modules/alpha: missing or invalid version'],
  ])('rejects %s %s before either mode can change the notice', (_caseName, file, content, error) => {
    const lockfile = path.join(root, file);
    if (content === undefined) fs.unlinkSync(lockfile);
    else fs.writeFileSync(lockfile, content);

    for (const mode of ['--check', '--write']) {
      expect(() => syncNotices(root, mode)).toThrow(`${file}: ${error}`);
    }
    expect(fs.readFileSync(notice, 'utf8')).toBe(PREFIX + HEADER + SUFFIX);
  });

  test('rejects ambiguous markers before writing', () => {
    const ambiguous = PREFIX + HEADER + SUFFIX + END;
    fs.writeFileSync(notice, ambiguous);
    expect(() => syncNotices(root, '--write')).toThrow('expected one ordered pair of generated table markers');
    expect(fs.readFileSync(notice, 'utf8')).toBe(ambiguous);
  });
});
