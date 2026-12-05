const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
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

test.each([
  ['an empty schema', 'fresh', 16, 0, 0, 'executor_plan_preapply=fresh'],
  ['an invalid linked pooler', 'fresh', 16, 0, 1, 'could not verify the linked target',
    poolerHost.replace('aws-0-fixture', 'nonregional')],
  ['an existing schema', 'missing_history_on_existing_schema', 16, 0, 1, 'has a schema but no applied migration revision'],
  ['a failed probe', 'fresh', 16, 3, 1, 'could not verify the linked target'],
  ['an unsupported psql client', 'fresh', 15, 0, 1, 'requires a PostgreSQL psql client version 16 or later'],
])('handles a target with no applied revision and %s', (_name, state, psqlMajor, probeStatus, status, message, host = poolerHost) => {
  const dir = mkdtempSync(join(tmpdir(), 'preapply-probe-'));
  try {
    const summary = join(dir, 'summary');
    writeFileSync(summary, '');
    const linkDirectory = join(dir, 'supabase', '.temp');
    mkdirSync(linkDirectory, { recursive: true });
    const projectRef = 'a'.repeat(20);
    writeFileSync(join(linkDirectory, 'pooler-url'), `postgresql://postgres.${projectRef}@${host}:5432/postgres`);
    const result = spawnSync('bash', ['-c', `
      node() {
        if [[ $1 == scripts/utils/supabase-pooler.js && $2 == linked ]]; then
          (cd "$FIXTURE_DIR" && command node "$FIXTURE_ROOT/$1" "$2")
        else
          command node "$@"
        fi
      }
      psql() {
        [[ $1 == --version ]] || return 2
        printf 'psql (PostgreSQL) %s.1\\n' "$FIXTURE_PSQL_MAJOR"
      }
      timeout() {
        : > "$FIXTURE_DIR/probe"
        cat >/dev/null
        [[ " $* " == *' ON_ERROR_STOP=1 '* ]] || return 2
        printf '%s\\n' "$FIXTURE_STATE"
        return "$FIXTURE_STATUS"
      }
      export -f node psql timeout
      exec bash scripts/deploy/prepare-executor-plan.sh executor
    `], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env, DEPLOY_ENV: 'dev',
        SUPABASE_DB_PASSWORD: 'fixture', SUPABASE_PROJECT_REF: projectRef,
        GITHUB_STEP_SUMMARY: summary, FIXTURE_DIR: dir, FIXTURE_ROOT: root,
        FIXTURE_STATE: state, FIXTURE_STATUS: String(probeStatus), FIXTURE_PSQL_MAJOR: String(psqlMajor),
      },
    });
    if (result.error) throw result.error;
    expect(result.status).toBe(status);
    expect(existsSync(join(dir, 'probe'))).toBe(psqlMajor >= 16 && host === poolerHost);
    const evidence = psqlMajor < 16 ? result.stderr : status === 0 ? result.stdout : readFileSync(summary, 'utf8');
    expect(evidence).toContain(message);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('records a pre-apply failure before the migration push starts', () => {
  const { run } = workflow('deploy').jobs.database.steps.find(step => step.id === 'deploy');
  expect(run).toMatch(/apply_status=preapply-failed\n: > "\$deploy_temp\/db-push\.log"\n[\s\S]+?summarize[\s\S]+?prepare-executor-plan\.sh "\$preapply_mode"\napply_status=1\n/);
  expect(summarize('', 'preapply-failed', '4', { GITHUB_SHA: 'a'.repeat(40) }))
    .toContain('Pre-apply failed after 4s before the migration push started.');
});

test('wires the screen before any linked pre-apply writes and leaves the failure reporter active', () => {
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
  expect(workflow('dev-deploy-bug').jobs.report.if).toContain(
    `contains(fromJSON('["failure", "timed_out", "cancelled"]'), github.event.workflow_run.conclusion)`,
  );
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
