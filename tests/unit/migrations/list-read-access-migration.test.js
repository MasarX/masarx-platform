const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { join } = require('node:path');

const root = join(__dirname, '../../..');
const migration = join(root, 'supabase/migrations/20261225025500_list_read_access_once_per_statement_v1.sql');
const trustedPolicyMigration = join(root, 'supabase/migrations/20261227207000_list_read_access_trusted_policy_v1.sql');
const exceptionFile = join(root, 'config/ci/migration-append-only-exceptions.txt');

test('landed list-read migration stays byte-for-byte pinned', () => {
  const source = readFileSync(migration, 'utf8');
  const expected = readFileSync(exceptionFile, 'utf8').match(
    /20261225025500_list_read_access_once_per_statement_v1\.sql ([a-f0-9]{64})/,
  )?.[1];
  expect(expected).toBeDefined();
  expect(createHash('sha256').update(source).digest('hex')).toBe(expected);
});

test('trusted executor reconciliation normalizes equivalent policy text and rewrites stale text', () => {
  const source = readFileSync(trustedPolicyMigration, 'utf8');
  const normalizePolicyExpression = (expression) => expression.replace(/\s+/g, '').replaceAll('public.', '');
  const desired = '((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()))';
  const shouldAlterPolicy = (usingExpression) =>
    normalizePolicyExpression(usingExpression) !== normalizePolicyExpression(desired);

  expect(source).toContain('catalog-driven');
  expect(source).toContain("regexp_replace(regexp_replace(desired_using, '\\s+', '', 'g'), 'public\\.', '', 'g')");
  expect(source).toContain("regexp_replace(regexp_replace(policy_row.using_expression, '\\s+', '', 'g'), 'public\\.', '', 'g')");
  expect(source).toContain('IF regexp_replace(regexp_replace(policy_row.using_expression');
  expect(source).toContain('IS DISTINCT FROM desired_normalized THEN');
  expect(source).toContain("EXECUTE format(\n        'ALTER POLICY %I ON %I.%I USING %s'");
  expect(source).not.toMatch(/ALTER POLICY ui_rpc_executor_trusted ON public\./);

  const equivalentFormatting = '(( SELECT public.is_platform_user() ) OR\n ( SELECT public.ui_rpc_request_is_service_v1() ))';
  const stalePolicy = '((SELECT public.is_platform_user()) AND (SELECT public.ui_rpc_request_is_service_v1()))';
  expect(shouldAlterPolicy(equivalentFormatting)).toBe(false);
  expect(shouldAlterPolicy(stalePolicy)).toBe(true);
});
