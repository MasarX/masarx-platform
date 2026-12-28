'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const repo = path.resolve(__dirname, '../../..');
const databaseSizeConfig = require('../../../config/dev/database-size.json');
const purgeConfig = databaseSizeConfig.purge;
const cutoff = Number(process.argv[4]);

function rehearse(root, scenario) {
  assert.equal(root, '/work');
  assert.equal(readFileSync('/proc/1/comm', 'utf8').trim(), 'postgres');
  // Use the pinned server's own client without starting Debian's Perl wrapper per query.
  process.env.PATH = `/usr/lib/postgresql/${process.env.PG_MAJOR}/bin:${process.env.PATH}`;
  const commandResult = ([command, ...args], options = {}) => {
    const result = spawnSync(command, args, { encoding: 'utf8', timeout: 60_000, ...options });
    if (result.error) throw result.error;
    return result;
  };
  const psql = (args, input) => commandResult(['psql', '-XqAt', '-h', '/var/run/postgresql',
    '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', ...args], { input });
  const query = sql => {
    const result = psql([], sql);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.equal(query("SELECT current_setting('listen_addresses') = '' AND inet_server_addr() IS NULL"), 't');
  scenario({ query, psql, run: commandResult });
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
CREATE TABLE public.canonical_cities (id uuid PRIMARY KEY, organization_id uuid);
CREATE TABLE public.rbac_roles (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid);
CREATE TABLE public.users (id uuid PRIMARY KEY, organization_id uuid);
CREATE TABLE public.settings (id uuid PRIMARY KEY, scope_id uuid, scope_type text,
  scope_hash uuid, settings_version_id uuid DEFAULT gen_random_uuid());
CREATE TABLE public.settings_versions (id uuid, scope_id uuid, scope_type text, scope_hash uuid,
  PRIMARY KEY (id,scope_hash)) PARTITION BY HASH (scope_hash);
CREATE TABLE public.settings_versions_p0 PARTITION OF public.settings_versions FOR VALUES WITH (MODULUS 1, REMAINDER 0);
CREATE TABLE public.settings_cache (id uuid PRIMARY KEY, settings_scope_id uuid);
CREATE TABLE public.api_route_packs (id uuid PRIMARY KEY, scope_id uuid);
CREATE TABLE public.scope_type_registry (scope_type text PRIMARY KEY, entity_table regclass, id_column text, is_enabled boolean);
INSERT INTO public.scope_type_registry VALUES
  ('client', 'public.clients', 'id', true), ('tenant', 'public.organizations', 'id', true),
  ('sender', 'public.senders', 'id', true), ('source', 'public.webhook_sources', 'id', true);
CREATE TABLE public.feature_flags (id uuid PRIMARY KEY, scope_type text, scope_id uuid);
${providers.slice(providers.indexOf('CREATE TABLE providers ('), providers.indexOf('CREATE INDEX idx_providers_organization'))}
INSERT INTO public.scope_type_registry VALUES ('resource', 'public.providers', 'id', true);
ALTER TABLE scope_type_registry ADD COLUMN ladder_rank int;
UPDATE scope_type_registry SET ladder_rank = CASE scope_type WHEN 'tenant' THEN 10 WHEN 'client' THEN 20 ELSE 30 END;
INSERT INTO scope_type_registry VALUES ('global', NULL, 'id', true, 0);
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
CREATE TABLE public.shipments (id uuid DEFAULT gen_random_uuid(), organization_id uuid, item integer,
  client_id uuid, sender_id uuid, PRIMARY KEY (id, client_id));
CREATE TABLE public.purge_wal_noise (payload text);
CREATE TABLE public.audit_table_changes (
  id uuid DEFAULT gen_random_uuid(), organization_id uuid NOT NULL, schema_name text NOT NULL,
  table_name text NOT NULL, op text NOT NULL DEFAULT 'INSERT', pk jsonb, row_new jsonb, row_old jsonb, created_at timestamptz NOT NULL,
  PRIMARY KEY (id, organization_id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE public.purge_old PARTITION OF public.audit_table_changes
  FOR VALUES FROM (MINVALUE) TO (to_timestamp(${cutoff}));
CREATE TABLE public.purge_new PARTITION OF public.audit_table_changes
  FOR VALUES FROM (to_timestamp(${cutoff})) TO (MAXVALUE);
CREATE INDEX ON public.audit_table_changes (organization_id, created_at);
CREATE INDEX ON public.audit_table_changes (schema_name, table_name);
CREATE TABLE fixture (org uuid DEFAULT gen_random_uuid(), client uuid DEFAULT gen_random_uuid(),
  version_id uuid DEFAULT gen_random_uuid());
INSERT INTO fixture DEFAULT VALUES;
INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, row_new, created_at)
SELECT org, 'public', 'organizations', jsonb_build_object('id', org,
  'name', 'dev-label-probe-' || org, 'slug', 'dev-label-probe-' || org), to_timestamp(${cutoff} - 30)
FROM fixture UNION ALL
SELECT org, 'public', 'clients', jsonb_build_object('id', client, 'organization_id', org), to_timestamp(${cutoff} - 20)
FROM fixture UNION ALL
SELECT org, 'public', 'shipments', jsonb_build_object('item', 1, 'organization_id', org, 'client_id', client, 'sender_id', NULL), to_timestamp(${cutoff} - 10)
FROM fixture UNION ALL
SELECT '00000000-0000-0000-0000-000000000000'::uuid, 'public', 'settings', jsonb_build_object('id', gen_random_uuid(),
  'scope_type', 'client', 'scope_id', client, 'scope_hash', client, 'settings_version_id', version_id), to_timestamp(${cutoff} + 10)
FROM fixture
UNION ALL
SELECT gen_random_uuid(), 'public', 'shipments', jsonb_build_object('item', 2), to_timestamp(${cutoff} - 10)
FROM fixture;
INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, pk, row_new, created_at)
SELECT '00000000-0000-0000-0000-000000000000', 'public', 'settings_versions_p0',
  jsonb_build_object('id', version_id, 'scope_hash', client),
  jsonb_build_object('id', version_id, 'scope_type', 'client', 'scope_id', client, 'scope_hash', client),
  to_timestamp(${cutoff} - 10) FROM fixture;
CREATE TABLE original_rows AS TABLE public.audit_table_changes;
`);
  // The baseline does not have the receipt migration. All other cases run against its original SQL.
  const migrations = readdirSync(path.join(root, 'supabase/migrations'));
  const receipt = migrations.find(file => file.endsWith('_dev_fixture_purge_receipts.sql'));
  if (receipt) query(readFileSync(path.join(root, 'supabase/migrations', receipt), 'utf8'));
}

function plan({ psql }, apply, extra = {}) {
  const params = {
    stmt: '20s', apply, cutoff, row_overhead: purgeConfig.copyRowOverheadBytes,
    leaf_overhead: purgeConfig.copyLeafOverheadBytes, scope_rows: purgeConfig.scopeRows,
    phase_limit: purgeConfig.maxPhaseReadings,
    max_leaves: purgeConfig.maxLeaves, work_mem: `${purgeConfig.workMemKiB}kB`,
    maintenance_work_mem: `${purgeConfig.maintenanceWorkMemKiB}kB`,
    spill_limit: `${purgeConfig.spillBytes / 1024}kB`,
    copy_limit: 8 * 2 ** 20, wal_bytes: 0, wal_insert_bytes: 0, wal_limit: 64 * 2 ** 20,
    batch_rows: purgeConfig.rewriteBatchRows, batch_payload_limit: purgeConfig.rewriteBatchPayloadBytes,
    spill_bytes: purgeConfig.spillBytes, cushion_bytes: purgeConfig.reserveBytes,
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
    const { query, run } = stack;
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
        INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, row_old, row_new, created_at, op)
        SELECT owner_id, 'public', kind, previous, current_row, to_timestamp(${cutoff} - 3600),
          CASE WHEN previous IS NULL THEN 'INSERT' WHEN current_row IS NULL THEN 'DELETE' ELSE 'UPDATE' END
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
        UPDATE public.audit_table_changes SET op = 'UPDATE', row_old = row_new || jsonb_build_object('organization_id', gen_random_uuid())
        WHERE table_name = 'clients'`],
      ['a sender changed client', `
        INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, row_old, row_new, created_at, op)
        SELECT org, 'public', 'senders', jsonb_build_object('id', sender, 'client_id', client),
          jsonb_build_object('id', sender, 'client_id', gen_random_uuid()), to_timestamp(${cutoff} + 1), 'UPDATE'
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
        UPDATE public.audit_table_changes SET op = 'UPDATE', row_old = row_new || '{"slug":"active"}'::jsonb
        WHERE table_name = 'organizations'`],
      ['settings moved from an unrelated scope', `
        UPDATE public.audit_table_changes SET op = 'UPDATE', row_old = row_new || jsonb_build_object('scope_id', gen_random_uuid())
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
      run(['bash', '-c', 'rm -f /tmp/purge-metric-count && echo 3 > /tmp/purge-wal-at']);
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
        run(['rm', '-f', '/tmp/purge-wal-at']);
      }
    });
    check('a missing disk sample after truncate rolls back the rows and receipt', () => {
      const expected = preview(stack);
      const before = snapshot();
      run(['bash', '-c', 'rm -f /tmp/purge-metric-count && echo 3 > /tmp/purge-metric-cutoff']);
      try {
        const result = apply(stack, expected);
        assert.notEqual(result.status, 0);
        assert(result.lines.some(line => line.reason === 'rewrite-disk-or-wal-limit'));
        assert.equal(snapshot(), before);
        assert.equal(readReceipt(1), null);
      } finally {
        run(['rm', '-f', '/tmp/purge-metric-cutoff']);
      }
    });
    check('fixture evidence survives one pass and the same rows are purged after the cutoff advances', () => {
      query(`
        INSERT INTO public.organizations VALUES (gen_random_uuid());
        INSERT INTO public.clients SELECT gen_random_uuid(), id FROM public.organizations;
        INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, row_old, row_new, created_at, op)
        SELECT organization_id, 'public', 'clients', to_jsonb(c), to_jsonb(c) || '{"status":"active"}'::jsonb,
          to_timestamp(${cutoff} - 5), 'UPDATE' FROM public.clients c UNION ALL
        SELECT organization_id, 'public', 'settings', NULL, jsonb_build_object('scope_type', 'client', 'scope_id', id),
          to_timestamp(${cutoff} + 5), 'INSERT' FROM public.clients;`);
      const first = preview(stack);
      const survivors = JSON.parse(snapshot()).filter(row => row.row_new?.item !== 1);
      const result = apply(stack, first, { cutoff });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(first.matched, 1);
      assert.deepEqual(JSON.parse(snapshot()), survivors);
      const next = preview(stack, { cutoff: cutoff + 20 });
      assert.equal(next.matched, 4);
      const nextResult = apply(stack, next, { run_id: 2 });
      assert.equal(nextResult.status, 0, nextResult.stderr);
      const live = query('SELECT id::text FROM public.organizations');
      const kept = survivors.filter(row => row.row_new?.item === 2 || row.organization_id === live);
      assert.equal(kept.length, 3);
      assert.deepEqual(JSON.parse(snapshot()), kept);
      assert.equal(query('SELECT sum(deleted_rows) FROM archive.dev_fixture_purge_receipts WHERE run_id IN (1, 2)'), '5');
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
    ALTER TABLE public.audit_table_changes ADD COLUMN changed_by text, ADD COLUMN correlation_id uuid, ADD COLUMN request_context jsonb;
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
    -- Give every captured setting the same composite version evidence as the real FK.
    CREATE TRIGGER capture BEFORE INSERT OR DELETE ON public.settings_versions
      FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
    CREATE FUNCTION mirror_version() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        INSERT INTO settings_versions VALUES (NEW.settings_version_id, NEW.scope_id, NEW.scope_type, NEW.scope_id);
      ELSE
        DELETE FROM settings_versions WHERE id=OLD.settings_version_id;
      END IF;
      RETURN NULL;
    END $$;
    CREATE TRIGGER mirror AFTER INSERT OR DELETE ON settings FOR EACH ROW EXECUTE FUNCTION mirror_version();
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
          public.webhook_sources, public.settings, public.settings_versions, public.feature_flags, archive.dev_fixture_purge_receipts;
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
          INSERT INTO public.settings SELECT gen_random_uuid(), source, 'source', source FROM generated;
          DELETE FROM public.settings;
          DELETE FROM public.webhook_sources;
          DELETE FROM public.senders WHERE id = (SELECT sender FROM generated);
          DELETE FROM public.clients WHERE id = (SELECT client FROM fixture);
          DELETE FROM public.organizations WHERE id = (SELECT org FROM fixture);
        `}
        UPDATE public.audit_table_changes SET created_at = to_timestamp(${cutoff} - 3600);
        SELECT count(*) FROM public.audit_table_changes;`);
      assert.equal(Number(generated), nil ? 5 : 16);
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
          (SELECT row_new ->> 'id' FROM audit_table_changes WHERE table_name = 'senders' AND pk IS NULL))
        WHERE table_name = 'webhook_sources' AND op = 'UPDATE'`],
      ['active source references a removed sender', `
        INSERT INTO webhook_sources SELECT gen_random_uuid(), live, active_sender FROM generated;
        UPDATE audit_table_changes SET row_new = row_new || jsonb_build_object('sender_id', sender)
        FROM generated WHERE table_name = 'webhook_sources' AND organization_id = live`],
      ['active setting references the removed source',
        "INSERT INTO settings SELECT gen_random_uuid(), source, 'source', source FROM generated"],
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
        assert.equal(expected.matched, 13);
        const result = apply(stack, expected);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(live.length, 4);
        assert.deepEqual(JSON.parse(query(ledger)), live);
        assert.equal(query('SELECT deleted_rows FROM archive.dev_fixture_purge_receipts'), '13');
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
      SELECT gen_random_uuid(), (row_new ->> 'id')::uuid, 'resource', (row_new ->> 'id')::uuid
      FROM audit_table_changes WHERE table_name = 'providers' AND op = 'INSERT';
      DELETE FROM settings;
      UPDATE audit_table_changes SET created_at = to_timestamp(${cutoff} - 1)
      WHERE table_name IN ('settings', 'settings_versions_p0')`);
    assert.equal(preview(stack, { cutoff: cutoff + 20 }).matched, 8);
    query("DELETE FROM audit_table_changes WHERE table_name IN ('settings', 'settings_versions_p0')");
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

function ddl(file, start, end) {
  const sql = readFileSync(path.join(repo, 'supabase/migrations', file), 'utf8');
  assert(sql.indexOf(start) >= 0 && sql.indexOf(end) > sql.indexOf(start));
  return sql.slice(sql.indexOf(start), sql.indexOf(end));
}

function typedTenantHistory(root) {
  const failures = [];
  rehearse(root, stack => {
    const { query } = stack;
    setupCapture(stack, root);
    query(`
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

