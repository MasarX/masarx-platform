'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fileWall, validWall, jestWalls, runTiming, historyStats, validatePolicy, assessCost,
  validateGaps, costDecision } = require('./file-cost.cjs');
const { evaluate } = require('./jest.cjs');
const fs = require('node:fs');
const path = require('node:path');
const Reporter = require('./jest-file-wall.cjs');
const { tapWall } = require('./pgtap.cjs');
const { guardPlan } = require('./base-guard.cjs');
const policy = require('../../config/ci/file-cost-policy.json');

const file = 'test.js';
const now = '2026-12-15T00:00:00Z';
const profile = { plan: 'fast', suite: 'unit', environment: 'ci', runner_class: 'linux',
  toolchain: 'jest', workload: 'selected', cache: 'uncached', parallelism: 2 };
const sample = { file, profile, source: 'protected-main', run_id: '123', attempt: 1, conclusion: 'success',
  measured_at: '2026-11-10T00:00:00Z', wall: fileWall(0, 10000) };
const budget = { profile, file, calibrated_at: now, sample_size: 2, median_ms: 10000, range_ms: 1000,
  margin_seconds: 1, margin_percent: 10, absolute_seconds: 2, relative_percent: 20,
  samples: [{ ...sample, wall: fileWall(0, 9500) }, { ...sample, run_id: '124', wall: fileWall(0, 10500) }] };
const reviewed = { ...policy, calibrations: [budget] };
const input = { profile, file, now, samples: [sample], wall: fileWall(0, 10000) };

test('Jest scheduler boundaries include all phases once, including overlapping workers', t => {
  let clock = 100;
  t.mock.method(Date, 'now', () => clock);
  const reporter = new Reporter();
  const first = { path: file };
  const second = { path: 'other.js' };
  reporter.onTestFileStart(first);
  for (const phase of ['transform', 'import', 'setup', 'fixture', 'before', 'test', 'after', 'teardown']) {
    if (phase === 'setup') reporter.onTestFileStart(second);
    clock += 10;
    if (phase === 'after') reporter.onTestFileResult(second);
  }
  reporter.onTestFileResult(first);
  const results = { testResults: [{ name: file }, { name: second.path }] };
  reporter.onRunComplete(null, results);
  assert.deepEqual(jestWalls(results), { [file]: fileWall(100, 180), 'other.js': fileWall(120, 170) });
  assert.throws(() => reporter.onTestFileStart(first), /Duplicate/);
  assert.throws(() => reporter.onTestFileResult({ path: 'missing' }), /boundaries/);
  assert.throws(() => jestWalls({ ...results, fileWalls: {} }), /inventory/);
  const invalid = { ...results.fileWalls, [file]: { ...results.fileWalls[file], failed: 0 } };
  assert.throws(() => jestWalls({ ...results, fileWalls: invalid }), /invalid/);
  assert.throws(() => jestWalls({ ...results, testResults: [{ name: file }, { name: file }] }), /duplicate/);
});

test('only a measured full-file interval is eligible, including a real zero', () => {
  assert(validWall(fileWall(0, 0)));
  for (const value of [undefined, null, NaN, -1, Infinity, '10']) {
    assert.throws(() => fileWall(value, 10));
    assert.throws(() => fileWall(0, value));
    assert(!validWall({ ...fileWall(0, 10), durationMs: value }));
  }
  assert.throws(() => fileWall(11, 10));
  for (const fake of [{ weight: 10 }, { cacheHit: true }, { source: 'weight' }, { source: 'cache-hit' },
    { slowTests: [10] }, { durationMs: 15 }, { intervals: [[0, 8], [3, 10]] }]) {
    assert(!validWall({ ...fileWall(0, 10), ...fake }));
  }
});

test('pgTAP requires consistent per-file psql boundaries', () => {
  const row = { case_key: file, started_at: now, ended_at: '2026-12-15T00:00:01Z', duration_ms: 1000 };
  assert.equal(tapWall(row).durationMs, 1000);
  for (const invalid of [{ started_at: null }, { duration_ms: null }, { duration_ms: 1001 }, { metadata: { batch: '1' } }]) {
    assert.throws(() => tapWall({ ...row, ...invalid }));
  }
});

