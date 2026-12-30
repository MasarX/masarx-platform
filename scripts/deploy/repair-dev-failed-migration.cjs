#!/usr/bin/env node
"use strict";

const { createHash } = require("node:crypto");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");
const { sessionPoolerUrl } = require("../utils/supabase-pooler");
const {
  lexSqlForIsolation,
  splitTopLevelSqlStatements,
} = require("../ci-hosted/sql-lexer.cjs");

const migrationVersion = "20261225025500";
const migrationFile = `${migrationVersion}_list_read_access_once_per_statement_v1.sql`;
const migrationPath = join(
  process.cwd(),
  "supabase",
  "migrations",
  migrationFile,
);
const exceptionPath = join(
  process.cwd(),
  "config",
  "ci",
  "migration-append-only-exceptions.txt",
);
const trustedPolicyPattern = /\balter\s+policy\s+ui_rpc_executor_trusted\b/iu;

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function statementContainsTrustedPolicy(statement) {
  const tokens = statement.tokens || [];
  return (
    /alterpolicyui_rpc_executor_trusted/u.test(
      tokens.map((token) => token.value || "").join(""),
    ) ||
    tokens.some(
      (token) =>
        token.type === "dollar_body" &&
        trustedPolicyPattern.test(token.body || ""),
    )
  );
}

function compact(statement) {
  return (statement.tokens || [])
    .map((token) => token.value || "")
    .join("")
    .toLowerCase();
}

function expectedDigest() {
  const match = readFileSync(exceptionPath, "utf8").match(
    /20261225025500_list_read_access_once_per_statement_v1\.sql ([a-f0-9]{64})/,
  );
  requireThat(match, "Pinned list-read migration digest is missing");
  return match[1];
}

function buildRepairSql(source) {
  const digest = createHash("sha256").update(source).digest("hex");
  requireThat(
    digest === expectedDigest(),
    "Landed list-read migration bytes are not pinned",
  );
  const lexed = lexSqlForIsolation(source);
  requireThat(
    !lexed.errors.length && !lexed.metaCommands.length,
    "Pinned list-read migration could not be parsed",
  );
  const statements = splitTopLevelSqlStatements(lexed);
  requireThat(
    statements.length > 0,
    "Pinned list-read migration has no SQL statements",
  );

  const trusted = statements.filter(statementContainsTrustedPolicy);
  const trustedLines = (
    source.match(/\balter\s+policy\s+ui_rpc_executor_trusted\b/giu) || []
  ).length;
  requireThat(
    trustedLines === 208 && trusted.length > 0,
    `Expected 208 trusted policy rewrites, found ${trustedLines}`,
  );

  const kept = statements.filter(
    (statement) => !statementContainsTrustedPolicy(statement),
  );
  requireThat(
    compact(kept[0]) === "begin" && compact(kept.at(-1)) === "commit",
    "Pinned list-read migration transaction boundary changed",
  );
  const body = kept
    .slice(1, -1)
    .map((statement) => source.slice(statement.start, statement.end))
    .join("\n");
  requireThat(
    !trustedPolicyPattern.test(body) && !/\bscope_type_registry\b/iu.test(body),
    "Trusted policy rewrite leaked into the DEV repair body",
  );
  return {
    body,
    trustedLines,
    removedStatements: trusted.length,
    sourceDigest: digest,
  };
}

function migrationName() {
  return migrationFile.replace(/^\d+_/, "").replace(/\.sql$/, "");
}

function predecessorVersion() {
  const versions = readdirSync(join(process.cwd(), "supabase", "migrations"))
    .map((file) => /^(\d{10,14})_[^/]+\.sql$/u.exec(file)?.[1])
    .filter(Boolean)
    .sort();
  const index = versions.indexOf(migrationVersion);
  requireThat(
    index > 0,
    `Could not find a predecessor for ${migrationVersion}`,
  );
  return versions[index - 1];
}

