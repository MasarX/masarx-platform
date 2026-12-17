jest.mock('../../../scripts/ci-hosted/target-policy.cjs', () => ({ targetFile: jest.fn() }));
const fs = require('node:fs');
const path = require('node:path');
const { PGTAP_SHARD_COUNT } = require('../../../scripts/ci-hosted/database-result.cjs');
const { integrationShards } = require('../../../scripts/ci-hosted/integration.cjs');
const { shardFiles } = require('../../../scripts/ci-hosted/pgtap.cjs');
const { targetFile } = require('../../../scripts/ci-hosted/target-policy.cjs');
const { weightedShards, measuredDefault, shardSkew, verifyShardPartition } = require('../../../scripts/ci-hosted/shard-completeness.cjs');
const { weightedJestShard, partitionTiaFiles } = require('../../../scripts/ci-hosted/jest.cjs');
const UiSequencer = require('../../../scripts/ci-hosted/ui-jest-sequencer.cjs');
const { seconds } = require('../../../scripts/ci-hosted/pgtap-timings.json');

test('allocates less work to the hosted serial shard and covers every SQL file once', () => {
  const inventory = fs.readdirSync(path.join(__dirname, '../../../supabase/tests/pgtap'))
    .filter(file => /\.sql$/i.test(file)).sort();
  const plan = (files, hosted) => Array.from({ length: PGTAP_SHARD_COUNT }, (_, index) =>
    shardFiles(files, `${index + 1}/${PGTAP_SHARD_COUNT}`, { hosted }));
  const fallback = measuredDefault(seconds);
  const measure = files => files.reduce((total, file) => total + (seconds[file] ?? fallback), 0);
  const hosted = plan(inventory, true);

  expect(hosted.flat().sort()).toEqual(inventory);
  expect(hosted).toEqual(plan([...inventory].reverse(), true));
  expect(measure(hosted[0])).toBeLessThan(measure(plan(inventory, false)[0]) * 0.8);
});

test('longest first uses path order for ties and the first lightest shard', () => {
  const files = ['z', 'b', 'a', 'c', 'd'];
  const weights = { z: 8, b: 5, a: 5, c: 3, d: 2 };
  const plan = weightedShards(files, weights, 2);
  expect(plan).toEqual([['z', 'c'], ['a', 'b', 'd']]);
  expect(weightedShards([...files].reverse(), weights, 2)).toEqual(plan);
  expect(verifyShardPartition(files, plan)).toEqual({ total: 5, shards: 2, counts: [2, 3] });
});

test('new, renamed and unusable weights get the measured median plus margin', () => {
  const weights = { old: 3, slow: 6, quick: 1, stale: 0, invalid: NaN };
  expect(measuredDefault(weights)).toBe(5);
  expect(measuredDefault({ a: 2, b: 6 })).toBe(6);
  for (const file of ['new', 'renamed', 'stale', 'invalid']) {
    expect(weightedShards(['slow', 'quick', file], weights, 2)).toEqual([['slow'], [file, 'quick']]);
  }
  expect(() => weightedShards(['new'], { old: 0 }, 1)).toThrow(/measured/);
});

test('integration headroom includes the measured cost of a new file', () => {
  const timing = { jobs: [{ baseSeconds: 1060, overheadSeconds: 0 }], seconds: { slow: 8, fast: 2 }, fallbackSeconds: 5 };
  // With 17 seconds available, the measured 8-second default pushes the total to 18.
  expect(() => integrationShards(['slow', 'fast', 'new'], timing)).toThrow(/15% integration shard headroom/);
});

test.each(['ui', 'unit'])('%s Jest uses target weights and preserves native sharding without a map', lane => {
  const files = ['a', 'b', 'c'].map(name => `tests/${lane}/${name}.test.js`);
  targetFile.mockReturnValue(JSON.stringify({ seconds: { [files[0]]: 2, [files[1]]: 1, [files[2]]: 3 } }));
  expect(weightedJestShard(files, '1/2', lane, 'base')).toEqual([files[2]]);
  expect(weightedJestShard(files, '2/2', lane, 'base')).toEqual(files.slice(0, 2));
  expect(targetFile).toHaveBeenCalledWith(`config/ci/jest-${lane}-timings.json`, 'base');
  expect(partitionTiaFiles(files, '1/2', lane, 'base')).toEqual([files[2]]);
  targetFile.mockReturnValue('');
  expect(weightedJestShard(files, '1/2', lane, 'base')).toBeNull();
  expect(partitionTiaFiles(files, '1/2', lane, 'base')).toEqual([files[0], files[2]]);
});

test('Ui Jest native discovery and the guarded runner agree on weighted membership', () => {
  const rootDir = process.cwd();
  const files = ['a', 'b', 'c'].map(name => `tests/ui/${name}.test.tsx`);
  const tests = files.map(file => ({ path: path.resolve(rootDir, file), context: { config: { rootDir } } }));
  const options = { shardIndex: 1, shardCount: 2 };
  const sequencer = new UiSequencer();
  targetFile.mockReturnValue(JSON.stringify({ seconds: { [files[0]]: 1, [files[1]]: 2, [files[2]]: 3 } }));
  expect(sequencer.shard(tests, options)).toEqual([tests[2]]);
  targetFile.mockReturnValue('');
  const Native = require('@jest/test-sequencer').default;
  expect(sequencer.shard(tests, options)).toEqual(new Native().shard(tests, options));
});

test('short suites pass at exactly 1.5x and fail above it', () => {
  expect(shardSkew([3, 1])).toEqual({ ratio: 1.5, ok: true });
  expect(shardSkew([4, 1])).toEqual({ ratio: 1.6, ok: false });
  expect(() => shardSkew([4, undefined])).toThrow(/load/);
});

test('partition proof rejects overlap, omission and empty shards', () => {
  const files = ['a', 'b', 'c'];
  expect(() => verifyShardPartition(files, [['a', 'b'], ['b', 'c']])).toThrow(/overlapping: b/);
  expect(() => verifyShardPartition(files, [['a'], ['c']])).toThrow(/missing: b/);
  expect(() => weightedShards(files, { a: 1 }, 4)).toThrow(/Empty .* shard/);
});