// Capture real invite, draft, setting and identity events alongside small tables
// with the other ownership contracts. Keep policy provenance independent.
function contractHistory(root, epoch) {
  const failures = [];
  rehearse(root, stack => {
    const { query } = stack;
    setupCapture(stack, root);
    const invite = '202610201230_tenant_user_invite_v1.sql';
    const ledger = 'SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM audit_table_changes a';
    const snapshot = () => JSON.parse(query(ledger));
    query(`
      TRUNCATE audit_table_changes;
      ${ddl('202512291310_users_access_scope_model.sql', 'ALTER TABLE public.users', '-- 2) Trigger guard')}
      CREATE TABLE rbac_user_role_assignments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid, role_id uuid REFERENCES rbac_roles, user_id uuid REFERENCES users);
      CREATE TABLE rbac_role_permissions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid, role_id uuid REFERENCES rbac_roles);
      ${ddl(invite, 'CREATE TABLE public.tenant_user_invite_requests', 'CREATE TRIGGER trg_tenant_user_invite_requests')}
      ${ddl(invite, 'CREATE TRIGGER audit_row_change', 'INSERT INTO public.table_contracts')}
      ${ddl(invite, 'INSERT INTO public.audit_redaction_rules', 'ON CONFLICT (table_schema, table_name)')};
      ${ddl('202512301520_label_designer_drafts_and_publish.sql',
        'CREATE TABLE IF NOT EXISTS public.label_design_drafts (', 'ALTER TABLE public.label_design_drafts_p0')}
      CREATE TABLE integration_connections (organization_id uuid, owner_scope_type text, owner_scope_id uuid,
        provider_id uuid, policy_scope_type text, policy_scope_id uuid);
      CREATE TABLE automation_asset_installs (organization_id uuid, target_scope_type text, target_scope_id uuid);
      CREATE TABLE ui_event_log (organization_id uuid, scope_type text, scope_id uuid);
      CREATE TABLE capability_grant_requests (LIKE ui_event_log);
      INSERT INTO scope_type_aliases VALUES ('formerly_client', 'client');
      ${ddl('202601301130_scope_resolvers_registry_driven.sql',
        'CREATE OR REPLACE FUNCTION public.get_root_scope_type_key_v1()', '-- 3) Scope path')}
      ${['users', 'rbac_roles', 'rbac_user_role_assignments', 'rbac_role_permissions', 'integration_connections', 'automation_asset_installs', 'ui_event_log',
        'capability_grant_requests', 'label_design_drafts'].map(table =>
        `CREATE TRIGGER capture BEFORE INSERT OR UPDATE OR DELETE ON public.${table}
          FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();`).join('\n')}
      INSERT INTO organizations SELECT live, 'active', 'active' FROM generated;
      INSERT INTO clients SELECT customer, live FROM generated;
      INSERT INTO senders SELECT active_sender, customer FROM generated;
      INSERT INTO organizations SELECT org, 'dev-label-probe-' || org, 'dev-label-probe-' || org FROM fixture;
      INSERT INTO clients SELECT client, org FROM fixture;
      INSERT INTO senders SELECT sender, client FROM fixture CROSS JOIN generated;
      INSERT INTO users SELECT gen_random_uuid(), org, 'tenant', NULL FROM fixture;
      INSERT INTO rbac_roles (organization_id) SELECT org FROM fixture;
      INSERT INTO rbac_role_permissions (organization_id,role_id) SELECT organization_id,id FROM rbac_roles;
      INSERT INTO rbac_user_role_assignments (organization_id,role_id,user_id)
        SELECT r.organization_id,r.id,u.id FROM rbac_roles r JOIN users u USING (organization_id);
      INSERT INTO tenant_user_invite_requests (id, organization_id, actor_user_id, action, email, full_name,
        user_type, role_id, access_scope_type, access_scope_id, provider_state)
      SELECT gen_random_uuid(), org, u.id, 'invite', 'generated@example.invalid', 'generated', 'generated',
        r.id, kind, target, 'ready' FROM fixture CROSS JOIN generated CROSS JOIN users u CROSS JOIN rbac_roles r
        CROSS JOIN LATERAL (VALUES ('client', client), ('sender', sender), ('tenant', NULL)) links(kind, target);
      UPDATE tenant_user_invite_requests SET full_name = 'changed';
      INSERT INTO integration_connections SELECT org, 'formerly_client', client, NULL, 'client', customer
        FROM fixture CROSS JOIN generated;
      INSERT INTO automation_asset_installs SELECT org, 'sender', sender FROM fixture CROSS JOIN generated;
      UPDATE integration_connections SET owner_scope_id = owner_scope_id;
      UPDATE automation_asset_installs SET target_scope_id = target_scope_id;
      INSERT INTO ui_event_log SELECT org, 'client', client FROM fixture;
      INSERT INTO capability_grant_requests SELECT org, 'tenant', org FROM fixture;
      INSERT INTO settings SELECT gen_random_uuid(), client, 'formerly_client', client FROM fixture;
      UPDATE settings SET scope_id = scope_id;
      INSERT INTO label_design_drafts (organization_id, scope_type, scope_id, label_type, draft_value)
        SELECT org, 'client', client, 'generated', '{}' FROM fixture;
      UPDATE label_design_drafts SET draft_name = 'edited';
      UPDATE clients SET organization_id = organization_id WHERE id = (SELECT client FROM fixture);
      DELETE FROM settings;
      DELETE FROM tenant_user_invite_requests;
      DELETE FROM rbac_user_role_assignments;
      DELETE FROM rbac_role_permissions;
      DELETE FROM rbac_roles;
      DELETE FROM users;
      DELETE FROM integration_connections;
      DELETE FROM automation_asset_installs;
      DELETE FROM ui_event_log;
      DELETE FROM capability_grant_requests;
      DELETE FROM senders WHERE id = (SELECT sender FROM generated);
      DELETE FROM clients WHERE id = (SELECT client FROM fixture);
      DELETE FROM organizations WHERE id = (SELECT org FROM fixture);
      UPDATE audit_table_changes SET created_at = to_timestamp(${cutoff} - 100);
      CREATE TABLE saved AS TABLE audit_table_changes;
    `);
    const original = snapshot();
    assert.equal(original.length, 45);
    assert.equal(original.filter(row => !row.table_name.startsWith('rbac_') && row.table_name !== 'settings_versions_p0').length, 37);
    const active = JSON.parse(query('SELECT json_build_array(live, customer, active_sender) FROM generated'));
    const survivors = original.filter(row => active.includes(row.row_new?.id));
    assert.equal(survivors.length, 3);
    const reset = `TRUNCATE audit_table_changes, archive.dev_fixture_purge_receipts;
      INSERT INTO audit_table_changes TABLE saved`;
    const changes = [];
    for (const side of ['row_old', 'row_new']) {
      for (const [table, key, other] of [
        ['tenant_user_invite_requests', 'access', 'customer'],
        ['integration_connections', 'owner', 'customer'],
        ['automation_asset_installs', 'target', 'active_sender'],
      ]) {
        changes.push([`${key} ${side}`, `UPDATE audit_table_changes SET ${side} =
          ${side} || jsonb_build_object('${key}_scope_id', ${other}) FROM generated
          WHERE table_name = '${table}' AND op = 'UPDATE' AND ${side} ->> '${key}_scope_id' IS NOT NULL`]);
      }
      for (const table of ['clients', 'settings', 'label_design_drafts_p0']) {
        changes.push([`${table} missing ${side}`, `UPDATE audit_table_changes SET ${side} = NULL
          WHERE table_name = '${table}' AND op = 'UPDATE'`]);
      }
    }
    changes.push(
      ['unknown invite role', `UPDATE audit_table_changes SET row_old=row_old||jsonb_build_object('role_id',gen_random_uuid())
        WHERE table_name='tenant_user_invite_requests' AND op='DELETE'`],
      ['foreign permission role', `UPDATE audit_table_changes SET row_new=row_new||jsonb_build_object('role_id',live)
        FROM generated WHERE table_name='rbac_role_permissions' AND op='INSERT'`],
      ['unproven assignment user', `UPDATE audit_table_changes SET row_old=row_old-'user_id'
        WHERE table_name='rbac_user_role_assignments' AND op='DELETE'`],
      ['tenant access key absent', "UPDATE audit_table_changes SET row_new = row_new - 'access_scope_id' WHERE table_name = 'users' AND op = 'INSERT'"],
      ['tenant access id populated', `UPDATE audit_table_changes SET row_new = row_new || jsonb_build_object('access_scope_id', org)
        FROM fixture WHERE table_name = 'users' AND op = 'INSERT'`],
      ['platform user', `UPDATE audit_table_changes SET row_old = row_old || '{"access_scope_type":"platform"}'
        WHERE table_name = 'users' AND op = 'DELETE'`],
      ['redacted owner', `UPDATE audit_table_changes SET row_new = row_new - 'owner_scope_id' - 'owner_scope_type'
        WHERE table_name = 'integration_connections' AND op = 'INSERT'`],
      ['missing provider', `UPDATE audit_table_changes SET row_old = row_old - 'provider_id'
        WHERE table_name = 'integration_connections' AND op = 'DELETE'`],
      ['null target', `UPDATE audit_table_changes SET row_old = row_old || '{"target_scope_id":null}'
        WHERE table_name = 'automation_asset_installs' AND op = 'DELETE'`],
      ['young partial target', `UPDATE audit_table_changes SET row_new = row_new - 'target_scope_type',
        created_at = to_timestamp(${epoch}+1) WHERE table_name = 'automation_asset_installs' AND op = 'INSERT'`],
      ['retired redacted partition', `INSERT INTO audit_redaction_rules VALUES
          ('public','label_design_drafts_p0','allowlist',ARRAY['id','organization_id'],'[REDACTED]');
        UPDATE audit_table_changes SET row_new = audit_redact_row(schema_name, table_name, row_new),
          row_old = audit_redact_row(schema_name, table_name, row_old) WHERE table_name = 'label_design_drafts_p0';
        ALTER TABLE label_design_drafts_p0 RENAME TO retired`, `ALTER TABLE retired RENAME TO label_design_drafts_p0;
          DELETE FROM audit_redaction_rules WHERE table_name = 'label_design_drafts_p0'`],
      ['missing insert image', "UPDATE audit_table_changes SET row_new = NULL WHERE table_name = 'users' AND op = 'INSERT'"],
      ['missing delete image', "UPDATE audit_table_changes SET row_old = NULL WHERE table_name = 'users' AND op = 'DELETE'"],
      ['conflicting invite ancestry', `UPDATE audit_table_changes SET row_new = row_new ||
          jsonb_build_object('access_scope_id', CASE row_new ->> 'access_scope_type' WHEN 'client' THEN customer ELSE active_sender END)
          FROM generated WHERE table_name = 'tenant_user_invite_requests' AND op = 'INSERT'
          AND row_new ->> 'access_scope_id' IS NOT NULL`],
      ['unknown owner', `UPDATE audit_table_changes SET row_new = row_new || jsonb_build_object('owner_scope_id', gen_random_uuid())
        WHERE table_name = 'integration_connections' AND op = 'INSERT'`],
      ['unexpected old image', "UPDATE audit_table_changes SET row_old = row_new WHERE table_name = 'users' AND op = 'INSERT'"],
      ['non-object image', "UPDATE audit_table_changes SET row_new = 'null' WHERE table_name = 'users' AND op = 'INSERT'"],
      ['root alias', `INSERT INTO scope_type_aliases VALUES ('global','client');
        UPDATE audit_table_changes SET row_new = row_new || '{"scope_type":"global"}'
        WHERE table_name = 'settings' AND op = 'INSERT'`, "DELETE FROM scope_type_aliases WHERE alias = 'global'"],
      ['canonical shadow after preview', "INSERT INTO scope_type_registry VALUES ('formerly_client',NULL,'id',true)",
        "DELETE FROM scope_type_registry WHERE scope_type = 'formerly_client'"],
    );
    for (const [label, change, undo] of changes) {
      const expected = preview(stack, { cutoff: epoch });
      const before = JSON.parse(query(`${change}; ${ledger}`));
      if (label === 'canonical shadow after preview') {
        assert.equal(query("SELECT normalize_scope_type_v1(' formerly_CLIENT ', false)"), 'formerly_client');
      } else assert.notDeepEqual(before, original, label);
      const dry = plan(stack, false, { cutoff: epoch });
      const write = apply(stack, expected);
      const fresh = dry.lines.find(row => row.section === 'preview');
      // On vulnerable revisions a changed ledger may only invalidate the stale token.
      const replay = fresh && write.status !== 0 ? apply(stack, fresh) : write;
      const [rows, receipts] = query(`${ledger}; SELECT count(*) FROM archive.dev_fixture_purge_receipts`).split('\n');
      const after = JSON.parse(rows);
      if (![dry, write].every(r => r.status !== 0 && r.lines.some(l => l.reason === 'fixture-ownership-ambiguous'))
          || receipts !== '0' || JSON.stringify(before) !== JSON.stringify(after)) {
        failures.push(`${label} at ${epoch}: preview ${fresh?.matched}, apply ${replay.status}, ` +
          `rows ${before.length} to ${after.length}, receipts ${receipts}`);
      }
      query(`${undo || ''}; ${reset}`);
    }
    const initial = preview(stack, { cutoff: epoch });
    query("INSERT INTO scope_type_aliases VALUES ('extra_name','sender')");
    const updated = preview(stack, { cutoff: epoch });
    if (initial.plan_id === updated.plan_id) failures.push('registry drift did not change plan');
    if (failures.length) throw new Error(failures.join('\n'));
    assert(apply(stack, initial).lines.some(row => row.reason === 'rewrite-plan-changed'));
    assert.deepEqual(snapshot(), original);
    assert.equal(query('SELECT count(*) FROM archive.dev_fixture_purge_receipts'), '0');
    query(`UPDATE audit_table_changes SET row_new = row_new || jsonb_build_object('scope_type',' Organization ', 'scope_id',org),
      row_old = row_old || jsonb_build_object('scope_type',' Organization ', 'scope_id',org)
      FROM fixture WHERE table_name IN ('settings','settings_versions_p0','label_design_drafts_p0');
      UPDATE audit_table_changes SET row_new=row_new || jsonb_build_object('scope_hash',org),
        row_old=row_old || jsonb_build_object('scope_hash',org),
        pk=CASE WHEN table_name='settings_versions_p0' THEN pk || jsonb_build_object('scope_hash',org) ELSE pk END
      FROM fixture WHERE table_name IN ('settings','settings_versions_p0');
      UPDATE audit_table_changes SET row_new = row_new || '{"scope_type":null,"scope_id":null}',
        row_old = row_old || '{"scope_type":null,"scope_id":null}' WHERE table_name = 'ui_event_log';
      UPDATE audit_table_changes SET row_new = row_new || '{"scope_id":null}',
        row_old = row_old || '{"scope_id":null}' WHERE table_name = 'capability_grant_requests'`);
    const expected = preview(stack, { cutoff: epoch });
    assert.equal(expected.matched, original.length - survivors.length);
    const result = apply(stack, expected);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(snapshot(), survivors);
    assert.equal(query(`SELECT count(*), min(deleted_rows), min(leaves), min(run_id),
      bool_and(oldest = to_timestamp(${cutoff} - 100) AND newest = oldest AND cutoff = to_timestamp(${epoch}))
      FROM archive.dev_fixture_purge_receipts`), `1|${expected.matched}|1|1|t`);
  });
}

