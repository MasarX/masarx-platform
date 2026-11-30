const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');

const root = resolve(__dirname, '../../..');
const script = 'scripts/deploy/stg-backup-restore.sh';
const docker = `#!/usr/bin/env bash
case "$1" in
  run)
    case " $* " in
      *' pg_dump '*)
        [[ $FAIL_STAGE != dump ]] || exit 1
        printf 'synthetic dump' ;;
      *pg_catalog.pg_roles*) printf 'CREATE ROLE fixture NOLOGIN;\\n' ;;
      *' --network none '*) printf 'fixture-container' ;;
      *) exit 2 ;;
    esac ;;
  exec)
    case " $* " in
      *' pg_restore '*)
        cat >/dev/null
        [[ $FAIL_STAGE != restore ]] ;;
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

test('uploads only the encrypted archive after a successful, manually dispatched staging rehearsal', () => {
  const workflow = parse(readFileSync(join(root, '.github/workflows/stg-backup.yml'), 'utf8'));
  expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
  const job = workflow.jobs['backup-restore'];
  expect(job.environment).toEqual({ name: 'stg', deployment: false });
  expect(job.if).toBe("github.ref == 'refs/heads/main'");
  expect(job.steps.at(-2).run).toBe(`bash ${script}`);
  expect(job.steps.at(-1)).toMatchObject({ with: {
    path: '${{ runner.temp }}/stg-backup.tar.gpg', 'retention-days': 1, 'if-no-files-found': 'error',
  } });
  expect(job.steps.at(-1).if).toBeUndefined();
});

test.each([
  ['', undefined],
  ['dump', 'logical dump'],
  ['restore', 'database restore'],
  ['checksum', 'restored fixture count or checksum'],
])('runs the isolated synthetic restore with failure at %j', (failStage, failure) => {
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
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: 'a'.repeat(40),
        GITHUB_RUN_ATTEMPT: '1',
        DEPLOY_TARGET_ENV: 'stg',
        SUPABASE_PROJECT_REF: 'a'.repeat(20),
        STG_BACKUP_POOLER_HOST: ['aws-0-fixture', 'pooler', 'supabase', 'com'].join('.'),
        STG_BACKUP_DB_PASSWORD: 'fixture',
        STG_BACKUP_PASSPHRASE: 'a'.repeat(64),
        FAIL_STAGE: failStage,
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(failure ? 1 : 0);
    const receipt = readFileSync(summary, 'utf8');
    expect(receipt).not.toMatch(/restore-alpha|restore-beta|synthetic dump/);
    expect(existsSync(archive)).toBe(!failure);
    if (failure) {
      expect(receipt).toBe(`Staging backup rehearsal failed: ${failure}\n`);
    } else {
      expect(receipt).toContain('Synthetic row count `2`, expected `2`');
      expect(receipt).toMatch(/expected SHA-256 `([a-f0-9]{64})`, restored `\1`/);
      expect(readFileSync(archive).includes('synthetic dump')).toBe(false);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
