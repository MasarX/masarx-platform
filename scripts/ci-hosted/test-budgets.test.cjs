'use strict';

const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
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
  test: 'tests/unit/example.test.js:12 :: test timeout',
  kind: row.kind,
  metric: 'timeout',
  configured_s: 15,
  cap_s: 10,
  expires: row.expires,
  issue: row.issue,
};

const defaultFixtureFiles = {
  'tests/unit/example.test.js': [
    '// line 1',
    '// line 2',
    'test("exercises one case", () => {});',
    'test("second case", () => {});',
    'test("third case", () => {});',
    '// line 6',
    '// line 7',
    '// line 8',
    '// line 9',
    '// line 10',
    '// line 11',
    'test("slow timeout case", () => {}, 15000);',
  ].join('\n') + '\n',
};

function withFixture(files, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'test-budgets-fixture-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('permits a one-time seed and subsequent deletions or shorter expiries', () => {
  withFixture(defaultFixtureFiles, repoRoot => {
    assert.equal(validateBudgets(baseline, null, today, { repoRoot }), 1);
    assert.equal(validateBudgets('[]', baseline, today, { repoRoot }), 0);
    assert.equal(validateBudgets(JSON.stringify([{ ...row, expires: today }]), baseline, today, { repoRoot }), 1);
  });
});

test('rejects additions even if a deletion makes the total smaller', () => {
  withFixture(defaultFixtureFiles, repoRoot => {
    const second = { ...row, test: 'tests/unit/example.test.js :: second case' };
    const third = { ...row, test: 'tests/unit/example.test.js :: third case' };
    assert.throws(
      () => validateBudgets(JSON.stringify([third]), JSON.stringify([row, second]), today, { repoRoot }),
      /Added budget/,
    );
    assert.throws(() => validateBudgets(baseline, '[]', today, { repoRoot }), /Added budget/);
  });
});

test('expires entries at the end of their UTC date and rejects expiry extensions', () => {
  withFixture(defaultFixtureFiles, repoRoot => {
    assert.equal(validateBudgets(baseline, baseline, row.expires, { repoRoot }), 1);
    assert.throws(() => validateBudgets(baseline, baseline, '2027-01-08', { repoRoot }), /Expired budget/);
    const extended = JSON.stringify([{ ...row, expires: '2027-01-08' }]);
    assert.throws(() => validateBudgets(extended, baseline, today, { repoRoot }), /expiry extended/);
    assert.throws(() => validateBudgets(extended, null, today, { repoRoot }), /exceeds 30 days/);
  });
});

test('rejects malformed dates, duplicate identities, and edited measurements', () => {
  withFixture(defaultFixtureFiles, repoRoot => {
    assert.throws(() => validateBudgets(JSON.stringify([{ ...row, expires: '2026-02-30' }]), null, today, { repoRoot }), /Invalid budget/);
    assert.throws(() => validateBudgets(JSON.stringify([row, row]), null, today, { repoRoot }), /Duplicate budget/);
    assert.throws(() => validateBudgets(JSON.stringify([{ ...row, cap_s: 0.6 }]), baseline, today, { repoRoot }), /measurements changed/);
  });
});

test('keeps observed duration separate from configured timeout exceptions', () => {
  withFixture(defaultFixtureFiles, repoRoot => {
    const before = JSON.stringify([row, timeoutRow]);
    assert.equal(validateBudgets(before, null, today, { repoRoot }), 2);
    const dynamic = { ...timeoutRow, configured_s: undefined, expression: 'deadlineFromConfig' };
    assert.equal(validateBudgets(JSON.stringify([dynamic]), null, today, { repoRoot }), 1);
    assert.throws(() => validateBudgets(JSON.stringify([dynamic]), before, today, { repoRoot }), /measurements changed/);
    assert.throws(() => validateBudgets(JSON.stringify([{ ...timeoutRow, measured_s: 20 }]), null, today, { repoRoot }), /Invalid timeout/);
    assert.throws(() => validateBudgets(JSON.stringify([{ ...row, issue: 'private ref' }]), null, today, { repoRoot }), /Invalid budget/);
    assert.throws(() => validateBudgets(JSON.stringify([{ ...row, scope: 'suite' }]), null, today, { repoRoot }), /Invalid runtime/);
  });
});

