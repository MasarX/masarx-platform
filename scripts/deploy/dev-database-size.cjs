#!/usr/bin/env node
// DEV database size check and purge helper for .github/workflows/dev-database-size.yml (#1534).
// Usage:
//   config <path>              print one configured number or string, for example purge.rewriteBatchRows
//   disk <metrics-file> [purge] print the disk JSON line from the provider's Prometheus metrics (or unreadable)
//   reserve <preview-json>     print the disk and WAL budgets for the survivor rewrite
//   headroom <disk-json> <reserve-bytes>
//                              print free bytes below the read-only mark; exit 0 when at least the reserve, 3 when
//                              lower and 2 when the disk figure is unreadable
//   report <jsonl-file>        summarize the size report; exit 1 at or above a fail ratio
//   purge <jsonl-file>         summarize the purge output
//   receipt <jsonl-file>       summarize a recovered purge receipt
// The quota, disk thresholds and purge limits live only in config/dev/database-size.json.
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const configPath = join(__dirname, '../../config/dev/database-size.json');
const ratio = value => typeof value === 'number' && value > 0 && value <= 1;
const positive = value => Number.isSafeInteger(value) && value > 0;

function loadConfig(text = readFileSync(configPath, 'utf8')) {
  const config = JSON.parse(text);
  const { quotaBytes, warnRatio, failRatio, growthSince, disk, report, purge } = config;
  const purgeKeys = ['previewStatementSeconds', 'rewriteStatementSeconds', 'reserveBytes', 'copyRowOverheadBytes',
    'copyLeafOverheadBytes', 'rewriteBatchRows', 'rewriteBatchPayloadBytes', 'scopeRows', 'maxLeaves', 'maxPhaseReadings',
    'workMemKiB', 'maintenanceWorkMemKiB', 'spillBytes'];
  if (!positive(quotaBytes) || !ratio(warnRatio) || !ratio(failRatio) || warnRatio >= failRatio
    || !/^\d{4}-\d{2}-\d{2}$/.test(growthSince) || Number.isNaN(Date.parse(`${growthSince}T00:00:00Z`))
    || !Array.isArray(disk?.mountpoints) || !disk.mountpoints.length
    || !disk.mountpoints.every(point => typeof point === 'string' && /^\/[\w/-]*$/.test(point))
    || ![disk.warnRatio, disk.failRatio, disk.readOnlyRatio].every(ratio)
    || !(disk.warnRatio < disk.failRatio && disk.failRatio < disk.readOnlyRatio)
    || !positive(report?.statementSeconds) || !purgeKeys.every(key => positive(purge?.[key]))
    // Leave room in the 1 MiB step summary for the plan, receipt and final report.
    || purge.maxPhaseReadings * 200 > 900_000
    || purge.spillBytes < Math.max(purge.scopeRows * 8192, 2 * purge.maintenanceWorkMemKiB * 1024,
      4 * purge.workMemKiB * 1024)) {
    throw new Error('invalid DEV database size configuration');
  }
  return config;
}

