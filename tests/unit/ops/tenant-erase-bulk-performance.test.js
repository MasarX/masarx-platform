'use strict';

// Bulk-load contract of public.tenant_erase_batch_v1, run from the migration text on an isolated PostgreSQL.
// The pgTAP lifecycle test covers what is erased on the full schema. This one covers how the work is paged.
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, readdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { ensureImage } = require('./dev-database-purge-container.cjs');

const migrations = path.resolve(__dirname, '../../../supabase/migrations');
const introduced = '20261226150000_tenant_lifecycle_and_support_access_v1.sql';
const batch = 250;
// Loaded tables of one tenant. 1000 is an exact multiple of the batch, the case that needs one empty page to finish.
const rows = { 'public.recipients': 1000, 'public.addresses': 1000, 'public.shipments': 610, 'public.location_pings': 249 };
const small = 500;
const large = 2000;
// Regression ceilings, far from the measured values so that a busy runner does not fail them.
const minRowsPerSecond = 1000;
const maxCallMs = 4000;
const maxCostGrowth = 3;

// The newest definition wins, so a later migration that replaces the function is the one under test.
function latestDefinitions(patterns) {
  const found = {};
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql') && name >= introduced).sort()) {
    const sql = readFileSync(path.join(migrations, file), 'utf8');
    for (const [name, pattern] of Object.entries(patterns)) {
      if (sql.includes(name)) found[name] = pattern.exec(sql)?.[0] ?? found[name];
    }
  }
  return found;
}
const functionPattern = name => new RegExp(`CREATE (?:OR REPLACE )?FUNCTION public\\.${name}\\([\\s\\S]*?AS (\\$\\w*\\$)[\\s\\S]*?\\1;`);

// Every step is [table, rows, change]. The stub tables get exactly the columns that the steps name.
function readSteps(definition) {
  const list = definition.slice(definition.indexOf('ARRAY[') + 6, definition.indexOf('\n  ];')).replace(/^\s*--.*$/gm, '');
  const values = [...list.matchAll(/\$\$([\s\S]*?)\$\$|'((?:''|[^'])*)'/g)].map(match => match[1] ?? match[2].replace(/''/g, "'"));
  return Array.from({ length: values.length / 3 }, (_, index) => values.slice(index * 3, index * 3 + 3));
}

function stubTables(steps) {
  const tables = new Map();
  for (const [table, filter, change] of steps) {
    const columns = tables.get(table) ?? new Map([['id', 'uuid PRIMARY KEY DEFAULT gen_random_uuid()']]);
    tables.set(table, columns);
    const text = `${filter} ${change}`;
    for (const match of text.matchAll(/\bt\.(\w+)|(?:^|[\s,])(\w+) = /g)) {
      const column = match[1] ?? match[2];
      if (columns.has(column)) continue;
      const bytea = new RegExp(`\\b${column} = (?:CASE WHEN t\\.${column} IS NOT NULL THEN )?'[^']*'::bytea`).test(change);
      const json = /^(metadata|context|payload|details|row_old|row_new)$/.test(column) || new RegExp(
        `\\b${column} = (?:'\\{\\}'::jsonb|jsonb_build_object|public\\.jsonb_|CASE WHEN t\\.${column} IS NOT NULL THEN jsonb)`).test(text);
      columns.set(column, column === 'enabled' ? 'boolean' : bytea ? 'bytea' : json ? 'jsonb'
        : /_id$/.test(column) && column !== 'external_id' && column !== 'device_id' ? 'uuid' : 'text');
    }
  }
  // Read by subqueries of other steps, or by the function itself.
  tables.get('public.outbound_calls').set('shipment_id', 'uuid').set('context', 'jsonb').set('workflow_run_step_id', 'uuid');
  tables.get('public.integration_connections').set('credentials_vault_id', 'uuid');
  tables.get('public.provider_auth_configs').set('credentials_vault_id', 'uuid');
  tables.get('public.bank_accounts').set('is_active', 'boolean');
  tables.get('public.message_templates').set('archived', 'boolean').set('archived_at', 'timestamptz');
  tables.get('public.audit_table_changes').set('pk', 'jsonb');
  tables.get('public.addresses').set('country', 'text');
  tables.get('public.tasks').set('resource_type', 'text').set('resource_id', 'uuid').set('idempotency_key', 'text').set('task_type_id', 'uuid');
  tables.get('public.workflow_binding_dispatches').set('resource_type', 'text').set('resource_id', 'uuid')
    .set('binding_key', 'text').set('stage_key', 'text').set('source_function', 'text').set('workflow_run_id', 'uuid')
    .set('step_operation_result', 'jsonb').set('inline_progress_result', 'jsonb').set('settings_resolution_id', 'uuid');
  tables.get('public.settings_resolution_log').set('inputs', 'jsonb');
  tables.get('public.address_versions').set('payload', 'jsonb').set('address_id', 'uuid').set('client_id', 'uuid').set('created_at', 'timestamptz');
  tables.get('public.settings').set('cached_value', 'jsonb');
  tables.get('public.settings_versions').set('value', 'jsonb');
  return [...tables].map(([table, columns]) => `
    CREATE TABLE ${table} (${[...columns].map(column => column.join(' ')).join(', ')});
    CREATE TRIGGER count_update AFTER UPDATE ON ${table} REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION bench.count_rows();
    CREATE TRIGGER count_delete AFTER DELETE ON ${table} REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION bench.count_rows();`).join('');
}

