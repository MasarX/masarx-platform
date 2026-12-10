'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { validateBudgets } = require('./test-budgets.cjs');

const today = '2026-12-08';
const row = {
  test: 'tests/unit/example.test.js :: exercises one case',
  kind: 'unit',
  scope: 'case',
  issue: 123,
  measured_s: 0.75,
  cap_s: 0.5,
  expires: '2027-01-07',
};
const baseline = JSON.stringify([row]);
const timeoutRow = {
  test: 'tests/unit/example.test.js:12 :: test timeout', kind: row.kind, metric: 'timeout',
  configured_s: 15, cap_s: 10, expires: row.expires, issue: row.issue,
};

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
  const before = JSON.stringify([row, timeoutRow]);
  assert.equal(validateBudgets(before, null, today), 2);
  const dynamic = { ...timeoutRow, configured_s: undefined, expression: 'deadlineFromConfig' };
  assert.equal(validateBudgets(JSON.stringify([dynamic]), null, today), 1);
  assert.throws(() => validateBudgets(JSON.stringify([dynamic]), before, today), /measurements changed/);
  assert.throws(() => validateBudgets(JSON.stringify([{ ...timeoutRow, measured_s: 20 }]), null, today), /Invalid timeout/);
  assert.throws(() => validateBudgets(JSON.stringify([{ ...row, issue: 'private ref' }]), null, today), /Invalid budget/);
  assert.throws(() => validateBudgets(JSON.stringify([{ ...row, scope: 'suite' }]), null, today), /Invalid runtime/);
});

for (const [metric, example] of [['runtime', row], ['timeout', timeoutRow]]) {
  test(`requires a Bug issue number for each ${metric} entry`, () => {
    for (const issue of [null, undefined, 0, -1, 1.5, '123', Number.MAX_SAFE_INTEGER + 1]) {
      const source = JSON.stringify([{ ...example, issue }]);
      assert.throws(() => validateBudgets(source, null, today), /Invalid budget issue at entry 1/);
    }
  });
}

test('the seed excludes budgets cleared by the runner policy', () => {
  const rows = JSON.parse(readFileSync('.github/test-budgets.json', 'utf8'));
  const domainEvents = 'tests/integration/domain-events.test.js';
  const removed = [
    domainEvents,
    'tests/e2e/fieldops-e2e-detox/jest.detox.config.js',
  ];
  const stale = rows.filter(entry => entry.metric === 'timeout'
    ? removed.some(file => entry.test.startsWith(`${file}:`))
    : entry.test.startsWith(`${domainEvents} :: `));
  assert.deepEqual(stale.map(entry => entry.test), []);
});
