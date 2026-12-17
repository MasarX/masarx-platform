'use strict';
const assert = require('node:assert/strict');

const nonnegative = value => Number.isFinite(value) && value >= 0;
const text = value => typeof value === 'string' && value.trim() !== '';
const actionId = value => (typeof value === 'string' || Number.isSafeInteger(value)) && /^[1-9]\d*$/.test(value);

function fileWall(start, end) {
  assert(nonnegative(start) && nonnegative(end) && end >= start, 'Invalid file wall boundaries');
  return { source: 'file-wall', start, end, durationMs: end - start };
}

function validWall(row) {
  return row?.source === 'file-wall' && [row.start, row.end, row.durationMs].every(nonnegative)
    && row.end - row.start === row.durationMs
    && !['intervals', 'weight', 'cacheHit', 'cache', 'slowTests'].some(key => Object.hasOwn(row, key));
}

function jestWalls({ testResults, fileWalls }) {
  assert(Array.isArray(testResults) && testResults.length && fileWalls && !Array.isArray(fileWalls)
    && Object.keys(fileWalls).length === testResults.length, 'Incomplete Jest file wall inventory');
  const seen = new Set();
  for (const { name } of testResults) {
    assert(text(name) && !seen.has(name) && Object.hasOwn(fileWalls, name)
      && validWall(fileWalls[name]) && Object.keys(fileWalls[name]).length === 4,
      'Missing, duplicate or invalid Jest file wall');
    seen.add(name);
  }
  return fileWalls;
}

function utc(value) {
  const ms = Date.parse(value);
  assert(typeof value === 'string' && Number.isFinite(ms)
    && new Date(ms).toISOString() === value.replace(/(:\d\d)Z$/, '$1.000Z'), 'Invalid UTC boundary');
  return ms;
}

// The post action cannot know its own completion time. Join completed
// workflow/job timestamps to the first executed lint/test step per leg.
function runTiming(run) {
  const created = utc(run.created_at);
  const gate = utc(run.gate_completed_at);
  assert(actionId(run.run_id) && Array.isArray(run.jobs) && run.jobs.length, 'Missing run or jobs');
  const ids = new Set();
  const jobs = run.jobs.map(job => {
    const queued = utc(job.created_at);
    const started = utc(job.started_at);
    const first = utc(job.first_lint_test_at);
    const end = utc(job.completed_at);
    assert(actionId(job.job_id) && !ids.has(String(job.job_id)), 'Missing or duplicate timing job');
    ids.add(String(job.job_id));
    assert(created <= queued && queued <= started && started <= first && first <= end && end <= gate,
      'Out-of-order job timing boundaries');
    const phases = { wait_ms: started - queued, setup_ms: first - started, execution_ms: end - first };
    for (const [field, value] of Object.entries(phases)) {
      if (Object.hasOwn(job, field)) assert.equal(job[field], value, 'Inconsistent ' + field);
    }
    if (Object.hasOwn(job, 'test_ms')) {
      assert(nonnegative(job.test_ms) && job.test_ms <= phases.execution_ms, 'Test cost includes queue or setup');
    }
    return { ...job, ...phases };
  });
  const feedback = gate - created;
  if (Object.hasOwn(run, 'feedback_ms')) assert.equal(run.feedback_ms, feedback, 'Inconsistent feedback');
  return { ...run, jobs, feedback_ms: feedback };
}

function profileKey(policy, profile) {
  assert(text(profile?.plan) && Object.hasOwn(policy.plans, profile.plan) && profile.cache === policy.history.cache,
    'Invalid plan or cache state');
  const fields = policy.history.match.map(name => profile[name]);
  assert(fields.every((value, i) => policy.history.match[i] === 'parallelism'
    ? Number.isSafeInteger(value) && value > 0 : text(value)), 'Incomplete cost profile');
  return JSON.stringify([profile.plan, ...fields]);
}

