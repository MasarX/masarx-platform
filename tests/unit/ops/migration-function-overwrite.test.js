const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync, spawnSync } = require('node:child_process');
const { functionDefinitions, preservesBody } = require('../../../scripts/ci-hosted/migration-functions.cjs');

const guardDir = 'scripts/ci-hosted';
const migrations = 'supabase/migrations';
const original = '20261201090000_original.sql';
const landed = '20261201100000_landed.sql';
const pending = '20261201110000_pending.sql';

const previousBody = "BEGIN\n  PERFORM 'start';\n  PERFORM 'stable';\n  RETURN 1;\nEND;";
const currentBody = previousBody.replace("  PERFORM 'stable';", "  PERFORM 'main''s check';\n  PERFORM 'stable';");
const staleBody = previousBody.replace('RETURN 1', 'RETURN 2');
const rebuiltBody = currentBody.replace('RETURN 1', 'RETURN 2');

function definition(body, name = 'public.fixture', delimiter = '$body$') {
  return `CREATE OR REPLACE FUNCTION ${name}(p_value integer DEFAULT 1)
    RETURNS integer LANGUAGE plpgsql AS ${delimiter}
  ${body}
  ${delimiter};\n`;
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeMigration(repo, file, sql) {
  fs.writeFileSync(path.join(repo, migrations, file), sql);
  git(repo, 'add', migrations);
  git(repo, 'commit', '-m', file);
}

function runGuard(sql, { rebase = false, event = 'pull_request', useTargetCode = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-overwrite-test-'));
  try {
    const remote = path.join(dir, 'remote');
    fs.mkdirSync(remote);
    git(remote, 'init', '--initial-branch=main');
    git(remote, 'config', 'user.name', 'Synthetic Test');
    git(remote, 'config', 'user.email', ['fixture', 'example.invalid'].join('@'));
    git(remote, 'config', 'uploadpack.allowFilter', 'true');
    fs.mkdirSync(path.join(remote, guardDir), { recursive: true });
    for (const file of ['base-guard.cjs', 'migrations.cjs', 'migration-functions.cjs', 'sql-lexer.cjs', 'target-policy.cjs']) {
      const source = path.resolve(__dirname, '../../..', guardDir, file);
      fs.copyFileSync(source, path.join(remote, guardDir, file));
    }
    git(remote, 'add', guardDir);
    fs.mkdirSync(path.join(remote, migrations), { recursive: true });
    writeMigration(remote, original, definition(previousBody));
    const fork = git(remote, 'rev-parse', 'HEAD');
    writeMigration(remote, landed, definition(currentBody));
    const base = git(remote, 'rev-parse', 'HEAD');
    git(remote, 'switch', '-c', 'candidate', rebase ? base : fork);
    writeMigration(remote, pending, sql);
    git(remote, 'switch', '-c', 'checked-merge', base);
    git(remote, 'merge', '--no-ff', 'candidate', '-m', 'Merge test candidate');

    const checkout = path.join(dir, 'checkout');
    git(dir, 'clone', '--no-tags', '--depth=2', '--branch', 'checked-merge', pathToFileURL(remote).href, checkout);
    expect(git(checkout, 'rev-parse', '--is-shallow-repository')).toBe('true');
    const args = [`${guardDir}/migrations.cjs`, base];
    if (useTargetCode) {
      // The trusted guard must load its parser from the target tree.
      fs.writeFileSync(path.join(checkout, guardDir, 'migration-functions.cjs'), 'throw new Error("candidate code loaded");');
      args.splice(0, 1, `${guardDir}/base-guard.cjs`, 'migrations.cjs');
    }
    const result = spawnSync(process.execPath, args, {
      cwd: checkout,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_EVENT_NAME: event },
    });
    if (result.error) throw result.error;
    return result;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the target guard rejects a stale function replacement from a depth-two PR merge checkout', () => {
  const result = runGuard(definition(staleBody, '"public"."fixture"', '$$'), { useTargetCode: true });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`${migrations}/${pending}: public.fixture(int4)`);
  expect(result.stderr).toContain(`updated on the target by ${landed}`);
  expect(result.stderr).toContain(`-- reconcile-function: ${landed}`);
});

test.each([
  ['integer', 'SELECT 1; END IMMUTABLE;'],
  ['void', 'END;'],
  ['void', 'END IMMUTABLE;'],
])('rejects a stale replacement after a helper returning %s with BEGIN ATOMIC %s', (type, body) => {
  const helper = `CREATE FUNCTION public.helper() RETURNS ${type} LANGUAGE sql BEGIN ATOMIC ${body}`;
  const result = runGuard(`${helper}\n${definition(staleBody)}`, { useTargetCode: true });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`${migrations}/${pending}: public.fixture(int4)`);
  expect(result.stderr).toContain(`updated on the target by ${landed}`);
});

test.each([
  ['a rebuilt definition with an independent edit', definition(rebuiltBody, 'fixture', '$$')],
  ['a rebuilt definition with an adjacent addition', definition(currentBody.replace("  PERFORM 'stable';", "  PERFORM 'extra';\n  PERFORM 'stable';"))],
  ['a reviewed directive naming the current target migration', `-- reconcile-function: ${landed}\n${definition(staleBody)}`],
  ['a different function', definition(staleBody, 'public.other_fixture')],
  ['an overload', definition(staleBody).replace('integer DEFAULT 1', 'text DEFAULT NULL')],
  ['function declarations in comments and string literals', `
    /* ${definition(staleBody)} */
    -- ${definition(staleBody).replaceAll('\n', ' ')}
    SELECT $text$${definition(staleBody)}$text$;
    SELECT '${definition(staleBody).replaceAll("'", "''")}';
    DO $block$ BEGIN RAISE NOTICE 'synthetic'; END; $block$;
  `],
])('passes a depth-two PR merge with %s', (_, sql) => {
  const result = runGuard(sql);
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
});