const tenant = name => `md5('tenant-${name}')::uuid`;
const loaded = Object.keys(rows);
const digest = name => `(SELECT md5(string_agg(d, ',' ORDER BY d)) FROM (${loaded.map(table =>
  `SELECT md5(t::text) AS d FROM ${table} t WHERE t.organization_id = ${tenant(name)}`).join(' UNION ALL ')}) x)`;
const personalRows = name => `(SELECT count(*) FROM public.recipients WHERE organization_id = ${tenant(name)} AND name <> 'Erased')
  + (SELECT count(*) FROM public.addresses WHERE organization_id = ${tenant(name)} AND (raw_input <> 'Erased' OR line1 IS NOT NULL))
  + (SELECT count(*) FROM public.shipments WHERE organization_id = ${tenant(name)} AND (special_instructions IS NOT NULL OR metadata <> '{"weight": 2}'))
  + (SELECT count(*) FROM public.location_pings WHERE organization_id = ${tenant(name)})`;

function seed(name, counts) {
  const id = table => `md5('${name}-${table}-' || i)::uuid, ${tenant(name)}`;
  const from = table => `FROM generate_series(1, ${counts[table]}) i;`;
  return `
    INSERT INTO public.organizations VALUES (${tenant(name)});
    INSERT INTO public.organization_lifecycle (organization_id, status) VALUES (${tenant(name)}, 'closed');
    INSERT INTO public.recipients (id, organization_id, name, phone_number)
      SELECT ${id('public.recipients')}, 'Synthetic person ' || i, '+999' || i ${from('public.recipients')}
    INSERT INTO public.addresses (id, organization_id, raw_input, line1)
      SELECT ${id('public.addresses')}, 'Synthetic address ' || i, 'Line ' || i ${from('public.addresses')}
    INSERT INTO public.shipments (id, organization_id, special_instructions, metadata)
      SELECT ${id('public.shipments')}, 'Synthetic note ' || i, '{"weight": 2, "recipient_name": "Synthetic"}' ${from('public.shipments')}
    INSERT INTO public.location_pings (id, organization_id) SELECT ${id('public.location_pings')} ${from('public.location_pings')}`;
}