function assertRepairHistory({
  laterVersion,
  priorVersion,
  expectedPredecessor = predecessorVersion(),
}) {
  requireThat(
    !laterVersion,
    `Cannot repair ${migrationVersion} after later migration ${laterVersion || "an unknown later migration"}`,
  );
  requireThat(
    priorVersion,
    "Cannot repair a missing migration on a fresh or uninitialized DEV target",
  );
  requireThat(
    priorVersion === expectedPredecessor,
    `Cannot repair ${migrationVersion} while DEV is behind its immediate predecessor`,
  );
}

function linkedPooler() {
  return execFileSync(
    process.execPath,
    [join(process.cwd(), "scripts", "utils", "supabase-pooler.js"), "linked"],
    {
      encoding: "utf8",
      env: process.env,
    },
  ).trim();
}

function assertRepairEnvironment() {
  requireThat(
    process.env.DEPLOY_ENV === "dev",
    "Failed migration repair is DEV-only",
  );
  requireThat(
    process.env.DEV_MIGRATION_REPAIR === "1",
    "Failed migration repair was not explicitly armed",
  );
  requireThat(
    /^[a-z]{20}$/.test(process.env.SUPABASE_PROJECT_REF || ""),
    "DEV project reference is required",
  );
  requireThat(
    process.env.SUPABASE_DB_PASSWORD,
    "DEV database password is required",
  );
}

async function repairWithClient(client) {
  assertRepairEnvironment();
  const source = readFileSync(migrationPath, "utf8");
  const { body, trustedLines, sourceDigest } = buildRepairSql(source);
  await client.query("BEGIN");
  try {
    const { rows } = await client.query(
      "SELECT version FROM supabase_migrations.schema_migrations WHERE version = $1",
      [migrationVersion],
    );
    if (rows.length) {
      await client.query("COMMIT");
      console.log(
        `DEV failed migration ${migrationVersion} is already recorded`,
      );
      return;
    }
    const { rows: later } = await client.query(
      "SELECT version FROM supabase_migrations.schema_migrations WHERE version > $1 ORDER BY version LIMIT 1",
      [migrationVersion],
    );
    const laterVersion = later[0]?.version;
    const { rows: prior } = await client.query(
      "SELECT version FROM supabase_migrations.schema_migrations WHERE version < $1 ORDER BY version DESC LIMIT 1",
      [migrationVersion],
    );
    assertRepairHistory({ laterVersion, priorVersion: prior[0]?.version });
    await client.query(body);
    await client.query(
      `INSERT INTO supabase_migrations.schema_migrations(version, name)
       VALUES ($1, $2)`,
      [migrationVersion, migrationName()],
    );
    await client.query("COMMIT");
    console.log(
      `Replayed ${migrationVersion} without ${trustedLines} trusted policy rewrites (${sourceDigest})`,
    );
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

function createRepairClient(pooler) {
  assertRepairEnvironment();
  const { Client } = require("pg");
  const poolerHost = pooler || linkedPooler();
  return new Client({
    connectionString: sessionPoolerUrl(
      poolerHost,
      process.env.SUPABASE_PROJECT_REF,
      process.env.SUPABASE_DB_PASSWORD,
    ),
    // This client runs only inside the active fence window. Keep it independent
    // from the fence session's query_timeout and statement_timeout settings.
    connectionTimeoutMillis: 15_000,
  });
}

async function repair() {
  const client = createRepairClient();
  await client.connect();
  try {
    return await repairWithClient(client);
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  repair().catch((error) => {
    console.error(
      `DEV failed migration repair refused: ${error.message || error}`,
    );
    process.exitCode = 1;
  });
}

module.exports = {
  buildRepairSql,
  migrationFile,
  migrationName,
  migrationVersion,
  assertRepairHistory,
  statementContainsTrustedPolicy,
  repairWithClient,
  repair,
  createRepairClient,
};
