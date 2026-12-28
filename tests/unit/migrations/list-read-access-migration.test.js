const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { join } = require('node:path');

const root = join(__dirname, '../../..');
const migration = join(root, 'supabase/migrations/20261225025500_list_read_access_once_per_statement_v1.sql');
const trustedPolicyMigration = join(root, 'supabase/migrations/20261228113000_list_read_access_trusted_policy_v1.sql');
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
  const normalizePolicyExpression = (expression) =>
    expression
      .replaceAll('public.', '')
      .replace(/\( SELECT (\w+\([^()]*\)) AS \w+\)/g, '(SELECT $1)')
      .replace(/\s+/g, '');
  const desired = '((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()))';
  const desiredNormalized = normalizePolicyExpression(desired);
  const applyPolicyReconciliation = (expressions) => {
    let changes = 0;
    const reconciled = expressions.map((expression) => {
      if (normalizePolicyExpression(expression) === desiredNormalized) return expression;
      changes += 1;
      return desired;
    });
    return { changes, expressions: reconciled };
  };

  expect(source).toContain('Apply trusted executor policy rewrites only when a policy is out of date');
  expect(source).toContain("regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\\.', '', 'g'), '\\( SELECT (\\w+\\([^()]*\\)) AS \\w+\\)', '(SELECT \\1)', 'g'), '\\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))'");
  expect(source).toContain("polname = 'ui_rpc_executor_trusted'");
  expect(source).toContain('ALTER POLICY ui_rpc_executor_trusted ON public.addresses USING');
  expect(source).toContain('ALTER POLICY ui_rpc_executor_trusted ON public.zones USING');
  expect(source).toContain('EXECUTE format(');
  expect(source).toContain("'COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L'");
  expect(source).not.toContain('ALTER POLICY %I ON %I.%I');
  expect(source).not.toContain('catalog-driven');

  const policyRewrites = source.match(/\bALTER\s+POLICY\s+ui_rpc_executor_trusted\b/gi);
  expect(policyRewrites).toHaveLength(208);

  const postgres17AliasForm =
    '(( SELECT public.is_platform_user() AS is_platform_user) OR ( SELECT public.ui_rpc_request_is_service_v1() AS ui_rpc_request_is_service_v1))';
  expect(normalizePolicyExpression(postgres17AliasForm)).toBe(desiredNormalized);

  const firstRun = applyPolicyReconciliation([
    postgres17AliasForm,
    '((SELECT public.is_platform_user()) AND (SELECT public.ui_rpc_request_is_service_v1()))',
  ]);
  expect(firstRun.changes).toBe(1);
  const secondRun = applyPolicyReconciliation(firstRun.expressions);
  expect(secondRun.changes).toBe(0);
});