for (const [metric, example] of [['runtime', row], ['timeout', timeoutRow]]) {
  test(`requires a Bug issue number for each ${metric} entry`, () => {
    withFixture(defaultFixtureFiles, repoRoot => {
      for (const issue of [null, undefined, 0, -1, 1.5, '123', Number.MAX_SAFE_INTEGER + 1]) {
        const source = JSON.stringify([{ ...example, issue }]);
        assert.throws(() => validateBudgets(source, null, today, { repoRoot }), /Invalid budget issue at entry 1/);
      }
    });
  });
}

test('rejects stale timeout line numbers, commented settings, and calls without timeout arguments', () => {
  withFixture({
    'tests/unit/stale.test.js': [
      '// test.setTimeout(30_000)',
      'test("no timeout arg", () => {});',
      '',
      'test("with timeout", () => {}, 20_000);',
      'test.setTimeout(30_000);',
      'jest.setTimeout(30_000);',
    ].join('\n') + '\n',
  }, repoRoot => {
    const baseEntry = { kind: 'unit', metric: 'timeout', configured_s: 20, cap_s: 10, expires: row.expires, issue: 123 };
    assert.throws(
      () => validateBudgets(JSON.stringify([{ ...baseEntry, test: 'tests/unit/stale.test.js:1 :: test.setTimeout' }]), null, today, { repoRoot }),
      /timeout setting "test\.setTimeout" not found at tests\/unit\/stale\.test\.js:1/,
    );
    assert.throws(
      () => validateBudgets(JSON.stringify([{ ...baseEntry, test: 'tests/unit/stale.test.js:2 :: test timeout' }]), null, today, { repoRoot }),
      /timeout setting "test timeout" not found at tests\/unit\/stale\.test\.js:2/,
    );
    assert.throws(
      () => validateBudgets(JSON.stringify([{ ...baseEntry, test: 'tests/unit/stale.test.js:3 :: test timeout' }]), null, today, { repoRoot }),
      /timeout setting "test timeout" not found at tests\/unit\/stale\.test\.js:3/,
    );
    assert.throws(
      () => validateBudgets(JSON.stringify([{ ...baseEntry, test: 'tests/unit/stale.test.js:99 :: test timeout' }]), null, today, { repoRoot }),
      /timeout setting "test timeout" not found at tests\/unit\/stale\.test\.js:99/,
    );
    assert.throws(
      () => validateBudgets(JSON.stringify([{ ...baseEntry, test: 'tests/unit/stale.test.js:4 :: test.setTimeout' }]), null, today, { repoRoot }),
      /timeout setting "test\.setTimeout" not found at tests\/unit\/stale\.test\.js:4/,
    );
    assert.throws(
      () => validateBudgets(JSON.stringify([{ ...baseEntry, test: 'tests/unit/stale.test.js:5 :: jest.setTimeout' }]), null, today, { repoRoot }),
      /timeout setting "jest\.setTimeout" not found at tests\/unit\/stale\.test\.js:5/,
    );
    assert.equal(
      validateBudgets(JSON.stringify([
        { ...baseEntry, test: 'tests/unit/stale.test.js:4 :: test timeout' },
        { ...baseEntry, test: 'tests/unit/stale.test.js:5 :: test.setTimeout' },
        { ...baseEntry, test: 'tests/unit/stale.test.js:6 :: jest.setTimeout' },
      ]), null, today, { repoRoot }),
      3,
    );
  });
});

test('rejects deleted files in runtime, timeout, and pgTAP rows', () => {
  withFixture({}, repoRoot => {
    assert.throws(() => validateBudgets(baseline, null, today, { repoRoot }), /Budget target file not found/);
    assert.throws(() => validateBudgets(JSON.stringify([timeoutRow]), null, today, { repoRoot }), /Budget target file not found/);
    const pgtapRow = {
      test: 'supabase/tests/pgtap/999_deleted.sql',
      kind: 'pgtap',
      scope: 'file',
      measured_s: 8,
      cap_s: 5,
      expires: row.expires,
      issue: 2358,
    };
    assert.throws(() => validateBudgets(JSON.stringify([pgtapRow]), null, today, { repoRoot }), /Budget target file not found/);
  });
});

