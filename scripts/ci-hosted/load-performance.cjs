'use strict';
const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { run } = require('./process.cjs');
const { sanitize } = require('./diagnostics.cjs');
const { fixtureHost } = require('../../tests/fixtures/builders/hosts.js');
const { assertLoopbackOnly } = require('../ops/ci/cloud-pool-db-local.js');
const { profile, scenarios, toolchain } = require('../../config/ci/load-performance.json');

// GOPATH/pkg holds the module cache (pkg/mod) and the checksum database state (pkg/sumdb).
const goPackages = env => path.join(env.HOME, 'go', 'pkg');
// Cache the module archives and checksum lookups only: Go extracts each module from its archive without a
// network fetch, so caching the extracted trees as well would roughly double the entry (#2147).
const moduleCachePaths = env => [
  path.join(goPackages(env), 'mod', 'cache', 'download'), path.join(goPackages(env), 'sumdb'),
];
const spec = row => row.module + '@' + row.version;
function goEnvironment(env, { offline = false, verificationCache } = {}) {
  const goEnv = { PATH: env.PATH, HOME: env.HOME, GOPATH: path.join(env.HOME, 'go'), GOENV: 'off',
    GOTOOLCHAIN: 'local', GOWORK: 'off', CGO_ENABLED: '0',
    GOPROXY: offline ? 'off' : toolchain.goProxy,
    GOSUMDB: offline ? 'off' : toolchain.checksumDatabase };
  if (verificationCache) {
    goEnv.GOMODCACHE = verificationCache;
    goEnv.GOFLAGS = '-modcacherw';
    goEnv.GOPROXY = pathToFileURL(moduleCachePaths(env)[0]).href;
    goEnv.GOSUMDB = 'off';
  }
  return goEnv;
}
function goRunner(env, options) {
  const goEnv = goEnvironment(env, options);
  return (args, timeout) => run('go', args, { env: goEnv, timeout, quiet: true, printQuietFailure: false });
}

async function checkPinnedModules(go, { timeout = 60_000, verifyGoMod = false } = {}) {
  for (const row of [toolchain.builder, ...toolchain.modules]) {
    const source = JSON.parse(await go(['mod', 'download', '-json', spec(row)], timeout));
    assert(source.Path === row.module && source.Version === row.version && source.Sum === row.checksum,
      'Release checksum mismatch for ' + spec(row));
    if (verifyGoMod) {
      // The Go proxy serves go.mod separately. Bind those bytes to the contents of the verified archive.
      const manifest = fs.readFileSync(path.join(source.Dir, 'go.mod'));
      assert(manifest.equals(fs.readFileSync(source.GoMod)), 'Release go.mod mismatch for ' + spec(row));
    }
  }
}

async function verifyPinnedArchives(env, goFor = goRunner) {
  const verificationCache = fs.mkdtempSync(path.join(os.tmpdir(), 'k6-verify-'));
  try {
    // Treat cached files as a file proxy. Go reads ZIP bytes into an empty cache and computes its module
    // content hash, without reusing the original cache's recorded checksum.
    const go = goFor(env, { offline: true, verificationCache });
    await checkPinnedModules(go, { timeout: 10_000, verifyGoMod: true });
  } finally {
    fs.rmSync(verificationCache, { recursive: true, force: true });
  }
}

// One cache entry per reviewed toolchain pin set, restored by every k6 build and saved only by the trusted warmer.
function moduleCacheKey() {
  return 'k6-go-modules-' + createHash('sha256').update(JSON.stringify(toolchain)).digest('hex');
}

async function verifyModuleCache(env, { goFor = goRunner, build = buildK6, log = console.log } = {}) {
  const warm = env.VERIFIED_CACHE_WARM === 'true';
  const hit = env.VERIFIED_CACHE_HIT === 'true';
  // The warmer only looks up an existing entry, so there is nothing restored to check.
  if (warm && hit) return 'present';
  if (warm) {
    // Build once so the saved cache holds every module and checksum lookup that the k6 build needs.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'k6-warm-'));
    try { await build(directory, env); } finally { fs.rmSync(directory, { recursive: true, force: true }); }
    const usage = await run('du', ['-cb', ...moduleCachePaths(env)], { timeout: 30_000, quiet: true });
    // Unpacked bytes; the warmer reads the stored (compressed) entry size back from GitHub after the save.
    log('k6 Go module cache unpacked size: ' + usage.trim().split('\n').at(-1).split('\t')[0] + ' bytes');
    return 'warmed';
  }
  if (!hit) return 'miss';
  try {
    // An incomplete or altered restore fails here without a network call, so the build's own download stays the
    // single online fallback and a slow proxy is never tried twice (#2147).
    await verifyPinnedArchives(env, goFor);
    return 'verified';
  } catch (error) {
    log('::warning::Treating the restored k6 Go module cache as a miss; the build downloads its modules once. ' +
      sanitize(error.message).split('\n')[0]);
    // The module cache is read-only on disk, so let Go remove it.
    await goFor(env, { offline: true })(['clean', '-modcache'], 60_000);
    fs.rmSync(path.join(goPackages(env), 'sumdb'), { recursive: true, force: true });
    return 'rejected';
  }
}

