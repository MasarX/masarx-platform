'use strict';

const { rehearse, cutoff } = require('./dev-database-purge-container.cjs');
const epoch = cutoff + 20;

const test = globalThis.test || require('node:test').test;
test(`all ownership contracts survive missing evidence or registry drift at ${epoch}`, () => {
  rehearse('contractHistory', epoch);
}, 30_000);
