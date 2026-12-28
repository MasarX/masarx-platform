'use strict';

const fs = require('node:fs');
const path = require('node:path');
const yaml = require('yaml');
const { evaluateTimeouts } = require('../../../scripts/ci-hosted/workflow-timeout-limits.cjs');

const today = '2026-12-15';
const file = '.github/workflows/ci.yml';
const key = file + '/test';
const runner = minutes => ({ 'runs-on': 'ubuntu-latest', 'timeout-minutes': minutes });
const sample = { p95_minutes: 4 };
const review = {
  owner: 'Delivery', issue: 1, expires: today,
  exceptions: [{ jobs: [key], status: 'unsampled', reason: 'Manual dispatch has never run.' }],
};

function check(job, row = sample, timeoutReview) {
  const workflows = { [file]: { jobs: { test: job } } };
  const timings = { workflow: file, measured_at: today, jobs: { test: row }, timeout_review: timeoutReview };
  return evaluateTimeouts(workflows, timings, today);
}

describe('workflow job timeout limits', () => {
  test('every runner in every workflow has a bounded, accounted-for deadline', () => {
    const root = path.resolve(__dirname, '../../..');
    const timings = require('../../../.github/ci-timings.json');
    const workflows = {};
    for (const name of fs.readdirSync(path.join(root, '.github/workflows')).filter(name => /\.ya?ml$/.test(name))) {
      const relative = '.github/workflows/' + name;
      workflows[relative] = yaml.parse(fs.readFileSync(path.join(root, relative), 'utf8'));
    }
    const result = evaluateTimeouts(workflows, timings, new Date().toISOString().slice(0, 10));
    expect(result.errors).toEqual([]);
    expect(result.runners).toBeGreaterThan(0);
    expect(timings.runs).toBeGreaterThanOrEqual(25);
    expect(timings.first_run).toBeGreaterThan(0);
    expect(timings.last_run).toBeGreaterThanOrEqual(timings.first_run);
    // The primary sample covers hosted CI: the gate and every producer it requires.
    const { jobs } = workflows[timings.workflow];
    const hosted = ['ci-gate', ...jobs['ci-gate'].needs.filter(id => id !== 'admit')];
    expect(Object.keys(timings.jobs).sort()).toEqual(hosted.sort());
    for (const id of hosted) {
      expect(timings.jobs[id]).toHaveProperty('p95_minutes');
    }
    expect(workflows['.github/workflows/main.yml'].jobs.detox['timeout-minutes']).toBe(20);
  });

  test.each([[0.5, 3], [2, 3], [4, 6], [4.1, 7]])('p95 %s passes at cap %i and fails one minute above', (p95, cap) => {
    const row = { p95_minutes: p95 };
    expect(check(runner(cap), row).errors).toEqual([]);
    expect(check(runner(cap + 1), row).errors).toEqual([expect.stringContaining('exceeds cap ' + cap)]);
  });

  test.each([0, -1, Infinity, NaN, 1.2, undefined, null, '${{ inputs.limit }}', '${{ inputs.large && 5 || inputs.limit }}',
    '${{ inputs.large && 0 || 3 }}', '${{ matrix.shard.timeout }}'])('rejects invalid timeout %s', minutes => {
    expect(check(runner(minutes)).errors).toEqual([expect.stringContaining('timeout-minutes')]);
  });

  test.each(['${{ a ? 10 : 5 }}', "${{ inputs.environment == 'stg' && 10 || 5 }}", '${{ a && 5 || 10 }}'])(
    'checks the largest possible result of %s', expression => {
      expect(check(runner(expression), { p95_minutes: 6.5 }).errors).toEqual([]);
      expect(check(runner(expression)).errors).toEqual([expect.stringContaining('10 exceeds cap 6')]);
    });

  test.each([{}, { p95_minutes: null }, { p95_minutes: 0 }, { p95_minutes: Infinity }, { p95_minutes: '4' }])(
    'rejects an undocumented or invalid measurement %p', row => {
      expect(check(runner(3), row).errors).toEqual([expect.stringContaining('p95_minutes')]);
    });

  test('uses UTC calendar days including day 35, rejects day 36, future and malformed dates', () => {
    expect(check(runner(6), { ...sample, measured_at: '2026-11-10' }).errors).toEqual([]);
    for (const date of ['2026-11-09', '2026-12-16', '2026-11-31', null]) {
      expect(check(runner(6), { ...sample, measured_at: date }).errors).toEqual([expect.stringContaining('measured_at')]);
    }
  });

  test('validates the root date even when a runner has a newer measurement', () => {
    const workflows = { [file]: { jobs: { test: runner(3) } } };
    const timings = { workflow: file, measured_at: '2026-11-09', jobs: { test: { ...sample, measured_at: today } } };
    expect(() => evaluateTimeouts(workflows, timings, today)).toThrow(/stale/);
  });

  test('a fresh root cannot hide a stale secondary job or a new runner without a sample', () => {
    const secondary = '.github/workflows/secondary.yml';
    const workflows = {
      [file]: { jobs: { test: runner(3) } },
      [secondary]: { jobs: { existing: runner(3), added: runner(3) } },
    };
    const timings = {
      workflow: file, measured_at: today, jobs: { test: sample },
      other: { workflow: secondary, measured_at: today, jobs: { existing: { ...sample, measured_at: '2026-11-09' } } },
    };
    expect(evaluateTimeouts(workflows, timings, today).errors).toEqual([
      expect.stringContaining('secondary.yml/existing: invalid, future or stale measured_at'),
      expect.stringContaining('secondary.yml/added: missing p95_minutes'),
    ]);
  });

  test('uses the slowest leg for a shared limit, even with a different aggregate p95', () => {
    const row = { p95_minutes: 3, legs_p95_minutes: { fast: 2, slow: 4 } };
    expect(check(runner(6), row).errors).toEqual([]);
    expect(check(runner(7), { ...row, p95_minutes: 8 }).errors).toEqual([expect.stringContaining('exceeds cap 6')]);
  });

  test('checks every literal matrix deadline even when the average is within budget', () => {
    const job = { ...runner('${{ matrix.shard.timeout }}'), strategy: { matrix: { shard: [
      { name: 'fast', timeout: 1 }, { name: 'slow', timeout: 7 },
    ] } } };
    const row = { p95_minutes: 4, legs_p95_minutes: { fast: 2, slow: 4 } };
    expect(check(job, row).errors).toEqual([expect.stringContaining('7 exceeds cap 6 for slow')]);
    job.strategy.matrix.shard[1].timeout = 6;
    expect(check(job, row).errors).toEqual([]);
    delete row.legs_p95_minutes.slow;
    expect(check(job, row).errors).toEqual([expect.stringContaining('missing matrix leg')]);
  });

  test('checks the actual runner in a reusable workflow, including its steps', () => {
    const called = '.github/workflows/called.yml';
    const workflows = {
      [file]: { jobs: { call: { uses: './' + called } } },
      [called]: { jobs: { run: { ...runner(6), steps: [{ 'timeout-minutes': 6 }] } } },
    };
    const timings = { workflow: file, measured_at: today, jobs: { call: { p95_minutes: 8, called_jobs: { run: sample } } } };
    expect(evaluateTimeouts(workflows, timings, today).errors).toEqual([expect.stringContaining('called.yml/run: step')]);
    workflows[called].jobs.run = runner(7);
    expect(evaluateTimeouts(workflows, timings, today).errors).toEqual([expect.stringContaining('7 exceeds cap 6')]);
    timings.jobs.call.p95_minutes = 2;
    expect(evaluateTimeouts(workflows, timings, today).errors).toEqual([expect.stringContaining('caller cap 3')]);
  });

  test('tracks only explicit, current exceptions and never waives a missing deadline', () => {
    const row = { status: 'unsampled', p95_minutes: null };
    expect(check(runner(10), row, review)).toEqual({ runners: 1, tracked: [key], errors: [] });
    expect(check(runner(0), row, review).errors).toContainEqual(expect.stringContaining('timeout-minutes'));
    expect(check(runner(3), sample, review).errors).toEqual([expect.stringContaining('Unused')]);
    for (const invalid of [{ owner: ' ' }, { issue: 0 }, { expires: '2026-12-14' }, { expires: '2026-12-32' },
      { exceptions: [{ ...review.exceptions[0], reason: '' }] }]) {
      expect(() => check(runner(10), row, { ...review, ...invalid })).toThrow(/Invalid/);
    }
  });

  test.each(['pull_request', 'push', 'pull_request_target'])('an exception cannot mask unmeasured %s CI', event => {
    const workflows = { [file]: { on: event, jobs: { test: runner(3) } } };
    const timings = { workflow: file, measured_at: today, jobs: {}, timeout_review: review };
    expect(evaluateTimeouts(workflows, timings, today).errors).toContainEqual(expect.stringContaining('active CI'));
  });

  test('an exception covers main lanes that do not validate, but never a suite', () => {
    const lane = (...names) => ({ ...runner(3), if: names.map(name => `needs.admit.outputs.lane == '${name}'`).join(' || ') });
    const errors = job => evaluateTimeouts({ [file]: { on: { push: { branches: ['main'], tags: ['v*'] } }, jobs: { test: job } } },
      { workflow: file, measured_at: today, jobs: {}, timeout_review: review }, today).errors;
    for (const job of [lane('train'), lane('staging'), lane('manual')]) expect(errors(job)).toEqual([]);
    for (const job of [lane('train', 'nightly'), lane('train', 'nightly', 'hosted-ci'), runner(3)]) {
      expect(errors(job)).toContainEqual(expect.stringContaining('active CI'));
    }
  });

  test('shortcut measurements must still be fresh and positive', () => {
    const shortcut = { ...review, exceptions: [{ jobs: [key], status: 'shortcut', reason: 'Cold run missing.' }] };
    expect(check(runner(10), sample, shortcut).errors).toEqual([]);
    expect(check(runner(10), { ...sample, measured_at: '2026-11-09' }, shortcut).errors).toContainEqual(expect.stringContaining('stale'));
    expect(check(runner(10), {}, shortcut).errors).toContainEqual(expect.stringContaining('p95_minutes'));
  });

  test('checks the date of a selected follow-up independently of its original sample', () => {
    const workflows = { [file]: { jobs: { test: runner(5) } } };
    const timings = {
      workflow: file, measured_at: today, jobs: { test: { p95_minutes: 1, sample: 'follow_up' } },
      follow_up: { measured_at: today, jobs: { test: sample } },
    };
    expect(evaluateTimeouts(workflows, timings, today).errors).toEqual([]);
    timings.follow_up.measured_at = '2026-11-09';
    expect(evaluateTimeouts(workflows, timings, today).errors).toEqual([expect.stringContaining('stale')]);
  });

  test('a tracked staging branch cannot exempt the measured default branch', () => {
    const staging = { ...review, exceptions: [{ ...review.exceptions[0], jobs: [key + "#inputs.environment == 'stg'"] }] };
    const job = runner("${{ inputs.environment == 'stg' && 35 || 7 }}");
    expect(check(job, sample, staging).errors).toEqual([expect.stringContaining('7 exceeds cap 6')]);
  });
});
