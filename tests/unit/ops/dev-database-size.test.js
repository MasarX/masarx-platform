const { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { tmpdir } = require('node:os');
const path = require('node:path');
const yaml = require('yaml');
const size = require('../../../scripts/deploy/dev-database-size.cjs');
const { devConsoleFixture, devLabelFixture } = require('../../../scripts/deploy/dev-synthetic-fixture.cjs');

const root = path.resolve(__dirname, '../../..');
const read = file => readFileSync(path.join(root, file), 'utf8');
// Exclude exactly the three operation literals in the image-shape check.
const imageShape = `CASE a.op
          WHEN 'INSERT' THEN a.row_old IS NULL AND a.row_new IS NOT NULL
          WHEN 'DELETE' THEN a.row_old IS NOT NULL AND a.row_new IS NULL
          WHEN 'UPDATE' THEN a.row_old IS NOT NULL AND a.row_new IS NOT NULL
          ELSE false END`;
const statements = file => {
  const body = read(file).replace(/--[^\n]*/g, '');
  return file.endsWith('/dev-database-purge-scope.sql') ? body.replace(imageShape, '') : body;
};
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
  expect(size.configValue(config, 'quotaBytes') * config.failRatio).toBe(450_000_000);
  expect(size.configValue(config, 'purge.rewriteBatchRows')).toBe(config.purge.rewriteBatchRows);
  // The latest guarded DEV preview observed 8,193 subject events. Keep one
  // bounded step of headroom for the synthetic fixture ledger without making
  // the scope discovery unbounded.
  expect(config.purge.scopeRows).toBe(16384);
  expect(config.purge.scopeRows).toBeGreaterThan(8193);
  expect(config.purge.spillBytes).toBe(config.purge.scopeRows * 8192);
  expect(() => size.configValue(config, 'purge')).toThrow('unknown configuration path');
  expect(() => size.loadConfig(JSON.stringify({ ...config, warnRatio: 0.95 }))).toThrow('invalid');
  expect(() => size.loadConfig(JSON.stringify({ ...config, growthSince: '12 Nov' }))).toThrow('invalid');
  expect(() => size.loadConfig(JSON.stringify({ ...config, disk: { ...config.disk, failRatio: 0.96 } }))).toThrow('invalid');
  expect(() => size.loadConfig(JSON.stringify({ ...config, purge: { ...config.purge, rewriteBatchRows: 0 } }))).toThrow('invalid');
  expect(() => size.loadConfig(JSON.stringify({ ...config, purge: { ...config.purge, spillBytes: 1 } }))).toThrow('invalid');
  for (const maxPhaseReadings of [0, 10_000]) {
    expect(() => size.loadConfig(JSON.stringify({ ...config, purge: { ...config.purge, maxPhaseReadings } }))).toThrow('invalid');
  }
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
  const incomplete = metrics.replace(/^node_filesystem_avail_bytes.*device_2.*\n/m, '');
  expect(size.diskFromMetrics(incomplete, config).mountpoint).toBe('/');
  expect(size.diskFromMetrics(incomplete, config, true)).toEqual({ section: 'disk', unreadable: true });
  const differentDevice = metrics.replace('avail_bytes{service_type="db",device="device_2"',
    'avail_bytes{service_type="db",device="device_3"');
  expect(size.diskFromMetrics(differentDevice, config, true)).toEqual({ section: 'disk', unreadable: true });
});

test('headroom is the free space below the read-only mark and must cover the reserve', () => {
  const disk = { section: 'disk', mountpoint: '/data', size_bytes: gb, avail_bytes: 5e8 };
  // 95% of 2 GB is 1.9 GB; 1.5 GB is used, so 400 MB remain below the mark.
  expect(size.headroom(disk, 4e8, config)).toEqual(
    { section: 'headroom', free_bytes: 4e8, reserve_bytes: 4e8, used_bytes: 1.5e9, ok: true });
  expect(size.headroom(disk, 4e8 + 1, config).ok).toBe(false);
  expect(size.headroom({ section: 'disk', unreadable: true }, 1, config)).toMatchObject({ unreadable: true, ok: false });
});

