'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  completePins, configureHostedDatabase, disableHostedAutovacuum, hostedStackPorts, imageGuard,
  installHostedCli, migrationInventory, verifyHostedDatabaseInit, writeHostedStackConfig,
} = require('./backend.cjs');
const { prepareImages } = require('./images.cjs');
const { run } = require('./process.cjs');
const { ClassifiedFailure, failureClass } = require('./diagnostics.cjs');
const { checkDockerBindings, stackEnvironment } = require('../ci/nightly-local.cjs');
const { loadLaneConfig, readSupabaseConfig } = require('../ops/ci/cloud-pool-db-local.js');
const { isJwtSignedWithSecret } = require('../ops/workspace/edge-db-jwt.js');

const env = {
  PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C.UTF-8',
  DOCKER_HOST: 'unix:///var/run/docker.sock', SUPABASE_TELEMETRY_DISABLED: 'true',
};
const commandName = Symbol('command name');
const commandFailure = (command, error) => Object.assign(error, { [commandName]: path.basename(command) });
async function quiet(command, args, commandEnv = env, timeout = 60_000, options) {
  try {
    return await run(command, args, { ...options, env: commandEnv, timeout, quiet: true, printQuietFailure: false });
  } catch (error) {
    throw commandFailure(command, error);
  }
}
function dockerQuery(command, args) {
  try {
    return execFileSync(command, args, { env, timeout: 60_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    throw commandFailure(command, error);
  }
}
const describeFailure = (step, error) =>
  `Disposable backend: ${step} failed: ${error?.[commandName] ? error[commandName] + ' ' : ''}${failureClass(error)}`;

async function stop(workdir) {
  if (!fs.existsSync(workdir)) return;
  const project = fs.readFileSync(path.join(workdir, 'project'), 'utf8');
  assert.match(project, /^journey-[a-f0-9]{16}$/);
  if (fs.existsSync(path.join(workdir, 'started'))) {
    await quiet(path.join(workdir, 'bin', 'supabase'),
      ['stop', '--workdir', workdir, '--no-backup'], env, 120_000);
    const filter = ['--filter', `label=com.supabase.cli.project=${project}`, '--quiet'];
    assert(!(await quiet('docker', ['ps', '--all', ...filter])).trim(), 'Project containers remain after stop');
    assert(!(await quiet('docker', ['volume', 'ls', ...filter])).trim(), 'Project volumes remain after stop');
  }
  if (fs.existsSync(path.join(workdir, 'network'))) {
    const networks = await quiet('docker', ['network', 'ls', '--format', '{{.Name}}']);
    if (networks.trim().split('\n').includes(project)) await quiet('docker', ['network', 'rm', project]);
  }
  fs.rmSync(workdir, { recursive: true });
  console.log('Disposable backend teardown: PASS');
}

async function start(workdir) {
  let guard;
  let step = 'prepare: configuration';
  try {
    const pins = require('../../config/ci/hosted-supabase-images.json');
    assert(completePins(pins), 'Database image pins are incomplete');
    const rest = require('../../config/ci/hosted-integration-images.json').find(pin => pin.role === 'postgrest');
    assert(rest, 'PostgREST image pin is missing');
    const { exclude, psqlClientMajor } = loadLaneConfig();
    const { major } = readSupabaseConfig();
    assert.equal(String(major), String(psqlClientMajor));

    step = 'prepare: workspace';
    fs.mkdirSync(workdir, { mode: 0o700 });
    const project = 'journey-' + randomBytes(8).toString('hex');
    fs.writeFileSync(path.join(workdir, 'project'), project);
    const bin = path.join(workdir, 'bin');
    fs.mkdirSync(bin);
    const cli = path.join(bin, 'supabase');
    const databaseContainer = 'supabase_db_' + project;
    step = 'prepare: ports';
    const ports = await hostedStackPorts();
    step = 'prepare: Docker data root';
    const dockerRoot = (await quiet('docker', ['info', '--format', '{{.DockerRootDir}}'])).trim();
    const imageFailures = [];
    const [cliResult, imagesResult] = await Promise.allSettled([
      installHostedCli(quiet, env, workdir, bin),
      prepareImages([...pins, rest], { env, checked: quiet, timed: (_, action) => action(),
        summary: {}, dockerRoot, quiet: true, onImageFailure(pin, error) {
          const image = /^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/.test(pin.image) ? pin.image : 'unknown';
          imageFailures.push(describeFailure(`prepare: image ${image}`, error));
        } }),
    ]);
    if (cliResult.status === 'rejected' || imagesResult.status === 'rejected') {
      if (cliResult.status === 'rejected') console.error(describeFailure('prepare: CLI install', cliResult.reason));
      if (imagesResult.status === 'rejected' && !imageFailures.length) {
        imageFailures.push(describeFailure('prepare: images', imagesResult.reason));
      }
      for (const message of imageFailures) console.error(message);
      return false;
    }
    step = 'start: stack configuration';
    const jwtSecret = randomBytes(32).toString('hex');
    const cliBaseEnv = { ...env, SUPABASE_HOME: path.join(workdir, 'supabase-home') };
    writeHostedStackConfig(workdir, project, ports, major, [
      'site_url = "http://127.0.0.1:8081"', `jwt_secret = "${jwtSecret}"`,
    ]);
    await quiet('docker', ['network', 'create', '--opt',
      'com.docker.network.bridge.host_binding_ipv4=127.0.0.1', project]);
    fs.writeFileSync(path.join(workdir, 'network'), '');
    guard = await imageGuard([...pins, rest], path.join(workdir, 'image-pins.json'), cliBaseEnv, databaseContainer);
    const cliRun = (args, timeout) => quiet(cli, [...args, '--workdir', workdir], guard.env, timeout);
    const launch = (excluded) => cliRun(['start', '--network-id', project, '-x', excluded.join(',')], 360_000);
    const status = async () => JSON.parse(await cliRun(['status', '-o', 'json']));
    const assertPorts = values => {
      assert.equal(new URL(values.DATABASE_URL).port, String(ports.dbPort));
      assert.equal(new URL(values.SUPABASE_URL).port, String(ports.apiPort));
    };
    step = 'start: database stack';
    fs.writeFileSync(path.join(workdir, 'started'), '');
    await launch(exclude);
    checkDockerBindings(project, dockerQuery);
    await verifyHostedDatabaseInit(quiet, env, databaseContainer);
    const initial = stackEnvironment(await status());
    assertPorts(initial);
    const { Client } = require('pg');
    const db = new Client({ connectionString: initial.DATABASE_URL, connectionTimeoutMillis: 15_000, query_timeout: 15_000 });
    const admin = (...sql) => quiet('docker', ['exec', databaseContainer, 'sh', '-ec',
      'PGPASSWORD="$POSTGRES_PASSWORD" exec psql "$@"', 'sh', '--host=127.0.0.1', '--username=supabase_admin',
      '--dbname=postgres', '--no-psqlrc', '--no-password', '--quiet', '--tuples-only', '--no-align',
      '--set=ON_ERROR_STOP=1', ...sql.flatMap(statement => ['-c', statement])]);
    step = 'start: from-zero migration replay';
    await db.connect();
    try {
      const history = await db.query("SELECT to_regclass('supabase_migrations.schema_migrations') AS history");
      if (history.rows[0].history) {
        const migrations = await db.query('SELECT count(*)::int AS count FROM supabase_migrations.schema_migrations');
        assert.equal(migrations.rows[0].count, 0);
      }
      await disableHostedAutovacuum(initial.DATABASE_URL, ports.dbPort, admin, db);
      await configureHostedDatabase(admin, db, false);
      const migrations = path.join(workdir, 'supabase', 'migrations');
      fs.rmdirSync(migrations);
      fs.symlinkSync(path.resolve('supabase/migrations'), migrations, 'dir');
      await cliRun(['migration', 'up', '--local'], 600_000);
      const applied = await db.query('SELECT version FROM supabase_migrations.schema_migrations ORDER BY version');
      assert.deepEqual(applied.rows.map(row => row.version), migrationInventory(fs.readdirSync(migrations)));
      console.log(`Disposable backend replay: ${applied.rowCount} migrations`);
    } finally {
      await db.end();
    }
    step = 'start: PostgREST stack';
    await cliRun(['stop'], 120_000);
    await launch(exclude.filter(service => service !== 'postgrest'));
    checkDockerBindings(project, dockerQuery);
    const { DATABASE_URL, DATABASE_URL_DIRECT, SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY } =
      stackEnvironment(await status());
    const values = { DATABASE_URL, DATABASE_URL_DIRECT, SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY };
    assertPorts(values);
    assert(isJwtSignedWithSecret(SUPABASE_ANON_KEY, jwtSecret), 'Unexpected anon signing key');
    assert(isJwtSignedWithSecret(SUPABASE_SERVICE_ROLE_KEY, jwtSecret), 'Unexpected service signing key');
    assert.notEqual(SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY);
    assert.equal(JSON.parse(fs.readFileSync(guard.policyFile, 'utf8')).denied, 0, 'Docker image policy denied a request');
    step = 'start: Auth and REST health';
    for (const endpoint of ['/auth/v1/health', '/rest/v1/']) {
      const result = await fetch(SUPABASE_URL + endpoint, {
        headers: { apikey: SUPABASE_ANON_KEY }, redirect: 'error', signal: AbortSignal.timeout(5_000),
      });
      await result.body?.cancel();
      if (!result.ok) throw new ClassifiedFailure('Supabase health check failed', `HTTP ${result.status}`);
    }
    step = 'start: connection binding';
    const lines = Object.entries(values).map(([key, value]) => {
      assert(!value.includes("'"), 'Connection value cannot be shell quoted');
      return `${key}='${value}'\n`;
    });
    fs.writeFileSync(path.join(workdir, 'connection.env'), lines.join(''), { mode: 0o600, flag: 'wx' });
    console.log('Disposable backend ready');
    return true;
  } catch (error) {
    console.error(describeFailure(step, error));
    return false;
  } finally {
    guard?.child.kill();
  }
}

async function main() {
  const { GITHUB_ACTIONS, RUNNER_ENVIRONMENT, RUNNER_TEMP } = process.env;
  assert(GITHUB_ACTIONS === 'true' && RUNNER_ENVIRONMENT === 'github-hosted'
    && process.platform === 'linux' && path.isAbsolute(RUNNER_TEMP || ''),
  'Disposable backend requires a Linux GitHub-hosted job');
  const workdir = path.join(RUNNER_TEMP, 'disposable-backend');
  const command = process.argv[2];
  if (command === 'start') {
    if (!await start(workdir)) process.exitCode = 1;
  } else if (command === 'stop') await stop(workdir);
  else throw new ClassifiedFailure('Expected start or stop', 'expected start or stop');
}

main().catch(error => {
  const command = process.argv[2];
  const step = command === 'start' || command === 'stop' ? command : 'command';
  console.error(describeFailure(step, error));
  process.exitCode = 1;
});