function historyStats(policy, profile, file, samples, now) {
  const key = profileKey(policy, profile);
  const history = policy.history;
  const asOf = utc(now);
  assert(text(file) && Array.isArray(samples), 'Invalid file history');
  const runs = new Set();
  const costs = samples.map(sample => {
    assert(actionId(sample.run_id) && !runs.has(String(sample.run_id)) && history.sources.includes(sample.source)
      && sample.attempt === history.attempt && sample.conclusion === history.conclusion,
      'Untrusted, duplicate or unsuccessful history');
    runs.add(String(sample.run_id));
    const age = asOf - utc(sample.measured_at);
    assert(age >= 0 && age <= history.max_age_days * 86400000, 'Stale or future history');
    assert(sample.file === file && profileKey(policy, sample.profile) === key, 'Incomparable file history');
    assert(validWall(sample.wall), 'Missing history wall');
    return sample.wall.durationMs;
  }).sort((a, b) => a - b);
  if (!costs.length) return { status: 'gap', cause: 'cold-history', sample_size: 0, samples };
  const mid = Math.floor(costs.length / 2);
  const median = costs.length % 2 ? costs[mid] : (costs[mid - 1] + costs[mid]) / 2;
  return { status: median > 0 ? 'comparable' : 'gap', ...(median === 0 && { cause: 'cold-history' }),
    samples, sample_size: costs.length, median_ms: median, range_ms: costs.at(-1) - costs[0] };
}

// Reviewed calibration samples measure repeatability on the same reference
// file. Never infer a threshold from the candidate or a shard weight.
function validatePolicy(policy) {
  const { history, calibration, calibrations } = policy;
  assert.deepEqual(Object.keys(policy.plans).sort(), ['fast', 'full']);
  const modes = Object.values(policy.plans);
  assert(modes.every(list => Array.isArray(list) && list.length && list.every(text))
    && new Set(modes.flat()).size === modes.flat().length, 'Overlapping or empty plans');
  assert(history.sources.length && history.sources.every(text) && history.attempt === 1
    && history.conclusion === 'success' && history.cache === 'uncached' && history.missing_or_cold === 'durable-gap'
    && Number.isSafeInteger(history.max_age_days) && history.max_age_days > 0
    && history.match.length && history.match.every(text) && new Set(history.match).size === history.match.length
    && nonnegative(policy.ceiling_seconds) && policy.ceiling_seconds > 0 && policy.ceiling_seconds <= 30,
    'Invalid file cost policy');
  assert.deepEqual(calibration.margin, ['margin_seconds', 'margin_percent']);
  const confirmation = calibration.confirmation;
  assert(calibration.noise_statistic === 'median_ms' && calibration.dispersion === 'range_ms'
    && calibration.absolute_seconds === 'range_ms / 1000 + margin_seconds'
    && calibration.relative_percent === '100 * range_ms / median_ms + margin_percent'
    && calibration.attribution === 'paired-base-with-unchanged-controls' && calibration.trigger === 'ceiling-or-both-budgets'
    && confirmation.after_functional_success === true && confirmation.independent_jobs === true
    && confirmation.same_tree === true && confirmation.observations === 2
    && confirmation.stop === 'stop-after-primary-if-clear-otherwise-confirm-once'
    && confirmation.disagreement === 'durable-gap' && Array.isArray(calibrations), 'Missing calibration contract');
  const profiles = new Set();
  for (const row of calibrations) {
    const key = profileKey(policy, row.profile);
    const stats = historyStats(policy, row.profile, row.file, row.samples, row.calibrated_at);
    assert(!profiles.has(key) && stats.status === 'comparable' && stats.sample_size >= 2
      && ['sample_size', 'median_ms', 'range_ms'].every(field => row[field] === stats[field])
      && calibration.margin.every(field => nonnegative(row[field]) && row[field] > 0)
      && row.absolute_seconds === stats.range_ms / 1000 + row.margin_seconds
      && row.relative_percent === 100 * stats.range_ms / stats.median_ms + row.margin_percent,
      'Invalid noise sample or budgets for ' + key);
    profiles.add(key);
  }
  return policy;
}