test('the survivor budget fits the 8 Dec DEV disk sample and refuses near the read-only mark', () => {
  // Run 48094266453 measured this free space below the mark and 128 MiB of WAL already on disk.
  // A 64 MiB copy allowance is a synthetic test input. The workflow sizes the real survivors.
  const preview = { copy_bytes: 64 * 2 ** 20, wal_bytes: 128 * 2 ** 20, wal_insert_bytes: 900_000_000,
    wal_segment_bytes: 16 * 2 ** 20 };
  const disk = { section: 'disk', size_bytes: 2_077_065_216,
    avail_bytes: 657_936_793 + Math.ceil(2_077_065_216 * (1 - config.disk.readOnlyRatio)) };
  const budget = size.rewriteReserve(preview, config);
  expect(budget).toEqual({
    copy_limit: 65 * 2 ** 20,
    wal_limit: 162 * 2 ** 20,
    reserve_bytes: 2 * (65 * 2 ** 20) + 162 * 2 ** 20
      + config.purge.spillBytes + config.purge.reserveBytes,
  });
  expect(size.rewriteReserve({ ...preview, wal_bytes: 2e9 }, config)).toEqual(budget);
  // This is the phase-one expression in dev-database-purge-guard.sql before any storage or WAL
  // credit has been accumulated.
  const phaseOneReserve = 2 * budget.copy_limit + budget.wal_limit
    + config.purge.spillBytes + config.purge.reserveBytes;
  expect(budget.reserve_bytes).toBe(phaseOneReserve);
  const oneByteBelowReserve = disk.size_bytes
    - (Math.floor(disk.size_bytes * config.disk.readOnlyRatio) - budget.reserve_bytes + 1);
  expect(size.headroom({ ...disk, avail_bytes: oneByteBelowReserve }, budget.reserve_bytes, config).ok).toBe(false);
  expect(() => size.rewriteReserve({ wal_bytes: 0 }, config)).toThrow('missing rewrite size or WAL readings');
  expect(() => size.rewriteReserve({ ...preview, copy_bytes: Number.MAX_SAFE_INTEGER }, config))
    .toThrow('invalid rewrite reserve');
  expect(() => size.rewriteReserve({ ...preview, copy_bytes: Number.MAX_SAFE_INTEGER - config.purge.copyLeafOverheadBytes,
    wal_segment_bytes: Number.MAX_SAFE_INTEGER }, config)).toThrow('invalid rewrite reserve');
  expect(size.headroom(disk, budget.reserve_bytes, config)).toMatchObject({ free_bytes: 657_936_793, ok: true });
  expect(size.headroom({ ...disk, avail_bytes: Math.floor(disk.size_bytes * 0.051) }, budget.reserve_bytes, config).ok)
    .toBe(false);
  expect(size.headroom({ ...disk, avail_bytes: disk.size_bytes + 1 }, budget.reserve_bytes, config))
    .toMatchObject({ unreadable: true, ok: false });
  for (const key of ['wal_bytes', 'wal_insert_bytes', 'wal_segment_bytes', 'copy_bytes']) {
    expect(() => size.rewriteReserve({ ...preview, [key]: null }, config)).toThrow('missing rewrite size or WAL readings');
  }
});

