const { readFileSync } = require('node:fs');
const path = require('node:path');
const yaml = require('yaml');
const size = require('../../../scripts/deploy/dev-database-size.cjs');
const { devConsoleFixture, devLabelFixture } = require('../../../scripts/deploy/dev-synthetic-fixture.cjs');

const root = path.resolve(__dirname, '../../..');
const read = file => readFileSync(path.join(root, file), 'utf8');
const statements = file => read(file).replace(/--[^\n]*/g, '');
const config = size.loadConfig();
const gb = 2e9;

function report(databaseBytes, { full = true, disk = { section: 'disk', mountpoint: '/data', size_bytes: gb, avail_bytes: gb / 2 } } = {}) {
  return [
    { section: 'report', full },
    { section: 'database', database_bytes: databaseBytes, wal_bytes: null, schemas: [] },
    { section: 'tables', rows: [{
      relation: 'public.audit_table_changes_2026_12', partition_root: 'public.audit_table_changes',
      total_bytes: 3e8, table_bytes: 2e8, index_bytes: 5e7, toast_bytes: 5e7, live_rows_estimate: 1000,
      dead_rows: 10, last_vacuum: null, last_autovacuum: '2026-12-07T00:00:00+00:00',
    }] },
    { section: 'partitioned', rows: [{ relation: 'public.audit_table_changes', partitions: 2, total_bytes: 3e8 }] },
    { section: 'indexes', rows: [{ index: 'public.audit_pk', relation: 'public.audit_table_changes_2026_12', bytes: 1e7 }] },
    ...(full ? [
      { section: 'growth', relation: 'public.audit_table_changes_2026_12', column: 'created_at',
        days: [{ day: '2026-12-01', rows: 40 }, { day: '2026-12-02', rows: 60 }] },
      { section: 'audit_writers', rows: [{ table: 'settings', op: 'INSERT', rows: 90, stored_bytes: 1e6 }] },
    ] : []),
    ...(disk ? [disk] : []),
  ];
}

test('the size configuration is valid, warns before it fails and stays below the read-only mark', () => {
  expect(config.warnRatio).toBe(0.7);
  expect(config.failRatio).toBe(0.9);
  expect(config.disk.failRatio).toBeLessThan(config.disk.readOnlyRatio);
  expect(size.configValue(config, 'targetBytes')).toBe(450_000_000);
  expect(size.configValue(config, 'purge.batchRows')).toBe(config.purge.batchRows);
  expect(() => size.configValue(config, 'purge')).toThrow('unknown configuration path');
  expect(() => size.loadConfig(JSON.stringify({ ...config, warnRatio: 0.95 }))).toThrow('invalid');
  expect(() => size.loadConfig(JSON.stringify({ ...config, growthSince: '12 Nov' }))).toThrow('invalid');
  expect(() => size.loadConfig(JSON.stringify({ ...config, disk: { ...config.disk, failRatio: 0.96 } }))).toThrow('invalid');
  expect(() => size.loadConfig(JSON.stringify({ ...config, purge: { ...config.purge, batchRows: 0 } }))).toThrow('invalid');
});

test.each([
  [0.69, 'ok'],
  [0.7, 'warn'],
  [0.89, 'warn'],
  [0.9, 'fail'],
])('a database at %s of the quota is %s', (ratio, level) => {
  const bytes = Math.round(config.quotaBytes * ratio);
  expect(size.evaluate(bytes, config).level).toBe(level);
  const summary = size.summarizeReport(report(bytes), config);
  expect(summary.level).toBe(level);
  expect(summary.text).toContain(`DEV_DATABASE_SIZE bytes=${bytes} quota_bytes=${config.quotaBytes}`);
  expect(summary.text).toContain('| public.audit_table_changes_2026_12 | created_at | 2 | 100 | 60 |');
  expect(summary.text).toContain('| settings | INSERT | 90 | 1.00 MB |');
});

