const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../../..');
const helper = path.join(root, 'scripts/ci-hosted/console-v2-format.cjs');
const config = 'apps/console-v2/.prettierrc.json';
const source = 'apps/console-v2/src/nested/fixture with spaces [1].ts';
const formatted = "export const label = 'ready';\n";
const unformatted = 'export const label = "ready";\n';

let fixture;
const git = (...args) => execFileSync('git', args, { cwd: fixture, encoding: 'utf8' }).trim();

function write(file, contents) {
  fs.mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
  fs.writeFileSync(path.join(fixture, file), contents);
}

function commit(message) {
  git('add', '--all');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--quiet', '-m', message);
  return git('rev-parse', 'HEAD');
}

function check(base) {
  return spawnSync(process.execPath, [helper, base, 'HEAD'], { cwd: fixture, encoding: 'utf8' });
}

beforeEach(() => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'console-v2-format-'));
  git('init', '--quiet');
  git('config', 'core.autocrlf', 'false');
  write('.gitignore', 'node_modules/\n');
  write(config, fs.readFileSync(path.join(root, config)));
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(fixture, 'node_modules'), 'junction');
});

afterEach(() => {
  fs.rmSync(fixture, { recursive: true, force: true });
});

test.each([
  ['unformatted', unformatted, 1],
  ['formatted', formatted, 0],
])('checks a newly added %s file', (_label, contents, status) => {
  const base = commit('base');
  write(source, contents);
  commit('add source');

  const result = check(base);
  expect(result.status).toBe(status);
  if (status === 1) expect(result.stderr).toContain(source);
});

test('rejects a formatting regression in a file that matched the app config at base', () => {
  write(source, formatted);
  const base = commit('formatted source');
  write(source, unformatted);
  commit('change formatting');

  const result = check(base);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Code style issues found');
  expect(result.stdout).not.toContain('Skipping existing Prettier drift');
});

test.each([
  ['unformatted', unformatted],
  ['CRLF', formatted.replaceAll('\n', '\r\n')],
])('allows a small edit to an existing %s file', (_label, contents) => {
  write(source, contents);
  const base = commit('existing source');
  const edited = contents.replace('ready', 'done');
  write(source, edited);
  commit('edit source');

  const result = check(base);
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(result.stdout).toContain(`Skipping existing Prettier drift in ${JSON.stringify(source)}.`);
  expect(fs.readFileSync(path.join(fixture, source), 'utf8')).toBe(edited);
});

test('fails closed on a syntax error at base even when head fixes it', () => {
  write(source, 'export const label = ;\n');
  const base = commit('invalid source');
  write(source, formatted);
  commit('fix syntax');

  const result = check(base);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`Prettier failed on the base version of ${JSON.stringify(source)}`);
  expect(result.stderr).toContain('Expression expected');
  expect(result.stdout).not.toContain('Skipping existing Prettier drift');
});

test('succeeds without running Prettier when only paths outside the scope changed', () => {
  const base = commit('base');
  write('apps/console-v2/page.ts', unformatted);
  commit('add source outside the app source directory');
  fs.rmSync(path.join(fixture, 'node_modules'), { recursive: true });

  const result = check(base);
  expect({ status: result.status, stdout: result.stdout, stderr: result.stderr })
    .toEqual({ status: 0, stdout: '', stderr: '' });
});

test('fails closed when the Prettier CLI cannot start for an existing file', () => {
  write(source, formatted);
  const base = commit('formatted source');
  write(source, unformatted);
  commit('edit source');
  fs.rmSync(path.join(fixture, 'node_modules'), { recursive: true });

  const result = check(base);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Cannot find module');
  expect(result.stdout).not.toContain('Skipping existing Prettier drift');
});
