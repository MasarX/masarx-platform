'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { validateBudgets } = require('./test-budgets.cjs');

const today = '2026-12-08';
const row = {
  test: 'tests/unit/example.test.js :: exercises one case',
  kind: 'unit',
  scope: 'case',
  issue: null,
  measured_s: 0.75,
  cap_s: 0.5,
  expires: '2027-01-07',
};
const baseline = JSON.stringify([row]);

test('permits a one-time seed and subsequent deletions or shorter expiries', () => {
  assert.equal(validateBudgets(baseline, null, today), 1);
  assert.equal(validateBudgets('[]', baseline, today), 0);
  assert.equal(validateBudgets(JSON.stringify([{ ...row, expires: today }]), baseline, today), 1);
});

test('rejects additions even if a deletion makes the total smaller', () => {
  const second = { ...row, test: 'tests/unit/example.test.js :: second case' };
  const third = { ...row, test: 'tests/unit/example.test.js :: third case' };
  assert.throws(() => validateBudgets(JSON.stringify([third]), JSON.stringify([row, second]), today), /Added budget/);
  assert.throws(() => validateBudgets(baseline, '[]', today), /Added budget/);
});

test('expires entries at the end of their UTC date and rejects expiry extensions', () => {
  assert.equal(validateBudgets(baseline, baseline, row.expires), 1);
  assert.throws(() => validateBudgets(baseline, baseline, '2027-01-08'), /Expired budget/);
  const extended = JSON.stringify([{ ...row, expires: '2027-01-08' }]);
  assert.throws(() => validateBudgets(extended, baseline, today), /expiry extended/);
  assert.throws(() => validateBudgets(extended, null, today), /exceeds 30 days/);
});

test('rejects malformed dates, duplicate identities, and edited measurements', () => {
  assert.throws(() => validateBudgets(JSON.stringify([{ ...row, expires: '2026-02-30' }]), null, today), /Invalid budget/);
  assert.throws(() => validateBudgets(JSON.stringify([row, row]), null, today), /Duplicate budget/);
  assert.throws(() => validateBudgets(JSON.stringify([{ ...row, cap_s: 0.6 }]), baseline, today), /measurements changed/);
});

test('keeps observed duration separate from configured timeout exceptions', () => {
  const runtime = { ...row, scope: 'case' };
  const configured = {
    test: 'tests/unit/example.test.js:12 :: test timeout', kind: row.kind, metric: 'timeout',
    configured_s: 15, cap_s: 10, expires: row.expires, issue: null,
  };
  const before = JSON.stringify([runtime, configured]);
  assert.equal(validateBudgets(before, null, today), 2);
  const dynamic = { ...configured, configured_s: undefined, expression: 'deadlineFromConfig' };
  assert.equal(validateBudgets(JSON.stringify([dynamic]), null, today), 1);
  assert.throws(() => validateBudgets(JSON.stringify([dynamic]), before, today), /measurements changed/);
  assert.throws(() => validateBudgets(JSON.stringify([{ ...configured, measured_s: 20 }]), null, today), /Invalid timeout/);
  assert.throws(() => validateBudgets(JSON.stringify([{ ...runtime, issue: 'private ref' }]), null, today), /Invalid budget/);
  assert.throws(() => validateBudgets(JSON.stringify([{ ...runtime, scope: 'suite' }]), null, today), /Invalid runtime/);
});
