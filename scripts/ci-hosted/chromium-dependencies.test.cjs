'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { install } = require('./chromium-dependencies.cjs');

for (const [label, contents, offline] of [
  ['verified hit', 'expected', true],
  ['wrong hash', 'rejected', false],
  ['miss', null, false],
]) {
  test('Chromium dependency install on a ' + label, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chromium-deps-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cache = path.join(root, 'restore');
    const directory = fs.mkdirSync(path.join(root, 'install'), { recursive: true });
    const name = 'fixture_1.2-3_all.deb';
    const hash = createHash('sha256').update('expected').digest('hex');
    const plan = { key: 'test', packages: ['fixture'], files: [{ name, size: 8, hash }] };
    if (contents !== null) {
      fs.mkdirSync(cache);
      fs.writeFileSync(path.join(cache, name), contents);
    }

    const calls = [];
    const command = async (executable, args) => {
      calls.push([executable, ...args]);
      if (executable === 'sudo') assert.equal(fs.readFileSync(path.join(directory, name), 'utf8'), 'expected');
    };
    await install(plan, cache, directory, { command, browserCli: () => 'playwright-cli' });
    assert.deepEqual(calls, offline ? [
      ['sudo', 'apt-get', '--no-download', '-y', '--no-install-recommends',
        '-o', 'Dir::Cache::archives=' + directory, 'install', 'fixture'],
      [process.execPath, 'playwright-cli', 'install', 'chromium'],
    ] : [[process.execPath, 'scripts/ci-hosted/tasks.cjs', 'browser-install']]);
  });
}
