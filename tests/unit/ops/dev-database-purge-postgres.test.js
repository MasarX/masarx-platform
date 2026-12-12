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
  const providers = readFileSync(path.join(repo, 'supabase/migrations/202510110004_webhook_integration.sql'), 'utf8');
  query(`
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE SCHEMA archive;
CREATE TABLE public.organizations (id uuid PRIMARY KEY);
CREATE TABLE public.clients (id uuid PRIMARY KEY, organization_id uuid);
CREATE TABLE public.webhook_sources (id uuid PRIMARY KEY, organization_id uuid, sender_id uuid);
CREATE TABLE public.senders (id uuid PRIMARY KEY, client_id uuid);
CREATE TABLE public.settings (id uuid PRIMARY KEY, scope_id uuid);
CREATE TABLE public.settings_versions (id uuid PRIMARY KEY, scope_id uuid);
CREATE TABLE public.settings_cache (id uuid PRIMARY KEY, settings_scope_id uuid);
CREATE TABLE public.api_route_packs (id uuid PRIMARY KEY, scope_id uuid);
CREATE TABLE public.scope_type_registry (scope_type text PRIMARY KEY, entity_table regclass, id_column text, is_enabled boolean);
INSERT INTO public.scope_type_registry VALUES
  ('client', 'public.clients', 'id', true), ('tenant', 'public.organizations', 'id', true),
  ('sender', 'public.senders', 'id', true), ('source', 'public.webhook_sources', 'id', true);
CREATE TABLE public.feature_flags (id uuid PRIMARY KEY, scope_type text, scope_id uuid);
${providers.slice(providers.indexOf('CREATE TABLE providers ('), providers.indexOf('CREATE INDEX idx_providers_organization'))}
INSERT INTO public.scope_type_registry VALUES ('resource', 'public.providers', 'id', true);
CREATE TABLE public.scope_type_aliases (alias text PRIMARY KEY, scope_type text);
INSERT INTO public.scope_type_aliases VALUES ('organization', 'tenant');
CREATE TABLE public.scope_ladder_edges (child_scope_type text, parent_scope_type text,
  child_table regclass, child_id_column text, child_parent_column text, is_enabled boolean);
INSERT INTO public.scope_ladder_edges VALUES
  ('sender', 'client', 'senders', 'id', 'client_id', true),
  ('client', 'tenant', 'clients', 'id', 'organization_id', true),
  ('source', 'sender', 'webhook_sources', 'id', 'sender_id', true),
  ('source', 'tenant', 'webhook_sources', 'id', 'organization_id', true),
  ('resource', 'tenant', 'providers', 'id', 'organization_id', true);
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
SELECT org, 'public', 'shipments', jsonb_build_object('item', 1, 'organization_id', org), to_timestamp(${cutoff} - 10)
FROM fixture UNION ALL
SELECT '00000000-0000-0000-0000-000000000000'::uuid, 'public', 'settings', jsonb_build_object('scope_type', 'client', 'scope_id', client), to_timestamp(${cutoff} + 10)
FROM fixture
UNION ALL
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
    check('a transferred client cannot lose its two live events or scoped setting at either cutoff', () => {
      query(`
        TRUNCATE public.audit_table_changes;
        INSERT INTO public.organizations VALUES (gen_random_uuid());
        INSERT INTO public.clients SELECT client, id FROM fixture CROSS JOIN public.organizations;
        WITH data AS (
          SELECT org, client, id AS live, '00000000-0000-0000-0000-000000000000'::uuid AS nil,
            jsonb_build_object('id', org, 'name', 'dev-label-probe-' || org, 'slug', 'dev-label-probe-' || org) AS marker,
            jsonb_build_object('id', client, 'organization_id', org) AS original,
            jsonb_build_object('id', client, 'organization_id', id) AS moved
          FROM fixture CROSS JOIN public.organizations
        )
        INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, row_old, row_new, created_at)
        SELECT owner_id, 'public', kind, previous, current_row, to_timestamp(${cutoff} - 3600)
        FROM data CROSS JOIN LATERAL (VALUES
          (nil, 'organizations', NULL, marker),
          (nil, 'organizations', NULL, jsonb_build_object('id', live, 'name', 'active')),
          (org, 'clients', NULL, original),
          (live, 'clients', original, moved),
          (nil, 'organizations', marker, NULL),
          (live, 'clients', moved, moved || '{"status":"active"}'::jsonb),
          (nil, 'settings', NULL, jsonb_build_object('scope_type', 'client', 'scope_id', client))
        ) AS events(owner_id, kind, previous, current_row);`);
      try {
        const before = snapshot();
        const live = rows => JSON.parse(rows).filter(row => row.table_name === 'settings' ||
          (row.table_name === 'clients' && row.row_old));
        assert.equal(live(before).length, 3);
        for (const epoch of [cutoff, cutoff + 20]) {
          const dry = plan(stack, false, { cutoff: epoch });
          const expected = dry.lines.find(row => row.section === 'preview') || { cutoff_epoch: epoch };
          const write = apply(stack, expected, { run_id: 40 });
          assert.equal(live(snapshot()).length, 3,
            `preview matched ${expected.matched}, apply status ${write.status}, live events left ${live(snapshot()).length}/3`);
          assert.equal(snapshot(), before);
          for (const result of [dry, write]) {
            assert.notEqual(result.status, 0);
            assert(result.lines.some(row => row.reason === 'fixture-ownership-ambiguous'), result.stderr);
          }
        }
      } finally {
        query('TRUNCATE public.clients, public.providers, public.organizations');
      }
    });
    const conflicts = [
      ['a client changed parent before disappearing', `
        UPDATE public.audit_table_changes SET row_old = row_new || jsonb_build_object('organization_id', gen_random_uuid())
        WHERE table_name = 'clients'`],
      ['a sender changed client', `
        INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, row_old, row_new, created_at)
        SELECT org, 'public', 'senders', jsonb_build_object('id', sender, 'client_id', client),
          jsonb_build_object('id', sender, 'client_id', gen_random_uuid()), to_timestamp(${cutoff} + 1)
        FROM fixture CROSS JOIN (SELECT gen_random_uuid() AS sender) AS generated`],
      ['client and webhook source share an identifier', `
        INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, row_new, created_at)
        SELECT org, 'public', 'webhook_sources', jsonb_build_object('id', client, 'organization_id', org),
          to_timestamp(${cutoff} + 1) FROM fixture`],
      ['a client identifier was issued twice', `
        INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, row_new, created_at)
        SELECT organization_id, schema_name, table_name, row_new, to_timestamp(${cutoff} + 1)
        FROM public.audit_table_changes WHERE table_name = 'clients'`],
      ['a prior organization image was not a fixture', `
        UPDATE public.audit_table_changes SET row_old = row_new || '{"slug":"active"}'::jsonb
        WHERE table_name = 'organizations'`],
      ['settings moved from an unrelated scope', `
        UPDATE public.audit_table_changes SET row_old = row_new || jsonb_build_object('scope_id', gen_random_uuid())
        WHERE table_name = 'settings'`],
      ['settings reference another entity type', `
        UPDATE public.audit_table_changes SET row_new = row_new || '{"scope_type":"sender"}'::jsonb
        WHERE table_name = 'settings'`],
      ['a live tenant owns a settings event', `
        UPDATE public.audit_table_changes SET organization_id = gen_random_uuid() WHERE table_name = 'settings'`],
      ['a settings cache entry has no provable scope type', `
        INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, row_new, created_at)
        SELECT org, 'public', 'settings_cache', jsonb_build_object('settings_scope_id', client),
          to_timestamp(${cutoff} - 1) FROM fixture`],
      ['a removed client identifier is active again', 'INSERT INTO public.clients SELECT client, gen_random_uuid() FROM fixture'],
      ['a current setting still refers to the client', 'INSERT INTO public.settings SELECT gen_random_uuid(), client FROM fixture'],
    ];
    for (const [label, change] of conflicts) {
      check(label, () => {
        const expected = preview(stack);
        query(change);
        try {
          const before = snapshot();
          const dry = plan(stack, false);
          const write = apply(stack, expected, { run_id: 41 });
          assert.equal(snapshot(), before);
          for (const result of [dry, write]) {
            assert.notEqual(result.status, 0);
            assert(result.lines.some(row => row.reason === 'fixture-ownership-ambiguous'), result.stderr);
          }
          assert.equal(query('SELECT count(*) FROM archive.dev_fixture_purge_receipts WHERE run_id = 41'), '0');
        } finally {
          query('TRUNCATE public.clients, public.settings');
        }
      });
    }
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
      query(`
        INSERT INTO public.organizations VALUES (gen_random_uuid());
        INSERT INTO public.clients SELECT gen_random_uuid(), id FROM public.organizations;
        INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, row_old, row_new, created_at)
        SELECT organization_id, 'public', 'clients', to_jsonb(c), to_jsonb(c) || '{"status":"active"}'::jsonb,
          to_timestamp(${cutoff} - 5) FROM public.clients c UNION ALL
        SELECT organization_id, 'public', 'settings', NULL, jsonb_build_object('scope_type', 'client', 'scope_id', id),
          to_timestamp(${cutoff} + 5) FROM public.clients;`);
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
      const live = query('SELECT id::text FROM public.organizations');
      const kept = survivors.filter(row => row.row_new?.item === 2 || row.organization_id === live);
      assert.equal(kept.length, 3);
      assert.deepEqual(JSON.parse(snapshot()), kept);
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

// Use the real ledger trigger so an absent organization is captured as the unowned UUID.
function setupCapture(stack, root) {
  const { query } = stack;
  setup(stack, root);
  const migration = name => readFileSync(path.join(repo, 'supabase/migrations', name), 'utf8');
  const correlation = migration('202512011211_audit_table_changes.sql');
  const capture = migration('202512291030_audit_redaction_rules.sql');
  query(`
    ALTER TABLE public.audit_table_changes ADD COLUMN op text, ADD COLUMN pk jsonb,
      ADD COLUMN changed_by text, ADD COLUMN correlation_id uuid, ADD COLUMN request_context jsonb;
    CREATE TABLE public.audit_redaction_rules (
      table_schema text, table_name text, mode text, columns text[], redaction_token text);
    ${correlation.slice(correlation.indexOf('CREATE OR REPLACE FUNCTION public.current_correlation_id()'),
      correlation.indexOf('COMMENT ON FUNCTION public.current_correlation_id()'))}
    ${capture.slice(capture.indexOf('CREATE OR REPLACE FUNCTION public.audit_redact_row('), capture.lastIndexOf('COMMIT;'))}
    ALTER TABLE public.organizations ADD COLUMN name text, ADD COLUMN slug text;
    ALTER TABLE public.clients ADD FOREIGN KEY (organization_id) REFERENCES public.organizations;
    ALTER TABLE public.senders ADD FOREIGN KEY (client_id) REFERENCES public.clients;
    ALTER TABLE public.webhook_sources ADD FOREIGN KEY (organization_id) REFERENCES public.organizations,
      ADD FOREIGN KEY (sender_id) REFERENCES public.senders;
    ALTER TABLE public.settings ADD COLUMN scope_type text;
    CREATE TABLE generated (live uuid DEFAULT gen_random_uuid(), customer uuid DEFAULT gen_random_uuid(),
      active_sender uuid DEFAULT gen_random_uuid(), sender uuid DEFAULT gen_random_uuid(),
      source uuid DEFAULT gen_random_uuid(), nil uuid DEFAULT '00000000-0000-0000-0000-000000000000');
    INSERT INTO generated DEFAULT VALUES;
    ${['organizations', 'clients', 'senders', 'webhook_sources', 'settings', 'feature_flags'].map(table =>
      `CREATE TRIGGER capture BEFORE INSERT OR UPDATE OR DELETE ON public.${table}
        FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();`).join('\n')}
  `);
}

function capturedOwnershipCases(root) {
  const failures = [];
  rehearse(root, stack => {
    const { query } = stack;
    setupCapture(stack, root);
    const ledger = 'SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM public.audit_table_changes a';
    const seed = mode => {
      const nil = mode === 'sentinel';
      const sender = mode === 'unbound' ? 'NULL::uuid' : 'sender';
      const generated = query(`
        TRUNCATE public.audit_table_changes, public.organizations, public.clients, public.providers, public.senders,
          public.webhook_sources, public.settings, public.feature_flags, archive.dev_fixture_purge_receipts;
        UPDATE scope_ladder_edges SET is_enabled = true WHERE NOT is_enabled;
        INSERT INTO public.organizations SELECT live, 'active', 'active' FROM generated;
        INSERT INTO public.clients SELECT customer, live FROM generated;
        INSERT INTO public.organizations SELECT ${nil ? 'nil' : 'org'}, 'dev-label-probe-' || org,
          'dev-label-probe-' || org FROM fixture CROSS JOIN generated;
        ${nil ? `
          INSERT INTO public.feature_flags SELECT gen_random_uuid(), 'client', customer FROM generated;
          DELETE FROM public.organizations WHERE id = (SELECT nil FROM generated);
        ` : `
          INSERT INTO public.senders SELECT active_sender, customer FROM generated;
          INSERT INTO public.clients SELECT client, org FROM fixture;
          INSERT INTO public.senders SELECT sender, client FROM fixture CROSS JOIN generated;
          INSERT INTO public.webhook_sources SELECT source, org, ${sender} FROM fixture CROSS JOIN generated;
          UPDATE public.webhook_sources SET sender_id = (SELECT ${mode === 'conflict' ? 'active_sender' : sender} FROM generated);
          INSERT INTO public.settings SELECT gen_random_uuid(), source, 'source' FROM generated;
          DELETE FROM public.settings;
          DELETE FROM public.webhook_sources;
          DELETE FROM public.senders WHERE id = (SELECT sender FROM generated);
          DELETE FROM public.clients WHERE id = (SELECT client FROM fixture);
          DELETE FROM public.organizations WHERE id = (SELECT org FROM fixture);
        `}
        UPDATE public.audit_table_changes SET created_at = to_timestamp(${cutoff} - 3600);
        SELECT count(*) FROM public.audit_table_changes;`);
      assert.equal(Number(generated), nil ? 5 : 14);
    };
    const refuse = (label, epoch, change) => {
      const expected = change && preview(stack, { cutoff: epoch });
      const before = query(`${change || ''}; ${ledger}`);
      const dry = plan(stack, false, { cutoff: epoch });
      const proposed = dry.lines.find(row => row.section === 'preview');
      const write = apply(stack, expected || proposed || { cutoff_epoch: epoch });
      const [after, receipts] = query(`${ledger}; SELECT count(*) FROM archive.dev_fixture_purge_receipts`).split('\n');
      if (dry.status === 0 || write.status === 0 || before !== after || receipts !== '0' ||
        ![dry, write].every(result => result.lines.some(line => line.reason === 'fixture-ownership-ambiguous'))) {
        failures.push(`${label} at ${epoch}: matched ${proposed?.matched}, apply ${write.status}, ` +
          `ledger ${JSON.parse(before).length} to ${JSON.parse(after).length}, receipts ${receipts}`);
      }
    };
    const afterPreview = [
      ['sentinel tenant', `
        INSERT INTO organizations SELECT nil, 'dev-label-probe-' || source, 'dev-label-probe-' || source FROM generated;
        DELETE FROM organizations WHERE id = (SELECT nil FROM generated)`],
      ['sentinel client', `
        UPDATE audit_table_changes SET row_new = row_new || jsonb_build_object('id', nil)
        FROM generated WHERE table_name = 'clients' AND op = 'INSERT' AND organization_id <> live`],
      ['sentinel sender', `
        UPDATE audit_table_changes SET row_old = row_old || jsonb_build_object('id', nil)
        FROM generated WHERE table_name = 'senders' AND op = 'DELETE'`],
      ['sentinel source', `
        UPDATE audit_table_changes SET row_new = row_new || jsonb_build_object('id', nil)
        FROM generated WHERE table_name = 'webhook_sources' AND op = 'INSERT'`],
      ['old source image has a live sender', `
        UPDATE audit_table_changes SET row_old = row_old || jsonb_build_object('sender_id', active_sender)
        FROM generated WHERE table_name = 'webhook_sources' AND op = 'UPDATE'`],
      ['new source image has an unknown sender', `
        UPDATE audit_table_changes SET row_new = row_new || jsonb_build_object('sender_id', gen_random_uuid())
        WHERE table_name = 'webhook_sources' AND op = 'UPDATE'`],
      ['source lost its binding', `
        UPDATE audit_table_changes SET row_old = row_old || '{"sender_id":null}'::jsonb
        WHERE table_name = 'webhook_sources' AND op = 'DELETE'`],
      ['source binding was redacted', `
        UPDATE audit_table_changes SET row_new = row_new - 'sender_id'
        WHERE table_name = 'webhook_sources' AND op = 'INSERT'`],
      ['source changed to a different fixture sender', `
        INSERT INTO audit_table_changes (organization_id, schema_name, table_name, row_new, created_at)
        SELECT nil, 'public', 'senders', jsonb_build_object('id', gen_random_uuid(), 'client_id', client),
          to_timestamp(${cutoff} - 1) FROM generated CROSS JOIN fixture;
        UPDATE audit_table_changes SET row_new = row_new || jsonb_build_object('sender_id',
          (SELECT row_new ->> 'id' FROM audit_table_changes WHERE table_name = 'senders' AND op IS NULL))
        WHERE table_name = 'webhook_sources' AND op = 'UPDATE'`],
      ['active source references a removed sender', `
        INSERT INTO webhook_sources SELECT gen_random_uuid(), live, active_sender FROM generated;
        UPDATE audit_table_changes SET row_new = row_new || jsonb_build_object('sender_id', sender)
        FROM generated WHERE table_name = 'webhook_sources' AND organization_id = live`],
      ['active setting references the removed source',
        "INSERT INTO settings SELECT gen_random_uuid(), source, 'source' FROM generated"],
      ['source setting also names a live sender', `
        UPDATE audit_table_changes SET row_old = row_old || jsonb_build_object('sender_id', active_sender)
        FROM generated WHERE table_name = 'settings' AND op = 'DELETE'`],
      ['current feature flag still references the source',
        "INSERT INTO feature_flags SELECT gen_random_uuid(), 'source', source FROM generated"],
      ['source belongs to a different current organization',
        'INSERT INTO webhook_sources SELECT source, live, active_sender FROM generated'],
      ['registry no longer resolves source senders',
        "UPDATE scope_ladder_edges SET is_enabled = false WHERE child_parent_column = 'sender_id'"],
    ];
    for (const epoch of [cutoff, cutoff + 20]) {
      for (const [label, change] of afterPreview) {
        seed('bound');
        refuse(label, epoch, change);
      }
      for (const mode of ['sentinel', 'conflict']) {
        seed(mode);
        refuse(mode, epoch);
        const active = mode === 'sentinel'
          ? 'SELECT count(*) FROM feature_flags f JOIN clients c ON c.id = f.scope_id JOIN organizations o ON o.id = c.organization_id'
          : 'SELECT count(*) FROM senders s JOIN clients c ON c.id = s.client_id JOIN organizations o ON o.id = c.organization_id';
        assert.equal(query(active), '1');
      }
      for (const mode of ['bound', 'unbound']) {
        seed(mode);
        query(`INSERT INTO public.feature_flags SELECT gen_random_uuid(), 'client', customer FROM generated;
          UPDATE public.audit_table_changes SET created_at = to_timestamp(${cutoff} - 3600) WHERE table_name = 'feature_flags'`);
        const activeIds = JSON.parse(query('SELECT json_build_array(live, customer, active_sender, id) FROM generated CROSS JOIN feature_flags'));
        const live = JSON.parse(query(ledger)).filter(row => activeIds.includes(row.row_new?.id));
        const expected = preview(stack, { cutoff: epoch });
        assert.equal(expected.matched, 11);
        const result = apply(stack, expected);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(live.length, 4);
        assert.deepEqual(JSON.parse(query(ledger)), live);
        assert.equal(query('SELECT deleted_rows FROM archive.dev_fixture_purge_receipts'), '11');
      }
    }
    if (failures.length) throw new Error(failures.join('\n'));
  });
}

function providerHistory(root) {
  rehearse(root, stack => {
    const { query } = stack;
    setupCapture(stack, root);
    const usage = readFileSync(path.join(repo, 'supabase/migrations/202510110005_communications.sql'), 'utf8');
    // The outer transaction starts before the usage insert commits on a second connection.
    // Capture uses now(), so cleanup has an earlier timestamp than the row it removes.
    query(String.raw`
      TRUNCATE public.audit_table_changes;
      ${usage.slice(usage.indexOf('CREATE TABLE provider_usage_tracking ('), usage.indexOf('CREATE INDEX idx_provider_usage_tracking_organization'))}
      CREATE TRIGGER capture BEFORE INSERT OR UPDATE OR DELETE ON public.providers
        FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
      CREATE TRIGGER capture BEFORE INSERT OR UPDATE OR DELETE ON public.provider_usage_tracking
        FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
      INSERT INTO organizations SELECT live, 'active', 'active' FROM generated;
      INSERT INTO organizations SELECT org, 'dev-label-probe-' || org, 'dev-label-probe-' || org FROM fixture;
      INSERT INTO clients SELECT client, org FROM fixture;
      INSERT INTO providers (organization_id, name, provider_type) SELECT org, 'generated', 'test' FROM fixture;
      CREATE FUNCTION record_usage() RETURNS void LANGUAGE sql AS $$
        INSERT INTO provider_usage_tracking (organization_id, client_id, provider_id, period_type, period_start, period_end)
        SELECT org, client, id, 'day', now(), now() + interval '1 day' FROM fixture CROSS JOIN providers;
      $$;
      BEGIN;
      SELECT now();
      \! psql -XqAt -v ON_ERROR_STOP=1 -U postgres -c "SELECT record_usage()"
      \if :SHELL_ERROR
        ROLLBACK;
        DO $$ BEGIN RAISE EXCEPTION 'usage insert failed'; END $$;
      \endif
      DELETE FROM provider_usage_tracking;
      DELETE FROM providers;
      DELETE FROM clients;
      DELETE FROM organizations WHERE id = (SELECT org FROM fixture);
      COMMIT;
      WITH times AS (
        SELECT min(created_at) AS first_at, max(created_at) AS last_at
        FROM audit_table_changes WHERE table_name = 'provider_usage_tracking'
      )
      UPDATE audit_table_changes SET created_at = created_at +
        (to_timestamp(${cutoff}) - (first_at + (last_at - first_at) / 2)) FROM times;
    `);
    const snapshot = () => JSON.parse(query('SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM audit_table_changes a'));
    const original = snapshot();
    assert.equal(original.length, 9);
    const usageRows = original.filter(row => row.table_name === 'provider_usage_tracking');
    assert.equal(usageRows.length, 2);
    for (const row of usageRows) assert.equal(Date.parse(row.created_at) < cutoff * 1000, row.op === 'DELETE');
    const live = original.filter(row => row.row_new?.name === 'active');
    const early = original.filter(row => row.table_name !== 'provider_usage_tracking' || row.op !== 'DELETE');
    assert.equal(live.length, 1);
    assert.equal(early.length, 8);
    assert.equal(preview(stack, { cutoff: cutoff + 20 }).matched, 8);
    // A registered provider is evidence for usage, never an eligible settings scope.
    query(`INSERT INTO settings
      SELECT gen_random_uuid(), (row_new ->> 'id')::uuid, 'resource'
      FROM audit_table_changes WHERE table_name = 'providers' AND op = 'INSERT';
      DELETE FROM settings;
      UPDATE audit_table_changes SET created_at = to_timestamp(${cutoff} - 1) WHERE table_name = 'settings'`);
    assert.equal(preview(stack, { cutoff: cutoff + 20 }).matched, 8);
    query("DELETE FROM audit_table_changes WHERE table_name = 'settings'");
    assert.deepEqual(snapshot(), original);
    const receipts = [];
    for (const [epoch, count, leaves, survivors] of [[cutoff, 1, 1, early], [cutoff + 20, 7, 2, live]]) {
      const expected = preview(stack, { cutoff: epoch });
      const run = receipts.length + 1;
      const result = apply(stack, expected, { run_id: run });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(expected.matched, count);
      assert.deepEqual(snapshot(), survivors);
      receipts.push({ run_id: run, deleted_rows: count, leaves, oldest: expected.oldest, newest: expected.newest,
        cutoff: new Date(epoch * 1000).toISOString().replace('.000Z', '+00:00') });
      assert.deepEqual(JSON.parse(query(`SELECT jsonb_agg(to_jsonb(r) ORDER BY run_id) FROM (
        SELECT run_id, deleted_rows, leaves, oldest, newest, cutoff FROM archive.dev_fixture_purge_receipts
      ) r`)), receipts);
    }
  });
}

function typedTenantHistory(root) {
  const failures = [];
  rehearse(root, stack => {
    const { query } = stack;
    setupCapture(stack, root);
    const ddl = (file, start, end) => {
      const sql = readFileSync(path.join(repo, 'supabase/migrations', file), 'utf8');
      return sql.slice(sql.indexOf(start), sql.indexOf(end));
    };
    query(`
      CREATE TABLE public.users (id uuid PRIMARY KEY);
      CREATE TABLE public.workflow_templates (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
      CREATE TABLE public.workflow_runs (id uuid PRIMARY KEY);
      INSERT INTO workflow_templates DEFAULT VALUES;
      ${ddl('202512301520_label_designer_drafts_and_publish.sql',
        'CREATE TABLE IF NOT EXISTS public.label_design_drafts (', 'ALTER TABLE public.label_design_drafts_p0')}
      ${ddl('202601212101_workflow_schedule_triggers.sql',
        'CREATE TABLE IF NOT EXISTS public.workflow_schedule_triggers (', 'CREATE INDEX IF NOT EXISTS idx_workflow_schedule')}
      ${['providers', 'label_design_drafts', 'workflow_schedule_triggers'].map(table =>
        `CREATE TRIGGER capture BEFORE INSERT OR UPDATE OR DELETE ON public.${table}
          FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();`).join('\n')}
    `);
    const ledger = 'SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM audit_table_changes a';
    const snapshot = () => JSON.parse(query(ledger));
    const seed = (conflict = false) => {
      query(`
        TRUNCATE audit_table_changes, organizations, clients, senders, webhook_sources, providers,
          label_design_drafts, workflow_schedule_triggers, archive.dev_fixture_purge_receipts;
        INSERT INTO organizations SELECT live, 'active', 'active' FROM generated;
        INSERT INTO clients SELECT customer, live FROM generated;
        INSERT INTO senders SELECT active_sender, customer FROM generated;
        INSERT INTO organizations SELECT org, 'dev-label-probe-' || org, 'dev-label-probe-' || org FROM fixture;
        INSERT INTO clients SELECT client, org FROM fixture;
        INSERT INTO senders SELECT sender, client FROM fixture CROSS JOIN generated;
        INSERT INTO webhook_sources SELECT source, org, sender FROM fixture CROSS JOIN generated;
        INSERT INTO providers (organization_id, name, provider_type) SELECT org, 'generated', 'test' FROM fixture;
        INSERT INTO label_design_drafts (organization_id, scope_type, scope_id, label_type, draft_value)
        SELECT org, kind, target, 'generated', '{}' FROM fixture CROSS JOIN generated CROSS JOIN LATERAL
          (VALUES ('tenant', ${conflict ? 'live' : 'org'}), ('client', ${conflict ? 'customer' : 'client'}),
            ('sender', ${conflict ? 'active_sender' : 'sender'})) links(kind, target);
        ${conflict ? '' : `
          UPDATE label_design_drafts SET draft_name = 'edited';
          INSERT INTO workflow_schedule_triggers (organization_id, scope_type, scope_id, workflow_template_id, next_run_at)
          SELECT org, 'sender', sender, id, now() FROM fixture CROSS JOIN generated CROSS JOIN workflow_templates;
          INSERT INTO label_design_drafts (organization_id, scope_type, scope_id, label_type, draft_value)
          SELECT live, 'sender', active_sender, 'active', '{}' FROM generated;
        `}
        DELETE FROM webhook_sources;
        DELETE FROM providers;
        DELETE FROM senders WHERE id = (SELECT sender FROM generated);
        DELETE FROM clients WHERE id = (SELECT client FROM fixture);
        DELETE FROM organizations WHERE id = (SELECT org FROM fixture);
        UPDATE audit_table_changes SET created_at = to_timestamp(${cutoff} - 100);
      `);
      const rows = snapshot();
      assert.equal(rows.length, conflict ? 19 : 25);
      assert.equal(rows.filter(row => row.table_name === 'label_design_drafts_p0').length, conflict ? 6 : 10);
      return rows;
    };
    const refuse = (label, epoch, before, expected) => {
      const dry = plan(stack, false, { cutoff: epoch });
      const proposed = dry.lines.find(row => row.section === 'preview');
      const write = apply(stack, expected || proposed || { cutoff_epoch: epoch });
      const [after, receipt, active] = query(`${ledger};
        SELECT count(*) FROM archive.dev_fixture_purge_receipts;
        SELECT count(*) FROM senders s JOIN clients c ON c.id = s.client_id
        JOIN organizations o ON o.id = c.organization_id JOIN generated g ON g.live = o.id
        WHERE s.id = g.active_sender AND c.id = g.customer`).split('\n');
      assert.equal(active, '1');
      const remaining = JSON.parse(after);
      if (![dry, write].every(r => r.status !== 0 && r.lines.some(l => l.reason === 'fixture-ownership-ambiguous'))
          || receipt !== '0' || JSON.stringify(remaining) !== JSON.stringify(before)) {
        const lost = before.filter(row => row.table_name === 'label_design_drafts_p0' && !remaining.some(a => a.id === row.id));
        failures.push(`${label} at ${epoch}: matched ${proposed?.matched}, apply ${write.status}, ` +
          `ledger ${before.length} to ${remaining.length}, lost drafts ${lost.length}, receipts ${receipt}`);
      }
    };
    for (const epoch of [cutoff, cutoff + 20]) {
      refuse('conflicting tenant, client and sender', epoch, seed(true));
      const original = seed();
      query('DROP TABLE IF EXISTS saved_events; CREATE TABLE saved_events AS TABLE audit_table_changes');
      const active = JSON.parse(query('SELECT json_build_array(live, customer, active_sender) FROM generated'));
      const survivors = original.filter(row => active.includes(row.row_new?.id) || row.row_new?.label_type === 'active');
      assert.equal(survivors.length, 4);
      const changes = [];
      for (const [kind, target] of [['tenant', 'live'], ['client', 'customer'], ['sender', 'active_sender']]) {
        for (const image of ['row_old', 'row_new']) {
          changes.push([`${kind} ${image}`, `UPDATE audit_table_changes SET ${image} =
            ${image} || jsonb_build_object('scope_id', ${target}) FROM generated
            WHERE table_name = 'label_design_drafts_p0' AND op = 'UPDATE' AND ${image} ->> 'scope_type' = '${kind}'`]);
        }
      }
      const draft = "WHERE table_name = 'label_design_drafts_p0' AND op = 'DELETE' AND row_old ->> 'scope_type' = 'client'";
      changes.push(
        ['unknown identifier', `UPDATE audit_table_changes SET row_old = row_old ||
          jsonb_build_object('scope_id', gen_random_uuid()) ${draft}`],
        ['unknown type', `UPDATE audit_table_changes SET row_old = row_old || '{"scope_type":"unknown"}' ${draft}`],
        ['wrong type', `UPDATE audit_table_changes SET row_old = row_old || '{"scope_type":"sender"}' ${draft}`],
        ['missing identifier', `UPDATE audit_table_changes SET row_old = row_old - 'scope_id' ${draft}`],
        ['missing type', `UPDATE audit_table_changes SET row_old = row_old - 'scope_type' ${draft}`],
        ['redacted pair', `UPDATE audit_table_changes SET row_old = row_old - 'scope_type' - 'scope_id' ${draft}`],
        ['historical table', `UPDATE audit_table_changes SET table_name = 'retired_bindings',
          row_old = row_old || jsonb_build_object('scope_id', customer) FROM generated ${draft}`],
        ['changed scope', `UPDATE audit_table_changes SET row_new = row_new ||
          jsonb_build_object('scope_id', sender, 'scope_type', 'sender') FROM generated
          WHERE table_name = 'label_design_drafts_p0' AND op = 'UPDATE' AND row_old ->> 'scope_type' = 'client'`],
        ['transferred client', `UPDATE audit_table_changes SET row_new = row_new ||
          jsonb_build_object('organization_id', live) FROM generated CROSS JOIN fixture
          WHERE table_name = 'clients' AND organization_id = org`],
        ['young nonpartitioned conflict', `UPDATE audit_table_changes SET row_new = row_new ||
          jsonb_build_object('scope_id', active_sender), created_at = to_timestamp(${epoch} + 1)
          FROM generated WHERE table_name = 'workflow_schedule_triggers' AND op = 'INSERT'`],
      );
      for (const [label, change] of changes) {
        const expected = preview(stack, { cutoff: epoch });
        assert.equal(expected.matched, 21);
        const changed = JSON.parse(query(`${change}; ${ledger}`));
        assert.notDeepEqual(changed, original);
        refuse(label, epoch, changed, expected);
        query(`TRUNCATE audit_table_changes, archive.dev_fixture_purge_receipts;
          INSERT INTO audit_table_changes TABLE saved_events`);
      }
      const expected = preview(stack, { cutoff: epoch });
      assert.equal(expected.matched, 21);
      const result = apply(stack, expected);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(snapshot(), survivors);
      assert.equal(query(`SELECT count(*), min(deleted_rows), min(leaves), min(run_id),
        bool_and(oldest = to_timestamp(${cutoff} - 100) AND newest = oldest AND cutoff = to_timestamp(${epoch}))
        FROM archive.dev_fixture_purge_receipts`), '1|21|1|1|t');
    }
  });
  if (failures.length) throw new Error(failures.join('\n'));
}

if (typeof test === 'function') {
  test('typed tenant history requires matching owners in both images before and under lock', () => {
    typedTenantHistory(repo);
  }, 90_000);
  test('overlapping usage and cleanup retain provider evidence until the next cutoff', () => {
    providerHistory(repo);
  }, 90_000);
  test('captured unowned events and webhook sender chains survive ambiguous purges', () => {
    capturedOwnershipCases(repo);
  }, 90_000);
  test('the DEV purge rehearses previews, rollback, fixture evidence and receipts on isolated PostgreSQL', () => {
    executeCases(repo);
  }, 90_000);
} else {
  typedTenantHistory(path.resolve(process.argv[2] || repo));
  providerHistory(path.resolve(process.argv[2] || repo));
  capturedOwnershipCases(path.resolve(process.argv[2] || repo));
  executeCases(path.resolve(process.argv[2] || repo));
}