test.each([
  [0.79, 'ok'],
  [0.8, 'warn'],
  [0.9, 'fail'],
])('a disk at %s used is %s, even with the database under its quota', (used, level) => {
  const disk = { section: 'disk', mountpoint: '/data', size_bytes: gb, avail_bytes: Math.round(gb * (1 - used)) };
  const summary = size.summarizeReport(report(1e8, { disk }), config);
  expect(summary.level).toBe(level);
  expect(summary.text).toContain(`DEV_DATABASE_DISK ${gb - disk.avail_bytes}/${gb}`);
});

test('an unreadable or missing disk figure fails the check', () => {
  const summary = size.summarizeReport(report(1e8, { disk: { section: 'disk', unreadable: true } }), config);
  expect(summary.level).toBe('fail');
  expect(summary.text).toContain('DEV_DATABASE_DISK unreadable level=fail');
  expect(size.summarizeReport(report(1e8, { disk: null }), config).level).toBe('fail');
});

test('the daily summary report needs no growth or audit ledger scan', () => {
  const summary = size.summarizeReport(report(1e8, { full: false }), config);
  expect(summary.level).toBe('ok');
  expect(summary.text).not.toContain('Audit writer');
  expect(() => size.summarizeReport(report(1e8).filter(line => line.section !== 'audit_writers'), config))
    .toThrow('missing audit_writers section');
});

test('an incomplete report is rejected', () => {
  expect(() => size.summarizeReport(report(1).filter(line => line.section !== 'indexes'), config))
    .toThrow('missing indexes section');
  expect(() => size.summarizeReport(report(1).filter(line => line.section !== 'report'), config))
    .toThrow('missing report section');
  expect(() => size.parseLines('{"section":"database"\n')).toThrow('invalid report line');
});

test('the disk figure comes from the database filesystem in the provider metrics', () => {
  const metrics = [
    '# TYPE node_filesystem_size_bytes gauge',
    'node_filesystem_size_bytes{service_type="db",device="device_1",fstype="ext4",mountpoint="/"} 8.0e+09',
    'node_filesystem_avail_bytes{service_type="db",device="device_1",fstype="ext4",mountpoint="/"} 4e9',
    'node_filesystem_size_bytes{service_type="db",device="device_2",fstype="ext4",mountpoint="/data"} 2.0e+09',
    'node_filesystem_avail_bytes{service_type="db",device="device_2",fstype="ext4",mountpoint="/data"} 3e8',
    'node_filesystem_avail_bytes{service_type="other",mountpoint="/data"} 1',
  ].join('\n');
  expect(size.diskFromMetrics(metrics, config)).toEqual(
    { section: 'disk', mountpoint: '/data', size_bytes: 2e9, avail_bytes: 3e8 });
  expect(size.diskFromMetrics(metrics.split('\n').slice(0, 3).join('\n'), config)).toEqual(
    { section: 'disk', mountpoint: '/', size_bytes: 8e9, avail_bytes: 4e9 });
  expect(size.diskFromMetrics('', config)).toEqual({ section: 'disk', unreadable: true });
});

test('headroom is the free space below the read-only mark and must cover the reserve', () => {
  const disk = { section: 'disk', mountpoint: '/data', size_bytes: gb, avail_bytes: 5e8 };
  // 95% of 2 GB is 1.9 GB; 1.5 GB is used, so 400 MB remain below the mark.
  expect(size.headroom(disk, 4e8, config)).toEqual(
    { section: 'headroom', free_bytes: 4e8, reserve_bytes: 4e8, used_bytes: 1.5e9, ok: true });
  expect(size.headroom(disk, 4e8 + 1, config).ok).toBe(false);
  expect(size.headroom({ section: 'disk', unreadable: true }, 1, config)).toMatchObject({ unreadable: true, ok: false });
});

