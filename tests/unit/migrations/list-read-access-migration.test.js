const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { join } = require('node:path');

const root = join(__dirname, '../../..');
const migration = join(root, 'supabase/migrations/20261225025500_list_read_access_once_per_statement_v1.sql');
const trustedPolicyMigration = join(root, 'supabase/migrations/20261227208003_list_read_access_trusted_policy_v1.sql');
const exceptionFile = join(root, 'config/ci/migration-append-only-exceptions.txt');

test('landed list-read migration stays byte-for-byte pinned', () => {
  const source = readFileSync(migration, 'utf8');
  const expected = readFileSync(exceptionFile, 'utf8').match(
    /20261225025500_list_read_access_once_per_statement_v1\.sql ([a-f0-9]{64})/,
  )?.[1];
  expect(expected).toBeDefined();
  expect(createHash('sha256').update(source).digest('hex')).toBe(expected);
});

test('trusted executor policy rewrites stay static and idempotent', () => {
  const source = readFileSync(trustedPolicyMigration, 'utf8');

  expect(source).toContain('Apply trusted executor policy rewrites only when a policy is out of date');
  expect(source).toContain("regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), '\\s+', '', 'g'), 'public\\.', '', 'g') IS DISTINCT FROM");
  expect(source).toContain("polname = 'ui_rpc_executor_trusted'");
  expect(source).toContain('ALTER POLICY ui_rpc_executor_trusted ON public.addresses USING');
  expect(source).toContain('ALTER POLICY ui_rpc_executor_trusted ON public.zones USING');
  expect(source).not.toContain('EXECUTE format');
  expect(source).not.toContain('ALTER POLICY %I ON %I.%I');
  expect(source).not.toContain('catalog-driven');

  const policyRewrites = source.match(/\bALTER\s+POLICY\s+ui_rpc_executor_trusted\b/gi);
  expect(policyRewrites).toHaveLength(208);
});