test('the target Jest guard stages the timing implementation from the same revision', () => {
  const sha = 'a'.repeat(40);
  const plan = guardPlan('jest.cjs', sha, args => {
    if (args[0] === 'ls-tree') return '100644 blob ' + sha + '\tfile\0';
    assert(args[1].startsWith(sha + ':'));
    return Buffer.from('file-cost.cjs');
  });
  assert.deepEqual(plan.map(row => row.name), ['jest.cjs', 'target-policy.cjs', 'diagnostics.cjs',
    'shard-completeness.cjs', 'file-cost.cjs', 'jest-file-wall.cjs', 'test-selection-guard.cjs', 'jest-discovery.cjs']);
});

const at = seconds => '2026-12-15T00:00:' + String(seconds).padStart(2, '0') + 'Z';
const job = { job_id: '1', created_at: at(1), started_at: at(3), first_lint_test_at: at(7), completed_at: at(17) };
const run = { run_id: '123', created_at: at(0), gate_completed_at: at(20),
  jobs: [job, { ...job, job_id: '2', completed_at: at(19) }] };

test('feedback spans the gate once, each matrix leg keeps its own queue, setup and execution', () => {
  const measured = runTiming(run);
  assert.equal(measured.feedback_ms, 20000);
  assert.deepEqual(measured.jobs[0], { ...job, wait_ms: 2000, setup_ms: 4000, execution_ms: 10000 });
  assert.equal(measured.jobs[1].execution_ms, 12000);
  assert.deepEqual(runTiming(measured), measured);
});

test('missing, inverted or conflated boundaries and summed parallel feedback fail closed', () => {
  for (const field of Object.keys(run)) assert.throws(() => runTiming({ ...run, [field]: null }));
  for (const field of Object.keys(job)) assert.throws(() => runTiming({ ...run, jobs: [{ ...job, [field]: null }] }));
  for (const invalid of [{ started_at: at(0) }, { first_lint_test_at: at(2) }, { completed_at: at(21) },
    { wait_ms: 3000 }, { setup_ms: 6000 }, { execution_ms: 16000 }, { test_ms: 16000 }]) {
    assert.throws(() => runTiming({ ...run, jobs: [{ ...job, ...invalid }] }));
  }
  assert.throws(() => runTiming({ ...run, jobs: [job, job] }), /duplicate/);
  assert.throws(() => runTiming({ ...run, feedback_ms: 22000 }), /feedback/);
});

test('the protected policy pins the fast and full cohorts, first attempts and strict age and ceiling', () => {
  validatePolicy(policy);
  assert.deepEqual(policy.plans, { fast: ['tia', 'pull_request'], full: ['main', 'nightly'] });
  assert.deepEqual(policy.history.match, ['suite', 'environment', 'runner_class', 'toolchain', 'workload', 'cache', 'parallelism']);
  assert.deepEqual(policy.history.sources, ['protected-main', 'trusted-paired-base']);
  assert.equal(policy.history.max_age_days, 35);
  assert.equal(policy.ceiling_seconds, 30);
  assert.throws(() => validatePolicy({ ...policy, plans: { fast: ['tia'], full: ['tia'] } }));
  assert.throws(() => validatePolicy({ ...policy, calibration: {} }));
  assert.throws(() => assessCost(reviewed, { ...input, policy: { ...reviewed, ceiling_seconds: 60 } }), /override/);
});

test('history accepts exactly 35 days and matched paired base and rejects stale or untrusted data', () => {
  const history = overrides => historyStats(policy, profile, file, [{ ...sample, ...overrides }], now);
  assert.equal(history({}).status, 'comparable');
  assert.equal(history({ source: 'trusted-paired-base' }).sample_size, 1);
  for (const invalid of [{ measured_at: '2026-11-09T00:00:00Z' }, { measured_at: at(1) }, { measured_at: '2026-11-31T00:00:00Z' },
    { attempt: 2 }, { conclusion: 'failure' }, { source: 'candidate' }, { run_id: '' }, { wall: null },
    { file: 'other.js' }, { profile: { ...profile, plan: 'full' } }]) assert.throws(() => history(invalid));
  for (const name of policy.history.match) {
    assert.throws(() => history({ profile: { ...profile, [name]: name === 'parallelism' ? 1 : 'different' } }));
    assert.throws(() => history({ profile: { ...profile, [name]: undefined } }));
  }
  assert.throws(() => historyStats(policy, profile, file, [sample, { ...sample, run_id: 123 }], now), /duplicate/);
  const full = { ...profile, plan: 'full' };
  assert.equal(historyStats(policy, full, file, [{ ...sample, profile: full }], now).status, 'comparable');
});

