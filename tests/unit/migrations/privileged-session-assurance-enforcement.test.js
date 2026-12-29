const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const read = (name) => readFileSync(join(__dirname, '../../..', name), 'utf8');

test('privileged assurance installs its fail-closed predicate before activation', () => {
  const migration = read('supabase/migrations/20261229130100_privileged_session_assurance_fail_closed_v1.sql');
  const proof = read('supabase/tests/pgtap/045c_privileged_session_assurance.sql');

  const guardInstall = migration.indexOf('CREATE OR REPLACE FUNCTION request_guard.privileged_session_allowed_v1()');
  const firstCommit = migration.indexOf('COMMIT;');
  const activation = migration.indexOf('DO $activate$');

  expect(guardInstall).toBeGreaterThanOrEqual(0);
  expect(firstCommit).toBeGreaterThan(guardInstall);
  expect(activation).toBeGreaterThan(firstCommit);
  expect(migration).toContain("SET enabled = true");
  expect(migration).toContain('IF changed <> 1 THEN');
  expect(migration).toContain("WHEN request.claims->>'sub' IS NULL THEN false");
  expect(migration).toContain('WHEN flag.row_count <> 1 THEN false');
  expect(migration).toContain('WHEN NOT flag.enabled THEN true');
  expect(proof).toContain('privileged assurance is enabled by default');
  expect(proof).toContain('missing assurance configuration fails closed for a privileged session');
});

test('migration aborts activation after the fail-closed predicate is committed', () => {
  const migration = read('supabase/migrations/20261229130100_privileged_session_assurance_fail_closed_v1.sql');
  const guardInstall = migration.indexOf('CREATE OR REPLACE FUNCTION request_guard.privileged_session_allowed_v1()');
  const firstCommit = migration.indexOf('COMMIT;');
  const activation = migration.indexOf('DO $activate$');
  const activationFailure = migration.indexOf('RAISE EXCEPTION \'privileged_session_assurance global flag is missing or duplicated\'');
  const finalCommit = migration.lastIndexOf('COMMIT;');

  expect(guardInstall).toBeGreaterThanOrEqual(0);
  expect(firstCommit).toBeGreaterThan(guardInstall);
  expect(activation).toBeGreaterThan(firstCommit);
  expect(activationFailure).toBeGreaterThan(activation);
  expect(finalCommit).toBeGreaterThan(activationFailure);
});
