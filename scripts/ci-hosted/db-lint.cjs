'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sanitize } = require('./diagnostics.cjs');
const { assertLoopbackOnly } = require('../ops/ci/cloud-pool-db-local.js');
const { calledFunctions, lexSqlForIsolation, splitTopLevelSqlStatements } = require('../ops/pr-validation-focused-isolation.js');
const { listAllActiveMigrations, detectFixtureMarkersInText } = require('../ops/ci/migration-fixture-guard.js');

function discardedTapResults(sql, tapNames) {
  const statements = splitTopLevelSqlStatements(lexSqlForIsolation(sql));
  const routines = [];
  for (const { tokens } of statements) {
    const start = tokens[0]?.value;
    const routineIndex = tokens.findIndex(token => token.value === 'function' || token.value === 'procedure');
    if (start !== 'do' && (start !== 'create' || ![1, 3].includes(routineIndex))) continue;
    const body = tokens.find(token => token.type === 'dollar_body' || token.type === 'string');
    if (!body) continue;
    const name = start === 'create' && calledFunctions(tokens.slice(routineIndex + 1), { completeNamesOnly: true })[0]?.name;
    routines.push({ name, line: body.line, statements: splitTopLevelSqlStatements(lexSqlForIsolation(body.body ?? body.literal)) });
  }

  const emitsTap = new Set(tapNames);
  // Recognize calls to same-file test helpers, including helpers that delegate to another helper.
  let previousSize;
  do {
    previousSize = emitsTap.size;
    for (const { name, statements: body } of routines) {
      if (name && body.some(({ tokens }) => calledFunctions(tokens, { completeNamesOnly: true }).some(call => emitsTap.has(call.name)))) {
        emitsTap.add(name);
        emitsTap.add(name.split('.').at(-1));
      }
    }
  } while (emitsTap.size !== previousSize);

  return routines.flatMap(({ line, statements: body }) => body.flatMap(({ tokens }) => {
    const perform = tokens.findIndex(token => token.type === 'identifier' && token.value === 'perform');
    if (perform < 0) return [];
    return calledFunctions(tokens.slice(perform + 1), { completeNamesOnly: true })
      .filter(call => emitsTap.has(call.name))
      .map(call => ({ line: line + call.line - 1, name: call.name }));
  }));
}

async function lintPgtapFixtures(client) {
  const { rows } = await client.query(`
    SELECT DISTINCT n.nspname, p.proname
    FROM pg_catalog.pg_depend d
    JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid
    JOIN pg_catalog.pg_proc p ON p.oid = d.objid
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE d.classid = 'pg_catalog.pg_proc'::regclass
      AND d.refclassid = 'pg_catalog.pg_extension'::regclass AND d.deptype = 'e'
      AND e.extname = 'pgtap' AND p.prorettype = 'pg_catalog.text'::regtype
  `);
  if (!rows.length) throw new Error('No pgTAP text functions found in the test database');
  const tapNames = new Set(rows.flatMap(({ nspname, proname }) => [proname, `${nspname}.${proname}`]));
  const directory = 'supabase/tests/pgtap';
  const files = fs.readdirSync(directory).filter(file => file.endsWith('.sql')).sort();
  const errors = [];
  for (const file of files) {
    const fixture = path.join(directory, file);
    const source = fs.readFileSync(fixture, 'utf8');
    if (!/\bperform\b/i.test(source)) continue;
    for (const { line, name } of discardedTapResults(source, tapNames)) {
      errors.push(`${fixture}:${line}: PERFORM discards TAP from ${name}(); return it to the runner`);
    }
  }
  if (errors.length) throw new Error(`pgTAP fixture lint failed:\n${errors.join('\n')}`);
}