test('reviewed budgets reproduce the noise sample, dispersion and margin before comparison', () => {
  validatePolicy(reviewed);
  for (const field of Object.keys(budget)) {
    assert.throws(() => validatePolicy({ ...reviewed, calibrations: [{ ...budget, [field]: undefined }] }), field);
  }
  assert.throws(() => assessCost({ ...policy, calibrations: [] }, input), /Missing reviewed/);
  for (const [base, cost, both] of [[20000, 23000, false], [5000, 6500, false], [10000, 12000, false], [10000, 13000, true]]) {
    const result = assessCost(reviewed, { ...input, samples: [{ ...sample, wall: fileWall(0, base) }], wall: fileWall(0, cost) });
    assert.equal(result.both, both);
    assert.equal(result.status, both ? 'needs-confirmation' : 'within-budget');
  }
});

test('the ceiling is independent of delta, including new files and zero baselines', () => {
  for (const samples of [[], [{ ...sample, wall: fileWall(0, 0) }], [{ ...sample, wall: fileWall(0, 30000) }]]) {
    const measure = ms => assessCost(reviewed, { ...input, samples, wall: fileWall(0, ms) });
    assert.equal(measure(30000).ceiling, false);
    assert.equal(measure(30001).ceiling, true);
    if (!samples[0]?.wall.durationMs) {
      assert.equal(measure(30000).status, 'gap');
      assert.equal(measure(30000).both, undefined);
    } else {
      assert.equal(measure(30000).status, 'within-budget');
      assert.equal(measure(30001).status, 'needs-confirmation');
    }
  }
  assert.throws(() => assessCost(reviewed, { ...input, wall: null }), /mandatory/);
});

const cold = { cohort: 'fast-unit', file, observations: [], cause: 'cold-history',
  owner: 'Delivery', original_due: '2026-12-16', status: 'active' };
const conflict = { ...cold, cause: 'conflict', observations: ['123/1/1/a', '123/1/2/b'] };

test('cold comparisons require a durable entry, visible until explicitly resolved', () => {
  const result = assessCost(policy, { ...input, samples: [] });
  assert.throws(() => costDecision(validateGaps([], [], now), cold, result), /durable/);
  const index = validateGaps([cold], [], now);
  assert.deepEqual(costDecision(index, cold, result), { status: 'gap', row: cold });
  const next = validateGaps([cold], [cold], '2026-12-16T23:59:59.999Z');
  assert.equal(costDecision(next, cold, assessCost(reviewed, input)).status, 'gap');
  const late = '2026-12-17T00:00:00Z';
  assert.throws(() => validateGaps([cold], [cold], late), /Expired/);
  const resolved = { ...cold, status: 'resolved', resolution: 'Reviewed matching runs' };
  assert.equal(costDecision(validateGaps([resolved], [cold], late), cold, assessCost(reviewed, input)).status, 'within-budget');
  assert.throws(() => validateGaps([cold], [resolved], now), /reset/);
});

test('gaps preserve owner, due date and observations across runs without deletion or resets', () => {
  for (const field of Object.keys(conflict)) {
    assert.throws(() => validateGaps([{ ...conflict, [field]: undefined }], [], now), field);
  }
  for (const invalid of [{ original_due: '2026-12-17' }, { original_due: '2026-12-15' }, { owner: 'Other' },
    { observations: ['123/1/1/a', '123/1/3/c'] }, { cause: 'noise' }, { status: 'resolved' }]) {
    assert.throws(() => validateGaps([{ ...conflict, ...invalid }], [conflict], now));
  }
  for (const original_due of ['2026-02-30', '2026-1-1', '2026-12-16T00:00:00Z']) {
    assert.throws(() => validateGaps([{ ...cold, original_due }], [], now));
  }
  assert.throws(() => validateGaps([], [conflict], now), /Removed/);
  assert.throws(() => validateGaps([conflict, conflict], [], now), /duplicate/);
  const appended = { ...conflict, observations: [...conflict.observations, '124/1/3/c'] };
  assert.equal(validateGaps([appended], [conflict], now).size, 1);
});

test('conflicts and noise require distinct immutable first-attempt jobs', () => {
  for (const cause of ['conflict', 'noise']) {
    const check = observations => validateGaps([{ ...conflict, cause, observations }], [], now);
    assert.equal(check(conflict.observations).size, 1);
    for (const ids of [[], ['123/1/1/a'], ['123/1/1/a', '123/1/1/a'], ['123/1/1/a', '123/1/1/b'],
      ['123/1/1/a', '123/2/2/b'], ['123/1/1/a', '']]) assert.throws(() => check(ids));
  }
});

