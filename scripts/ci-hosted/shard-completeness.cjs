'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const validRunAttempt = value => typeof value === 'string' && /^[1-9]\d*$/.test(value);

// A GitHub Actions rerun keeps the same run ID, workflow and checkout SHA while
// incrementing run_attempt. A producer rerun can therefore be newer than the
// gate's pinned first-attempt context. Keep every other provenance field exact,
// and only accept a newer attempt that belongs to this active workflow run.
function provenanceMatches(actual, expected, { latestAttempt = process.env.GITHUB_RUN_ATTEMPT } = {}) {
  if (!actual || !expected || typeof actual !== 'object' || typeof expected !== 'object') return false;
  const { run_attempt: actualAttempt, ...actualRest } = actual;
  const { run_attempt: expectedAttempt, ...expectedRest } = expected;
  if (!isDeepStrictEqual(actualRest, expectedRest)) return false;
  if (!validRunAttempt(actualAttempt) || !validRunAttempt(expectedAttempt)) return false;
  if (latestAttempt !== undefined && !validRunAttempt(latestAttempt)) return false;
  if (latestAttempt !== undefined &&
      (BigInt(expectedAttempt) > BigInt(latestAttempt) || BigInt(actualAttempt) > BigInt(latestAttempt))) return false;
  if (String(actualAttempt) === String(expectedAttempt)) return true;
  if (BigInt(actualAttempt) > BigInt(expectedAttempt)) return true;
  // A partial database PR rerun can reuse successful non-database evidence
  // from an earlier attempt. Keep the entire provenance object bound to the
  // active run and permit only an older attempt for selector/unit/UI outputs.
  return process.env.ALLOW_REUSED_DATABASE_ATTEMPT === 'true'
    && process.env.GITHUB_EVENT_NAME === 'pull_request'
    && process.env.DATABASE_REQUESTED === 'true'
    && !['database-build', 'database-pgtap'].includes(actualRest.producer_job)
    && BigInt(actualAttempt) < BigInt(expectedAttempt);
}

function partitionRowsMatch(actual, expected) {
  if (!actual || !expected || typeof actual !== 'object' || typeof expected !== 'object') return false;
  const { provenance: actualProvenance, ...actualRest } = actual;
  const { provenance: expectedProvenance, ...expectedRest } = expected;
  return isDeepStrictEqual(actualRest, expectedRest) && provenanceMatches(actualProvenance, expectedProvenance);
}

// Deterministic proof that a set of shards partitions an inventory with
// 100% coverage, zero gaps, zero overlaps, zero unexpected files and zero empty shards.
function verifyShardPartition(inventory, shards, { label = 'shard', minShards = 1, format = item => item } = {}) {
  assert(Array.isArray(inventory) && inventory.length > 0, `Empty ${label} inventory`);
  const expected = new Set(inventory);
  assert.equal(expected.size, inventory.length, `Duplicate entries in ${label} inventory`);
  assert(Array.isArray(shards) && shards.length >= minShards, `Expected at least ${minShards} ${label} shards`);

  const seen = new Map();
  const overlaps = [];
  const unexpected = [];
  for (let index = 0; index < shards.length; index++) {
    const files = shards[index];
    assert(Array.isArray(files) && files.length > 0, `Empty ${label} shard ${index + 1}/${shards.length}`);
    for (const file of files) {
      if (!expected.has(file)) {
        unexpected.push(`${format(file)} (shard ${index + 1})`);
      } else if (seen.has(file)) {
        overlaps.push(`${format(file)} (shards ${seen.get(file)} & ${index + 1})`);
      } else {
        seen.set(file, index + 1);
      }
    }
  }
  const missing = [...expected].filter(file => !seen.has(file)).map(format);
  if (unexpected.length || overlaps.length || missing.length) {
    const parts = [];
    if (unexpected.length) parts.push(`unexpected: ${unexpected.join(', ')}`);
    if (overlaps.length) parts.push(`overlapping: ${overlaps.join(', ')}`);
    if (missing.length) parts.push(`missing: ${missing.join(', ')}`);
    throw new Error(`${label} shard completeness proof failed (${parts.join('; ')})`);
  }
  return {
    total: expected.size,
    shards: shards.length,
    counts: shards.map(files => files.length),
  };
}

// Indexed by logical partition. Repeated legs assign multiple partitions to one job.
const prLayout = {
  unit: { job: 'unit', output: 'jest', legs: ['1', '1'] },
  ui: { job: 'ui', output: 'jest', legs: ['1', '2'] },
  'ui:fieldops': { job: 'ui', output: 'fieldops', legs: ['1'] },
  vitest: { job: 'ui', output: 'vitest', legs: ['1', '2'] },
};

function evidence(values) {
  assert(Array.isArray(values) && values.every(value => typeof value === 'string' && value.trim()) &&
    new Set(values).size === values.length, 'Invalid or duplicate partition identities');
  return { count: values.length, digest: createHash('sha256').update(JSON.stringify([...values].sort())).digest('hex') };
}

// Keep the step output path out of runner subprocess environments.
function takeProofOutput() {
  const output = process.env.GITHUB_OUTPUT;
  assert(output, 'Missing partition output path');
  delete process.env.GITHUB_OUTPUT;
  delete process.env.PR_PARTITION_PROOF;
  return output;
}

function partitionIdentity(context, suite, logicalShard) {
  return { provenance: context, physicalJob: context.producer_job + '/' + context.leg, suite, logicalShard };
}

