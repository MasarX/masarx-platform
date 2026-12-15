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
  runCachedTask,
  verifyCacheHit,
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
    assert.deepEqual(warmMeta.outcomes, coldMeta.outcomes);
    const sample = spawnSync(process.execPath, [cli, '--verify-hits', ...args.slice(1)], { encoding: 'utf8' });
    assert.equal(sample.status, 0, sample.stderr);
    const verified = JSON.parse(sample.stdout.trim().split('\n').at(-1));
    assert.equal(verified.verified, true);
    assert.deepEqual(verified.outcomes, [{ id: args.at(-1), status: 'passed' }]);
    writeCacheEntry(cacheDir, { ...verified, outcomes: [{ id: 'stale', status: 'passed' }] });
    const drift = spawnSync(process.execPath, [cli, '--verify-hits', ...args.slice(1)], {
      encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: tmp },
    });
    assert.equal(drift.status, 0, drift.stderr);
    assert.match(drift.stderr, /::warning .*outcome-mismatch/);
    assert.equal(JSON.parse(drift.stdout.trim().split('\n').at(-1)).alert, true);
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
    const inputs = { root: tmp, target: 't', command: 'run', inputFiles: ['a.js'] };
    const key = computeContentKey(inputs);
    assert.notEqual(computeContentKey({ ...inputs, nodeVersion: 'other' }), key);
    assert.throws(() => computeContentKey({ ...inputs, inputFiles: ['missing.js'] }), /Missing cache input/);
    writeCacheEntry(tmp, { key, target: 't', summary: 'ok', outcomes: [{ id: 'a', status: 'passed' }] });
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

const passed = [{ id: 'first', status: 'passed' }, { id: 'second', status: 'passed' }];
for (const [name, reason, clean, status] of [
  ['matching IDs in different order', null, [...passed].reverse(), 0],
  ['well-formed but stale pass', 'outcome-mismatch', [passed[0], { id: 'second', status: 'failed' }], 1],
  ['equal counts with substituted ID', 'outcome-mismatch', [passed[0], { id: 'other', status: 'passed' }], 0],
  ['corrupt bytes', 'integrity', passed, 0],
  ['missing proof', 'invalid-proof', passed, 0],
]) {
  test(`sampled hit: ${name}`, t => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-proof-'));
    t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(cacheDir, 'suite.js'), 'module.exports = 1;');
    const task = { root: cacheDir, cacheDir, target: 'suite', command: 'node', inputFiles: ['suite.js'], env: { RUNNER_TEMP: cacheDir } };
    const { key } = runCachedTask({ ...task, executor: () => ({ status: 0, stdout: 'cached', outcomes: passed }) });
    const file = path.join(cacheDir, `${key}.json`);
    assert.deepEqual(readCacheEntry(cacheDir, key, task.target).outcomes, passed);
    if (reason === 'integrity') fs.writeFileSync(file, Buffer.from([0xff]));
    if (reason === 'invalid-proof') {
      const { schemaVersion, target, exitCode, summary } = JSON.parse(fs.readFileSync(file, 'utf8'));
      const raw = { schemaVersion, key, target, exitCode, summary };
      raw.digest = require('node:crypto').createHash('sha256').update(JSON.stringify(raw)).digest('hex');
      fs.writeFileSync(file, JSON.stringify(raw));
      assert.equal(readCacheEntry(cacheDir, key, target), null);
    }
    let runs = 0;
    const result = verifyCacheHit({ ...task, executor: () => {
      runs++;
      return { status, stdout: 'clean', outcomes: clean };
    } });
    assert.equal(runs, 1);
    assert.equal(result.executed, true);
    assert.equal(result.cacheHit, !reason);
    assert.equal(result.alert, Boolean(reason));
    assert.equal(result.exitCode, status);
    assert.equal(result.wroteCache, false);
    assert.equal(fs.existsSync(file), !reason);
    const evidence = path.join(cacheDir, 'test-cache-discrepancies.jsonl');
    assert.equal(fs.existsSync(evidence), Boolean(reason));
    if (reason) assert.deepEqual(JSON.parse(fs.readFileSync(evidence, 'utf8')), result.discrepancies[0]);
    assert.equal(result.summary, reason ? 'clean' : 'cached');
    assert.deepEqual(result.outcomes, reason ? clean : passed);
    assert.deepEqual(result.discrepancies, reason ? [{
      key, target: task.target, alert: true, reason, exitCode: status,
      cached: reason === 'outcome-mismatch' ? passed : null, clean,
    }] : []);
  });
}
