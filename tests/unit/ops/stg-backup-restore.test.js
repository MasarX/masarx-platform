const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');
const { guard } = require('../../../scripts/deploy/apply-guard.cjs');

const root = resolve(__dirname, '../../..');
const script = 'scripts/deploy/stg-backup-restore.sh';
const poolerHost = ['aws-0-fixture', 'pooler', 'supabase', 'com'].join('.');
const docker = `#!/usr/bin/env bash
touch "$RUNNER_TEMP/docker-called"
case "$1" in
  run)
    case " $* " in
      *'default_transaction_read_only=off'*)
        [[ $FAIL_STAGE != provision ]] || exit 1
        sql=$(cat)
        [[ $sql == *'CREATE TABLE qa.staging_restore_probe'* &&
           $sql == *'ENABLE ROW LEVEL SECURITY'* && $sql == *'restore-alpha'* ]] || exit 2
        touch "$RUNNER_TEMP/fixture-ready" ;;
      *' pg_dump '*)
        [[ $FAIL_STAGE != dump && -f "$RUNNER_TEMP/fixture-ready" ]] || exit 1
        printf 'synthetic dump' ;;
      *supabase_migrations.schema_migrations*)
        [[ $FAIL_STAGE != source-inventory ]] || exit 0
        printf 'migrations|3|%s\\ntables|2|%s\\n' ${'a'.repeat(32)} ${'b'.repeat(32)} ;;
      *pg_catalog.pg_roles*) printf 'CREATE ROLE fixture NOLOGIN;\\n' ;;
      *' pg_restore --list '*)
        [[ $(cat) == 'synthetic dump' && $FAIL_STAGE != inventory ]] || exit 1
        if [[ $LEGACY_DUMP == true ]]; then printf '1; 0 0 EXTENSION - pg_net \\n'; fi ;;
      *' --network none '*)
        if [[ $LEGACY_DUMP == true ]]; then
          [[ " $* " == *' pg_cron,pg_stat_statements,pg_net ' ]] || exit 2
        else
          [[ " $* " == *' pg_cron,pg_stat_statements ' ]] || exit 2
        fi
        printf 'fixture-container' ;;
      *) exit 2 ;;
    esac ;;
  exec)
    case " $* " in
      *' pg_restore '*)
        cat >/dev/null
        [[ $FAIL_STAGE != restore ]] ;;
      *supabase_migrations.schema_migrations*)
        [[ $FAIL_STAGE != restored-inventory ]] || exit 1
        if [[ $FAIL_STAGE == protection ]]; then tables=${'c'.repeat(32)}; else tables=${'b'.repeat(32)}; fi
        printf 'migrations|3|%s\\ntables|2|%s\\n' ${'a'.repeat(32)} "$tables" ;;
      *' COPY '*)
        printf '1\\trestore-alpha\\n'
        if [[ $FAIL_STAGE == checksum ]]; then printf '2\\tchanged\\n'; else printf '2\\trestore-beta\\n'; fi ;;
      *' psql '*) cat >/dev/null ;;
      *' pg_isready '*) exit 0 ;;
      *) exit 2 ;;
    esac ;;
  rm) exit 0 ;;
  *) exit 2 ;;
esac
`;

test('uploads only the encrypted archive after a successful rehearsal called by a staging candidate', () => {
  const workflow = parse(readFileSync(join(root, '.github/workflows/stg-backup.yml'), 'utf8'));
  expect(Object.keys(workflow.on)).toEqual(['workflow_call']);
  expect(workflow.env.NPM_CONFIG_IGNORE_SCRIPTS).toBe('true');
  const job = workflow.jobs['backup-restore'];
  expect(job.environment).toEqual({ name: 'stg', deployment: false });
  expect(job.env).toEqual({ DEPLOY_ENV: 'stg' });
  expect(job.if).toBe("github.ref_type == 'tag' || (github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main')");
  expect(workflow.on.workflow_call.inputs).toEqual({
    expected_sha: { type: 'string', required: true },
    stg_database_binding: { type: 'string', required: true },
  });
  expect(job.steps.at(-6)).toMatchObject({
    if: "github.ref_type == 'tag'",
    run: 'node scripts/deploy/apply-guard.cjs release-ref',
  });
  expect(job.steps.at(-5)).toMatchObject({
    if: "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'",
    env: { DEPLOY_ENV: 'stg' },
    run: 'node scripts/deploy/apply-guard.cjs',
  });
  expect(job.steps.at(-4)).toMatchObject({
    env: { EXPECTED_SHA: '${{ inputs.expected_sha }}', STG_DATABASE_BINDING: '${{ inputs.stg_database_binding }}' },
    run: 'node scripts/deploy/stg-database.cjs verify',
  });
  expect(job.steps.at(-3).run).toBe(`bash ${script}`);
  expect(job.steps.at(-3).env.STG_BACKUP_POOLER_HOST).toBe('${{ secrets.STG_BACKUP_POOLER_HOST }}');
  expect(job.steps.at(-2)).toMatchObject({ with: {
    path: '${{ runner.temp }}/stg-backup.tar.gpg', 'retention-days': 1, 'if-no-files-found': 'error',
  } });
  expect(job.steps.at(-2).if).toBeUndefined();
});

