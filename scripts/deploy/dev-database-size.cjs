#!/usr/bin/env node
// Validates and summarizes the DEV database size report and purge output (JSON lines from psql).
// Usage: dev-database-size.cjs config | report <file> | purge <file>
// report exits 1 at or above the configured fail ratio of the quota and warns at the warn ratio.
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const configPath = join(__dirname, '../../config/dev/database-size.json');

function loadConfig(text = readFileSync(configPath, 'utf8')) {
  const config = JSON.parse(text);
  const { quotaBytes, warnRatio, failRatio, growthSince } = config;
  if (!Number.isSafeInteger(quotaBytes) || quotaBytes <= 0
    || !(warnRatio > 0 && warnRatio < failRatio && failRatio <= 1)
    || !/^\d{4}-\d{2}-\d{2}$/.test(growthSince) || Number.isNaN(Date.parse(`${growthSince}T00:00:00Z`))) {
    throw new Error('invalid DEV database size configuration');
  }
  return config;
}

function parseLines(text) {
  return text.split('\n').filter(line => line.trim()).map(line => {
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      // Parser messages can quote the input, so report a fixed reason.
      throw new Error('invalid report line');
    }
    if (!value || typeof value !== 'object' || typeof value.section !== 'string') throw new Error('invalid report line');
    return value;
  });
}

const isBytes = value => Number.isSafeInteger(value) && value >= 0;
const mb = bytes => `${(bytes / 1e6).toFixed(2)} MB`;

function evaluate(bytes, config) {
  const ratio = bytes / config.quotaBytes;
  const level = ratio >= config.failRatio ? 'fail' : ratio >= config.warnRatio ? 'warn' : 'ok';
  return { ratio, level };
}

function summarizeReport(lines, config) {
  const database = lines.filter(line => line.section === 'database');
  if (database.length !== 1 || !isBytes(database[0].database_bytes)) throw new Error('missing database size');
  const required = ['tables', 'partitioned', 'indexes', 'audit_writers'];
  for (const section of required) {
    const found = lines.filter(line => line.section === section);
    if (found.length !== 1 || !Array.isArray(found[0].rows)) throw new Error(`missing ${section} section`);
  }
  const section = name => lines.find(line => line.section === name).rows;
  const bytes = database[0].database_bytes;
  const { ratio, level } = evaluate(bytes, config);
  const out = [
    `DEV_DATABASE_SIZE bytes=${bytes} quota_bytes=${config.quotaBytes} ratio=${ratio.toFixed(4)} level=${level}`,
    '',
    `Database ${mb(bytes)} of ${mb(config.quotaBytes)} (${(ratio * 100).toFixed(1)}%). Warn at ${config.warnRatio * 100}%, fail at ${config.failRatio * 100}%.`,
  ];
  if (database[0].wal_bytes != null) out.push(`WAL ${mb(database[0].wal_bytes)}.`);
  out.push('', '| Table or partition | Total | Heap | Indexes | TOAST | Rows (est.) | Dead rows | Last vacuum |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const row of section('tables')) {
    const vacuumed = [row.last_vacuum, row.last_autovacuum].filter(Boolean).sort().at(-1) ?? 'never';
    out.push(`| ${row.relation} | ${mb(row.total_bytes)} | ${mb(row.table_bytes)} | ${mb(row.index_bytes)} | ${mb(row.toast_bytes)} | ${row.live_rows_estimate ?? ''} | ${row.dead_rows ?? ''} | ${vacuumed} |`);
  }
  out.push('', '| Partitioned table | Partitions | Total |', '| --- | ---: | ---: |');
  for (const row of section('partitioned')) out.push(`| ${row.relation} | ${row.partitions} | ${mb(row.total_bytes ?? 0)} |`);
  out.push('', '| Index | Table | Size |', '| --- | --- | ---: |');
  for (const row of section('indexes')) out.push(`| ${row.index} | ${row.relation} | ${mb(row.bytes)} |`);
  out.push('', `| Rows per UTC day since ${config.growthSince} | Column | Days | Rows | Max per day |`, '| --- | --- | ---: | ---: | ---: |');
  for (const row of lines.filter(line => line.section === 'growth')) {
    const counts = row.days.map(day => day.rows);
    out.push(`| ${row.relation} | ${row.column} | ${counts.length} | ${counts.reduce((a, b) => a + b, 0)} | ${Math.max(0, ...counts)} |`);
  }
  out.push('', `| Audit writer since ${config.growthSince} | Operation | Rows | Stored |`, '| --- | --- | ---: | ---: |');
  for (const row of section('audit_writers')) out.push(`| ${row.table} | ${row.op} | ${row.rows} | ${mb(row.stored_bytes)} |`);
  return { level, text: out.join('\n') };
}

function summarizePurge(lines) {
  const sizes = lines.filter(line => line.section === 'size');
  const purges = lines.filter(line => line.section === 'purge');
  const leftovers = lines.filter(line => line.section === 'fixture_leftovers');
  if (sizes.length !== 2 || sizes[0].phase !== 'before' || sizes[1].phase !== 'after'
    || !sizes.every(size => isBytes(size.database_bytes) && typeof size.apply === 'boolean')
    || purges.length !== 1 || leftovers.length !== 1) {
    throw new Error('incomplete purge output');
  }
  const [before, after] = sizes;
  const [purge] = purges;
  if (!purges.every(row => isBytes(row.matched) && isBytes(row.deleted) && (before.apply || row.deleted === 0))) {
    throw new Error('invalid purge counts');
  }
  return [
    `DEV_DATABASE_PURGE apply=${before.apply} before_bytes=${before.database_bytes} after_bytes=${after.database_bytes}`,
    `${purge.target}: removed_fixture_tenants=${purge.removed_fixture_tenants} matched=${purge.matched} deleted=${purge.deleted}`,
    `live_fixture_tenants=${leftovers[0].live_fixture_tenants}`,
  ].join('\n');
}

function main(argv) {
  const [command, file] = argv;
  const config = loadConfig();
  if (command === 'config') {
    process.stdout.write(`${config.growthSince}\n`);
    return 0;
  }
  const lines = parseLines(readFileSync(file, 'utf8'));
  if (command === 'purge') {
    process.stdout.write(`${summarizePurge(lines)}\n`);
    return 0;
  }
  if (command !== 'report') throw new Error('unknown command');
  const { level, text } = summarizeReport(lines, config);
  process.stdout.write(`${text}\n`);
  if (level === 'warn') process.stdout.write('::warning::DEV database size is at or above the warn ratio of its quota\n');
  if (level === 'fail') process.stdout.write('::error::DEV database size is at or above the fail ratio of its quota\n');
  return level === 'fail' ? 1 : 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stdout.write(`DEV_DATABASE_SIZE=UNREADABLE reason=${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { evaluate, loadConfig, parseLines, summarizePurge, summarizeReport };
