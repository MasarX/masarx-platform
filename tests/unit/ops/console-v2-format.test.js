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

function installDispatcher() {
  for (const name of ['tasks', 'process', 'diagnostics', 'console-v2-format', 'playwright-terminal',
    'test-selection-guard', 'shard-completeness']) {
    const file = `scripts/ci-hosted/${name}.cjs`;
    write(file, fs.readFileSync(path.join(root, file)));
  }
  write('eslint.config.mjs', fs.readFileSync(path.join(root, 'eslint.config.mjs')));
  for (const name of ['package.json', 'eslint.config.js', 'eslint.component-timeouts.config.js',
    'eslint-rules/no-untracked-component-timeout.cjs']) {
    const file = `apps/console-v2/${name}`;
    write(file, fs.readFileSync(path.join(root, file)));
  }
  const modules = 'apps/console-v2/node_modules';
  if (fs.existsSync(path.join(root, modules))) {
    fs.symlinkSync(path.join(root, modules), path.join(fixture, modules), 'junction');
  }
  for (const name of ['eslint.fieldops.js', 'eslint-plugin-fieldops']) {
    const file = `config/tooling/${name}`;
    fs.cpSync(path.join(root, file), path.join(fixture, file), { recursive: true });
  }
}

function dispatch(args, cwd = fixture, ci = 'true') {
  return spawnSync(process.execPath, [path.join(fixture, 'scripts/ci-hosted/tasks.cjs'), 'source', ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, CI: ci },
  });
}

test('diff and app commands share all four Prettier targets and preserve the base exemption', () => {
  installDispatcher();
  write(source, unformatted);
  const base = commit('existing drift');
  write(source, unformatted.replace('ready', 'done'));
  const files = { ts: unformatted, tsx: 'export const x=<div/>;', css: 'a{color:red}', json: '{"x":1}' };
  for (const [ext, text] of Object.entries(files)) write(`apps/console-v2/src/new.${ext}`, text);
  write('apps/console-v2/src/other.js', unformatted);
  commit('new files');
  const result = dispatch(['--base', base, '--head', 'HEAD']);
  expect(result.status).toBe(1);
  expect(result.stdout).toContain(`Skipping existing Prettier drift in ${JSON.stringify(source)}.`);
  for (const ext of Object.keys(files)) expect(result.stderr).toContain(`new.${ext}`);
  const args = ['--app', 'console-v2', '--format', '--all'];
  expect(dispatch([...args, '--write'], path.join(fixture, 'apps/console-v2'), 'false').status).toBe(0);
  expect(dispatch(args).status).toBe(0);
  expect(fs.readFileSync(path.join(fixture, 'apps/console-v2/src/other.js'), 'utf8')).toBe(unformatted);
});

test('changed Next files use root ESLint, respect ignores and isolate other app rules', () => {
  installDispatcher();
  const bad = "require('node:path');\n";
  write('apps/console/unchanged.ts', bad);
  const base = commit('base');
  for (const app of ['console', 'portal']) {
    write(`apps/${app}/app/page [id].tsx`, formatted);
    write(`apps/${app}/.next/generated.ts`, bad);
  }
  write('apps/console-v2/src/unlinted.js', bad);
  write('apps/fieldops/src/unlinted.ts', bad);
  const clean = commit('clean changes');
  expect(dispatch(['--base', base, '--head', clean]).status).toBe(0);
  for (const app of ['console', 'portal']) write(`apps/${app}/app/page [id].tsx`, bad);
  write(source, unformatted);
  commit('lint errors');
  const result = dispatch(['--base', clean, '--head', 'HEAD']);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(source);
  expect(result.stdout).toContain('@typescript-eslint/no-require-imports');
  for (const app of ['console', 'portal']) expect(result.stdout).toContain(path.join(app, 'app', 'page [id].tsx'));
  expect(result.stdout).not.toMatch(/generated|unchanged|unlinted/);
});

test('the PR dispatcher rejects V2 errors and FieldOps token warnings without a formatting failure', () => {
  installDispatcher();
  const base = commit('base');
  write(source, 'export function render() {\n  useState();\n}\n');
  write('apps/fieldops/App.tsx', "export const style = { color: '#abc', padding: 7, fontSize: 15 };\n");
  commit('new violations');
  const result = dispatch(['--base', base, '--head', 'HEAD']);
  expect(result.status).toBe(1);
  expect(result.stderr).not.toContain('Prettier');
  expect(result.stdout).toContain('react-hooks/rules-of-hooks');
  for (const rule of ['no-hex-color-outside-theme', 'no-spacing-literal-off-ramp', 'no-raw-typography-literals']) {
    expect(result.stdout).toContain(`fieldops/${rule}`);
  }
});