test('the WAL reserve is max_wal_size less the WAL already on disk, plus the configured reserve', () => {
  const { reserveBytes } = config.purge;
  expect(size.walReserve({ max_wal_bytes: 1e9, wal_bytes: 3e8 }, config)).toBe(7e8 + reserveBytes);
  expect(size.walReserve({ max_wal_bytes: 1e9, wal_bytes: 2e9 }, config)).toBe(reserveBytes);
  // Without a WAL reading the whole max_wal_size counts.
  expect(size.walReserve({ max_wal_bytes: 1e9, wal_bytes: null }, config)).toBe(1e9 + reserveBytes);
  expect(() => size.walReserve({ wal_bytes: 0 }, config)).toThrow('missing max_wal_bytes');
});

test('the purge summary rejects deletions in a dry run and reports stops', () => {
  const lines = (apply, extra = []) => [
    { section: 'purge', apply },
    { section: 'preview', read_only_default: false, matched_scoped: 7, matched_identity: 2, removed_fixture_tenants: 3,
      live_fixture_tenants: 0, database_bytes: 9e8 },
    { section: 'headroom', free_bytes: 5e8, reserve_bytes: 3e8, ok: true },
    ...extra,
  ];
  const batch = { section: 'batch', phase: 'scoped', deleted: 7, full: false };
  expect(() => size.summarizePurge(lines(false, [batch]))).toThrow('invalid purge counts');
  expect(size.summarizePurge(lines(false))).toMatchObject({ stopped: false });
  const applied = size.summarizePurge(lines(true, [batch,
    { section: 'vacuum', relation: 'public.audit_table_changes_2026_12', full: false, phase: 'before', bytes: 9e8 },
    { section: 'vacuum', relation: 'public.audit_table_changes_2026_12', full: false, phase: 'after', bytes: 9e8, dead_rows: 0 },
    { section: 'stop', reason: 'low-disk-headroom', free_bytes: 1 },
  ]));
  expect(applied.stopped).toBe(true);
  expect(applied.text).toContain('batches=1 deleted=7');
  expect(applied.text).toContain('| public.audit_table_changes_2026_12 | plain | 900.00 MB | 900.00 MB | 0 |');
  expect(applied.text).toContain('stopped: low-disk-headroom free_bytes=1');
  expect(() => size.summarizePurge(lines(true).slice(0, 1))).toThrow('missing preview section');
});

test('the size report only reads, and only a dispatched report scans rows', () => {
  const sql = statements('scripts/deploy/dev-database-size-report.sql');
  expect(sql).toMatch(/SET client_connection_check_interval = '10s';\s*BEGIN READ ONLY;\s*SET LOCAL statement_timeout = :'stmt';/);
  expect(sql.trim()).toMatch(/ROLLBACK;$/);
  expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|VACUUM|GRANT|REVOKE|COMMIT)\b/i);
  const fullOnly = sql.slice(sql.indexOf(String.raw`\if :full`), sql.indexOf(String.raw`\endif`));
  expect(fullOnly).toContain(String.raw`\gexec`);
  expect(fullOnly).toContain('FROM public.audit_table_changes');
  expect(sql.replace(fullOnly, '')).not.toContain('FROM public.audit_table_changes');
});

test('the purge scope is keyed by the fixture markers and leaves live tenants alone', () => {
  const sql = statements('scripts/deploy/dev-database-purge-scope.sql');
  const markers = [...read('scripts/deploy/dev-database-purge-scope.sql').matchAll(/'\^\(([^)]+)\)-\[0-9a-f\]\{8\}/g)]
    .map(match => match[1]);
  expect(markers).toEqual([`${devLabelFixture.prefix}|${devConsoleFixture.prefix}`]);
  expect(sql).toContain('WHERE NOT EXISTS (SELECT 1 FROM public.organizations AS o WHERE o.id::text = f.id)');
  expect(sql).toMatch(/\\gset\s*$/);
  expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|VACUUM)\b/i);
});

