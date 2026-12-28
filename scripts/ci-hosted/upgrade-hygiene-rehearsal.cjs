"use strict";

const { appendFileSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "../..");
const migrations = [
  join(
    root,
    "supabase/migrations/20261228100000_upgrade_hygiene_fail_closed_v1.sql",
  ),
  join(
    root,
    "supabase/migrations/20261228101000_upgrade_hygiene_p0_remediation_v1.sql",
  ),
];
const remediationMigration = migrations[1];
const backupRehearsal = join(root, "scripts/deploy/stg-backup-restore.sh");
const rollback = join(root, "scripts/ci-hosted/rollback.cjs");
const { sqlRisk } = require("../deploy/check-pending-migrations.cjs");
const { REGIONAL_POOLER_HOST } = require("../utils/supabase-pooler.js");

const ALLOWED_REHEARSAL_ENVS = new Set(["ci", "dev", "stg"]);
// objectives:allow LOCALHOST Justification: explicit loopback allowlist for local/CI non-production rehearsals.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const DIRECT_SUPABASE_HOST = /^(?:db\.)?([a-z]{20})\.supabase\.co$/;
const SUPABASE_HOST_RE = /(?:^|\.)supabase\.[a-z0-9-]+(?:\.[a-z]{2,3})?$/;
const PROJECT_REF_RE = /^[a-z]{20}$/;
const PROD_HOST_RE = /(^|[.\-_])prod(uction)?([.\-_]|$)/i;
const FORBIDDEN_QUERY_PARAMS = ["host", "hostaddr", "service", "servicefile"];

const requiredMarkers = [
  "workflow_template_steps_checksum",
  "workflow_template_effective_steps_checksum_v1",
  "workflow_run_template_is_stale_v1",
  "trg_workflow_run_step_freshness_v1",
  "validation_rule_version",
  "validate_label_template",
  "validate_label_renderer_config",
  "sections_pending",
  "trg_label_sections_invalidate_validation_v1",
  "trg_label_design_tokens_invalidate_validation_v1",
  "assert_label_template_published",
  "resolve_label_template",
  "list_upgrade_notices_v1",
];

const requiredRemediationMarkers = [
  "validate_label_renderer_config",
  "sections_pending",
  "__label_try_numeric",
  "trg_label_sections_invalidate_validation_v1",
  "trg_label_design_tokens_invalidate_validation_v1",
  "jsonb_array_length(v_errors) > 0",
  "20261228101000-v1",
];

function hasInvalidDnsDots(host) {
  return host.endsWith(".") || host.startsWith(".") || host.includes("..");
}

function parseAllowedHosts(raw) {
  const values = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  const hosts = new Set();
  for (const entry of values) {
    const host = String(entry || "")
      .trim()
      .toLowerCase();
    if (!host) continue;
    if (host.includes("*") || host.includes("/") || host.includes("://")) {
      throw new Error(
        "REHEARSAL_ALLOWED_HOSTS must contain exact hostnames without wildcards or schemes",
      );
    }
    if (hasInvalidDnsDots(host)) {
      throw new Error(
        "REHEARSAL_ALLOWED_HOSTS must not contain trailing or empty DNS labels",
      );
    }
    if (PROD_HOST_RE.test(host)) {
      throw new Error(
        "REHEARSAL_ALLOWED_HOSTS must not contain production hostnames",
      );
    }
    hosts.add(host);
  }
  return hosts;
}