test('the psql disk probe samples filesystem metrics again and fails closed on missing metrics', () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'dev-purge-metrics-'));
  try {
    writeFileSync(path.join(temp, 'curl'), '#!/bin/sh\ncat >/dev/null\ncat "$RUNNER_TEMP/filesystem"\n', { mode: 0o700 });
    const snapshot = available => {
      const metrics = [
        'node_filesystem_size_bytes{service_type="db",mountpoint="/"} 8000000000',
        'node_filesystem_avail_bytes{service_type="db",mountpoint="/"} 4000000000',
        'node_filesystem_size_bytes{service_type="db",mountpoint="/data"} 2000000000',
        ...(available == null ? [] : [`node_filesystem_avail_bytes{service_type="db",mountpoint="/data"} ${available}`]),
      ].join('\n');
      writeFileSync(path.join(temp, 'filesystem'), metrics);
      const result = spawnSync('bash', ['scripts/deploy/dev-database-size.sh', 'disk-headroom'], {
        cwd: root, encoding: 'utf8', env: {
          ...process.env, PATH: `${temp}${path.delimiter}${process.env.PATH}`,
          MODE: 'purge', FULL_REPORT: 'false', APPLY: 'true', RUNNER_TEMP: temp,
          GITHUB_STEP_SUMMARY: path.join(temp, 'summary'),
          SUPABASE_PROJECT_REF: 'fixture', SUPABASE_ACCESS_TOKEN: 'fixture',
          PGPASSWORD: 'fixture', DEV_PURGE_METRICS_AUTH: 'fixture',
        },
      });
      expect(result.status).toBe(0);
      return Number(result.stdout.trim());
    };
    expect(snapshot(500_000_000)).toBe(400_000_000);
    expect(snapshot(102_000_000)).toBe(2_000_000);
    expect(snapshot(null)).toBe(-1);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('the purge summary rejects writes in a dry run and reports a refused rewrite', () => {
  const oldest = '2026-01-01T00:00:00+00:00';
  const newest = '2026-01-02T00:00:00+00:00';
  const cutoff = '2026-01-03T00:00:00+00:00';
  const plan_id = 'a'.repeat(64);
  const lines = (apply, extra = []) => [
    { section: 'purge', apply },
    { section: 'preview', read_only_default: false, matched: 9, leaves: 1, removed_fixture_tenants: 3,
      copy_bytes: 1e7, database_bytes: 9e8, wal_bytes: 134_217_728, oldest, newest, plan_id,
      cutoff_epoch: Date.parse(cutoff) / 1000 },
    { section: 'headroom', free_bytes: 5e8, reserve_bytes: 3e8, ok: true },
    ...extra,
  ];
  const rewrite = { section: 'rewrite', deleted: 9, leaves: 1, run_id: 1, oldest, newest, cutoff };
  expect(() => size.summarizePurge(lines(false, [rewrite]))).toThrow('invalid rewrite counts');
  expect(size.summarizePurge(lines(false))).toMatchObject({ stopped: false });
  expect(size.summarizePurge(lines(true, [rewrite])).text)
    .toContain(`rewritten_leaves=1 deleted=9 oldest=${oldest} newest=${newest} cutoff=${cutoff} run_id=1`);
  expect(size.summarizePurge(lines(false)).text).toContain(`preview_token=${Date.parse(cutoff) / 1000}.${plan_id}`);
  expect(() => size.summarizePurge(lines(true))).toThrow('missing rewrite receipt');
  expect(() => size.summarizePurge(lines(true, [{ ...rewrite, deleted: 8 }]))).toThrow('invalid rewrite counts');
  const stopped = size.summarizePurge(lines(true, [{ section: 'stop', reason: 'low-disk-headroom', free_bytes: 1 }]));
  expect(stopped.stopped).toBe(true);
  expect(stopped.text).toContain('stopped: low-disk-headroom free_bytes=1');
  expect(() => size.summarizePurge(lines(true).slice(0, 1))).toThrow('missing preview section');
  const inputs = { fixture_events: 4097, tenant_children: 4096, fixture_senders: 0, identity_history: 4097,
    scope_relations: 700, subject_events: 12, young_scopes: 1 };
  const scopeStop = (stop = {}) => size.summarizePurge([{ section: 'purge', apply: false },
    { section: 'stop', reason: 'fixture-scope-limit', scope_rows: 4096, inputs, ...stop }]);
  expect(scopeStop()).toEqual({ stopped: true, text: 'stopped: fixture-scope-limit scope_rows=4096 '
    + 'exceeded=fixture_events,identity_history rows=fixture_events:4097,tenant_children:4096,fixture_senders:0,'
    + 'identity_history:4097,scope_relations:700,subject_events:12,young_scopes:1' });
  const identifier = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
  for (const stop of [{ inputs: undefined }, { inputs: [] }, { scope_rows: 0 }, { scope_rows: '4096' },
    { inputs: { ...inputs, young_scopes: 4098 } }, { inputs: { ...inputs, young_scopes: -1 } },
    { inputs: { ...inputs, young_scopes: 1.5 } }, { inputs: { ...inputs, young_scopes: identifier } },
    { inputs: { ...inputs, [identifier]: 1 } }, { inputs: { ...inputs, young_scopes: undefined, [identifier]: 1 } }]) {
    const { stopped, text } = scopeStop(stop);
    expect(stopped).toBe(true);
    expect(text).toBe('stopped: fixture-scope-limit inputs=unreadable');
  }
  expect(scopeStop({ row_new: identifier }).text).not.toContain(identifier);
  const sample = { section: 'phase', phase: 'scratch_create', ordinal: 1, admitted: true,
    free_bytes: 500, reserve_bytes: 300, wal_used_bytes: 20, next_wal_bytes: 50 };
  const complete = lines(true, [{ ...sample, row_new: 'excluded' }, rewrite]);
  expect(size.summarizePurge(complete).text).not.toContain('excluded');
  complete[1].phase_count = 2;
  expect(size.summarizePurge(complete).text).toContain('stopped: rewrite-readings-incomplete');
  for (const change of [{ phase: 'unknown' }, { ordinal: 2 }, { admitted: false }, { next_wal_bytes: null }]) {
    expect(() => size.summarizePurge(lines(true, [{ ...sample, ...change }, rewrite]))).toThrow('invalid rewrite reading');
  }
  expect(() => size.summarizePurge(lines(true, [...Array(config.purge.maxPhaseReadings + 1).fill(sample), rewrite])))
    .toThrow('too many rewrite readings');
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
  expect(read('scripts/deploy/dev-database-purge-scope.sql')).toContain(`NOT ${imageShape}`);
  expect(markers).toEqual([`${devLabelFixture.prefix}|${devConsoleFixture.prefix}`]);
  expect(sql).toContain('NOT EXISTS (SELECT 1 FROM public.organizations AS o WHERE o.id = f.id)');
  expect(sql.match(/LIMIT :scope_rows \+ 1/g)).toHaveLength(7);
  for (const set of ['fixture_events', 'tenant_children', 'fixture_senders', 'identity_history',
    'scope_relations', 'subject_events', 'young_scopes']) {
    const start = sql.indexOf(`${set} AS MATERIALIZED (`);
    expect(start).toBeGreaterThan(0);
    expect(sql.slice(start, sql.indexOf('\n), ', start))).toContain('LIMIT :scope_rows + 1');
    expect(sql).toContain(`(SELECT count(*) FROM ${set}) <= :scope_rows`);
  }
  expect(sql).toContain('AS scope_complete');
  expect(sql).toContain('AS fixture_match\n\\gset\n\\if :scope_complete');
  // The refusal names exactly the sets the completeness check counts, in its order, with their sizes only.
  const checked = sql.slice(sql.indexOf('SELECT (SELECT count(*) FROM fixture_events)'), sql.indexOf('AS scope_complete'));
  const reported = sql.slice(sql.indexOf('AS scope_complete'), sql.indexOf('AS scope_limit_stop'));
  const checkedSets = [...checked.matchAll(/\(SELECT count\(\*\) FROM (\w+)\) <= :scope_rows/g)].map(match => match[1]);
  expect(checkedSets).toEqual(['fixture_events', 'tenant_children', 'fixture_senders', 'identity_history',
    'scope_relations', 'subject_events', 'young_scopes']);
  expect(checked.split('\n').filter(line => line.trim())).toHaveLength(7);
  expect([...reported.matchAll(/'(\w+)', \(SELECT count\(\*\) FROM (\w+)\)/g)].map(([, name, set]) => name === set && set))
    .toEqual(checkedSets);
  expect(reported).toContain("jsonb_build_object('section', 'stop', 'reason', 'fixture-scope-limit', 'scope_rows', :scope_rows,");
  expect(reported.replace(/'\w+', \(SELECT count\(\*\) FROM \w+\)/g, '')).not.toMatch(/\bFROM\b|->|\bimage\b|\brow_/);
  expect(sql).toContain(String.raw`\if :scope_complete
\else
\echo :scope_limit_stop
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif`);
  expect(sql).toContain('\\if :ownership_clear');
  expect(sql).toContain('a.created_at < to_timestamp(%1$L)');
  expect(sql).toContain('a.organization_id = ANY (%2$L::uuid[])');
  expect(sql).toContain("->> 'scope_id' = ANY (%4$L::text[])");
  expect(sql).toContain("->> 'settings_scope_id' = ANY (%4$L::text[])");
  expect(sql).toContain('org IN (SELECT org FROM protected_orgs)');
  expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|VACUUM)\b/i);
});