function script() {
  const names = ['retention_is_held_v1', 'tenant_exclusive_address_codes_v1', 'tenant_lead_copies_v1',
    'tenant_erasure_scopes_v1', 'tenant_erasure_steps_v1',
    'tenant_assert_erasure_unheld_v1', 'tenant_erase_batch_v1', 'jsonb_without_personal_data_v1', 'jsonb_without_samples_v1'];
  const definitions = latestDefinitions({
    ...Object.fromEntries(names.map(name => [name, functionPattern(name)])),
    retention_legal_holds: /CREATE TABLE IF NOT EXISTS public\.retention_legal_holds \([\s\S]*?\n\);/,
    erase_resume_step: /ALTER TABLE public\.organization_lifecycle\s+ADD COLUMN erase_resume_step[\s\S]*?UPDATE public\.organization_lifecycle[\s\S]*?;/,
    organization_lifecycle: /CREATE TABLE public\.organization_lifecycle \([\s\S]*?\n\);/,
  });
  if (!definitions.retention_legal_holds || !definitions.retention_is_held_v1) throw new Error('Missing retention migration');
  const steps = readSteps(definitions.tenant_erasure_steps_v1);
  const even = count => Object.fromEntries(loaded.map(table => [table, count]));
  const vacuum = `VACUUM ANALYZE ${loaded.join(', ')}, public.organization_lifecycle, bench.statements;`;
  const report = (key, value) => `SELECT '@' || jsonb_build_object('${key}', ${value})::text;`;
  const sample = (name, index) => `
    BEGIN;
    ${report(`${name}${index}`, `bench.erase(${tenant(name)}, 500)`)}
    ROLLBACK;
    ${vacuum}`;
  return { steps, sql: `
    SET client_min_messages = warning;
    CREATE SCHEMA auth; CREATE SCHEMA bench; CREATE SCHEMA vault; CREATE SCHEMA extensions;
    CREATE TABLE public.organizations (id uuid PRIMARY KEY);
    CREATE TABLE public.providers (id uuid PRIMARY KEY, organization_id uuid);
    CREATE TABLE public.baskets (id uuid PRIMARY KEY, organization_id uuid);
    CREATE TABLE public.branches (id uuid PRIMARY KEY, organization_id uuid);
    CREATE TABLE bench.statements (seq bigserial, table_name text, changed bigint);
    CREATE FUNCTION bench.count_rows() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO bench.statements (table_name, changed)
        SELECT TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, count(*) FROM changed;
      RETURN NULL;
    END $$;
    ${stubTables(steps)}
    CREATE FUNCTION vault.update_secret(uuid, text) RETURNS void LANGUAGE sql AS 'SELECT';
    -- The stored files and the owner of a run have their own coverage on the full schema.
    CREATE FUNCTION public.tenant_stored_files_v1(uuid, integer) RETURNS jsonb LANGUAGE sql AS 'SELECT NULL::jsonb';
    CREATE FUNCTION public.workflow_run_organization_v1(jsonb, uuid) RETURNS text LANGUAGE sql AS $$ SELECT $1 ->> 'organization_id' $$;
    CREATE FUNCTION public.resolve_workflow_context_org_id(jsonb, uuid) RETURNS uuid LANGUAGE sql AS $$ SELECT ($1 ->> 'organization_id')::uuid $$;
    CREATE TABLE public.task_types(id uuid PRIMARY KEY, organization_id uuid, key text);
    ${definitions.retention_legal_holds}
    ${definitions.organization_lifecycle}
    -- A previous release committed the first address page, then stopped.
    ${seed('upgrade', even(2))}
    UPDATE public.organization_lifecycle SET erase_step = 9, erase_after = (SELECT id FROM public.addresses ORDER BY id LIMIT 1);
    INSERT INTO public.address_code_registry (country_code, code_type, code_value) VALUES ('SA', 'sa_short_code', 'ZYXQ1099');
    UPDATE public.addresses SET country = 'SA', sa_short_code = 'ZYXQ1099' WHERE id = (SELECT erase_after FROM public.organization_lifecycle);
    UPDATE public.addresses SET sa_short_code = NULL, raw_input = 'Erased', line1 = NULL WHERE sa_short_code = 'ZYXQ1099';
    INSERT INTO public.bank_accounts (organization_id, is_active) VALUES (${tenant('upgrade')}, true);
    ${definitions.erase_resume_step}
    CREATE FUNCTION public.geocoding_normalize_candidate_code(text) RETURNS text LANGUAGE sql AS 'SELECT upper($1)';
    ${names.map(name => definitions[name]).join('\n')}

    -- With bench.tick set, each reading of the clock is one second later than the last, so the number of pages
    -- in a call does not depend on the speed of the machine. The function body stays as shipped.
    CREATE SEQUENCE bench.clock;
    CREATE FUNCTION public.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$
      SELECT CASE WHEN current_setting('bench.tick', true) = 'on' THEN to_timestamp(nextval('bench.clock')) ELSE pg_catalog.clock_timestamp() END $$;
    ALTER FUNCTION public.tenant_erase_batch_v1(uuid, integer) SET search_path TO public, extensions, pg_catalog, pg_temp;

    CREATE FUNCTION bench.erase(p_org uuid, p_batch integer) RETURNS jsonb LANGUAGE plpgsql AS $$
    DECLARE
      v_done boolean := FALSE; v_calls int := 0; v_start timestamptz; v_ms numeric; v_total numeric := 0; v_max numeric := 0;
      v_before bigint; v_now bigint; v_most bigint := 0;
    BEGIN
      TRUNCATE bench.statements;
      WHILE NOT v_done AND v_calls < 100 LOOP
        SELECT count(*) INTO v_before FROM bench.statements;
        v_start := pg_catalog.clock_timestamp();
        v_done := public.tenant_erase_batch_v1(p_org, p_batch);
        v_ms := extract(epoch FROM pg_catalog.clock_timestamp() - v_start) * 1000;
        SELECT count(*) INTO v_now FROM bench.statements;
        v_calls := v_calls + 1; v_total := v_total + v_ms;
        v_max := greatest(v_max, v_ms); v_most := greatest(v_most, v_now - v_before);
      END LOOP;
      RETURN jsonb_build_object('done', v_done, 'calls', v_calls, 'ms', round(v_total, 1), 'maxCallMs', round(v_max, 1),
        'maxStatementsPerCall', v_most, 'statements', (SELECT count(*) FROM bench.statements),
        'changed', (SELECT sum(changed) FROM bench.statements), 'maxRows', (SELECT max(changed) FROM bench.statements),
        'pages', (SELECT jsonb_object_agg(table_name, pages) FROM (
          SELECT table_name, jsonb_agg(changed ORDER BY seq) AS pages FROM bench.statements GROUP BY 1) p));
    END $$;

    DO $$ BEGIN
      PERFORM public.tenant_erase_batch_v1(${tenant('upgrade')}, 1);
      RAISE EXCEPTION 'lost ownership evidence was ignored';
    EXCEPTION WHEN SQLSTATE '55000' THEN
      IF SQLERRM <> 'tenant_address_reconciliation_required' THEN RAISE; END IF;
    END $$;
    ${report('stopped', `(SELECT erase_resume_step = 9 AND erase_resume_after = (SELECT id FROM public.addresses WHERE raw_input = 'Erased')
      AND (SELECT is_active FROM public.bank_accounts) AND EXISTS (SELECT FROM public.address_code_registry WHERE code_value = 'ZYXQ1099')
      FROM public.organization_lifecycle)`)}

    ${seed('acme', rows)}
    ${seed('other', rows)}
    ${vacuum}
    ${report('otherBefore', digest('other'))}
    SET bench.tick = 'on';
    BEGIN;
    ${report('paged', `bench.erase(${tenant('acme')}, ${batch})`)}
    ${report('personalLeft', personalRows('acme'))}
    ${report('straight', digest('acme'))}
    ROLLBACK;

    -- The same erasure, stopped halfway through the recipients, with one call lost before its commit.
    SELECT count(public.tenant_erase_batch_v1(${tenant('acme')}, ${batch})) FROM generate_series(1, 2);
    CREATE TEMP TABLE kept AS SELECT ${digest('acme')} AS rows, erase_step, erase_after FROM public.organization_lifecycle WHERE organization_id = ${tenant('acme')};
    BEGIN;
    SELECT public.tenant_erase_batch_v1(${tenant('acme')}, ${batch});
    ${report('lostCallWorked', `(SELECT rows <> ${digest('acme')} FROM kept)`)}
    ROLLBACK;
    ${report('lostCallKeptState', `(SELECT (k.rows, k.erase_step, k.erase_after) = (${digest('acme')}, l.erase_step, l.erase_after)
      FROM kept k, public.organization_lifecycle l WHERE l.organization_id = ${tenant('acme')})`)}
    ${report('recipientsLeft', `(SELECT count(*) FROM public.recipients WHERE organization_id = ${tenant('acme')} AND name <> 'Erased')`)}
    ${report('resumed', `bench.erase(${tenant('acme')}, ${batch})`)}
    ${report('interrupted', digest('acme'))}
    ${report('repeated', `bench.erase(${tenant('acme')}, ${batch})`)}
    ${report('afterRepeat', digest('acme'))}
    ${report('otherAfter', digest('other'))}

    SET bench.tick = 'off';
    ${seed('small', even(small))}
    ${seed('large', even(large))}
    ${vacuum}
    ${[1, 2, 3].map(index => sample('small', index) + sample('large', index)).join('')}
  ` };
}

