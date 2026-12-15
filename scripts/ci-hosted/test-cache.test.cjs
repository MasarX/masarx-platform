'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  expandLocalDependencies,
  computeContentKey,
  canWriteCache,
  readCacheEntry,
  writeCacheEntry,
  verifyHits,
} = require('./test-cache.cjs');

test('verifyHits proves real shard-selfcheck cold miss -> warm hit -> invalidation -> PR read-only -> failure never cached', () => {
  const report = verifyHits();
  assert.equal(report.ok, true);
  assert.equal(report.target, 'shard-selfcheck');
  assert.equal(report.command, 'node scripts/ci-hosted/shard-selfcheck.cjs');
  assert.ok(report.inputCount >= 3, 'should expand transitive local require inputs');
  assert.equal(report.warmHit, true);
  assert.equal(report.prReadOnlyEnforced, true);
  assert.equal(report.failureNotCached, true);
  assert.notEqual(report.coldKey, report.invalidatedKey);
});

test('CLI --run executes a real command, writes on main, and serves a warm hit on PR read-only', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-test-cache-cli-'));
  try {
    const cacheDir = path.join(tmp, 'cache');
    const cli = path.resolve(__dirname, 'test-cache.cjs');
    const args = [
      cli, '--run', '--target', 'shard-selfcheck', '--cache-dir', cacheDir,
      '--inputs', 'scripts/ci-hosted/shard-selfcheck.cjs',
      '--', process.execPath, 'scripts/ci-hosted/shard-selfcheck.cjs',
    ];
    const cold = spawnSync(process.execPath, args, {
      cwd: process.cwd(),
      env: { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' },
      encoding: 'utf8',
    });
    assert.equal(cold.status, 0, cold.stderr);
    const coldMeta = JSON.parse(cold.stdout.trim().split('\n').at(-1));
    assert.equal(coldMeta.cacheHit, false);
    assert.equal(coldMeta.executed, true);
    assert.equal(coldMeta.wroteCache, true);

    const warm = spawnSync(process.execPath, args, {
      cwd: process.cwd(),
      env: { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/1/merge' },
      encoding: 'utf8',
    });
    assert.equal(warm.status, 0, warm.stderr);
    const warmMeta = JSON.parse(warm.stdout.trim().split('\n').at(-1));
    assert.equal(warmMeta.cacheHit, true);
    assert.equal(warmMeta.executed, false);
    assert.equal(warmMeta.wroteCache, false);
    assert.equal(warmMeta.key, coldMeta.key);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('canWriteCache enforces main-only writes in CI and read-only on PRs', () => {
  assert.equal(canWriteCache({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/1/merge' }), false);
  assert.equal(canWriteCache({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/feat/x' }), false);
  assert.equal(canWriteCache({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' }), true);
  assert.equal(canWriteCache({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'schedule', GITHUB_REF: 'refs/heads/main' }), true);
  assert.equal(canWriteCache({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', TEST_CACHE_READ_ONLY: '1' }), false);
});

test('rejects tampered cache entries via SHA-256 digest verification and expands local requires', () => {
  const deps = expandLocalDependencies(process.cwd(), ['scripts/ci-hosted/shard-selfcheck.cjs']);
  assert.ok(deps.includes('scripts/ci-hosted/jest.cjs'));
  assert.ok(deps.includes('scripts/ci-hosted/target-policy.cjs'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-test-cache-tamper-'));
  try {
    const file = path.join(tmp, 'a.js');
    fs.writeFileSync(file, 'module.exports = 1;\n', 'utf8');
    const key = computeContentKey({ root: tmp, target: 't', command: 'run', inputFiles: ['a.js'] });
    writeCacheEntry(tmp, { key, target: 't', summary: 'ok' });
    assert.ok(readCacheEntry(tmp, key, 't'));

    const entryPath = path.join(tmp, `${key}.json`);
    const parsed = JSON.parse(fs.readFileSync(entryPath, 'utf8'));
    parsed.summary = 'tampered';
    fs.writeFileSync(entryPath, JSON.stringify(parsed), 'utf8');
    assert.equal(readCacheEntry(tmp, key, 't'), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
