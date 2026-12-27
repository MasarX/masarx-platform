const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { join } = require('node:path');

const root = join(__dirname, '../../..');
const migration = join(root, 'supabase/migrations/20261225025500_list_read_access_once_per_statement_v1.sql');
const trustedPolicyMigration = join(root, 'supabase/migrations/20261227143000_list_read_access_trusted_policy_v1.sql');
const exceptionFile = join(root, 'config/ci/migration-append-only-exceptions.txt');

test('landed list-read migration stays byte-for-byte pinned', () => {
  const source = readFileSync(migration, 'utf8');
  const expected = readFileSync(exceptionFile, 'utf8').match(
    /20261225025500_list_read_access_once_per_statement_v1\.sql ([a-f0-9]{64})/,
  )?.[1];
  expect(expected).toBeDefined();
  expect(createHash('sha256').update(source).digest('hex')).toBe(expected);
});

test('trusted executor reconciliation skips equivalent PostgreSQL 17 policy text', () => {
  const source = readFileSync(trustedPolicyMigration, 'utf8');
  expect(source).toContain('catalog-driven');
  expect(source).toContain("regexp_replace(regexp_replace(desired_using, '\\s+', '', 'g'), 'public\\.', '', 'g')");
  expect(source).toContain("regexp_replace(regexp_replace(policy_row.using_expression, '\\s+', '', 'g'), 'public\\.', '', 'g')");
  expect(source).toContain('IS DISTINCT FROM desired_normalized');
  expect(source).toContain('PostgreSQL 17 deparses equivalent initplan expressions with formatting differences');
  expect(source).toContain("p.polname = 'ui_rpc_executor_trusted'");
  expect(source).toContain('p.polqual IS NOT NULL');
  expect(source).toContain("'ALTER POLICY %I ON %I.%I USING %s'");
  expect(source).not.toContain('ALTER POLICY ui_rpc_executor_trusted ON public.');
});