function migrationIssues(files, env = process.env) {
  const issues = []; const versions = new Set();
  const since = Number.parseInt(env.DB_LINT_CONTENT_RULES_SINCE || '202511130000', 10) || 202511130000;
  const rules = [
    [/seed_client/i, 'Client-specific seeding belongs in scripts/data, not migrations.'],
    [/provider_[a-z0-9]+_defaults/, 'Use neutral settings category provider_defaults; avoid provider-specific categories.'],
    [/WHEN\s+p_step\.operation_name\s*=\s*'enqueue_notification'/i, 'Use operation_templates.call_type or step metadata for channel mapping.'],
  ];
  if (!files.length) issues.push('No active migration files');
  for (const file of files) {
    const name = path.basename(file); const version = /^(\d{10,14})_/.exec(name)?.[1];
    if (!/^\d{10,14}_[a-z0-9_-]+\.sql$/i.test(name)) issues.push(`${file}: invalid migration filename`);
    if (version && versions.has(version)) issues.push(`${file}: duplicate migration timestamp ${version}`);
    versions.add(version);
    const body = fs.readFileSync(file, 'utf8');
    for (const message of detectFixtureMarkersInText(body)) issues.push(`${file}: ${message}`);
    if (Number(version?.slice(0, 12)) >= since) {
      for (const [pattern, message] of rules) if (pattern.test(body)) issues.push(`${file}: ${message}`);
    }
  }
  return issues;
}

function invocation(env) {
  assertLoopbackOnly(env, 'database lint');
  if (!env.SUPABASE_CLI_BIN) throw new Error('SUPABASE_CLI_BIN must name the verified CLI');
  const parsed = new URL(env.DATABASE_URL || env.DATABASE_URL_DIRECT || '');
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error('Invalid database lint URL protocol');
  if (['host', 'hostaddr', 'service', 'servicefile'].some(key => parsed.searchParams.has(key))) throw new Error('Database lint URL must specify its loopback host in the authority');
  let password = decodeURIComponent(parsed.password);
  const passwords = parsed.searchParams.getAll('password');
  if (passwords.length > 1 || (password && passwords.length && password !== passwords[0])) throw new Error('Ambiguous database password');
  if (passwords.length) password = passwords[0];
  const sslPasswords = parsed.searchParams.getAll('sslpassword');
  if (sslPasswords.length > 1 || password.includes('\0') || sslPasswords.some(value => value.includes('\0'))) throw new Error('Invalid database password');
  parsed.password = ''; parsed.searchParams.delete('password'); parsed.searchParams.delete('sslpassword');
  // The CLI treats a loopback port outside its configured ports as remote.
  parsed.searchParams.set('sslmode', 'disable');
  const allowed = ['APPDATA', 'CI', 'ComSpec', 'FORCE_COLOR', 'HOME', 'LOCALAPPDATA', 'NO_COLOR',
    'NUMBER_OF_PROCESSORS', 'OS', 'PATH', 'PATHEXT', 'Path', 'PROCESSOR_ARCHITECTURE', 'SystemRoot',
    'TEMP', 'TMP', 'USERPROFILE', 'WINDIR', 'PGSSLMODE', 'PGSSLROOTCERT', 'PGSSLCERT', 'PGSSLKEY', 'PGSSLCRL', 'PGSSLCRLDIR'];
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => allowed.includes(key)));
  if (password) childEnv.PGPASSWORD = password;
  if (sslPasswords.length) childEnv.PGSSLPASSWORD = sslPasswords[0];
  return { command: env.SUPABASE_CLI_BIN, args: ['db', 'lint', '--db-url', parsed.toString(), '--level', 'error', '--fail-on', 'error'], env: childEnv };
}

function isDiagnosticException(exception) {
  return exception && [exception.extension, exception.function, exception.message]
    .every(value => typeof value === 'string' && value.trim().length > 0)
    && typeof exception.sqlState === 'string' && /^[A-Z0-9]{5}$/.test(exception.sqlState);
}

function lintResult(stdout, exitCode, exceptions, ownership) {
  if (!Number.isInteger(exitCode) || exitCode < 0) throw new Error('Database lint did not exit normally');
  const entries = String(stdout).trim() ? JSON.parse(stdout) : [];
  if (!Array.isArray(entries) || entries.some(entry => !entry || typeof entry.function !== 'string'
    || !Array.isArray(entry.issues) || entry.issues.some(issue => !issue || typeof issue.level !== 'string'))) {
    throw new Error('Malformed database lint JSON findings');
  }
  const diagnostics = exceptions.filter(isDiagnosticException);
  const ignored = []; const kept = [];
  for (const entry of entries) {
    const extension = ownership.get(entry.function);
    const ignoredIssues = []; const keptIssues = [];
    for (const issue of entry.issues) {
      const matches = diagnostics.some(exception => exception.extension === extension
        && exception.function === entry.function && exception.sqlState === issue.sqlState
        && exception.message === issue.message);
      (matches ? ignoredIssues : keptIssues).push(issue);
    }
    if (ignoredIssues.length) ignored.push({ ...entry, issues: ignoredIssues });
    if (keptIssues.length) kept.push({ ...entry, issues: keptIssues });
  }
  const hasError = entry => entry.issues.some(issue => /error/i.test(issue.level));
  return { kept, ignored, exitCode: kept.some(hasError) ? 1
    : exitCode === 1 && ignored.some(hasError) ? 0 : exitCode };
}