test.each([true, false])('validates the annotated candidate before backup with matching SHA %s', async matches => {
  const directory = mkdtempSync(join(tmpdir(), 'stg-backup-bind-'));
  const sha = 'a'.repeat(40);
  const tagSha = 'b'.repeat(40);
  const tag = 'v0.1.0-rc.1';
  const repo = 'fixture/repo';
  const api = 'https://api.github.com';
  const replies = new Map([
    ['/git/ref/heads/main', { object: { sha } }],
    [`/git/ref/tags/${tag}`, { object: { type: 'tag', sha: tagSha } }],
    [`/git/tags/${tagSha}`, { object: { type: 'commit', sha } }],
    [`/compare/${sha}...${sha}`, { status: 'identical' }],
  ]);
  const request = jest.fn(async url => Response.json(replies.get(url.slice(`${api}/repos/${repo}`.length)) ?? {}));
  try {
    await expect(guard({
      GITHUB_API_URL: api,
      GITHUB_REPOSITORY: repo,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: `refs/tags/${tag}`,
      GITHUB_SHA: sha,
      EXPECTED_SHA: matches ? sha : tagSha,
      GITHUB_STEP_SUMMARY: join(directory, 'summary'),
    }, request, true)).resolves.toBe(matches ? 0 : 1);
    expect(request).toHaveBeenCalledTimes(matches ? 4 : 3);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function runRestoreRehearsalCase(
  failStage, failure, host = poolerHost, legacyDump = 'false',
  { ref = 'refs/tags/v0.1.0-rc.1', event = 'push' } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'stg-rehearsal-'));
  const summary = join(directory, 'summary');
  const archive = join(directory, 'stg-backup.tar.gpg');
  try {
    const gpgHome = join(directory, 'gnupg');
    mkdirSync(gpgHome, { mode: 0o700 });
    writeFileSync(join(directory, 'docker'), docker, { mode: 0o700 });
    const result = spawnSync('bash', [script], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        GNUPGHOME: gpgHome,
        RUNNER_TEMP: directory,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_REF: ref,
        GITHUB_EVENT_NAME: event,
        GITHUB_SHA: 'a'.repeat(40),
        EXPECTED_SHA: 'a'.repeat(40),
        GITHUB_RUN_ATTEMPT: '1',
        DEPLOY_TARGET_ENV: 'stg',
        SUPABASE_PROJECT_REF: 'a'.repeat(20),
        STG_BACKUP_POOLER_HOST: host,
        STG_BACKUP_DB_PASSWORD: 'fixture',
        STG_BACKUP_PASSPHRASE: 'a'.repeat(64),
        FAIL_STAGE: failStage,
        LEGACY_DUMP: legacyDump,
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(failure ? 1 : 0);
    const receipt = readFileSync(summary, 'utf8');
    expect(receipt).not.toMatch(/restore-alpha|restore-beta|synthetic dump/);
    expect(existsSync(archive)).toBe(!failure);
    expect(existsSync(join(directory, 'docker-called'))).toBe(failure !== 'configuration');
    if (failure === 'configuration') {
      expect(result.stderr).toBe('Staging backup rehearsal failed: configuration\n');
    }
    if (failure) {
      expect(receipt).toBe(`Staging backup rehearsal failed: ${failure}\n`);
    } else {
      expect(receipt).toContain('Synthetic row count `2`, expected `2`');
      expect(receipt).toContain('Restored migration history `3` and table protection `2` match the source');
      expect(receipt).toMatch(/expected SHA-256 `([a-f0-9]{64})`, restored `\1`/);
      expect(readFileSync(archive).includes('synthetic dump')).toBe(false);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test.each([
  ['', undefined],
  ['configuration', 'configuration', poolerHost.replace('aws-0-fixture', 'nonregional')],
  ['provision', 'synthetic fixture provisioning'],
  ['dump', 'logical dump'],
  ['inventory', 'restore inventory'],
  ['restore', 'database restore'],
  ['checksum', 'restored fixture count or checksum'],
  ['source-inventory', 'source inventory'],
  ['restored-inventory', 'restored inventory'],
  ['protection', 'restored migration history or table protection'],
])('runs the isolated synthetic restore with failure at %j', (failStage, failure, host = poolerHost) => {
  runRestoreRehearsalCase(failStage, failure, host, 'false');
});

test('runs the isolated synthetic restore for a legacy pg_net dump', () => {
  runRestoreRehearsalCase('', undefined, poolerHost, 'true');
});

test('runs the isolated synthetic restore for a manual main staging dispatch', () => {
  runRestoreRehearsalCase('', undefined, poolerHost, 'false', {
    ref: 'refs/heads/main', event: 'workflow_dispatch',
  });
});