async function buildK6(directory, env = process.env) {
  const go = goRunner(env);
  await checkPinnedModules(go);
  await verifyPinnedArchives(env);
  const { builder, modules } = toolchain;
  const binary = path.join(directory, 'k6');
  const [k6, ...extensions] = modules;
  await go(['run', builder.module + '/cmd/xk6@' + builder.version, 'build', k6.version,
    ...extensions.flatMap(row => ['--with', spec(row)]), '--output', binary], 300_000);
  const buildInfo = await go(['version', '-m', binary], 10_000);
  for (const row of modules) {
    assert(buildInfo.split('\n').some(line =>
      line.trim() === ['dep', row.module, row.version, row.checksum].join('\t')),
    'Unexpected linked module for ' + spec(row));
  }
  return binary;
}

function compare(metrics, limits) {
  const failures = [];
  if (metrics.iterations?.count !== profile.iterations) failures.push('iteration count');
  if (!(metrics.checks?.passes > 0) || metrics.checks.fails !== 0) failures.push('assertion results');
  const latencyMs = {};
  for (const [metric, limit] of Object.entries(limits)) {
    const p95 = metrics[metric]?.['p(95)'];
    latencyMs[metric] = { p95: Number.isFinite(p95) ? p95 : null, limit };
    if (!Number.isFinite(p95) || p95 < 0 || p95 >= limit) failures.push(metric);
  }
  return { iterations: metrics.iterations?.count ?? null, checks: metrics.checks?.passes ?? null, latencyMs, failures };
}

