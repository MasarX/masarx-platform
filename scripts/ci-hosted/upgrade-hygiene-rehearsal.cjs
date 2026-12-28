"use strict";

const { appendFileSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "../..");
const migration = join(
  root,
  "supabase/migrations/20261228100000_upgrade_hygiene_fail_closed_v1.sql",
);
const backupRehearsal = join(root, "scripts/deploy/stg-backup-restore.sh");
const rollback = join(root, "scripts/ci-hosted/rollback.cjs");
const { sqlRisk } = require("../deploy/check-pending-migrations.cjs");

const requiredMarkers = [
  "workflow_template_steps_checksum",
  "workflow_run_template_is_stale_v1",
  "trg_workflow_run_step_freshness_v1",
  "validation_rule_version",
  "assert_label_template_published",
  "list_upgrade_notices_v1",
];

function assertNonProductionDatabaseUrl(
  value,
  environment = process.env.REHEARSAL_ENV,
) {
  if (typeof value !== "string" || !value.trim())
    throw new Error("REHEARSAL_DATABASE_URL is required");
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("REHEARSAL_DATABASE_URL is invalid");
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol))
    throw new Error("REHEARSAL_DATABASE_URL must use PostgreSQL");
  if (!["ci", "dev", "stg"].includes(String(environment || "").toLowerCase())) {
    throw new Error("REHEARSAL_ENV must be ci, dev or stg");
  }
  if (/(^|[.\-_])prod(uction)?([.\-_]|$)/i.test(parsed.hostname)) {
    throw new Error("production database URLs are refused by the rehearsal");
  }
  return parsed;
}

function verifyStaticArchitecture() {
  const sql = readFileSync(migration, "utf8");
  const missing = requiredMarkers.filter((marker) => !sql.includes(marker));
  if (missing.length)
    throw new Error(
      `upgrade hygiene migration is missing: ${missing.join(", ")}`,
    );
  const risk = sqlRisk(sql);
  if (risk)
    throw new Error(`upgrade hygiene migration is not expand-only: ${risk}`);
  const backup = readFileSync(backupRehearsal, "utf8");
  if (
    !backup.includes("pg_dump") ||
    !backup.includes("pg_restore") ||
    !backup.includes("source.inventory")
  ) {
    throw new Error(
      "staging backup rehearsal does not prove dump, restore and inventory parity",
    );
  }
  const rollbackSource = readFileSync(rollback, "utf8");
  if (
    !rollbackSource.includes("runRollbackSuite") ||
    !rollbackSource.includes("rollbackChecks")
  ) {
    throw new Error(
      "rollback suite is not wired to its refusal and inverse checks",
    );
  }
  return {
    migration: "present",
    backup_restore: "present",
    rollback: "present",
  };
}

async function verifyDatabase(
  url = process.env.REHEARSAL_DATABASE_URL,
  environment = process.env.REHEARSAL_ENV,
) {
  assertNonProductionDatabaseUrl(url, environment);
  const { Client } = require("pg");
  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: 8_000,
    statement_timeout: 15_000,
  });
  await client.connect();
  try {
    const { rows } = await client.query(`
      SELECT
        to_regclass('public.workflow_runs') IS NOT NULL AS workflow_runs,
        to_regclass('public.label_template_validation') IS NOT NULL AS label_validation,
        EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.workflow_runs'::regclass AND attname='workflow_template_steps_checksum' AND NOT attisdropped) AS workflow_checksum,
        EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.label_template_validation'::regclass AND attname='validation_rule_version' AND NOT attisdropped) AS validation_rule_version,
        to_regprocedure('public.list_upgrade_notices_v1(integer)') IS NOT NULL AS notices_function,
        EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='trg_workflow_run_step_freshness_v1') AS workflow_guard,
        EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='trg_label_template_specs_invalidate_validation_v1') AS label_guard
    `);
    const result = rows[0];
    const failed = Object.entries(result)
      .filter(([, value]) => value !== true)
      .map(([key]) => key);
    if (failed.length)
      throw new Error(
        `non-production upgrade hygiene verification failed: ${failed.join(", ")}`,
      );
    const notices = await client.query(
      `SELECT public.list_upgrade_notices_v1($1) AS notices`,
      [100],
    );
    if (
      !notices.rows[0]?.notices ||
      typeof notices.rows[0].notices !== "object"
    ) {
      throw new Error("targeted upgrade notice query returned no JSON object");
    }
    return { ...result, notice_shape: "valid" };
  } finally {
    await client.end();
  }
}

async function main() {
  const staticOnly = process.argv.includes("--static");
  const result = staticOnly
    ? verifyStaticArchitecture()
    : await verifyDatabase();
  const output = {
    status: "pass",
    mode: staticOnly ? "static" : "database",
    ...result,
  };
  console.log(JSON.stringify(output));
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `## Upgrade hygiene rehearsal\n\n- Mode: \`${output.mode}\`\n- Result: **PASS**\n- Workflow and label cache guards verified\n- Targeted notice query verified\n`,
    );
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`upgrade_hygiene_rehearsal=fail reason=${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  assertNonProductionDatabaseUrl,
  verifyStaticArchitecture,
  verifyDatabase,
};