// Exercise just the apply branch with captured psql output. No management or
// database command is available to this shell. Only the summary helper runs.
function phaseSummary(root, expected, result, receipt) {
  const driver = readFileSync(path.join(root, 'scripts/deploy/driver.sh'), 'utf8');
  const branch = driver.slice(driver.indexOf('  leaf_script="$(mktemp'), driver.indexOf('\n: > "$out"\nif [[ "$APPLY"'));
  assert(branch.includes('if receipt="$(read_receipt)"'));
  const dir = mkdtempSync(path.join(tmpdir(), 'dev-purge-summary-'));
  try {
    writeFileSync(path.join(dir, 'input'), result.stdout);
    writeFileSync(path.join(dir, 'receipt'), receipt || '');
    writeFileSync(path.join(dir, 'output'), `{"section":"purge","apply":true}\n${JSON.stringify(expected)}\n`);
    const summary = spawnSync('bash', ['-c', `set -euo pipefail
      out="$RUNNER_TEMP/output"
      helper=scripts/deploy/dev-database-size.cjs
      GITHUB_STEP_SUMMARY="$RUNNER_TEMP/summary"
      plan_args=()
      preview= budgets= spill_bytes= cushion_bytes= purge_sql= GITHUB_RUN_ID=1
      field() { echo 1; }
      conf() { echo 1; }
      sql() { cat "$RUNNER_TEMP/input"; return ${result.status}; }
      read_receipt() { cat "$RUNNER_TEMP/receipt"; }
      ${driver.slice(driver.indexOf('emit() {'), driver.indexOf('field() {'))}
      if true; then
      ${branch}
      exit "$status"`], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, RUNNER_TEMP: dir } });
    assert.equal(summary.status, receipt ? 0 : 1, summary.stderr + summary.stdout);
    assert.equal(readFileSync(path.join(dir, 'summary'), 'utf8'), summary.stdout);
    const readings = summary.stdout.split('\n').filter(line => line.startsWith('phase='));
    assert.deepEqual(readings, result.lines.map(row =>
      `phase=${row.phase} ordinal=${row.ordinal} admitted=${row.admitted} free_bytes=${row.free_bytes}` +
      ` reserve_bytes=${row.reserve_bytes} wal_used_bytes=${row.wal_used_bytes} next_wal_bytes=${row.next_wal_bytes}`));
    if (receipt) assert(summary.stdout.includes('rewritten_leaves=1 deleted=5'));
    else assert(summary.stdout.includes(result.status ? 'rewrite-disk-or-wal-limit' : 'rewrite-receipt-unconfirmed'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function phaseHistory(root, epoch) {
  rehearse(root, stack => {
    setup(stack, root);
    const { query, run } = stack;
    const ledger = 'SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM audit_table_changes a';
    const before = JSON.parse(query(`
      INSERT INTO audit_table_changes (organization_id, schema_name, table_name, row_new, created_at)
        SELECT gen_random_uuid(), 'public', 'shipments', jsonb_build_object('item', 3), now();
      UPDATE audit_table_changes SET created_at = to_timestamp(${cutoff} - 100);
      ${ledger}`));
    // Replay segment allocation and recycling across the disk sample. The
    // admission check charges the peak but can credit only growth seen twice.
    const guard = readFileSync(path.join(root, 'scripts/deploy/dev-database-purge-guard.sql'), 'utf8');
    const budget = guard.slice(guard.indexOf('), budget AS ('));
    for (const [before, after] of [[16, 0], [0, 16], [16, 16], [16, -16]]) {
      const params = { wal_files: before, wal_limit: 64, wal_next: 1, copy_limit: 10, scratch_done: 0,
        scratch_now: 0, scratch_next: 0, durable_done: 0, durable_now: 0, durable_next: 0,
        spill_bytes: 3, cushion_bytes: 5, disk_free: 91, ordinal: 0, phase: 'restore' };
      const probe = stack.psql(Object.entries(params).flatMap(([key, value]) => ['-v', `${key}=${value}`]),
        `BEGIN; WITH wal AS (SELECT 0 AS inserted, ${after} AS files_now, 16 AS segment ${budget}`);
      const row = JSON.parse(probe.stdout);
      const credit = Math.max(0, Math.min(before, after));
      assert.equal(row.reserve_bytes, 92 - credit);
      assert.equal(row.wal_used_bytes, 16);
      assert.equal(row.next_wal_bytes, 17);
      assert.equal(row.admitted, credit > 0);
      assert.equal(probe.status === 0, row.admitted, probe.stderr);
    }
    const actions = ['scratch_create', 'scratch_copy', 'leaf_truncate', 'restore', 'restore',
      'scratch_drop', 'receipt', 'commit_check'];
    const params = { cutoff: epoch, batch_rows: 1 };
    const expected = preview(stack, params);
    const verify = (result, refused) => {
      const count = refused ? refused : actions.length;
      assert.equal(result.lines.length, count, result.stderr);
      result.lines.forEach((row, index) => {
        const admitted = index + 1 !== refused;
        assert.deepEqual(Object.keys(row).sort(), ['section', 'phase', 'ordinal', 'admitted', 'free_bytes',
          'reserve_bytes', 'wal_used_bytes', 'next_wal_bytes', ...(admitted ? [] : ['reason'])].sort());
        assert.equal(row.phase, actions[index]);
        assert.equal(row.ordinal, index + 1);
        assert.equal(row.admitted, admitted);
        assert.equal(row.section, admitted ? 'phase' : 'stop');
        assert.equal(row.free_bytes, admitted ? 900000000 : -1);
        assert(row.reserve_bytes > 0 && row.wal_used_bytes >= 0 && row.next_wal_bytes > 0);
        if (!admitted) assert.equal(row.reason, 'rewrite-disk-or-wal-limit');
      });
    };
    for (let i = 0; i < actions.length; i++) {
      const set = run(['bash', '-c',
        `echo 0 > /tmp/purge-metric-count && echo ${i} > /tmp/purge-metric-cutoff`]);
      assert.equal(set.status, 0, set.stderr);
      const result = apply(stack, expected, params);
      assert.notEqual(result.status, 0);
      assert.deepEqual(JSON.parse(query(ledger)), before);
      assert.equal(query('SELECT count(*) FROM archive.dev_fixture_purge_receipts'), '0');
      verify(result, i + 1);
      phaseSummary(root, expected, result);
    }
    assert.equal(run(['rm', '-f', '/tmp/purge-metric-cutoff']).status, 0);
    assert.equal(expected.phase_count, actions.length);
    for (const write of [false, true]) {
      const limited = plan(stack, write, { ...params, phase_limit: actions.length - 1, expected_plan: expected.plan_id });
      assert.notEqual(limited.status, 0);
      assert(limited.lines.some(row => row.reason === 'rewrite-phase-limit'));
      assert.deepEqual(JSON.parse(query(ledger)), before);
      assert.equal(query('SELECT count(*) FROM archive.dev_fixture_purge_receipts'), '0');
    }
    const result = apply(stack, expected, params);
    assert.equal(result.status, 0, result.stderr);
    verify(result);
    assert.deepEqual(JSON.parse(query(ledger)), before.filter(row => row.row_new?.item >= 2));
    const receipt = stack.psql(['-v', 'stmt=20s', '-v', 'run_id=1', '-f', 'scripts/deploy/dev-database-purge-receipt.sql']);
    assert.equal(receipt.status, 0, receipt.stderr);
    assert.deepEqual(JSON.parse(receipt.stdout), {
      section: 'rewrite', run_id: 1, deleted: 5, leaves: 1, oldest: expected.oldest, newest: expected.newest,
      cutoff: new Date(epoch * 1000).toISOString().replace('.000Z', '+00:00'),
    });
    phaseSummary(root, expected, result, receipt.stdout);
    phaseSummary(root, expected, { ...result, status: 1 }, receipt.stdout);
    phaseSummary(root, expected, result);
  });
}

// Use the physical captured relations and composite keys from the migrations.
// The live chain supplies real, valid foreign keys with the wrong tenant.
function historicalOwnership(root, epoch) {
  rehearse(root, stack => {
    setupCapture(stack, root);
    const { query } = stack;
    const ledger = 'SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM audit_table_changes a';
    const snapshot = () => JSON.parse(query(ledger));
    const receipts = 'SELECT count(*) FROM archive.dev_fixture_purge_receipts';
    query(`
      TRUNCATE audit_table_changes;
      CREATE TABLE outbound_calls (id uuid PRIMARY KEY);
      CREATE TABLE api_routes (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
      INSERT INTO api_routes DEFAULT VALUES;
      ${ddl('202512251100_api_gateway_core.sql', 'CREATE TABLE IF NOT EXISTS public.api_gateway_requests (',
        'CREATE INDEX IF NOT EXISTS idx_api_gateway_requests_received_at')}
      CREATE TABLE basket_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
      CREATE TABLE baskets (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
      INSERT INTO basket_items DEFAULT VALUES;
      INSERT INTO baskets DEFAULT VALUES;
      CREATE TABLE zones (id uuid PRIMARY KEY);
      CREATE TABLE branches (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid REFERENCES organizations(id));
      ${ddl('202604051730_b04_uc052_mis_sort_exceptions_v1.sql', 'CREATE TABLE IF NOT EXISTS public.mis_sort_exceptions (',
        'CREATE INDEX IF NOT EXISTS idx_mis_sort_exceptions_org_detected')}
      ${ddl('202512301520_label_designer_drafts_and_publish.sql',
        'CREATE TABLE IF NOT EXISTS public.label_design_drafts (', 'ALTER TABLE public.label_design_drafts_p0')}
      CREATE TABLE workflow_templates (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
      INSERT INTO workflow_templates DEFAULT VALUES;
      CREATE TABLE workflow_runs (id uuid PRIMARY KEY);
      ${ddl('202601212101_workflow_schedule_triggers.sql',
        'CREATE TABLE IF NOT EXISTS public.workflow_schedule_triggers (', 'CREATE INDEX IF NOT EXISTS idx_workflow_schedule')}
      DROP TABLE settings_versions;
      ${ddl('202510180903_settings_versions_scope_nullable.sql',
        'CREATE TABLE public.settings_versions_new (', 'CREATE INDEX idx_settings_versions_new_scope_id')}
      ALTER TABLE settings_versions_new RENAME TO settings_versions;
      ALTER TABLE settings_versions_new_p0 RENAME TO settings_versions_p0;
      INSERT INTO scope_type_aliases VALUES ('custom_client','client');
      ${ddl('202601301130_scope_resolvers_registry_driven.sql',
        'CREATE OR REPLACE FUNCTION public.get_root_scope_type_key_v1()', '-- 5) validate_settings_scope')}
      ${ddl('202601301230_resolve_scope_path_conflict_tolerant.sql',
        'CREATE OR REPLACE FUNCTION public.resolve_scope_path_v1(', 'COMMIT;')}
      ${['api_gateway_requests', 'mis_sort_exceptions', 'label_design_drafts', 'workflow_schedule_triggers',
        'settings_versions', 'branches'].map(table => `CREATE TRIGGER capture BEFORE INSERT OR UPDATE OR DELETE
          ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();`).join('\n')}
      ALTER TABLE generated ADD COLUMN live_source uuid DEFAULT gen_random_uuid();
      INSERT INTO organizations SELECT live,'active','active' FROM generated;
      INSERT INTO clients SELECT customer,live FROM generated;
      INSERT INTO senders SELECT active_sender,customer FROM generated;
      INSERT INTO webhook_sources SELECT live_source,live,active_sender FROM generated;
      INSERT INTO shipments(organization_id,client_id) SELECT live,customer FROM generated;
      INSERT INTO organizations SELECT org,'dev-label-probe-'||org,'dev-label-probe-'||org FROM fixture;
      INSERT INTO clients SELECT client,org FROM fixture;
      INSERT INTO senders SELECT sender,client FROM fixture CROSS JOIN generated;
      INSERT INTO webhook_sources SELECT source,org,sender FROM fixture CROSS JOIN generated;
      INSERT INTO shipments(organization_id,client_id) SELECT org,client FROM fixture;
      INSERT INTO branches(organization_id) SELECT org FROM fixture;
      DELETE FROM branches;
      INSERT INTO api_gateway_requests(organization_id,client_id,sender_id,source_id,route_id,method,path)
        SELECT org,client,sender,source,id,'GET','/generated' FROM fixture CROSS JOIN generated CROSS JOIN api_routes;
      UPDATE api_gateway_requests SET path='/changed';
      DELETE FROM api_gateway_requests;
      INSERT INTO mis_sort_exceptions(organization_id,shipment_id,shipment_client_id,basket_item_id,basket_id)
        SELECT org,s.id,s.client_id,i.id,b.id FROM fixture JOIN shipments s ON s.client_id=client
        CROSS JOIN basket_items i CROSS JOIN baskets b;
      UPDATE mis_sort_exceptions SET exception_reason='changed';
      DELETE FROM mis_sort_exceptions;
      INSERT INTO label_design_drafts(organization_id,scope_type,scope_id,label_type,draft_value)
        SELECT org,'client',client,'generated','{}' FROM fixture;
      UPDATE label_design_drafts SET draft_name='edited';
      INSERT INTO workflow_schedule_triggers(organization_id,scope_type,scope_id,workflow_template_id,next_run_at)
        SELECT org,'client',client,id,now() FROM fixture CROSS JOIN workflow_templates;
      UPDATE workflow_schedule_triggers SET organization_id=live,scope_id=customer FROM generated;
      INSERT INTO settings_versions(category,scope_type,scope_id,scope_hash,version,value)
        SELECT 'generated','custom_client',client,client,1,'{}' FROM fixture;
      DELETE FROM settings_versions;
      DELETE FROM shipments WHERE client_id=(SELECT client FROM fixture);
      DELETE FROM webhook_sources WHERE id=(SELECT source FROM generated);
      DELETE FROM senders WHERE id=(SELECT sender FROM generated);
      DELETE FROM clients WHERE id=(SELECT client FROM fixture);
      DELETE FROM organizations WHERE id=(SELECT org FROM fixture);
      UPDATE audit_table_changes SET created_at=to_timestamp(${cutoff}-100);
      CREATE TABLE transferred AS TABLE audit_table_changes;
    `);
    const failures = [];
    const refuse = (label, expected) => {
      const before = snapshot();
      const dry = plan(stack, false, { cutoff: epoch });
      const fresh = dry.lines.find(row => row.section === 'preview');
      const write = apply(stack, expected || fresh || { cutoff_epoch: epoch });
      if (fresh && write.status !== 0) apply(stack, fresh);
      const [rows, count] = query(`${ledger}; ${receipts}`).split('\n');
      if (![dry, write].every(r => r.status !== 0 && r.lines.at(-1)?.reason === 'fixture-ownership-ambiguous')
          || count !== '0' || JSON.stringify(before) !== JSON.stringify(JSON.parse(rows))) {
        failures.push(`${label} at ${epoch}, preview ${fresh?.matched}, rows ${before.length} to ${JSON.parse(rows).length}, receipts ${count}`);
      }
    };
    const workflow = "WHERE table_name='workflow_schedule_triggers' AND op='UPDATE'";
    assert.equal(query(`SELECT count(*) FROM workflow_schedule_triggers w JOIN clients c
      ON c.id=w.scope_id AND c.organization_id=w.organization_id JOIN generated g ON c.id=g.customer`), '1');
    for (const age of [-1, 1]) {
      query(`TRUNCATE audit_table_changes, archive.dev_fixture_purge_receipts;
        INSERT INTO audit_table_changes TABLE transferred;
        UPDATE audit_table_changes SET created_at=to_timestamp(${epoch + age}) ${workflow}`);
      refuse(`outbound transfer ${age}`);
    }
    // Replace the transfer with stable history for each independent change.
    query(`TRUNCATE workflow_schedule_triggers, audit_table_changes, archive.dev_fixture_purge_receipts;
      INSERT INTO audit_table_changes TABLE transferred;
      UPDATE audit_table_changes SET organization_id=org,row_new=row_old FROM fixture ${workflow};
      CREATE TABLE saved AS TABLE audit_table_changes;`);
    const original = snapshot();
    assert.equal(original.length, 27);
    const settings = "WHERE table_name='settings_versions_p0' AND op='INSERT'";
    const changes = [];
    for (const side of ['row_old', 'row_new']) {
      for (const [table, key, other] of [
        ['api_gateway_requests', 'source_id', 'live_source'],
        ['mis_sort_exceptions', 'shipment_client_id', 'customer'],
      ]) {
        const where = `WHERE table_name='${table}' AND op='UPDATE'`;
        changes.push([`${key} conflict ${side}`, `UPDATE audit_table_changes SET ${side}=${side} ||
          jsonb_build_object('${key}',${other}) FROM generated ${where}`],
        [`${key} omitted ${side}`, `UPDATE audit_table_changes SET ${side}=${side}-'${key}' ${where}`]);
      }
    }
    const redact = `INSERT INTO audit_redaction_rules VALUES
        ('public','label_design_drafts_p0','allowlist',ARRAY['id','organization_id'],'[REDACTED]');
      UPDATE audit_table_changes SET row_new=audit_redact_row(schema_name,table_name,row_new),
        row_old=audit_redact_row(schema_name,table_name,row_old) WHERE table_name='label_design_drafts_p0';
      DELETE FROM audit_redaction_rules;`;
    changes.push(
      ['outbound after preview', `UPDATE audit_table_changes SET organization_id=live,
        row_new=row_new||jsonb_build_object('organization_id',live,'scope_id',customer) FROM generated ${workflow}`],
      ['redacted outbound transfer', `UPDATE audit_table_changes SET organization_id=live,
        row_old=row_old-'organization_id'-'scope_id'-'scope_type',
        row_new=row_new||jsonb_build_object('organization_id',live,'scope_id',customer) FROM generated ${workflow}`],
      ['live shipment id', `UPDATE audit_table_changes SET row_new=row_new||jsonb_build_object('shipment_id',s.id)
        FROM shipments s WHERE table_name='mis_sort_exceptions' AND op='INSERT'`],
      ['unproven organization only', `CREATE TABLE unknown_history (LIKE branches);
        UPDATE audit_table_changes SET table_name='unknown_history' WHERE table_name='branches'`, 'DROP TABLE unknown_history'],
      ['reused draft name', `${redact} ALTER TABLE label_design_drafts_p0 RENAME TO saved_partition;
        CREATE TABLE label_design_drafts_p0 (id uuid, organization_id uuid)`,
      'DROP TABLE label_design_drafts_p0; ALTER TABLE saved_partition RENAME TO label_design_drafts_p0'],
      ['renamed draft columns', `${redact} ALTER TABLE label_design_drafts RENAME COLUMN scope_type TO original_type;
        ALTER TABLE label_design_drafts RENAME COLUMN scope_id TO original_id`,
      `ALTER TABLE label_design_drafts RENAME COLUMN original_type TO scope_type;
        ALTER TABLE label_design_drafts RENAME COLUMN original_id TO scope_id`],
      ['retired settings name', `UPDATE audit_table_changes SET created_at=to_timestamp(${epoch}+1) ${settings};
        ALTER TABLE settings_versions_p0 RENAME TO retired`, 'ALTER TABLE retired RENAME TO settings_versions_p0'],
      ['settings allowlist', `INSERT INTO audit_redaction_rules VALUES
          ('public','settings_versions_p0','allowlist',ARRAY['id','scope_type'],'[REDACTED]');
        UPDATE audit_table_changes SET row_new=audit_redact_row(schema_name,table_name,row_new),
          created_at=to_timestamp(${epoch}+1) ${settings}; DELETE FROM audit_redaction_rules`],
      ['missing hash key', `UPDATE audit_table_changes SET pk=pk-'scope_hash' ${settings}`],
      ['missing scope', `UPDATE audit_table_changes SET row_new=row_new-'scope_id' ${settings}`],
      ['inverse hash', `UPDATE audit_table_changes SET row_new=row_new||jsonb_build_object('scope_id',customer)
        FROM generated ${settings}`],
      ['edgeless canonical', `DELETE FROM scope_type_aliases WHERE alias='custom_client';
        INSERT INTO scope_type_registry VALUES ('custom_client','clients','id',true,20)`,
      `DELETE FROM scope_type_registry WHERE scope_type='custom_client';
        INSERT INTO scope_type_aliases VALUES ('custom_client','client')`],
      ['diverted edge', `INSERT INTO scope_type_registry VALUES ('parallel_client','clients','id',true,20);
        UPDATE scope_ladder_edges SET child_scope_type='parallel_client' WHERE child_scope_type='client'`,
      `UPDATE scope_ladder_edges SET child_scope_type='client' WHERE child_scope_type='parallel_client';
        DELETE FROM scope_type_registry WHERE scope_type='parallel_client'`],
    );
    for (const key of ['pk', 'row_new']) {
      changes.push([`conflicting hash ${key}`, `UPDATE audit_table_changes SET ${key}=${key} ||
        jsonb_build_object('scope_hash',customer) FROM generated ${settings}`]);
    }
    const resolve = "SELECT resolve_organization_id_for_scope_v1('custom_client',customer)=live FROM generated";
    for (const [label, change, undo] of changes) {
      const valid = preview(stack, { cutoff: epoch });
      assert.equal(valid.matched, 23);
      query(change);
      if (label === 'edgeless canonical' || label === 'diverted edge') assert.equal(query(resolve), '');
      else assert.notDeepEqual(snapshot(), original, label);
      refuse(label, valid);
      query(`${undo || ''}; TRUNCATE audit_table_changes, archive.dev_fixture_purge_receipts;
        INSERT INTO audit_table_changes TABLE saved`);
    }
    if (failures.length) throw new Error(failures.join('\n'));
    assert.equal(query(resolve), 't');
    query(`UPDATE audit_table_changes SET created_at=to_timestamp(${epoch}+1) ${settings}`);
    const rows = snapshot();
    const identities = ['organizations', 'clients', 'senders', 'webhook_sources'];
    const early = rows.filter(row => identities.includes(row.table_name) ||
      (row.table_name === 'settings_versions_p0' && row.op === 'INSERT'));
    const active = JSON.parse(query('SELECT json_build_array(live,customer,active_sender,live_source) FROM generated'));
    const live = rows.filter(row => active.includes(row.row_new?.id));
    assert.equal(early.length, 13);
    assert.equal(live.length, 4);
    for (const [run, at, count, kept] of [[1, epoch, 14, early], [2, epoch + 20, 9, live]]) {
      const token = preview(stack, { cutoff: at });
      assert.equal(token.matched, count);
      const result = apply(stack, token, { run_id: run });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.lines.length, token.phase_count);
      assert(result.lines.every((row, index) => row.admitted && row.ordinal === index + 1));
      assert.deepEqual(snapshot(), kept);
      const read = stack.psql(['-v', 'stmt=10s', '-v', `run_id=${run}`, '-f', 'scripts/deploy/dev-database-purge-receipt.sql']);
      assert.equal(read.status, 0, read.stderr);
      assert.equal(query(receipts), String(run));
      assert.deepEqual(JSON.parse(read.stdout), { section: 'rewrite', run_id: run, deleted: count, leaves: token.leaves,
        oldest: token.oldest, newest: token.newest, cutoff: new Date(at * 1000).toISOString().replace('.000Z', '+00:00') });
    }
  });
}

// Capture the physical contracts that carry ownership indirectly. Keep both
// sides of the cutoff on different leaves, including at the second epoch.
function dependentHistory(root, epoch) {
  rehearse(root, stack => {
    const { query } = stack;
    setupCapture(stack, root);
    const versions = '202510180903_settings_versions_scope_nullable.sql';
    const domain = '202510110006_domain_tables_partitioned.sql';
    query(`
      TRUNCATE audit_table_changes;
      CREATE TABLE workflow_templates (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
      INSERT INTO workflow_templates DEFAULT VALUES;
      CREATE TABLE workflow_runs (id uuid PRIMARY KEY);
      ${ddl('202601212101_workflow_schedule_triggers.sql',
        'CREATE TABLE IF NOT EXISTS public.workflow_schedule_triggers (', 'CREATE INDEX IF NOT EXISTS idx_workflow_schedule')}
      ${ddl('202512251100_api_gateway_core.sql', 'CREATE TABLE IF NOT EXISTS public.api_gateway_rate_limits (',
        'CREATE INDEX IF NOT EXISTS idx_api_gateway_rate_limits_updated_at')}
      DROP TABLE canonical_cities, settings_versions, settings, settings_cache;
      ${ddl(domain, 'CREATE TABLE canonical_cities (', 'CREATE INDEX idx_canonical_cities_organization')}
      ${ddl(domain, 'CREATE TABLE canonical_districts (', 'CREATE INDEX idx_canonical_districts_organization')}
      ${ddl(versions, 'CREATE TABLE public.settings_versions_new (', 'CREATE INDEX idx_settings_versions_new_scope_id')}
      ALTER TABLE settings_versions_new RENAME TO settings_versions;
      ALTER TABLE settings_versions_new_p0 RENAME TO settings_versions_p0;
      ${ddl('202510110002_configuration_core.sql', 'CREATE TABLE settings (', 'CREATE INDEX idx_settings_category')}
      ${ddl('202510150005_phase4_domain_runtime.sql', 'CREATE TABLE settings_cache (',
        '    CONSTRAINT settings_cache_settings_version_fk').trim().slice(0, -1)});
      ${ddl(versions, '-- Refresh settings + cache metadata', 'UPDATE public.settings\nSET scope_id = NULL')}
      ${ddl(versions, '-- Recreate foreign keys against', '-- Normalize resolver functions')}
      INSERT INTO scope_type_aliases VALUES ('custom_client','client');
      ${ddl('202601301130_scope_resolvers_registry_driven.sql',
        'CREATE OR REPLACE FUNCTION public.get_root_scope_type_key_v1()', '-- 5) validate_settings_scope')}
      ${ddl('202601301230_resolve_scope_path_conflict_tolerant.sql',
        'CREATE OR REPLACE FUNCTION public.resolve_scope_path_v1(', 'COMMIT;')}
      ${['settings', 'settings_versions', 'settings_cache', 'canonical_cities', 'canonical_districts',
        'workflow_schedule_triggers', 'api_gateway_rate_limits'].map(table =>
        `CREATE TRIGGER capture BEFORE INSERT OR UPDATE OR DELETE ON public.${table}
          FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();`).join('\n')}
      INSERT INTO organizations SELECT live,'active','active' FROM generated;
      INSERT INTO clients SELECT customer,live FROM generated;
      INSERT INTO canonical_cities(organization_id,name_canonical,source) SELECT live,'active','manual_seed' FROM generated;
      CREATE TABLE active AS TABLE audit_table_changes;
      INSERT INTO organizations SELECT org,'dev-console-v2-probe-'||org,'dev-console-v2-probe-'||org FROM fixture;
      INSERT INTO clients SELECT client,org FROM fixture;
      INSERT INTO senders SELECT sender,client FROM fixture CROSS JOIN generated;
      INSERT INTO webhook_sources SELECT source,org,sender FROM fixture CROSS JOIN generated;
      INSERT INTO api_gateway_rate_limits(source_id,window_start) SELECT source,now() FROM generated;
      INSERT INTO workflow_schedule_triggers(organization_id,scope_type,scope_id,workflow_template_id,next_run_at)
        SELECT org,'client',client,id,now() FROM fixture CROSS JOIN workflow_templates;
      INSERT INTO audit_redaction_rules VALUES ('public','workflow_schedule_triggers','denylist',
        ARRAY['id','organization_id','scope_id','scope_type'],'[REDACTED]');
      UPDATE workflow_schedule_triggers SET id=gen_random_uuid(),organization_id=live,scope_id=customer FROM generated;
      DELETE FROM audit_redaction_rules;
      INSERT INTO canonical_cities(organization_id,name_canonical,source) SELECT org,'fixture','manual_seed' FROM fixture;
      INSERT INTO canonical_districts(organization_id,city_id,name_canonical,source)
        SELECT org,id,'generated','manual_seed' FROM fixture JOIN canonical_cities ON organization_id=org;
      UPDATE canonical_districts SET name_canonical='edited';
      INSERT INTO settings_versions(category,scope_type,scope_id,scope_hash,version,value)
        SELECT 'generated','custom_client',client,client,1,'{}' FROM fixture;
      INSERT INTO settings(category,scope_type,scope_id,scope_hash,settings_version_id,cached_value)
        SELECT category,scope_type,scope_id,scope_hash,id,'{}' FROM settings_versions;
      INSERT INTO settings_cache(cache_key,resolved_value,settings_version_id,settings_scope_id,settings_scope_hash)
        SELECT 'generated','{}',id,scope_id,scope_hash FROM settings_versions;
      UPDATE settings_cache SET hit_count=1;
      DELETE FROM settings_cache;
      DELETE FROM settings;
      DELETE FROM settings_versions;
      DELETE FROM webhook_sources;
      DELETE FROM senders;
      DELETE FROM clients WHERE id=(SELECT client FROM fixture);
      DELETE FROM organizations WHERE id=(SELECT org FROM fixture);
      UPDATE audit_table_changes SET created_at=to_timestamp(${cutoff}-100);
      CREATE TABLE later AS WITH moved AS (DELETE FROM audit_table_changes
        WHERE table_name='api_gateway_rate_limits' OR (table_name='workflow_schedule_triggers' AND op='UPDATE')
        RETURNING *) SELECT * FROM moved;
      TRUNCATE workflow_schedule_triggers;
      CREATE TABLE baseline AS TABLE audit_table_changes;
    `);
    const snapshot = () => JSON.parse(query(`SELECT jsonb_agg(to_jsonb(a)||jsonb_build_object('leaf',tableoid::oid)
      ORDER BY id) FROM audit_table_changes a`));
    const receipts = () => query('SELECT count(*) FROM archive.dev_fixture_purge_receipts');
    const reset = () => query(`TRUNCATE audit_table_changes, archive.dev_fixture_purge_receipts;
      INSERT INTO audit_table_changes TABLE baseline`);
    const token = () => preview(stack, { cutoff: epoch });
    const reject = (result, reason) => {
      assert.notEqual(result.status, 0, result.stderr);
      assert.equal(result.lines.at(-1)?.reason, reason, result.stderr);
    };
    const refuse = (change, undo = '') => {
      const valid = token();
      query(change);
      const before = snapshot();
      reject(plan(stack, false, { cutoff: epoch }), 'fixture-ownership-ambiguous');
      reject(apply(stack, valid), 'fixture-ownership-ambiguous');
      assert.deepEqual(snapshot(), before);
      assert.equal(receipts(), '0');
      if (undo) query(undo);
      reset();
    };
    const add = (name, at) => `UPDATE later SET created_at=to_timestamp(${at});
      INSERT INTO audit_table_changes SELECT * FROM later WHERE table_name='${name}'`;
    const transfer = "WHERE table_name='workflow_schedule_triggers' AND op='UPDATE'";
    for (const age of [-1, 1]) {
      const captured = add('workflow_schedule_triggers', epoch + age);
      refuse(captured);
      // Retain OLD.id and NEW.id as an allowlist would. Neither age can hide the transfer.
      refuse(`${captured}; UPDATE audit_table_changes SET
        row_old=jsonb_build_object('id', (SELECT row_new -> 'id' FROM baseline
          WHERE table_name='workflow_schedule_triggers')),
        row_new=jsonb_build_object('id', pk -> 'id') ${transfer}`);
    }
    // Missing capture evidence and a hidden DELETE identity also fail closed.
    refuse(`${add('workflow_schedule_triggers', epoch + 1)};
      UPDATE audit_table_changes SET pk=NULL ${transfer}`);
    refuse(`${add('workflow_schedule_triggers', epoch - 1)};
      UPDATE audit_table_changes SET op='DELETE',row_new=NULL ${transfer}`);
    const resolve = "SELECT resolve_organization_id_for_scope_v1('custom_client',customer)=live FROM generated";
    assert.equal(query(resolve), 't');
    for (const rank of ['1', 'NULL', '10']) {
      refuse(`INSERT INTO scope_type_registry VALUES ('alternate_tenant','organizations','id',true,${rank})`,
        "DELETE FROM scope_type_registry WHERE scope_type='alternate_tenant'");
    }
    refuse("UPDATE scope_type_registry SET is_enabled=false WHERE scope_type='global'",
      "UPDATE scope_type_registry SET is_enabled=true WHERE scope_type='global'");
    refuse(`ALTER TABLE settings RENAME COLUMN scope_hash TO was_hash;
      UPDATE audit_table_changes SET row_new=row_new-'scope_hash',row_old=row_old-'scope_hash' WHERE table_name='settings'`,
    'ALTER TABLE settings RENAME COLUMN was_hash TO scope_hash');
    refuse(`ALTER TABLE settings_versions_p0 RENAME TO former;
      CREATE TABLE settings_versions_p0 (LIKE settings_versions INCLUDING ALL)`,
    'DROP TABLE settings_versions_p0; ALTER TABLE former RENAME TO settings_versions_p0');
    refuse('ALTER TABLE settings_cache DROP CONSTRAINT settings_cache_pkey',
      'ALTER TABLE settings_cache ADD PRIMARY KEY (id)');
    for (const side of ['row_old', 'row_new']) {
      refuse(`UPDATE audit_table_changes SET ${side}=${side}||jsonb_build_object('city_id',c.id)
        FROM canonical_cities c WHERE table_name='canonical_districts' AND op='UPDATE'`);
      for (const field of ['settings_version_id', 'settings_scope_hash', 'settings_scope_id']) {
        refuse(`UPDATE audit_table_changes SET ${side}=${side}||jsonb_build_object('${field}',gen_random_uuid())
          WHERE table_name='settings_cache' AND op='UPDATE'`);
      }
    }
    refuse("DELETE FROM audit_table_changes WHERE table_name='settings_versions_p0'");
    refuse(`${add('api_gateway_rate_limits', epoch + 1)};
      UPDATE audit_table_changes SET row_old=row_old-'source_id' WHERE table_name='api_gateway_rate_limits'`);
    refuse(`${add('api_gateway_rate_limits', epoch + 1)};
      UPDATE audit_table_changes SET row_new=row_new-'source_id',row_old=row_old-'source_id'
        WHERE table_name='api_gateway_rate_limits'`);
    refuse(`${add('workflow_schedule_triggers', epoch + 1)};
      UPDATE audit_table_changes SET row_old='{}',row_new='{}'
        WHERE table_name='workflow_schedule_triggers' AND op='UPDATE'`);
    const active = JSON.parse(query('SELECT jsonb_agg(id) FROM active'));
    const write = (expected, kept, run) => {
      const before = snapshot();
      assert.equal(expected.matched, before.length - kept.length);
      const result = apply(stack, expected, { run_id: run });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.lines.length, expected.phase_count);
      assert(result.lines.every((r, i) => r.admitted && r.ordinal === i + 1));
      assert.deepEqual(snapshot(), kept);
      const read = stack.psql(['-v', 'stmt=10s', '-v', `run_id=${run}`, '-f', 'scripts/deploy/dev-database-purge-receipt.sql']);
      assert.equal(read.status, 0, read.stderr);
      assert.equal(receipts(), String(run));
      assert.deepEqual(JSON.parse(read.stdout), { section: 'rewrite', run_id: run, deleted: expected.matched,
        leaves: expected.leaves, oldest: expected.oldest, newest: expected.newest,
        cutoff: new Date(expected.cutoff_epoch * 1000).toISOString().replace('.000Z', '+00:00') });
    };
    const rows = snapshot();
    const live = rows.filter(row => active.includes(row.id));
    assert.equal(live.length, 3);
    write(token(), live, 1);
    reset();
    // A separately owned row with the same ID across its images remains provable.
    const beforeUnrelated = token();
    query(`
      INSERT INTO workflow_schedule_triggers(organization_id,scope_type,scope_id,workflow_template_id,next_run_at)
        SELECT live,'client',customer,id,now() FROM generated CROSS JOIN workflow_templates;
      UPDATE workflow_schedule_triggers SET enabled=false;
    `);
    const afterUnrelated = snapshot();
    const current = token();
    assert.equal(current.matched, beforeUnrelated.matched);
    assert.notEqual(current.plan_id, beforeUnrelated.plan_id);
    reject(apply(stack, beforeUnrelated), 'rewrite-plan-changed');
    assert.deepEqual(snapshot(), afterUnrelated);
    assert.equal(receipts(), '0');
    const liveOwner = query('SELECT live FROM generated');
    const unrelated = afterUnrelated.filter(row => active.includes(row.id) ||
      (row.table_name === 'workflow_schedule_triggers' && row.organization_id === liveOwner));
    assert.equal(unrelated.length, 5);
    write(current, unrelated, 1);
    reset();
    // Protect the versions and cities even when their own events are older.
    query(`UPDATE audit_table_changes SET created_at=to_timestamp(${epoch}+1)
      WHERE table_name IN ('settings_cache','canonical_districts') AND op='UPDATE'`);
    const first = token();
    query(add('api_gateway_rate_limits', epoch + 1));
    const before = snapshot();
    const fresh = token();
    assert.equal(first.matched, fresh.matched);
    assert.notEqual(first.plan_id, fresh.plan_id);
    reject(apply(stack, first), 'rewrite-plan-changed');
    assert.deepEqual(snapshot(), before);
    assert.equal(receipts(), '0');
    const counters = row => row.table_name === 'api_gateway_rate_limits';
    const final = before.filter(row => active.includes(row.id) || counters(row));
    assert.equal(final.length, 5);
    write(fresh, before.filter(row => counters(row) || ['organizations', 'clients', 'senders', 'webhook_sources',
      'canonical_cities', 'settings_versions_p0'].includes(row.table_name) || row.op === 'UPDATE'), 1);
    write(preview(stack, { cutoff: epoch + 20 }), final, 2);
  });
}

