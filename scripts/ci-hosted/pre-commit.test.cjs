'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const test = require('node:test');

const file = 'apps/console-v2/src/label [1].js';
const invalid = Buffer.from([0xff]);
const stub = `
exports.ESLint = class {
  async lintText(content, options) {
    require('node:assert/strict').deepEqual(options, {
      filePath: require('node:path').resolve('${file}'), warnIgnored: false,
    });
    const messages = content.trim().split(/\\s+/).filter(word => word !== 'clean').map(word => ({
      ruleId: word === 'parse' ? null : word,
      fatal: word === 'fatal',
      severity: word === 'warning' ? 1 : 2,
      message: word,
    }));
    return [{ messages, errorCount: messages.filter(m => m.severity === 2).length }];
  }
  async loadFormatter() {
    return { format: results => results.flatMap(r => r.messages.map(m => m.message)).join(',') };
  }
};
`;

for (const [name, base, staged, diagnostic, original = file] of [
  ['unborn HEAD', null, 'refs', /^refs$/],
  ['new file', 'clean', 'refs', /^refs$/, 'notes.txt'],
  ['strict rename', 'refs', 'refs', /^refs$/, 'original.js'],
  ['unchanged errors', 'refs', 'clean refs warning'],
  ['fewer errors', 'refs refs', 'refs'],
  ['increased rule', 'refs purity', 'refs refs purity', /^refs,refs$/],
  ['different rule at equal total', 'refs refs', 'refs purity', /^purity$/],
  ['fatal with rule', 'fatal', 'clean fatal', /^fatal$/],
  ['missing rule', 'parse', 'clean parse', /^parse$/],
  ['invalid index encoding', 'clean', invalid, /utf-8/i],
  ['invalid HEAD encoding', invalid, 'refs', /utf-8/i],
]) {
  test(name, t => {
    const cwd = fs.mkdtempSync(join(tmpdir(), 'hook-eslint-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd });
    function write(path, content) {
      fs.mkdirSync(dirname(join(cwd, path)), { recursive: true });
      fs.writeFileSync(join(cwd, path), content);
    }
    git('init', '--quiet');
    git('config', 'core.autocrlf', 'false');
    if (base !== null) {
      write(original, base);
      git('add', '--', original);
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base');
      if (original !== file) git('rm', '--', original);
    }
    execFileSync(process.execPath, [join(__dirname, 'install-privacy-hook.cjs')], { cwd });
    const config = 'config/lint/frontend-lint.json';
    write(config, fs.readFileSync(join(__dirname, '../..', config)));
    write('node_modules/eslint/index.js', stub);
    write(file, staged);
    git('add', '--', file);
    write(file, 'clean');
    const result = spawnSync('git', ['hook', 'run', 'pre-commit'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, diagnostic ? 1 : 0, result.stderr);
    if (diagnostic) assert.match(result.stderr.trim(), diagnostic);
    else assert.equal(result.stderr, '');
  });
}

test('linked worktree checks staged files with matching shared dependencies only', t => {
  const temp = fs.mkdtempSync(join(tmpdir(), 'hook worktrees-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const main = join(temp, 'main');
  const linked = join(temp, 'linked');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd });
  function write(root, path, text) {
    fs.mkdirSync(dirname(join(root, path)), { recursive: true });
    fs.writeFileSync(join(root, path), text);
  }
  function check(diagnostic) {
    const result = spawnSync('git', ['hook', 'run', 'pre-commit'], { cwd: linked, encoding: 'utf8' });
    assert.equal(result.status, diagnostic ? 1 : 0, result.stderr);
    if (diagnostic) assert.match(result.stderr, diagnostic);
    else assert.equal(result.stderr, '');
  }

  const lock = 'package-lock.json';
  const app = 'apps/console-v2';
  const config = 'config/lint/frontend-lint.json';
  write(main, lock, '{}');
  write(main, config, fs.readFileSync(join(__dirname, '../..', config)));
  git(main, 'init', '--quiet');
  git(main, 'config', 'core.autocrlf', 'false');
  git(main, 'add', '.');
  git(main, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base');
  git(main, 'worktree', 'add', '--quiet', '--detach', linked);
  execFileSync(process.execPath, [join(__dirname, 'install-privacy-hook.cjs')], { cwd: main });

  write(linked, file, 'clean');
  git(linked, 'add', file);
  write(main, 'node_modules/eslint/index.js', `
    exports.ESLint = class {
      constructor(options) { this.options = options; }
      async lintText(content, { filePath }) {
        const { cwd, overrideConfigFile } = this.options;
        const path = require('node:path');
        const url = require('node:url').pathToFileURL(path.join(cwd, overrideConfigFile));
        const config = await import(url);
        require('node:assert/strict').equal(config.default, 'linked:plugin');
        require('node:assert/strict').equal(filePath, path.join(cwd, 'src/label [1].js'));
        return [];
      }
    };
  `);
  write(main, app + '/node_modules/eslint-plugin-react-refresh/index.js', "module.exports = 'plugin';");
  write(linked, app + '/package.json', '{"type":"module"}');
  write(linked, app + '/eslint.config.js', `
    import plugin from 'eslint-plugin-react-refresh';
    import local from './local.js';
    export default local + ':' + plugin;
  `);
  write(linked, app + '/local.js', "export default 'linked';");
  check();
  const olderNode = spawnSync(process.execPath, ['-e', `
    require('node:module').registerHooks = undefined;
    require(process.argv[1]).hookTool('eslint');
  `, join(__dirname, 'hook-tools.cjs')], { cwd: linked, encoding: 'utf8' });
  assert.equal(olderNode.status, 1);
  assert.match(olderNode.stderr, /Sharing ESLint requires node:module\.registerHooks.*\.nvmrc/);
  fs.renameSync(join(main, 'node_modules'), join(main, 'saved'));
  check(/Cannot find module.*eslint.*node_modules/);
  fs.renameSync(join(main, 'saved'), join(main, 'node_modules'));
  write(linked, lock, '{"changed":true}');
  check(/package-lock.json.*differ/);
  fs.unlinkSync(join(linked, lock));
  check(/package-lock.json/);
  write(linked, lock, '{}');
  const css = app + '/src/check.css';
  write(linked, css, 'bad');
  git(linked, 'add', css);
  check(/Cannot find module.*prettier.*node_modules/);
  write(main, 'node_modules/prettier/package.json', '{"bin":"cli.cjs"}');
  write(main, 'node_modules/prettier/cli.cjs', "process.exit(require('node:fs').readFileSync(0, 'utf8') === 'bad' ? 1 : 0);");
  check(/Prettier check failed/);
  write(linked, css, 'good');
  git(linked, 'add', css);
  check();
  fs.unlinkSync(join(main, lock));
  check(/Missing .*package-lock.json/);
  write(linked, 'node_modules/eslint/index.js', stub);
  write(linked, app + '/node_modules/prettier/package.json', '{"bin":"cli.cjs"}');
  write(linked, app + '/node_modules/prettier/cli.cjs', 'process.exit(0);');
  check();
});
