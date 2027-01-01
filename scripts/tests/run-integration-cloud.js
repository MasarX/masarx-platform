#!/usr/bin/env node
/**
 * Cloud integration test runner (Jest)
 *
 * Centralizes CI-friendly integration test execution so workflows and verify
 * pipelines can tune parallelism via env without duplicating CLI flags.
 */
/* eslint-disable no-console */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { loadEnv } = require('../utils/load-env');
const { dev_smoke: edgeSmoke } = require('../../config/edge/functions.json');

function isTruthy(value) {
  return /^(1|true|yes)$/i.test(String(value || '').trim());
}

function firstNonEmpty(values) {
  for (const value of values || []) {
    if (String(value || '').trim()) return String(value).trim();
  }
  return '';
}

function resolveIntegrationEdgeAuthAliases(env = process.env) {
  const nextEnv = { ...env };
  const sharedEdgeToken = firstNonEmpty([
    nextEnv.EDGE_TASK_TOKEN,
    nextEnv.API_CALLER_SHARED_SECRET,
    nextEnv.API_CALLER_DB_JWT,
  ]);

  if (sharedEdgeToken && !firstNonEmpty([nextEnv.EDGE_TASK_TOKEN])) {
    nextEnv.EDGE_TASK_TOKEN = sharedEdgeToken;
  }

  return nextEnv;
}

const EDGE_DEPENDENT_SPECS = [
  /^edge\//,
  /^audit-delivery-worker\.integration\.test\.js$/,
  /-edge\.test\.js$/,
  /^(api-gateway-ingest|outbound-queue|webhook-ingest|webhook-replay-stress)\.test\.js$/,
  /^integrations\/studio-server-native\.test\.js$/,
  /^label\/(arabic-render|label-renderer-[^/]+|shipments-print-cloud-benchmark)\.test\.js$/,
  /^label-designer\/label-designer\.e2e\.test\.js$/,
  /^marketing\/lead-duplicate-recovery\.test\.js$/,
  /^pitch\/pitch-demo-live\.test\.js$/,
  /^providers\/importer-(auto-gen|explicit)\.test\.js$/,
  /^workspace\/landing-intake-readback\.test\.js$/,
];

function resolveJestBin() {
  try {
    return require.resolve('jest/bin/jest');
  } catch (e) {
    throw new Error('Unable to resolve jest binary. Run `npm ci` first.');
  }
}

function resolveCpuCount(runtime = {}) {
  const provided = Number(runtime.cpuCount);
  if (Number.isFinite(provided) && provided > 0) return Math.floor(provided);
  if (typeof os.availableParallelism === 'function') {
    const parallel = Number(os.availableParallelism());
    if (Number.isFinite(parallel) && parallel > 0) return Math.floor(parallel);
  }
  const cpus = Array.isArray(os.cpus()) ? os.cpus().length : 0;
  return Number.isFinite(cpus) && cpus > 0 ? cpus : 0;
}

function resolveAutoMaxWorkers(runtime = {}) {
  const cpuCount = resolveCpuCount(runtime);
  if (!cpuCount) return '';
  const workers = Math.max(Math.min(2, cpuCount), Math.min(4, Math.floor(cpuCount * 0.75)));
  return String(workers);
}

function resolveIntegrationJestMaxWorkers(env = process.env, runtime = {}) {
  const raw = String(env.INTEGRATION_JEST_MAX_WORKERS || '').trim();
  if (!raw) return '';
  if (/^auto$/i.test(raw)) {
    return resolveAutoMaxWorkers(runtime);
  }
  return raw;
}

function runNodeScript(scriptPath, { env, label }) {
  const args = [scriptPath];
  const res = spawnSync(process.execPath, args, { stdio: 'inherit', env });
  if (res.error) {
    throw new Error(`${label} failed to start: ${res.error.message}`);
  }
  const status = typeof res.status === 'number' ? res.status : 1;
  if (status !== 0) {
    throw new Error(`${label} failed with exit code ${status}`);
  }
}

function resolveTestPathIgnorePatterns(env = process.env) {
  const configuredPatterns = String(env.INTEGRATION_JEST_TEST_PATH_IGNORE || '')
    .trim()
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return Array.from(new Set(configuredPatterns));
}

function normalizePathSlashes(value) {
  return String(value || '').replace(/\\/g, '/');
}

function parseRunTestsByPathArgs(argv = []) {
  const list = [];
  const args = Array.isArray(argv) ? argv : [];
  let capture = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] || '').trim();
    if (!arg) continue;
    if (arg === '--runTestsByPath' || arg === '--runTestsByPath=true') {
      capture = true;
      continue;
    }
    if (capture && arg.startsWith('-')) {
      capture = false;
      continue;
    }
    if (capture) {
      list.push(arg);
    }
  }
  return list;
}

