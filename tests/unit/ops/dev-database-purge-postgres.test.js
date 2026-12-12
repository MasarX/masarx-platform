'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const repo = path.resolve(__dirname, '../../..');
const image = 'postgres@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9';
const cutoff = Date.UTC(2025, 0, 2) / 1000;

function rehearse(root, scenario) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dev-purge-postgres-'));
  const name = `dev-purge-${randomUUID()}`;
  let started = false;
  const docker = (args, options = {}) => {
    const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000, ...options });
    if (result.error) throw result.error;
    return result;
  };
  const psql = (args, input) => docker(['exec', '-i', '-w', '/work', name, 'psql', '-XqAt',
    '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', ...args], { input });
  const query = sql => {
    const result = psql([], sql);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    const scripts = path.join(dir, 'scripts/deploy');
    mkdirSync(scripts, { recursive: true });
    for (const file of readdirSync(path.join(root, 'scripts/deploy'))) {
      if (/^dev-database-purge-.*\.sql$/.test(file)) cpSync(path.join(root, 'scripts/deploy', file), path.join(scripts, file));
    }
    writeFileSync(path.join(scripts, 'dev-database-size.sh'), `#!/bin/bash
set -eu
counter=/tmp/purge-metric-count
calls=$(cat "$counter" 2>/dev/null || echo 0)
printf '%s' "$((calls + 1))" > "$counter"
if [[ -r /tmp/purge-wal-at && "$calls" -eq "$(cat /tmp/purge-wal-at)" ]]; then
  psql -XqAt -U postgres -v ON_ERROR_STOP=1 \
    -c "INSERT INTO public.purge_wal_noise SELECT repeat(md5(i::text), 16) FROM generate_series(1, 16000) i" >/dev/null
fi
if [[ -r /tmp/purge-metric-cutoff && "$calls" -ge "$(cat /tmp/purge-metric-cutoff)" ]]; then
  echo -1
else
  echo 900000000
fi
`);
    // Initialize and run the server on its local Unix socket, with no network or host database access.
    const start = docker(['run', '-d', '--name', name, '--network', 'none',
      '--mount', `type=bind,source=${dir},target=/work,readonly`,
      '-e', 'POSTGRES_PASSWORD', image], { env: { ...process.env, POSTGRES_PASSWORD: randomUUID() } });
    assert.equal(start.status, 0, start.stderr);
    started = true;
    // The entrypoint's temporary initialization server accepts Unix sockets only.
    const ready = docker(['exec', name, 'bash', '-c', 'until pg_isready -q -h localhost; do sleep .1; done']);
    assert.equal(ready.status, 0, ready.stderr);
    scenario({ query, psql, docker, name });
  } finally {
    try {
      if (started) {
        const removed = docker(['rm', '-fv', name]);
        assert.equal(removed.status, 0, removed.stderr);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

function setup({ query }, root) {
  query(`
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE SCHEMA archive;
CREATE TABLE public.organizations (id uuid PRIMARY KEY);
CREATE TABLE public.settings (id uuid PRIMARY KEY);
CREATE TABLE public.purge_wal_noise (payload text);
CREATE TABLE public.audit_table_changes (
  id uuid DEFAULT gen_random_uuid(), organization_id uuid NOT NULL, schema_name text NOT NULL,
  table_name text NOT NULL, row_new jsonb, row_old jsonb, created_at timestamptz NOT NULL,
  PRIMARY KEY (id, organization_id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE public.purge_old PARTITION OF public.audit_table_changes
  FOR VALUES FROM (MINVALUE) TO (to_timestamp(${cutoff}));
CREATE TABLE public.purge_new PARTITION OF public.audit_table_changes
  FOR VALUES FROM (to_timestamp(${cutoff})) TO (MAXVALUE);
CREATE INDEX ON public.audit_table_changes (organization_id, created_at);
CREATE INDEX ON public.audit_table_changes (schema_name, table_name);
CREATE TABLE fixture (org uuid DEFAULT gen_random_uuid(), client uuid DEFAULT gen_random_uuid());
INSERT INTO fixture DEFAULT VALUES;
INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, row_new, created_at)
SELECT org, 'public', 'organizations', jsonb_build_object('id', org,
  'name', 'dev-label-probe-' || org, 'slug', 'dev-label-probe-' || org), to_timestamp(${cutoff} - 30)
FROM fixture UNION ALL
SELECT org, 'public', 'clients', jsonb_build_object('id', client, 'organization_id', org), to_timestamp(${cutoff} - 20)
FROM fixture UNION ALL
SELECT org, 'public', 'shipments', jsonb_build_object('item', 1), to_timestamp(${cutoff} - 10)
FROM fixture UNION ALL
SELECT gen_random_uuid(), 'public', 'settings', jsonb_build_object('scope_id', client), to_timestamp(${cutoff} + 10)
FROM fixture UNION ALL
SELECT gen_random_uuid(), 'public', 'shipments', jsonb_build_object('item', 2), to_timestamp(${cutoff} - 10)
FROM fixture;
CREATE TABLE original_rows AS TABLE public.audit_table_changes;
`);
  // The baseline does not have the receipt migration. All other cases run against its original SQL.
  const migrations = readdirSync(path.join(root, 'supabase/migrations'));
  const receipt = migrations.find(file => file.endsWith('_dev_fixture_purge_receipts.sql'));
  if (receipt) query(readFileSync(path.join(root, 'supabase/migrations', receipt), 'utf8'));
}

function plan({ psql }, apply, extra = {}) {
  const params = {
    stmt: '20s', apply, cutoff, row_overhead: 512, leaf_overhead: 1048576, scope_rows: 4096,
    max_leaves: 64, work_mem: '4096kB', maintenance_work_mem: '16384kB', spill_limit: '32768kB',
    copy_limit: 8 * 2 ** 20, wal_bytes: 0, wal_insert_bytes: 0, wal_limit: 64 * 2 ** 20,
    batch_rows: 128, batch_payload_limit: 8388608, spill_bytes: 33554432, cushion_bytes: 200000000,
    leaf_script: '/tmp/purge-leaves.sql', batch_script: '/tmp/purge-batches.sql', run_id: 1,
    ...extra,
  };
  const result = psql([...Object.entries(params).flatMap(([key, val]) => ['-v', `${key}=${val}`]),
    '-f', 'scripts/deploy/dev-database-purge-preview.sql']);
  return { ...result, lines: result.stdout.trim().split('\n').filter(Boolean).map(JSON.parse) };
}

function preview(stack, extra = {}) {
  const result = plan(stack, false, extra);
  assert.equal(result.status, 0, result.stderr);
  return result.lines.find(row => row.section === 'preview');
}

function apply(stack, expected, extra = {}) {
  return plan(stack, true, {
    cutoff: expected.cutoff_epoch, expected_plan: expected.plan_id,
    wal_bytes: expected.wal_bytes, wal_insert_bytes: expected.wal_insert_bytes, ...extra,
  });
}

function executeCases(root) {
  const failures = [];
  rehearse(root, stack => {
    const { query, docker, name } = stack;
    setup(stack, root);
    const check = (label, fn) => {
      // An unexpected commit on a failing revision must not empty the next case's input.
      query('TRUNCATE public.audit_table_changes; INSERT INTO public.audit_table_changes TABLE original_rows');
      try { fn(); } catch (error) { failures.push(new Error(label, { cause: error })); }
    };
    const snapshot = () => query('SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM public.audit_table_changes a');
    check('preview rejects survivors above the payload limit', () => {
      const result = plan(stack, false, { batch_payload_limit: 20 });
      assert.notEqual(result.status, 0);
      assert(result.lines.some(line => line.reason === 'rewrite-survivor-payload-limit'));
    });
    check('preview rejects a leaf trigger', () => {
      query(`CREATE FUNCTION public.keep_audit_row() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RETURN NEW; END $$;
        CREATE TRIGGER purge_test BEFORE INSERT ON public.purge_old
          FOR EACH ROW EXECUTE FUNCTION public.keep_audit_row();`);
      try {
        const result = plan(stack, false);
        assert.notEqual(result.status, 0);
        assert(result.lines.some(line => line.reason === 'rewrite-leaf-ineligible'));
      } finally {
        query('DROP TRIGGER purge_test ON public.purge_old');
      }
    });
    check('preview rejects a published leaf', () => {
      query('CREATE PUBLICATION purge_test FOR TABLE public.purge_old');
      try {
        const result = plan(stack, false);
        assert.notEqual(result.status, 0);
        assert(result.lines.some(line => line.reason === 'rewrite-published'));
      } finally {
        query('DROP PUBLICATION purge_test');
      }
    });
    check('locked apply refuses to rewrite changed row versions with identical counts and sizes', () => {
      const expected = preview(stack);
      query(`UPDATE public.audit_table_changes SET row_new = '{"item":3}' WHERE row_new = '{"item":2}'`);
      const before = snapshot();
      const result = apply(stack, expected);
      assert.notEqual(result.status, 0);
      assert(result.lines.some(line => line.reason === 'rewrite-plan-changed'));
      assert.equal(snapshot(), before);
    });
    check('the next phase reserves WAL before writing even with positive remaining budget', () => {
      const expected = preview(stack);
      const result = apply(stack, expected, { wal_limit: 1024 });
      assert.notEqual(result.status, 0);
      assert(result.lines.some(line => line.reason === 'rewrite-disk-or-wal-limit' &&
        line.wal_used_bytes < 1024 && line.next_wal_bytes > 1024));
    });
    const readReceipt = run => {
      const result = stack.psql(['-v', 'stmt=20s', '-v', `run_id=${run}`, '-f', 'scripts/deploy/dev-database-purge-receipt.sql']);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim() ? JSON.parse(result.stdout) : null;
    };
    check('WAL growth between phases refuses the next write and rolls back', () => {
      const expected = preview(stack, { cutoff: cutoff + 20 });
      const before = snapshot();
      docker(['exec', name, 'bash', '-c', 'rm -f /tmp/purge-metric-count && echo 3 > /tmp/purge-wal-at']);
      try {
        const wal_limit = expected.wal_segment_bytes + 6 * 2 ** 20;
        const result = apply(stack, expected, { wal_limit });
        assert.notEqual(result.status, 0);
        assert(result.lines.some(line => line.reason === 'rewrite-disk-or-wal-limit' &&
          line.wal_used_bytes > 6 * 2 ** 20 && line.wal_used_bytes < wal_limit &&
          line.wal_used_bytes + line.next_wal_bytes > wal_limit));
        assert.equal(snapshot(), before);
        assert.equal(readReceipt(1), null);
      } finally {
        docker(['exec', name, 'rm', '-f', '/tmp/purge-wal-at']);
      }
    });
    check('a missing disk sample after truncate rolls back the rows and receipt', () => {
      const expected = preview(stack);
      const before = snapshot();
      docker(['exec', name, 'bash', '-c', 'rm -f /tmp/purge-metric-count && echo 3 > /tmp/purge-metric-cutoff']);
      try {
        const result = apply(stack, expected);
        assert.notEqual(result.status, 0);
        assert(result.lines.some(line => line.reason === 'rewrite-disk-or-wal-limit'));
        assert.equal(snapshot(), before);
        assert.equal(readReceipt(1), null);
      } finally {
        docker(['exec', name, 'rm', '-f', '/tmp/purge-metric-cutoff']);
      }
    });
    check('fixture evidence survives one pass and the same rows are purged after the cutoff advances', () => {
      const first = preview(stack);
      const survivors = JSON.parse(snapshot()).filter(row => row.row_new?.item !== 1);
      const result = apply(stack, first, { cutoff });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(first.matched, 1);
      assert.deepEqual(JSON.parse(snapshot()), survivors);
      const next = preview(stack, { cutoff: cutoff + 20 });
      assert.equal(next.matched, 3);
      const nextResult = apply(stack, next, { run_id: 2 });
      assert.equal(nextResult.status, 0, nextResult.stderr);
      assert.deepEqual(JSON.parse(snapshot()), survivors.filter(row => row.row_new?.item === 2));
      assert.equal(query('SELECT sum(deleted_rows) FROM archive.dev_fixture_purge_receipts WHERE run_id IN (1, 2)'), '4');
    });
    check('a separate session recovers the committed receipt with only aggregate data', () => {
      query(`WITH new_fixture AS (SELECT gen_random_uuid() AS id)
        INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, row_new, created_at)
        SELECT id, 'public', 'organizations', jsonb_build_object('id', id,
          'name', 'dev-label-probe-' || id, 'slug', 'dev-label-probe-' || id), to_timestamp(${cutoff} - 3600)
        FROM new_fixture`);
      const expected = preview(stack, { cutoff: cutoff + 20 });
      const result = apply(stack, expected, { run_id: 3 });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(readReceipt(3), {
        section: 'rewrite', run_id: 3, deleted: expected.matched, leaves: expected.leaves,
        oldest: expected.oldest, newest: expected.newest,
        cutoff: new Date(expected.cutoff_epoch * 1000).toISOString().replace('.000Z', '+00:00'),
      });
      assert.equal(query(`SELECT bool_and(NOT has_table_privilege(role, 'archive.dev_fixture_purge_receipts', 'SELECT')
        AND NOT has_table_privilege(role, 'archive.dev_fixture_purge_receipts', 'INSERT'))
        FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) role`), 't');
    });
  });
  if (failures.length) throw new AggregateError(failures, failures.map(err => `${err.message}: ${err.cause.message}`).join('\n'));
}

if (typeof test === 'function') {
  test('the DEV purge rehearses previews, rollback, fixture evidence and receipts on isolated PostgreSQL', () => {
    executeCases(repo);
  }, 90_000);
} else {
  executeCases(path.resolve(process.argv[2] || repo));
}
