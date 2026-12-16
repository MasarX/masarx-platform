'use strict';

const { rehearse } = require('./dev-database-purge-container.cjs');

const test = globalThis.test || require('node:test').test;
test('overlapping usage and cleanup retain provider evidence until the next cutoff', () => {
  rehearse('providerHistory');
}, 30_000);
