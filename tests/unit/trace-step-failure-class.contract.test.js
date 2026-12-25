const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function parseMigrationLookupRows(sql) {
  const rows = new Map();
  const rowPattern =
    /\(\s*'([a-z_]+)'\s*,\s*'[^']+'\s*,\s*'[a-z]+'\s*,\s*\d+\s*,\s*(?:true|false)\s*,\s*'\{"http_status":(\d+)\}'::jsonb\s*\)/g;
  for (const match of sql.matchAll(rowPattern)) {
    rows.set(match[1], Number(match[2]));
  }
  return rows;
}

function parseSeedLookupRows(source) {
  const blockMatch = source.match(/trace_step_failure_class:\s*\[([\s\S]*?)\]/);
  if (!blockMatch) return new Map();
  const rows = new Map();
  const rowPattern =
    /value:\s*'([a-z_]+)'[\s\S]*?http_status:\s*(\d+)/g;
  for (const match of blockMatch[1].matchAll(rowPattern)) {
    rows.set(match[1], Number(match[2]));
  }
  return rows;
}

function parseEmittedFailureClasses(sql) {
  const emitted = new Set();
  const pattern = /jsonb_build_object\(\s*'failure_class'\s*,\s*'([a-z_]+)'\s*\)/g;
  for (const match of sql.matchAll(pattern)) {
    emitted.add(match[1]);
  }
  return emitted;
}

describe('trace_step_failure_class database lookup & producer contract (#628)', () => {
  const lookupMigration = readRepoFile(
    'supabase/migrations/20261217081208_trace_step_failure_class_lookup_v1.sql',
  );
  const producerMigration = readRepoFile(
    'supabase/migrations/20261217081209_test_integration_plugin_failure_class_v1.sql',
  );
  const seedLookups = readRepoFile('apps/console-v2/src/lib/seed-raw/lookups.js');

  it('seeds the exact trace_step_failure_class lookup rows and HTTP statuses in Postgres', () => {
    const dbRows = parseMigrationLookupRows(lookupMigration);
    const seedRows = parseSeedLookupRows(seedLookups);

    expect(dbRows.size).toBe(5);
    expect([...dbRows.entries()]).toEqual([...seedRows.entries()]);
    expect(Object.fromEntries(dbRows)).toEqual({
      parse_error: 400,
      verify_error: 400,
      mapping_error: 422,
      validate_error: 422,
      downstream_error: 500,
    });
  });

  it('emits only canonical trace_step_failure_class keys on every failed step in test_integration_plugin_v1', () => {
    const dbRows = parseMigrationLookupRows(lookupMigration);
    const emitted = parseEmittedFailureClasses(producerMigration);

    expect([...emitted].sort()).toEqual([
      'downstream_error',
      'mapping_error',
      'parse_error',
      'validate_error',
      'verify_error',
    ]);
    for (const failureClass of emitted) {
      expect(dbRows.has(failureClass)).toBe(true);
    }
  });

  it('removes all name-substring guessing and commented-out fallback copies from Console V2', () => {
    const helpers = readRepoFile('apps/console-v2/src/modules/integrations/_helpers.ts');
    const envelopes = readRepoFile(
      'apps/console-v2/src/modules/integrations/_webhook-tester/envelopes.ts',
    );
    const tester = readRepoFile('apps/console-v2/src/modules/integrations/webhook-tester.tsx');

    for (const content of [helpers, envelopes, tester]) {
      expect(content).not.toMatch(/includes\(['"]parse['"]\)/);
      expect(content).not.toMatch(/includes\(['"]verify['"]\)/);
      expect(content).not.toMatch(/includes\(['"]validate['"]\)/);
      expect(content).not.toMatch(/includes\(['"]mapping['"]\)/);
      expect(content).not.toContain('_legacyDeriveResponseStatus');
    }
  });
});
