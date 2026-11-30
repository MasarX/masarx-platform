const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');
const { evaluate } = require('../../../scripts/deploy/apply-guard.cjs');
const { pendingRisks, sqlRisk } = require('../../../scripts/deploy/check-pending-migrations.cjs');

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
    expect(pendingRisks(dir, '20260101000100')).toEqual(['20260101000300_pending.sql (unscoped delete)']);
    expect(pendingRisks(dir, '20260101000300')).toEqual([]);
    expect(() => pendingRisks(dir, '0')).toThrow('Invalid applied migration revision');
    expect(() => pendingRisks(dir, '')).toThrow('Invalid applied migration revision');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test.each([
  ['an empty schema', 'fresh', 0, 0, 'executor_plan_preapply=fresh'],
  ['an existing schema', 'missing_history_on_existing_schema', 0, 1, 'has a schema but no applied migration revision'],
  ['a failed probe', 'fresh', 3, 1, 'could not verify the linked target'],
])('handles a target with no applied revision and %s', (_name, state, probeStatus, status, message) => {
  const dir = mkdtempSync(join(tmpdir(), 'preapply-probe-'));
  try {
    const summary = join(dir, 'summary');
    writeFileSync(summary, '');
    const result = spawnSync('bash', ['-c', `
      node() {
        if (( $# == 0 )); then cat >/dev/null; echo fixture; else command node "$@"; fi
      }
      timeout() {
        cat >/dev/null
        [[ " $* " == *' ON_ERROR_STOP=1 '* ]] || return 2
        printf '%s\\n' "$FIXTURE_STATE"
        return "$FIXTURE_STATUS"
      }
      export -f node timeout
      exec bash scripts/deploy/prepare-executor-plan.sh executor
    `], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env, DEPLOY_ENV: 'dev',
        SUPABASE_DB_PASSWORD: 'fixture', SUPABASE_PROJECT_REF: 'a'.repeat(20),
        GITHUB_STEP_SUMMARY: summary,
        FIXTURE_STATE: state, FIXTURE_STATUS: String(probeStatus),
      },
    });
    if (result.error) throw result.error;
    expect(result.status).toBe(status);
    expect(status === 0 ? result.stdout : readFileSync(summary, 'utf8')).toContain(message);
  } finally {
    rmSync(dir, { recursive: true });
  }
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
  expect(workflow('dev-deploy-bug').jobs.report.if).toContain("github.event.workflow_run.conclusion == 'failure'");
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
  expect(workflow('release-on-tag').jobs.verify.steps.some(step => step.run?.includes('require-ci-gate.sh'))).toBe(true);
});
