const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../../..');
const installer = path.join(root, 'scripts/ci-hosted/install-privacy-hook.cjs');
const source = 'apps/console-v2/src/nested/label with spaces [1].ts';
const clean = "export const label = 'ready';\n";
const unformatted = 'export const label = "ready";\n';
let cwd;
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const install = (...args) => spawnSync(process.execPath, [installer, ...args], { cwd, encoding: 'utf8' });
const hook = () => spawnSync('git', ['hook', 'run', 'pre-commit'], { cwd, encoding: 'utf8' });

function write(file, text) {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), text);
}

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'staged-hook-'));
  git('init', '--quiet');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  expect(install().status).toBe(0);
});

afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

function setupFrontend() {
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(cwd, 'node_modules'), 'junction');
  for (const file of ['config/lint/frontend-lint.json', 'eslint.config.mjs',
    'apps/console-v2/package.json', 'apps/console-v2/.prettierrc.json', 'apps/console-v2/eslint.config.js',
    'apps/console-v2/eslint.component-timeouts.config.js', 'apps/console-v2/eslint-rules/no-untracked-component-timeout.cjs']) {
    write(file, fs.readFileSync(path.join(root, file)));
  }
  fs.symlinkSync(path.join(root, 'config/tooling'), path.join(cwd, 'config/tooling'), 'junction');
}

test('verifies both installed hooks and repairs a stale pre-commit snapshot', () => {
  const active = git('config', '--get', 'core.hooksPath');
  expect(install('--verify').status).toBe(0);
  for (const name of ['pre-commit', 'pre-push']) fs.accessSync(path.join(active, name), fs.constants.X_OK);
  fs.writeFileSync(path.join(active, 'pre-commit'), '');
  expect(install('--verify').status).toBe(1);
  expect(install().status).toBe(0);
  expect(install('--verify').status).toBe(0);
});

test('empty, unrelated and deletion-only commits need no installed packages', () => {
  expect(hook().status).toBe(0);
  write('notes.txt', 'notes\n');
  git('add', 'notes.txt');
  git('commit', '--quiet', '-m', 'notes');
  git('rm', 'notes.txt');
  expect(hook().status).toBe(0);
});

test('checks staged whitespace outside the app without loading frontend tools', () => {
  write('notes.txt', 'trailing space \n');
  git('add', 'notes.txt');
  write('notes.txt', 'clean\n');
  const result = hook();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('notes.txt:1');
});

test('FieldOps passes despite a root ESLint violation and still enforces frontend policy', () => {
  setupFrontend();
  const file = 'apps/fieldops/App.tsx';
  write(file, "require('node:path');\n");
  git('add', '--', file);
  const result = hook();
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
  write(file, "export const label = db.from('rows');\n");
  git('add', '--', file);
  const invalid = hook();
  expect(invalid.status).toBe(1);
  expect(invalid.stderr).toContain('lint:frontend');
});

test('other sources outside the app lint roots need no ESLint installation', () => {
  write('config/lint/frontend-lint.json', fs.readFileSync(path.join(root, 'config/lint/frontend-lint.json')));
  for (const file of ['apps/console-v2/scripts/build.ts', 'packages/shared/index.ts', 'tests/example.js']) {
    write(file, "require('node:path');\n");
    git('add', '--', file);
  }
  const result = hook();
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
});

test.each(['console', 'portal'])('rejects staged %s violations using root ESLint', app => {
  setupFrontend();
  const file = `apps/${app}/app/page.tsx`;
  write(file, "require('node:path');\n");
  git('add', '--', file);
  write(file, clean);
  const result = hook();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('@typescript-eslint/no-require-imports');
  expect(result.stderr).toContain(path.join(...file.split('/')));
});

test('checks the staged rename destination without reading or rewriting unstaged edits', () => {
  setupFrontend();
  write('original.txt', clean);
  git('add', 'original.txt');
  git('commit', '--quiet', '-m', 'base');
  fs.mkdirSync(path.dirname(path.join(cwd, source)), { recursive: true });
  git('mv', 'original.txt', source);
  write(source, unformatted);
  const result = hook();
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
  expect(fs.readFileSync(path.join(cwd, source), 'utf8')).toBe(unformatted);
  expect(git('show', ':' + source)).toBe(clean.trim());
});

test.each([
  ['Prettier', unformatted, /Prettier/],
  ['ESLint', 'debugger;\n', /no-debugger/],
  ['frontend policy', "export const label = db.from('rows');\n", /lint:frontend/],
])('git commit rejects staged %s violations even with a clean working copy', (_name, content, diagnostic) => {
  setupFrontend();
  write(source, content);
  git('add', '--', source);
  write(source, clean);
  const result = spawnSync('git', ['commit', '--quiet', '-m', 'invalid'], { cwd, encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(diagnostic);
  expect(result.stderr).toContain(source);
  expect(git('show', ':' + source)).toBe(content.trim());
});
