const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');
const { evaluate, summarize } = require('../../../scripts/deploy/apply-guard.cjs');
const { inspectPendingMigrations, pendingRisks, sqlRisk } = require('../../../scripts/deploy/check-pending-migrations.cjs');
const { MAX_SQL_NESTING_DEPTH } = require('../../../scripts/ops/ci/migration-routines');

const root = resolve(__dirname, '../../..');
const source = path => readFileSync(join(root, path), 'utf8');
const workflow = name => parse(source(`.github/workflows/${name}.yml`));

test.each([
  'DROP TABLE IF EXISTS fixture;',
  'ALTER TABLE fixture DROP COLUMN value;',
  'TRUNCATE TABLE fixture;',
  'DELETE FROM fixture;',
  'DELETE FROM fixture USING (SELECT id FROM another WHERE id = 1) AS sample;',
  'WITH removed AS (DELETE FROM fixture WHERE (TRUE) RETURNING id) SELECT id FROM removed;',
  'DELETE FROM fixture WHERE id = 1 OR (1 = 1);',
  'ALTER TABLE fixture ADD COLUMN flag boolean, RENAME COLUMN value TO new_value;',
  'ALTER TABLE fixture ALTER COLUMN value SET DATA TYPE varchar(8);',
  'ALTER TABLE fixture ALTER COLUMN value SET NOT NULL;',
  'ALTER TYPE fixture ALTER ATTRIBUTE value TYPE varchar(8);',
  'ALTER DOMAIN fixture SET NOT NULL;',
  'ALTER TABLE fixture ADD CONSTRAINT fixture_check CHECK (id > 0);',
  'ALTER TABLE fixture ADD CHECK (id > 0);',
  'ALTER TABLE fixture ADD COLUMN value text NOT NULL;',
  'ALTER TABLE fixture ADD IF NOT EXISTS value text CHECK (value <> \'default\') NOT NULL;',
  'ALTER TABLE fixture ADD COLUMN value uuid PRIMARY KEY;',
  'ALTER TABLE fixture DISABLE ROW LEVEL SECURITY;',
  'ALTER TABLE fixture NO FORCE ROW LEVEL SECURITY;',
  'ALTER TABLE fixture DETACH PARTITION fixture_old;',
  'ALTER TABLE fixture SET SCHEMA archive;',
  'ALTER TABLE fixture RENAME TO new_fixture;',
  'DO $$ BEGIN IF true THEN TRUNCATE TABLE fixture; END IF; END $$;',
  "DO $$ BEGIN EXECUTE format('DROP TABLE %I', 'fixture'); END $$;",
])('holds destructive fixture SQL %s', sql => {
  expect(sqlRisk(sql)).not.toBe('');
});

test.each([
  'CREATE TABLE fixture (id bigint); ALTER TABLE fixture ADD COLUMN value text;',
  'ALTER TABLE fixture ALTER COLUMN value DROP NOT NULL;',
  "ALTER TABLE fixture ADD COLUMN value text NOT NULL DEFAULT '';",
  'ALTER TABLE fixture ADD COLUMN value bigint GENERATED ALWAYS AS IDENTITY NOT NULL;',
  'ALTER TABLE fixture ADD COLUMN value bigserial NOT NULL;',
  'ALTER TABLE fixture ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;',
  'DELETE FROM fixture WHERE (id = 1);',
  'WITH removed AS (DELETE FROM fixture WHERE id = 1 RETURNING id) SELECT id FROM removed;',
  'DELETE FROM fixture WHERE EXISTS (SELECT 1 FROM other WHERE other.id = fixture.id);',
  'DELETE FROM fixture WHERE fixture.id = 1 AND (fixture.active OR true);',
  'CREATE TABLE fixture (id bigint REFERENCES other ON DELETE CASCADE);',
  '-- TRUNCATE TABLE fixture;\nSELECT \'DROP TABLE fixture;\' AS "rename";',
  'CREATE FUNCTION clean_fixture() RETURNS void LANGUAGE sql AS $$ DELETE FROM fixture; $$;',
])('permits additive, scoped or inert fixture SQL %s', sql => {
  expect(sqlRisk(sql)).toBe('');
});

