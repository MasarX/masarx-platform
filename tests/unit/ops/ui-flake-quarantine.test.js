const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  MAX_EXPIRY_DAYS,
  MAX_QUARANTINE_ENTRIES,
  evaluateQuarantinedExecution,
  loadUiFlakeQuarantine,
  normalizeEntry,
} = require('../../../scripts/ops/ci/ui-flake-quarantine');

const REPO_ROOT = path.resolve(__dirname, '../../..');

function makeEntry(overrides = {}) {
  return {
    spec_pattern: 'tests/e2e/sample.spec.ts',
    test_id: 'console:sample:timing',
    category: 'ui',
    flake_proof: { passed_sha: 'a'.repeat(40), failed_sha: 'a'.repeat(40) },
    owner: 'MasarX QA',
    reason: 'Flaky selector timing',
    bug: '#9999',
    added_at: '2026-12-01',
    burn_down_by: '2026-12-15',
    ...overrides,
  };
}

function writeManifest(entries) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-quarantine-'));
  const configPath = path.join(repoRoot, 'config', 'ci');
  fs.mkdirSync(configPath, { recursive: true });
  fs.writeFileSync(
    path.join(configPath, 'ui-flake-quarantine.json'),
    JSON.stringify({ version: '2026-03-19', entries }, null, 2),
  );
  return repoRoot;
}

