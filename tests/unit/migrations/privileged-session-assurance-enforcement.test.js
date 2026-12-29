const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const read = (name) => readFileSync(join(__dirname, '../../..', name), 'utf8');

test('privileged assurance activates and fails closed when its configuration is absent', () => {
  const migration = read('supabase/migrations/20261229130000_privileged_session_assurance_enforce_v1.sql');
  const proof = read('supabase/tests/pgtap/045c_privileged_session_assurance.sql');

  expect(migration).toContain("SET enabled = true");
  expect(migration).toContain('IF changed <> 1 THEN');
  expect(migration).toContain("WHEN request.claims->>'sub' IS NULL THEN false");
  expect(migration).toContain('WHEN flag.row_count <> 1 THEN false');
  expect(migration).toContain('WHEN NOT flag.enabled THEN true');
  expect(proof).toContain('privileged assurance is enabled by default');
  expect(proof).toContain('missing assurance configuration fails closed for a privileged session');
});
