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

module.exports = { verifyShardPartition };