function runOnPostgres(sql) {
  const config = mkdtempSync(path.join(tmpdir(), 'tenant-erase-docker-'));
  const name = `tenant-erase-${randomUUID()}`;
  const docker = (args, options = {}, timeout = 60_000) => {
    const result = spawnSync('docker', ['--host', 'unix:///var/run/docker.sock', ...args], {
      encoding: 'utf8', timeout, input: options.input, env: { ...process.env, ...options.env, DOCKER_CONFIG: config },
    });
    if (result.error) throw result.error;
    return result;
  };
  const must = (...args) => {
    const result = docker(...args);
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
    return result.stdout;
  };
  try {
    const image = ensureImage((args, env, timeout) => docker(args, { env }, timeout));
    must(['run', '-d', '--pull=never', '--name', name, '--network', 'none', '--tmpfs', '/var/lib/postgresql/data:size=256m',
      '--memory=512m', '--cpus=1', '--pids-limit=128', '-e', 'POSTGRES_INITDB_ARGS=--no-sync', '-e', 'POSTGRES_PASSWORD', image,
      'postgres', '-c', 'listen_addresses=', '-c', 'jit=off', '-c', 'autovacuum=off', '-c', 'fsync=off'], { env: { POSTGRES_PASSWORD: randomUUID() } });
    // The initialization server runs first. PID 1 becomes postgres when the final one starts.
    must(['exec', name, 'bash', '-c', 'until grep -qx postgres /proc/1/comm && pg_isready -q -U postgres; do sleep .1; done']);
    const output = must(['exec', '-i', name, 'psql', '-XqAt', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'], { input: sql });
    return Object.assign({}, ...output.split('\n').filter(line => line.startsWith('@')).map(line => JSON.parse(line.slice(1))));
  } finally {
    docker(['rm', '-fv', name]);
    rmSync(config, { recursive: true, force: true });
  }
}

describe('tenant erasure under bulk load', () => {
  let steps;
  let result;
  beforeAll(() => {
    const prepared = script();
    steps = prepared.steps;
    result = runOnPostgres(prepared.sql);
  });

  test('changes each table in pages of at most one batch, with one statement per page', () => {
    const { pages, ...paged } = result.paged;
    for (const [table, count] of Object.entries(rows)) {
      const full = Math.floor(count / batch);
      expect({ table, pages: pages[table] }).toEqual({ table, pages: [...Array(full).fill(batch), count % batch] });
    }
    // One closing page per step plus the full pages: the count follows the batches, never the rows.
    const statements = steps.length + Object.values(rows).reduce((sum, count) => sum + Math.floor(count / batch), 0);
    expect(paged).toMatchObject({
      done: true, statements, maxRows: batch, changed: Object.values(rows).reduce((sum, count) => sum + count, 0),
      // The virtual clock allows two pages in the three-second budget of a call.
      maxStatementsPerCall: 2, calls: Math.ceil(statements / 2),
    });
    expect(result.personalLeft).toBe(0);
  });

  test('stops before destroying evidence and retains the prior cursor for reconciliation', () => {
    expect(result.stopped).toBe(true);
  });

  test('continues after a lost call and ends in the same state as an uninterrupted run', () => {
    expect(result.recipientsLeft).toBe(rows['public.recipients'] - 2 * batch);
    expect(result).toMatchObject({ lostCallWorked: true, lostCallKeptState: true });
    expect(result.resumed.done).toBe(true);
    // The two committed calls of two pages each are not repeated.
    expect(result.resumed.statements).toBe(result.paged.statements - 4);
    expect(result.interrupted).toBe(result.straight);
  });

  test('writes nothing when it is repeated, and never touches another tenant', () => {
    expect(result.repeated).toMatchObject({ done: true, calls: 1, statements: 0 });
    expect(result.afterRepeat).toBe(result.interrupted);
    expect(result.otherAfter).toBe(result.otherBefore);
    expect(result.otherAfter).toMatch(/^[a-f0-9]{32}$/);
  });

  test('keeps throughput and call time within bounds as a tenant grows', () => {
    // The best of three runs leaves out pauses of a shared runner.
    const best = name => [1, 2, 3].map(index => result[`${name}${index}`]).sort((a, b) => a.ms - b.ms)[0];
    const measured = Object.fromEntries(['small', 'large'].map(name => {
      const { ms, changed, maxCallMs: callMs, statements, done } = best(name);
      return [name, { done, changed, statements, ms, callMs, rowsPerSecond: Math.round(changed / ms * 1000) }];
    }));
    if (process.env.BULK_PERFORMANCE_REPORT) process.stdout.write(`${JSON.stringify(measured)}\n`);
    expect(measured.small).toMatchObject({ done: true, changed: small * loaded.length, statements: steps.length + loaded.length });
    expect(measured.large).toMatchObject({ done: true, changed: large * loaded.length, statements: steps.length + loaded.length * large / 500 });
    expect(measured.large.rowsPerSecond).toBeGreaterThan(minRowsPerSecond);
    expect(measured.large.callMs).toBeLessThan(maxCallMs);
    // A larger tenant may not cost much more per row. Work that rescans the table for every row would.
    expect(measured.small.rowsPerSecond / measured.large.rowsPerSecond).toBeLessThan(maxCostGrowth);
  });
});