async function runLint(report) {
  const issues = migrationIssues(listAllActiveMigrations());
  if (issues.length) throw new Error(`Migration lint failed:\n${issues.join('\n')}`);
  const spec = invocation(process.env);
  const exceptions = JSON.parse(fs.readFileSync('config/lint/db-lint-exceptions.json', 'utf8'));
  if (!Array.isArray(exceptions)) throw new Error('Malformed database lint exception registry');
  for (const [index, exception] of exceptions.entries()) {
    if (typeof exception?.migration_duplicate_timestamp === 'string') continue;
    if (!isDiagnosticException(exception) || typeof exception.reason !== 'string' || !exception.reason.trim()) {
      throw new Error(`Malformed database lint exception registry row ${index + 1}`);
    }
  }
  const { Client } = require('pg');
  const client = new Client({ connectionString: process.env.DATABASE_URL || process.env.DATABASE_URL_DIRECT,
    connectionTimeoutMillis: 15000, query_timeout: 15000 });
  client.on('error', error => console.error(sanitize(error.message)));
  let ownership;
  try {
    await client.connect();
    await lintPgtapFixtures(client);
    // The CLI omits argument types. Every linted overload must belong to the same extension.
    const result = await client.query(`
      SELECT n.nspname || '.' || p.proname AS function_name, min(e.extname::text) AS extname
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_catalog.pg_language l ON l.oid = p.prolang
      LEFT JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_proc'::regclass
        AND d.objid = p.oid AND d.objsubid = 0 AND d.deptype = 'e'
        AND d.refclassid = 'pg_catalog.pg_extension'::regclass AND d.refobjsubid = 0
      LEFT JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid
      WHERE l.lanname = 'plpgsql' AND p.prorettype <> 'pg_catalog.trigger'::regtype
      GROUP BY n.nspname, p.proname
      HAVING count(*) = count(e.oid) AND count(DISTINCT e.oid) = 1
    `);
    ownership = new Map(result.rows.map(row => [row.function_name, row.extname]));
  } finally { await client.end(); }
  const result = spawnSync(spec.command, spec.args, { env: spec.env, encoding: 'utf8', windowsHide: true,
    timeout: 540000, maxBuffer: 16 * 1024 * 1024 });
  if (result.stderr) console.error(sanitize(result.stderr));
  if (result.error || result.signal) throw new Error(result.error?.message || `Database lint terminated: ${result.signal}`);
  let outcome;
  try { outcome = lintResult(result.stdout, result.status, exceptions, ownership); }
  catch (error) { console.error(sanitize(result.stdout)); throw error; }
  if (outcome.kept.length) console.log(sanitize(JSON.stringify(outcome.kept, null, 2)));
  console.log(`[db-lint] ${outcome.kept.length} retained findings; ${outcome.ignored.length} existing exceptions; exit ${outcome.exitCode}`);
  Object.assign(report, { ok: outcome.exitCode === 0, exitCode: outcome.exitCode, ignored: outcome.ignored.length,
    findings: outcome.kept.flatMap(entry => entry.issues.map(issue => ({ function: sanitize(entry.function),
      message: sanitize(issue.message || ''), level: sanitize(issue.level), sqlState: issue.sqlState || null }))) });
  process.exitCode = outcome.exitCode;
}

async function main() {
  const report = { ok: false, findings: [] };
  try { await runLint(report); }
  catch (error) { report.failure = sanitize(error.message); throw error; }
  finally {
    fs.mkdirSync('ci-reports', { recursive: true });
    fs.writeFileSync('ci-reports/db-lint.json', JSON.stringify(report, null, 2));
  }
}

if (require.main === module) main().catch(error => { console.error(sanitize(error.message)); process.exitCode = 2; });
module.exports = { migrationIssues, discardedTapResults, invocation, lintResult };