test('the dry run stays read-only and the rewrite repeats the same plan under locks', () => {
  const sql = statements('scripts/deploy/dev-database-purge-preview.sql');
  const start = sql.slice(0, sql.indexOf(String.raw`\ir dev-database-purge-scope.sql`));
  const apply = start.slice(start.indexOf(String.raw`\if :apply`), start.indexOf(String.raw`\else`));
  expect(apply).toContain('BEGIN READ WRITE;');
  expect(apply).toContain("SET LOCAL transaction_timeout = :'stmt';");
  expect(apply).toContain('LOCK TABLE public.organizations IN SHARE MODE;');
  expect(apply).toContain('LOCK TABLE public.shipments IN SHARE MODE;');
  expect(apply).toContain('LOCK TABLE public.canonical_cities, public.rbac_roles, public.users IN SHARE MODE;');
  expect(sql).toContain(":'ownership_digest', :'ledger_versions'::jsonb, :'rewrites'::jsonb");
  expect(apply).toContain('LOCK TABLE public.audit_table_changes IN ACCESS EXCLUSIVE MODE;');
  expect(apply).toContain('LOCK TABLE public.clients, public.webhook_sources, public.senders, public.settings, public.settings_versions,');
  expect(apply).toContain('public.settings_cache, public.api_route_packs, public.scope_type_registry IN SHARE MODE;');
  expect(start).toContain('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;');
  const readOnly = sql.replace(apply, '').replace(/'(INSERT|TRUNCATE)'/g, '');
  expect(readOnly).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|VACUUM|COMMIT)\b|READ WRITE/i);
  expect(sql).toContain("(%s) IS TRUE AS remove");
  expect(sql).toContain("relid::oid, :'fixture_match', relid");
  expect(statements('scripts/deploy/dev-database-purge-leaf.sql')).toContain(":'audit_columns', :leaf_oid::regclass, :'fixture_match'");
  expect(start).toContain("now() - interval '1 hour'");
  expect(start).toContain('SET LOCAL row_security = off;');
  expect(sql).toContain("pg_current_wal_insert_lsn()");
  expect(sql).toContain("pg_ls_waldir()");
  expect(sql).toContain(String.raw`\if :apply
\ir dev-database-purge-rewrite.sql
\else`);
  expect(sql.trimEnd().split('\n').slice(-2)).toEqual(['ROLLBACK;', String.raw`\endif`]);
  expect(sql).not.toMatch(/SET\s+(SESSION\s+|LOCAL\s+)?(default_)?transaction_read_only|ALTER (SYSTEM|DATABASE|ROLE)/i);
});

