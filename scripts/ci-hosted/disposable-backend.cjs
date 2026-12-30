'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  cleanupHostedTmpfsDir, completePins, configureHostedDatabase, configureHostedEphemeralTuning,
  disableHostedAutovacuum, hostedStackPorts, imageGuard, installHostedCli, isDisposableHostedCi,
  migrationInventory, prepareHostedTmpfsVolume, verifyHostedDatabaseInit, writeHostedStackConfig,
} = require('./backend.cjs');
const { isReplayRequested, buildReplayBinding, restoreReplayVolume, verifyReplayArtifact } = require('./database-replay.cjs');
const { git } = require('./target-policy.cjs');
const { prepareImages } = require('./images.cjs');
const { readHostedIntegrationPins } = require('../edge/runtime-image-contract.cjs');
const { functionsForDeploy, loadRegistry } = require('../edge/functions-registry.js');
const { rendererInvocationEnvironment } = require('./integration.cjs');
const { run } = require('./process.cjs');
const { ClassifiedFailure, failureClass } = require('./diagnostics.cjs');
const { captureIntegrationEdge } = require('./stack-diagnostics.cjs');
const { checkDockerBindings, stackEnvironment } = require('../ci/nightly-local.cjs');
const { loadLaneConfig, readSupabaseConfig } = require('../ops/ci/cloud-pool-db-local.js');
const { readDisposableInviteCallback } = require('../../apps/shared/tenant-user-invite-origin');
const { createEdgeDbJwt, isJwtSignedWithSecret } = require('../ops/workspace/edge-db-jwt.js');

const downloadSigner = 'ui-resource-download';
const labelRenderer = 'label-renderer';
const publicTracking = 'public-shipment-tracking';
// The delivery journey serves each app on these loopback origins. See tests/journey-e2e/apps.ts.
const journeyLandingOrigin = 'http://127.0.0.1:3333';
const journeyIngressOrigins = [
  'http://127.0.0.1:3001',
  'http://127.0.0.1:3002',
  'http://127.0.0.1:5175',
  'http://127.0.0.1:8081',
  journeyLandingOrigin,
].join(',');
const DETERMINISTIC_LOOPBACK_AUTH_SEED = 'masarx-fieldops-disposable-loopback-fixture-v1:127.0.0.1:54321';

function deterministicLoopbackJwtSecret() {
  return createHash('sha256').update(DETERMINISTIC_LOOPBACK_AUTH_SEED).digest('hex');
}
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
  if (!fs.existsSync(workdir)) return true;
  let step = 'stop: workspace';
  try {
    const project = fs.readFileSync(path.join(workdir, 'project'), 'utf8');
    assert.match(project, /^journey-[a-f0-9]{16}$/);
    const tmpfsFile = path.join(workdir, 'shm-volume.json');
    if (fs.existsSync(path.join(workdir, 'started'))) {
      step = 'stop: stack';
      await quiet(path.join(workdir, 'bin', 'supabase'),
        ['stop', '--workdir', workdir, '--no-backup'], env, 120_000);
      const filter = ['--filter', `label=com.supabase.cli.project=${project}`];
      step = 'stop: container check';
      assert(!(await quiet('docker', ['ps', '--all', ...filter, '--quiet'])).trim(), 'Project containers remain after stop');
      if (fs.existsSync(tmpfsFile)) {
        // Docker volume prune skips volumes with mount options, so the CLI keeps the bind-backed replay volume.
        step = 'stop: database tmpfs volume';
        const volume = (await quiet('docker',
          ['volume', 'ls', ...filter, '--filter', 'label=com.masarx.ci.tmpfs=true', '--quiet'])).trim();
        if (volume) {
          assert.equal(volume, 'supabase_db_' + project, 'Unexpected RAM-backed project volume');
          await quiet('docker', ['volume', 'rm', volume]);
        }
      }
      step = 'stop: volume check';
      assert(!(await quiet('docker', ['volume', 'ls', ...filter, '--quiet'])).trim(), 'Project volumes remain after stop');
    }
    if (fs.existsSync(path.join(workdir, 'network'))) {
      step = 'stop: network';
      const networks = await quiet('docker', ['network', 'ls', '--format', '{{.Name}}']);
      if (networks.trim().split('\n').includes(project)) await quiet('docker', ['network', 'rm', project]);
    }
    if (fs.existsSync(tmpfsFile)) {
      step = 'stop: database tmpfs directory';
      const { shmDir, image } = JSON.parse(fs.readFileSync(tmpfsFile, 'utf8'));
      if (shmDir) {
        await cleanupHostedTmpfsDir({
          shmDir, image,
          checked: (command, args, _cmdEnv, timeout, options) => quiet(command, args, env, timeout, options),
          env, fsImpl: fs,
        });
      }
    }
    step = 'stop: workspace';
    fs.rmSync(workdir, { recursive: true });
  } catch (error) {
    console.error(describeFailure(step, error));
    return false;
  }
  console.log('Disposable backend teardown: PASS');
  return true;
}

