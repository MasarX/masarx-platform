const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const read = (name) => readFileSync(join(__dirname, '../../..', name), 'utf8');

test('privileged assurance installs its fail-closed predicate before activation', () => {
  const migration = read('supabase/migrations/20261229130000_privileged_session_assurance_enforce_v1.sql');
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
  expect(proof).toContain('privileged assurance has one global default row');
  expect(proof).toContain('privileged assurance is disabled by default');
  expect(proof).toContain('aal1 privileged access is allowed while assurance is explicitly disabled');
  expect(proof).toContain("SET enabled = true");
  expect(proof).toContain('missing assurance configuration fails closed for a privileged session');
});

test('migration aborts activation after the fail-closed predicate is committed', () => {
  const migration = read('supabase/migrations/20261229130000_privileged_session_assurance_enforce_v1.sql');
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

test('rollout gate disables the global default without changing the fail-closed guard', () => {
  const guardMigration = read('supabase/migrations/20261229130000_privileged_session_assurance_enforce_v1.sql');
  const rolloutGate = read('supabase/migrations/20261229140000_privileged_session_assurance_rollout_gate_v1.sql');
  const proof = read('supabase/tests/pgtap/045c_privileged_session_assurance.sql');

  expect(rolloutGate).toContain('BEGIN;');
  expect(rolloutGate).toContain("SET LOCAL lock_timeout = '10s';");
  expect(rolloutGate).toContain('SET enabled = false');
  expect(rolloutGate).toContain('updated_at = now()');
  expect(rolloutGate).toContain("name = 'privileged_session_assurance'");
  expect(rolloutGate).toContain("scope_type = 'global'");
  expect(rolloutGate).toContain('scope_id IS NULL');
  expect(rolloutGate).toContain('GET DIAGNOSTICS changed = ROW_COUNT;');
  expect(rolloutGate).toContain('IF changed <> 1 THEN');
  expect(rolloutGate).toContain("RAISE EXCEPTION 'privileged_session_assurance global flag is missing or duplicated'");
  expect(rolloutGate).toContain('COMMIT;');
  expect(guardMigration).toContain('WHEN flag.row_count <> 1 THEN false');
  expect(guardMigration).toContain('WHEN NOT flag.enabled THEN true');
  expect(proof).toContain('SELECT plan(27);');
  expect(proof).toContain("UPDATE public.feature_flags\n     SET enabled = true");
  expect(proof).toContain('aal2 finance session can reach an RPC');
  expect(proof).toContain('executor can evaluate the restrictive assurance predicate');
  expect(proof).toContain('service requests can run without user MFA');
  expect(proof).toContain('missing assurance configuration fails closed for a privileged session');
});

test('pgTAP resets role before every feature flag mutation', () => {
  const proof = read('supabase/tests/pgtap/045c_privileged_session_assurance.sql');
  const mutations = [...proof.matchAll(/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+public\.feature_flags\b/g)];

  expect(mutations).toHaveLength(3);
  for (const mutation of mutations) {
    const beforeMutation = proof.slice(0, mutation.index);
    const roleTransitions = [...beforeMutation.matchAll(/\b(?:RESET ROLE|SET LOCAL ROLE\s+\w+)\s*;/g)];
    expect(roleTransitions.at(-1)?.[0]).toBe('RESET ROLE;');
  }
});