test('rejects moved or missing runtime case names', () => {
  withFixture({
    'tests/unit/a.test.js': 'describe("suite", () => {\n  test("remaining case", () => {});\n});\n',
    'tests/unit/b.test.js': 'describe("suite", () => {\n  test("moved case", () => {});\n});\n',
  }, repoRoot => {
    const stale = { ...row, test: 'tests/unit/a.test.js :: suite moved case' };
    assert.throws(() => validateBudgets(JSON.stringify([stale]), null, today, { repoRoot }), /Unresolved runtime test case/);
    const valid = { ...row, test: 'tests/unit/b.test.js :: suite moved case' };
    assert.equal(validateBudgets(JSON.stringify([valid]), null, today, { repoRoot }), 1);
  });
});

test('allows 1-to-1 identity-only moves on line shifts and file splits when fields stay unchanged or tighter', () => {
  withFixture({
    'tests/unit/example.test.js': [
      '// inserted line 1',
      '// inserted line 2',
      'test("other case", () => {});',
      '// line 4',
      '// line 5',
      '// line 6',
      '// line 7',
      '// line 8',
      '// line 9',
      '// line 10',
      '// line 11',
      '// line 12 no longer holds timeout',
      '// line 13',
      '// line 14',
      'test("slow timeout case", () => {}, 12000);',
    ].join('\n') + '\n',
    'tests/unit/split.test.js': 'test("exercises one case", () => {});\n',
  }, repoRoot => {
    const shiftedTimeout = { ...timeoutRow, test: 'tests/unit/example.test.js:15 :: test timeout', configured_s: 12, expires: '2026-12-20' };
    const movedCase = { ...row, test: 'tests/unit/split.test.js :: exercises one case', measured_s: 0.65, expires: '2026-12-20' };
    assert.equal(
      validateBudgets(JSON.stringify([movedCase, shiftedTimeout]), JSON.stringify([row, timeoutRow]), today, { repoRoot }),
      2,
    );
  });
});

test('rejects moves that loosen expiry or limits, split 1-to-many, or leave the old target in place', () => {
  withFixture({
    'tests/unit/example.test.js': [
      'test("other case", () => {});',
      'test("first moved timeout", () => {}, 15000);',
      'test("second moved timeout", () => {}, 15000);',
    ].join('\n') + '\n',
    'tests/unit/split.test.js': 'test("exercises one case", () => {});\n',
    'tests/unit/split2.test.js': 'test("exercises one case", () => {});\n',
  }, repoRoot => {
    // Loosened expiry on move
    const looserExpiry = { ...row, test: 'tests/unit/split.test.js :: exercises one case', expires: '2027-01-08' };
    assert.throws(() => validateBudgets(JSON.stringify([looserExpiry]), baseline, today, { repoRoot }), /expiry extended/);

    // Loosened measured_s on move
    const looserMeasured = { ...row, test: 'tests/unit/split.test.js :: exercises one case', measured_s: 0.9 };
    assert.throws(() => validateBudgets(JSON.stringify([looserMeasured]), baseline, today, { repoRoot }), /measurements changed/);

    // Loosened configured_s on timeout move
    const looserTimeout = { ...timeoutRow, test: 'tests/unit/example.test.js:2 :: test timeout', configured_s: 20 };
    assert.throws(() => validateBudgets(JSON.stringify([looserTimeout]), JSON.stringify([timeoutRow]), today, { repoRoot }), /measurements changed/);

    // 1-to-many split on runtime case
    const splitA = { ...row, test: 'tests/unit/split.test.js :: exercises one case' };
    const splitB = { ...row, test: 'tests/unit/split2.test.js :: exercises one case' };
    assert.throws(() => validateBudgets(JSON.stringify([splitA, splitB]), baseline, today, { repoRoot }), /Added budget/);

    // 1-to-many split on timeout row
    const tA = { ...timeoutRow, test: 'tests/unit/example.test.js:2 :: test timeout' };
    const tB = { ...timeoutRow, test: 'tests/unit/example.test.js:3 :: test timeout' };
    assert.throws(() => validateBudgets(JSON.stringify([tA, tB]), JSON.stringify([timeoutRow]), today, { repoRoot }), /Added budget/);
  });

  // Old literal target still present in original file -> cannot launder a new row as a move
  withFixture({
    'tests/unit/example.test.js': 'test("exercises one case", () => {});\n',
    'tests/unit/split.test.js': 'test("exercises one case", () => {});\n',
  }, repoRoot => {
    const duplicated = { ...row, test: 'tests/unit/split.test.js :: exercises one case' };
    assert.throws(() => validateBudgets(JSON.stringify([duplicated]), baseline, today, { repoRoot }), /Added budget/);
  });
});