function disposableAuthConfig(workdir, jwtSecret) {
  const callback = readDisposableInviteCallback();
  const auth = [
    'site_url = ' + JSON.stringify(callback?.origin ?? 'http://127.0.0.1:8081'),
    'jwt_secret = ' + JSON.stringify(jwtSecret),
  ];
  if (!callback) return auth;

  auth.push('additional_redirect_urls = ' + JSON.stringify([callback.href]));
  const templatePath = 'supabase/templates/recovery.html';
  const template = fs.readFileSync(templatePath, 'utf8');
  const marker = '{{ $ciInviteCallback := "" }}';
  assert.equal(template.split(marker).length, 2, 'Missing or ambiguous CI invite callback in recovery template');
  const destination = path.join(workdir, templatePath);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, template.replace(marker, '{{ $ciInviteCallback := ' + JSON.stringify(callback.href) + ' }}'),
    { mode: 0o644, flag: 'wx' });
  return [...auth, '[auth.email.template.recovery]', 'content_path = "./' + templatePath + '"'];
}

async function rendererCounters(project, since) {
  try {
    const { edgeLogs, gatewayLogs, lifecycle } = await captureIntegrationEdge({ project, env, since });
    // Docker events use --since, but the classified logs also include earlier startup messages.
    const start = Date.parse(since);
    const count = (rows, kind) => rows?.filter(row => row.kind === kind && Date.parse(row.at) >= start).length;
    const exits = service => lifecycle?.filter(row => row.service === service && row.action === 'die').length;
    return {
      gatewayTimeouts: count(gatewayLogs, 'upstream_timeout'),
      workerBootFailures: count(edgeLogs, 'worker_boot'),
      workerShutdowns: count(edgeLogs, 'worker_shutdown'),
      edgeExits: exits('edge'),
      gatewayExits: exits('gateway'),
    };
  } catch {
    // Omit unavailable counters and preserve the probe failure.
    return {};
  }
}