test('only locked apply can start a write transaction and every SQL entry point has server limits', () => {
  const files = readdirSync(path.join(root, 'scripts/deploy'))
    .filter(file => /^dev-database-.*\.sql$/.test(file)).map(file => `scripts/deploy/${file}`);
  const preview = 'scripts/deploy/dev-database-purge-preview.sql';
  const rewrite = 'scripts/deploy/dev-database-purge-rewrite.sql';
  const report = 'scripts/deploy/dev-database-size-report.sql';
  const receipt = 'scripts/deploy/dev-database-purge-receipt.sql';
  expect(files).toEqual(expect.arrayContaining([preview, rewrite, report, receipt,
    ...['scope', 'leaf', 'restore', 'guard'].map(name => `scripts/deploy/dev-database-purge-${name}.sql`)]));
  for (const file of files) {
    const body = statements(file);
    const sessionSettings = [...body.matchAll(/(?:^|;)\s*SET\s+(?!LOCAL\b)(\w+)/gim)].map(match => match[1].toLowerCase());
    expect(sessionSettings.every(name => ['client_connection_check_interval', 'lock_timeout', 'statement_timeout',
      'search_path', 'time'].includes(name))).toBe(true);
    expect(body).not.toMatch(
      /SESSION\s+CHARACTERISTICS|\bSET\s+(SESSION\s+|LOCAL\s+)?(default_)?transaction_read_only|set_config\s*\(|ALTER\s+(SYSTEM|DATABASE|ROLE)/i);
    expect(body.match(/\bREAD\s+WRITE\b/gi) ?? []).toEqual(file === preview ? ['READ WRITE'] : []);
    expect(body.replace(/\bON COMMIT DROP\b/gi, '').match(/\bCOMMIT\b/gi) ?? []).toEqual(file === rewrite ? ['COMMIT'] : []);
    expect(body).not.toMatch(/\b(VACUUM|DELETE)\b/i);
    if ([preview, report, receipt].includes(file)) {
      expect(body).toContain("SET client_connection_check_interval = '10s';");
      expect(body).toMatch(/SET (LOCAL )?statement_timeout = :'stmt';/);
      expect(body).toMatch(/SET (LOCAL )?lock_timeout = '2s';/);
    }
    const limits = body.match(/\bSET\s+(?:LOCAL\s+)?(?:client_connection_check_interval|lock_timeout|statement_timeout|transaction_timeout)\b/gi) ?? [];
    expect(limits).toHaveLength(file === preview ? 4 : [report, receipt].includes(file) ? 3 : 0);
    if (![preview, report, receipt].includes(file)) {
      expect(body).not.toMatch(/\bBEGIN\s+(?:READ|TRANSACTION|WORK)|\bSTART\s+TRANSACTION|\\(?:connect|c)\s/i);
    }
  }
  expect(read(preview)).toContain('https://supabase.com/docs/guides/platform/database-size#disabling-read-only-mode');
  expect(read(preview)).toContain('https://www.postgresql.org/docs/current/sql-set-transaction.html');
  expect(statements(preview)).toMatch(/SET lock_timeout = '2s';\s*SET statement_timeout = :'stmt';[\s\S]*\\if :apply\s*BEGIN READ WRITE;/);
  expect(statements(rewrite).trim()).toMatch(/COMMIT;$/);
  expect(statements(receipt)).toMatch(/BEGIN READ ONLY;[\s\S]*ROLLBACK;\s*$/);
  expect(statements(receipt)).not.toMatch(/\b(INSERT|UPDATE|TRUNCATE|DROP|ALTER|CREATE)\b/i);
});

test('the plan caps spill in the transaction and keeps executor inputs bounded on managed PostgreSQL', () => {
  const plan = statements('scripts/deploy/dev-database-purge-preview.sql');
  expect(plan).toContain("SET LOCAL work_mem = :'work_mem';");
  expect(plan).toContain("SET LOCAL maintenance_work_mem = :'maintenance_work_mem';");
  expect(plan).toContain("has_parameter_privilege('temp_file_limit', 'SET')");
  expect(plan).toContain("SET LOCAL temp_file_limit = :'spill_limit';");
  expect(plan).toContain('SET LOCAL max_parallel_workers_per_gather = 0;');
  expect(plan).toContain('SET LOCAL max_parallel_maintenance_workers = 0;');
  expect(plan).toContain('WHERE isleaf LIMIT :max_leaves + 1');
  expect(plan).toContain('FROM ONLY %s a) AS classified');
  expect(plan).not.toMatch(/GROUP BY/i);
});

test('every rewrite phase reads fresh disk and WAL before it can allocate or drop storage', () => {
  const guard = statements('scripts/deploy/dev-database-purge-guard.sql');
  expect(guard).toContain('bash scripts/deploy/dev-database-size.sh disk-headroom');
  expect(guard).toContain('pg_ls_waldir()');
  expect(guard).toContain('pg_current_wal_insert_lsn()');
  expect(guard).toContain(":'disk_free'::bigint >= reserve_bytes");
  expect(guard.indexOf('pg_ls_waldir()')).toBeLessThan(guard.indexOf('disk-headroom'));
  expect(guard.indexOf('disk-headroom')).toBeLessThan(guard.indexOf('pg_current_wal_insert_lsn()'));
  expect(guard.lastIndexOf('pg_ls_waldir()')).toBeGreaterThan(guard.indexOf('disk-headroom'));
  expect(guard).toContain('greatest(0, :wal_files, wal.files_now, wal.inserted) AS wal_used');
  expect(guard).toContain('wal_used + next_wal <= :wal_limit');
  expect(guard).toContain('2 * :copy_limit - :scratch_done - :scratch_now - :durable_done - :durable_now');
  expect(guard).toContain(':wal_limit - greatest(0, least(:wal_files, wal.files_now)) + :spill_bytes + :cushion_bytes');
  expect(guard).toContain('ROLLBACK;');
  const leaf = statements('scripts/deploy/dev-database-purge-leaf.sql');
  const restore = statements('scripts/deploy/dev-database-purge-restore.sql');
  const rewrite = statements('scripts/deploy/dev-database-purge-rewrite.sql');
  const precedes = (body, next) => {
    const guardLine = String.raw`\ir dev-database-purge-guard.sql`;
    const stop = body.indexOf(next);
    expect(stop).toBeGreaterThan(0);
    expect(body.slice(0, stop).trimEnd().endsWith(guardLine)).toBe(true);
  };
  precedes(leaf, 'CREATE TEMP TABLE');
  precedes(leaf, "SELECT format('INSERT INTO pg_temp");
  precedes(leaf, "SELECT format('TRUNCATE TABLE ONLY");
  precedes(leaf, 'DROP TABLE pg_temp');
  precedes(restore, "SELECT format('WITH restored");
  precedes(rewrite, 'COMMIT;');
  expect(leaf).toContain('GENERATED ALWAYS AS IDENTITY PRIMARY KEY');
  expect(leaf).toContain('WHERE (%s) IS NOT TRUE');
  expect(leaf).toContain('CONTINUE IDENTITY RESTRICT');
  expect(leaf).toContain(String.raw`\set scratch_next :leaf_limit`);
  expect(leaf).toContain(String.raw`\set durable_next :leaf_limit`);
  expect(guard).toContain(':scratch_done + :scratch_next <= :copy_limit');
  expect(guard).toContain(':durable_done + :durable_next <= :copy_limit');
  expect(leaf).toContain('generate_series(1, :leaf_kept, :leaf_batch_rows)');
  expect(leaf).toContain('TRUNCATE TABLE ONLY %s CONTINUE IDENTITY RESTRICT');
  expect(restore).toContain('rows = least(:leaf_batch_rows, :leaf_kept - :first_row + 1)');
  expect(restore).toContain('payload <= :batch_payload_limit');
  expect(restore).toContain('WHERE row_no >= %s AND row_no < %s RETURNING 1');
  expect(restore).toContain(':durable_now + 2 * payload + :row_overhead * rows');
  expect(restore).toContain(':durable_next <= :leaf_limit');
  expect(restore.indexOf('AS batch_valid')).toBeLessThan(restore.indexOf('INSERT INTO'));
  const plan = statements('scripts/deploy/dev-database-purge-preview.sql');
  expect(plan).toContain('JOIN pg_publication_tables');
  expect(plan).toContain("c.relkind <> 'r' OR n.nspname <> 'public'");
  expect(plan).toContain("pg_partition_tree('public.audit_table_changes'::regclass)");
  expect(plan).toContain('least(:batch_rows, :batch_payload_limit / greatest(largest_row, 1)');
  expect(rewrite).toContain(":'plan_id' = :'expected_plan' AND :copy_bytes <= :copy_limit");
  expect(rewrite).toContain('ORDER BY pg_total_relation_size(oid), oid');
  expect(plan).toContain('t.relid = x.oid::regclass AND t.isleaf');
  expect(plan.indexOf('AS leaf_eligible')).toBeLessThan(plan.indexOf(String.raw`\ir dev-database-purge-rewrite.sql`));
  precedes(rewrite, 'INSERT INTO archive.dev_fixture_purge_receipts');
});

test('the driver samples WAL and disk before applying and passes those budgets into the rewrite', () => {
  const script = read('scripts/deploy/dev-database-size.sh');
  const plan = script.indexOf('-v apply=false');
  const disk = script.indexOf('disk_line="$(disk)"');
  const guard = script.indexOf('elif ((status != 0)); then');
  const apply = script.indexOf('-v apply=true');
  expect(plan).toBeGreaterThan(0);
  expect(disk).toBeGreaterThan(plan);
  expect(guard).toBeGreaterThan(disk);
  expect(apply).toBeGreaterThan(guard);
  expect(script).toContain('headroom="$(node "$helper" headroom "$disk_line" "$reserve")" || status=$?');
  expect(script).toContain('elif [[ "$APPLY" == true && "$(field .matched "$preview")" != 0 ]]; then');
  expect(script).toContain('-v "copy_limit=$(field .copy_limit "$budgets")"');
  expect(script).toContain('-v "wal_bytes=$(field .wal_bytes "$preview")"');
  expect(script).toContain('-v "wal_insert_bytes=$(field .wal_insert_bytes "$preview")"');
  expect(script).toContain('-v "wal_limit=$(field .wal_limit "$budgets")"');
  expect(script).toContain('headroom "$(disk)" "$((spill_bytes + cushion_bytes))"');
  expect(script).toContain('-v "spill_bytes=$spill_bytes"');
  expect(script).toContain('-v "stmt=${seconds}s"');
  expect(script).toContain('psql -X -w -A -q -t -v ON_ERROR_STOP=1 -v "stmt=${seconds}s"');
  expect(script).toContain('sql "$(conf report.statementSeconds)" -v "full=$1"');
  expect(script).toContain('sql "$(conf report.statementSeconds)" -v "run_id=$GITHUB_RUN_ID" -f scripts/deploy/dev-database-purge-receipt.sql');
  expect(script.indexOf('receipt="$(read_receipt)" || stop purge-receipt-query')).toBeGreaterThan(0);
  expect(script.indexOf('receipt="$(read_receipt)" || stop purge-receipt-query')).toBeLessThan(plan);
  expect(script.indexOf('if receipt="$(read_receipt)"')).toBeGreaterThan(apply);
  expect(script).toContain('rewrite-receipt-unconfirmed');
  expect(script).not.toMatch(/run_batch|dev-database-purge-batch/);
  expect(script).toContain('budgets="$(node "$helper" reserve "$preview")" || stop rewrite-reserve');
  expect(script).toContain('reserve="$(field .reserve_bytes "$budgets")" || stop rewrite-reserve');
  expect(script).toContain('sql "$(conf purge.rewriteStatementSeconds)" -v apply=true');
  expect(script).toContain('sql "$(conf purge.previewStatementSeconds)" -v apply=false');
  expect(script).not.toMatch(/vacuum|check_headroom "\$bytes"/i);
  expect(script).toContain('timeout --kill-after=10s "$((seconds + 60))s" psql');
});

test('the workflow only targets DEV from main and defaults to read-only', () => {
  const workflow = yaml.parse(read('.github/workflows/dev-database-size.yml'));
  const { inputs } = workflow.on.workflow_dispatch;
  expect(workflow.on.schedule).toEqual([{ cron: '41 5 * * *' }]);
  expect(inputs.target.options).toEqual(['dev']);
  expect(inputs.mode.default).toBe('size-report');
  expect(inputs.apply.default).toBe(false);
  expect(inputs.preview_token.type).toBe('string');
  expect(inputs.vacuum_full).toBeUndefined();
  expect(read('.github/workflows/dev-database-size.yml')).not.toMatch(/vacuum/i);
  const driver = read('scripts/deploy/dev-database-size.sh');
  expect(driver).toContain('if [[ "$APPLY" == true ]]; then');
  expect(driver).toMatch(/if \[\[ "\$APPLY" == true \]\]; then\s+\[\[ .*PREVIEW_TOKEN.*\|\|\s+stop purge-run-or-preview-token/);
  expect(driver.indexOf('stop purge-run-or-preview-token')).toBeGreaterThan(0);
  expect(driver.indexOf('stop purge-run-or-preview-token')).toBeLessThan(driver.indexOf('-v apply=true'));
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
  expect(run.trim().split('\n').at(-1).trim()).toBe('exec bash scripts/deploy/dev-database-size.sh');
  expect(run.indexOf('stop not-dev')).toBeLessThan(run.indexOf('exec bash'));
});

test('the complete database SQL inventory permits only the checked leaf truncate and scratch cleanup', () => {
  const scripts = new Map(readdirSync(path.join(root, 'scripts/deploy'))
    .filter(name => /^dev-database-.*\.sql$/.test(name))
    .map(name => [name, read(`scripts/deploy/${name}`)]));
  scripts.set('dev-database-size.sh', read('scripts/deploy/dev-database-size.sh'));
  const includes = [...scripts.values()].flatMap(source =>
    [...source.matchAll(/\\(?:i|ir|include|include_relative)\s+([^\s']+)/g)].map(match => match[1]));
  expect(includes.sort()).toEqual([
    ...Array(7).fill('dev-database-purge-guard.sql'),
    'dev-database-purge-scope.sql', 'dev-database-purge-rewrite.sql',
    'scripts/deploy/dev-database-purge-leaf.sql', 'scripts/deploy/dev-database-purge-restore.sql',
    ':leaf_script', ':batch_script',
  ].sort());
  const leaf = 'dev-database-purge-leaf.sql';
  const rewrite = 'dev-database-purge-rewrite.sql';
  const truncate = "SELECT format('TRUNCATE TABLE ONLY %s CONTINUE IDENTITY RESTRICT', :leaf_oid::regclass)";
  const guard = String.raw`\ir dev-database-purge-guard.sql`;
  const guarded = [guard, truncate, String.raw`\gexec`].join('\n');
  const targets = files => {
    const commands = [];
    for (const [name, source] of files) {
      const sql = source.replace(/^\s*--[^\n]*/gm, '')
        .replace("has_table_privilege(c.oid, 'TRUNCATE')", '');
      for (const match of sql.matchAll(/\b(?:TRUNCATE|DELETE|DROP|ALTER|VACUUM|MERGE|UPDATE|REINDEX|CLUSTER)\b/gi)) {
        const from = sql.lastIndexOf('\n', match.index) + 1;
        const to = sql.indexOf('\n', match.index);
        commands.push([name, sql.slice(from, to < 0 ? undefined : to).trim()]);
      }
    }
    return commands;
  };
  const allowed = [
    [leaf, ') ON COMMIT DROP;'],
    [leaf, truncate],
    [leaf, 'DROP TABLE pg_temp.dev_purge_survivors;'],
    ['dev-database-purge-scope.sql', "WHEN 'DELETE' THEN a.row_old IS NOT NULL AND a.row_new IS NULL"],
    ['dev-database-purge-scope.sql', "WHEN 'UPDATE' THEN a.row_old IS NOT NULL AND a.row_new IS NOT NULL"],
  ];
  expect(targets(scripts)).toEqual(allowed);
  expect(scripts.get(leaf)).toContain(guarded);
  const checked = scripts.get('dev-database-purge-preview.sql');
  expect(checked).toContain('LOCK TABLE public.providers, public.feature_flags, public.scope_ladder_edges, public.scope_type_aliases IN SHARE MODE;');
  expect(checked).toContain("FROM jsonb_to_recordset(:'rewrites'::jsonb) AS x(oid oid)");
  expect(checked).toMatch(/FROM pg_partition_tree\('public\.audit_table_changes'::regclass\) t\s+WHERE t\.relid = x\.oid::regclass AND t\.isleaf/);
  expect(scripts.get(rewrite)).toContain(String.raw`\\set leaf_oid %s\n\\set leaf_kept`);
  expect(scripts.get(rewrite)).toContain("oid, kept, bytes, batch_rows, wal_row_overhead)\nFROM jsonb_to_recordset(:'rewrites'::jsonb)");
  expect([...scripts.values()].join('\n').match(/\bset\s+leaf_oid\b/gi)).toEqual(['set leaf_oid']);
  for (const [name, sql] of scripts) {
    const extra = new Map(scripts).set(name, `${sql}\nTRUNCATE TABLE ONLY public.synthetic_other CONTINUE IDENTITY RESTRICT;`);
    expect(targets(extra)).not.toEqual(allowed);
  }
  for (const altered of [
    truncate.replace(':leaf_oid::regclass', "'public.synthetic_other'::regclass"),
    truncate.replace('ONLY %s', 'ONLY public.synthetic_other'),
    truncate.replace('ONLY %s', 'ONLY %s, public.synthetic_other'),
    truncate.replace('RESTRICT', 'CASCADE'),
  ]) {
    const changed = new Map(scripts).set(leaf, scripts.get(leaf).replace(truncate, altered));
    expect(targets(changed)).not.toEqual(allowed);
  }

  // Follow the checked OID through the generated psql file. A suffix match on
  // "oid, kept" also accepts a cast of a different relation as the first argument.
  const assignment = String.raw`SELECT format(E'\\set leaf_oid %s\n\\set leaf_kept %s\n\\set leaf_limit %s\n\\set leaf_batch_rows %s\n\\set wal_row_overhead %s\n\\i scripts/deploy/dev-database-purge-leaf.sql',
  oid, kept, bytes, batch_rows, wal_row_overhead)
FROM jsonb_to_recordset(:'rewrites'::jsonb) AS x(oid oid, kept bigint, bytes bigint, batch_rows integer, wal_row_overhead bigint)
ORDER BY pg_total_relation_size(oid), oid
\g :leaf_script
\i :leaf_script`;
  const membership = `OR NOT EXISTS (SELECT 1 FROM pg_partition_tree('public.audit_table_changes'::regclass) t
        WHERE t.relid = x.oid::regclass AND t.isleaf)`;
  const eligibility = String.raw`\if :leaf_eligible
\else
\echo '{"section":"stop","reason":"rewrite-leaf-ineligible"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif`;
  const checkedPath = files => {
    const preview = files.get('dev-database-purge-preview.sql');
    const stages = [
      'WITH leaves AS MATERIALIZED (:leaf_scan), sized AS (',
      'FROM leaves WHERE matched > 0',
      "SELECT coalesce(jsonb_agg(jsonb_build_object('oid', leaf, 'matched', matched, 'kept', kept, 'bytes', bytes,",
      "ORDER BY leaf), '[]'::jsonb) AS rewrites,",
      '(SELECT jsonb_agg(ROW(leaf, pg_relation_filenode(leaf), versions) ORDER BY leaf)\n        FROM leaves) AS ledger_versions,',
      "SELECT 1 FROM jsonb_to_recordset(:'rewrites'::jsonb) AS x(oid oid)\n    JOIN pg_class c ON c.oid = x.oid",
      membership, ') AS leaf_eligible,', eligibility,
      String.raw`\if :apply
\ir dev-database-purge-rewrite.sql`,
    ];
    let offset = 0;
    for (const stage of stages) {
      const index = preview.indexOf(stage, offset);
      if (index < 0) return false;
      offset = index + stage.length;
    }
    if (!files.get(rewrite).includes(`\n${assignment}\n`) || !files.get(leaf).includes(guarded)) return false;
    // Outside the one assignment only direct reads are permitted. Inventory
    // gset as well because it can construct variable names with a prefix.
    const restore = 'dev-database-purge-restore.sql';
    const reads = { [leaf]: 3, [restore]: 3 };
    const assignments = {
      [leaf]: 4, [restore]: 6, [rewrite]: 1, 'dev-database-purge-guard.sql': 2,
      'dev-database-purge-preview.sql': 5, 'dev-database-purge-scope.sql': 1, 'dev-database-size-report.sql': 1,
    };
    for (const [name, source] of files) {
      const sql = name === rewrite ? source.replace(assignment, '') : source;
      if ((sql.match(/:leaf_oid::regclass/g) || []).length !== (reads[name] || 0)) return false;
      if (/leaf_oid/i.test(sql.replaceAll(':leaf_oid::regclass', ''))) return false;
      const writes = sql.match(/\\gset[^\n]*/gi) || [];
      if (writes.length !== (assignments[name] || 0) || writes.some(command => command !== '\\gset')) return false;
      let remaining = sql.replaceAll(":'rewrites'::jsonb", '');
      if (name === 'dev-database-purge-preview.sql') {
        remaining = remaining.replace("ORDER BY leaf), '[]'::jsonb) AS rewrites,", '')
          .replace(') AS leaf_eligible,', '').replace(eligibility, '');
      }
      if (name === 'dev-database-size.sh') {
        remaining = remaining.replace('leaf_script="$(mktemp "$RUNNER_TEMP/purge-leaves.XXXXXX")"', '')
          .replace(`trap 'rm -f -- "$leaf_script" "$batch_script"' EXIT`, '')
          .replace('-v "leaf_script=$leaf_script" -v "batch_script=$batch_script" -f "$purge_sql"', '');
      }
      if (/\b(?:rewrites|leaf_eligible|leaf_script)\b/i.test(remaining)) return false;
    }
    return true;
  };
  expect(checkedPath(scripts)).toBe(true);
  const substitute = (name, before, after) => new Map(scripts).set(name, scripts.get(name).replace(before, after));
  expect(checkedPath(substitute(rewrite, '  oid, kept', "  'public.synthetic_other'::regclass::oid, kept"))).toBe(false);
  expect(checkedPath(substitute(rewrite, ":'rewrites'::jsonb", "'[]'::jsonb"))).toBe(false);
  expect(checkedPath(substitute('dev-database-purge-preview.sql', membership, 'OR false'))).toBe(false);
  expect(checkedPath(substitute(leaf, guarded, truncate))).toBe(false);
  for (const writer of [
    "SELECT 'public.synthetic_other'::regclass::oid AS leaf_oid\n\\gset",
    'SELECT 1 AS oid\n\\gset leaf_',
    'SELECT 1 AS "leaf_oid"\n\\gset',
    '\\set leaf_oid 1',
    '\\getenv leaf_oid OTHER',
    "SELECT '[]'::jsonb AS rewrites\n\\gset",
    '\\set leaf_eligible true',
    '\\set leaf_script other.sql',
  ]) {
    for (const [name, source] of scripts) {
      const changed = new Map(scripts).set(name, `${writer}\n${source}`);
      expect(checkedPath(changed)).toBe(false);
    }
    expect(checkedPath(substitute(leaf, guarded, `${writer}\n${guarded}`))).toBe(false);
  }
});
