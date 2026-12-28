const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const {
  buildRepairSql,
  assertRepairHistory,
  migrationFile,
  migrationName,
  migrationVersion,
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
    join(root, ".github", "workflows", "deploy.yml"),
    "utf8",
  );
  const repair = workflow.indexOf("repair-dev-failed-migration.cjs");
  const drain = workflow.indexOf("bash scripts/deploy/drain-pg-net.sh drain");
  expect(repair).toBeGreaterThan(-1);
  expect(repair).toBeLessThan(drain);
  expect(workflow).toContain(
    "DEV_MIGRATION_REARMED: ${{ steps.apply_guard.outputs.rearmed == 'true' && 'true' || 'false' }}",
  );
  expect(workflow).toContain(
    "DEV_MIGRATION_REPAIR: ${{ steps.apply_guard.outputs.rearmed == 'true' && vars.DEV_MIGRATION_REPAIR == '20261225025500' && '1' || '0' }}",
  );
  const guard = workflow.match(/DEV_DB_REARMED_AT:\s*(.+)/u)?.[1];
  expect(guard).toBe("${{ vars.DEV_DB_REARMED_AT }}");
  expect(workflow).not.toContain("inputs.rearm_at");
  expect(workflow).toContain(
    'if [[ "$DEPLOY_ENV" == dev && "${DEV_MIGRATION_REARMED:-false}" == true &&',
  );
  expect(
    readFileSync(
      join(root, "scripts", "deploy", "repair-dev-failed-migration.cjs"),
      "utf8",
    ),
  ).toContain('process.env.DEPLOY_ENV === "dev"');
});
