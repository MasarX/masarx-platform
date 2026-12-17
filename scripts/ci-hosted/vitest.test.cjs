'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { nativeCases } = require('./vitest-discovery.cjs');
const { reconcile } = require('./vitest.cjs');

function cases(names, collecting = false) {
  const tests = names.map(fullName => ({
    fullName, options: { mode: 'run' }, result: () => ({ state: collecting ? 'pending' : 'passed' }),
  }));
  return nativeCases([{ moduleId: 'screen.test.ts', project: { name: 'console' }, errors: () => [],
    children: { allSuites: () => [], allTests: () => tests } }], collecting);
}

const plan = cases(['A', 'B'], true);
const shard = '1/2';
const complete = { cases: cases(['B', 'A']), shard, reason: 'passed', unhandledErrors: 0 };
const check = (changes, code = 0) => reconcile(plan, { ...complete, ...changes }, shard, code);

test('Vitest accepts exactly the collected IDs in either order', () => {
  assert.equal(check({}).total, 2);
});

test('Vitest rejects dropped, substituted, repeated, extra or misplaced IDs', () => {
  for (const names of [['A'], ['A', 'C'], ['A', 'A'], ['A', 'B', 'C'], []]) {
    assert.throws(() => check({ cases: cases(names) }), /missing|overlapping|unexpected|Empty/);
  }
  for (const key of ['project', 'file', 'leg']) {
    assert.throws(() => check({ cases: cases(['A', 'B']).map(row => ({ ...row, [key]: 'other' })) }), /unexpected/);
  }
  assert.throws(() => check({ shard: '2/2' }), /Wrong Vitest shard/);
});

test('Vitest rejects skips, unfinished tests and failures even with a green summary', () => {
  for (const status of ['skipped', 'pending', 'todo', 'running', undefined, 'failed']) {
    const [a, b] = cases(['A', 'B']);
    assert.throws(() => check({ cases: [a, { ...b, status }] }), /Unexecuted|Failed Vitest case/);
  }
});

test('Vitest requires clean completion and a successful exit', () => {
  for (const reason of ['interrupted', 'failed', undefined]) assert.throws(() => check({ reason }), /Interrupted/);
  assert.throws(() => check({ unhandledErrors: 1 }), /Unhandled/);
  for (const code of [1, 2, null]) assert.throws(() => check({}, code), /process failed/);
});