describe('ui-flake-quarantine', () => {
  test('normalizeEntry requires owner, reason, bug, added_at, burn_down_by, and spec pattern', () => {
    const normalized = normalizeEntry({}, 0, { now: new Date('2026-12-10T00:00:00Z') });
    expect(normalized.valid).toBe(false);
    expect(normalized.errors).toEqual(expect.arrayContaining([
      'entries[0].spec_pattern is required.',
      'entries[0].owner is required.',
      'entries[0].reason is required.',
      'entries[0].bug is required.',
      'entries[0].added_at is required.',
      'entries[0].burn_down_by is required.',
    ]));
  });

  test('loadUiFlakeQuarantine loads an empty-but-valid manifest', () => {
    const repoRoot = writeManifest([]);
    try {
      const report = loadUiFlakeQuarantine(repoRoot, undefined, { now: new Date('2026-12-10T00:00:00Z') });
      expect(report.valid).toBe(true);
      expect(report.entries).toEqual([]);
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('committed config/ci/ui-flake-quarantine.json passes validation', () => {
    const report = loadUiFlakeQuarantine(REPO_ROOT);
    expect(report.valid).toBe(true);
    expect(report.errors).toEqual([]);
  });

  test('accepts a valid entry within the 14-day expiry window with a Bug link', () => {
    const repoRoot = writeManifest([makeEntry()]);
    try {
      const report = loadUiFlakeQuarantine(repoRoot, undefined, { now: new Date('2026-12-14T12:00:00Z') });
      expect(report.valid).toBe(true);
      expect(report.entries).toHaveLength(1);
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('rejects manifests exceeding the 10-entry cap', () => {
    const entries = Array.from({ length: MAX_QUARANTINE_ENTRIES + 1 }, (_, index) =>
      makeEntry({ test_id: `flake-${index}`, spec_pattern: `tests/e2e/flake-${index}.spec.ts` }),
    );
    const repoRoot = writeManifest(entries);
    try {
      const report = loadUiFlakeQuarantine(repoRoot, undefined, { now: new Date('2026-12-10T00:00:00Z') });
      expect(report.valid).toBe(false);
      expect(report.errors).toEqual(expect.arrayContaining([
        expect.stringContaining(`maximum allowed is ${MAX_QUARANTINE_ENTRIES}`),
      ]));
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('rejects entries with invalid Bug reference, >14-day expiry window, or past expiry', () => {
    const repoRoot = writeManifest([
      makeEntry({ bug: 'not-a-bug' }),
      makeEntry({ added_at: '2026-12-01', burn_down_by: '2026-12-20' }),
      makeEntry({ added_at: '2026-11-20', burn_down_by: '2026-12-01' }),
    ]);
    try {
      const report = loadUiFlakeQuarantine(repoRoot, undefined, { now: new Date('2026-12-10T00:00:00Z') });
      expect(report.valid).toBe(false);
      expect(report.errors).toEqual(expect.arrayContaining([
        'entries[0].bug must reference a GitHub issue (#123 or full issue URL).',
        `entries[1].burn_down_by exceeds ${MAX_EXPIRY_DAYS}-day maximum expiry from added_at.`,
        'entries[2] expired after 2026-12-01 (UTC).',
      ]));
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe('quarantined execution', () => {
  const now = '2026-12-15T23:59:59.999Z';
  const entry = makeEntry();
  const result = { test_id: entry.test_id, file: entry.spec_pattern, status: 'failed' };
  const evaluate = (results, overrides = {}) =>
    evaluateQuarantinedExecution([makeEntry(overrides)], results, { now });

  test.each(['failed', 'passed'])('reports a proven flake as %s without blocking', status => {
    expect(evaluate([{ ...result, status }])).toEqual({
      blocking: false, errors: [],
      report: [{
        test_id: entry.test_id, file: entry.spec_pattern, status, bug: entry.bug, owner: entry.owner,
        expires: entry.burn_down_by, removal_candidate: status === 'passed',
      }],
    });
  });

  test('accepts a linked CI run and blocks a different failure in the same spec', () => {
    const proof = { flake_proof: 'https://github.com/example/project/actions/runs/123' };
    expect(evaluate([result], proof).blocking).toBe(false);
    const decision = evaluate([result, { ...result, test_id: 'other' }], proof);
    expect(decision.blocking).toBe(true);
    expect(decision.errors).toEqual(['Unquarantined failure: other']);
    expect(decision.report).toHaveLength(1);
  });

  test.each([
    'security', 'AUTH', 'authorization', 'authentication', 'rls', 'migration', 'migrations', 'privacy',
    'billing', 'release_gate', 'critical-path', 'concurrency', 'safety-rule', 'ui-security', '', null,
  ])('blocks protected or missing category %p', category => {
    expect(evaluate([result], { category })).toMatchObject({
      blocking: true, report: [], errors: [expect.stringContaining('category')],
    });
  });

  test.each([
    ['undefined', undefined],
    ['empty string', ''],
    ['whitespace string', '   '],
    ['plain text', 'sometimes fails'],
    ['issue link instead of run', 'https://github.com/example/project/issues/123'],
    ['missing failed_sha', { passed_sha: 'a'.repeat(40) }],
    ['mismatched shas', { passed_sha: 'a'.repeat(40), failed_sha: 'b'.repeat(40) }],
    ['non-hex shas', { passed_sha: 'fake', failed_sha: 'fake' }],
  ])('blocks invalid proof (%s)', (_label, flake_proof) => {
    expect(evaluate([result], { flake_proof })).toMatchObject({
      blocking: true, report: [], errors: [expect.stringContaining('flake_proof')],
    });
  });

  test.each([
    ['empty results', [], 'Missing execution'],
    ['wrong file', [{ ...result, file: 'other.spec.ts' }], 'Wrong file'],
    ['duplicate result', [result, result], 'duplicate'],
    ['skipped status', [{ ...result, status: 'skipped' }], 'Missing execution'],
    ['cancelled status', [{ ...result, status: 'cancelled' }], 'Missing execution'],
    ['null results', null, 'array'],
  ])('fails closed for missing or ambiguous results (%s)', (_label, results, error) => {
    expect(evaluate(results)).toMatchObject({
      blocking: true, errors: expect.arrayContaining([expect.stringContaining(error)]),
    });
  });

  test('enforces expiry, activation, unique IDs and the cap at evaluation time', () => {
    const check = (entries, time = now) => evaluateQuarantinedExecution(entries, [result], { now: time });
    expect(check([entry], '2026-12-16T00:00:00Z').errors).toEqual([expect.stringContaining('expired')]);
    expect(check([entry], '2026-11-30T23:59:59Z').blocking).toBe(true);
    expect(check([entry, entry]).blocking).toBe(true);
    expect(check(Array.from({ length: 11 }, (_, i) => makeEntry({ test_id: String(i) }))).errors)
      .toEqual([expect.stringContaining('maximum allowed')]);
    expect(check([]).blocking).toBe(true);
    expect(evaluateQuarantinedExecution([], [{ ...result, status: 'passed' }], { now }).blocking).toBe(false);
  });
});