test.each([
  ['inline column check', 'ALTER TABLE fixture ADD COLUMN c int DEFAULT 1 CHECK (c > 0);'],
  ['named check', 'ALTER TABLE fixture ADD COLUMN c int DEFAULT 1, ADD CONSTRAINT positive CHECK (c > 0);'],
  ['unnamed check', 'ALTER TABLE fixture ADD c int DEFAULT 1, ADD CHECK (c > 0);'],
  ['check before the column', 'ALTER TABLE fixture ADD CHECK (c > 0), ADD COLUMN c int DEFAULT 1;'],
  ['check options', 'ALTER TABLE fixture ADD c int DEFAULT 1, ADD CHECK (c > 0) NO INHERIT NOT VALID;'],
  ['qualified table and exact quoted names', 'ALTER TABLE IF EXISTS ONLY "Data"."Fixture" ' +
    'ADD COLUMN "New""Value" text DEFAULT \'\', ADD CONSTRAINT "Length Check" CHECK (length("New""Value") < 8);'],
  ['folded name matches quoted lowercase', 'ALTER TABLE fixture ADD COLUMN Count_Value int, ADD CHECK ("count_value" > 0);'],
  ['two unconditional columns', 'ALTER TABLE fixture ADD COLUMN low int DEFAULT 1, ' +
    'ADD COLUMN high int DEFAULT 2, ADD CHECK (high > low);'],
  ['bitwise AND before a quoted column', 'ALTER TABLE fixture ADD COLUMN u int DEFAULT 1, ' +
    'ADD COLUMN "mask" int DEFAULT 1, ADD CHECK ((u & "mask") > 0);'],
  ['a generated column unused by the check', 'ALTER TABLE fixture ' +
    'ADD g int GENERATED ALWAYS AS (existing_col + 1) STORED, ADD c int DEFAULT 1, ADD CHECK (c > 0);'],
  ['a conditional column unused by the check', 'ALTER TABLE fixture ADD COLUMN IF NOT EXISTS old int, ' +
    'ADD COLUMN c int DEFAULT 1, ADD CHECK (c > 0);'],
  ['cast, IN, and array comparison', "ALTER TABLE fixture ADD c text DEFAULT '1', " +
    "ADD CHECK (c::text IN ('1', '2') AND CAST(c AS integer) = ANY (ARRAY[1, 2]));"],
  ['multitoken types and numeric literals', 'ALTER TABLE fixture ADD c real DEFAULT 1, ' +
    'ADD CHECK (c::double precision >= .1 AND CAST(c AS numeric(8, 2)) <= 1e+2);'],
  ['array default with commas and a subscript', "ALTER TABLE fixture ADD c text[] DEFAULT ARRAY['a', 'b'], " +
    "ADD CHECK (c[1] = (ARRAY['a', 'b']::text[])[1]);"],
  ['case and nested calls', "ALTER TABLE fixture ADD c text, ADD CHECK (CASE WHEN c IS NULL THEN TRUE " +
    "ELSE coalesce(lower(btrim(c)), 'a') IS DISTINCT FROM 'b' END);"],
  ['string syntax and collation', 'ALTER TABLE fixture ADD c text, ADD CHECK (' +
    'position($tag$old.column, SELECT (x)$tag$ IN c) >= 0 AND ' +
    'substring(trim(BOTH \' \' FROM c) FROM 1 FOR 2) COLLATE "C" NOT ILIKE \'x!_%\' ESCAPE \'!\');'],
  ['date parts and time zone syntax', "ALTER TABLE fixture ADD c timestamp, ADD CHECK (" +
    "EXTRACT(hour FROM c AT TIME ZONE 'UTC') BETWEEN 0 AND 23);"],
  ['multiple checks on one new column', 'ALTER TABLE fixture ADD c int, ADD CHECK (c >= 0), ADD CHECK (c < 10);'],
])('permits a check on new columns with %s', (_name, sql) => {
  expect(sqlRisk(sql)).toBe('');
});

test('permits the settings read capability migration without an approval', () => {
  expect(sqlRisk(source('supabase/migrations/20261204054710_console_settings_read_v1.sql'))).toBe('');
});

test.each([
  ['only an existing column', 'ALTER TABLE fixture ADD CONSTRAINT positive CHECK (existing_col > 0);'],
  ['mixed new and existing columns', 'ALTER TABLE fixture ADD c int DEFAULT 0, ADD CHECK (c > existing_col);'],
  ['an existing column inside a call', 'ALTER TABLE fixture ADD c int DEFAULT 0, ' +
    'ADD CHECK (coalesce(c, abs(existing_col)) > 0);'],
  ['an existing column inside an array', 'ALTER TABLE fixture ADD c int DEFAULT 0, ' +
    'ADD CHECK (c = ANY (ARRAY[0, existing_col]));'],
  ['an existing column with a type name', 'ALTER TABLE fixture ADD c text, ADD CHECK (c > text);'],
  ['an existing column with a syntax keyword name', 'ALTER TABLE fixture ADD c int, ADD CHECK (c > time);'],
  ['an existing column concealed by a cast', 'ALTER TABLE fixture ADD c int, ' +
    'ADD CHECK (c > CAST(existing_col AS integer));'],
  ['a case-sensitive mismatch', 'ALTER TABLE fixture ADD "C" int, ADD CHECK (C > 0);'],
  ['a qualified column', 'ALTER TABLE fixture ADD c int, ADD CHECK (fixture.c > 0);'],
  ['a schema-qualified column', 'ALTER TABLE fixture ADD c int, ADD CHECK (public.fixture.c > 0);'],
  ['a qualified function call', 'ALTER TABLE fixture ADD c text, ADD CHECK (pg_catalog.lower(c) <> \'\');'],
  ['a zero-argument call', 'ALTER TABLE fixture ADD c int, ADD CHECK (c > other_fn());'],
  ['a conditional column', 'ALTER TABLE fixture ADD COLUMN IF NOT EXISTS c int DEFAULT 0, ADD CHECK (c >= 0);'],
  ['a conditional column without COLUMN', 'ALTER TABLE fixture ADD IF NOT EXISTS c int, ADD CHECK (c >= 0);'],
  ['a name added both conditionally and unconditionally', 'ALTER TABLE fixture ADD IF NOT EXISTS c int, ' +
    'ADD COLUMN c int, ADD CHECK (c >= 0);'],
  ['a constant check', 'ALTER TABLE fixture ADD c int DEFAULT 0, ADD CHECK (false);'],
  ['a column name used only as a function name', 'ALTER TABLE fixture ADD c int, ADD CHECK (c(1) > 0);'],
  ['a column name used only as a cast type', 'ALTER TABLE fixture ADD c int, ADD CHECK (1::c > 0);'],
  ['a SELECT subquery', 'ALTER TABLE fixture ADD c int, ADD CHECK (c > (SELECT 0));'],
  ['a TABLE subquery', 'ALTER TABLE fixture ADD c int, ADD CHECK (c > (TABLE other));'],
  ['a VALUES subquery', 'ALTER TABLE fixture ADD c int, ADD CHECK (c > (VALUES (0)));'],
  ['a DO token in call position', 'ALTER TABLE fixture ADD c int, ADD CHECK (do(c));'],
  ['an unknown symbol', 'ALTER TABLE fixture ADD c int, ADD CHECK (c > {0});'],
  ['an unclosed check', 'ALTER TABLE fixture ADD c int, ADD CHECK (c > (0);'],
  ['an extra closing parenthesis', 'ALTER TABLE fixture ADD c int, ADD CHECK (c > 0));'],
  ['an unexpected constraint suffix', 'ALTER TABLE fixture ADD c int, ADD CHECK (c > 0) DEFERRABLE;'],
  ['an unfinished expression', 'ALTER TABLE fixture ADD c int, ADD CHECK (c >);'],
  ['a second check on an existing column', 'ALTER TABLE fixture ADD c int, ADD CHECK (c >= 0), ADD CHECK (old >= 0);'],
  ['a unique constraint', 'ALTER TABLE fixture ADD c int, ADD CONSTRAINT c_unique UNIQUE (c);'],
  ['a foreign key', 'ALTER TABLE fixture ADD c int, ADD FOREIGN KEY (c) REFERENCES other (id);'],
  ['a primary key', 'ALTER TABLE fixture ADD c int, ADD CONSTRAINT c_primary PRIMARY KEY (c);'],
  ['an exclusion constraint', 'ALTER TABLE fixture ADD c int, ADD EXCLUDE USING gist (c WITH =);'],
  ['a drop in the same statement', 'ALTER TABLE fixture ADD c int, ADD CHECK (c >= 0), DROP COLUMN old;'],
  ['a type change in the same statement', 'ALTER TABLE fixture ADD c int, ADD CHECK (c >= 0), ALTER COLUMN old TYPE text;'],
  ['a new NOT NULL constraint on an existing column', 'ALTER TABLE fixture ADD c int, ADD CHECK (c >= 0), ' +
    'ALTER COLUMN old SET NOT NULL;'],
  ['a domain check', 'ALTER DOMAIN fixture ADD CONSTRAINT positive CHECK (VALUE > 0);'],
  ['a check in a later statement', 'ALTER TABLE fixture ADD c int; ALTER TABLE fixture ADD CHECK (c > 0);'],
])('holds a table check or other constraint with %s', (_name, sql) => {
  expect(sqlRisk(sql)).toBe('destructive schema change');
});

