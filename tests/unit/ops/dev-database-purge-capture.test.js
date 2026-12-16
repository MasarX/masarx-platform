'use strict';

const { rehearse } = require('./dev-database-purge-container.cjs');

const test = globalThis.test || require('node:test').test;
test('captured unowned events and webhook sender chains survive ambiguous purges', () => {
  rehearse('capturedOwnershipCases');
}, 30_000);
