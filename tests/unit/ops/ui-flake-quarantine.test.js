const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  MAX_EXPIRY_DAYS,
  MAX_QUARANTINE_ENTRIES,
  loadUiFlakeQuarantine,
  normalizeEntry,
} = require('../../../scripts/ops/ci/ui-flake-quarantine');

const REPO_ROOT = path.resolve(__dirname, '../../..');

function makeEntry(overrides = {}) {
  return {
    spec_pattern: 'tests/e2e/sample.spec.ts',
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
      makeEntry({ spec_pattern: `tests/e2e/flake-${index}.spec.ts` }),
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