test.each([
  ['a Unicode-escaped identifier', String.raw`ALTER TABLE t ADD COLUMN u INT DEFAULT 1,
    ADD COLUMN "\0078" INT DEFAULT 1, ADD CONSTRAINT x CHECK (u&"\0078" > 0);`],
  ['a Unicode-escaped string', "ALTER TABLE t ADD COLUMN u INT DEFAULT 1, ADD CONSTRAINT x CHECK (u&'a' = 'b');"],
  ['a Unicode string with an explicit escape character', "ALTER TABLE t ADD COLUMN u INT DEFAULT 1, " +
    "ADD CONSTRAINT x CHECK (U&'!0061' UESCAPE '!' = 'b');"],
  ['an escape string', "ALTER TABLE t ADD COLUMN e INT DEFAULT 1, ADD CONSTRAINT x CHECK (e'a' = 'b');"],
  ['a binary bit string', "ALTER TABLE t ADD COLUMN b INT DEFAULT 1, ADD CONSTRAINT x CHECK (b'1' = '0');"],
  ['a hexadecimal bit string', "ALTER TABLE t ADD COLUMN x INT DEFAULT 1, ADD CONSTRAINT x CHECK (x'ff' = '00');"],
  ['a national character string', "ALTER TABLE t ADD COLUMN n INT DEFAULT 1, ADD CONSTRAINT x CHECK (n'a' = 'b');"],
  ['a stored generated column', 'ALTER TABLE t ADD COLUMN c INT GENERATED ALWAYS AS (existing_col + 1) STORED, ' +
    'ADD CONSTRAINT x CHECK (c > 0);'],
  ['a virtual generated column', 'ALTER TABLE t ADD COLUMN c INT GENERATED ALWAYS AS (existing_col + 1) VIRTUAL, ' +
    'ADD CONSTRAINT x CHECK (c > 0);'],
  ['an always-generated identity column', 'ALTER TABLE t ADD COLUMN c INT GENERATED ALWAYS AS IDENTITY, ' +
    'ADD CONSTRAINT x CHECK (c > 0);'],
  ['a by-default identity column', 'ALTER TABLE t ADD COLUMN c INT GENERATED BY DEFAULT AS IDENTITY, ' +
    'ADD CONSTRAINT x CHECK (c > 0);'],
])('holds a table check with %s', (_name, sql) => {
  expect(sqlRisk(sql)).toBe('destructive schema change');
});

const computedHelper = `CREATE FUNCTION pg_temp.run_fixture(command text) RETURNS int
LANGUAGE plpgsql AS $$ BEGIN EXECUTE command; RETURN 1; END; $$;`;

test.each([
  ['SELECT', "SELECT pg_temp.run_fixture('SELECT 1');"],
  ['PERFORM in DO', "DO $$ BEGIN PERFORM pg_temp.run_fixture('SELECT 1'); END; $$;"],
  ['WITH', "WITH x AS (SELECT pg_temp.run_fixture('SELECT 1')) SELECT * FROM x;"],
  ['INSERT SELECT', "INSERT INTO fixture SELECT pg_temp.run_fixture('SELECT 1');"],
  ['catalog argument', "SELECT pg_temp.run_fixture(pg_get_functiondef('public.example()'::regprocedure));"],
  ['transitive call', `CREATE FUNCTION pg_temp.forward_fixture() RETURNS int LANGUAGE sql
    AS $$ SELECT pg_temp.run_fixture('SELECT 1'); $$;
    SELECT pg_temp.forward_fixture();`],
])('holds computed execution in a same-file helper reached through %s', (_name, invocation) => {
  expect(sqlRisk(`${computedHelper}\n${invocation}`)).toContain('dynamic SQL could not be screened');
});

