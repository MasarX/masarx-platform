const { readFileSync } = require('node:fs');
const path = require('node:path');
const yaml = require('yaml');
const size = require('../../../scripts/deploy/dev-database-size.cjs');
const { devConsoleFixture, devLabelFixture } = require('../../../scripts/deploy/dev-synthetic-fixture.cjs');

const root = path.resolve(__dirname, '../../..');
const read = file => readFileSync(path.join(root, file), 'utf8');
const config = size.loadConfig();

function report(databaseBytes) {
  return [
    { section: 'database', database_bytes: databaseBytes, wal_bytes: null, schemas: [] },
    { section: 'tables', rows: [{
      relation: 'public.audit_table_changes_2026_12', partition_root: 'public.audit_table_changes',
      total_bytes: 3e8, table_bytes: 2e8, index_bytes: 5e7, toast_bytes: 5e7, live_rows_estimate: 1000,
      dead_rows: 10, last_vacuum: null, last_autovacuum: '2026-12-07T00:00:00+00:00',
    }] },
    { section: 'partitioned', rows: [{ relation: 'public.audit_table_changes', partitions: 2, total_bytes: 3e8 }] },
    { section: 'indexes', rows: [{ index: 'public.audit_pk', relation: 'public.audit_table_changes_2026_12', bytes: 1e7 }] },
    { section: 'growth', relation: 'public.audit_table_changes_2026_12', column: 'created_at',
      days: [{ day: '2026-12-01', rows: 40 }, { day: '2026-12-02', rows: 60 }] },
    { section: 'audit_writers', rows: [{ table: 'settings', op: 'INSERT', rows: 90, stored_bytes: 1e6 }] },
  ];
}

test('the quota configuration is valid and warns before it fails', () => {
  expect(config.warnRatio).toBe(0.7);
  expect(config.failRatio).toBe(0.9);
  expect(() => size.loadConfig(JSON.stringify({ ...config, warnRatio: 0.95 }))).toThrow('invalid');
  expect(() => size.loadConfig(JSON.stringify({ ...config, growthSince: '12 Nov' }))).toThrow('invalid');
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

test('an incomplete report is rejected', () => {
  expect(() => size.summarizeReport(report(1).filter(line => line.section !== 'indexes'), config))
    .toThrow('missing indexes section');
  expect(() => size.parseLines('{"section":"database"\n')).toThrow('invalid report line');
});

test('a dry-run purge must not report deletions', () => {
  const lines = apply => [
    { section: 'size', phase: 'before', apply, database_bytes: 9e8 },
    { section: 'fixture_leftovers', live_fixture_tenants: 0 },
    { section: 'purge', target: 'audit_rows_of_removed_fixture_tenants', removed_fixture_tenants: 3, matched: 7, deleted: 7 },
    { section: 'size', phase: 'after', apply, database_bytes: 2e8 },
  ];
  expect(() => size.summarizePurge(lines(false))).toThrow('invalid purge counts');
  expect(size.summarizePurge(lines(true))).toContain('matched=7 deleted=7');
  expect(() => size.summarizePurge(lines(true).slice(0, 3))).toThrow('incomplete purge output');
});

test('the size report only reads', () => {
  const sql = read('scripts/deploy/dev-database-size-report.sql').replace(/--[^\n]*/g, '');
  expect(sql).toMatch(/^\s*\\set ON_ERROR_STOP 1\s*BEGIN READ ONLY;/);
  expect(sql.trim()).toMatch(/ROLLBACK;$/);
  expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|VACUUM|GRANT|REVOKE|COMMIT)\b/i);
});

test('the purge is keyed by the fixture markers and is a dry run unless applied', () => {
  const sql = read('scripts/deploy/dev-database-purge.sql');
  const markers = [...sql.matchAll(/'\^\(([^)]+)\)-\[0-9a-f\]\{8\}/g)].map(match => match[1]);
  expect(markers.length).toBe(2);
  for (const marker of markers) expect(marker).toBe(`${devLabelFixture.prefix}|${devConsoleFixture.prefix}`);
  expect(sql).toContain('WHERE NOT EXISTS (SELECT 1 FROM public.organizations AS o WHERE o.id::text = f.id)');
  expect(sql).toContain("a.created_at < now() - interval '1 hour'");
  const deletes = sql.match(/\bDELETE FROM [^\n]+\n[^\n]+/g);
  expect(deletes).toEqual([
    'DELETE FROM public.audit_table_changes AS a\n  WHERE :apply AND (a.tableoid, a.ctid) IN (SELECT tableoid, ctid FROM target)',
  ]);
  const applyBlock = sql.slice(sql.indexOf(String.raw`\if :apply`)).split('\n');
  expect(applyBlock[1]).toBe('COMMIT;');
  const otherwise = applyBlock.indexOf(String.raw`\else`);
  expect(applyBlock.slice(otherwise + 1, otherwise + 3)).toEqual(['ROLLBACK;', String.raw`\endif`]);
  const statements = sql.replace(/--[^\n]*/g, '');
  expect(statements).not.toMatch(/VACUUM FULL|TRUNCATE|DROP /);
  expect(statements).toContain("CASE WHEN :vacuum_full THEN 'FULL, ' ELSE '' END");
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
  expect(run).toContain('[[ "$TARGET" == dev && "$GITHUB_REF" == refs/heads/main ]] || stop target');
  expect(run).toContain('select(.name == "EDGE_ENVIRONMENT")');
  expect(run).toContain('[[ "$MODE" == purge || "$APPLY" == false ]] || stop apply-needs-purge');
  expect(run).toContain('[[ "$APPLY" == true || "$VACUUM_FULL" == false ]] || stop vacuum-full-needs-apply');
  expect(run).toContain('-f scripts/deploy/dev-database-purge.sql');
  expect(run).toContain('-f scripts/deploy/dev-database-size-report.sql');
});
