'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isBuiltin, createRequire } = require('node:module');
const { randomBytes } = require('node:crypto');
const { format } = require('node:util');
const { runInNewContext } = require('node:vm');
const { spawnSync } = require('node:child_process');
const { retry, run, stage, lines, writeReport } = require('./process.cjs');
const { shouldTestRollbacks, migrationInventory, migrationProgress, completePins, backendLint, waitForCronPause, hostedStackPorts, hostedWorkerCount, hostedWorkerLimit, cloneHostedDatabases, pgtapDeadline } = require('./backend.cjs');
const { shardFiles, shardEnvironment, shardResults, hostedBatches } = require('./pgtap.cjs');
const { seconds } = require('./pgtap-timings.json');
const { measuredDefault } = require('./shard-completeness.cjs');
const { checkInstallPolicy } = require('./install-policy.cjs');
const { loadExceptions, assessFile, exceptionEvidence } = require('./pgtap-exceptions.cjs');
const { prepareImages } = require('./images.cjs');
const { readHostedIntegrationPins } = require('../edge/runtime-image-contract.cjs');
const { imageRequest, rewrite } = require('./docker-images.cjs');
const { captureDatabaseLog, captureWindowLogs, collectStackDiagnostics, belongsToStack, imagePrefix, needsHostedDatabaseInit } = require('./stack-diagnostics.cjs');
const { checkTransport } = require('./docker-selfcheck.cjs');
const { migrationIssues, discardedTapResults, invocation, lintResult } = require('./db-lint.cjs');
const { loadBackendLocalPreSuiteCommands, loadBackendLocalPgtapEnv, loadLaneConfig, writePsqlWrapper } = require('../ops/ci/cloud-pool-db-local.js');
const { runHostedPgtap } = require('../ops/ci/cloud-pool-db-local-pgtap.js');
const { databaseResult, PGTAP_SHARD_COUNT } = require('./database-result.cjs');
const { rollbackBatches, rollbackChecks, runRollbackSuite } = require('./rollback.cjs');
const { isReplayRequested, migrationDigest, configDigest, buildReplayBinding, writeManifest, verifyReplayArtifact,
  replayVolumeCommand } = require('./database-replay.cjs');

const shardIndices = Array.from({ length: PGTAP_SHARD_COUNT }, (_, index) => index + 1);
const shardId = index => `${index}/${PGTAP_SHARD_COUNT}`;

async function checkReplayArtifact(temp) {
  const directory = path.join(temp, 'database-replay');
  fs.mkdirSync(directory);
  const files = ['01_first.sql', '02_second.sql'];
  for (const file of files) fs.writeFileSync(path.join(directory, file), 'select 1;\n');
  const configFile = path.join(temp, 'config.toml');
  fs.writeFileSync(configFile, '[db]\nmajor_version = 17\n');
  const seedFile = path.join(temp, 'seed.sql');
  fs.writeFileSync(seedFile, 'select 1;\n');
  const binding = buildReplayBinding({
    commit: 'a'.repeat(40), runId: '42', migrationSource: directory, migrationFiles: files,
    image: 'sha256:' + 'b'.repeat(64), configPath: configFile, seedFiles: [seedFile],
  });
  const archive = path.join(directory, 'postgres.tar.gz');
  fs.writeFileSync(archive, 'synthetic archive');
  const digest = await writeManifest(directory, binding);
  await verifyReplayArtifact(directory, binding, digest);
  await assert.rejects(verifyReplayArtifact(directory, { ...binding, commit: 'c'.repeat(40) }, digest), /commit mismatch/);
  await assert.rejects(verifyReplayArtifact(directory, { ...binding, runId: '43' }, digest), /runId mismatch/);
  await assert.rejects(verifyReplayArtifact(directory, { ...binding, image: 'sha256:' + 'd'.repeat(64) }, digest), /image mismatch/);
  await assert.rejects(verifyReplayArtifact(directory, { ...binding, commit: 'not-a-sha' }, digest), /Invalid database replay binding commit/);
  assert.notEqual(migrationDigest(directory, [...files].reverse()), binding.migrations);
  fs.appendFileSync(path.join(directory, files[0]), 'select 2;\n');
  await assert.rejects(verifyReplayArtifact(directory, { ...binding, migrations: migrationDigest(directory, files) }, digest),
    /migrations mismatch/);
  fs.appendFileSync(configFile, '[storage]\nenabled = true\n');
  await assert.rejects(verifyReplayArtifact(directory, { ...binding, config: configDigest(configFile, [seedFile]) }, digest),
    /config mismatch/);
  fs.appendFileSync(seedFile, 'select 2;\n');
  assert.notEqual(configDigest(configFile, [seedFile]), binding.config);
  fs.appendFileSync(archive, 'tampered');
  await assert.rejects(verifyReplayArtifact(directory, binding, digest), /archive SHA-256 mismatch/);
  const manifest = path.join(directory, 'manifest.json');
  const manifestData = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  fs.writeFileSync(manifest, JSON.stringify({ ...manifestData, extra: 'smuggled' }) + '\n');
  await assert.rejects(verifyReplayArtifact(directory, binding, digest), /Unexpected database replay manifest field: extra/);
  fs.unlinkSync(manifest);
  await assert.rejects(verifyReplayArtifact(directory, binding, digest), { code: 'ENOENT', path: manifest });
  const tamperedDigest = await writeManifest(directory, binding);
  await assert.rejects(verifyReplayArtifact(directory, binding, digest), /archive SHA-256 mismatch/);
  fs.unlinkSync(archive);
  await assert.rejects(verifyReplayArtifact(directory, binding, tamperedDigest), { code: 'ENOENT', path: archive });
  assert.equal(isReplayRequested({ GITHUB_EVENT_NAME: 'workflow_dispatch', DATABASE_REPLAY_REQUESTED: 'true' }), true);
  assert.equal(isReplayRequested({ GITHUB_EVENT_NAME: 'merge_group', DATABASE_REPLAY_REQUESTED: 'true' }), false);
  assert.equal(isReplayRequested({ GITHUB_EVENT_NAME: 'workflow_dispatch', DATABASE_REPLAY_REQUESTED: 'false' }), false);
  assert.equal(isReplayRequested({ DATABASE_REPLAY_REQUESTED: 'true' }), false);
  assert.ok(replayVolumeCommand({ volume: `supabase_db_hosted-${'a'.repeat(16)}`, image: binding.image, directory }, false, 'true').length > 0);
  assert.ok(replayVolumeCommand({ volume: `supabase_db_journey-${'b'.repeat(16)}`, image: binding.image, directory }, false, 'true').length > 0);
  assert.throws(() => replayVolumeCommand({ volume: 'supabase_db_other-1234', image: binding.image, directory }, false, 'true'),
    /requires a disposable volume/);
  console.log('PASS: database replay rejects missing files, extra fields, bad volume names and mismatched commit, run, image, migrations, config/seed and archive bytes');
}

async function checkIntegrationImageGuard() {
  const filename = require.resolve('./backend.cjs');
  const load = createRequire(filename);
  const source = fs.readFileSync(filename, 'utf8');
  const hosted = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' };
  const stop = new Error('Synthetic stop at the image guard');
  for (const [lane, settings, logRequests] of [
    ['database-build', { LOAD_PERFORMANCE_REQUESTED: 'true' }, true],
    ['database-replay-build', { LOAD_PERFORMANCE_REQUESTED: 'true' }, true],
    ['database-pgtap', { PGTAP_SHARD: shardId(2) }, true],
    ['database-build', {}, false],
  ]) {
    const writes = new Map();
    let kongEnv;
    const requires = {
      'node:fs': {
        readFileSync: fs.readFileSync, readdirSync: fs.readdirSync, existsSync: () => false,
        statfsSync: () => ({ bavail: 8 * 2 ** 20, bsize: 1024 }), mkdtempSync: () => '/fixture',
        chmodSync() {}, mkdirSync() {}, rmSync() {}, writeFileSync: (file, data) => writes.set(file, data),
      },
      'node:child_process': { fork(script, [file, , , database, gateway]) {
        assert.equal(script, require.resolve('./docker-images.cjs'));
        assert.match(database, /^supabase_db_hosted-[a-f0-9]{16}$/);
        const name = database.replace('supabase_db_', 'supabase_kong_');
        const body = Buffer.from(JSON.stringify({ Image: 'supabase/kong:2.8.1', Env: ['KONG_DATABASE=off'] }));
        kongEnv = JSON.parse(rewrite('POST', '/containers/create?name=' + name, body, JSON.parse(writes.get(file)), database, gateway).body).Env;
        throw stop;
      } },
      './process.cjs': { run: async () => '/fixture', stage: (_summary, _name, action) => action(), writeReport() {} },
      './images.cjs': { ...load('./images.cjs'), prepareImages: async () => {} },
      './tasks.cjs': { install: async () => {} },
    };
    const requireStub = id => Object.hasOwn(requires, id) ? requires[id] : load(id);
    await assert.rejects(runInNewContext(source + '\nqualify({});', {
      require: requireStub, module: { exports: {} }, __dirname,
      process: { argv: ['node', filename], cwd: process.cwd, platform: 'linux', env: { ...hosted, GITHUB_JOB: lane, ...settings } },
    }, { filename }), error => error === stop);
    assert.equal(kongEnv.some(value => value.startsWith('KONG_NGINX_HTTP_LOG_FORMAT=ci_label ')), logRequests, lane);
    assert.equal(kongEnv.includes('KONG_NGINX_PROXY_ACCESS_LOG=/dev/stdout ci_label if=$http_x_masarx_test_request_id'), logRequests, lane);
  }
  console.log('PASS: Kong records tagged requests on both hosted build jobs and pgTAP integration shards');
}