test('warning counts shrink with the pinned base and cannot move between rules or paths', () => {
  installDispatcher();
  const file = 'apps/fieldops/src/card.tsx';
  const one = "export const color = '#abc';\n";
  const two = one + "export const other = '#def';\n";
  write(file, two);
  const base = commit('two warnings');
  write(file, one);
  const reduced = commit('one warning');
  expect(dispatch(['--base', base, '--head', reduced]).status).toBe(0);
  write(file, two);
  commit('regression');
  const growth = dispatch(['--base', reduced, '--head', 'HEAD']);
  expect(growth.status).toBe(1);
  expect(growth.stdout).toContain('fieldops/no-hex-color-outside-theme');
  write(file, 'export const style = { padding: 7 };\n');
  write('apps/fieldops/src/other.tsx', one);
  commit('different rule and new path');
  const moved = dispatch(['--base', base, '--head', 'HEAD']);
  expect(moved.status).toBe(1);
  expect(moved.stdout).toContain('fieldops/no-spacing-literal-off-ramp');
  expect(moved.stdout).toContain('fieldops/no-hex-color-outside-theme');
});

test('a root config change lints both apps in full', () => {
  installDispatcher();
  for (const app of ['console', 'portal']) write(`apps/${app}/existing.js`, "require('node:path');\n");
  const base = commit('base');
  fs.appendFileSync(path.join(fixture, 'eslint.config.mjs'), '\n');
  commit('config change');
  const result = dispatch(['--base', base, '--head', 'HEAD']);
  expect(result.status).toBe(1);
  for (const app of ['console', 'portal']) expect(result.stdout).toContain(path.join(app, 'existing.js'));
});

test.each([
  ['--lint --all --fix', 'disabled in CI'],
  ['--format --all --write', 'disabled in CI'],
  ['--lint --all --app other', 'Unknown app'],
  ['--format --all --app portal', 'Only console-v2'],
  ['--invalid', 'Unknown option'],
  ['--base HEAD', 'Expected'],
  ['--base missing --head HEAD', 'rev-parse'],
])('rejects %s', (args, reason) => {
  installDispatcher();
  const result = dispatch(args.split(' '));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(reason);
});

test('rejects undecodable base content before classifying drift', () => {
  write(source, Buffer.from([0xff]));
  const base = commit('bad bytes');
  write(source, formatted);
  commit('replacement');
  const result = check(base);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/utf-8/i);
});

test('root and app aliases forward to the same source modes', () => {
  const command = 'scripts/ci-hosted/tasks.cjs source';
  const scripts = dir => JSON.parse(fs.readFileSync(path.join(root, dir, 'package.json'))).scripts;
  const workspace = scripts('.');
  expect(workspace['lint:source']).toBe(`node ${command} --lint --all`);
  expect(workspace['format:check']).toBe(`node ${command} --format --all`);
  expect(workspace.format).toBe(`${workspace['format:check']} --write`);
  for (const app of ['console', 'portal', 'console-v2']) {
    const local = scripts(`apps/${app}`);
    const prefix = `node ../../${command} --app ${app}`;
    expect(local.lint).toBe(`${prefix} --lint --all`);
    if (app === 'console-v2') {
      expect(local['lint:fix']).toBe(`${local.lint} --fix`);
      expect(local['format:check']).toBe(`${prefix} --format --all`);
      expect(local.format).toBe(`${local['format:check']} --write`);
    }
  }
});

test('a rename destination is new and a missing literal head path cannot match a glob', () => {
  const original = 'apps/console-v2/src/old.ts';
  write(original, unformatted);
  write(source.replace('[1]', '1'), formatted);
  const base = commit('existing drift and glob match');
  write(source, unformatted);
  fs.unlinkSync(path.join(fixture, original));
  commit('rename');
  expect(check(base).stderr).toContain('Code style issues found');
  fs.unlinkSync(path.join(fixture, source));
  expect(check(base).stderr).toContain('ENOENT');
});