test.each([
  ['a directive naming an older migration', `-- reconcile-function: ${original}\n${definition(staleBody)}`],
  ['a directive inside the body', definition(`-- reconcile-function: ${landed}\n${staleBody}`)],
  ['a directive scoped to another function', `-- reconcile-function: ${landed}\n${definition(staleBody, 'public.other_fixture')}${definition(staleBody)}`],
  ['a directive inside a block comment', `/*\n-- reconcile-function: ${landed}\n*/\n${definition(staleBody)}`],
])('rejects an overwrite with %s', (_, sql) => {
  const result = runGuard(sql);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Migration function overwrite check failed');
});

test.each([
  ['the current target is in PR history', { rebase: true }],
  ['the event is a merge group', { event: 'merge_group' }],
])('passes when %s', (_, options) => {
  const result = runGuard(definition(staleBody), options);
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
});

test('parses SQL function identities, modes, nested defaults and quoted names across lines', () => {
  const sql = `
    CREATE /* outer /* nested */ comment */ OR REPLACE
      FUNCTION "Fixture.Schema"."Mixed""Name"(
        IN "Param" pg_catalog.int4 DEFAULT length('a,b'), OUT ignored text,
        amount INOUT numeric(10, 2) = round(1.23, 2),
        IN tags text[] DEFAULT ARRAY['a,b', 'c'],
        VARIADIC labels "types"."Label" ARRAY
      ) LANGUAGE sql AS $source$ SELECT $inner$; -- literal /* text */$inner$; $source$;
    CREATE FUNCTION fixture(DOUBLE PRECISION, timestamp(2) with time zone, "char")
      RETURNS text LANGUAGE sql AS 'SELECT ''literal; text'';';
  `;
  const functions = functionDefinitions(sql);
  expect(functions.map(entry => entry.signature)).toEqual([
    '"Fixture.Schema"."Mixed""Name"(int4, numeric, text[], types."Label"[])',
    'public.fixture(float8, timestamptz, char)',
  ]);
  expect(functions[0].body).toHaveLength(1);
  expect(functions[1].body).toHaveLength(1);
  expect(functions[0].body[0]).toContain('; -- literal /* text */');
  expect(functions[1].body[0]).toContain('literal; text');
});

test('extracts inline SQL bodies without absorbing the next declaration', () => {
  const functions = functionDefinitions(`
    CREATE FUNCTION fixture() RETURNS integer LANGUAGE sql BEGIN ATOMIC
      SELECT 1;
      SELECT 2;
    END;
    CREATE FUNCTION fixture(text) RETURNS integer LANGUAGE sql RETURN 3;
  `);
  expect(functions.map(entry => entry.signature)).toEqual(['public.fixture()', 'public.fixture(text)']);
  expect(functions.map(entry => entry.body.length)).toEqual([2, 1]);
});

test('keeps nested SQL blocks and CASE expressions inside the enclosing function', () => {
  const functions = functionDefinitions(`
    CREATE FUNCTION public.outer_fixture() RETURNS integer LANGUAGE sql BEGIN ATOMIC
      CREATE PROCEDURE public.empty_fixture() LANGUAGE sql BEGIN ATOMIC END;
      CREATE FUNCTION public.inner_fixture() RETURNS integer LANGUAGE sql BEGIN ATOMIC
        SELECT CASE WHEN true THEN CASE WHEN false THEN 1 ELSE 2 END ELSE 3 END;
      END;
      CREATE FUNCTION public.quoted_fixture() RETURNS integer LANGUAGE plpgsql
        AS $$ BEGIN RETURN 1; END; $$;
      SELECT begin atomic FROM (VALUES (4)) AS alias(begin);
    END;
    CREATE FUNCTION public.next_fixture() RETURNS integer LANGUAGE sql RETURN 5;
  `);
  expect(functions.map(entry => entry.signature)).toEqual(['public.outer_fixture()', 'public.next_fixture()']);
  expect(functions.map(entry => entry.body.length)).toEqual([5, 1]);
});

test('a rebuilt body must also preserve target deletions and the order of target edits', () => {
  const body = sql => functionDefinitions(definition(sql))[0].body;
  const previous = body('BEGIN PERFORM 1; PERFORM 2; PERFORM 3; RETURN 1; END;');
  const removed = body('BEGIN PERFORM 1; PERFORM 3; RETURN 1; END;');
  const reordered = body('BEGIN PERFORM 2; PERFORM 1; PERFORM 3; RETURN 1; END;');
  const stale = body('BEGIN PERFORM 1; PERFORM 2; PERFORM 3; RETURN 2; END;');
  expect(preservesBody(previous, removed, stale)).toBe(false);
  expect(preservesBody(previous, reordered, stale)).toBe(false);
  expect(preservesBody(previous, removed, body('BEGIN PERFORM 1; PERFORM 3; RETURN 2; END;'))).toBe(true);
});