function integrationSpecPath(arg) {
  return /^tests\/integration\/(.+\.test\.js)$/.exec(
    normalizePathSlashes(path.relative(process.cwd(), path.resolve(normalizePathSlashes(arg)))),
  )?.[1];
}

function needsEdge(argv) {
  const selected = parseRunTestsByPathArgs(argv);
  const pathModeDisabled = argv.includes('--no-runTestsByPath') || argv.includes('--runTestsByPath=false');
  if (pathModeDisabled || !selected.length || selected.some((arg) => !integrationSpecPath(arg))) return true;

  // Jest also accepts positional paths before the flag and after other options.
  return argv
    .filter((arg) => !arg.startsWith('-'))
    .map(integrationSpecPath)
    .some((file) => file && EDGE_DEPENDENT_SPECS.some((pattern) => pattern.test(file)));
}

async function checkEdgeReadiness(env, argv) {
  if (!needsEdge(argv)) return;

  const skipFlags = ['EDGE_DEPLOY_SKIP', 'VERIFY_SKIP_EDGE_DEPLOY'].filter((flag) => isTruthy(env[flag]));
  if (skipFlags.length) {
    throw new Error(`Edge deployment was skipped (${skipFlags.join(', ')}) and Edge-dependent specs are in scope. Deploy Edge or select only non-Edge specs with --runTestsByPath.`);
  }

  const baseUrl = firstNonEmpty([env.SUPABASE_URL, env.EDGE_SUPABASE_URL]);
  if (!baseUrl) throw new Error('SUPABASE_URL or EDGE_SUPABASE_URL is required for Edge-dependent specs.');

  // The tokenless GET checks that the request reached the handler without dispatching work.
  const { status, field, value } = edgeSmoke['api-gateway'];
  let response;
  try {
    response = await fetch(`${baseUrl.replace(/\/+$/, '')}/functions/v1/api-gateway`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error('Edge readiness probe could not reach api-gateway.');
  }
  const body = await response.json().catch(() => null);
  const actual = field.split('.').reduce((current, key) => current?.[key], body);
  if (response.status !== status || response.headers.has('sb-error-code') || actual !== value) {
    throw new Error(`Edge readiness probe received an unexpected api-gateway response (HTTP ${response.status}).`);
  }
}

function extractTrueEnvFlagsFromTestFile(filePath) {
  const out = new Set();
  const absolute = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(absolute)) {
    return out;
  }
  const body = fs.readFileSync(absolute, 'utf8');
  const pattern = /process\.env\.([A-Z0-9_]+)\s*===\s*['"]true['"]/g;
  for (const match of body.matchAll(pattern)) {
    const key = String(match[1] || '').trim();
    if (!key) continue;
    // Restrict auto-enable to explicit runtime toggle names.
    if (!/^RUN_[A-Z0-9_]+$/.test(key)) continue;
    out.add(key);
  }
  return out;
}

function resolveRequiredTestToggles({ argv = [], env = process.env } = {}) {
  const selectedPaths = parseRunTestsByPathArgs(argv)
    .map((entry) => normalizePathSlashes(entry))
    .filter((entry) => /^tests\/integration\/.*\.(test|spec)\.[jt]sx?$/.test(entry));
  if (selectedPaths.length === 0) {
    return {};
  }

  const required = new Set();
  for (const relPath of selectedPaths) {
    const flags = extractTrueEnvFlagsFromTestFile(relPath);
    for (const flag of flags) required.add(flag);
  }

  const out = {};
  for (const flag of required) {
    if (flag === 'RUN_SHIPMENTS_PRINT_BENCHMARK_TEST') continue;
    if (!isTruthy(env[flag])) {
      out[flag] = 'true';
    }
  }
  return out;
}

function buildJestArgs({ configPath, env, argv }) {
  const args = [];
  const maxWorkers = resolveIntegrationJestMaxWorkers(env);
  const explicitRunInBandRaw = env.INTEGRATION_JEST_RUN_IN_BAND;
  const explicitRunInBand = explicitRunInBandRaw == null ? null : isTruthy(explicitRunInBandRaw);
  const runInBand = explicitRunInBand != null ? explicitRunInBand : !maxWorkers;

  args.push('--config', configPath);
  if (runInBand) {
    args.push('--runInBand');
  } else if (maxWorkers) {
    args.push('--maxWorkers', maxWorkers);
  }

  if (isTruthy(env.INTEGRATION_JEST_FORCE_EXIT)) {
    args.push('--forceExit');
  }

  if (isTruthy(env.INTEGRATION_JEST_DETECT_OPEN_HANDLES)) {
    args.push('--detectOpenHandles');
  }

  const patterns = resolveTestPathIgnorePatterns(env);
  for (const p of patterns) {
    args.push('--testPathIgnorePatterns', p);
  }

  const passThrough = Array.isArray(argv) ? argv : [];
  if (passThrough.length) {
    args.push(...passThrough);
  }

  return args;
}

async function prepareIntegration() {
  const callerRunFlags = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => /^RUN_[A-Z0-9_]+$/.test(key)),
  );
  const extraArgs = process.argv.slice(2);
  const print = callerRunFlags.RUN_SHIPMENTS_PRINT_BENCHMARK_TEST === 'true';
  let runtimeEnv;
  if (print || process.env.PRINT_STAGE) {
    runtimeEnv = require('../ci-hosted/shipment-print.cjs').checkedEnvironment(process.env, extraArgs, 'runner');
  } else {
    const selected = extraArgs.map(integrationSpecPath).filter(Boolean);
    if (selected.includes('label/shipments-print-cloud-benchmark.test.js')
        && (selected.length === 1 || callerRunFlags.RUN_SHIPMENTS_PRINT_BENCHMARK_TEST !== 'false')) {
      throw new Error('Shipment print requires explicit opt-in through the disposable hosted runner');
    }
    loadEnv();
    runtimeEnv = { ...resolveIntegrationEdgeAuthAliases(process.env), ...callerRunFlags,
      RUN_SHIPMENTS_PRINT_BENCHMARK_TEST: 'false' };
  }
  // Hosted CI selects files by path while keeping the live-provider flags fixed.
  const requiredToggles = runtimeEnv.INTEGRATION_AUTO_ENABLE_TEST_TOGGLES === '0'
    ? {}
    : resolveRequiredTestToggles({ argv: extraArgs, env: runtimeEnv });
  // Child scripts load the file again, so keep the runner's resolved values authoritative.
  const executionEnv = { ...runtimeEnv, ...requiredToggles, ENV_FILE_OVERRIDE: '0', JEST_RETRY_TIMES: '0' };
  if (Object.keys(requiredToggles).length > 0) {
    console.log(
      `[integration] Auto-enabled test toggles for selected paths: ${Object.keys(requiredToggles)
        .sort()
        .join(', ')}`,
    );
  }
  if (print) {
    executionEnv.PRINT_STAGE = 'fixtures';
    executionEnv.PRINT_SUITE = extraArgs.at(-1);
  }
  await checkEdgeReadiness(executionEnv, extraArgs);
  if (!isTruthy(executionEnv.INTEGRATION_SKIP_EDGE_SHARED_SYNC)) {
    runNodeScript(path.join('scripts', 'edge', 'sync-shared.js'), {
      env: executionEnv,
      label: 'edge:sync-shared',
    });
    runNodeScript(path.join('scripts', 'edge', 'verify-shared.js'), {
      env: executionEnv,
      label: 'edge:verify-shared',
    });
  } else {
    runNodeScript(path.join('scripts', 'edge', 'verify-npm-import-lock.js'), {
      env: executionEnv,
      label: 'edge:verify-npm-import-lock',
    });
  }

  if (!isTruthy(runtimeEnv.INTEGRATION_SKIP_FIXTURE_BOOTSTRAP)) {
    runNodeScript(path.join('scripts', 'tests', 'bootstrap', 'seed-integration-fixtures.js'), {
      env: executionEnv,
      label: 'integration-fixture-bootstrap',
    });
  }

  const configPath = path.join('config', 'tooling', 'jest.config.js');
  const jestBin = resolveJestBin();
  const args = ['--experimental-vm-modules', jestBin, ...buildJestArgs({ configPath, env: executionEnv, argv: extraArgs })];
  if (print) executionEnv.PRINT_STAGE = 'jest';
  return { args, executionEnv };
}

async function main() {
  let setup;
  try {
    setup = await prepareIntegration();
  } catch (error) {
    console.error(`[integration] Setup failure: ${error.message}`);
    return 1;
  }

  const { args, executionEnv } = setup;
  const result = spawnSync(process.execPath, args, { stdio: 'inherit', env: executionEnv });
  if (result.error || result.signal) {
    console.error(`[integration] Jest process failure: ${result.error?.message || result.signal}`);
  } else if (result.status !== 0) {
    console.error(`[integration] Test failure: Jest exited with code ${result.status}`);
  }
  return result.status ?? 1;
}

if (require.main === module) {
  main().then((status) => {
    process.exitCode = status;
  });
}

module.exports = {
  EDGE_DEPENDENT_SPECS,
  buildJestArgs,
  needsEdge,
  resolveAutoMaxWorkers,
  resolveIntegrationJestMaxWorkers,
  resolveIntegrationEdgeAuthAliases,
  normalizePathSlashes,
  parseRunTestsByPathArgs,
  extractTrueEnvFlagsFromTestFile,
  resolveRequiredTestToggles,
  runNodeScript,
  resolveJestBin,
  resolveTestPathIgnorePatterns,
};
