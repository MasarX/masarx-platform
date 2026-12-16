'use strict';

const { rehearse } = require('./dev-database-purge-container.cjs');

const test = globalThis.test || require('node:test').test;
test('the DEV purge rehearses previews, rollback, fixture evidence and receipts on isolated PostgreSQL', () => {
  rehearse('executeCases');
}, 30_000);