function configValue(config, path) {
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
function diskFromMetrics(text, config, purge = false) {
  const series = new Map();
  for (const line of text.split('\n')) {
    const match = /^node_filesystem_(size|avail)_bytes\{([^}]*)\}\s+(\S+)/.exec(line);
    if (!match) continue;
    const labels = Object.fromEntries([...match[2].matchAll(/(\w+)="([^"]*)"/g)].map(([, key, value]) => [key, value]));
    const { mountpoint, service_type: service } = labels;
    if ((service !== undefined && service !== 'db') || !config.disk.mountpoints.includes(mountpoint)) continue;
    const key = JSON.stringify(Object.entries(labels).sort());
    if (!series.has(key)) series.set(key, { mountpoint });
    const sample = series.get(key);
    const metric = match[1];
    const bytes = Number(match[3]);
    sample[metric] = Object.hasOwn(sample, metric) || !isBytes(bytes) ? null : bytes;
  }
  // The first configured mount is the database volume. Only the report may fall back.
  const mounts = purge ? config.disk.mountpoints.slice(0, 1) : config.disk.mountpoints;
  for (const mountpoint of mounts) {
    const samples = [...series.values()].filter(sample => sample.mountpoint === mountpoint);
    const [sample] = samples;
    if (samples.length === 1 && positive(sample.size) && isBytes(sample.avail) && sample.avail <= sample.size) {
      return { section: 'disk', mountpoint, size_bytes: sample.size, avail_bytes: sample.avail };
    }
  }
  return { section: 'disk', unreadable: true };
}

// Existing WAL is already counted in disk usage. The transaction guard carries the remaining
// rewrite budget forward between phases. The preflight only needs to admit one bounded batch,
// so it must not reserve the whole rewrite or the provider's max_wal_size.
function rewriteReserve(preview, config) {
  if (!isBytes(preview?.copy_bytes) || !isBytes(preview.wal_bytes) || !isBytes(preview.wal_insert_bytes)
    || !positive(preview.wal_segment_bytes)) throw new Error('missing rewrite size or WAL readings');
  const batchCopyBytes = 2 * config.purge.rewriteBatchPayloadBytes
    + config.purge.rewriteBatchRows * config.purge.copyRowOverheadBytes
    + config.purge.copyLeafOverheadBytes;
  // Bound full-page images, index WAL and segment allocation for the next restore batch.
  const batchWalBytes = 4 * config.purge.rewriteBatchPayloadBytes + 2 * preview.wal_segment_bytes;
  const reserveBytes = batchCopyBytes + batchWalBytes + config.purge.spillBytes + config.purge.reserveBytes;
  if (!isBytes(reserveBytes)) throw new Error('invalid rewrite reserve');
  // Keep a leaf allowance for catalog, index and receipt allocation in the total transaction budget.
  const copyLimit = preview.copy_bytes + config.purge.copyLeafOverheadBytes;
  const walLimit = 2 * copyLimit + 2 * preview.wal_segment_bytes;
  return { batch_copy_bytes: batchCopyBytes, batch_wal_bytes: batchWalBytes,
    copy_limit: copyLimit, wal_limit: walLimit, reserve_bytes: reserveBytes };
}

function headroom(disk, reserveBytes, config) {
  if (!disk || disk.unreadable || !positive(disk.size_bytes) || !isBytes(disk.avail_bytes)
    || disk.avail_bytes > disk.size_bytes) {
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

function summarizeReceipt({ run_id, deleted, leaves, oldest, newest, cutoff }) {
  const datePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?\+00:00$/;
  if (![run_id, deleted, leaves].every(positive) || ![oldest, newest, cutoff].every(value =>
    typeof value === 'string' && datePattern.test(value) && Number.isFinite(Date.parse(value)))
    || Date.parse(oldest) > Date.parse(newest) || Date.parse(newest) > Date.parse(cutoff)) {
    throw new Error('invalid rewrite receipt');
  }
  return `rewritten_leaves=${leaves} deleted=${deleted} oldest=${oldest} newest=${newest} cutoff=${cutoff} run_id=${run_id}`;
}

// The bounded sets in dev-database-purge-scope.sql, in the order of its completeness check.
const scopeInputs = ['fixture_events', 'tenant_children', 'fixture_senders', 'identity_history',
  'scope_relations', 'subject_events', 'young_scopes'];

// Print only known input names and sizes within the bound, never other stop fields.
function scopeLimitText({ scope_rows: limit, inputs }) {
  if (!positive(limit) || !inputs || typeof inputs !== 'object' || Array.isArray(inputs)
    || Object.keys(inputs).length !== scopeInputs.length
    || !scopeInputs.every(name => isBytes(inputs[name]) && inputs[name] <= limit + 1)) return ' inputs=unreadable';
  const exceeded = scopeInputs.filter(name => inputs[name] > limit);
  return ` scope_rows=${limit} exceeded=${exceeded.join(',') || 'none'}`
    + ` rows=${scopeInputs.map(name => `${name}:${inputs[name]}`).join(',')}`;
}

function summarizePurge(lines) {
  const stops = lines.filter(line => line.section === 'stop');
  const stopMessage = stop => `stopped: ${stop.reason}${stop.free_bytes === undefined ? '' : ` free_bytes=${stop.free_bytes}`}`
    + (stop.reserve_bytes === undefined ? '' : ` reserve_bytes=${stop.reserve_bytes} wal_used_bytes=${stop.wal_used_bytes}`)
    + (stop.next_wal_bytes === undefined ? '' : ` next_wal_bytes=${stop.next_wal_bytes}`)
    + (stop.run_id === undefined ? '' : ` run_id=${stop.run_id}`)
    + (stop.reason === 'fixture-scope-limit' ? scopeLimitText(stop) : '');
  if (stops.length && !lines.some(line => line.section === 'preview')) {
    return { stopped: true, text: stops.map(stopMessage).join('\n') };
  }
  const preview = one(lines, 'preview');
  const { apply } = one(lines, 'purge');
  if (typeof apply !== 'boolean' || !['matched', 'leaves', 'copy_bytes', 'database_bytes'].every(key => isBytes(preview[key]))) {
    throw new Error('incomplete purge output');
  }
  const rewrites = lines.filter(line => line.section === 'rewrite');
  if (rewrites.length > 1 || (rewrites.length && !apply)
    || !rewrites.every(row => row.deleted === preview.matched && row.leaves === preview.leaves &&
      row.oldest === preview.oldest && row.newest === preview.newest && Date.parse(row.cutoff) === preview.cutoff_epoch * 1000)) {
    throw new Error('invalid rewrite counts or range');
  }
  if (!isBytes(preview.cutoff_epoch) || !/^[a-f0-9]{64}$/.test(preview.plan_id)) throw new Error('invalid preview plan');
  if (apply && preview.matched > 0 && !rewrites.length && !stops.length) throw new Error('missing rewrite receipt');
  const checks = lines.filter(line => line.section === 'headroom');
  const out = [
    `DEV_DATABASE_PURGE apply=${apply} read_only_mode=${preview.read_only_default} database_bytes=${preview.database_bytes}`,
    `matched=${preview.matched} leaves=${preview.leaves} removed_fixture_tenants=${preview.removed_fixture_tenants} copy_bytes=${preview.copy_bytes} wal_bytes=${preview.wal_bytes}`,
    `preview_token=${preview.cutoff_epoch}.${preview.plan_id} oldest=${preview.oldest ?? 'none'} newest=${preview.newest ?? 'none'}`,
  ];
  for (const check of checks) {
    out.push(check.unreadable ? `headroom unreadable reserve_bytes=${check.reserve_bytes}`
      : `headroom free_bytes=${check.free_bytes} reserve_bytes=${check.reserve_bytes} ok=${check.ok}`);
  }
  const phases = lines.filter(row => row.section === 'phase' || row.phase !== undefined);
  const actions = ['scratch_create', 'scratch_copy', 'leaf_truncate', 'restore', 'scratch_drop', 'receipt', 'commit_check'];
  if (phases.length > loadConfig().purge.maxPhaseReadings) throw new Error('too many rewrite readings');
  for (const [index, row] of phases.entries()) {
    if (!apply || !actions.includes(row.phase) || row.ordinal !== index + 1 ||
      !Number.isSafeInteger(row.free_bytes) || !Number.isSafeInteger(row.reserve_bytes) ||
      !isBytes(row.wal_used_bytes) || !positive(row.next_wal_bytes) ||
      !((row.section === 'phase' && row.admitted === true) ||
        (row.section === 'stop' && row.admitted === false && row.reason === 'rewrite-disk-or-wal-limit' &&
         index === phases.length - 1))) throw new Error('invalid rewrite reading');
    out.push(`phase=${row.phase} ordinal=${row.ordinal} admitted=${row.admitted} free_bytes=${row.free_bytes}`
      + ` reserve_bytes=${row.reserve_bytes} wal_used_bytes=${row.wal_used_bytes} next_wal_bytes=${row.next_wal_bytes}`);
  }
  if (rewrites.length && preview.phase_count !== undefined && phases.length !== preview.phase_count) {
    stops.push({ reason: 'rewrite-readings-incomplete' });
  }
  for (const row of rewrites) out.push(summarizeReceipt(row));
  for (const stop of stops) out.push(stopMessage(stop));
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
    write(JSON.stringify(diskFromMetrics(readFileSync(args[0], 'utf8'), config, args[1] === 'purge')));
    return 0;
  }
  if (command === 'reserve') {
    write(JSON.stringify(rewriteReserve(parseLines(args[0])[0], config)));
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
  if (command === 'receipt') {
    write(summarizeReceipt(one(lines, 'rewrite')));
    return 0;
  }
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
  rewriteReserve,
};
