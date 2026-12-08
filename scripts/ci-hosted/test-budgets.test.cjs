'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { validateBudgets } = require('./test-budgets.cjs');

const today = '2026-12-08';
const row = {
  test: 'tests/unit/example.test.js :: exercises one case',
  kind: 'unit',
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