async function checkDatabaseLog(temp) {
  const workflow = fs.readFileSync('.github/workflows/main.yml', 'utf8').replace(/\r\n/g, '\n');
  assert.doesNotMatch(workflow, /^  merge_group:/m, 'database qualification runs outside PR admission');
  assert.match(workflow, /^  schedule:$/m, 'the scheduled lane runs the full database suite');
  const jobStartedAt = 1800000000;
  const jobStartedAtMs = jobStartedAt * 1000;
  const shardStartedAt = jobStartedAtMs + 240000;
  const hostedBuilds = [];
  for (const jobId of ['database-build', 'database-pgtap']) {
    const job = workflow.split(`\n  ${jobId}:\n`)[1]?.split(/\n  \S/)[0] || '';
    const jobTimeoutMinutes = Number(job.match(/^    timeout-minutes: (\d+)$/m)?.[1]);
    assert.equal(pgtapDeadline(shardStartedAt, String(jobStartedAt)), jobStartedAtMs + jobTimeoutMinutes * 60000 - 120000, jobId);
    assert.match(job, /steps:(?: &database_build_steps)?\n      - name: Record database job start\n        run: echo "JOB_STARTED_AT=\$\(date \+%s\)" >> "\$GITHUB_ENV"\n/, jobId);
    assert.match(job, /id: qualification\n +if: steps\.subject\.outputs\.present == 'true'\n +run: node scripts\/ci-hosted\/backend\.cjs\n/, jobId);
    if (!/^      PGTAP_SHARD:/m.test(job)) hostedBuilds.push(jobId);
    const uploadId = jobId === 'database-build' ? 'upload_backend_postgres_log' : 'upload_pgtap_postgres_log';
    const steps = job.split(/^      - /m);
    const index = steps.findIndex(step => step.startsWith('name: Upload Postgres server log\n'));
    assert.ok(index > 0, jobId + ' missing Postgres log upload');
    const upload = steps[index];
    assert.match(upload, /^name: Upload Postgres server log\n +if: \$\{\{ !cancelled\(\) && steps\.qualification\.outputs\.postgres_log == 'true' \}\}\n/, jobId);
    assert.equal(upload.match(/^        id: (\S+)$/m)?.[1], uploadId, jobId);
    assert.match(upload, /^        continue-on-error: true\n        uses: actions\/upload-artifact@[a-f0-9]{40}(?: #.*)?$/m, jobId);
    assert.match(upload, /path: ci-reports\/postgres-server\.log\n +if-no-files-found: ignore\n +retention-days: 1\n +include-hidden-files: false\n$/, jobId);
    assert.equal(steps[index + 1], `name: Require successful upload
        if: always() && steps.${uploadId}.outcome == 'failure'
        run: exit 1
`, jobId + ' must fail on a failed Postgres log upload');
  }
  assert.deepEqual(hostedBuilds, ['database-build']);
  assert.equal(needsHostedDatabaseInit({
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted',
    GITHUB_JOB: hostedBuilds[0],
  }), true, 'the from-zero workflow job enables database init without a shard');
  assert.equal(pgtapDeadline(shardStartedAt, String(jobStartedAt + 300)), shardStartedAt + 1080000, 'never widen the shard timeout');
  assert.equal(pgtapDeadline(shardStartedAt), shardStartedAt + 1080000, 'local callers keep the shard timeout');
  assert.equal(pgtapDeadline(shardStartedAt, 'invalid'), shardStartedAt + 1080000, 'ignore an invalid job timestamp');
  console.log('PASS: pgTAP reserves a two-minute capture margin and never extends its existing budget');
  const backend = fs.readFileSync(require.resolve('./backend.cjs'), 'utf8');
  const qualify = backend.split('async function qualify(')[1].split('function saveFailure(')[0];
  const parallel = backend.split('async function runHostedShard(')[1].split('async function recordMigrationDeadlock(')[0];
  assert.match(qualify,
    /const useDatabaseInit\s*=\s*!pinState\.qualificationOnly\s*&&\s*\(performance\s*\|\|\s*needsHostedDatabaseInit\(process\.env\)\);/,
    'pinned performance and classified hosted database jobs enable database init');
  assert.match(qualify,
    /guard\s*=\s*await imageGuard\(pins,\s*path\.join\(temp,\s*'runtime-image-pins\.json'\),\s*env,\s*useDatabaseInit\s*\?\s*databaseContainer\s*:\s*undefined,\s*\{/,
    'the classifier controls the init container passed to the image guard');
  assert.match(qualify,
    /if\s*\(useDatabaseInit\)\s*\{\s*summary\.databasePid1\s*=\s*await timed\('database-init',\s*\(\)\s*=>\s*verifyHostedDatabaseInit\(checked,\s*env,\s*databaseContainer\)\);\s*\}/,
    'the classifier controls the database PID 1 verification');
  assert(loadLaneConfig().exclude.includes('postgrest'), 'PostgREST is excluded during migration replay');
  assert.match(qualify, /if \(!restoreReplay\) await timed\('migrations'/, 'only fresh databases replay migrations');
  assert.match(qualify, /if \(restoreReplay && shard\.startsWith\('1\/'\)\) \{[\s\S]*?await timed\('database-replay-inventory', \(\) => verifyReplayInventoryGuard\(stackAdmin\)\);/,
    'inventory fixtures run on one restored shard');
  assert.match(qualify, /if \(restoreReplay\) await timed\('database-replay-service-bootstrap'/,
    'restored shards verify the shard JWT against both services');
  const replayExportIndex = qualify.indexOf("await timed('database-replay-export'");
  const performanceIndex = qualify.indexOf("await timed('performance'");
  assert(replayExportIndex !== -1 && replayExportIndex < performanceIndex,
    'seal the replay artifact before the performance run writes fixtures');
  const buildReboundIndex = qualify.indexOf("throw new Error('Disposable performance stack changed connection binding')");
  const buildSnapshotIndex = qualify.indexOf('integrationOid = await snapshotForIntegration()', buildReboundIndex);
  const integrationActivationIndex = qualify.indexOf("await timed('integration-database-activate'");
  assert(replayExportIndex < buildReboundIndex && buildReboundIndex < buildSnapshotIndex
    && buildSnapshotIndex < performanceIndex && performanceIndex < integrationActivationIndex,
    'the build snapshots after the restart and connection check, then activates the copy after k6');
  assert.match(qualify.slice(buildReboundIndex, buildSnapshotIndex),
    /if \(integrationPartition\) \{\s*await timed\('integration-database-init', \(\) => verifyHostedDatabaseInit\(checked, env, databaseContainer\)\);/,
    'the build verifies database init after the restart and before the snapshot');
  let previousIndex = -1;
  for (const step of [
    "await timed('database-replay-verify'",
    "await timed('database-replay-restore'",
    "await startStack('stack-start', lane.exclude)",
    "await timed('migrations'",
    "throw new Error('Applied migration stamps do not match the complete source inventory')",
    "await timed('database-replay-inventory'",
    "await timed('integration-stack-stop'",
    'const integrationExclude = lane.exclude.filter(service => !Object.hasOwn(integrationImages, service))',
    "await startStack('integration-stack-start', integrationExclude)",
    "await timed('database-replay-service-bootstrap'",
    'await timed(`pgtap:',
    'await timed(`integration:',
  ]) {
    const index = qualify.indexOf(step);
    assert(index > previousIndex, `Missing or out-of-order hosted shard step: ${step}`);
    previousIndex = index;
  }
  assert.match(qualify, /ok: false \}/);
  assert.match(qualify, /await timed\('migrations',[\s\S]*?migrationError = error;[\s\S]*?throw error;/, 'from-zero migration failure');
  assert.match(qualify, /await timed\(`pgtap:\$\{shard\}`,[\s\S]*?pgtapDeadline\(Date\.now\(\), env\.JOB_STARTED_AT\)[\s\S]*?\? runHostedShard\([\s\S]*?remaining, admin:[\s\S]*?: checked\(process\.execPath, \['scripts\/ci-hosted\/pgtap\.cjs'\], testEnv, remaining\(\)\);/, 'serial and parallel share the deadline');
  assert.match(parallel, /const runSerial = \(\) => checked\(process\.execPath, \['scripts\/ci-hosted\/pgtap\.cjs'\], testEnv, remaining\(\)\)/, 'serial fallback');
  assert.match(parallel, /await cloneHostedDatabases\(cloneAdmin, databases, created,[\s\S]*?\} finally \{/, 'clone creation failure');
  assert.match(parallel, /await checked\(process\.execPath,[\s\S]*?\}, remaining\(\), \{ logFile: groupLog \}\)/, 'worker execution deadline');
  assert.match(parallel, /results = await Promise\.allSettled\(workers\.map\([\s\S]*?Promise\.allSettled\(\[execute\('worker-0-serial', serial\)\]\);\s+const failures = \[setupResult, \.\.\.results, serialResult\]\.filter\(result => result\.status === 'rejected'\);\s+if \(failures\.length\) throw failures\[0\]\.reason;/, 'worker and pinned-phase rejections');
  assert.match(qualify, /if \(JSON\.stringify\(rows\.map[\s\S]*?throw new Error\('Incomplete pgTAP shard results'\);\s+summary\.pgtap = 'passed';\s+summary\.ok = true;/, 'shard success marker follows result validation');
  assert.match(qualify, /await backendLint\([\s\S]*?summary\.ok = summary\.lint\.ok;/, 'build success marker follows lint result');
  assert.match(qualify, /throw error;\s+\} finally \{\s+(?:\/\/[^\r\n]*\s+)?if \(started && \(!summary\.ok \|\| diagnostic\.failure\)\) \{\s+await captureDatabaseLog\(\{ project, env, logFile: 'ci-reports\/postgres-server\.log' \}\);\s+\}[\s\S]*?timed\('stack-stop'/, 'capture before stack teardown on failure only');
  assert.equal(qualify.match(/captureDatabaseLog\(/g).length, 1);
  console.log('PASS: build, serial, clone, worker exit, worker deadline and pinned-phase failures reach the capture guard');

  const project = `hosted-${'a'.repeat(16)}`;
  const secret = ['synthetic', 'private', 'value'].join(' ');
  const env = { SYNTHETIC_PASSWORD: secret, GITHUB_OUTPUT: path.join(temp, 'github-output') };
  const logFile = path.join(temp, 'postgres-server.log');
  const auth = 'Bearer ' + ['synthetic', 'fixture'].join('-');
  const sample = (...parts) => ['synthetic', ...parts, 'value'].join('-');
  const quote = value => `'${value.replaceAll("'", "''")}'`;
  const redacted = quote('[REDACTED]');
  const statement = '2026-01-01 00:00:00 UTC [42] STATEMENT:  ';
  const sqlCases = [
    [`CREATE ROLE example WITH LOGIN PASSWORD ${quote(sample("a'b"))};`, `CREATE ROLE example WITH LOGIN PASSWORD ${redacted};`],
    [`ALTER USER "example user" VALID UNTIL 'infinity' PASSWORD E'${sample('escape')}\\'more';`, `ALTER USER "example user" VALID UNTIL 'infinity' PASSWORD ${redacted};`],
    [`SELECT vault.create_secret(${quote(sample('vault'))}, 'example');`, `SELECT vault.create_secret(${redacted}, ${redacted});`],
    [`SELECT vault.update_secret(gen_random_uuid(), new_secret => ${quote(sample('update'))});`, 'SELECT vault.update_secret(gen_random_uuid(), new_secret => [REDACTED]);'],
    [`SELECT example(password => ${quote(sample("a'b", "c'd"))}, mode => 2);`, 'SELECT example(password => [REDACTED], mode => 2);'],
    ["SELECT 'text', '';", "SELECT 'text', '';"],
    [`EXECUTE ${quote(`SELECT crypt(${quote(sample("a'b"))})`)};`, `EXECUTE ${redacted};`],
    [`SELECT ${quote("ordinary 'quoted' text")};`, "SELECT 'ordinary ''quoted'' text';"],
    [`SELECT crypt(${quote(sample('crypt', 'x, y (z)'))}, gen_salt('bf'));`, `SELECT crypt(${redacted}, gen_salt(${redacted}));`],
    [`SELECT pgp_sym_encrypt(convert_from(data, 'UTF8'), $$${sample('cipher')}$$);`, `SELECT pgp_sym_encrypt(convert_from(data, ${redacted}), ${redacted});`],
    ...['request.jwt.claims', 'app.claims', 'app.jwt', 'app.token', 'app.secret', 'app.password'].map(setting => [
      `SELECT set_config('${setting}', ${quote(sample(setting))}::text, false);`,
      `SELECT set_config('${setting}', ${redacted}::text, false);`,
    ]),
    ["SELECT set_config('application_name', 'test suite', false);", "SELECT set_config('application_name', 'test suite', false);"],
    ["SELECT 'ordinary literal';", "SELECT 'ordinary literal';"],
  ].map(([raw, clean]) => [statement + raw, statement + clean]);
  sqlCases.push(
    [`DETAIL:  parameters: $1 = ${quote(sample("a'b"))}, $2 = ${quote(sample('line\n\tbreak'))}, $3 = NULL`, 'DETAIL:  parameters: [REDACTED]'],
    ['2026-01-01 00:00:00 UTC [42] ERROR:  password authentication failed', '2026-01-01 00:00:00 UTC [42] ERROR:  password authentication failed'],
  );
  const suffix = `early database log\n${'notice\n'.repeat(90)}${'界'.repeat(6000)}\n::warning::recovery started ${secret} ${auth}\n`;
  const rawLog = `${sqlCases.map(([raw]) => raw).join('\n')}\n${suffix}`;
  const printed = [];
  const captures = [];
  const warnings = [];
  const unavailableLog = path.join(temp, 'unavailable.log');
  const log = console.log;
  const warn = console.warn;
  try {
    console.log = message => printed.push(message);
    console.warn = message => warnings.push(message);
    await captureDatabaseLog({ project, env, logFile, execute: async (command, args, options) => {
      captures.push({ command, args, options });
      return rawLog;
    } });
    await captureDatabaseLog({ project, env, logFile: unavailableLog, execute: async () => { throw new Error(`unavailable ${secret}`); } });
  } finally { console.log = log; console.warn = warn; }
  assert.deepEqual(captures, [{ command: 'docker', args: ['logs', '--tail', '20000', '--timestamps', `supabase_db_${project}`],
    options: { env, timeout: 10000, quiet: true, includeStderr: true, printQuietFailure: false } }]);
  assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'postgres_log=true\n');
  assert.equal(fs.existsSync(unavailableLog), false);
  assert.deepEqual(warnings, ['Could not capture Postgres server log: unavailable [REDACTED]']);
  const expectedLog = `${sqlCases.map(([, clean]) => clean).join('\n')}\n${suffix.replace(secret, '[REDACTED]').replace(auth, '[REDACTED_AUTH]')}`;
  assert.equal(fs.readFileSync(logFile, 'utf8'), expectedLog);
  assert.equal(printed.length, 1);
  assert.match(printed[0], /\n\| ::warning::recovery started \[REDACTED\] \[REDACTED_AUTH\]$/);
  assert.ok(!printed[0].includes('early database log') && !printed[0].includes(secret) && !printed[0].includes(auth));
  const printedLines = printed[0].split('\n').slice(1);
  assert.ok(printedLines.length <= 80 && Buffer.byteLength(printedLines.map(line => line.slice(2)).join('\n')) <= 16384);
  assert.ok(!printed[0].includes('\uFFFD'), 'UTF-8 tail begins at a character boundary');
  console.log(`PASS: ${sqlCases.length} Postgres log cases, 20,000-line capture cap and an 80-line, 16 KiB printed tail`);
}

function checkDatabaseInputs() {
  const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const pending = ['scripts/ci-hosted/backend.cjs', 'scripts/ci-hosted/pgtap.cjs',
    'scripts/ci-hosted/docker-images.cjs', 'scripts/ci-hosted/database-result.cjs', 'scripts/tests/bootstrap/seed-pgtap-fixtures.js'];
  for (const { script } of loadBackendLocalPreSuiteCommands()) {
    const match = /^node ([a-zA-Z0-9_./-]+)$/.exec(manifest.scripts[script] || '');
    assert.ok(match, `Missing or unsupported database lint script: ${script}`); pending.push(match[1]);
  }
  const seen = new Set();
  while (pending.length) {
    const file = path.resolve(pending.pop());
    if (seen.has(file)) continue;
    seen.add(file); assert.equal(fs.existsSync(file), true, `Missing database input: ${file}`);
    for (const [, name] of fs.readFileSync(file, 'utf8').matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (name.startsWith('.')) {
        const base = path.resolve(path.dirname(file), name);
        const resolved = [base, `${base}.js`, `${base}.cjs`, `${base}.json`, path.join(base, 'index.js')].find(value => fs.existsSync(value) && fs.statSync(value).isFile());
        assert.ok(resolved, `Missing database import: ${name} in ${file}`);
        if (!resolved.endsWith('.json')) pending.push(resolved);
      } else if (!isBuiltin(name)) assert.ok(manifest.dependencies?.[name] || manifest.devDependencies?.[name], `Undeclared database dependency: ${name}`);
    }
  }
  for (const file of ['config/ci/cloud-pool-db-local.json', 'config/ci/deploy-cli-contract.json', 'config/ci/deploy-surfaces.json',
    'config/ci/pgtap-accepted-failures.json', 'config/ci/hosted-supabase-images.json', 'config/lint/db-lint-exceptions.json', 'supabase/config.toml']) assert.equal(fs.existsSync(file), true, file);
  console.log(`PASS: configured database commands and ${seen.size} transitive module inputs exist`);
}

const tapNames = new Set(['ok', 'extensions.ok', 'is']);
assert.deepEqual(discardedTapResults(`DO $fixture$
BEGIN
  PERFORM /* check */ "extensions".
    "ok"(true, 'sample');
  PERFORM (SELECT is('a', 'a', 'sample'));
  PERFORM set_config('test.setting', 'PERFORM ok(false)', true);
  -- PERFORM ok(false, 'comment');
END;
$fixture$;`, tapNames), [{ line: 3, name: 'extensions.ok' }, { line: 5, name: 'is' }]);
assert.deepEqual(discardedTapResults(`
CREATE FUNCTION pg_temp.check_one() RETURNS SETOF text AS $fixture$
BEGIN
  RETURN NEXT ok(true, 'sample');
END;
$fixture$ LANGUAGE plpgsql;
SELECT * FROM pg_temp.check_one();
DO $$ BEGIN PERFORM * FROM pg_temp.check_one(); END; $$;
`, tapNames), [{ line: 8, name: 'pg_temp.check_one' }]);

function checkExceptions(temp) {
  const settings = { file: 'synthetic.sql', assertions: ['first assertion', 'second assertion'],
    expires: '2026-12-01', reason: 'synthetic reason', owner: 'synthetic owner' };
  const config = path.join(temp, 'pgtap-exceptions.json');
  fs.writeFileSync(config, JSON.stringify([{ ...settings, assertions: ['duplicate', 'duplicate'] }]));
  assert.throws(() => loadExceptions(config), /Malformed pgTAP exception/);
  fs.writeFileSync(config, JSON.stringify([settings]));
  const entries = loadExceptions(config);
  assert.deepEqual(entries.map(row => row.assertion), settings.assertions);
  const [entry, second] = entries;
  const today = '2026-11-17';
  const assess = (text, status = 0, day = today) => assessFile(entry.file, { status, combined: text }, [entry], day);
  const failed = `1..1\n not ok 1 - ${entry.assertion}    +\n # Looks like you failed 1 test of 1`;
  const accepted = assess(failed);
  assert.equal(accepted.ok, true); assert.equal(accepted.accepted.length, 1);
  assert.equal(assess(failed, 0, '2026-12-02').ok, false);
  assert.match(assess(failed, 0, '2026-12-02').errors[0], /Expired/);
  for (const text of [`1..1\nok 1 - ${entry.assertion}`, '1..1\nnot ok 1 - different text', '']) {
    assert.equal(assess(text).ok, false); assert.match(assess(text).errors[0], /stale exception: remove it/);
  }
  for (const result of [assess(failed, 3), assess(`${failed}\nERROR: synthetic abort`), assess(failed.replace('1..1', '1..2')), assess(failed.replace('failed 1 test', 'failed 2 tests'))]) {
    assert.equal(result.ok, false); assert.equal(result.accepted.length, 0);
  }
  const assessBoth = (combined, day = today) => assessFile(entry.file, { status: 0, combined }, entries, day);
  const bothFailed = '1..2\nnot ok 1 - first assertion\nnot ok 2 - second assertion';
  assert.equal(assessBoth(bothFailed).ok, true);
  assert.deepEqual(assessBoth(bothFailed).accepted, entries);
  assert.deepEqual(assessBoth(bothFailed, '2026-12-02').failures.map(row => row.assertion), settings.assertions);
  const multiple = assessBoth('1..3\nnot ok 1 - first assertion\nnot ok 2 - second assertion\nnot ok 3 - unaccepted assertion');
  assert.equal(multiple.ok, false);
  assert.deepEqual(multiple.accepted, entries);
  assert.deepEqual(multiple.failures.map(row => row.assertion), ['unaccepted assertion']);
  for (const tap of [bothFailed.replace('not ok 2', 'ok 2'), failed]) {
    const stale = assessBoth(tap);
    assert.equal(stale.ok, false);
    assert.deepEqual(stale.accepted, [entry]);
    assert.deepEqual(stale.errors, ['stale exception: remove it: synthetic.sql: second assertion']);
  }
  const report = rows => [{ files: [{ file: entry.file, accepted: rows }] }];
  const evidence = exceptionEvidence(entries, report(multiple.accepted), today);
  assert.deepEqual(evidence.accepted.map(row => row.assertion), settings.assertions);
  assert.deepEqual(evidence.errors, []);
  const missing = exceptionEvidence(entries, report([entry]), today).errors;
  assert.equal(missing.length, 1);
  assert.ok(missing[0].endsWith(second.assertion));
  assert.equal(exceptionEvidence(entries, report(entries), '2026-12-02').accepted.length, 0);
  assert.equal(exceptionEvidence(entries, [], today).errors.length, 2);
  assert.equal(exceptionEvidence(entries, [...report(entries), ...report(entries)], today).errors.length, 2);
  console.log('PASS: assertion lists, exact matches, expiry, per-assertion staleness, SQL aborts and incomplete plans');
  return entry;
}
async function checkImages(pins) {
  const calls = [];
  const summary = { stages: [] };
  const [pin] = pins;
  const databaseRef = `${pin.mirror}/${pin.image}@${pin.digest}`;
  const fallbackRef = `public.ecr.aws/${pin.image}@${pin.digest}`;
  const pullRefs = () => calls.filter(([command]) => command === 'pull').map(args => args.at(-1));
  const timeout = Object.assign(new Error('Process exceeded 125000ms'), { failure: { timeout: true } });
  let pullErrors = [];
  const checked = async (_command, args) => {
    calls.push(args);
    const reference = args.at(-1);
    if (args[0] === 'pull' && pullErrors.length) throw pullErrors.shift();
    if (args[0] === 'image') return pins.find(p => reference.split('/').slice(1).join('/') === p.image + '@' + p.digest).image_id;
    return '';
  };
  const options = { env: {}, checked, timed: (name, action) => stage(summary, name, action), summary };
  const pulling = prepareImages(pins.map(p => ({ ...p })), options);
  assert.equal(pullRefs().length, pins.length, 'every pull starts before the first pull completes');
  await pulling;
  assert.deepEqual(pullRefs(), pins.map(p => 'ghcr.io/' + p.image + '@' + p.digest));
  assert.deepEqual(summary.images.map(row => row.served), pins.map(() => 'ghcr.io'));

  calls.length = 0;
  pullErrors = [timeout];
  await prepareImages([{ ...pin }], options);
  assert.deepEqual(pullRefs(), [databaseRef, fallbackRef]);
  assert.equal(summary.images[0].served, 'public.ecr.aws');
  assert.deepEqual(calls.at(-1), ['tag', pin.image_id, `public.ecr.aws/${pin.image}:${pin.cli_tag}`]);

  calls.length = 0;
  pullErrors = [Object.assign(new Error('docker pull failed'), { failure: { output: 'TLS handshake timeout' } })];
  await prepareImages([{ ...pin }], options);
  assert.deepEqual(pullRefs(), [databaseRef, fallbackRef]);

  calls.length = 0;
  pullErrors = [timeout, timeout];
  await assert.rejects(prepareImages([{ ...pin }], options), /Process exceeded/);
  assert.deepEqual(pullRefs(), [databaseRef, fallbackRef]);
  assert.equal(calls.length, 2);

  calls.length = 0;
  pullErrors = [new Error('failed to resolve reference: manifest unknown')];
  await assert.rejects(prepareImages([{ ...pin }], options), /manifest unknown/);
  assert.deepEqual(pullRefs(), [databaseRef]);

  calls.length = 0;
  await assert.rejects(prepareImages([{ ...pin, image_id: 'sha256:wrong' }], options), /Reviewed image ID mismatch/);
  assert.deepEqual(pullRefs(), [databaseRef]);
  assert.equal(calls.some(([command]) => command === 'tag'), false);

  calls.length = 0;
  pullErrors = [timeout];
  await assert.rejects(prepareImages([{ ...pin, image_id: 'sha256:wrong' }], options), {
    message: /Reviewed image ID mismatch/, classification: 'image ID mismatch',
  });
  assert.deepEqual(pullRefs(), [databaseRef, fallbackRef]);
  assert.equal(calls.some(([command]) => command === 'tag'), false);

  let finishLastPull;
  const lastPull = new Promise(resolve => { finishLastPull = resolve; });
  const lastPin = pins.at(-1);
  let settled = false;
  const failedPulls = prepareImages(pins.map(p => ({ ...p })), {
    ...options, async checked(command, args) {
      if (args[0] === 'pull' && args.at(-1).includes(pin.image)) throw new Error('synthetic exhausted pull');
      if (args[0] === 'pull' && args.at(-1).includes(lastPin.image)) await lastPull;
      return checked(command, args);
    },
  }).catch(error => { settled = true; throw error; });
  const rejected = assert.rejects(failedPulls, /synthetic exhausted pull/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'failed pulls still join their siblings');
  finishLastPull();
  await rejected;
  assert.equal(summary.images.length, pins.length - 1);

  const bound = pins.map(p => ({ ...p, runtimeId: p.image_id }));
  const create = (image, rules = bound) => rewrite('POST', '/containers/create', Buffer.from(JSON.stringify({ Image: image })), rules);
  for (const host of ['ghcr.io', 'public.ecr.aws']) {
    const image = host + '/' + pin.image + '@' + pin.digest;
    assert.equal(JSON.parse(create(image).body).Image, pin.image_id);
  }
  for (const host of ['ghcr.io.evil.example', 'evil.example/ghcr.io']) {
    const image = host + '/' + pin.image + '@' + pin.digest;
    assert.throws(() => create(image), /outside the reviewed digest set/);
    const route = '/images/' + encodeURIComponent(image) + '/json';
    assert.throws(() => rewrite('GET', route, Buffer.alloc(0), bound), /outside the reviewed digest set/);
    assert.equal(imageRequest('GET', route, Buffer.alloc(0), bound).reviewed, false);
  }
  assert.throws(() => create('ghcr.io/' + pin.image + '@sha256:' + '0'.repeat(64)));
  assert.throws(() => create(pin.image_id, [{ ...bound[0], runtimeId: 'sha256:' + '0'.repeat(64) }]));
  console.log('PASS: exact registry hosts, bounded digest pull fallback and verified image IDs');
}

async function checkDisposableFailures(inChild = false) {
  const secret = inChild ? process.env.FIXTURE_VALUE : randomBytes(12).toString('base64url');
  const derived = Buffer.from(secret).toString('base64url');
  const hidden = `fixture output from ?value=${secret}&derived=${derived} failed`;
  const fault = details => Object.assign(new Error(hidden), details);
  const ports = { apiPort: 15421, dbPort: 15422 };
  const values = {
    DATABASE_URL: `postgresql://postgres:${secret}@127.0.0.1:${ports.dbPort}/postgres`,
    DATABASE_URL_DIRECT: `postgresql://postgres:${secret}@127.0.0.1:${ports.dbPort}/postgres`,
    SUPABASE_URL: `http://127.0.0.1:${ports.apiPort}`,
    SUPABASE_ANON_KEY: secret, SUPABASE_SERVICE_ROLE_KEY: derived,
  };
  const fixtureEnv = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_TEMP: '/fixture',
    FIXTURE_VALUE: secret };
  const fixtureFs = {
    mkdirSync() {}, writeFileSync() {}, rmdirSync() {}, symlinkSync() {}, cpSync() {}, existsSync: () => false, readdirSync: () => [],
    readFileSync(file) {
      if (file.endsWith('project')) return 'journey-' + '0'.repeat(16);
      if (file.endsWith('connection.env')) return Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n');
      return '{"denied":0}';
    },
  };
  const backend = {
    ...require('./backend.cjs'),
    completePins: () => true, hostedStackPorts: async () => ports, installHostedCli: async () => {},
    writeHostedStackConfig() {}, imageGuard: async () => ({ env: {}, child: { kill() {} }, policyFile: 'fixture' }),
    migrationInventory: () => [], verifyHostedDatabaseInit: async () => {}, disableHostedAutovacuum: async () => {}, configureHostedDatabase: async () => {},
    prepareHostedTmpfsVolume: async () => ({ enabled: false, reason: 'fixture', cleanup: async () => ({ removed: true, method: 'noop' }) }),
    cleanupHostedTmpfsDir: async () => ({ removed: true, method: 'noop' }),
    configureHostedEphemeralTuning: async () => ({}),
  };
  const flags = { status: null, signal: 'SIGTERM' };
  const fetchOk = async () => new Response();
  const settings = { loadLaneConfig: () => ({ exclude: ['postgrest'], psqlClientMajor: 17 }),
    readSupabaseConfig: () => ({ major: 17 }) };
  const stack = { stackEnvironment: data => data, checkDockerBindings() {} };
  const cliRun = async (_command, args) => args[0] === 'status' ? JSON.stringify(values) : '';
  const edgeJwt = require('../ops/workspace/edge-db-jwt.js');
  class Client {
    async connect() {}
    async query(sql) {
      if (sql.startsWith('SELECT to_regclass')) return { rows: [{ history: null }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }
    async end() {}
  }
  function evaluate(file, command, { args = [], dependencies = {}, fetch = fetchOk, useProcess = false,
    clock = performance, signals = AbortSignal } = {}) {
    const filename = path.join(__dirname, file);
    const fallback = createRequire(filename);
    const module = { exports: {} };
    const processStub = { cwd: process.cwd, argv: ['node', filename, command, ...args], platform: 'linux', env: { ...fixtureEnv } };
    const errors = [];
    const logs = [];
    const requires = { 'node:fs': fixtureFs, './backend.cjs': backend, './images.cjs': {
      async prepareImages(requested, { summary }) {
        summary.images = requested.map(pin => ({ served: pin.mirror }));
      },
    },
      './process.cjs': { run: cliRun }, '../ci/nightly-local.cjs': stack, '../ops/ci/cloud-pool-db-local.js': settings,
      '../ops/workspace/edge-db-jwt.js': { ...edgeJwt, isJwtSignedWithSecret: () => true }, pg: { Client }, ...dependencies };
    const requireStub = id => Object.hasOwn(requires, id) ? requires[id] : fallback(id);
    if (command) requireStub.main = module;
    if (useProcess) process.argv = processStub.argv;
    const run = runInNewContext(fs.readFileSync(filename, 'utf8'), {
      module, require: requireStub, process: useProcess ? process : processStub, Buffer, URL, AbortSignal: signals,
      performance: clock, fetch, __dirname,
      console: useProcess ? console : {
        log(...args) { logs.push(format(...args)); },
        error(...args) { errors.push(format(...args)); },
      },
    }, { filename });
    return { run, errors, logs, processStub, exports: module.exports };
  }
  async function expectFailure(file, command, expected, options) {
    const { run, errors, logs, processStub } = evaluate(file, command, options);
    await run;
    assert.equal(processStub.exitCode, 1);
    assert.equal(errors.some(line => [secret, derived, '?value=', 'fixture output from'].some(value => line.includes(value))), false);
    assert.equal(logs.some(line => [secret, derived, '?value=', 'fixture output from'].some(value => line.includes(value))), false);
    const prefix = file === 'disposable-backend.cjs' ? 'Disposable backend: ' : 'FieldOps fixture: ';
    assert.deepEqual(errors, expected.map(line => prefix + line));
  }
  const withBackend = overrides => ({ './backend.cjs': { ...backend, ...overrides } });
  const withRun = execute => ({ './process.cjs': { async run(command, args, options) {
    await execute(command, args, options);
    return cliRun(command, args);
  } } });
  const installer = fetch => evaluate('backend.cjs', null, { fetch }).exports.installHostedCli;
  const pins = require('../../config/ci/hosted-supabase-images.json').concat(readHostedIntegrationPins());
  const [first, second] = pins;
  const prepare = {
    './images.cjs': { prepareImages },
    ...withBackend({ installHostedCli: installer(async () => new Response(hidden, { status: 503 })) }),
    './process.cjs': { async run(command, args, options) {
      if (command === 'docker' && args[0] === 'pull') {
        if (args.at(-1).includes(first.image + '@')) {
          return run(process.execPath, ['-e', "process.stdout.write(process.env.FIXTURE_VALUE); process.stderr.write(Buffer.from(process.env.FIXTURE_VALUE).toString('base64url')); process.exitCode = 19;"],
            { ...options, env: { ...options.env, FIXTURE_VALUE: secret } });
        }
        if (args.at(-1).includes(second.image + '@')) throw fault(flags);
      }
      if (args[0] === 'image') return pins.find(pin => args.at(-1).endsWith(pin.image + '@' + pin.digest)).image_id;
      return cliRun(command, args);
    } },
  };
  if (inChild) {
    await evaluate('disposable-backend.cjs', 'start', { dependencies: prepare, useProcess: true }).run;
    return;
  }
  // Capture the OS process streams, including output written by the real process helper.
  const child = spawnSync(process.execPath, [__filename, '--disposable-failure-fixture'], {
    encoding: 'utf8', timeout: 15_000, env: { ...fixtureEnv, PATH: process.env.PATH, HOME: process.env.HOME },
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 1);
  const output = child.stdout + child.stderr;
  assert.equal([secret, derived, '?value=', 'fixture output from'].some(value => output.includes(value)), false,
    'disposable backend leaked a synthetic value into process output');
  assert.equal(child.stdout, '');
  assert.deepEqual(child.stderr.trim().split('\n'), [
    'Disposable backend: prepare: CLI install failed: HTTP 503',
    `Disposable backend: prepare: image ${first.image} failed: docker exit 19`,
    `Disposable backend: prepare: image ${second.image} failed: docker signal SIGTERM`,
  ]);
  for (const [step, cause, options] of [
    ['prepare: configuration', 'validation failed', { dependencies: withBackend({ completePins: () => false }) }],
    ['prepare: workspace', 'EACCES', { dependencies: { 'node:fs': { ...fixtureFs, mkdirSync() { throw fault({ code: 'EACCES' }); } } } }],
    ['prepare: ports', 'port exhaustion', { dependencies: withBackend({ hostedStackPorts: () => hostedStackPorts(async () => false) }) }],
    ['prepare: Docker data root', 'docker exit 1', { dependencies: withRun(() => { throw fault({ status: 1 }); }) }],
    ['prepare: CLI install', 'checksum mismatch', { dependencies: withBackend({ installHostedCli: installer(async () => new Response(hidden)) }) }],
    ['prepare: CLI install', 'timeout', { dependencies: withBackend({ installHostedCli: installer(async () => { throw fault({ name: 'TimeoutError' }); }) }) }],
    ['start: stack configuration', 'ENOSPC', { dependencies: withBackend({ writeHostedStackConfig() { throw fault({ code: 'ENOSPC' }); } }) }],
    ['start: database stack', 'supabase signal SIGTERM', { dependencies: withRun((_, args) => { if (args[0] === 'start') throw fault(flags); }) }],
    ['start: database stack', 'docker exit 4', { dependencies: {
      '../ci/nightly-local.cjs': { ...stack, checkDockerBindings(_, query) { query('docker', ['ps']); } },
      'node:child_process': { execFileSync(_, __, options) {
        assert.equal(options.stdio?.join(','), 'ignore,pipe,pipe');
        throw fault({ status: 4, stderr: Buffer.from(hidden) });
      } },
    } }],
    ['start: from-zero migration replay', 'supabase timeout', { dependencies: withRun((_, args) => { if (args[0] === 'migration') throw fault({ code: 'ETIMEDOUT' }); }) }],
    ['start: PostgREST stack', 'supabase exit 23', { dependencies: withRun((_, args) => { if (args[0] === 'stop') throw fault({ status: 23 }); }) }],
    ['start: Auth and REST health', 'HTTP 502', { fetch: async () => new Response(hidden, { status: 502 }) }],
    ['start: connection binding', 'EACCES', { dependencies: { 'node:fs': { ...fixtureFs, writeFileSync(file) {
      if (file.endsWith('connection.env')) throw fault({ code: 'EACCES' });
    } } } }],
  ]) {
    await expectFailure('disposable-backend.cjs', 'start', [`${step} failed: ${cause}`], options);
  }

  const signer = 'ui-resource-download';
  const renderer = 'label-renderer';
  const designer = 'label-designer-assets';
  const signerArgs = ['--download-signer'];
  const rendererArgs = [...signerArgs, designer, renderer];
  const signerUrl = `${values.SUPABASE_URL}/functions/v1/${signer}`;
  const rendererUrl = `${values.SUPABASE_URL}/functions/v1/${renderer}`;
  const { dev_smoke: { [signer]: smoke, [renderer]: rendererSmoke } } = require('../../config/edge/functions.json');
  const { exclude } = loadLaneConfig();
  const signerPins = pins.filter(pin => pin.role !== 'mailpit');
  const setDottedField = (field, value) => {
    const output = {};
    const parts = String(field).split('.').filter(Boolean);
    if (!parts.length) return output;
    let current = output;
    parts.slice(0, -1).forEach(part => { current[part] = {}; current = current[part]; });
    current[parts.at(-1)] = value;
    return output;
  };
  const signerHealth = () => Response.json(setDottedField(smoke.field, smoke.value), { status: smoke.status });
  async function startWithEdge(args) {
    const observed = { prepared: [], guarded: [], config: [], starts: [], copied: [], health: [], database: [] };
    const startup = evaluate('disposable-backend.cjs', 'start', {
      args,
      dependencies: {
        ...withBackend({
          writeHostedStackConfig(_workdir, _project, _ports, _major, config) {
            observed.config.push(...config);
          },
          async imageGuard(requested, _file, env) {
            observed.guarded.push(...requested);
            observed.env = env;
            const guard = await backend.imageGuard();
            return { ...guard, env };
          },
        }),
        ...withRun((_, args, options) => {
          if (args[0] === 'exec') observed.database.push(args.at(-1));
          if (args[0] !== 'start') return;
          observed.starts.push(args[args.indexOf('-x') + 1].split(','));
          assert.equal(options.env.EDGE_SUPABASE_URL, 'http://kong:8000');
          assert.equal(options.env.EDGE_PUBLIC_SUPABASE_URL, values.SUPABASE_URL);
        }),
        './images.cjs': { async prepareImages(requested, { cacheRoot, summary }) {
          observed.prepared.push(...requested);
          observed.cacheRoot = cacheRoot;
          summary.images = requested.map((pin, index) => ({ served: index === 0 ? 'cache' : pin.mirror }));
        } },
        '../ops/ci/cloud-pool-db-local.js': { ...settings, loadLaneConfig },
        pg: { Client: class extends Client {
          query(sql, bindings) {
            if (sql.includes('upsert_label_provider_settings_v1')) observed.providerBindings = bindings;
            if (sql.includes('resolve_label_renderer_edge_config_v1')) return { rows: [{ state: 'ready' }] };
            return super.query(sql);
          }
        } },
        'node:fs': {
          ...fixtureFs,
          cpSync(source) { observed.copied.push(source); },
          writeFileSync(file, contents, options) {
            if (file.endsWith('connection.env')) observed.connection = contents;
            if (file.endsWith('label-worker.jwt')) observed.workerCredential = { contents, options };
          },
        },
      },
      async fetch(url, options) {
        observed.health.push(url);
        if (url === rendererUrl) {
          assert.equal(options.method, rendererSmoke.method);
          assert.equal(options.redirect, 'error');
          assert(options.headers.authorization === `Bearer ${observed.env.LABEL_RENDERER_GATEWAY_JWT}`);
          assert(options.headers.apikey === values.SUPABASE_ANON_KEY);
          assert.equal(options.headers['x-masarx-renderer-token'], undefined);
          assert.equal(observed.connection, undefined);
          return Response.json(setDottedField(rendererSmoke.field, rendererSmoke.value), { status: rendererSmoke.status });
        }
        if (url !== signerUrl) return fetchOk();
        assert.equal(options.method, smoke.method);
        assert.equal(options.redirect, 'error');
        return signerHealth();
      },
    });
    await startup.run;
    return { ...observed, logs: startup.logs, errors: startup.errors };
  }
  const observed = await startWithEdge(signerArgs);
  assert.equal(observed.errors.length, 0, 'Signer-enabled disposable backend should start');
  assert(signerPins.some(pin => pin.role === 'edge-runtime'));
  assert(signerPins.some(pin => pin.role === 'storage'));
  assert.equal(observed.cacheRoot, fixtureEnv.RUNNER_TEMP, 'Disposable backend must use the workflow image archive directory');
  assert.deepEqual(observed.prepared, signerPins);
  assert.deepEqual(observed.guarded, signerPins);
  assert.deepEqual(observed.starts, [exclude, exclude.filter(service => !['postgrest', 'edge-runtime'].includes(service))]);
  assert.deepEqual(observed.copied, ['_shared', signer].map(name => path.join('supabase', 'functions', name)));
  const config = observed.config.join('\n');
  assert(/^\[edge_runtime\]\nenabled = true\n/m.test(config), 'Edge Runtime must be enabled');
  assert(/^\[edge_runtime\.secrets\]\nEDGE_SUPABASE_URL = "env\(EDGE_SUPABASE_URL\)"\nEDGE_PUBLIC_SUPABASE_URL = "env\(EDGE_PUBLIC_SUPABASE_URL\)"\n/m.test(config),
    'Edge Runtime must receive both gateway URLs');
  assert(/^\[functions\.ui-resource-download\]\nverify_jwt = false$/m.test(config), 'Signer must handle its own JWT validation');
  assert.deepEqual(observed.health, [values.SUPABASE_URL + '/auth/v1/health', values.SUPABASE_URL + '/rest/v1/', signerUrl]);
  assert(observed.logs.includes(`Disposable backend image archives: 1/${signerPins.length} loaded from cache`));
  assert(observed.logs.includes('Disposable backend ready'));
  assert.equal(observed.logs.some(line => [secret, derived].some(value => line.includes(value))), false);

  for (const [response, cause] of [
    [() => new Response(hidden, { status: 502 }), 'HTTP 502'],
    [() => Response.json(setDottedField(smoke.field, hidden), { status: smoke.status }), 'validation failed'],
  ]) {
    await expectFailure('disposable-backend.cjs', 'start', [`start: download signer health failed: ${cause}`], {
      args: signerArgs, fetch: async url => url === signerUrl ? response() : fetchOk(),
    });
  }
  console.log('PASS: disposable signer uses pinned Edge and Storage images, shares the browser gateway, and reports redacted health failures');

  const rendered = await startWithEdge(rendererArgs);
  assert.deepEqual(rendered.errors, []);
  assert.deepEqual(rendered.starts, observed.starts);
  assert.deepEqual(rendered.copied, ['_shared', signer, designer, renderer].map(name => path.join('supabase', 'functions', name)));
  const rendererConfig = rendered.config.join('\n');
  assert(/^\[functions\.label-designer-assets\]\nverify_jwt = false$/m.test(rendererConfig));
  assert(/^\[functions\.label-renderer\]\nverify_jwt = true$/m.test(rendererConfig));
  assert.equal(rendered.env.EDGE_REQUIRE_DB_JWT, '1');
  const stackSecret = JSON.parse(rendered.config.find(line => line.startsWith('jwt_secret = ')).slice('jwt_secret = '.length));
  const rendererKey = rendered.env.LABEL_RENDERER_SIGNING_KEY;
  assert(/^[a-f0-9]{64}$/.test(rendererKey) && rendererKey !== stackSecret);
  for (const [name, role] of [
    ['LABEL_RENDERER_GATEWAY_JWT', 'edge_renderer_gateway_role'],
    ['LABEL_RENDERER_DB_JWT', 'edge_label_renderer_role'],
  ]) {
    const jwt = rendered.env[name];
    assert(edgeJwt.isJwtSignedWithSecret(jwt, stackSecret));
    const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url'));
    assert.equal(claims.role, role);
    assert.equal(claims.exp - claims.iat, 3600);
    assert(!rendered.connection.includes(jwt) && !rendered.logs.some(line => line.includes(jwt)));
  }
  for (const name of ['LABEL_RENDERER_SIGNING_KEY', 'LABEL_RENDERER_GATEWAY_JWT', 'LABEL_RENDERER_DB_JWT', 'EDGE_REQUIRE_DB_JWT']) {
    assert(rendered.config.includes(`${name} = "env(${name})"`));
    assert(!Object.hasOwn(observed.env, name));
  }
  assert(!rendered.connection.includes(rendererKey) && !rendered.logs.some(line => line.includes(rendererKey)));
  assert.deepEqual(rendered.health, [...observed.health, rendererUrl]);
  assert(rendered.logs.includes('Label renderer health: PASS'));
  assert(rendered.logs.includes('Disposable backend ready'));
  const timeout = async () => { throw fault({ name: 'TimeoutError' }); };
  const counters = { gatewayTimeouts: 1, workerBootFailures: 2, workerShutdowns: 0, edgeExits: 1, gatewayExits: 0 };
  for (const [phase, status, response, cause, captureFails] of [
    ['await-headers', undefined, timeout, 'timeout'],
    ['read-json', rendererSmoke.status, () => ({ status: rendererSmoke.status, json: timeout }), 'timeout'],
    ['cancel-body', 502, () => ({ status: 502, body: { cancel: timeout } }), 'timeout'],
    ['await-headers', undefined, timeout, 'timeout', true],
    ['check-status', undefined, () => ({ status: hidden }), 'validation failed'],
    ['check-status', 502, () => new Response(hidden, { status: 502 }), 'HTTP 502'],
    ['check-body', rendererSmoke.status, () => Response.json(setDottedField(rendererSmoke.field, hidden), { status: rendererSmoke.status }), 'validation failed'],
  ]) {
    const order = [];
    const probes = [];
    let now = 123;
    const elapsedMs = cause === 'timeout' ? 5003 : 37;
    const details = { phase, elapsedMs, status, ...(!captureFails && counters) };
    await expectFailure('disposable-backend.cjs', 'start', [
      `label renderer probe ${JSON.stringify(details)}`,
      `start: label renderer health failed: ${cause}`,
    ], {
      args: rendererArgs, clock: { now: () => now }, signals: { timeout: ms => ms },
      async fetch(url, options) {
        if (url !== rendererUrl) return url === signerUrl ? signerHealth() : fetchOk();
        probes.push(options.signal);
        now += elapsedMs;
        return response();
      },
      dependencies: {
        ...withBackend({ async imageGuard() {
          return { ...await backend.imageGuard(), child: { kill() { order.push('cleanup'); } } };
        } }),
        'node:fs': { ...fixtureFs, writeFileSync(file) {
          if (file.endsWith('connection.env')) order.push('connection');
        } },
        './stack-diagnostics.cjs': { async captureIntegrationEdge({ project, since }) {
          assert.match(project, /^journey-[a-f0-9]{16}$/);
          order.push('capture');
          now += 2000;
          if (captureFails) throw fault();
          const privateData = `${rendererUrl}?${hidden}`;
          return {
            edge: { status: privateData }, gateway: { health: hidden },
            gatewayLogs: [{ at: since, kind: 'upstream_timeout' }, { at: since, kind: privateData }],
            edgeLogs: [{ at: since, kind: 'worker_boot' }, { at: since, kind: 'worker_boot' },
              { at: '2000-01-01T00:00:00Z', kind: 'worker_shutdown' }],
            lifecycle: [{ service: 'edge', action: 'die' }, { service: 'gateway', action: hidden }],
          };
        } },
      },
    });
    assert.deepEqual(probes, [5000]);
    assert.deepEqual(order, ['capture', 'cleanup']);
  }
  // The workflow runs stop even when start never published a connection file.
  const teardown = [];
  const stopped = evaluate('disposable-backend.cjs', 'stop', { dependencies: {
    'node:fs': { ...fixtureFs, existsSync: file => ['disposable-backend', 'started', 'network'].includes(path.basename(file)),
      rmSync() { teardown.push('remove'); } },
    ...withRun((_, args) => teardown.push(args[0])),
  } });
  await stopped.run;
  assert.deepEqual(stopped.errors, []);
  assert.deepEqual(teardown, ['stop', 'ps', 'volume', 'network', 'remove']);
  assert.deepEqual(stopped.logs, ['Disposable backend teardown: PASS']);

  // A replay restore pre-creates its database volume with bind mount options. Docker volume prune skips
  // volumes with mount options, so `supabase stop --no-backup` leaves that volume behind (#2657).
  const stopReplay = (extraVolumes = []) => {
    const project = 'journey-' + '0'.repeat(16);
    const volumes = new Map([
      [`supabase_db_${project}`, { options: true, tmpfs: true }],
      [`supabase_config_${project}`, { options: false }],
      ...extraVolumes.map(name => [name.replace('PROJECT', project), { options: true, tmpfs: name.startsWith('tmpfs:') }]),
    ]);
    const calls = [];
    const result = evaluate('disposable-backend.cjs', 'stop', { dependencies: {
      'node:fs': { ...fixtureFs,
        existsSync: file => ['disposable-backend', 'started', 'network', 'shm-volume.json'].includes(path.basename(file)),
        readFileSync: file => file.endsWith('shm-volume.json')
          ? JSON.stringify({ shmDir: '/dev/shm/masarx-pgdata-fixture', image: 'fixture' }) : fixtureFs.readFileSync(file),
        rmSync() { calls.push('remove workspace'); } },
      ...withBackend({ async cleanupHostedTmpfsDir() {
        calls.push('remove tmpfs directory');
        return { removed: true, method: 'direct' };
      } }),
      './process.cjs': { async run(command, args) {
        calls.push([path.basename(command), ...args].join(' ').replaceAll(project, 'PROJECT'));
        if (args[0] === 'stop') {
          for (const [name, volume] of volumes) if (!volume.options) volumes.delete(name);
        } else if (args[0] === 'volume' && args[1] === 'ls') {
          const tmpfsOnly = args.includes('label=com.masarx.ci.tmpfs=true');
          return [...volumes].filter(([, volume]) => !tmpfsOnly || volume.tmpfs).map(([name]) => name).join('\n');
        } else if (args[0] === 'volume' && args[1] === 'rm') {
          assert(volumes.delete(args[2]), 'removed an unknown volume');
        } else if (args[0] === 'network' && args[1] === 'ls') return project + '\n';
        return '';
      } },
    } });
    return { ...result, calls, project };
  };
  const projectFilter = '--filter label=com.supabase.cli.project=PROJECT';
  const replayStop = stopReplay();
  await replayStop.run;
  assert.deepEqual(replayStop.errors, []);
  assert.equal(replayStop.processStub.exitCode, undefined);
  assert.deepEqual(replayStop.calls, [
    `supabase stop --workdir ${path.join('/fixture', 'disposable-backend')} --no-backup`,
    `docker ps --all ${projectFilter} --quiet`,
    `docker volume ls ${projectFilter} --filter label=com.masarx.ci.tmpfs=true --quiet`,
    'docker volume rm supabase_db_PROJECT',
    `docker volume ls ${projectFilter} --quiet`,
    'docker network ls --format {{.Name}}',
    'docker network rm PROJECT',
    'remove tmpfs directory',
    'remove workspace',
  ]);
  assert.deepEqual(replayStop.logs, ['Disposable backend teardown: PASS']);
  // Every remaining project volume still fails teardown, and the failure names the phase but no resource.
  for (const [extra, phase] of [['supabase_storage_PROJECT', 'volume check'], ['tmpfs:PROJECT', 'database tmpfs volume']]) {
    const leftover = stopReplay([extra]);
    await leftover.run;
    assert.equal(leftover.processStub.exitCode, 1);
    assert.deepEqual(leftover.errors, [`Disposable backend: stop: ${phase} failed: validation failed`]);
    assert.equal(leftover.calls.filter(call => call.startsWith('docker volume rm')).length, phase === 'volume check' ? 1 : 0);
    assert(!leftover.calls.includes('remove workspace') && !leftover.calls.includes('remove tmpfs directory'));
    assert.deepEqual(leftover.logs, []);
  }
  console.log('PASS: disposable replay teardown removes only its RAM-backed volume and reports the failed stop phase');
  await expectFailure('disposable-backend.cjs', 'start', ['prepare: configuration failed: validation failed'], {
    args: [renderer, 'unregistered-function'],
  });
  console.log('PASS: disposable renderer keeps gateway verification, uses scoped credentials and reports redacted health failures');
  console.log('PASS: renderer timeouts distinguish headers, JSON and cancellation before cleanup with one five-second probe');

  const worker = await startWithEdge([...rendererArgs, 'api-caller']);
  assert.deepEqual(worker.errors, []);
  const invokeUrl = 'http://kong:8000/functions/v1/label-renderer';
  assert(worker.database.includes(`ALTER DATABASE postgres SET app.local_label_renderer_url = '${invokeUrl}'`));
  assert.equal(worker.providerBindings[0], invokeUrl);
  assert(worker.providerBindings[1] === worker.env.LABEL_RENDERER_GATEWAY_JWT);
  assert.match(worker.config.join('\n'), /^\[functions\.api-caller\]\nverify_jwt = true$/m);
  assert.equal(worker.env.EDGE_ENVIRONMENT, 'local');
  assert.equal(worker.env.EDGE_INTERNAL_CALLER_ROLES, 'edge_api_caller_role');
  const workerJwt = worker.env.API_CALLER_DB_JWT;
  const workerStackSecret = JSON.parse(worker.config.find(line => line.startsWith('jwt_secret = ')).slice('jwt_secret = '.length));
  assert(edgeJwt.isJwtSignedWithSecret(workerJwt, workerStackSecret));
  assert.equal(JSON.parse(Buffer.from(workerJwt.split('.')[1], 'base64url')).role, 'edge_api_caller_role');
  assert(worker.workerCredential.contents === workerJwt);
  assert.equal(worker.workerCredential.options.mode, 0o600);
  assert.equal(worker.workerCredential.options.flag, 'wx');
  assert.equal(rendered.workerCredential, undefined);
  assert(!worker.connection.includes(workerJwt) && !worker.logs.some(line => line.includes(workerJwt)));
  console.log('PASS: disposable API Caller uses the exact local renderer target and keeps its JWT out of browser configuration');

  await expectFailure('fieldops-fixture.cjs', 'seed', ['seed: connect to disposable fixture failed: ECONNREFUSED'], {
    dependencies: { pg: { Client: class extends Client { async connect() { throw fault({ code: 'ECONNREFUSED' }); } } } },
  });
  await expectFailure('fieldops-fixture.cjs', 'seed', ['seed: begin transaction failed: SQLSTATE 57P01'], {
    dependencies: { pg: { Client: class extends Client { async query() { throw fault({ code: '57P01', severity: 'FATAL' }); } } } },
  });

  // Disposable backend replay reuse: positive round-trip and fail-closed rejection on tamper/stale/wrong commit.
  const replayTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'disposable-replay-'));
  try {
    const replayDir = path.join(replayTemp, 'database-replay');
    fs.mkdirSync(replayDir, { mode: 0o700 });
    const migrationFiles = fs.readdirSync(path.resolve('supabase/migrations')).filter(name => name.endsWith('.sql')).sort();
    const expectedVersions = migrationInventory(migrationFiles);
    const dbPin = pins.find(pin => pin.role === 'database');
    const headCommit = 'e'.repeat(40);
    const replayBinding = buildReplayBinding({
      commit: headCommit, runId: '777', migrationSource: path.resolve('supabase/migrations'),
      migrationFiles, image: dbPin.image_id,
    });
    fs.writeFileSync(path.join(replayDir, 'postgres.tar.gz'), 'synthetic-replayed-volume');
    const replaySha = await writeManifest(replayDir, replayBinding);
    const replayCalls = { restored: [], cliCommands: [] };
    const replayEnv = {
      ...fixtureEnv, RUNNER_TEMP: replayTemp, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: headCommit, GITHUB_RUN_ID: '777',
      DATABASE_REPLAY_REQUESTED: 'true', DATABASE_REPLAY_SHA256: replaySha,
    };
    const runReplayCase = async (envOverrides = {}, bindingOverride = null) => {
      replayCalls.restored.length = 0;
      replayCalls.cliCommands.length = 0;
      const filename = path.join(__dirname, 'disposable-backend.cjs');
      const fallback = createRequire(filename);
      const mod = { exports: {} };
      const processStub = { cwd: process.cwd, argv: ['node', filename, 'start'], platform: 'linux', env: { ...replayEnv, ...envOverrides } };
      const errors = [];
      const logs = [];
      const replayModule = fallback('./database-replay.cjs');
      const requires = {
        'node:fs': {
          ...fixtureFs,
          readdirSync: dir => String(dir).endsWith(path.join('supabase', 'migrations')) ? migrationFiles : [],
        },
        './backend.cjs': { ...backend, migrationInventory },
        './target-policy.cjs': { git: () => headCommit + '\n' },
        './database-replay.cjs': {
          ...replayModule,
          ...(bindingOverride ? { buildReplayBinding: () => bindingOverride } : {}),
          restoreReplayVolume: async args => { replayCalls.restored.push(args); },
        },
        './images.cjs': {
          async prepareImages(requested, { summary }) {
            for (const pin of requested) pin.runtimeId = pin.image_id;
            summary.images = requested.map(pin => ({ served: pin.mirror }));
          },
        },
        './process.cjs': {
          async run(_cmd, args) {
            replayCalls.cliCommands.push(args[0]);
            return cliRun(_cmd, args);
          },
        },
        '../ci/nightly-local.cjs': stack,
        '../ops/ci/cloud-pool-db-local.js': settings,
        '../ops/workspace/edge-db-jwt.js': { ...edgeJwt, isJwtSignedWithSecret: () => true },
        pg: { Client: class extends Client {
          async query(sql) {
            if (sql.includes('SELECT version FROM supabase_migrations.schema_migrations')) {
              return { rows: expectedVersions.map(version => ({ version })), rowCount: expectedVersions.length };
            }
            return super.query(sql);
          }
        } },
      };
      const requireStub = id => Object.hasOwn(requires, id) ? requires[id] : fallback(id);
      requireStub.main = mod;
      const exec = runInNewContext(fs.readFileSync(filename, 'utf8'), {
        module: mod, require: requireStub, process: processStub, Buffer, URL, AbortSignal, fetch: fetchOk, __dirname,
        console: { log(...a) { logs.push(format(...a)); }, error(...a) { errors.push(format(...a)); } },
      }, { filename });
      await exec;
      return { exitCode: processStub.exitCode, errors, logs };
    };

    const ok = await runReplayCase();
    assert.equal(ok.exitCode, undefined);
    assert.deepEqual(ok.errors, []);
    assert.equal(replayCalls.restored.length, 1);
    assert.match(replayCalls.restored[0].volume, /^supabase_db_journey-[a-f0-9]{16}$/);
    assert.equal(replayCalls.cliCommands.includes('migration'), false, 'replay restore must skip cold migration up');
    assert(ok.logs.some(line => line.includes('Disposable backend replay restored:')));

    const nonDispatch = await runReplayCase({ GITHUB_EVENT_NAME: 'merge_group' });
    assert.equal(nonDispatch.exitCode, undefined);
    assert.deepEqual(nonDispatch.errors, []);
    assert.equal(replayCalls.restored.length, 0);
    assert.equal(replayCalls.cliCommands.includes('migration'), true, 'non-dispatch event must stay on cold migration path');
    assert(nonDispatch.logs.some(line => line.includes('Disposable backend replay:')));

    const wrongCommit = await runReplayCase({ GITHUB_SHA: 'f'.repeat(40) });
    assert.equal(wrongCommit.exitCode, 1);
    assert.equal(replayCalls.restored.length, 0);
    assert.equal(replayCalls.cliCommands.includes('start'), false);

    const staleMigrations = await runReplayCase({}, { ...replayBinding, migrations: '0'.repeat(64) });
    assert.equal(staleMigrations.exitCode, 1);
    assert.equal(replayCalls.restored.length, 0);
    assert.equal(replayCalls.cliCommands.includes('start'), false);

    const staleConfig = await runReplayCase({}, { ...replayBinding, config: '1'.repeat(64) });
    assert.equal(staleConfig.exitCode, 1);
    assert.equal(replayCalls.restored.length, 0);
    assert.equal(replayCalls.cliCommands.includes('start'), false);

    fs.appendFileSync(path.join(replayDir, 'postgres.tar.gz'), 'tampered');
    const tampered = await runReplayCase();
    assert.equal(tampered.exitCode, 1);
    assert.equal(replayCalls.restored.length, 0);
    assert.equal(replayCalls.cliCommands.includes('start'), false);
    console.log('PASS: disposable backend verifies and restores replay archive, skips cold migrations, and fails closed on wrong commit, stale migrations/config or tampered payload');
  } finally {
    fs.rmSync(replayTemp, { recursive: true, force: true });
  }
}

async function main() {
  const waited = [];
  const settings = ['on', 'off'];
  await waitForCronPause({ query: async () => ({ rows: [{ setting: settings.shift(), context: 'sighup' }] }) }, async ms => waited.push(ms));
  assert.deepEqual(waited, [250]);
  await assert.rejects(waitForCronPause({ query: async () => ({ rows: [] }) }), /Missing reloadable/);
  await assert.rejects(waitForCronPause({ query: async () => ({ rows: [{ setting: 'on', context: 'sighup' }] }) }, async () => {}), /did not acknowledge/);
  checkDatabaseInputs();
  await checkIntegrationImageGuard();
  await checkTransport();
  const installer = fs.readFileSync('scripts/ci-hosted/tasks.cjs', 'utf8');
  assert.equal(checkInstallPolicy(new Map([['scripts/ci-hosted/tasks.cjs', installer]])).length, 0);
  assert.equal(checkInstallPolicy(new Map([['scripts/ci-hosted/tasks.cjs', installer.replaceAll("'--ignore-scripts', ", '')]])).length > 0, true);
  let attempts = 0; const delays = [];
  assert.equal(await retry('synthetic reset', async () => { if (++attempts < 3) throw new Error('ECONNRESET'); return 'ok'; }, async ms => delays.push(ms),
    { attempts: 3, retryable: error => error.message === 'ECONNRESET' }), 'ok');
  assert.equal(attempts, 3); assert.deepEqual(delays, [5000, 15000]);
  attempts = 0;
  await assert.rejects(retry('synthetic registry', async () => { attempts++; throw new Error('429 toomanyrequests'); }, async () => {}), /429 toomanyrequests/);
  assert.equal(attempts, 1);
  const received = []; const reader = lines(line => received.push(line));
  reader.push('first\r\npass'); reader.push('word=synthetic\nlast'); reader.end();
  assert.deepEqual(received, ['first', 'password=synthetic', 'last']);
  const files = ['20260101_first.sql', '20260102_second.sql'];
  const progress = {}; const tracker = migrationProgress(files, progress, 1, () => 1000);
  assert.equal(tracker.line('unrelated notice'), false);
  assert.equal(tracker.line(`Applying migration ${files[0]}...`), false);
  assert.equal(progress.currentMigration, files[0]);
  assert.equal(tracker.line(`Applying migration ${files[1]}...`), true);
  assert.equal(progress.currentMigration, files[1]);
  assert.throws(() => tracker.line(`Applying migration ${files[1]}...`), /Unexpected migration order/);
  const names = fs.readdirSync('supabase/tests/pgtap').filter(file => /\.sql$/i.test(file)).sort();
  const unknown = 'synthetic-unmeasured.sql';
  assert.equal(Object.hasOwn(seconds, unknown), false);
  const inventoryWithUnknown = [...names, unknown];
  const plan = inventory => shardIndices.map(index => shardFiles(inventory, shardId(index)));
  assert.deepEqual(plan(names).flat().sort(), names);
  const shards = plan(inventoryWithUnknown);
  assert.deepEqual(shards, plan([...inventoryWithUnknown].reverse()));
  assert.deepEqual(shards.flat().sort(), [...inventoryWithUnknown].sort());
  for (const shard of shards) assert.deepEqual(shard, [...shard].sort());

  const measured = Object.entries(seconds).sort((a, b) => a[1] - b[1]);
  assert.ok(measured.length && measured.every(([, time]) => Number.isFinite(time) && time > 0));
  const median = (measured[Math.floor((measured.length - 1) / 2)][1] + measured[Math.floor(measured.length / 2)][1]) / 2;
  const fallback = measuredDefault(seconds);
  assert.ok(fallback > median);
  const weight = file => seconds[file] ?? fallback;
  const sum = files => files.reduce((total, file) => total + weight(file), 0);
  const limit = Math.max(...inventoryWithUnknown.map(weight)) + sum(inventoryWithUnknown) / PGTAP_SHARD_COUNT * 1.1;
  assert.ok(shards.every(shard => sum(shard) <= limit), 'every pgTAP shard stays within the timing bound');
  const [faster] = measured.findLast(([, time]) => time < fallback);
  const [slower] = measured.find(([, time]) => time > fallback);
  assert.deepEqual(shardFiles([faster, unknown, slower], '2/3'), [unknown]);
  const mixedCase = ['a.SQL', 'b.sQl', 'c.sql', 'ignored.txt'];
  assert.deepEqual(Array.from({ length: 3 }, (_, index) => shardFiles(mixedCase, `${index + 1}/3`)), mixedCase.slice(0, 3).map(file => [file]));
  for (const invalid of [shardId(0), shardId(PGTAP_SHARD_COUNT + 1), '1/0', '1/65', `${shardId(1)} extra`]) assert.throws(() => shardFiles(names, invalid));
  assert.throws(() => shardFiles(['../escape.sql'], '1/1'));
  assert.throws(() => shardFiles(['one.sql', 'one.sql'], '1/1'));
  assert.throws(() => shardFiles(['one.sql'], shardId(2)));
  const contract = loadBackendLocalPgtapEnv();
  const { shadowPort, apiPort, dbPort } = await hostedStackPorts(async port => port !== 15421);
  assert.deepEqual([shadowPort, apiPort, dbPort], [15420, 15422, 15423]);
  const busy = [];
  await assert.rejects(hostedStackPorts(async port => { busy.push(port); return false; }), /Could not find three free hosted Supabase ports/);
  assert.equal(busy.length, 12);
  await assert.rejects(hostedStackPorts(async () => { throw new Error('synthetic bind failure'); }), /synthetic bind failure/);
  const databaseUrl = `postgresql://synthetic@127.0.0.1:${dbPort}/postgres`;
  const testEnv = shardEnvironment({ DATABASE_URL: databaseUrl, PATH: 'synthetic-bin' }, contract, 'synthetic', dbPort, ['one.sql']);
  for (const name of ['PGTAP_FILES_PER_SESSION', 'PGTAP_NODE_FILE_RETRIES', 'PGTAP_RETRY_TRANSIENT', 'PGTAP_RETRY_DEADLOCKS', 'PGTAP_FULL_LOCAL_QUALIFICATION']) assert.equal(testEnv[name], contract[name]);
  assert.equal(testEnv.ENV_FILE, os.devNull);
  assert.equal(testEnv.ENV_FILE_OVERRIDE, '0');
  assert.equal(testEnv.PGTAP_ONLY_FILES, 'one.sql');
  assert.equal(testEnv.PGTAP_STATEMENT_TIMEOUT_MS, '60000');
  assert.equal(testEnv.DB_LOCAL_PROJECT_ID, 'synthetic');
  assert.equal(testEnv.DATABASE_URL, databaseUrl);
  assert.equal(testEnv.DB_LOCAL_DB_PORT, String(dbPort));
  console.log('PASS: occupied port skipped, search bounded, selected port passed to pgTAP');
  assert.deepEqual(shardResults(['one.sql'], []).notRun, ['one.sql']);
  assert.deepEqual(shardResults(['one.sql', 'two.sql'], [{ file: 'one.sql', status: 'failed' }]), {
    files: [{ file: 'one.sql', status: 'failed' }], run: 1, passed: 0, failed: 1, notRun: ['two.sql'],
  });
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'database-selfcheck-'));
  const originalSummary = process.env.GITHUB_STEP_SUMMARY;
  try {
    await checkDatabaseLog(temp);
    await checkReplayArtifact(temp);
    const syntheticPassword = ['synthetic', 'password'].join('-');
    const lintEnv = { SUPABASE_CLI_BIN: 'synthetic-cli', DATABASE_URL: `postgresql://postgres:${syntheticPassword}@127.0.0.1:${dbPort}/postgres`,
      SYNTHETIC_TOKEN: 'synthetic-hidden', PATH: process.env.PATH };
    const command = invocation(lintEnv);
    assert.equal(command.command, 'synthetic-cli');
    assert.equal(command.args.includes('--fail-on'), true);
    const lintUrl = new URL(command.args[command.args.indexOf('--db-url') + 1]);
    assert.equal(lintUrl.port, String(dbPort));
    assert.equal(lintUrl.searchParams.get('sslmode'), 'disable');
    assert.equal(command.args.some(value => value.includes(syntheticPassword)), false);
    assert.equal(command.env.PGPASSWORD, syntheticPassword);
    assert.equal(command.env.SYNTHETIC_TOKEN, undefined);
    assert.throws(() => invocation({ ...lintEnv, SUPABASE_CLI_BIN: '' }), /verified CLI/);
    assert.throws(() => invocation({ ...lintEnv, DATABASE_URL: 'postgresql://postgres@unreviewed.invalid/postgres' }), /loopback/i);
    assert.throws(() => invocation({ ...lintEnv, DATABASE_URL: lintEnv.DATABASE_URL + '?host=unreviewed.invalid' }), /loopback/i);
    for (const key of ['hostaddr=192.0.2.1', 'service=unreviewed', 'servicefile=/tmp/unreviewed']) {
      assert.throws(() => invocation({ ...lintEnv, DATABASE_URL: lintEnv.DATABASE_URL + '?' + key }), /loopback/i);
    }
    assert.throws(() => invocation({ ...lintEnv, DATABASE_URL: lintEnv.DATABASE_URL + '?password=other' }), /Ambiguous/);
    const registry = [{ extension: 'synthetic_extension' }];
    const ownership = new Map([['public.synthetic_extension_fn', 'synthetic_extension']]);
    const ignored = { function: 'public.synthetic_extension_fn', issues: [{ level: 'error', message: 'synthetic' }] };
    const failure = { function: 'public.synthetic_product_fn', issues: [{ level: 'error', message: 'synthetic product failure' }] };
    assert.equal(lintResult('', 0, registry, ownership).exitCode, 0);
    assert.equal(lintResult('', 7, registry, ownership).exitCode, 7);
    assert.equal(lintResult(JSON.stringify([ignored]), 1, registry, ownership).exitCode, 1);
    assert.equal(lintResult(JSON.stringify([ignored]), 1, registry, new Map()).exitCode, 1);
    assert.equal(lintResult(JSON.stringify([ignored, failure]), 1, registry, ownership).exitCode, 1);
    assert.equal(lintResult(JSON.stringify([failure]), 0, registry, ownership).exitCode, 1);
    assert.throws(() => lintResult('{}', 0, registry, ownership), /Malformed/);
    assert.throws(() => lintResult('[{"function":"synthetic","issues":[{}]}]', 0, registry, ownership), /Malformed/);
    assert.throws(() => lintResult('[]', null, registry, ownership), /normally/);
    const known = { level: 'error', sqlState: '55000', message: 'synthetic known error' };
    const exact = { ...ignored, issues: [known] };
    const scopedRegistry = [{
      extension: 'synthetic_extension', function: exact.function, sqlState: known.sqlState, message: known.message,
    }];
    assert.deepEqual(lintResult(JSON.stringify([exact]), 1, scopedRegistry, ownership), {
      kept: [], ignored: [exact], exitCode: 0,
    });
    assert.equal(lintResult(JSON.stringify([exact]), 7, scopedRegistry, ownership).exitCode, 7);
    assert.equal(lintResult(JSON.stringify([exact]), 1, scopedRegistry, new Map()).exitCode, 1);
    assert.equal(lintResult(JSON.stringify([exact, failure]), 1, scopedRegistry, ownership).exitCode, 1);
    const nearMisses = [
      { ...known, message: `${known.message} with different details` },
      { ...known, sqlState: 'XX000' },
    ];
    assert.deepEqual(lintResult(JSON.stringify([{ ...exact, issues: [known, ...nearMisses] }]),
      1, scopedRegistry, ownership), {
      kept: [{ ...exact, issues: nearMisses }], ignored: [exact], exitCode: 1,
    });
    const otherFunction = { ...exact, function: 'public.synthetic_other_extension_fn' };
    const sameExtension = new Map([...ownership, [otherFunction.function, 'synthetic_extension']]);
    assert.equal(lintResult(JSON.stringify([otherFunction]), 1, scopedRegistry, sameExtension).exitCode, 1);
    const lintFile = path.join(temp, 'db-lint.json');
    const finding = { function: 'public.synthetic_product_fn', message: 'synthetic product finding' };
    fs.writeFileSync(lintFile, JSON.stringify({ ok: false, findings: [finding], ignored: 1 }));
    const lintReport = { stages: [] }; const lintCommands = [];
    await backendLint(lintReport, [{ script: 'lint:db' }, { script: 'lint:db:fixtures' }], async command => {
      lintCommands.push(command.script);
      if (command.script === 'lint:db') throw new Error('synthetic lint failure');
    }, lintFile);
    assert.deepEqual(lintCommands, ['lint:db', 'lint:db:fixtures']);
    assert.equal(lintReport.lint.ok, false);
    assert.equal(lintReport.stages[0].status, 'failed');
    assert.deepEqual(lintReport.lint.findings, [finding]);
    fs.writeFileSync(lintFile, '{bad');
    await backendLint(lintReport, [{ script: 'lint:db' }], async () => {}, lintFile);
    assert.equal(lintReport.lint.ok, false);
    fs.writeFileSync(lintFile, JSON.stringify({ ok: true, findings: [], ignored: 0 }));
    await backendLint(lintReport, [{ script: 'lint:db' }], async () => {}, lintFile);
    assert.equal(lintReport.lint.ok, true);
    const gib = 2 ** 30;
    assert.equal(hostedWorkerCount(4, 4 * gib), 4);
    assert.equal(hostedWorkerCount(4, 3 * gib), 2);
    assert.throws(() => hostedWorkerCount(4, 2 * gib), /insufficient memory for 4 workers/);
    assert.equal(hostedWorkerLimit('nproc', 6), 4);
    assert.equal(hostedWorkerLimit('3', 2), 2);
    assert.equal(hostedWorkerLimit('1', 6), 1);
    assert.throws(() => hostedWorkerLimit('0', 4), /Invalid PGTAP_WORKERS/);
    const cloneCommands = [];
    const clones = [];
    await assert.rejects(cloneHostedDatabases(async (...commands) => {
      cloneCommands.push(...commands);
      if (commands[0].includes('json_build_object')) return JSON.stringify({ owner: 'synthetic', limit: -1, explicitAcl: false });
      if (commands[0].includes('pg_terminate_backend')) return '0';
      if (commands[0].startsWith('CREATE DATABASE pgtap_worker_2')) throw new Error('synthetic clone failure');
      return '[]';
    }, ['pgtap_worker_1', 'pgtap_worker_2'], clones), /synthetic clone failure/);
    assert.deepEqual(clones, ['pgtap_worker_1']);
    assert.equal(cloneCommands[1], 'ALTER DATABASE postgres ALLOW_CONNECTIONS false');
    assert.match(cloneCommands[4], /TEMPLATE postgres STRATEGY WAL_LOG/);
    assert.equal(cloneCommands.at(-1), 'ALTER DATABASE postgres ALLOW_CONNECTIONS true');
    const syntheticSql = {
      'autocommit.sql': 'INSERT INTO fixture VALUES (1); BEGIN; ROLLBACK;',
      'open.sql': 'BEGIN; SELECT 1;',
      'canonical.sql': 'BEGIN; SELECT current_database(); ROLLBACK;',
      'parallel.sql': '/* block */\n-- comment\nBEGIN; SELECT 1; ROLLBACK;',
      'search-path.sql': 'SET search_path TO public, extensions;\nBEGIN; SELECT 1; ROLLBACK;',
      'mutation-before-begin.sql': 'SET search_path TO public; INSERT INTO fixture VALUES (1); BEGIN; ROLLBACK;',
      'committed.sql': 'BEGIN; SELECT 1; COMMIT; BEGIN; SELECT 2; ROLLBACK;',
      'ended.sql': 'BEGIN; SELECT 1; END WORK; BEGIN; ROLLBACK;',
      'chained.sql': 'BEGIN; ROLLBACK AND CHAIN; INSERT INTO fixture VALUES (1); ROLLBACK;',
      'cron.sql': 'BEGIN; SELECT "cron" . schedule(); ROLLBACK;',
      'net.sql': 'BEGIN; SELECT "net" . http_post(); ROLLBACK;',
      'advisory.sql': 'BEGIN; DO $$ BEGIN PERFORM pg_try_advisory_xact_lock(1); END; $$; ROLLBACK;',
      'table-lock.sql': 'BEGIN; LOCK /* session */ TABLE fixture; ROLLBACK;',
      'role.sql': 'BEGIN; ALTER /* shared catalog */ ROLE synthetic NOLOGIN; ROLLBACK;',
      'role-grant.sql': 'BEGIN; GRANT synthetic TO another_role; ROLLBACK;',
      'catalog.sql': 'BEGIN; SELECT count(*) FROM pg_roles; ROLLBACK;',
      'psql.sql': 'BEGIN;\n\\gexec\nROLLBACK;',
    };
    const syntheticFiles = ['00_enable_pgtap.sql', ...Object.keys(syntheticSql)];
    assert.deepEqual(hostedBatches(syntheticFiles, 4, file => syntheticSql[file]), {
      setup: ['00_enable_pgtap.sql'],
      serial: ['autocommit.sql', 'open.sql', 'canonical.sql', 'mutation-before-begin.sql', 'committed.sql', 'ended.sql', 'chained.sql',
        'cron.sql', 'net.sql', 'advisory.sql', 'table-lock.sql', 'role.sql', 'role-grant.sql', 'catalog.sql', 'psql.sql'],
      workers: [['parallel.sql'], ['search-path.sql']],
    });
    assert.deepEqual(hostedBatches(syntheticFiles, 1, () => assert.fail('serial mode must not read SQL')), {
      setup: [], serial: [], workers: [syntheticFiles],
    });
    let checkedFiles = 0;
    let pinnedFiles = 0;
    let sharedFiles = 0;
    const actualShards = plan(names);
    // Include absence checks for retired extensions in the original-database coverage.
    const mustPin = /\b(?:cron\b|pg_net\b|net"?\s*\.|pg_(?:try_)?advisory_\w+|lock\s+table\b)/i;
    for (const selected of actualShards) {
      const shared = [];
      const { setup, serial, workers } = hostedBatches(selected, 4, file => {
        if (++checkedFiles % 50 === 0 && process.memoryUsage.rss() > 8 * gib) throw new Error('pgTAP assignment selfcheck exceeded 8 GiB');
        const sql = fs.readFileSync(path.join('supabase/tests/pgtap', file), 'utf8');
        if (mustPin.test(sql) || file === '0zz_label_metrics_events.sql') shared.push(file);
        return sql;
      });
      assert.deepEqual([...setup, ...serial, ...workers.flat()].sort(), selected);
      assert.ok(shared.every(file => serial.includes(file)), 'shared-state files must run on worker zero');
      assert.ok(workers.every(files => files.every((file, index) => index === 0 || weight(files[index - 1]) >= weight(file))));
      pinnedFiles += setup.length + serial.length;
      sharedFiles += shared.length;
    }
    console.log(`PASS: pgTAP worker assignment across ${actualShards.length} shards, ${names.length} files, ${pinnedFiles} pinned (${sharedFiles} shared-state census), ${names.length - pinnedFiles} clone-eligible, ${syntheticFiles.length} synthetic files`);
    const hosted = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', PGTAP_WORKERS: 'nproc', PGTAP_SHARD: '1/6',
      PGTAP_RETRY_DEADLOCKS: '0' };
    const hostedOptions = { projectId: `hosted-${'a'.repeat(16)}`, database: 'pgtap_worker_1' };
    for (const env of [{}, { ...hosted, GITHUB_ACTIONS: 'false' }, { ...hosted, RUNNER_ENVIRONMENT: 'local' },
      { ...hosted, PGTAP_RETRY_DEADLOCKS: '1' }, { ...hosted, PGTAP_SHARD: '' }]) {
      await assert.rejects(runHostedPgtap({ ...hostedOptions, env }), /requires a disposable workflow shard/);
    }
    await assert.rejects(runHostedPgtap({ ...hostedOptions, env: hosted, database: 'unrelated' }), /requires a disposable workflow shard/);
    await assert.rejects(runHostedPgtap({ ...hostedOptions, env: { ...hosted, DATABASE_URL: `${databaseUrl}?dbname=postgres` } }), /requires the assigned database URL/);
    const migrations = fs.readdirSync('supabase/migrations').filter(file => file.endsWith('.sql')).sort();
    const local = { NIGHTLY_DOCKER_NETWORK: 'fixture' };
    const testRollbacks = shouldTestRollbacks(local, undefined, needsHostedDatabaseInit(local));
    assert.equal(testRollbacks, true, 'local from-zero builds must run rollback checks');
    assert.equal(shouldTestRollbacks({ ...local, PGTAP_SHARD: shardId(1) }, undefined, false), false);
    assert.equal(shouldTestRollbacks(hosted, undefined, true), false);
    assert.equal(shouldTestRollbacks({ GITHUB_ACTIONS: 'true' }, 'performance', true), false);
    assert.equal(shouldTestRollbacks({ GITHUB_ACTIONS: 'true' }, undefined, true), true);
    assert.equal(shouldTestRollbacks({ GITHUB_ACTIONS: 'true' }, undefined, false), false);
    const batches = rollbackBatches(migrations);
    assert.deepEqual(batches.flatMap(batch => batch.files), migrations);
    const boundaries = batches.filter(batch => batch.suite);
    for (const { files, suite } of boundaries) assert.equal(files.at(-1), suite.migration);
    assert.throws(() => rollbackBatches(migrations.filter(file => file !== boundaries[0].suite.migration)), /rollback boundary/);

    const { suite, end } = boundaries[1];
    const versions = migrations.slice(0, end).map(file => file.split('_')[0]);
    const observed = [];
    const fixturePsql = async (...args) => {
      if (args[0] === '-c') return versions.join('\n');
      observed.push(args);
      if (!args[1].startsWith('tamper_case=')) return '1..1\nok 1 - restored';
      const name = args[1].slice('tamper_case='.length);
      throw Object.assign(new Error('Synthetic refusal'), { failure: {
        exitCode: 3, output: 'psql:/tmp/rollback/' + suite.migration + ':23: ERROR:  P0001: ' + suite.cases[name],
      } });
    };
    const rollbackReport = { stages: [] };
    const timedRollback = (name, action) => stage(rollbackReport, name, action);
    const firstVersions = versions.slice(0, boundaries[0].end);
    await runRollbackSuite(boundaries[0].suite, firstVersions,
      async (...args) => args[0] === '-c' ? firstVersions.join('\n') : '1..1\nok 1 - restored', timedRollback);
    await runRollbackSuite(suite, versions, fixturePsql, timedRollback);
    const passedStages = rollbackReport.stages.splice(0);
    assert.deepEqual(passedStages.map(row => row.name), rollbackChecks);
    assert.ok(passedStages.every(row => row.status === 'passed'));
    assert.deepEqual(observed.slice(0, -2).map(args => args[1]),
      Object.keys(suite.cases).map(name => 'tamper_case=' + name));
    assert.ok(observed.at(-2)[1].endsWith('/' + suite.migration));
    assert.ok(observed.at(-1)[1].endsWith('/tests/' + suite.inverse));
    await assert.rejects(runRollbackSuite(suite, versions, async () => '', timedRollback), /Incorrect migration history/);
    await assert.rejects(runRollbackSuite(suite, versions, async (...args) => {
      if (args[0] === '-c') return versions.join('\n');
      throw Object.assign(new Error('Synthetic wrong SQLSTATE'), { failure: {
        exitCode: 3, output: 'psql:/tmp/rollback/' + suite.migration + ':23: ERROR:  42501: ' + suite.cases.snapshot,
      } });
    }, timedRollback), /Unexpected inverse refusal for snapshot/);
    await assert.rejects(runRollbackSuite(boundaries[0].suite, versions,
      async (...args) => args[0] === '-c' ? versions.join('\n') : '1..2\nok 1 - restored', timedRollback),
    /Rollback pgTAP failed or incomplete/);

    const context = { schema: 1, repo: 'example/fixture', base_sha: 'b'.repeat(40), head_sha: 'a'.repeat(40),
      tested_sha: 'a'.repeat(40), workflow: 'example/fixture/.github/workflows/test.yml@refs/heads/topic',
      workflow_sha: 'a'.repeat(40), run_id: '123', run_attempt: '1', producer_job: 'ci-gate', leg: '' };
    const aggregateEnv = { BUILD_RESULT: 'success', DATABASE_PRESENT: 'true', PGTAP_RESULT: 'success',
      DATABASE_REPLAY_REQUESTED: 'false', GITHUB_SHA: context.tested_sha, GITHUB_RUN_ID: context.run_id,
      CI_EXPECTED_SHA: context.tested_sha,
      GITHUB_RUN_ATTEMPT: context.run_attempt, GITHUB_REPOSITORY: context.repo, GITHUB_WORKFLOW_REF: context.workflow,
      GITHUB_WORKFLOW_SHA: context.workflow_sha, GATE_PROVENANCE: JSON.stringify(context), DATABASE_INVENTORY_ROOT: 'tested' };
    const built = { provenance: { ...context, producer_job: 'database-build' }, sha: aggregateEnv.GITHUB_SHA, ok: true, migrations: 2324, migrationTotal: 2324,
      migrationFailed: 0, migrationNotRun: 0, lint: { ok: true, findings: [], ignored: 0 },
      stages: passedStages };
    const wall = { source: 'file-wall', start: 10, end: 20, durationMs: 10 };
    const shardReports = shardIndices.map(index => {
      const file = `${index - 1}_synthetic.sql`;
      return { provenance: { ...context, producer_job: 'database-pgtap', leg: String(index) },
        sha: aggregateEnv.GITHUB_SHA, shard: shardId(index), migrations: 2324, migrationFailed: 0, migrationNotRun: 0,
        ok: true, run: 1, passed: 1, failed: 0, selected: [file], notRun: [], files: [{ file, status: 'passed', ...wall }] };
    });
    const inventory = shardReports.flatMap(shard => shard.selected).reverse();
    const result = (build, shards, env = aggregateEnv) => databaseResult(build, shards, inventory, env);
    assert.equal(result(built, shardReports).ok, true);
    assert.match(result(built, shardReports).markdown, /pgTAP executed coverage: PASS/);
    assert.match(result(built, shardReports).markdown, /Rollback checks: PASS/);
    const failedInverse = rollbackReport.stages.at(-1);
    assert.equal(failedInverse.name, passedStages[0].name);
    assert.equal(failedInverse.status, 'failed');
    assert.equal(result({ ...built, stages: [failedInverse, ...passedStages.slice(1)] }, shardReports).ok, false);
    const replay = { ...aggregateEnv, DATABASE_REPLAY_REQUESTED: 'true' };
    assert.equal(result(built, shardReports, replay).ok, false);
    assert.equal(result({ ...built, provenance: { ...context, producer_job: 'database-replay-build' } }, shardReports, replay).ok, true);
    for (const key of [...Object.keys(context), 'unexpected']) {
      for (const value of [undefined, 'swapped', null, ['wrong type']]) {
        if (key === 'unexpected' && value === undefined) continue;
        const tamper = row => ({ ...row, provenance: { ...row.provenance, [key]: value } });
        assert.equal(result(tamper(built), shardReports).ok, false, 'build provenance: ' + key);
        assert.equal(result(built, [tamper(shardReports[0]), ...shardReports.slice(1)]).ok, false, 'shard provenance: ' + key);
      }
    }
    assert.equal(result({ ...built, provenance: undefined }, shardReports).ok, false);
    assert.equal(result(built, [{ ...shardReports[0], provenance: shardReports[1].provenance }, ...shardReports.slice(1)]).ok, false);
    assert.equal(result(built, shardReports, { ...aggregateEnv, GITHUB_RUN_ATTEMPT: '2' }).ok, false);
    const missingRollback = result({ ...built, stages: built.stages.slice(1) }, shardReports);
    assert.equal(missingRollback.ok, false);
    assert.match(missingRollback.markdown, /Rollback checks: FAIL/);
    assert.equal(result({ ...built, stages: undefined }, shardReports).ok, false);
    const [executed] = shardReports[0].files;
    for (const [label, files] of [
      ['missing', []],
      ['missing timing', [{ ...executed, durationMs: null }]],
      ['duplicate', [shardReports[2].files[0]]],
      ['extra', [executed, { ...executed, file: 'extra.sql' }]],
      ['failed', [{ ...executed, status: 'failed' }]],
    ]) {
      const invalid = result(built, [{ ...shardReports[0], files }, ...shardReports.slice(1)]);
      assert.equal(invalid.ok, false, label);
      assert.match(invalid.markdown, /pgTAP executed coverage: FAIL/, label);
    }
    const [firstShard, secondShard, ...otherShards] = shardReports;
    assert.equal(result(built, [{ ...firstShard, files: secondShard.files }, { ...secondShard, files: firstShard.files }, ...otherShards]).ok, false);
    const miscoverage = [shardReports[1].selected[0], 'unexpected.sql'];
    for (const file of miscoverage) {
      const wrongFiles = [{ ...shardReports[0], selected: [file] }, ...shardReports.slice(1)];
      const wrongCoverage = result(built, wrongFiles);
      assert.equal(wrongCoverage.ok, false);
      assert.match(wrongCoverage.markdown, /pgTAP coverage: FAIL/);
    }
    assert.equal(databaseResult(built, shardReports, [...inventory, 'missing.sql'], aggregateEnv).ok, false);
    const lintFailed = result({ ...built, ok: false, lint: { ok: false, findings: [finding], ignored: 1 } }, shardReports);
    assert.equal(lintFailed.ok, false);
    assert.equal(lintFailed.markdown.includes(finding.function) && lintFailed.markdown.includes(finding.message), true);
    assert.equal(lintFailed.markdown.includes(`| ${shardId(PGTAP_SHARD_COUNT)} | 2324 / 0 | 1 | 1 | 0 | PASS |`), true);
    assert.equal(result(built, [{ ...shardReports[0], ok: false, failed: 1, passed: 0 }, ...shardReports.slice(1)]).ok, false);
    const failedFile = result(built, [{ ...shardReports[0], ok: false, failed: 1, passed: 0,
      files: [{ file: '0_synthetic.sql', status: 'failed', error: 'tool exit 3\nERROR: synthetic SQL error\nDETAIL: synthetic detail' }] }, ...shardReports.slice(1)]);
    assert.equal(failedFile.markdown.includes('0_synthetic.sql: ERROR: synthetic SQL error'), true);
    assert.equal(result(built, [{ ...shardReports[0], migrations: 2323 }, ...shardReports.slice(1)]).ok, false);
    assert.equal(result(built, shardReports.slice(1)).ok, false);
    assert.equal(result(built, [shardReports[0], ...shardReports.slice(0, -1)]).ok, false);
    assert.equal(result(built, [{ ...shardReports[0], sha: 'b'.repeat(40) }, ...shardReports.slice(1)]).ok, false);
    assert.equal(result(undefined, shardReports).ok, false);
    assert.equal(result({ ...built, migrationFailed: 1 }, shardReports).ok, false);
    assert.equal(result(built, shardReports, { ...aggregateEnv, PGTAP_RESULT: 'failure' }).ok, false);
    const absentEnv = { ...aggregateEnv, DATABASE_PRESENT: 'false' };
    assert.equal(databaseResult(undefined, [], [], absentEnv).ok, true);
    assert.equal(databaseResult(undefined, [], [], { ...absentEnv, PGTAP_RESULT: 'failure' }).ok, false);
    assert.equal(databaseResult(undefined, [], [], { ...absentEnv, PGTAP_RESULT: 'skipped' }).ok, false);
    assert.equal(databaseResult(undefined, shardReports, [], absentEnv).ok, false);
    const aggregateDir = path.join(temp, 'aggregate');
    const fixture = (file, value) => {
      const target = path.join(aggregateDir, 'ci-reports/database-result', file);
      fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, JSON.stringify(value));
    };
    fs.mkdirSync(path.join(aggregateDir, 'config/ci'), { recursive: true });
    fs.writeFileSync(path.join(aggregateDir, 'config/ci/pgtap-accepted-failures.json'), '[]');
    const pgtapDir = path.join(aggregateDir, 'tested/supabase/tests/pgtap');
    fs.mkdirSync(pgtapDir, { recursive: true });
    for (const file of inventory) fs.writeFileSync(path.join(pgtapDir, file), '');
    fixture('build/backend.json', built);
    for (const index of shardIndices) fixture(`shards/pgtap-summary-${index}-123-1/pgtap.json`, shardReports[index - 1]);
    const aggregateSummary = path.join(temp, 'aggregate.md');
    const aggregate = (env = {}) => spawnSync(process.execPath, [path.resolve('scripts/ci-hosted/database-result.cjs')], {
      cwd: aggregateDir, env: { ...process.env, ...aggregateEnv, GITHUB_STEP_SUMMARY: aggregateSummary, ...env },
      encoding: 'utf8', timeout: 5000,
    });
    const flat = aggregate();
    assert.equal(flat.status, 0, flat.error?.message || flat.stderr);
    assert.equal(flat.stdout.includes('| 2324 | 0 | 0 |'), true);
    const integrationDir = path.join(aggregateDir, 'tested/tests/integration');
    fs.mkdirSync(integrationDir, { recursive: true });
    fs.writeFileSync(path.join(aggregateDir, 'config/ci/hosted-integration-exceptions.json'), '[]');
    const integrationReport = name => {
      const file = `${name}.test.js`;
      fs.writeFileSync(path.join(integrationDir, file), '');
      return { integration: 'passed', integrationFiles: [{ ...wall, file: `tests/integration/${file}`, passed: 1, failed: 0, skipped: 0 }] };
    };
    const integrationEnv = { HOSTED_INTEGRATION_REQUIRED: 'true' };
    for (const index of shardIndices) {
      fixture(`shards/pgtap-summary-${index}-123-1/pgtap.json`, { ...shardReports[index - 1], ...integrationReport(`shard-${index}`) });
    }
    const buildWithIntegration = { ...built, ...integrationReport('build') };
    assert.equal(aggregate(integrationEnv).status, 1, 'the build partition is required');
    fixture('build/backend.json', buildWithIntegration);
    assert.equal(aggregate(integrationEnv).status, 0, 'the build and six shards cover the integration inventory');
    fixture('build/backend.json', { ...built, ...integrationReport('shard-1') });
    assert.equal(aggregate(integrationEnv).status, 1, 'duplicate integration results fail the gate');
    fixture('build/backend.json', built);
    const missingPath = 'shards/pgtap-summary-1-123-1/pgtap.json';
    fs.unlinkSync(path.join(aggregateDir, 'ci-reports/database-result', missingPath));
    const missingShard = aggregate();
    assert.equal(missingShard.status, 1);
    assert.match(missingShard.stdout, new RegExp(`\\| ${shardId(1)} \\| [^\\n]+ \\| FAIL / MISSING \\|`));
    fixture(missingPath, shardReports[0]);
    fixture('build/backend.json', { ...built, ok: false, lint: { ok: false, findings: [finding], ignored: 1 } });
    const flatLint = aggregate();
    assert.equal(flatLint.status, 1);
    assert.equal(flatLint.stdout.includes(finding.function) && flatLint.stdout.includes(finding.message), true);
    assert.equal(flatLint.stdout.includes('Invalid report artifact'), false);
    fixture('build/backend-summary-123-1/backend.json', built);
    assert.equal(aggregate().status, 1); // Mixed flat/nested reports are ambiguous.
    fs.renameSync(path.join(aggregateDir, 'ci-reports/database-result/build/backend.json'), path.join(aggregateDir, 'ci-reports/database-result/build/backend.retired'));
    assert.equal(aggregate().status, 0);
    fixture('build/backend-summary-123-1/nested/backend.json', built);
    assert.equal(aggregate().status, 1, 'duplicated report in a nested directory');
    fs.unlinkSync(path.join(aggregateDir, 'ci-reports/database-result/build/backend-summary-123-1/nested/backend.json'));
    fixture('build/backend-summary-123-2/backend.json', { ...built, ok: false, lint: { ok: false, findings: [finding] } });
    assert.equal(aggregate().status, 1);
    assert.equal(fs.readFileSync(aggregateSummary, 'utf8').includes(finding.message), true);
    fixture('build/backend-summary-123-3/backend.json', built);
    fixture('shards/pgtap-summary-1-123-2/pgtap.json', { ...shardReports[0], ok: false, failed: 1, passed: 0 });
    assert.equal(aggregate().status, 1);
    fixture('shards/pgtap-summary-1-123-3/pgtap.json', shardReports[0]);
    assert.equal(aggregate().status, 1, 'a later successful shard cannot replace an earlier measurement');
    assert.equal(aggregate({ GITHUB_RUN_ATTEMPT: '3' }).status, 1, 'mixed producer attempts are never a complete run');
    fs.writeFileSync(path.join(aggregateDir, 'ci-reports/database-result/shards/pgtap-summary-1-123-3/pgtap.json'), '{bad');
    assert.equal(aggregate().status, 1);
    const migration = path.join(temp, '20260101000000_synthetic.sql');
    fs.writeFileSync(migration, 'select 1;');
    assert.deepEqual(migrationIssues([migration], {}), []);
    fs.writeFileSync(migration, 'select seed_client;');
    assert.equal(migrationIssues([migration], {}).some(message => message.includes('Client-specific seeding')), true);
    fs.writeFileSync(migration, "select 'test-client-synthetic';");
    assert.equal(migrationIssues([migration], {}).some(message => message.includes('Fixture slug')), true);
    fs.writeFileSync(migration, 'select 1;');
    assert.equal(migrationIssues([migration, migration], {}).some(message => message.includes('duplicate')), true);
    const pins = JSON.parse(fs.readFileSync('config/ci/hosted-supabase-images.json', 'utf8'));
    assert.equal(completePins(pins), true);
    const gateway = 'supabase_kong_synthetic';
    const body = Buffer.from(JSON.stringify({ Image: 'supabase/kong:2.8.1', Env: ['KONG_DATABASE=off'] }));
    const kongConfig = JSON.parse(rewrite('POST', '/containers/create?name=' + gateway, body, pins, undefined, gateway).body);
    assert.equal(kongConfig.Env[0], 'KONG_DATABASE=off');
    assert.match(kongConfig.Env[1], /upstream_status=\$upstream_status upstream_response_time=\$upstream_response_time/);
    assert.equal(kongConfig.Env[2], 'KONG_NGINX_PROXY_ACCESS_LOG=/dev/stdout ci_label if=$http_x_masarx_test_request_id');
    assert.deepEqual(JSON.parse(rewrite('POST', '/containers/create?name=other', body, pins, undefined, gateway).body).Env,
      ['KONG_DATABASE=off']);

    const labelLogs = await captureWindowLogs({
      project: 'synthetic', env: { SYNTHETIC_TOKEN: 'redact-me-synthetic' },
      window: { startedAt: '2026-12-01T00:00:01.000Z', endedAt: '2026-12-01T00:00:02.000Z' },
      execute: async (command, args, options) => {
        assert.equal(command, 'docker');
        assert.deepEqual(args.slice(0, -1), ['logs', '--since', '2026-12-01T00:00:00.000Z',
          '--until', '2026-12-01T00:00:03.000Z', '--timestamps']);
        assert.equal(options.includeStderr, true);
        if (args.at(-1) === gateway) return 'label_render status=503 upstream_status=503 upstream_response_time=0.010';
        assert.equal(args.at(-1), 'supabase_edge_runtime_synthetic');
        return 'first worker line redact-me-synthetic\nworker boot error\n';
      },
    });
    assert.equal(labelLogs.edge.output, 'first worker line [REDACTED]\nworker boot error\n');
    assert.match(labelLogs.gateway.output, /upstream_status=503 upstream_response_time=0.010/);
    const pin = pins.find(row => row.role === 'database');
    const traced = imageRequest('GET', '/v1.51/images/public.ecr.aws%2Fsupabase%2Fpostgres%3Aother/json', Buffer.alloc(0), pins);
    assert.equal(traced.reviewed, true);
    assert.equal(traced.reference, `public.ecr.aws/${pin.image}@${pin.digest.slice(0, 19)}`);
    const missing = imageRequest('POST', '/v1.51/images/create?fromImage=public.ecr.aws%2Fsupabase%2Funreviewed&tag=latest', Buffer.alloc(0), pins);
    assert.equal(missing.image, 'public.ecr.aws/supabase/unreviewed:latest');
    assert.equal(missing.reviewed, false);
    assert.equal(imageRequest('GET', '/images/%bad/json', Buffer.alloc(0), pins), null);
    assert.equal(imageRequest('POST', '/containers/create', Buffer.from('{bad'), pins), null);
    assert.equal(imageRequest('POST', '/containers/create', Buffer.from('{"Image":"unreviewed/image:v1"}'), pins).reviewed, false);
    assert.throws(() => rewrite('POST', '/images/create?fromImage=anything', Buffer.alloc(0), pins));
    assert.throws(() => rewrite('POST', '/containers/create', Buffer.from('{"Image":"unreviewed/image:v1"}'), pins));
    assert.equal(imagePrefix(`supabase/postgres@sha256:${'a'.repeat(64)}`), `supabase/postgres@sha256:${'a'.repeat(12)}`);
    assert.equal(belongsToStack({ Names: 'anonymous', Labels: 'com.supabase.cli.project=synthetic' }, 'synthetic'), true);
    assert.equal(belongsToStack({ Names: 'supabase_db_synthetic-other' }, 'synthetic'), false);
    const commands = [];
    const rows = [
      { ID: 'db', Names: 'supabase_db_synthetic', Image: `supabase/postgres@${pin.digest}`, Status: 'Up (unhealthy)' },
      { ID: 'job', Names: 'anonymous', Image: 'supabase/realtime:synthetic', Labels: 'com.supabase.cli.project=synthetic', Status: 'Restarting' },
      { ID: 'other', Names: 'unrelated', Image: 'synthetic/other:v1', Status: 'Up' },
    ];
    const details = rows.map(row => ({ id: row.ID, imageId: `sha256:${'b'.repeat(64)}`, state: row.ID === 'db'
      ? { Health: { Status: 'unhealthy', Log: [{ Output: 'password=synthetic-hidden' }] } }
      : row.ID === 'job' ? { Restarting: true, Status: 'restarting' } : { Status: 'running' } }));
    const diagnosticLog = path.join(temp, 'startup.log');
    const requestTrace = [{ sequence: 1, method: 'POST', path: '/v1.48/containers/aaaaaaaaaaaa/wait', status: 200, durationMs: 500, upgraded: false }];
    const diagnostics = await collectStackDiagnostics({ project: 'synthetic', env: process.env, dockerRoot: '/synthetic/docker',
      imagePolicy: { decision: 'denied', denied: 1, imageRequests: [traced, missing], requests: requestTrace }, logFile: diagnosticLog,
      execute: async (command, args, options) => {
        commands.push([command, args]);
        assert.equal(options.quiet, true); assert.equal(options.timeout > 0 && options.timeout <= 10000, true);
        if (command === 'docker' && args[0] === 'logs') assert.equal(options.includeStderr, true);
        if (command === 'free') throw new Error('synthetic memory command failure');
        if (command === 'df') return 'synthetic disk free';
        if (args[0] === 'ps') return rows.map(row => JSON.stringify(row)).join('\n');
        if (args[0] === 'inspect') return details.map(row => JSON.stringify(row)).join('\n');
        return 'service error password=synthetic-hidden';
      } });
    assert.equal(diagnostics.containers.length, 3);
    assert.deepEqual(diagnostics.containerRequests, requestTrace);
    assert.equal(fs.readFileSync(diagnosticLog, 'utf8').includes('Guarded container request (admission order):'), true);
    assert.deepEqual(diagnostics.logs.map(row => row.name), ['supabase_db_synthetic', 'anonymous']);
    assert.equal(diagnostics.unhealthy.length, 2);
    assert.equal(diagnostics.unreviewedImages[0].image, missing.image);
    assert.equal(diagnostics.errors.length, 1);
    assert.equal(JSON.stringify(diagnostics).includes('synthetic-hidden'), false);
    assert.equal(fs.readFileSync(diagnosticLog, 'utf8').includes('synthetic-hidden'), false);
    assert.deepEqual(commands.filter(([, args]) => args[0] === 'logs').map(([, args]) => args.slice(1)), [
      ['--tail', '60', '--timestamps', 'db'], ['--tail', '60', '--timestamps', 'job'],
    ]);
    const combined = await run(process.execPath, ['-e', "console.log('synthetic stdout'); console.error('synthetic stderr')"], { quiet: true, includeStderr: true });
    assert.equal(combined.includes('synthetic stdout') && combined.includes('synthetic stderr'), true);
    const wrapper = fs.readFileSync(writePsqlWrapper(path.join(temp, 'client'), `public.ecr.aws/${pin.image}@${pin.digest}`), 'utf8');
    assert.equal(wrapper.includes(`public.ecr.aws/${pin.image}@${pin.digest}`), true);
    assert.equal(wrapper.includes('-v "$PWD:$PWD"'), true);
    await checkImages(pins);
    await checkDisposableFailures();
    const exception = checkExceptions(temp);
    const Module = require('node:module');
    const originalLoad = Module._load;
    let runner;
    try {
      const blocked = class { constructor() { throw new Error('Database connections are forbidden in this selfcheck'); } };
      Module._load = function (name, ...args) { return name === 'pg' ? { Client: blocked, Pool: blocked } : originalLoad.call(this, name, ...args); };
      runner = require('../tests/run-pgtap-cloud.js');
    } finally { Module._load = originalLoad; }
    for (const [status, combined] of [[3, 'NOTICE: synthetic\nERROR: synthetic SQL error'], [0, '1..1\nnot ok 1 - synthetic assertion']]) {
      assert.throws(() => runner.runPsqlForCandidate({ name: 'synthetic', dsn: testEnv.DATABASE_URL }, [], 'one.sql', {
        runPsqlCaptureFn: () => ({ status, combined }),
      }), error => error.message.includes(combined.split('\n')[1]));
    }
    const acceptedOutput = `1..1\nnot ok 1 - ${exception.assertion}\n# Looks like you failed 1 test of 1`;
    const options = { runPsqlCaptureFn: () => ({ status: 0, combined: acceptedOutput }),
      assessResult: result => assessFile(exception.file, result, [exception], '2026-11-17') };
    assert.equal(runner.runPsqlForCandidate({ name: 'synthetic', dsn: testEnv.DATABASE_URL }, [], exception.file, options).accepted.length, 1);
    assert.throws(() => runner.runPsqlForCandidate({ name: 'synthetic', dsn: testEnv.DATABASE_URL }, [], exception.file,
      { ...options, runPsqlCaptureFn: () => ({ status: 3, combined: `${acceptedOutput}\nERROR: synthetic abort` }) }), /ERROR: synthetic abort/);
    const adversarial = '/images/a'.repeat(100000) + '/json';
    const parseStart = performance.now();
    for (let i = 0; i < 100; i++) {
      assert.equal(imageRequest('GET', adversarial, Buffer.alloc(0), pins), null);
      assert.throws(() => rewrite('GET', adversarial, Buffer.alloc(0), pins), /bound/);
      assert.equal(imageRequest('GET', '/images/a'.repeat(800) + '/json', Buffer.alloc(0), pins), null);
    }
    const parseMs = performance.now() - parseStart;
    assert.ok(parseMs < 1000, `Adversarial path parsing took ${parseMs}ms`);
    console.log(`PASS: 200 long/adversarial Docker paths in ${parseMs.toFixed(1)}ms`);
    const report = { stages: [] };
    await stage(report, 'success', async () => {});
    await assert.rejects(stage(report, 'failure', async () => { throw new Error('synthetic'); }));
    assert.deepEqual(report.stages.map(row => row.status), ['passed', 'failed']);
    assert.equal(report.stages.every(row => row.startedAt && row.endedAt && row.durationMs >= 0), true);
    process.env.GITHUB_STEP_SUMMARY = path.join(temp, 'summary.md');
    writeReport(path.join(temp, 'report.json'), report);
    assert.equal(fs.readFileSync(process.env.GITHUB_STEP_SUMMARY, 'utf8').includes('| Stage | Start UTC | End UTC | Seconds | Result |'), true);
    const logFile = path.join(temp, 'process.log');
    const credential = 'synthetic secret spanning chunks';
    await assert.rejects(run(process.execPath, ['-e', "process.stdout.write('early tool error: 429 rate limit\\n'); process.stdout.write('line\\n'.repeat(100)); process.stdout.write(process.env.SYNTHETIC_TOKEN.slice(0,10)); setTimeout(()=>{process.stdout.write(process.env.SYNTHETIC_TOKEN.slice(10)+'\\n');process.exit(7)},20)"],
      { env: { ...process.env, SYNTHETIC_TOKEN: credential }, logFile }), error => {
      assert.equal(error.failure.exitCode, 7);
      assert.equal(error.failure.output.includes('early tool error: 429 rate limit'), true);
      assert.equal(error.failure.output.includes(credential), false);
      assert.equal(fs.readFileSync(logFile, 'utf8').includes(credential), false);
      return true;
    });
    const start = Date.now();
    await assert.rejects(run(process.execPath, ['-e', "setInterval(()=>console.log('notice, no completed migration'),10)"],
      { idleMs: 150, idleMessage: () => 'Hung migration: 20260101_first.sql', timeout: 5000 }), /Hung migration: 20260101_first.sql/);
    assert.equal(Date.now() - start < 4500, true);
    await assert.rejects(run(process.execPath, ['-e', "setInterval(()=>{},1000)"], { timeout: 150 }), error => error.failure.timeout);
    await assert.rejects(run(path.join(temp, 'missing-executable'), []), error => error.failure.errorCode === 'ENOENT');
  } finally {
    if (originalSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY; else process.env.GITHUB_STEP_SUMMARY = originalSummary;
    fs.rmSync(temp, { recursive: true, force: true });
  }
  console.log('PASS: bounded retries, complete redacted errors, migration watchdog and deterministic from-zero pgTAP shards');
}
const verification = process.argv[2] === '--disposable-failure-fixture' ? checkDisposableFailures(true) : main();
verification.catch(error => { console.error(error); process.exitCode = 1; });