async function seedFixtures(env) {
  const { Client } = require('pg');
  const { buildFixtureProfile, ensureIntegrationFixtures } = require('../tests/bootstrap/lib/integration-fixtures.js');
  const { createWorkflowContext, clearWorkflowEngineContext } = require('../../tests/integration/helpers/tenant-utils.js');
  const fixtureProfile = buildFixtureProfile(env);
  for (const source of Object.values(fixtureProfile.webhook)) source.token = randomBytes(24).toString('hex');
  const fixture = await ensureIntegrationFixtures({ env: { ...env, TEST_FIXTURE_MUTATION_MODE: 'local' },
    profile: fixtureProfile, databaseUrl: env.DATABASE_URL, maxWaitMs: 0, logger: {} });
  const org = fixture.organization.id;
  const db = new Client({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 5000, query_timeout: 15000 });
  await db.connect();
  const gatewayToken = randomBytes(24).toString('hex');
  const labelJobs = [];
  try {
    const scope = { client_id: fixture.clients.twoOne.id, sender_id: fixture.senders.twoOne.id };
    const { rows: [mapping] } = await db.query(
      'SELECT mapping_config_id FROM public.webhook_sources WHERE id = $1', [fixture.webhookSources.async.id]);
    const { rows: [source] } = await db.query(
      'INSERT INTO public.webhook_sources (organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id, sender_id, rate_limit_per_hour, enabled) ' +
      "VALUES ($1, $2, 'Synthetic performance gateway', 'api_gateway', $3, $4, $5, $6, true) RETURNING id",
      [org, randomUUID(), gatewayToken, mapping.mapping_config_id, scope.sender_id, profile.iterations * 2]);
    const { rows: [pack] } = await db.query(
      "INSERT INTO public.api_route_packs (name, enabled) VALUES ('synthetic_load', true) RETURNING id");
    const { rows: [provider] } = await db.query(
      "INSERT INTO public.providers (organization_id, name, provider_type, enabled, metadata) " +
      "VALUES ($1, 'Synthetic performance provider', 'delivery', true, $2::jsonb) RETURNING id",
      [org, JSON.stringify({ base_url: 'https://' + fixtureHost('api-gateway', 'example.test') })]);
    await db.query(
      'INSERT INTO public.api_routes (pack_id, route_name, method, path_template, scope_type, scope_id, provider_id, ' +
      'upstream_method, upstream_path_template, policy) ' +
      "VALUES ($1, 'synthetic_load', 'POST', '/api/ship/request/by-email', 'source', $2, $3, 'POST', '/load-stub', $4::jsonb)",
      [pack.id, source.id, provider.id, JSON.stringify({ delivery: { mode: 'accepted_async', status_code: 202 } })]);

    const { rows: [address] } = await db.query(
      "INSERT INTO public.addresses (organization_id, client_id, raw_input, city, province, country, validation_status) " +
      "VALUES ($1, $2, 'Synthetic load address', 'Riyadh', 'Riyadh', 'SA', 'pending') RETURNING id", [org, scope.client_id]);
    await createWorkflowContext(db, { templateName: 'sys_label_generation_v1',
      context: { organization_id: org, client_id: scope.client_id }, local: false });
    try {
      for (let index = 0; index < profile.iterations; index++) {
        const tracking = randomUUID().slice(0, 18);
        const { rows: [shipment] } = await db.query(
          'INSERT INTO public.shipments (organization_id, client_id, sender_id, service_type, tracking_number, status, box_count, origin_address_id, destination_address_id) ' +
          "VALUES ($1, $2, $3, 'delivery', $4, 'pending', 1, $5, $5) RETURNING id",
          [org, scope.client_id, scope.sender_id, tracking, address.id]);
        const { rows: [box] } = await db.query(
          'INSERT INTO public.shipment_boxes (shipment_id, organization_id, client_id, box_number, barcode) ' +
          'VALUES ($1, $2, $3, 1, $4) RETURNING id', [shipment.id, org, scope.client_id, tracking + ':1']);
        const { rows: [job] } = await db.query(
          "SELECT public.request_label_generation($1::uuid, 'shipping', NULL, 'load_performance', $2::uuid, 'primary') AS id",
          [shipment.id, box.id]);
        assert(job.id, 'Label fixture did not produce a job');
        labelJobs.push(job.id);
      }
    } finally { await clearWorkflowEngineContext(db); }
  } finally { await db.end(); }
  return {
    'webhook-ingest-http': { WEBHOOK_HTTP_TOKEN: fixtureProfile.webhook.async.token },
    'api-gateway-http': { API_GATEWAY_HTTP_TOKEN: gatewayToken,
      API_GATEWAY_BASE_URL: env.SUPABASE_URL + '/functions/v1/api-gateway' },
    'label-renderer-concurrency': { LABEL_RENDERER_PAYLOAD_JSON: JSON.stringify({ organization_id: org, job_ids: labelJobs }),
      LABEL_RENDERER_HTTP_VUS: String(profile.vus), LABEL_RENDERER_MAX_DURATION: profile.maxDuration },
  };
}

function performanceDatabaseUrl(value) {
  assertLoopbackOnly({ DATABASE_URL: value }, 'performance fixture');
  const url = new URL(value);
  assert(['postgres:', 'postgresql:'].includes(url.protocol) &&
    !['host', 'hostaddr', 'service', 'servicefile'].some(key => url.searchParams.has(key)),
  'Performance database URL must specify its loopback host in the authority');
  // The xk6 PostgreSQL driver requires TLS by default, while the disposable stack uses plain loopback.
  url.searchParams.set('sslmode', 'disable');
  return url.toString();
}