test('allows 1-to-1 same-file runtime case renames only when the old case is gone and limits stay unchanged or tighter', () => {
  withFixture({
    'tests/unit/example.test.js': [
      'test("renamed case", () => {});',
      'test("second renamed case", () => {});',
    ].join('\n') + '\n',
    'tests/unit/split.test.js': 'test("renamed elsewhere", () => {});\n',
  }, repoRoot => {
    const renamed = { ...row, test: 'tests/unit/example.test.js :: renamed case' };
    assert.equal(validateBudgets(JSON.stringify([renamed]), baseline, today, { repoRoot }), 1);

    const tighterRenamed = { ...renamed, measured_s: 0.65, expires: '2026-12-20' };
    assert.equal(validateBudgets(JSON.stringify([tighterRenamed]), baseline, today, { repoRoot }), 1);

    // 1-to-many same-file split -> rejected
    const secondRenamed = { ...row, test: 'tests/unit/example.test.js :: second renamed case' };
    assert.throws(() => validateBudgets(JSON.stringify([renamed, secondRenamed]), baseline, today, { repoRoot }), /Added budget/);

    // Loosened expiry or measured_s on same-file rename -> rejected
    assert.throws(
      () => validateBudgets(JSON.stringify([{ ...renamed, expires: '2027-01-08' }]), baseline, today, { repoRoot }),
      /expiry extended/,
    );
    assert.throws(
      () => validateBudgets(JSON.stringify([{ ...renamed, measured_s: 0.9 }]), baseline, today, { repoRoot }),
      /measurements changed/,
    );

    // Simultaneous cross-file move AND case rename -> rejected
    const movedAndRenamed = { ...row, test: 'tests/unit/split.test.js :: renamed elsewhere' };
    assert.throws(() => validateBudgets(JSON.stringify([movedAndRenamed]), baseline, today, { repoRoot }), /Added budget/);
  });

  // Old case still exists in the same file -> rejected
  withFixture({
    'tests/unit/example.test.js': [
      'test("exercises one case", () => {});',
      'test("renamed case", () => {});',
    ].join('\n') + '\n',
  }, repoRoot => {
    const renamed = { ...row, test: 'tests/unit/example.test.js :: renamed case' };
    assert.throws(() => validateBudgets(JSON.stringify([renamed]), baseline, today, { repoRoot }), /Added budget/);
  });

  // Untouched parameterized test.each or template-literal registration in the same file -> rejected
  withFixture({
    'tests/unit/param.test.js': [
      'test.each(["alpha", "beta"])("%s stays registered", () => {});',
      'for (const label of ["one", "two"]) { test(`template ${label} case`, () => {}); }',
      'test("unrelated new slow case", () => {});',
    ].join('\n') + '\n',
  }, repoRoot => {
    const eachBaseRow = { ...row, test: 'tests/unit/param.test.js :: alpha stays registered' };
    const templateBaseRow = { ...row, test: 'tests/unit/param.test.js :: template one case' };
    const reassigned = { ...row, test: 'tests/unit/param.test.js :: unrelated new slow case' };

    assert.throws(
      () => validateBudgets(JSON.stringify([reassigned]), JSON.stringify([eachBaseRow]), today, { repoRoot }),
      /Added budget/,
    );
    assert.throws(
      () => validateBudgets(JSON.stringify([reassigned]), JSON.stringify([templateBaseRow]), today, { repoRoot }),
      /Added budget/,
    );
    // Loosened attempt against untouched parameterized case must also report Added budget, not loosened move.
    assert.throws(
      () => validateBudgets(JSON.stringify([{ ...reassigned, measured_s: 0.9 }]), JSON.stringify([eachBaseRow]), today, { repoRoot }),
      /Added budget/,
    );
  });
});

