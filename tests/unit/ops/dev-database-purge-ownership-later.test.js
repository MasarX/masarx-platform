'use strict';

const { rehearse, cutoff } = require('./dev-database-purge-container.cjs');
const epoch = cutoff + 20;

const test = globalThis.test || require('node:test').test;
test(`historical ownership, physical keys and canonical ancestry are proven at ${epoch}`, () => {
  rehearse('historicalOwnership', epoch);
}, 30_000);