test('the preview is read-only and counts exactly what the batches delete', () => {
  const preview = statements('scripts/deploy/dev-database-purge-preview.sql');
  expect(preview).toContain('BEGIN READ ONLY;');
  expect(preview.trim()).toMatch(/ROLLBACK;$/);
  expect(preview).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|VACUUM|COMMIT)\b|READ WRITE/i);
  const condition = (file, name) => {
    const lines = read(file).split('\n');
    const start = lines.findIndex(line => line.trim() === `-- scoped condition: ${name}`);
    const end = lines.findIndex((line, index) => index > start && /^\s*(LIMIT\b|\))/.test(line));
    return lines.slice(start + 1, end).map(line => line.trim()).join('\n');
  };
  for (const name of ['tenant', 'settings']) {
    const batch = condition('scripts/deploy/dev-database-purge-batch.sql', name);
    expect(batch.length).toBeGreaterThan(40);
    expect(condition('scripts/deploy/dev-database-purge-preview.sql', name)).toBe(batch);
  }
  expect(preview).toContain("now() - interval '1 hour'");
  expect(preview).toContain("pg_size_bytes(current_setting('max_wal_size'))");
});

test('read-write is scoped to the delete transaction, so a failed script leaves no read-write session behind', () => {
  const files = ['dev-database-size-report', 'dev-database-purge-scope', 'dev-database-purge-preview',
    'dev-database-purge-batch', 'dev-database-purge-vacuum'].map(name => `scripts/deploy/${name}.sql`);
  for (const file of files) {
    const body = statements(file);
    // Session-level settings are limited to timeouts and the search path; none of them changes read-only mode.
    const sessionSettings = [...body.matchAll(/^\s*SET (?!LOCAL\b)(\w+)/gim)].map(match => match[1].toLowerCase());
    expect(sessionSettings.every(name => ['client_connection_check_interval', 'lock_timeout', 'statement_timeout',
      'search_path', 'time'].includes(name))).toBe(true);
    expect(body).not.toMatch(
      /SESSION CHARACTERISTICS|\bSET\s+(SESSION\s+|LOCAL\s+)?(default_)?transaction_read_only|set_config\s*\(\s*'(default_)?transaction_read_only|ALTER (SYSTEM|DATABASE|ROLE)/i);
    expect(body.match(/READ WRITE/g) ?? []).toEqual(file.endsWith('-batch.sql') ? ['READ WRITE'] : []);
  }
  const batch = statements('scripts/deploy/dev-database-purge-batch.sql');
  expect(batch).toContain('BEGIN READ WRITE;');
  for (const file of ['scripts/deploy/dev-database-purge-batch.sql', 'scripts/deploy/dev-database-purge-vacuum.sql']) {
    const body = statements(file);
    expect(read(file)).toContain('https://supabase.com/docs/guides/platform/database-size#disabling-read-only-mode');
    expect(body).toContain("SET client_connection_check_interval = '10s';");
    expect(body).toContain("SET statement_timeout = :'stmt';");
    expect(body).toContain("SET lock_timeout = '2s';");
  }
  expect(read('scripts/deploy/dev-database-purge-vacuum.sql'))
    .toContain('https://www.postgresql.org/docs/current/sql-set-transaction.html');
});

test('each batch deletes a bounded number of audit rows in its own transaction', () => {
  const sql = statements('scripts/deploy/dev-database-purge-batch.sql');
  expect(sql.match(/\bDELETE FROM \S+/g)).toEqual(['DELETE FROM public.audit_table_changes', 'DELETE FROM public.audit_table_changes']);
  expect(sql.match(/LIMIT :batch/g)).toHaveLength(3);
  expect(sql.match(/a\.created_at < to_timestamp\(:cutoff\)/g)).toHaveLength(3);
  expect(sql).toMatch(/BEGIN READ WRITE;[\s\S]*COMMIT;\s*$/);
  expect(sql.match(/\bCOMMIT;/g)).toHaveLength(1);
});

test('VACUUM runs per leaf outside a transaction, and FULL only when asked', () => {
  const sql = statements('scripts/deploy/dev-database-purge-vacuum.sql');
  expect(sql).not.toMatch(/\bBEGIN\b/);
  expect(sql).toContain(`${String.raw`\if :full`}\nVACUUM (FULL, ANALYZE) :relation;\n${String.raw`\else`}\nVACUUM (ANALYZE) :relation;`);
});

test('the purge driver checks headroom before and between batches and runs VACUUM FULL only where still needed', () => {
  const script = read('scripts/deploy/dev-database-size.sh');
  const firstCheck = script.indexOf('if ! check_headroom "$reserve"; then');
  const applyGate = script.indexOf('[[ "$APPLY" == true && -z "$halted" ]] || summary');
  const firstBatch = script.indexOf('run_batch -v identity=false');
  expect(firstCheck).toBeGreaterThan(0);
  expect(firstCheck).toBeLessThan(applyGate);
  expect(applyGate).toBeLessThan(firstBatch);
  expect(script).toContain('reserve="$(node "$helper" reserve "$preview")" || stop preview');
  expect(script).toContain('check_headroom "$reserve" || { halt low-disk-headroom; return 1; }');
  // The client limit exceeds the server's statement_timeout, so the server stops each statement first.
  expect(script).toContain('timeout --kill-after=10s "$((seconds + 60))s" psql');
  expect(script).toContain('-v "stmt=${seconds}s"');
  expect(script).toContain(String.raw`[[ "$relation" =~ ^public\.audit_table_changes_[a-z0-9_]+$ ]]`);
  const plain = script.indexOf('vacuum "$leaf" false');
  const notNeeded = script.indexOf('if ((database_bytes <= target)); then');
  const full = script.indexOf('vacuum "$leaf" true "$seconds"');
  expect(plain).toBeGreaterThan(firstBatch);
  expect(plain).toBeLessThan(notNeeded);
  expect(notNeeded).toBeLessThan(full);
  expect(script).toContain('elif [[ "$VACUUM_FULL" != true ]]; then');
  // A rewrite needs room for the leaf's copy and for the WAL it writes.
  expect(script).toContain('if ! check_headroom "$((bytes + reserve))"; then');
  expect(script).not.toMatch(/check_headroom "\$bytes"/);
  expect(script).toContain('((seconds <= $(conf purge.vacuumFullMaxSeconds))) || seconds="$(conf purge.vacuumFullMaxSeconds)"');
  expect(script).toContain('for table in senders webhook_sources clients organizations; do');
});

test('the workflow only targets DEV from main and defaults to read-only', () => {
  const workflow = yaml.parse(read('.github/workflows/dev-database-size.yml'));
  const { inputs } = workflow.on.workflow_dispatch;
  expect(workflow.on.schedule).toEqual([{ cron: '41 5 * * *' }]);
  expect(inputs.target.options).toEqual(['dev']);
  expect(inputs.mode.default).toBe('size-report');
  expect(inputs.apply.default).toBe(false);
  expect(inputs.vacuum_full.default).toBe(false);
  expect(workflow.permissions).toEqual({ contents: 'read' });
  const job = workflow.jobs.size;
  expect(job.if).toBe("github.ref == 'refs/heads/main' && (github.event_name == 'schedule' || inputs.target == 'dev')");
  expect(job.environment).toEqual({ name: 'dev', deployment: false });
  const { run, env } = job.steps[1];
  expect(env.TARGET).toBe("${{ github.event_name == 'schedule' && 'dev' || inputs.target }}");
  expect(env.MODE).toBe("${{ github.event_name == 'schedule' && 'size-report' || inputs.mode }}");
  expect(env.FULL_REPORT).toBe("${{ github.event_name == 'workflow_dispatch' }}");
  expect(run).toContain('[[ "$TARGET" == dev && "$GITHUB_REF" == refs/heads/main ]] || stop target');
  expect(run).toContain('select(.name == "EDGE_ENVIRONMENT")');
  expect(run).toContain('[[ "$MODE" == purge || "$APPLY" == false ]] || stop apply-needs-purge');
  expect(run).toContain('[[ "$APPLY" == true || "$VACUUM_FULL" == false ]] || stop vacuum-full-needs-apply');
  expect(run.trim().split('\n').at(-1).trim()).toBe('exec bash scripts/deploy/dev-database-size.sh');
  expect(run.indexOf('stop not-dev')).toBeLessThan(run.indexOf('exec bash'));
});