async function checkEdgeHealth(url, name, headers, project) {
  const { dev_smoke: smoke } = require('../../config/edge/functions.json');
  const { method, status: expectedStatus, field, value, route, body } = smoke[name];
  const since = new Date().toISOString();
  const started = performance.now();
  let phase = 'await-headers';
  let status;
  try {
    const result = await fetch(`${url}/functions/v1/${name}${route ? `/${route}` : ''}`, {
      method, headers: { ...(headers || {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body } : {}), redirect: 'error', signal: AbortSignal.timeout(5_000),
    });
    phase = 'check-status';
    assert(Number.isInteger(result.status) && result.status >= 100 && result.status <= 599);
    status = result.status;
    if (status !== expectedStatus) {
      phase = 'cancel-body';
      await result.body?.cancel();
      phase = 'check-status';
      throw new ClassifiedFailure('Edge function health check failed', `HTTP ${status}`);
    }
    phase = 'read-json';
    const payload = await result.json();
    phase = 'check-body';
    const actual = field.split('.').reduce((current, key) => current?.[key], payload);
    assert(actual === value, 'Unexpected Edge function health response');
  } catch (error) {
    if (name === labelRenderer) {
      const elapsedMs = Math.round(performance.now() - started);
      const counters = await rendererCounters(project, since);
      console.error('Disposable backend: label renderer probe ' + JSON.stringify({ phase, elapsedMs, status, ...counters }));
    }
    throw error;
  }
}

async function start(workdir, withDownloadSigner, requestedFunctions, { deterministicLoopbackAuth = false } = {}) {
  let guard;
  let step = 'prepare: configuration';
  try {
    const dbPins = require('../../config/ci/hosted-supabase-images.json');
    assert(completePins(dbPins), 'Database image pins are incomplete');
    const edgeFunctions = [...new Set(withDownloadSigner ? [downloadSigner, ...requestedFunctions] : requestedFunctions)];
    const registry = functionsForDeploy(loadRegistry(undefined, { strict: true }), 'dev');
    const edgeConfig = edgeFunctions.flatMap(name => {
      const entry = registry.find(entry => entry.name === name);
      assert(entry, 'Invalid disposable Edge function');
      return [`[functions.${name}]`, `verify_jwt = ${entry.authMode === 'supabase_jwt'}`];
    });
    const withEdgeRuntime = edgeFunctions.length > 0;
    const withLabelRenderer = edgeFunctions.includes(labelRenderer);
    const withLabelWorker = withLabelRenderer && edgeFunctions.includes('api-caller');
    const services = withEdgeRuntime ? ['postgrest', 'edge-runtime'] : ['postgrest'];
    const withInviteMailbox = Boolean(readDisposableInviteCallback());
    if (deterministicLoopbackAuth) {
      assert(isDisposableHostedCi(process.env) && !withDownloadSigner && edgeFunctions.length === 0 && !withInviteMailbox,
        'Deterministic loopback auth is only allowed for isolated 127.0.0.1 disposable fixtures');
    }
    if (withInviteMailbox) services.push('mailpit');
    const integrationPins = readHostedIntegrationPins();
    const pins = [...dbPins, ...services.map(role => {
      const matchingPins = integrationPins.filter(row => row.role === role);
      assert(matchingPins.length, `Image pin is missing for ${role}`);
      assert.equal(matchingPins.length, 1, `Image pin is duplicated for ${role}`);
      return matchingPins[0];
    })];
    const { exclude, psqlClientMajor } = loadLaneConfig();
    const { major } = readSupabaseConfig();
    assert.equal(String(major), String(psqlClientMajor));
    const databasePin = dbPins.find(pin => pin.role === 'database');
    const restoreReplay = isReplayRequested(process.env);
    const migrationSource = path.resolve('supabase/migrations');
    const migrationFiles = fs.readdirSync(migrationSource).filter(name => name.endsWith('.sql')).sort();
    let replay;
    if (restoreReplay) {
      const { RUNNER_TEMP, GITHUB_SHA, GITHUB_RUN_ID, DATABASE_REPLAY_SHA256 } = process.env;
      assert(path.isAbsolute(RUNNER_TEMP || '') && /^[a-f0-9]{40}$/.test(GITHUB_SHA || '')
        && git(['rev-parse', 'HEAD']).trim() === GITHUB_SHA && /^[1-9]\d*$/.test(GITHUB_RUN_ID || '')
        && /^[a-f0-9]{64}$/.test(DATABASE_REPLAY_SHA256 || ''),
      'Missing exact hosted database replay source');
      replay = {
        directory: path.join(RUNNER_TEMP, 'database-replay'),
        expectedSha256: DATABASE_REPLAY_SHA256,
        binding: buildReplayBinding({
          commit: GITHUB_SHA, runId: GITHUB_RUN_ID, migrationSource, migrationFiles, image: databasePin.image_id,
        }),
      };
    }

    step = 'prepare: workspace';
    fs.mkdirSync(workdir, { mode: 0o700 });
    const project = 'journey-' + randomBytes(8).toString('hex');
    fs.writeFileSync(path.join(workdir, 'project'), project);
    const bin = path.join(workdir, 'bin');
    fs.mkdirSync(bin);
    const cli = path.join(bin, 'supabase');
    const databaseContainer = 'supabase_db_' + project;
    step = 'prepare: ports';
    const ports = await hostedStackPorts(undefined, withInviteMailbox);
    step = 'prepare: Docker data root';
    const dockerRoot = (await quiet('docker', ['info', '--format', '{{.DockerRootDir}}'])).trim();
    const imageSummary = {};
    const imageFailures = [];
    const [cliResult, imagesResult] = await Promise.allSettled([
      installHostedCli(quiet, env, workdir, bin),
      prepareImages(pins, { env, checked: quiet, timed: (_, action) => action(),
        summary: imageSummary, dockerRoot, cacheRoot: process.env.RUNNER_TEMP, quiet: true, onImageFailure(pin, error) {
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
    const cachedImages = imageSummary.images.filter(({ served }) => served === 'cache').length;
    console.log(`Disposable backend image archives: ${cachedImages}/${pins.length} loaded from cache`);
    step = 'start: stack configuration';
    const jwtSecret = deterministicLoopbackAuth ? deterministicLoopbackJwtSecret() : randomBytes(32).toString('hex');
    const edgeEnv = withEdgeRuntime ? {
      EDGE_SUPABASE_URL: 'http://kong:8000',
      EDGE_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${ports.apiPort}`,
      PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS: journeyIngressOrigins,
      ...(withLabelRenderer ? {
        ...rendererInvocationEnvironment(jwtSecret),
        LABEL_RENDERER_DB_JWT: createEdgeDbJwt({
          secret: jwtSecret, role: 'edge_label_renderer_role', ttlSec: 3600,
        }),
        EDGE_REQUIRE_DB_JWT: '1',
      } : {}),
      ...(withLabelWorker ? {
        EDGE_ENVIRONMENT: 'local',
        EDGE_INTERNAL_CALLER_ROLES: 'edge_api_caller_role',
        API_CALLER_DB_JWT: createEdgeDbJwt({
          secret: jwtSecret, role: 'edge_api_caller_role', ttlSec: 3600,
        }),
      } : {}),
      // Local QA mode accepts Cloudflare's public test token, and only from this origin.
      ...(edgeFunctions.includes(publicTracking) ? {
        PUBLIC_EDGE_LOCAL_QA_ENABLED: '1',
        PUBLIC_EDGE_LOCAL_CORS_ALLOW_ORIGINS: journeyLandingOrigin,
      } : {}),
    } : {};
    const cliBaseEnv = { ...env, ...edgeEnv, SUPABASE_HOME: path.join(workdir, 'supabase-home') };
    writeHostedStackConfig(workdir, project, ports, major, [
      ...disposableAuthConfig(workdir, jwtSecret),
      ...(withInviteMailbox ? ['[local_smtp]', 'enabled = true', `port = ${ports.mailPort}`] : []),
      ...(withEdgeRuntime ? [
        '[edge_runtime]', 'enabled = true', 'policy = "per_worker"', 'deno_version = 2',
        '[edge_runtime.secrets]', ...Object.keys(edgeEnv).map(name => `${name} = "env(${name})"`),
        ...edgeConfig,
      ] : []),
    ]);
    if (withEdgeRuntime) {
      step = 'start: Edge preparation';
      if (requestedFunctions.length) await quiet('npm', ['run', 'edge:sync-shared']);
      for (const entry of ['_shared', ...edgeFunctions]) {
        fs.cpSync(path.join('supabase', 'functions', entry),
          path.join(workdir, 'supabase', 'functions', entry), { recursive: true });
      }
    }
    await quiet('docker', ['network', 'create', '--opt',
      'com.docker.network.bridge.host_binding_ipv4=127.0.0.1', project]);
    fs.writeFileSync(path.join(workdir, 'network'), '');
    guard = await imageGuard(pins, path.join(workdir, 'image-pins.json'), cliBaseEnv, databaseContainer);
    const cliRun = (args, timeout) => quiet(cli, [...args, '--workdir', workdir], guard.env, timeout);
    const launch = (excluded) => cliRun(['start', '--network-id', project, '-x', excluded.join(',')], 360_000);
    const status = async () => JSON.parse(await cliRun(['status', '-o', 'json']));
    const assertPorts = values => {
      assert.equal(new URL(values.DATABASE_URL).port, String(ports.dbPort));
      assert.equal(new URL(values.SUPABASE_URL).port, String(ports.apiPort));
    };
    if (restoreReplay) {
      step = 'start: database replay verify';
      await verifyReplayArtifact(replay.directory, replay.binding, replay.expectedSha256);
      step = 'start: database tmpfs volume';
      const tmpfsVolume = await prepareHostedTmpfsVolume({
        checked: (command, args, _cmdEnv, timeout, options) => quiet(command, args, env, timeout, options),
        env: process.env, volume: databaseContainer, project, image: databasePin.runtimeId, fsImpl: fs,
      });
      if (tmpfsVolume.enabled) {
        fs.writeFileSync(path.join(workdir, 'shm-volume.json'),
          JSON.stringify({ shmDir: tmpfsVolume.shmDir, image: databasePin.runtimeId }), { mode: 0o600 });
      }
      step = 'start: database replay restore';
      await restoreReplayVolume({
        checked: quiet, env, volume: databaseContainer, image: databasePin.runtimeId, directory: replay.directory,
      });
    }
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
    step = restoreReplay ? 'start: restored migration verification' : 'start: from-zero migration replay';
    await db.connect();
    try {
      if (!restoreReplay) {
        const history = await db.query("SELECT to_regclass('supabase_migrations.schema_migrations') AS history");
        if (history.rows[0].history) {
          const migrations = await db.query('SELECT count(*)::int AS count FROM supabase_migrations.schema_migrations');
          assert.equal(migrations.rows[0].count, 0);
        }
      }
      await disableHostedAutovacuum(initial.DATABASE_URL, ports.dbPort, admin, db);
      if (isDisposableHostedCi(process.env)) {
        await configureHostedEphemeralTuning(initial.DATABASE_URL, ports.dbPort, admin, db, { env: process.env });
      }
      await configureHostedDatabase(admin, db, false);
      if (!restoreReplay) {
        const migrations = path.join(workdir, 'supabase', 'migrations');
        fs.rmdirSync(migrations);
        fs.symlinkSync(migrationSource, migrations, 'dir');
        await cliRun(['migration', 'up', '--local'], 600_000);
      }
      const applied = await db.query('SELECT version FROM supabase_migrations.schema_migrations ORDER BY version');
      assert.deepEqual(applied.rows.map(row => row.version), migrationInventory(migrationFiles));
      console.log(`Disposable backend replay${restoreReplay ? ' restored' : ''}: ${applied.rowCount} migrations`);
      if (withLabelWorker) {
        step = 'start: local label provider';
        const invokeUrl = edgeEnv.EDGE_SUPABASE_URL + '/functions/v1/' + labelRenderer;
        await admin(`ALTER DATABASE postgres SET app.local_label_renderer_url = '${invokeUrl}'`);
        await db.query(`SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false),
          set_config('request.jwt.claim.role', 'service_role', false)`);
        await db.query(`SELECT public.upsert_label_provider_settings_v1('global', NULL,
          jsonb_build_object('version', 1, 'providers', jsonb_build_array(jsonb_build_object(
            'name', 'disposable-label-renderer', 'invoke_url', $1::text, 'invoke_secret', $2::text
          ))), 'Synthetic Console label print fixture')`, [invokeUrl, edgeEnv.LABEL_RENDERER_GATEWAY_JWT]);
        const { rows: [provider] } = await db.query(
          "SELECT public.resolve_label_renderer_edge_config_v1(NULL)->>'state' AS state");
        assert.equal(provider.state, 'ready', 'Local label provider is unavailable');
      }
    } finally {
      await db.end();
    }
    step = withEdgeRuntime ? 'start: PostgREST and Edge stack' : 'start: PostgREST stack';
    await cliRun(['stop'], 120_000);
    await launch(exclude.filter(service => !services.includes(service)));
    checkDockerBindings(project, dockerQuery);
    const { DATABASE_URL, DATABASE_URL_DIRECT, SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY } =
      stackEnvironment(await status());
    const values = { DATABASE_URL, DATABASE_URL_DIRECT, SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY };
    assertPorts(values);
    if (deterministicLoopbackAuth) {
      assert.equal(new URL(SUPABASE_URL).hostname, '127.0.0.1', 'Deterministic loopback auth requires 127.0.0.1');
    }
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
    if (withInviteMailbox) {
      step = 'start: invite mailbox health';
      const mailbox = `http://127.0.0.1:${ports.mailPort}`;
      const result = await fetch(`${mailbox}/readyz`, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
      await result.body?.cancel();
      if (!result.ok) throw new ClassifiedFailure('Invite mailbox health check failed', `HTTP ${result.status}`);
      values.CI_INVITE_MAILBOX_URL = mailbox;
    }
    if (withDownloadSigner) {
      step = 'start: download signer health';
      await checkEdgeHealth(SUPABASE_URL, downloadSigner);
      console.log('Download signer health: PASS');
    }
    if (withLabelRenderer) {
      step = 'start: label renderer health';
      // The gateway accepts this JWT. The worker must reject the missing invocation token.
      await checkEdgeHealth(SUPABASE_URL, labelRenderer, {
        apikey: SUPABASE_ANON_KEY, authorization: `Bearer ${edgeEnv.LABEL_RENDERER_GATEWAY_JWT}`,
      }, project);
      console.log('Label renderer health: PASS');
    }
    step = 'start: connection binding';
    if (withLabelWorker) {
      // Only the test process can start the leased worker. App servers use the public connection settings.
      fs.writeFileSync(path.join(workdir, 'label-worker.jwt'), edgeEnv.API_CALLER_DB_JWT, { mode: 0o600, flag: 'wx' });
    }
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
  const [command, ...options] = process.argv.slice(2);
  let withDownloadSigner = false;
  let deterministicLoopbackAuth = false;
  let index = 0;
  while (index < options.length && options[index].startsWith('-')) {
    if (options[index] === '--download-signer' && !withDownloadSigner) {
      withDownloadSigner = true;
    } else if (options[index] === '--deterministic-loopback-auth' && !deterministicLoopbackAuth) {
      deterministicLoopbackAuth = true;
    } else {
      break;
    }
    index += 1;
  }
  const edgeFunctions = options.slice(index);
  if (command === 'start' && edgeFunctions.every(name => !name.startsWith('-'))) {
    if (!await start(workdir, withDownloadSigner, edgeFunctions, { deterministicLoopbackAuth })) process.exitCode = 1;
  } else if (command === 'stop' && options.length === 0) {
    if (!await stop(workdir)) process.exitCode = 1;
  } else {
    const usage = 'start [--download-signer] [--deterministic-loopback-auth] [edge-function ...] or stop';
    throw new ClassifiedFailure(`Expected ${usage}`, `expected ${usage}`);
  }
}

module.exports = { deterministicLoopbackJwtSecret, disposableAuthConfig };
if (require.main === module) main().catch(error => {
  const command = process.argv[2];
  const step = command === 'start' || command === 'stop' ? command : 'command';
  console.error(describeFailure(step, error));
  process.exitCode = 1;
});