function partitionPlan(context, suite, assignments, layout = prLayout[suite].legs) {
  assert.equal(assignments.length, layout.length, 'Invalid partition plan length');
  const { job: producer_job } = prLayout[suite];
  return layout.map((leg, i) => ({
    ...partitionIdentity({ ...context, producer_job, leg }, suite, (i + 1) + '/' + layout.length),
    files: assignments[i].files, ids: assignments[i].ids,
  }));
}

function terminalPartition(context, suite, logicalShard, files, ids) {
  return { ...partitionIdentity(context, suite, logicalShard), files: evidence(files), ids: evidence(ids),
    status: files.length ? 'complete' : 'empty' };
}

// The gate owns the layout. Never count successful jobs or accept a report's
// claimed physical job as proof of the output slot it arrived on.
function verifyPartitions(context, suite, layout, plan, reports) {
  assert(validRunAttempt(context?.run_attempt), 'Invalid logical partition attempt');
  if (process.env.GITHUB_RUN_ATTEMPT !== undefined) {
    assert(validRunAttempt(process.env.GITHUB_RUN_ATTEMPT) &&
      BigInt(context.run_attempt) <= BigInt(process.env.GITHUB_RUN_ATTEMPT),
    'Invalid logical partition attempt');
  }
  assert(Array.isArray(plan) && plan.length && plan.length === layout.length, 'Missing or invalid partition plan');
  const expected = partitionPlan(context, suite, plan, layout);
  assert(plan.every((row, index) => partitionRowsMatch(row, expected[index])), 'Invalid logical partition plan binding');
  const pending = new Map();
  for (const row of expected) {
    for (const value of [row.files, row.ids]) {
      assert(Number.isSafeInteger(value?.count) && value.count >= 0 && typeof value.digest === 'string' &&
        /^[a-f0-9]{64}$/.test(value.digest), 'Invalid logical partition digest');
      assert.deepEqual(Object.keys(value).sort(), ['count', 'digest'], 'Invalid logical partition schema');
    }
    if (!row.files.count) {
      assert.equal(suite, 'unit', 'Unexpected empty logical partition');
      assert.deepEqual(row.files, evidence([]), 'Invalid empty logical partition');
      assert.deepEqual(row.ids, evidence([]), 'Invalid empty logical partition IDs');
    } else {
      assert(row.ids.count >= row.files.count, 'Missing logical partition IDs');
    }
    pending.set(row.logicalShard, row);
  }
  assert.deepEqual(new Set(Object.keys(reports)), new Set(expected.map(row => row.physicalJob)), 'Wrong logical partition producers');
  for (const [job, rows] of Object.entries(reports)) {
    assert(Array.isArray(rows), 'Missing logical partition reports for ' + job);
    for (const report of rows) {
      const row = pending.get(report?.logicalShard);
      assert(row && row.physicalJob === job, 'Duplicate, misplaced or unexpected logical partition for ' + job);
      assert(partitionRowsMatch(report, { ...row, status: row.files.count ? 'complete' : 'empty' }),
        'Incomplete or mismatched logical partition ' + suite + ' ' + row.logicalShard);
      pending.delete(row.logicalShard);
    }
  }
  assert(!pending.size, 'Missing logical partition ' + suite + ' ' + [...pending.keys()].join(', '));
}

const positive = value => Number.isFinite(value) && value > 0;

// Use the whole suite's measured history, even for small worker subsets.
// Round the median plus a 50% margin up to whole seconds for new or renamed files.
function measuredDefault(seconds) {
  assert(seconds && typeof seconds === 'object' && !Array.isArray(seconds), 'Invalid shard timing map');
  const values = Object.values(seconds).filter(positive).sort((a, b) => a - b);
  assert(values.length, 'No positive measured file timings');
  const median = (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
  return Math.ceil(median * 1.5);
}

const skewLimit = 1.5;
function shardSkew(loads) {
  assert(loads.length && Array.from(loads).every(positive), 'Missing or invalid shard load');
  const mean = loads.reduce((total, load) => total + load, 0) / loads.length;
  const ratio = Math.max(...loads) / mean;
  return { ratio, ok: ratio <= skewLimit };
}

function weightedShards(inventory, seconds, count, { label = 'weighted', jobs = [] } = {}) {
  assert(Number.isSafeInteger(count) && count > 0, 'Invalid shard count');
  const fallback = measuredDefault(seconds);
  const weight = file => positive(seconds[file]) ? seconds[file] : fallback;
  const shards = Array.from({ length: count }, (_, i) => ({
    files: [], load: 0, factor: 1, ...jobs[i],
  }));
  // Stable sort preserves lexical path ties. Equal loads favor the first shard.
  for (const file of [...inventory].sort().sort((a, b) => weight(b) - weight(a))) {
    const duration = weight(file);
    // Constrained jobs compare projected utilization, including setup and the new file.
    const cost = row => row.capacity ? (row.load + duration * row.factor) / row.capacity : row.load;
    const next = shards.reduce((best, row) => cost(row) < cost(best) ? row : best);
    if (next.capacity && next.load + duration * next.factor > next.capacity) {
      throw new Error(`Cannot place ${file} with ${next.constraint}`);
    }
    next.files.push(file);
    next.load += duration * next.factor;
  }
  const files = shards.map(row => row.files);
  verifyShardPartition(inventory, files, { label, minShards: count });
  // Forecasts flag a need to rebalance. Actual runtime requires same-run observations.
  const skew = shardSkew(shards.map(row => row.load));
  if (!skew.ok) console.warn(`${label} projected shard skew ${skew.ratio}x exceeds ${skewLimit}x`);
  return files;
}

module.exports = { verifyShardPartition, measuredDefault, shardSkew, weightedShards,
  prLayout, evidence, partitionPlan, terminalPartition, verifyPartitions, provenanceMatches, takeProofOutput };
