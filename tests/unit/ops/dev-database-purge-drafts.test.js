'use strict';

const { rehearse } = require('./dev-database-purge-container.cjs');

const test = globalThis.test || require('node:test').test;
test('typed tenant history requires matching owners in both images before and under lock', () => {
  rehearse('typedTenantHistory');
}, 30_000);
