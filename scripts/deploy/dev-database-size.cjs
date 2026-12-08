#!/usr/bin/env node
// DEV database size check and purge helper for .github/workflows/dev-database-size.yml (#1534).
// Usage:
//   config <path>              print one configured number or string, for example purge.batchRows, or targetBytes
//   disk <metrics-file>        print the disk JSON line from the provider's Prometheus metrics (or unreadable)
//   reserve <preview-json>     print the WAL reserve every write step needs below the read-only mark
//   headroom <disk-json> <reserve-bytes>
//                              print free bytes below the read-only mark; exit 0 when at least the reserve, 3 when
//                              lower and 2 when the disk figure is unreadable
//   report <jsonl-file>        summarize the size report; exit 1 at or above a fail ratio
//   purge <jsonl-file>         summarize the purge output
// The quota, disk thresholds and purge limits live only in config/dev/database-size.json.
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const configPath = join(__dirname, '../../config/dev/database-size.json');
const ratio = value => typeof value === 'number' && value > 0 && value <= 1;
const positive = value => Number.isSafeInteger(value) && value > 0;

function loadConfig(text = readFileSync(configPath, 'utf8')) {
  const config = JSON.parse(text);
  const { quotaBytes, warnRatio, failRatio, growthSince, disk, report, purge } = config;
  const purgeKeys = ['previewStatementSeconds', 'windowHours', 'batchRows', 'maxBatches', 'reserveBytes', 'batchStatementSeconds',
    'vacuumStatementSeconds', 'vacuumFullBytesPerSecond', 'vacuumFullMinSeconds', 'vacuumFullMaxSeconds'];
  if (!positive(quotaBytes) || !ratio(warnRatio) || !ratio(failRatio) || warnRatio >= failRatio
    || !/^\d{4}-\d{2}-\d{2}$/.test(growthSince) || Number.isNaN(Date.parse(`${growthSince}T00:00:00Z`))
    || !Array.isArray(disk?.mountpoints) || !disk.mountpoints.length
    || !disk.mountpoints.every(point => typeof point === 'string' && /^\/[\w/-]*$/.test(point))
    || ![disk.warnRatio, disk.failRatio, disk.readOnlyRatio].every(ratio)
    || !(disk.warnRatio < disk.failRatio && disk.failRatio < disk.readOnlyRatio)
    || !positive(report?.statementSeconds) || !purgeKeys.every(key => positive(purge?.[key]))
    || purge.vacuumFullMinSeconds > purge.vacuumFullMaxSeconds) {
    throw new Error('invalid DEV database size configuration');
  }
  return config;
}