describe.each([
  ['declared directly', computedHelper],
  ['declared by dollar-quoted EXECUTE', 'EXECUTE $ddl$' + computedHelper + '$ddl$;'],
  ['declared by single-quoted EXECUTE', "EXECUTE '" + computedHelper.replaceAll("'", "''") + "';"],
  ['declared by EXECUTE format with a schema placeholder',
    `EXECUTE format($ddl$${computedHelper.replace('pg_temp.', '%I.')}$ddl$, 'pg_temp');`],
  ['declared by EXECUTE format with a routine name placeholder',
    `EXECUTE format($ddl$${computedHelper.replace('run_fixture', '%I')}$ddl$, 'run_fixture');`],
  ['declared by EXECUTE format without placeholders', `EXECUTE format($ddl$${computedHelper}$ddl$);`],
])('helper %s inside DO', (_shape, definition) => {
  test.each([
    ['called inside the block', "PERFORM pg_temp.run_fixture('SELECT 1');", '',
      'same-file routine: dynamic SQL could not be screened'],
    ['called after the block', '', "SELECT pg_temp.run_fixture('SELECT 1');",
      'same-file routine: dynamic SQL could not be screened'],
    ['left uncalled', '', '', ''],
  ])('%s', (_timing, inside, after, risk) => {
    const sql = `DO $block$
      BEGIN
        IF true THEN ${definition} END IF;
        ${inside}
      END $block$;
      ${after}`;
    expect(sqlRisk(sql)).toBe(risk);
  });
});

test('holds a called helper created inside another routine', () => {
  const sql = `CREATE FUNCTION pg_temp.make_fixture() RETURNS void LANGUAGE plpgsql AS $outer$
    BEGIN
      ${computedHelper}
    END; $outer$;
    SELECT pg_temp.make_fixture();
    SELECT pg_temp.run_fixture('SELECT 1');`;
  expect(sqlRisk(sql)).toBe('same-file routine: dynamic SQL could not be screened');
});

test('follows calls from a rendered routine body through a schema placeholder', () => {
  const sql = `${computedHelper}
    DO $block$ BEGIN
      EXECUTE format($ddl$CREATE FUNCTION pg_temp.forward_fixture() RETURNS int
        LANGUAGE sql AS $$ SELECT %I.run_fixture('SELECT 1'); $$;$ddl$, 'pg_temp');
    END $block$;
    SELECT pg_temp.forward_fixture();`;
  expect(sqlRisk(sql)).toBe('same-file routine: dynamic SQL could not be screened');
});

test('holds migrations that exceed the routine collection depth limit', () => {
  let sql = 'PERFORM 1;';
  const wrap = (depth, body) => `CREATE FUNCTION pg_temp.fixture_${depth}() RETURNS void
    LANGUAGE plpgsql AS $body_${depth}$ BEGIN ${body} END; $body_${depth}$;`;
  for (let depth = 1; depth <= MAX_SQL_NESTING_DEPTH; depth += 1) sql = wrap(depth, sql);
  expect(sqlRisk(sql)).toBe('');
  expect(sqlRisk(wrap(MAX_SQL_NESTING_DEPTH + 1, sql))).toContain('SQL routine collection exceeded the nesting limit');
});

test('holds computed execution in a procedure reached through CALL', () => {
  const procedure = `CREATE PROCEDURE pg_temp.run_fixture(command text)
    LANGUAGE plpgsql AS $$ BEGIN EXECUTE command; END; $$;`;
  expect(sqlRisk(`${procedure}\nCALL pg_temp.run_fixture('SELECT 1');`))
    .toContain('dynamic SQL could not be screened');
});

test('holds destructive SQL in a called helper', () => {
  const procedure = `CREATE PROCEDURE pg_temp.clear_fixture() LANGUAGE sql
    BEGIN ATOMIC TRUNCATE TABLE fixture; END;`;
  expect(sqlRisk(`${procedure}\nCALL pg_temp.clear_fixture();`)).toContain('destructive schema change');
});

test('holds a called helper whose body cannot be screened', () => {
  const sql = `CREATE FUNCTION pg_temp.foreign_fixture(integer) RETURNS integer
    LANGUAGE internal AS 'int4abs'; SELECT pg_temp.foreign_fixture(1);`;
  expect(sqlRisk(sql)).toContain('SQL routine body could not be screened');
});

test('permits an uncalled helper and a called helper with static safe SQL', () => {
  const sql = `${computedHelper}
    GRANT EXECUTE ON FUNCTION pg_temp.run_fixture(text) TO fixture_reader;
    CREATE FUNCTION pg_temp.read_fixture() RETURNS int LANGUAGE sql RETURN 1;
    CREATE FUNCTION pg_temp.static_fixture() RETURNS void LANGUAGE plpgsql
      AS $$ BEGIN EXECUTE 'SELECT 1'; END; $$;
    SELECT pg_temp.read_fixture(), pg_temp.static_fixture();`;
  expect(sqlRisk(sql)).toBe('');
});

test('distinguishes a grant signature from a helper call in the same DO block', () => {
  const guard = "EXISTS (SELECT FROM pg_roles WHERE rolname = 'fixture_reader')";
  const sql = `${computedHelper}
    DO $$ BEGIN
      IF ${guard} THEN
        GRANT EXECUTE ON FUNCTION pg_temp.run_fixture(text) TO fixture_reader;
      END IF;
    END $$;`;
  expect(sqlRisk(sql)).toBe('');
  expect(sqlRisk(sql.replace(guard, "pg_temp.run_fixture('SELECT 1') > 0")))
    .toContain('dynamic SQL could not be screened');
});

test('holds RETURN QUERY EXECUTE in a called helper when the query is computed', () => {
  const sql = `CREATE FUNCTION pg_temp.read_fixture(command text) RETURNS SETOF int
    LANGUAGE plpgsql AS $$ BEGIN RETURN QUERY EXECUTE command; END; $$;
    SELECT pg_temp.read_fixture('SELECT 1');`;
  expect(sqlRisk(sql)).toContain('dynamic SQL could not be screened');
});