test('a ledger entry cannot excuse a breach or missing evidence', () => {
  const index = validateGaps([cold], [], now);
  for (const status of ['confirmed-breach', 'missing-timing', 'missing-confirmation', 'needs-confirmation']) {
    assert.throws(() => costDecision(index, cold, { status }), /Blocking/);
  }
  const over = assessCost(policy, { ...input, samples: [], wall: fileWall(0, 30001) });
  assert.throws(() => costDecision(index, cold, over), /Blocking/);
});

function passingJest(durations, options = {}) {
  const root = process.cwd();
  const testResults = durations.map((ms, i) => ({
    name: path.join(root, i ? 'second.test.js' : file), status: 'passed',
    assertionResults: [{ fullName: 'passes', status: 'passed', duration: 1 }],
  }));
  const fileWalls = Object.fromEntries(testResults.map(({ name }, i) => [name, fileWall(10, 10 + durations[i])]));
  return evaluate({ success: true, wasInterrupted: false, testResults, fileWalls }, new Set(), 0, root, { now, ...options });
}

test('the production Jest gate enforces the inclusive ceiling per file without calibration', () => {
  for (const lane of ['unit', 'ui', 'integration']) {
    assert.equal(passingJest([0, 29999], { lane }).ok, true);
    assert.equal(passingJest([30000, 30000], { lane }).ok, true);
    const verdict = passingJest([1, 30001], { lane });
    assert.equal(verdict.ok, false);
    assert.deepEqual(verdict.reasons, ['FILE_COST_CEILING_EXCEEDED']);
    assert.equal(verdict.costIssues[0].file, 'second.test.js');
    assert.equal(verdict.costIssues[0].durationMs, 30001);
    assert.equal(passingJest([30001, 31000], { lane }).costIssues.length, 2);
  }
});

test('Jest keeps active gaps visible without waiving the ceiling or locking out expired target rows', t => {
  const read = fs.readFileSync;
  const rows = [{ ...cold, cohort: 'full-unit' }, cold];
  t.mock.method(fs, 'readFileSync', (name, ...args) =>
    name === 'config/ci/ci-cost-gaps.json' ? JSON.stringify(rows) : read(name, ...args));
  const active = passingJest([30000]);
  assert.equal(active.ok, true);
  assert.equal(active.costIssues[0].status, 'gap');
  assert.deepEqual(passingJest([30000], { lane: 'ui' }).costIssues, []);
  assert.deepEqual(passingJest([30001]).reasons, ['FILE_COST_CEILING_EXCEEDED']);
  // Target-base gap expiry is enforced by selfcheck against candidate rows, so
  // an expired target row cannot lock out Jest (including the PR resolving it).
  const expiredCovered = passingJest([1], { now: '2026-12-17T00:00:00Z' });
  assert.equal(expiredCovered.ok, true);
  assert.equal(expiredCovered.costIssues[0].status, 'gap');
  const expiredUnrelated = passingJest([1], { lane: 'ui', now: '2026-12-17T00:00:00Z' });
  assert.equal(expiredUnrelated.ok, true);
  assert.deepEqual(expiredUnrelated.costIssues, []);
  assert.deepEqual(passingJest([30001], { now: '2026-12-17T00:00:00Z' }).reasons, ['FILE_COST_CEILING_EXCEEDED']);
  rows.splice(0, rows.length, { ...cold, status: 'bogus' });
  assert.throws(() => passingJest([1]), /Invalid or duplicate cost gap/);
  rows.length = 0;
  assert.deepEqual(passingJest([30001]).reasons, ['FILE_COST_CEILING_EXCEEDED']);
});

test('Jest refuses a loosened local policy and never falls back from an invalid target', t => {
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (name, ...args) =>
    name === 'config/ci/file-cost-policy.json' ? JSON.stringify({ ...policy, ceiling_seconds: 60 }) : read(name, ...args));
  assert.throws(() => passingJest([30001]), /Invalid file cost policy/);
  assert.throws(() => passingJest([1], { base: 'invalid' }), /Invalid target-policy/);
  assert.throws(() => assessCost(reviewed, { ...input, ceilingOnly: true }), /Cannot ignore comparison/);
});
