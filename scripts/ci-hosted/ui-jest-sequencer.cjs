'use strict';
const path = require('node:path');
const Sequencer = require('@jest/test-sequencer').default;
const { weightedJestShard } = require('./jest.cjs');

// The coverage inventory uses Jest --listTests --shard independently of the gate.
module.exports = class UiSequencer extends Sequencer {
  shard(tests, options) {
    const files = tests.map(test => path.relative(test.context.config.rootDir, test.path).split(path.sep).join('/'));
    const selected = weightedJestShard(files, `${options.shardIndex}/${options.shardCount}`, 'ui');
    if (!selected) return super.shard(tests, options);
    const own = new Set(selected);
    return tests.filter((_, index) => own.has(files[index]));
  }
};
