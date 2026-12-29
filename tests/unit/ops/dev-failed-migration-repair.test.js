const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const {
  buildRepairSql,
  assertRepairHistory,
  migrationFile,
  migrationName,
  migrationVersion,
  createRepairClient,
} = require("../../../scripts/deploy/repair-dev-failed-migration.cjs");

const root = join(__dirname, "../../..");
const source = readFileSync(
  join(root, "supabase", "migrations", migrationFile),
  "utf8",
);

test("DEV repair replays the failed migration without the 208 deadlocking trusted policies", () => {
  const repair = buildRepairSql(source);
  expect(repair.trustedLines).toBe(208);
  expect(repair.removedStatements).toBeGreaterThan(0);
  expect(repair.body).toMatch(
    /CREATE OR REPLACE FUNCTION public\.deep_merge_jsonb/,
  );
  expect(repair.body).not.toMatch(/ALTER\s+POLICY\s+ui_rpc_executor_trusted/i);
  expect(repair.body).not.toMatch(/scope_type_registry/i);
  expect(repair.body).not.toMatch(/\bCOMMIT\s*;\s*$/i);
  expect(migrationVersion).toBe("20261225025500");
  expect(migrationName()).toBe("list_read_access_once_per_statement_v1");
});

test("DEV repair is bound to the append-only landed migration bytes", () => {
  const changed = source.replace(
    "SET LOCAL lock_timeout =",
    "SET LOCAL statement_timeout =",
  );
  expect(() => buildRepairSql(changed)).toThrow(/bytes are not pinned/);
});

test("DEV repair fails closed for an earlier missing migration", () => {
  expect(() =>
    assertRepairHistory({
      priorVersion: "20261225012000",
      expectedPredecessor: "20261225020000",
    }),
  ).toThrow(/while DEV is behind its immediate predecessor/);
});

test("DEV repair refuses a target with any later migration already recorded", () => {
  expect(() =>
    assertRepairHistory({
      laterVersion: "20261225080000",
      priorVersion: "20261225020000",
      expectedPredecessor: "20261225020000",
    }),
  ).toThrow(/after later migration 20261225080000/);
});

test("hosted deploy runs the repair before the DEV migration push on re-arm only", () => {
  const workflow = readFileSync(
    join(root, ".github", "workflows", "main.yml"),
    "utf8",
  );
  const repair = workflow.indexOf("DEV_MIGRATION_REPAIR:");
  const fence = workflow.indexOf("node scripts/deploy/dev-apply-fence.cjs \"$cli\"");
  expect(repair).toBeGreaterThan(-1);
  expect(fence).toBeGreaterThan(repair);
  expect(workflow).not.toContain("node scripts/deploy/repair-dev-failed-migration.cjs\n");
  expect(workflow).toContain(
    "DEV_MIGRATION_REARMED: ${{ steps.apply_guard.outputs.rearmed == 'true' && 'true' || 'false' }}",
  );
  expect(workflow).toContain(
    "DEV_MIGRATION_REPAIR: ${{ steps.apply_guard.outputs.rearmed == 'true' && vars.DEV_MIGRATION_REPAIR == '20261225025500' && '1' || '0' }}",
  );
  const guard = workflow.match(/DEV_DB_REARMED_AT:\s*(.+)/u)?.[1];
  expect(guard).toBe("${{ vars.DEV_DB_REARMED_AT }}");
  expect(workflow).not.toContain("inputs.rearm_at");
  const fenceScript = readFileSync(
    join(root, "scripts", "deploy", "dev-apply-fence.cjs"),
    "utf8",
  );
  expect(fenceScript).toContain("DEV_MIGRATION_REPAIR === '1'");
  expect(fenceScript).toContain("repair-dev-failed-migration.cjs");
  expect(
    readFileSync(
      join(root, "scripts", "deploy", "repair-dev-failed-migration.cjs"),
      "utf8",
    ),
  ).toContain('process.env.DEPLOY_ENV === "dev"');
});


test('re-armed repair creates a dedicated client without fence-session query timeouts', () => {
  const old = { ...process.env };
  process.env.DEPLOY_ENV = 'dev';
  process.env.DEV_MIGRATION_REPAIR = '1';
  process.env.SUPABASE_PROJECT_REF = 'a'.repeat(20);
  process.env.SUPABASE_DB_PASSWORD = 'synthetic-password';
  jest.resetModules();
  jest.doMock('pg', () => ({ Client: jest.fn(config => ({ config })) }));
  const { createRepairClient: create } = require('../../../scripts/deploy/repair-dev-failed-migration.cjs');
  const client = create('aws-0-fixture.pooler.supabase.com');
  expect(client.config.connectionTimeoutMillis).toBe(15_000);
  expect(client.config).not.toHaveProperty('query_timeout');
  expect(client.config).not.toHaveProperty('statement_timeout');
  jest.dontMock('pg');
  jest.resetModules();
  for (const key of Object.keys(process.env)) {
    if (!(key in old)) delete process.env[key];
  }
  Object.assign(process.env, old);
});