function configValue(config, path) {
  // The purge stops VACUUM FULL once the database is back under the fail ratio of the quota.
  if (path === 'targetBytes') return Math.floor(config.quotaBytes * config.failRatio);
  const value = path.split('.').reduce((node, key) => (node && Object.hasOwn(node, key) ? node[key] : undefined), config);
  if (typeof value !== 'number' && typeof value !== 'string') throw new Error('unknown configuration path');
  return value;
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

// Reads node_filesystem_{size,avail}_bytes for the database service from the provider's metrics endpoint output.
function diskFromMetrics(text, config) {
  const values = {};
  for (const line of text.split('\n')) {
    const match = /^node_filesystem_(size|avail)_bytes\{([^}]*)\}\s+(\S+)/.exec(line);
    if (!match) continue;
    const labels = Object.fromEntries([...match[2].matchAll(/(\w+)="([^"]*)"/g)].map(([, key, value]) => [key, value]));
    if (labels.service_type !== undefined && labels.service_type !== 'db') continue;
    const bytes = Number(match[3]);
    if (!Number.isFinite(bytes) || bytes < 0) continue;
    (values[labels.mountpoint] ??= {})[match[1]] = Math.round(bytes);
  }
  const mountpoint = config.disk.mountpoints.find(point => values[point]?.size > 0 && values[point].avail !== undefined);
  if (!mountpoint) return { section: 'disk', unreadable: true };
  const { size, avail } = values[mountpoint];
  return { section: 'disk', mountpoint, size_bytes: size, avail_bytes: Math.min(avail, size) };
}

// Room a write step needs below the read-only mark for the WAL it may add: max_wal_size less the WAL already on disk
// (the disk figure counts it), plus the configured reserve. Without a WAL reading the whole max_wal_size counts.
function walReserve(preview, config) {
  if (!isBytes(preview?.max_wal_bytes)) throw new Error('missing max_wal_bytes');
  const onDisk = isBytes(preview.wal_bytes) ? preview.wal_bytes : 0;
  return Math.max(0, preview.max_wal_bytes - onDisk) + config.purge.reserveBytes;
}

function headroom(disk, reserveBytes, config) {
  if (!disk || disk.unreadable || !isBytes(disk.size_bytes) || !isBytes(disk.avail_bytes)) {
    return { section: 'headroom', unreadable: true, reserve_bytes: reserveBytes, ok: false };
  }
  const used = disk.size_bytes - disk.avail_bytes;
  const free = Math.floor(disk.size_bytes * config.disk.readOnlyRatio) - used;
  return { section: 'headroom', free_bytes: free, reserve_bytes: reserveBytes, used_bytes: used, ok: free >= reserveBytes };
}

const isBytes = value => Number.isSafeInteger(value) && value >= 0;
const mb = bytes => `${(bytes / 1e6).toFixed(2)} MB`;
const levels = ['ok', 'warn', 'fail'];

function evaluate(bytes, config) {
  const share = bytes / config.quotaBytes;
  const level = share >= config.failRatio ? 'fail' : share >= config.warnRatio ? 'warn' : 'ok';
  return { ratio: share, level };
}

// An unreadable disk figure fails: the daily run reaches people only by failing, and disk use caused the 2 Dec outage.
function evaluateDisk(disk, config) {
  if (!disk || disk.unreadable) return { level: 'fail', unreadable: true };
  const share = (disk.size_bytes - disk.avail_bytes) / disk.size_bytes;
  const level = share >= config.disk.failRatio ? 'fail' : share >= config.disk.warnRatio ? 'warn' : 'ok';
  return { ratio: share, level };
}

function one(lines, section) {
  const found = lines.filter(line => line.section === section);
  if (found.length !== 1) throw new Error(`missing ${section} section`);
  return found[0];
}

function summarizeReport(lines, config) {
  const { full } = one(lines, 'report');
  if (typeof full !== 'boolean') throw new Error('missing report section');
  const database = one(lines, 'database');
  if (!isBytes(database.database_bytes)) throw new Error('missing database size');
  const sections = ['tables', 'partitioned', 'indexes', ...(full ? ['audit_writers'] : [])];
  for (const section of sections) {
    if (!Array.isArray(one(lines, section).rows)) throw new Error(`missing ${section} section`);
  }
  const rows = name => one(lines, name).rows;
  const bytes = database.database_bytes;
  const quota = evaluate(bytes, config);
  const disk = lines.filter(line => line.section === 'disk').at(-1);
  const diskLevel = evaluateDisk(disk, config);
  const level = levels[Math.max(levels.indexOf(quota.level), levels.indexOf(diskLevel.level))];
  const diskText = diskLevel.unreadable ? 'unreadable'
    : `${disk.size_bytes - disk.avail_bytes}/${disk.size_bytes} ratio=${diskLevel.ratio.toFixed(4)}`;
  const out = [
    `DEV_DATABASE_SIZE bytes=${bytes} quota_bytes=${config.quotaBytes} ratio=${quota.ratio.toFixed(4)} level=${level}`,
    `DEV_DATABASE_DISK ${diskText} level=${diskLevel.level}`,
    '',
    `Database ${mb(bytes)} of ${mb(config.quotaBytes)} (${(quota.ratio * 100).toFixed(1)}%). Warn at ${config.warnRatio * 100}%, fail at ${config.failRatio * 100}%.`,
    diskLevel.unreadable
      ? 'Disk usage could not be read from the provider metrics.'
      : `Disk ${mb(disk.size_bytes - disk.avail_bytes)} of ${mb(disk.size_bytes)} (${(diskLevel.ratio * 100).toFixed(1)}%). Warn at ${config.disk.warnRatio * 100}%, fail at ${config.disk.failRatio * 100}%; the provider sets read-only mode at ${config.disk.readOnlyRatio * 100}%.`,
  ];
  if (database.wal_bytes != null) out.push(`WAL ${mb(database.wal_bytes)}.`);
  out.push('', '| Table or partition | Total | Heap | Indexes | TOAST | Rows (est.) | Dead rows | Last vacuum |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const row of rows('tables')) {
    const vacuumed = [row.last_vacuum, row.last_autovacuum].filter(Boolean).sort().at(-1) ?? 'never';
    out.push(`| ${row.relation} | ${mb(row.total_bytes)} | ${mb(row.table_bytes)} | ${mb(row.index_bytes)} | ${mb(row.toast_bytes)} | ${row.live_rows_estimate ?? ''} | ${row.dead_rows ?? ''} | ${vacuumed} |`);
  }
  out.push('', '| Partitioned table | Partitions | Total |', '| --- | ---: | ---: |');
  for (const row of rows('partitioned')) out.push(`| ${row.relation} | ${row.partitions} | ${mb(row.total_bytes ?? 0)} |`);
  out.push('', '| Index | Table | Size |', '| --- | --- | ---: |');
  for (const row of rows('indexes')) out.push(`| ${row.index} | ${row.relation} | ${mb(row.bytes)} |`);
  if (full) {
    out.push('', `| Rows per UTC day since ${config.growthSince} | Column | Days | Rows | Max per day |`, '| --- | --- | ---: | ---: | ---: |');
    for (const row of lines.filter(line => line.section === 'growth')) {
      const counts = row.days.map(day => day.rows);
      out.push(`| ${row.relation} | ${row.column} | ${counts.length} | ${counts.reduce((a, b) => a + b, 0)} | ${Math.max(0, ...counts)} |`);
    }
    out.push('', `| Audit writer since ${config.growthSince} | Operation | Rows | Stored |`, '| --- | --- | ---: | ---: |');
    for (const row of rows('audit_writers')) out.push(`| ${row.table} | ${row.op} | ${row.rows} | ${mb(row.stored_bytes)} |`);
  }
  return { level, text: out.join('\n') };
}

function summarizePurge(lines) {
  const preview = one(lines, 'preview');
  const { apply } = one(lines, 'purge');
  if (typeof apply !== 'boolean' || !['matched_scoped', 'matched_identity', 'database_bytes'].every(key => isBytes(preview[key]))) {
    throw new Error('incomplete purge output');
  }
  const batches = lines.filter(line => line.section === 'batch');
  if (!batches.every(batch => isBytes(batch.deleted)) || (!apply && batches.length)) throw new Error('invalid purge counts');
  const deleted = batches.reduce((total, batch) => total + batch.deleted, 0);
  const vacuums = lines.filter(line => line.section === 'vacuum' && line.phase === 'after');
  const before = new Map(lines.filter(line => line.section === 'vacuum' && line.phase === 'before')
    .map(line => [`${line.relation}:${line.full}`, line.bytes]));
  const stops = lines.filter(line => line.section === 'stop');
  const notes = lines.filter(line => line.section === 'note');
  const checks = lines.filter(line => line.section === 'headroom');
  const out = [
    `DEV_DATABASE_PURGE apply=${apply} read_only_mode=${preview.read_only_default} database_bytes=${preview.database_bytes}`,
    `matched_scoped=${preview.matched_scoped} matched_identity=${preview.matched_identity} removed_fixture_tenants=${preview.removed_fixture_tenants} live_fixture_tenants=${preview.live_fixture_tenants}`,
    `batches=${batches.length} deleted=${deleted}`,
  ];
  for (const check of checks) {
    out.push(check.unreadable ? `headroom unreadable reserve_bytes=${check.reserve_bytes}`
      : `headroom free_bytes=${check.free_bytes} reserve_bytes=${check.reserve_bytes} ok=${check.ok}`);
  }
  if (vacuums.length) {
    out.push('', '| Leaf | Mode | Before | After | Dead rows |', '| --- | --- | ---: | ---: | ---: |');
    for (const row of vacuums) {
      out.push(`| ${row.relation} | ${row.full ? 'FULL' : 'plain'} | ${mb(before.get(`${row.relation}:${row.full}`) ?? 0)} | ${mb(row.bytes)} | ${row.dead_rows ?? ''} |`);
    }
  }
  for (const note of notes) out.push(`note: ${note.reason}${note.relation ? ` ${note.relation}` : ''}`);
  for (const stop of stops) out.push(`stopped: ${stop.reason}${stop.free_bytes === undefined ? '' : ` free_bytes=${stop.free_bytes}`}`);
  return { stopped: stops.length > 0, text: out.join('\n') };
}

function main(argv) {
  const [command, ...args] = argv;
  const config = loadConfig();
  const write = text => process.stdout.write(`${text}\n`);
  if (command === 'config') {
    write(String(configValue(config, args[0])));
    return 0;
  }
  if (command === 'disk') {
    write(JSON.stringify(diskFromMetrics(readFileSync(args[0], 'utf8'), config)));
    return 0;
  }
  if (command === 'reserve') {
    write(String(walReserve(parseLines(args[0])[0], config)));
    return 0;
  }
  if (command === 'headroom') {
    const reserve = Number(args[1]);
    if (!isBytes(reserve)) throw new Error('invalid reserve');
    const [disk] = parseLines(args[0]);
    const result = headroom(disk, reserve, config);
    write(JSON.stringify(result));
    return result.unreadable ? 2 : result.ok ? 0 : 3;
  }
  const lines = parseLines(readFileSync(args[0], 'utf8'));
  if (command === 'purge') {
    const { stopped, text } = summarizePurge(lines);
    write(text);
    return stopped ? 1 : 0;
  }
  if (command !== 'report') throw new Error('unknown command');
  const { level, text } = summarizeReport(lines, config);
  write(text);
  if (level === 'warn') write('::warning::DEV database or disk size is at or above its warn ratio');
  if (level === 'fail') write('::error::DEV database or disk size is at or above its fail ratio');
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

module.exports = {
  configValue, diskFromMetrics, evaluate, evaluateDisk, headroom, loadConfig, parseLines, summarizePurge, summarizeReport,
  walReserve,
};