// The seven bounded scope inputs, in the order of the completeness check.
const scopeInputs = ['fixture_events', 'tenant_children', 'fixture_senders', 'identity_history',
  'scope_relations', 'subject_events', 'young_scopes'];

// Drive each bounded input to its limit and one row past it, alone and together.
// A refusal may name inputs and their capped sizes, never a row, identifier or marker.
function scopeLimits(root) {
  const failures = [];
  rehearse(root, stack => {
    const { query } = stack;
    setup(stack, root);
    const { summarizePurge } = require('../../../scripts/deploy/dev-database-size.cjs');
    const relations = Number(query(`SELECT count(*) FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')`));
    const base = { fixture_events: 1, tenant_children: 1, fixture_senders: 0, identity_history: 2,
      scope_relations: relations, subject_events: 2, young_scopes: 1 };
    // A reference limit above every base size, so only padded inputs can reach it.
    const limit = 2 * Math.ceil((relations + 8) / 2);
    const nil = '00000000-0000-0000-0000-000000000000';
    const events = (rows, table, image, offset) => `
      INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, row_new, created_at)
      SELECT org, 'public', '${table}', ${image}, to_timestamp(${cutoff} + ${offset})
      FROM fixture CROSS JOIN generate_series(1, ${rows});`;
    // Each generator adds the stated rows to one input. Active tenants with markers,
    // removed-tenant clients and old shipments keep the plan valid. Unowned
    // identifiers and young shipments cannot become candidates.
    const pad = {
      liveMarkers: rows => `WITH live AS (
          INSERT INTO public.organizations SELECT gen_random_uuid() FROM generate_series(1, ${rows}) RETURNING id)
        INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, row_new, created_at)
        SELECT id, 'public', 'organizations', jsonb_build_object('id', id, 'name', 'dev-label-probe-' || id,
          'slug', 'dev-label-probe-' || id), to_timestamp(${cutoff} - 30) FROM live;`,
      unownedClients: rows => events(rows, 'clients', `jsonb_build_object('id', '${nil}'::uuid, 'organization_id', org)`, -20),
      clients: rows => events(rows, 'clients', "jsonb_build_object('id', gen_random_uuid(), 'organization_id', org)", -20),
      unownedSenders: rows => events(rows, 'senders', `jsonb_build_object('id', '${nil}'::uuid, 'client_id', client)`, -20),
      shipments: rows => events(rows, 'shipments', `jsonb_build_object('id', gen_random_uuid(), 'organization_id', org,
        'client_id', client, 'sender_id', NULL)`, -10),
      // Each young shipment refers to both the removed tenant and its client.
      youngShipments: rows => events(rows, 'shipments', `jsonb_build_object('organization_id', org,
        'client_id', client, 'sender_id', NULL)`, 10),
    };
    const snapshot = () => query('SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM public.audit_table_changes a');
    const check = (label, fn) => {
      query('TRUNCATE public.audit_table_changes; INSERT INTO public.audit_table_changes TABLE original_rows');
      try { fn(); } catch (error) { failures.push(new Error(label, { cause: error })); }
      finally { query('TRUNCATE public.organizations, public.clients, public.providers'); }
    };
    const refused = (result, scopeRows, inputs) => {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /DEV purge refused/);
      // Only the stop line leaves the refused transaction, and it carries no row data.
      assert.deepEqual(result.lines.map(line => line.reason), ['fixture-scope-limit']);
      assert.doesNotMatch(result.stdout, /[0-9a-f]{8}-[0-9a-f]{4}-|dev-|probe/i);
      const [stop] = result.lines;
      assert.deepEqual(Object.keys(stop).sort(), ['inputs', 'reason', 'scope_rows', 'section']);
      assert.equal(stop.scope_rows, scopeRows);
      assert.deepEqual(Object.keys(stop.inputs).sort(), [...scopeInputs].sort());
      assert.deepEqual(stop.inputs, inputs);
      const exceeded = scopeInputs.filter(name => inputs[name] > scopeRows);
      assert(exceeded.length > 0);
      assert.equal(summarizePurge([{ section: 'purge', apply: false }, ...result.lines]).text,
        `stopped: fixture-scope-limit scope_rows=${scopeRows} exceeded=${exceeded.join(',')} `
        + `rows=${scopeInputs.map(name => `${name}:${inputs[name]}`).join(',')}`);
    };
    const admitted = (result, reason) => {
      assert(!result.lines.some(line => line.reason === 'fixture-scope-limit'), result.stdout);
      if (reason) {
        assert.notEqual(result.status, 0);
        assert.equal(result.lines.at(-1)?.reason, reason, result.stderr);
      } else {
        assert.equal(result.status, 0, result.stderr);
        assert(result.lines.some(line => line.section === 'preview'));
      }
    };
    // [input, generator, rows past the limit, rows at the limit, extra sizes past the limit,
    //  refusal at the limit (none: the plan completes), limit override]
    const cases = [
      ['fixture_events', 'liveMarkers', limit, limit - 1, {}],
      ['tenant_children', 'unownedClients', limit, limit - 1, {}, 'fixture-ownership-ambiguous'],
      ['fixture_senders', 'unownedSenders', limit + 1, limit, {}, 'fixture-ownership-ambiguous'],
      // Clients also appear in identity history, so the limit is reached there first.
      ['identity_history', 'clients', limit - 1, limit - 2, { tenant_children: limit }],
      ['subject_events', 'shipments', limit - 1, limit - 2, {}],
    ];
    for (const [input, generator, over, at, sizes, atReason] of cases) {
      check(`${input} is named one row past the limit`, () => {
        query(pad[generator](over));
        const before = snapshot();
        refused(plan(stack, false, { scope_rows: limit }), limit, { ...base, ...sizes, [input]: limit + 1 });
        assert.equal(snapshot(), before);
      });
      check(`${input} at the limit passes the scope check`, () => {
        query(pad[generator](at));
        admitted(plan(stack, false, { scope_rows: limit }), atReason);
      });
    }
    // Two references per young event: the next odd size is past an even limit.
    const young = limit / 2;
    check('young_scopes is named one row past the limit', () => {
      query(pad.youngShipments(young));
      refused(plan(stack, false, { scope_rows: 2 * young }), 2 * young, { ...base, young_scopes: 2 * young + 1 });
    });
    check('young_scopes at the limit passes the scope check', () => {
      query(pad.youngShipments(young));
      admitted(plan(stack, false, { scope_rows: 2 * young + 1 }));
    });
    check('scope_relations is named one relation past the limit', () => {
      refused(plan(stack, false, { scope_rows: relations - 1 }), relations - 1, base);
    });
    check('scope_relations at the limit passes the scope check', () => {
      admitted(plan(stack, false, { scope_rows: relations }));
    });
    check('one cause past two limits names both', () => {
      query(pad.clients(limit));
      refused(plan(stack, false, { scope_rows: limit }), limit,
        { ...base, tenant_children: limit + 1, identity_history: limit + 1 });
    });
    check('every input past the limit is named and both plans roll back', () => {
      const scopeRows = relations - 1;
      query([pad.liveMarkers(scopeRows), pad.clients(scopeRows), pad.unownedSenders(scopeRows + 1),
        pad.shipments(scopeRows), pad.youngShipments(scopeRows)].join('\n'));
      const before = snapshot();
      const every = Object.fromEntries(scopeInputs.map(name => [name, scopeRows + 1]));
      refused(plan(stack, false, { scope_rows: scopeRows }), scopeRows, every);
      const write = apply(stack, { cutoff_epoch: cutoff, plan_id: 'a'.repeat(64), wal_bytes: 0, wal_insert_bytes: 0 },
        { scope_rows: scopeRows, run_id: 51 });
      refused(write, scopeRows, every);
      assert.equal(snapshot(), before);
      assert.equal(query('SELECT count(*) FROM archive.dev_fixture_purge_receipts WHERE run_id = 51'), '0');
    });
  });
  if (failures.length) throw new AggregateError(failures, failures.map(err => `${err.message}: ${err.cause.message}`).join('\n'));
}

const scenarios = { dependentHistory, historicalOwnership, contractHistory, phaseHistory, typedTenantHistory, providerHistory, capturedOwnershipCases, executeCases, scopeLimits };
scenarios[process.argv[2]](repo, Number(process.argv[3]));
