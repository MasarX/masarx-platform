'use strict';

const { rehearse, cutoff } = require('./dev-database-purge-container.cjs');
const epoch = cutoff + 20;

const test = globalThis.test || require('node:test').test;
test(`each admitted or refused phase reaches the workflow summary at ${epoch}`, () => {
  rehearse('phaseHistory', epoch);
}, 30_000);
