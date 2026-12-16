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