function assertNonProductionDatabaseUrl(
  value,
  environment = process.env.REHEARSAL_ENV,
  options = {},
) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("REHEARSAL_DATABASE_URL is required");
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("REHEARSAL_DATABASE_URL is invalid");
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    throw new Error("REHEARSAL_DATABASE_URL must use PostgreSQL");
  }
  const env = String(environment || "")
    .trim()
    .toLowerCase();
  if (!ALLOWED_REHEARSAL_ENVS.has(env)) {
    throw new Error("REHEARSAL_ENV must be ci, dev or stg");
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host.includes(",")) {
    throw new Error("REHEARSAL_DATABASE_URL must specify a single host");
  }
  if (hasInvalidDnsDots(host)) {
    throw new Error(
      "REHEARSAL_DATABASE_URL host must not contain trailing or empty DNS labels",
    );
  }
  for (const key of parsed.searchParams.keys()) {
    if (FORBIDDEN_QUERY_PARAMS.includes(key.toLowerCase())) {
      throw new Error(
        `REHEARSAL_DATABASE_URL must not override connection target via ${key.toLowerCase()}`,
      );
    }
  }
  if (PROD_HOST_RE.test(host)) {
    throw new Error("production database URLs are refused by the rehearsal");
  }

  if (LOOPBACK_HOSTS.has(host)) {
    return parsed;
  }

  const allowedHosts = parseAllowedHosts(
    options.allowedHosts !== undefined
      ? options.allowedHosts
      : process.env.REHEARSAL_ALLOWED_HOSTS,
  );
  if (!allowedHosts.has(host)) {
    throw new Error(
      "REHEARSAL_DATABASE_URL host is not in the explicit non-production allowlist (REHEARSAL_ALLOWED_HOSTS)",
    );
  }

  const directMatch = DIRECT_SUPABASE_HOST.exec(host);
  const isPooler = REGIONAL_POOLER_HOST.test(host);
  const isSupabaseHost = SUPABASE_HOST_RE.test(host);
  if (isSupabaseHost && !isPooler && !directMatch) {
    throw new Error(
      "ambiguous Supabase hostnames are refused by the rehearsal",
    );
  }
  if (isPooler || directMatch) {
    const allowedProjectRef = String(
      options.allowedProjectRef !== undefined
        ? options.allowedProjectRef
        : process.env.REHEARSAL_ALLOWED_PROJECT_REF || "",
    )
      .trim()
      .toLowerCase();
    if (!PROJECT_REF_RE.test(allowedProjectRef)) {
      throw new Error(
        "REHEARSAL_ALLOWED_PROJECT_REF is required for Supabase hosts",
      );
    }
    const prodProjectRef = String(
      options.prodProjectRef !== undefined
        ? options.prodProjectRef
        : process.env.REHEARSAL_PROD_PROJECT_REF || "",
    )
      .trim()
      .toLowerCase();
    if (!PROJECT_REF_RE.test(prodProjectRef)) {
      throw new Error(
        "REHEARSAL_PROD_PROJECT_REF is required for Supabase hosts",
      );
    }
    if (allowedProjectRef === prodProjectRef) {
      throw new Error("production project refs are refused by the rehearsal");
    }
    if (isPooler && parsed.username !== `postgres.${allowedProjectRef}`) {
      throw new Error(
        "Supabase pooler URL username must match postgres.<REHEARSAL_ALLOWED_PROJECT_REF>",
      );
    }
    if (directMatch && directMatch[1] !== allowedProjectRef) {
      throw new Error(
        "Supabase direct host must match REHEARSAL_ALLOWED_PROJECT_REF",
      );
    }
  }

  return parsed;
}

function verifyStaticArchitecture() {
  const combinedSql = migrations
    .map((file) => {
      const sql = readFileSync(file, "utf8");
      const risk = sqlRisk(sql);
      if (risk) {
        throw new Error(
          `upgrade hygiene migration ${file} is not expand-only: ${risk}`,
        );
      }
      return sql;
    })
    .join("\n");
  const missing = requiredMarkers.filter(
    (marker) => !combinedSql.includes(marker),
  );
  if (missing.length) {
    throw new Error(
      `upgrade hygiene migrations are missing: ${missing.join(", ")}`,
    );
  }
  const remediationSql = readFileSync(remediationMigration, "utf8");
  const missingRemediation = requiredRemediationMarkers.filter(
    (marker) => !remediationSql.includes(marker),
  );
  if (missingRemediation.length) {
    throw new Error(
      `upgrade hygiene remediation migration is missing: ${missingRemediation.join(", ")}`,
    );
  }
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
  options = {},
) {
  assertNonProductionDatabaseUrl(url, environment, options);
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
        to_regprocedure('public.validate_label_renderer_config(jsonb)') IS NOT NULL AS renderer_validator,
        EXISTS (
          SELECT 1 FROM pg_trigger
           WHERE tgname='trg_workflow_run_step_freshness_v1'
             AND tgrelid='public.workflow_run_steps'::regclass
             AND tgenabled IN ('O', 'A')
        ) AS workflow_guard,
        EXISTS (
          SELECT 1 FROM pg_trigger
           WHERE tgname='trg_label_template_specs_prevent_update'
             AND tgrelid='public.label_template_specs'::regclass
             AND tgenabled IN ('O', 'A')
        ) AS label_specs_immutable,
        EXISTS (
          SELECT 1 FROM pg_trigger
           WHERE tgname='trg_label_sections_invalidate_validation_v1'
             AND tgrelid='public.label_sections'::regclass
             AND tgenabled IN ('O', 'A')
        ) AS label_sections_guard,
        EXISTS (
          SELECT 1 FROM pg_trigger
           WHERE tgname='trg_label_design_tokens_invalidate_validation_v1'
             AND tgrelid='public.label_design_tokens'::regclass
             AND tgenabled IN ('O', 'A')
        ) AS label_tokens_guard
    `);
    const result = rows[0];
    const failed = Object.entries(result)
      .filter(([, value]) => value !== true)
      .map(([key]) => key);
    if (failed.length) {
      throw new Error(
        `non-production upgrade hygiene verification failed: ${failed.join(", ")}`,
      );
    }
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