test('releases a called helper only for an approval of the migration bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pending-helper-'));
  const file = '20260101000100_pending.sql';
  const sql = `${computedHelper}\nSELECT pg_temp.run_fixture('SELECT 1');\n`;
  const screen = approvals => pendingRisks(dir, '20260101000000', approvals);
  try {
    writeFileSync(join(dir, file), sql);
    expect(screen([])).toEqual([expect.stringContaining(`${file} (same-file routine:`)]);
    expect(screen([{
      file, sha256: createHash('sha256').update(sql).digest('hex'), issue: 1,
      actor: 'fixture-bot', approvedAt: '2026-01-01T00:00:00Z', reason: 'Fixture helper',
    }])).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('screens the full migration inventory for newly required helper approvals', () => {
  const approvalFile = 'config/deploy/destructive-migrations.json';
  const approvals = JSON.parse(source(approvalFile));
  const risks = pendingRisks(join(root, 'supabase/migrations'), '0000000000', approvals);
  // Earlier holds keep their existing scope. Every newly held file needs a hash-bound row.
  expect(risks.filter(risk => risk.includes(' (same-file routine:') ||
    !risk.endsWith(`; no approval row in ${approvalFile})`))).toEqual([]);
});

test('reads only migrations newer than the linked applied revision', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pending-migrations-'));
  try {
    const files = [
      ['202601010000_old.sql', 'DROP TABLE fixture;'],
      ['20260101000100_applied.sql', 'TRUNCATE fixture;'],
      ['20260101000200_additive.sql', 'ALTER TABLE fixture ADD COLUMN enabled boolean;'],
      ['20260101000300_pending.sql', 'DELETE FROM fixture;'],
    ];
    for (const [file, sql] of files) writeFileSync(join(dir, file), sql);
    expect(pendingRisks(dir, '20260101000100', [])).toEqual([
      expect.stringContaining('20260101000300_pending.sql (unscoped delete; no approval row'),
    ]);
    expect(pendingRisks(dir, '20260101000300', [])).toEqual([]);
    expect(() => pendingRisks(dir, '0', [])).toThrow('Invalid applied migration revision');
    expect(() => pendingRisks(dir, '', [])).toThrow('Invalid applied migration revision');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('releases a pending DROP IF EXISTS only for a valid approval of its current bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pending-approval-'));
  const file = '20260101000100_pending.sql';
  const path = join(dir, file);
  const sql = 'DROP TABLE IF EXISTS fixture;\n';
  const approval = {
    file, sha256: createHash('sha256').update(sql).digest('hex'),
    issue: 1, actor: 'fixture-bot', approvedAt: '2026-01-01T00:00:00Z', reason: 'Fixture retirement',
  };
  const screen = approvals => pendingRisks(dir, '20260101000000', approvals);
  try {
    writeFileSync(path, sql);
    expect(screen([])).toEqual([expect.stringContaining(`${file} (destructive schema change; no approval row`)]);
    expect(screen([approval])).toEqual([]);
    expect(screen([{ ...approval, file: '20260101000100_other.sql' }])).toEqual([
      expect.stringContaining(`${file} (destructive schema change; no approval row`),
    ]);
    writeFileSync(path, sql + '-- changed bytes\n');
    expect(screen([approval])).toEqual([expect.stringContaining(`${file} (destructive schema change; SHA-256 mismatch for approval row 1`)]);
    expect(screen([{ ...approval, approvedAt: '2026-01-01T03:00:00+03:00' }])).toEqual([
      expect.stringContaining(`${file}: approval row 1 (approvedAt) is invalid`),
    ]);
    expect(screen([approval, approval])).toEqual([expect.stringContaining(`${file}: duplicate approval rows 1 and 2`)]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('only pending migrations that read the executor receipt enable the preflight', () => {
  const dir = mkdtempSync(join(tmpdir(), 'receipt-guard-'));
  try {
    writeFileSync(join(dir, '20260101000100_guarded.sql'),
      "SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';");
    writeFileSync(join(dir, '20260101000200_unrelated.sql'), 'SELECT 1;');
    expect(inspectPendingMigrations(dir, '20260101000000', [])).toEqual({ risks: [], receiptGuardPending: true });
    expect(inspectPendingMigrations(dir, '20260101000100', [])).toEqual({ risks: [], receiptGuardPending: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const poolerHost = ['aws-0-fixture', 'pooler', 'supabase', 'com'].join('.');
const plannerMigration = 'supabase/migrations/20260101000100_executor_partition_write_plan_v1.sql';
const validPlannerSql = 'SELECT 1;\n';
const malformedPlannerSql = 'SELECT );\n';
const preapplyError = '::error::Database pre-apply could not verify the linked target or prepare the pending migration.\n';
const preapplySummary = '\nDatabase apply held: could not verify the linked target, screen the pending revisions or run pre-apply.\n';

function runExecutorPlan({
  mode, environment = 'dev', state = 'fresh', psqlMajor = 16, probeStatus = 0,
  host = poolerHost, migration = validPlannerSql, hasPassword = true,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'preapply-probe-'));
  try {
    const summary = join(dir, 'summary');
    const version = join(dir, 'version');
    const probe = join(dir, 'probe');
    const poolerHelper = 'scripts/utils/supabase-pooler.js';
    const caFile = 'config/certs/supabase-prod-ca-2021.crt';
    for (const path of ['bin', 'config/ci', 'config/certs', 'scripts/utils', 'supabase/.temp', 'supabase/migrations']) {
      mkdirSync(join(dir, path), { recursive: true });
    }
    symlinkSync(join(root, poolerHelper), join(dir, poolerHelper));
    copyFileSync(join(root, caFile), join(dir, caFile));
    writeFileSync(join(dir, 'config/ci/supabase-managed-grants.json'), JSON.stringify({
      managed_schemas: ['fixture_managed', 'fixture_extension'],
    }));
    if (migration !== null) writeFileSync(join(dir, plannerMigration), migration);
    writeFileSync(summary, '');
    const projectRef = 'a'.repeat(20);
    const password = ['fixture', 'database', 'password'].join('-');
    const connection = new URL('postgresql://' + (host ?? poolerHost) + ':5432/postgres');
    connection.username = 'postgres.' + projectRef;
    connection.password = password;
    if (host !== null) writeFileSync(join(dir, 'supabase/.temp/pooler-url'), connection.href);

    writeFileSync(join(dir, 'bin/psql'), `#!/usr/bin/env node
      const { readFileSync, writeFileSync } = require('node:fs');
      const args = process.argv.slice(2);
      const env = process.env;
      if (args[0] === '--version') {
        writeFileSync(env.FIXTURE_VERSION, 'checked');
        console.log('psql (PostgreSQL) %s.1', env.FIXTURE_PSQL_MAJOR);
      } else {
        readFileSync(0);
        writeFileSync(env.FIXTURE_PROBE, JSON.stringify(args));
        const planPath = args.find(arg => arg.startsWith('planner_fix='))?.slice('planner_fix='.length);
        const rejectedSql = readFileSync(planPath, 'utf8') === ${JSON.stringify(malformedPlannerSql)};
        console.log(env.FIXTURE_STATE);
        if (rejectedSql || env.FIXTURE_STATUS !== '0') {
          console.error('psql fixture failure: %s %s', env.PGPASSWORD, env.FIXTURE_CONNECTION);
          process.exitCode = rejectedSql && args.includes('ON_ERROR_STOP=1') ? 3 : Number(env.FIXTURE_STATUS);
        }
      }
    `, { mode: 0o755 });

    const script = join(root, 'scripts/deploy/prepare-executor-plan.sh');
    const result = spawnSync('bash', [script, ...(mode ? [mode] : [])], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: join(dir, 'bin') + ':' + process.env.PATH, DEPLOY_ENV: environment,
        ...(hasPassword ? { SUPABASE_DB_PASSWORD: password } : {}), SUPABASE_PROJECT_REF: projectRef,
        GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: join(dir, 'output'),
        FIXTURE_CONNECTION: connection.href, FIXTURE_VERSION: version, FIXTURE_PROBE: probe,
        FIXTURE_STATE: state, FIXTURE_STATUS: String(probeStatus), FIXTURE_PSQL_MAJOR: String(psqlMajor),
      },
    });
    if (result.error) throw result.error;
    const { status, stdout, stderr } = result;
    const summaryText = readFileSync(summary, 'utf8');
    const args = existsSync(probe) ? JSON.parse(readFileSync(probe, 'utf8')) : null;
    const evidence = [stdout, stderr, summaryText, ...(args ?? [])].join('\n');
    expect(evidence.includes(password) || evidence.includes(connection.href)).toBe(false);
    return { status, stdout, stderr, summary: summaryText, args, versionChecked: existsSync(version) };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

const validReport = JSON.stringify({ seal_valid: true, delta: [] }, null, 2) + '\n';

const managedDefaultAclPrivileges = {
  r: ['DELETE', 'INSERT', 'MAINTAIN', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE'],
  S: ['SELECT', 'UPDATE', 'USAGE'],
  f: ['EXECUTE'],
};
const managedDefaultAclOwners = ['postgres', 'supabase_admin'];
const managedDefaultAclGrantees = ['postgres', 'anon', 'authenticated', 'service_role'];

function managedBootstrapCatalogFixture() {
  const defaultAcls = managedDefaultAclOwners.flatMap(owner => Object.entries(managedDefaultAclPrivileges).map(
    ([objtype, privileges]) => ({
      oid: `${owner}-${objtype}`,
      schema: 'public',
      owner,
      objtype,
      grants: managedDefaultAclGrantees.flatMap(grantee => privileges.map(privilege => ({
        grantor: owner, grantee, privilege, isGrantable: false,
      }))),
    }),
  ));
  return {
    schemas: ['public', 'supabase_migrations', 'fixture_managed', 'fixture_extension'],
    defaultAcls,
    dependencies: defaultAcls.map(({ oid }) => ({ classid: 'pg_default_acl', objid: oid, deptype: 'a' })),
  };
}

function isManagedBootstrapCatalog(catalog) {
  const unmanagedSchemas = catalog.schemas.filter(schema => ![
    'public', 'supabase_migrations', 'fixture_managed', 'fixture_extension',
  ].includes(schema) && !schema.startsWith('pg_') && schema !== 'information_schema');
  if (unmanagedSchemas.length > 0 || catalog.defaultAcls.length !== 6 || catalog.dependencies.length !== 6) return false;

  const expectedAcls = managedDefaultAclOwners.flatMap(owner => Object.entries(managedDefaultAclPrivileges).map(
    ([objtype, privileges]) => ({
      oid: `${owner}-${objtype}`,
      schema: 'public',
      owner,
      objtype,
      grants: managedDefaultAclGrantees.flatMap(grantee => privileges.map(privilege => ({
        grantor: owner, grantee, privilege, isGrantable: false,
      }))),
    }),
  ));
  const normalize = ({ oid, schema, owner, objtype, grants }) => JSON.stringify({
    oid, schema, owner, objtype,
    grants: grants.map(grant => ({ ...grant })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
  });
  if (catalog.defaultAcls.some(actual => !expectedAcls.some(expected => normalize(actual) === normalize(expected)))) return false;
  return catalog.dependencies.every(dependency => dependency.classid === 'pg_default_acl' && dependency.deptype === 'a'
    && expectedAcls.some(expected => expected.oid === dependency.objid));
}

test('models the managed default privilege baseline and fail-closed catalog drift', () => {
  const baseline = managedBootstrapCatalogFixture();
  expect(isManagedBootstrapCatalog(baseline)).toBe(true);

  const cases = [
    ['a changed grant', catalog => { catalog.defaultAcls[0].grants[0].privilege = 'UPDATE'; }],
    ['an extra grant', catalog => { catalog.defaultAcls[1].grants.push({
      grantor: 'postgres', grantee: 'PUBLIC', privilege: 'EXECUTE', isGrantable: false,
    }); }],
    ['an unexpected dependency', catalog => { catalog.dependencies.push({ classid: 'pg_class', objid: 'fixture', deptype: 'n' }); }],
    ['an application schema', catalog => { catalog.schemas.push('fixture_application'); }],
    ['a dependency with the wrong type', catalog => { catalog.dependencies[0].deptype = 'n'; }],
  ];
  for (const [name, mutate] of cases) {
    const catalog = structuredClone(baseline);
    mutate(catalog);
    if (isManagedBootstrapCatalog(catalog)) throw new Error(`${name} was accepted as a managed baseline`);
  }
});

test('the bootstrap guard uses the exact managed default privilege catalog baseline', () => {
  const preapply = source('scripts/deploy/prepare-executor-plan.sh');
  expect(preapply).toContain('expected_default_acl_grants');
  expect(preapply).toContain('FROM pg_default_acl AS d');
  expect(preapply).toContain("classid = 'pg_default_acl'::regclass");
  expect(preapply).toContain("deptype = 'a'");
  for (const role of [...managedDefaultAclOwners, ...managedDefaultAclGrantees]) expect(preapply).toContain(`'${role}'`);
  for (const privilege of Object.values(managedDefaultAclPrivileges).flat()) expect(preapply).toContain(`'${privilege}'`);
});

test.each([
  ['executor on an empty target', { mode: 'executor' }, 'executor_plan_preapply=fresh'],
  ['default executor', { state: 'ready' }, 'executor_plan_preapply=ready'],
  ['DEV screen with a valid receipt', { mode: 'screen', state: validReport + 'screened' },
    validReport + 'pending_migration_screen=passed'],
  ['DEV renderer', { mode: 'renderer', state: 'renderer_fresh' }, 'renderer_upgrade_preapply=fresh'],
  ['staging renderer', { mode: 'renderer', environment: 'stg', state: 'renderer_jobs_held' },
    'renderer_upgrade_preapply=renderer_jobs_held'],
  ['production renderer', { mode: 'renderer', environment: 'prod', state: 'renderer_gate_applied', psqlMajor: 15 },
    'renderer_upgrade_preapply=renderer_gate_applied'],
])('prepares valid input for %s', (_name, input, output) => {
  const screenOnly = input.mode === 'screen';
  const rendererOnly = input.mode === 'renderer';
  const screenPending = input.environment !== 'prod';
  const result = runExecutorPlan(input);
  expect(result).toMatchObject({
    status: 0, stdout: output + '\n', stderr: '', summary: screenOnly ? validReport : '', versionChecked: screenPending,
  });
  expect(result.args).toEqual(expect.arrayContaining([
    'ON_ERROR_STOP=1', `planner_fix=${plannerMigration}`, `screen_only=${screenOnly}`,
    `renderer_only=${rendererOnly}`, `screen_pending=${screenPending}`,
    `managed_schemas=${screenPending ? 'fixture_managed,fixture_extension' : ''}`,
  ]));
});

test('holds a DEV screen with an invalid executor receipt and retains the safe report', () => {
  const report = JSON.stringify({ seal_valid: false, delta: [] }, null, 2) + '\n';
  const result = runExecutorPlan({ mode: 'screen', state: report + 'executor_plan_held' });
  expect(result).toMatchObject({ status: 1, stdout: report, summary: report });
  expect(result.stderr).toContain('DEV executor receipt preflight failed');
});

test('holds an existing schema without an applied migration revision', () => {
  const result = runExecutorPlan({ state: 'missing_history_on_existing_schema' });
  const message = 'Database apply held: the linked target has a schema but no applied migration revision.';
  expect(result).toMatchObject({ status: 1, stdout: '', stderr: `::error::${message}\n`, summary: `\n${message}\n` });
  expect(result.args).toContain('ON_ERROR_STOP=1');
});

test.each([
  ['malformed probe output', { mode: 'screen', state: 'untrusted diagnostic\nunrecognized plan state' }, 'probe'],
  // A success marker on stdout must not mask a psql failure.
  ['malformed migration SQL', { migration: malformedPlannerSql, state: 'ready' }, 'probe'],
  ['a failed probe', { probeStatus: 2, state: 'ready' }, 'probe'],
  ['a missing linked pooler', { host: null }, 'version'],
  ['an invalid linked pooler', { host: poolerHost.replace('aws-0-fixture', 'nonregional') }, 'version'],
  ['a missing migration', { migration: null }, 'neither'],
  ['a missing password', { hasPassword: false }, 'neither'],
  ['a missing production password', { environment: 'prod', mode: 'renderer', hasPassword: false }, 'neither'],
])('refuses %s with a safe error', (_name, input, lastPsqlCall) => {
  const result = runExecutorPlan(input);
  expect(result).toMatchObject({
    status: 1, stdout: '', stderr: preapplyError, summary: input.environment === 'prod' ? '' : preapplySummary,
    versionChecked: lastPsqlCall !== 'neither',
  });
  expect(result.args !== null).toBe(lastPsqlCall === 'probe');
});

test('refuses an unsupported psql client before querying the target', () => {
  const result = runExecutorPlan({ psqlMajor: 15 });
  expect(result).toMatchObject({ status: 1, stdout: '', args: null, summary: preapplySummary, versionChecked: true });
  expect(result.stderr).toContain('requires a PostgreSQL psql client version 16 or later');
});

test('records a pre-apply failure before the migration push starts', () => {
  const { run } = workflow('deploy').jobs.database.steps.find(step => step.id === 'deploy');
  expect(run).toMatch(/apply_status=preapply-failed\n: > "\$deploy_temp\/db-push\.log"\n[\s\S]+?summarize[\s\S]+?prepare-executor-plan\.sh "\$preapply_mode"\napply_status=1\n/);
  expect(summarize('', 'preapply-failed', '4', { GITHUB_SHA: 'a'.repeat(40) }))
    .toContain('Pre-apply failed after 4s before the migration push started.');
});

test('wires the screen before any linked pre-apply writes', () => {
  const { jobs } = workflow('deploy');
  const { steps } = jobs.database;
  const { run, if: condition } = steps.find(step => step.id === 'deploy');
  const preapply = source('scripts/deploy/prepare-executor-plan.sh');
  expect(preapply).toContain('max(version) AS applied_revision');
  const historyGuard = [
    String.raw`\\if :fresh`,
    String.raw`[\s\S]+?FROM pg_namespace[\s\S]+?FROM pg_depend[\s\S]+?AS empty_target \\gset`,
    String.raw`\\if :empty_target`,
    String.raw`\\else`,
    String.raw`\\echo missing_history_on_existing_schema`,
    String.raw`\\quit`,
    String.raw`\\endif`,
    String.raw`\\else`,
    String.raw`\\setenv APPLIED_MIGRATION_REVISION :applied_revision`,
  ].join('\n');
  expect(preapply).toMatch(new RegExp(historyGuard));
  const screen = preapply.indexOf('node scripts/deploy/check-pending-migrations.cjs');
  expect(screen).toBeGreaterThan(preapply.indexOf('FROM supabase_migrations.schema_migrations'));
  expect(screen).toBeLessThan(preapply.indexOf('\\i scripts/deploy/hold-renderer-upgrade-jobs.sql'));
  expect(screen).toBeLessThan(preapply.indexOf('\\i :planner_fix'));
  expect(run.indexOf('bash scripts/deploy/prepare-executor-plan.sh')).toBeGreaterThan(run.indexOf('link --project-ref'));
  expect(run.indexOf('bash scripts/deploy/prepare-executor-plan.sh')).toBeLessThan(run.indexOf('db push --linked'));
  expect(condition).not.toMatch(/edge_lock|egress_preflight/);
  expect(steps.some(step => step.id === 'egress_preflight')).toBe(false);
  expect(run).not.toContain('guarded-egress.cjs');
  expect(run.match(/verify-frozen-manifest\.sh/g)).toHaveLength(1);
  expect(run.indexOf('verify-frozen-manifest.sh')).toBeLessThan(run.indexOf('functions deploy'));
  expect(workflow('deploy-stg').jobs.deploy.uses).toBe('./.github/workflows/deploy.yml');
});

test('holds only the DEV apply before recording an attempt when its receipt preflight fails', () => {
  const { run } = workflow('deploy').jobs.database.steps.find(step => step.id === 'deploy');
  const preapply = source('scripts/deploy/prepare-executor-plan.sh');
  expect(run).toMatch(/if \[\[ "\$DEPLOY_ENV" == dev \]\]; then\n  preapply_mode=screen\nelif \[\[ "\$DEPLOY_ENV" == stg \]\]; then\n  preapply_mode=renderer/);
  const required = preapply.indexOf('AS receipt_preflight_required');
  const diagnostic = preapply.indexOf('\\i scripts/deploy/dev-executor-plan-diagnostic.sql');
  expect(required).toBeGreaterThan(preapply.indexOf('\\if :screen_only'));
  expect(diagnostic).toBeGreaterThan(required);
  expect(preapply.slice(required, diagnostic)).toContain('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;');
  expect(preapply.slice(diagnostic, preapply.indexOf("printf 'attempted=true"))).toContain(
    '\\if :executor_plan_ok\n\\else\n\\echo executor_plan_held\n\\quit');
  expect(preapply).toMatch(/tee -a "\$GITHUB_STEP_SUMMARY"[\s\S]+executor_plan_held\)[\s\S]+#1351[\s\S]+exit 1/);
});

test('staging binds the tagged commit and reads its own apply safety history without a dev or CI receipt', async () => {
  const sha = 'a'.repeat(40);
  const annotation = 'b'.repeat(40);
  const tag = 'v1.2.3-rc.1';
  const get = jest.fn(async path => {
    if (path === '/git/ref/heads/main') return { object: { sha } };
    if (path === '/git/ref/tags/' + tag) return { object: { type: 'tag', sha: annotation } };
    if (path === '/git/tags/' + annotation) return { object: { type: 'commit', sha } };
    if (path === `/compare/${sha}...${sha}`) return { status: 'identical' };
    if (path.startsWith('/actions/workflows/deploy-stg.yml/runs?created=')) return { workflow_runs: [] };
    throw new Error('Unexpected staging apply check');
  });
  await expect(evaluate(get, {
    GITHUB_REF: `refs/tags/${tag}`, GITHUB_EVENT_NAME: 'push', GITHUB_SHA: sha,
    GITHUB_WORKFLOW_REF: 'example/repo/.github/workflows/deploy-stg.yml@refs/tags/' + tag,
  }, jest.fn())).resolves.toBe('allow');
  expect(get).toHaveBeenCalledTimes(5);
});

test('production still has its dedicated tagged preflight and backup gate', () => {
  const preflight = workflow('production-preflight');
  expect(preflight.on.workflow_dispatch.inputs.expected_sha.required).toBe(true);
  expect(Object.values(preflight.jobs).some(job => job.environment === 'prod' || job.environment?.name === 'prod')).toBe(true);
  const runbook = source('docs/ops/production-release.md');
  expect(runbook).toContain('node scripts/deploy/require-production-preflight.cjs');
  expect(runbook).toContain('node scripts/deploy/check-supabase-backup.cjs');
  expect(workflow('release-on-tag').jobs.verify.uses).toBe('./.github/workflows/verify-release-tag.yml');
  const verifier = workflow('verify-release-tag').jobs.verify.steps.find(step => step.id === 'verify');
  expect(verifier.run).toBe('bash scripts/deploy/verify-release-tag.sh');
  expect(source('scripts/deploy/verify-release-tag.sh')).toContain('bash scripts/deploy/require-ci-gate.sh');
});