test('rejects moves that change expression, issue, cap_s, setting name, or kind', () => {
  withFixture({
    'tests/unit/example.test.js': [
      '// old line 12 target removed',
      'test("moved timeout", () => {}, 15000);',
      'jest.setTimeout(Number(process.env.TIMEOUT || 90000));',
    ].join('\n') + '\n',
    'tests/unit/split.test.js': 'test("exercises one case", () => {});\n',
  }, repoRoot => {
    const exprBaseRow = {
      test: 'tests/unit/example.test.js:12 :: jest.setTimeout',
      kind: 'integration',
      metric: 'timeout',
      expression: 'Number(process.env.TIMEOUT || 90000)',
      cap_s: 60,
      expires: row.expires,
      issue: 123,
    };
    const exprBase = JSON.stringify([exprBaseRow]);

    // Valid expression move (baseline control)
    const validExprMove = { ...exprBaseRow, test: 'tests/unit/example.test.js:3 :: jest.setTimeout' };
    assert.equal(validateBudgets(JSON.stringify([validExprMove]), exprBase, today, { repoRoot }), 1);

    // Changing expression on move -> rejected by canIdentityMove
    const changedExpr = { ...validExprMove, expression: 'Number(process.env.TIMEOUT || 180000)' };
    assert.throws(() => validateBudgets(JSON.stringify([changedExpr]), exprBase, today, { repoRoot }), /measurements changed/);

    // Changing cap_s on move -> rejected by canIdentityMove
    const changedCap = { ...validExprMove, cap_s: 90 };
    assert.throws(() => validateBudgets(JSON.stringify([changedCap]), exprBase, today, { repoRoot }), /measurements changed/);

    // Changing issue on move -> rejected by canIdentityMove
    const changedIssue = { ...validExprMove, issue: 456 };
    assert.throws(() => validateBudgets(JSON.stringify([changedIssue]), exprBase, today, { repoRoot }), /Added budget/);

    // Changing timeout setting name on move -> rejected by sameMoveTarget
    const changedSetting = { ...timeoutRow, test: 'tests/unit/example.test.js:3 :: jest.setTimeout' };
    assert.throws(() => validateBudgets(JSON.stringify([changedSetting]), JSON.stringify([timeoutRow]), today, { repoRoot }), /Added budget/);

    // Changing kind on timeout move -> rejected by sameMoveTarget
    const changedTimeoutKind = { ...timeoutRow, test: 'tests/unit/example.test.js:2 :: test timeout', kind: 'component' };
    assert.throws(() => validateBudgets(JSON.stringify([changedTimeoutKind]), JSON.stringify([timeoutRow]), today, { repoRoot }), /Added budget/);

    // Changing kind on runtime move -> rejected by sameMoveTarget
    const changedRuntimeKind = { ...row, test: 'tests/unit/split.test.js :: exercises one case', kind: 'component' };
    assert.throws(() => validateBudgets(JSON.stringify([changedRuntimeKind]), baseline, today, { repoRoot }), /Added budget/);
  });
});

test('the live repository seed resolves completely against the checked-out tree', () => {
  const seed = readFileSync('.github/test-budgets.json', 'utf8');
  const rows = JSON.parse(seed);
  assert.equal(validateBudgets(seed, null, '2026-12-17'), rows.length);

  const ids = new Set(rows.map(entry => entry.test));
  assert.equal(ids.has('tests/e2e/fieldops-e2e-detox/jest.detox.config.js:19 :: testTimeout'), true);
  assert.equal(ids.has('config/tooling/jest.config.js:14 :: testTimeout'), true);
  assert.equal(ids.has('config/tooling/jest.bootstrap.js:9 :: jest.setTimeout'), true);
  assert.equal(
    rows.some(entry => entry.test.startsWith('tests/unit/fieldops/mobile-v2-scan-policy-guard.test.tsx')),
    false,
  );
  assert.equal(
    rows.some(entry => entry.test.startsWith('tests/unit/fieldops/mobile-v2-scan-policy-guard.ar.test.tsx :: ')),
    true,
  );
  assert.equal(
    rows.some(entry => entry.test.startsWith('tests/unit/fieldops/mobile-v2-scan-policy-guard.en.test.tsx :: ')),
    true,
  );
  assert.equal(
    rows.some(entry => entry.test.startsWith('tests/unit/fieldops/mobile-v2-scan-policy-recovery.test.tsx :: ')),
    true,
  );
});
