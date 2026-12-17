'use strict';
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const day = '2026-01-01';
const started = day + 'T00:30:00.000Z';
const finished = day + 'T01:00:00.000Z';
const now = new Date(day + 'T06:00:00.000Z');
const sha = 'a'.repeat(40);
const opts = { sha, started, finished };
const failedSuite = { name: 'Jest unit', status: 'red', failed_tests: ['handles empty input'] };
const greenSuite = { name: 'Jest unit', status: 'green', failed_tests: [] };
const exclusion = { name: 'Live provider tests', status: 'out-of-scope', reason: 'Real credentials', covered_by: 'Opt in' };

function runNightlyShell(root, signal, supabase = 'exit 1', {
  validateDatabase = false, hosted = false, extendedShard = '', hostedEnv = {}, npmFixture = ':', fixtureValue = '', preflightFixture = ':', reportDirectoryExitCode = 0, visualFiles = [],
} = {}) {
  const bash = process.platform === 'win32'
    ? path.resolve(execFileSync('where.exe', ['git'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0],
      '../../bin/bash.exe')
    : 'bash';
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  for (const visualFile of visualFiles) {
    const visualPath = path.join(root, 'apps', 'console-v2', 'tests', 'visual', visualFile);
    fs.mkdirSync(path.dirname(visualPath), { recursive: true });
    fs.writeFileSync(visualPath, '// synthetic visual fixture\n');
  }
  const functions = path.join(root, 'supabase', 'functions');
  const shared = path.join(functions, '_shared');
  fs.mkdirSync(shared, { recursive: true });
  fs.mkdirSync(path.join(functions, 'example'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'mod.mjs'), 'export {};\n');
  for (const file of ['config/ci/nightly-out-of-scope.json', 'config/ci/nightly-target.json', 'scripts/ci/nightly-full.sh',
    'scripts/ci/nightly-suites.sh', 'scripts/ci/nightly-result.cjs', 'scripts/ci-hosted/diagnostics.cjs',
    'scripts/edge/sync-shared.js']) {
    const destination = path.join(root, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.resolve(__dirname, '../../..', file), destination);
  }
  const edgeFixture = path.join(root, 'scripts/edge/prepare-frozen-lock-fixture.sh');
  fs.mkdirSync(path.dirname(edgeFixture), { recursive: true });
  fs.writeFileSync(edgeFixture, [
    'set -eu',
    'touch "$RUNNER_TEMP/edge-lock-esbuild.tgz"',
    'printf "EDGE_LOCK_ESBUILD_ARCHIVE=%s/edge-lock-esbuild.tgz\\n" "$RUNNER_TEMP" >> "$GITHUB_ENV"',
    '',
  ].join('\n'));
  const command = (name, source) => {
    fs.writeFileSync(path.join(root, 'bin', name), '#!/usr/bin/env bash\n' + source + '\n', { mode: 0o700 });
  };
  if (reportDirectoryExitCode) {
    command('mkdir', 'if [[ "$*" == "-p ci-reports" ]]; then exit ' + reportDirectoryExitCode + '; fi\n' +
      'command -p mkdir "$@"');
  }
  command('git', 'case "$*" in\n  "rev-parse --show-toplevel") pwd ;;\n  "rev-parse HEAD") echo ' + sha + ' ;;\nesac');
  const realNode = JSON.stringify(process.execPath.replaceAll('\\', '/'));
  const playwright = path.join(root, 'node_modules', '@playwright', 'test');
  fs.mkdirSync(playwright, { recursive: true });
  fs.writeFileSync(path.join(playwright, 'cli.js'),
    'require("node:fs").writeFileSync(process.env.NIGHTLY_JOB + "/browser-install", process.argv.slice(2).join(" "));');
  const validator = require.resolve('../../../scripts/ci-hosted/database-result.cjs');
  if (validateDatabase) {
    const { rollbackChecks } = require('../../../scripts/ci-hosted/rollback.cjs');
    fs.writeFileSync(path.join(root, 'config/ci/pgtap-accepted-failures.json'), '[]');
    fs.mkdirSync(path.join(root, 'supabase/tests/pgtap'), { recursive: true });
    fs.writeFileSync(path.join(root, 'scripts/ci-hosted/database-result.cjs'), `module.exports = require(${JSON.stringify(validator)});`);
    // Stand in for the database only. The shell supplies all provenance and moves the reports.
    fs.writeFileSync(path.join(root, 'scripts/ci-hosted/backend.cjs'), `
      const fs = require('node:fs');
      const { PGTAP_SHARD: shard, GITHUB_SHA: sha, GATE_PROVENANCE } = process.env;
      const report = { sha, provenance: JSON.parse(GATE_PROVENANCE), ok: true, migrations: 1, migrationFailed: 0, migrationNotRun: 0 };
      if (shard) {
        const file = shard.split('/')[0] + '.sql';
        fs.writeFileSync('supabase/tests/pgtap/' + file, '');
        const files = [{ file, status: 'passed', source: 'file-wall', start: 10, end: 20, durationMs: 10 }];
        fs.writeFileSync('ci-reports/pgtap-files.json', JSON.stringify(files));
        Object.assign(report, { shard, files, selected: [file], notRun: [], run: 1, passed: 1, failed: 0 });
      } else {
        const stages = ${JSON.stringify(rollbackChecks)}.map(name => ({ name, status: 'passed' }));
        Object.assign(report, { migrationTotal: 1, lint: { ok: true }, stages });
      }
      fs.writeFileSync(shard ? 'ci-reports/pgtap.json' : 'ci-reports/backend.json', JSON.stringify(report));
    `);
  }
  command('node', [
    'case "$*" in',
    '  "scripts/ci/nightly-result.cjs record "*)',
    '    if [[ "$NIGHTLY_HOSTED_EXTENDED" == 1 ]]; then exec ' + realNode + ' "$@"; fi',
    '    printf \'{"name":"%s","status":"%s","failed_tests":[],"skipped":0}\\n\' "$4" "$5" >> "$3"; echo "$5" ;;',
    '  "scripts/ci/nightly-result.cjs "*|"-p new Date().toISOString()") exec ' + realNode + ' "$@" ;;',
    '  *"@playwright/test/cli"*) exec ' + realNode + ' "$@" ;;',
    // The containerized visual wrapper: record its arguments and hand them to the npm fixture.
    '  "scripts/ci-hosted/tasks.cjs visual-compare "*) printf "%s" "${*:2}" > visual-args; shift 2; exec npm run test:visual -- "$@" ;;',
    '  "scripts/ci/nightly-local.cjs fresh-main "*) ' + preflightFixture + ' ;;',
    '  "scripts/ci/nightly-local.cjs browser-accounts "*) echo "browser fixture" > "$3" ;;',
    '  "scripts/ci/nightly-local.cjs console-readiness "*) echo "readiness fixture" > "$3" ;;',
    '  "scripts/ci/nightly-local.cjs env") echo SUPABASE_URL=http://127.0.0.1:54321; ' +
      'echo ' + JSON.stringify('SUPABASE_SERVICE_ROLE_KEY=' + fixtureValue) + ' ;;',
    ...(validateDatabase ? [
      '  "-p new URL("*|"- database-"*|"- ci-gate"*) exec ' + realNode + ' "$@" ;;',
      '  "-p require("*|"scripts/ci-hosted/backend.cjs") exec ' + realNode + ' "$@" ;;',
      '  "scripts/ci-hosted/database-result.cjs") exec ' + realNode + ' ' + JSON.stringify(validator.replaceAll('\\', '/')) + ' ;;',
    ] : []),
    '  "-p require("*) echo 2 ;;',
    '  "scripts/ci-hosted/backend.cjs")',
    '    if [ -n "$PGTAP_SHARD" ]; then echo "[]" > ci-reports/pgtap-files.json',
    '    else echo "{}" > ci-reports/backend.json; fi ;;',
    '  "scripts/ci-hosted/jest.cjs unit") [ ! -f "$EDGE_LOCK_ESBUILD_ARCHIVE" ] || exit 7 ;;',
    'esac',
  ].join('\n'));
  command('npm', '[ -z "${NIGHTLY_PRIVATE_FIXTURE+x}" ] && [ "$HOME" = "$NIGHTLY_JOB/home" ] || exit 1\n' +
    npmFixture + '\n' +
    'case "$*" in\n' +
    '  "run edge:sync-shared") exec ' + realNode + ' scripts/edge/sync-shared.js ;;\n' +
    '  *"expo export --platform web --output-dir "*) mkdir -p -- "${@: -1}" ;;\n' +
    '  *test:ui:fieldops*) ' + signal + ' ;;\n' +
    '  *"playwright.landing.config.cjs --forbid-only --retries=0") [ "$PLAYWRIGHT_JSON_OUTPUT_NAME" = "$PWD/ci-reports/landing.json" ] || exit 2 ;;\n' +
    '  *playwright.landing.config.cjs*) exit 2 ;;\n' +
    'esac\nexit 0');
  command('docker', 'case "$1" in info) echo name=rootless ;; esac');
  command('setsid', 'exit 0');
  command('supabase', supabase);
  const env = { ...process.env, NIGHTLY_PRIVATE_FIXTURE: 'discarded' };
  if (hosted) Object.assign(env, {
    GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted',
    GITHUB_REF: 'refs/heads/main', GITHUB_SHA: sha,
  }, hostedEnv);
  const extendedArg = extendedShard ? `--hosted-extended=${extendedShard}` : '--hosted-extended';
  const invocation = hosted ? `bash -O nocasematch scripts/ci/nightly-full.sh ${extendedArg}`
    : 'bash scripts/ci/nightly-full.sh';
  return spawnSync(bash, ['-c', 'export PATH="$PWD/bin:$PATH"; ' + invocation], {
    cwd: root, encoding: 'utf8', timeout: 20000, windowsHide: true,
    env,
  });
}

module.exports = {
  day,
  exclusion,
  failedSuite,
  finished,
  greenSuite,
  now,
  opts,
  runNightlyShell,
  sha,
  started,
};
