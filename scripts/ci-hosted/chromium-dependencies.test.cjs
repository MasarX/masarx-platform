'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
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

test('the hosted CLI keys exact APT archives and cleans sandbox-owned scratch after offline installs', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chromium-deps-cli-'));
  t.after(() => execFileSync('/usr/bin/sudo', ['-n', 'rm', '-rf', '--', root]));
  const script = path.join(root, 'chromium-dependencies.cjs');
  fs.copyFileSync(require.resolve('./chromium-dependencies.cjs'), script);
  fs.symlinkSync(require.resolve('./process.cjs'), path.join(root, 'process.cjs'));
  const playwright = path.join(root, 'node_modules/@playwright/test');
  fs.mkdirSync(playwright, { recursive: true });
  fs.writeFileSync(path.join(playwright, 'cli.js'), [
    "const args = process.argv.slice(2).join(' ');",
    "if (args === 'install-deps --dry-run chromium') {",
    "  console.log('Missing system dependencies (1):\\n  fixture');",
    "  process.exitCode = 1;",
    "} else if (args === 'install chromium') console.log('Browser fixture installed');",
    "else process.exitCode = 44;",
  ].join('\n'));

  fs.writeFileSync(path.join(root, 'apt-get'), [
    '#!/bin/sh',
    'set -eu',
    '[ "$1" = --print-uris ]',
    'printf "\\047https://example.test/fixture.deb\\047 fixture_1.2-3_all.deb 8 SHA256:%s\\n" "$FIXTURE_HASH"',
  ].join('\n') + '\n', { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'sudo'), [
    '#!/bin/sh',
    'set -eu',
    'if [ "$1" = rm ]; then',
    '  [ "$2" = -rf ] && [ "$3" = -- ] && [ "$#" -eq 4 ] || exit 44',
    '  case "$4" in "$RUNNER_TEMP"/chromium-apt-*/partial) ;; *) exit 44 ;; esac',
    '  [ "$FIXTURE_CLEANUP_STATUS" -eq 0 ] || exit "$FIXTURE_CLEANUP_STATUS"',
    '  exec /usr/bin/sudo -n "$@"',
    'fi',
    '[ "$1" = apt-get ] && [ "$2" = --no-download ] || exit 44',
    'for arg in "$@"; do',
    '  case "$arg" in Dir::Cache::archives=*) archives="${arg#*=}" ;; esac',
    'done',
    'case "$archives" in "$RUNNER_TEMP"/chromium-apt-*) ;; *) exit 44 ;; esac',
    '[ "$(cat "$archives/fixture_1.2-3_all.deb")" = expected ]',
    '/usr/bin/sudo -n install -d -m 0700 -o _apt -- "$archives/partial"',
    '/usr/bin/sudo -n touch -- "$archives/partial/fixture"',
    '[ ! -r "$archives/partial" ]',
    'exit "$FIXTURE_APT_STATUS"',
  ].join('\n') + '\n', { mode: 0o700 });

  function fixture(name, overrides = {}) {
    const runnerTemp = fs.mkdirSync(path.join(root, name), { recursive: true });
    const output = path.join(runnerTemp, 'output');
    const env = {
      ...process.env, PATH: root + path.delimiter + process.env.PATH,
      RUNNER_TEMP: runnerTemp, GITHUB_OUTPUT: output, VERIFIED_CACHE_WARM: 'false',
      ImageOS: 'ubuntu24', ImageVersion: 'fixture.1', RUNNER_ARCH: 'X64',
      FIXTURE_HASH: createHash('sha256').update('expected').digest('hex'),
      FIXTURE_APT_STATUS: '0', FIXTURE_CLEANUP_STATUS: '0', ...overrides,
    };
    const run = mode => spawnSync(process.execPath, [script, mode], { encoding: 'utf8', env });
    const plan = run('plan');
    assert.equal(plan.status, 0, plan.stderr);
    const key = fs.readFileSync(output, 'utf8').trim();
    assert.match(key, /^key=chromium-debs-v1-ubuntu24-.*-[a-f0-9]{64}$/);
    return { key, run, runnerTemp };
  }

  const baseline = fixture('baseline');
  assert.equal(fixture('same-inputs').key, baseline.key);
  assert.notEqual(fixture('new-package-content', {
    FIXTURE_HASH: createHash('sha256').update('modified').digest('hex'),
  }).key, baseline.key);
  assert.notEqual(fixture('new-image-version', { ImageVersion: 'fixture.2' }).key, baseline.key);
  assert.notEqual(fixture('new-architecture', { RUNNER_ARCH: 'ARM64' }).key, baseline.key);

  for (const [label, aptStatus, cleanupStatus] of [
    ['success', '0', '0'], ['install-failure', '42', '0'], ['both-fail', '42', '43'],
  ]) {
    const { run, runnerTemp } = fixture(label, {
      FIXTURE_APT_STATUS: aptStatus, FIXTURE_CLEANUP_STATUS: cleanupStatus,
    });
    const cache = fs.mkdirSync(path.join(runnerTemp, 'chromium-debs'), { recursive: true });
    fs.writeFileSync(path.join(cache, 'fixture_1.2-3_all.deb'), 'expected');
    const result = run('install');
    if (aptStatus === '0') {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Browser fixture installed/);
    } else {
      assert.equal(result.status, 1);
      assert.match(result.stderr, /sudo apt-get failed \(exit 42\)/);
      assert.doesNotMatch(result.stdout, /Browser fixture installed/);
    }
    if (cleanupStatus === '0') {
      assert.equal(fs.readdirSync(runnerTemp).some(name => name.startsWith('chromium-apt-')), false);
    } else {
      assert.match(result.stderr, /Chromium dependency scratch cleanup failed.*sudo rm failed \(exit 43\)/);
    }
  }
});
