'use strict';
const assert = require('node:assert/strict');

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

module.exports = { verifyShardPartition, measuredDefault, shardSkew, weightedShards };