async function runPerformance(env) {
  assert(env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted' && process.platform === 'linux',
    'Performance tests require a disposable Linux GitHub-hosted runner');
  for (const key of ['DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY']) {
    assert(env[key], 'Missing disposable stack setting ' + key);
  }
  assertLoopbackOnly(env, 'performance fixture');
  const databaseUrl = performanceDatabaseUrl(env.DATABASE_URL);
  assert(/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? ''), 'Missing tested commit');
  assert(Number.isInteger(profile.iterations) && profile.iterations > 0 && profile.iterations <= 10 &&
    Number.isInteger(profile.vus) && profile.vus > 0 && profile.vus <= 2 &&
    Number.isInteger(profile.httpRequestsPerSecond) && profile.httpRequestsPerSecond > 0 &&
    profile.httpRequestsPerSecond <= 2 && /^([1-9]|[12][0-9]|30)s$/.test(profile.maxDuration),
  'Invalid disposable performance budget');
  const checkedOut = (await run('git', ['rev-parse', 'HEAD'], { timeout: 5000, quiet: true })).trim();
  assert.equal(checkedOut, env.GITHUB_SHA, 'Performance input does not match the tested commit');
  const report = { sha: env.GITHUB_SHA, profile, baseline: 'configured latency ceilings', scenarios: {} };
  const reportFile = 'ci-reports/load-performance.json';
  const persist = () => fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'k6-verified-'));
  try {
    persist();
    const binary = await buildK6(directory);
    const fixtures = await seedFixtures(env);
    const { signedRendererHeaders } = require('../../tests/integration/helpers/renderer-request.js');
    for (const [name, { file, limits }] of Object.entries(scenarios)) {
      const exportPath = path.join(directory, name + '.json');
      const options = { ...fixtures[name] };
      if (name === 'day1-onboarding-pressure' || name === 'label-renderer-concurrency') {
        const rendererUrl = env.SUPABASE_URL + '/functions/v1/label-renderer';
        options.LOAD_RENDERER_HEADERS = JSON.stringify(await Promise.all(
          Array.from({ length: profile.iterations }, () => signedRendererHeaders(rendererUrl, env))));
      }
      if (name === 'day1-onboarding-pressure') {
        const { PDFDocument } = require('pdf-lib');
        const pdf = await PDFDocument.create();
        pdf.addPage();
        Object.assign(options, {
          LOAD_SYNTHETIC_PDF: Buffer.from(await pdf.save()).toString('base64'),
          DAY1_TENANTS: String(profile.vus), DAY1_VUS: String(profile.vus), DAY1_DURATION: profile.maxDuration,
          DAY1_AUTO_CREATE_TENANTS: '1',
          DAY1_SETUP_DB_RETRY_ATTEMPTS: '1', DAY1_RUNTIME_DB_CONNECT_RETRY_ATTEMPTS: '1',
          DAY1_TEARDOWN_DB_RETRY_ATTEMPTS: '1',
        });
      }

      const args = ['run', '--quiet', '--rps', String(profile.httpRequestsPerSecond),
        '--max-redirects', '0', '--summary-trend-stats', 'p(95),p(99)', '--summary-export', exportPath];
      if (name !== 'label-renderer-concurrency') args.push('--vus', String(profile.vus),
        '--iterations', String(profile.iterations), '--duration', profile.maxDuration);
      const k6Env = { PATH: env.PATH, HOME: env.HOME, DATABASE_URL: databaseUrl, SUPABASE_URL: env.SUPABASE_URL,
        SUPABASE_ANON_KEY: env.SUPABASE_ANON_KEY, LABEL_RENDERER_DB_JWT: env.LABEL_RENDERER_DB_JWT,
        SUPABASE_SERVICE_ROLE_KEY: env.SUPABASE_SERVICE_ROLE_KEY, K6_NO_USAGE_REPORT: 'true', ...options };
      let exitCode = 0;
      try { await run(binary, [...args, file], { env: k6Env, timeout: 90_000,
        quiet: true, printQuietFailure: false }); }
      catch (error) {
        exitCode = error.failure?.exitCode ?? null;
        console.error(name + ': ' + (error.failure?.outputTail?.trim() || error.message));
      }
      const metrics = fs.existsSync(exportPath) ? (JSON.parse(fs.readFileSync(exportPath, 'utf8')).metrics ?? {}) : {};
      const result = compare(metrics, limits);
      if (exitCode !== 0) result.failures.push('k6 exit ' + exitCode);
      report.scenarios[name] = result;
      persist();
      console.log(name + ': ' + (result.failures.join(', ') || 'PASS'));
    }
    assert(Object.values(report.scenarios).every(result => !result.failures.length), 'Performance scenario failures');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const modes = {
  // Writes the composite action's cache key and path.
  'cache-key': async env => fs.appendFileSync(env.GITHUB_OUTPUT,
    'key=' + moduleCacheKey() + '\npath<<K6_GO_PATHS\n' + moduleCachePaths(env).join('\n') + '\nK6_GO_PATHS\n'),
  'cache-verify': async env => console.log('k6 Go module cache: ' + await verifyModuleCache(env)),
};

if (require.main === module) {
  const mode = process.argv[2];
  assert(mode === undefined || Object.hasOwn(modes, mode), 'Unknown mode ' + mode);
  (mode ? modes[mode] : runPerformance)(process.env).catch(error => {
    console.error('[load-test] ' + sanitize(error.message));
    process.exitCode = 1;
  });
}

module.exports = {
  compare, goEnvironment, moduleCacheKey, moduleCachePaths, performanceDatabaseUrl, runPerformance, verifyModuleCache,
};
