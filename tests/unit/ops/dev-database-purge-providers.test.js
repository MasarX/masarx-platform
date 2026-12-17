'use strict';

const { rehearse } = require('./dev-database-purge-container.cjs');

const test = globalThis.test || require('node:test').test;
test('overlapping usage and cleanup retain provider evidence until the next cutoff', () => {
  rehearse('providerHistory');
  // Shares this test's timeout budget (#2355): a scope refusal names each bounded input past its limit.
  rehearse('scopeLimits');
}, 30_000);