function assessCost(reviewed, { profile, file, wall, samples = [], now, policy = reviewed, ceilingOnly = false }) {
  assert.deepEqual(policy, reviewed, 'Candidate cannot override the reviewed policy');
  validatePolicy(reviewed);
  assert(validWall(wall), 'Missing mandatory file wall');
  const ceiling = wall.durationMs > policy.ceiling_seconds * 1000;
  // A wall alone proves the absolute limit, never a history comparison.
  if (ceilingOnly) {
    assert(!samples.length && !profile, 'Cannot ignore comparison evidence');
    return { ceiling, status: ceiling ? 'needs-confirmation' : 'within-ceiling' };
  }
  const history = historyStats(policy, profile, file, samples, now);
  if (history.status === 'gap') return { ...history, ceiling };
  const key = profileKey(policy, profile);
  const budget = policy.calibrations.find(row => profileKey(policy, row.profile) === key);
  assert(budget, 'Missing reviewed cohort calibration');
  historyStats(policy, budget.profile, budget.file, budget.samples, now);
  const delta = wall.durationMs - history.median_ms;
  const both = delta > budget.absolute_seconds * 1000 && 100 * delta > budget.relative_percent * history.median_ms;
  return { history, ceiling, both, status: ceiling || both ? 'needs-confirmation' : 'within-budget' };
}

const gapKey = ({ cohort, file }) => JSON.stringify([cohort, file]);

function gapIndex(rows) {
  assert(Array.isArray(rows), 'Cost gaps must be an array');
  const index = new Map();
  for (const row of rows) {
    const key = gapKey(row);
    assert(!index.has(key) && [row.cohort, row.file, row.owner].every(text)
      && ['cold-history', 'conflict', 'noise'].includes(row.cause)
      && ['active', 'resolved'].includes(row.status)
      && (row.status === 'active' || text(row.resolution))
      && typeof row.original_due === 'string' && /^\d{4}-\d\d-\d\d$/.test(row.original_due),
      'Invalid or duplicate cost gap ' + key);
    utc(row.original_due + 'T00:00:00Z');
    assert(Array.isArray(row.observations) && (row.cause === 'cold-history' || row.observations.length >= 2),
      'Missing observations for ' + key);
    const jobs = new Set();
    for (const id of row.observations) {
      // run / attempt / job / sample. Renaming a sample cannot reuse a job.
      const match = typeof id === 'string' && /^([1-9]\d*\/1\/[1-9]\d*)\/[\w.-]+$/.exec(id);
      assert(match && !jobs.has(match[1]), 'Invalid or reused observation for ' + key);
      jobs.add(match[1]);
    }
    index.set(key, row);
  }
  return index;
}

function validateGaps(rows, base, now) {
  const today = new Date(utc(now)).toISOString().slice(0, 10);
  const index = gapIndex(rows);
  for (const [key, before] of gapIndex(base)) {
    const row = index.get(key);
    assert(row && row.original_due === before.original_due && row.owner === before.owner
      && row.cause === before.cause && before.observations.every(id => row.observations.includes(id))
      && (before.status === 'active' || row.status === 'resolved'), 'Removed or reset cost gap ' + key);
  }
  for (const [key, row] of index) {
    assert(row.status !== 'active' || today <= row.original_due, 'Expired cost gap ' + key);
  }
  return index;
}

// Independent confirmation is an upstream decision. Only unresolved
// comparisons can be tracked as gaps, and only after durable registration.
function costDecision(index, identity, result) {
  const row = index.get(gapKey(identity));
  if (['within-budget', 'within-ceiling'].includes(result.status) && !result.ceiling && !result.both) {
    return row?.status === 'active' ? { status: 'gap', row } : result;
  }
  if (result.status === 'gap' && !result.ceiling && !result.both) {
    assert(row?.status === 'active' && row.cause === result.cause, 'Record a durable cost gap for ' + gapKey(identity));
    return { status: 'gap', row };
  }
  throw new Error('Blocking file cost evidence: ' + result.status);
}

module.exports = { utc, fileWall, validWall, jestWalls, runTiming, validatePolicy, historyStats, assessCost, gapIndex, validateGaps, costDecision };
