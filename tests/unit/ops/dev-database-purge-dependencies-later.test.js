'use strict';

const { rehearse, cutoff } = require('./dev-database-purge-container.cjs');
const epoch = cutoff + 20;

const test = globalThis.test || require('node:test').test;
test(`captured dependencies and resolver ancestry survive a cross-partition rewrite at ${epoch}`, () => {
  rehearse('dependentHistory', epoch);
}, 30_000);
