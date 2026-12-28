import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, globSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import securityHeaders from '../../apps/shared/security-headers.js';
import { retry } from '../ci-hosted/process.cjs';
import { RETRYABLE_NETWORK_ERROR_CODES } from '../ops/ci/github-api-retry.js';
import fieldopsHosting from '../ops/vercel/fieldops-dev-hosting.js';
import vercelValidation from '../ops/vercel/validate-build.js';
import preview from '../ops/workspace/preview-project.js';
import supabase from '../ops/workspace/supabase-api.js';
import devHealth from './dev-health.cjs';
import { isDevDispatcherWorkflow, isSweepPassword, sweepEmail, sweepFixtureKeys } from './dev-journey-accounts.cjs';
import { ensureTenantRole } from './dev-sweep-role.cjs';
import {
  FixtureError, devConsoleFixture, isStagingDeployRef, mask, request, requireFixture, sweepDevFixtures,
  verifyFixtureSession, withDevFixture,
} from './dev-synthetic-fixture.cjs';

const env = process.env;
const originVariables = {
  build: 'CONSOLE_V2_BUILD_ORIGIN', dev: 'CONSOLE_V2_DEV_ORIGIN', stg: 'CONSOLE_V2_STG_ORIGIN', prod: 'CONSOLE_V2_PROD_ORIGIN',
};
const deploymentLabel = { stg: 'staging', prod: 'production' }[env.DEPLOY_ENV] ?? 'DEV';
const assets = resolve('apps/console-v2/dist');
const worker = resolve('tooling/apps/console-v2-worker/index.mjs');
const wrangler = resolve('tooling/apps/deploy/node_modules/.bin/wrangler');
const { cloudflareApi, cloudflareFreeAssets } = JSON.parse(readFileSync(
  new URL('../../config/ci/managed-hosting.json', import.meta.url), 'utf8',
));
const { FIELDOPS_BASE_PATH, exportFieldopsWeb } = fieldopsHosting;
const mapWorker = JSON.parse(readFileSync(new URL('../../packages/ui/map-worker-asset.json', import.meta.url), 'utf8'));
const sha = env.CI_EXPECTED_SHA || env.GITHUB_SHA;
const shaPattern = /^[a-f0-9]{40}$/;
const runNumberPattern = /^\d+$/;
const entryScript = /<script\b[^>]*\bsrc="(\/assets\/[\w.-]+\.js)"[^>]*>/;
const { buildFieldopsSecurityHeaders, buildStaticSecurityHeaders, normalizeTrustedOrigin } = securityHeaders;
const sweepRoles = JSON.parse(readFileSync(new URL('../../config/dev/sweep-roles.json', import.meta.url), 'utf8'));
const { additionalReadCapabilities } = JSON.parse(
  readFileSync(new URL('../../config/dev/console-v2-readout.json', import.meta.url), 'utf8'),
);
const dispatcherSignInWaitMs = 30_000;
const dispatcherError = 'DEV_DISPATCHER_UNVERIFIED';
const dispatcherReadError = `The ${deploymentLabel} dispatcher did not render a shipment from the live API.`;
const dispatcherCleanupError = 'DEV_DISPATCHER_CLEANUP_FAILED';
const dispatcherCleanupExit = 22;
const dispatcherRole = 'dispatcher';
const { scope, required, optional } = sweepRoles[dispatcherRole];
const dispatcherRequired = [...required, ...additionalReadCapabilities];
const dispatcherFixtureStages = {
  configuration: 'fixture configuration',
  credentials: 'fixture credentials',
  database: 'fixture database',
  databaseClose: 'fixture database close',
  authCreate: 'fixture auth user creation',
  fixture: 'fixture seeding',
  signIn: 'fixture sign-in',
};
const dispatcherFixtureExit = {
  ...dispatcherFixtureStages,
  cleanupDatabase: dispatcherCleanupError,
  cleanupAuth: dispatcherCleanupError,
  cleanupVerify: dispatcherCleanupError,
};

class DeployError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

class ServedEntryNotReady extends DeployError {}

function requireValue(condition, message) {
  if (!condition) throw new DeployError(message);
}

function dispatcherStageError(stage, cause, code) {
  const reason = code ? `${code}, ${cause}` : cause;
  return new DeployError(`${dispatcherReadError} Stage: ${stage} (${reason}).`);
}

export async function checkDispatcherStage(stage, check, readStatus, code) {
  try {
    return await check();
  } catch (error) {
    // Browser and provider error messages can include credentials or request data.
    const status = readStatus?.() ?? error?.status;
    const cause = Number.isInteger(status) && status >= 400 && status <= 599
      ? `HTTP ${status}`
      : isReadoutTimeout(error) ? 'timeout' : 'check failed';
    // Identity stages always carry the fixed code DELIVERY.md documents, however the error was wrapped.
    const label = typeof stage === 'function' ? stage() : stage;
    throw dispatcherStageError(label, cause, code);
  }
}

export function targetOrigin(environment = env) {
  const variable = originVariables[environment.DEPLOY_ENV ?? 'dev'];
  requireValue(variable, 'DEPLOY_ENV must be dev, stg or prod. The build environment is also supported for immutable artifact creation.');
  const configured = environment[variable];
  const origin = normalizeTrustedOrigin(configured);
  requireValue(origin?.startsWith('https://') && origin === configured
    && !new URL(origin).port, `Set ${variable} to the verified HTTPS origin.`);
  requireValue(environment.CORS_ALLOW_ORIGIN?.split(',').map(normalizeTrustedOrigin).includes(origin),
    'The Console V2 origin is missing from the deployment web allowlist.');
  return origin;
}

function buildId() {
  requireValue(shaPattern.test(sha) && runNumberPattern.test(env.GITHUB_RUN_ID)
    && runNumberPattern.test(env.GITHUB_RUN_ATTEMPT), 'Invalid workflow commit or attempt identity.');
  return `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
}

function markerPath() {
  return `/__deploy/${env.DEPLOY_ENV ?? 'dev'}-build-${buildId()}.txt`;
}

function configPath() {
  return join(env.RUNNER_TEMP, 'console-v2-wrangler.json');
}

function workerCommand(args, message, commandEnv = env) {
  try {
    execFileSync(wrangler, [...args, '--config', configPath()], {
      env: commandEnv, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, killSignal: 'SIGKILL',
    });
  } catch {
    throw new DeployError(message);
  }
}

export function checkAssetLimits(files, limits = cloudflareFreeAssets) {
  requireValue(files.length <= limits.maxFiles, 'The combined Worker build exceeds the free-tier asset file count.');
  requireValue(files.every(size => size <= limits.maxFileBytes),
    'The combined Worker build contains an asset larger than the free-tier file limit.');
}

function assetFiles() {
  return readdirSync(assets, { recursive: true, withFileTypes: true }).filter(file => !file.isDirectory()).map(file => {
    requireValue(file.isFile(), 'The Worker asset directory must contain only regular files.');
    return relative(assets, join(file.parentPath, file.name));
  }).sort();
}

export function assetRouting(fieldops, options) {
  const consoleHeaders = buildStaticSecurityHeaders().map(({ key, value }) => `  ${key}: ${value}`);
  const rules = ['/*', ...consoleHeaders];
  const runWorkerFirst = ['/*', '!/assets/*', '!/__deploy/*'];
  if (fieldops) {
    const headers = buildFieldopsSecurityHeaders(options)
      .filter(({ key, value }) => !consoleHeaders.includes(`  ${key}: ${value}`));
    rules.push('', `${fieldops}/*`, '  ! Permissions-Policy', '  ! Cache-Control',
      ...headers.map(({ key, value }) => `  ${key}: ${value}`));
    runWorkerFirst.push(`!${fieldops}/_expo/static/*`, `!${fieldops}/assets/*`,
      ...[mapWorker.filename, ...mapWorker.companions].map(file => `!${fieldops}/${file}`));
  }
  requireValue(rules.every(line => line.length <= 2000), 'A Worker asset header exceeds the Cloudflare line limit.');
  return { headers: `${rules.join('\n')}\n`, runWorkerFirst };
}

function prepare() {
  const origin = targetOrigin();
  requireValue(/^[a-z][a-z0-9-]{0,62}$/.test(env.CLOUDFLARE_WORKER_CONSOLE_V2),
    'Set CLOUDFLARE_WORKER_CONSOLE_V2 to the approved Worker name.');
  const supabase = normalizeTrustedOrigin(env.VITE_SUPABASE_URL);
  requireValue(/^[a-z]{20}$/.test(env.SUPABASE_PROJECT_REF)
    && supabase === preview.buildSupabaseProjectUrl(env.SUPABASE_PROJECT_REF),
    'Console V2 requires the configured Supabase project origin.');
  requireValue(env.VITE_USE_SEED === 'false', 'Console V2 must build with VITE_USE_SEED=false.');
  try {
    vercelValidation.validatePublicKey(env.VITE_SUPABASE_ANON_KEY);
  } catch (error) {
    throw new DeployError(error.message);
  }
  const checkout = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  requireValue(checkout === sha, 'Checkout does not match the workflow SHA.');
  const marker = markerPath();
  const placeholder = randomBytes(18).toString('hex');

  execFileSync('npm', ['run', 'build', '--workspace', '@masarx/console-v2'], {
    env: {
      ...env,
      CONSOLE_V2_CSP_NONCE_PLACEHOLDER: placeholder,
      VITE_AUTH_REDIRECT_URL: 'https://console-v2.runtime.invalid/auth/callback',
    },
    stdio: 'inherit',
  });
  execFileSync('npm', ['run', 'check:bundle-size', '--workspace', '@masarx/console-v2'], { stdio: 'inherit' });
  const shell = readFileSync(join(assets, 'index.html'), 'utf8');
  requireValue(shell.includes(`nonce="${placeholder}"`) && !globSync('**/*.map', { cwd: assets }).length,
    'The build must contain a CSP nonce placeholder and exclude source maps.');

  const links = [...shell.matchAll(/<link\s[^>]*>/g)].map(([link]) => link);
  const stylesheetOrigins = new Set(links.filter(link => /\brel="stylesheet"/.test(link))
    .map(link => link.match(/\bhref="(https:\/\/[^"/]+)[/"]/)?.[1]).filter(Boolean));
  const fontOrigins = new Set(links.filter(link => /\brel="preconnect"/.test(link) && /\bcrossorigin\b/.test(link))
    .map(link => link.match(/\bhref="(https:\/\/[^"/]+)[/"]/)?.[1]).filter(Boolean));
  const fieldops = ['dev', 'build'].includes(env.DEPLOY_ENV) ? FIELDOPS_BASE_PATH : undefined;
  if (fieldops) {
    exportFieldopsWeb({
      cwd: process.cwd(),
      exportDir: join(assets, fieldops),
      env: { ...env, NEXT_PUBLIC_SUPABASE_URL: supabase, NEXT_PUBLIC_SUPABASE_ANON_KEY: env.VITE_SUPABASE_ANON_KEY,
        EXPO_PUBLIC_SUPABASE_URL: supabase, EXPO_PUBLIC_SUPABASE_ANON_KEY: env.VITE_SUPABASE_ANON_KEY },
    });
  }
  mkdirSync(join(assets, '__deploy'), { recursive: true });
  writeFileSync(join(assets, marker), `${sha}\n`);
  const routing = assetRouting(fieldops, {
    supabaseUrl: supabase,
    trustedExternalDataOrigins: env.NEXT_PUBLIC_UI_TRUSTED_EXTERNAL_DATA_ORIGINS ?? '',
    mapTileOrigins: env.NEXT_PUBLIC_UI_MAP_TILE_ORIGINS ?? '',
  });
  writeFileSync(join(assets, '_headers'), routing.headers);
  checkAssetLimits(assetFiles().filter(file => file !== '_headers').map(file => statSync(join(assets, file)).size));

  writeFileSync(configPath(), JSON.stringify({
    name: env.CLOUDFLARE_WORKER_CONSOLE_V2,
    main: worker,
    compatibility_date: '2026-11-24',
    workers_dev: false,
    preview_urls: false,
    assets: {
      directory: assets,
      binding: 'ASSETS',
      html_handling: 'none',
      run_worker_first: routing.runWorkerFirst,
    },
    vars: {
      DEV_ORIGIN: origin,
      FIELDOPS_BASE_PATH: fieldops,
      SUPABASE_URL: supabase,
      NONCE_PLACEHOLDER: placeholder,
      TRUSTED_EXTERNAL_DATA_ORIGINS: env.NEXT_PUBLIC_UI_TRUSTED_EXTERNAL_DATA_ORIGINS ?? '',
      MAP_TILE_ORIGINS: env.NEXT_PUBLIC_UI_MAP_TILE_ORIGINS ?? '',
      FONT_STYLESHEET_ORIGINS: [...stylesheetOrigins].join(','),
      FONT_ASSET_ORIGINS: [...fontOrigins].join(','),
    },
  }));
}

function matchesCustomDomainHostname(domain, hostname) {
  return typeof domain?.hostname === 'string' && domain.hostname.toLowerCase() === hostname.toLowerCase();
}

// Names each failed condition without printing the host or Worker name, so public logs show which one to fix.
export function customDomainFailures(domains, hostname, name) {
  if (!Array.isArray(domains)) return ['result is not a list'];
  const matches = domains.filter(domain => matchesCustomDomainHostname(domain, hostname));
  const counts = `visible domains=${domains.length}, matching hostname=${matches.length}`;
  if (matches.length !== 1) return [`expected 1 matching domain (${counts})`];
  const [domain] = matches;
  const flag = value => (typeof value === 'boolean' ? value : typeof value);
  const failed = [
    domain.service !== name && 'service differs',
    domain.enabled !== true && `enabled=${flag(domain.enabled)}`,
    domain.previews_enabled !== false && `previews_enabled=${flag(domain.previews_enabled)}`,
  ].filter(Boolean);
  return failed.length ? [counts, ...failed] : [];
}

export function jsonRequest(url, options, operation, wait = delay) {
  return retry(operation, async () => {
    const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20_000) });
    if (response.ok) return response.json();
    void response.body?.cancel().catch(() => {});
    throw Object.assign(new DeployError(`${operation} failed with HTTP ${response.status}.`), {
      status: response.status,
    });
  }, wait, {
    attempts: 3,
    quiet: true,
    retryable: error => error.status === 429 || (error.status >= 500 && error.status < 600)
      || error.name === 'TimeoutError' || error.name === 'AbortError'
      || RETRYABLE_NETWORK_ERROR_CODES.has(error.cause?.code ?? error.code)
      || error.message === 'terminated' || error.message === 'socket hang up'
      || (error.message === 'fetch failed' && !error.cause),
  });
}

function providerRead(url, token, operation) {
  return jsonRequest(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }, operation);
}

function workerScriptPath(name) {
  return `/scripts/${encodeURIComponent(name)}`;
}

export async function checkDomain(cf, hostname, name) {
  const domains = await cf(`/domains?service=${encodeURIComponent(name)}`, `${deploymentLabel} custom-domain readback`);
  const failed = customDomainFailures(domains, hostname, name);
  const script = workerScriptPath(name);
  if (failed.length && Array.isArray(domains) && !domains.some(domain => matchesCustomDomainHostname(domain, hostname))) {
    const unavailable = error => Number.isInteger(error?.status) ? `unavailable (HTTP ${error.status})` : 'unavailable';
    const [accountDomains, workerVisible] = await Promise.all([
      // shortcut: Count the first page, use pagination metadata if an account-wide total is needed.
      cf('/domains', `${deploymentLabel} account domains readback`)
        .then(result => Array.isArray(result) ? result.length : 'unavailable', unavailable),
      cf(`${script}/settings`, `${deploymentLabel} Worker settings readback`)
        .then(() => 'yes', error => error?.status === 404 || error?.hasCloudflareError === true ? 'no' : unavailable(error)),
    ]);
    failed.push(`account domains=${accountDomains}`, `worker visible=${workerVisible}`);
  }
  requireValue(failed.length === 0,
    `The approved custom domain must route to the ${deploymentLabel} Worker with previews disabled. Failed: ${failed.join(', ')}.`);
  const subdomain = await cf(`${script}/subdomain`, `${deploymentLabel} Worker subdomain readback`);
  requireValue(subdomain.enabled === false && subdomain.previews_enabled === false,
    `Disable the ${deploymentLabel} Worker provider subdomain and preview URLs before deploying.`);
}

export function readWranglerDeploymentId(path, name) {
  let receipts;
  try {
    receipts = readFileSync(path, 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).filter(entry => entry?.type === 'version-deploy');
  } catch {
    throw new DeployError('Wrangler deployment receipt could not be read.');
  }
  const [receipt] = receipts;
  requireValue(receipts.length === 1 && receipt.version === 1 && receipt.worker_name === name,
    'Wrangler did not report one Console V2 deployment for the configured Worker.');
  requireValue(devHealth.isWorkerId(receipt.deployment_id),
    'Wrangler did not report a valid Console V2 deployment ID.');
  return receipt.deployment_id;
}

export async function confirmWorkerDeployment(cf, script, deploymentId, tag, artifactDigest) {
  requireValue(devHealth.isWorkerId(deploymentId), 'Wrangler did not report a valid Console V2 deployment ID.');
  const versionId = await devHealth.readWorkerDeploymentVersion(
    path => cf(script + path, deploymentLabel + ' Worker deployment readback'), deploymentId);
  requireValue(versionId, 'Cloudflare did not confirm the Console V2 deployment at 100% traffic.');
  const version = await cf(`${script}/versions/${versionId}`, `${deploymentLabel} Worker version readback`);
  requireValue(version.id === versionId && version.annotations?.['workers/tag'] === tag
    && version.annotations['workers/message'] === artifactDigest,
  'The Console V2 deployment does not match this checkout and asset digest.');
  return versionId;
}

async function deploy() {
  const origin = targetOrigin();
  const name = env.CLOUDFLARE_WORKER_CONSOLE_V2;
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const staging = isStagingDeployRef(env);
  const dev = env.DEPLOY_ENV === 'dev' && env.GITHUB_REF === 'refs/heads/main';
  requireValue((dev || staging) && /^[a-f0-9]{32}$/.test(account) && env.CLOUDFLARE_API_TOKEN?.trim() && env.GH_TOKEN,
    'Console V2 requires the approved deployment ref, account and deploy credentials.');
  const config = JSON.parse(readFileSync(configPath(), 'utf8'));
  requireValue(config.name === name && config.vars.DEV_ORIGIN === origin,
    'The prepared Worker does not match the configured target.');

  const cf = async (path, operation) => {
    const body = await providerRead(`${cloudflareApi}/accounts/${account}/workers${path}`,
      env.CLOUDFLARE_API_TOKEN, operation);
    if (body?.success !== true || body.result == null) {
      const error = new DeployError(`${operation} returned no result.`);
      error.hasCloudflareError = body?.success === false && Array.isArray(body.errors)
        && body.errors.some(entry => Number.isInteger(entry?.code));
      throw error;
    }
    return body.result;
  };
  const script = workerScriptPath(name);
  const github = (path, operation) => providerRead(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}${path}`,
    env.GH_TOKEN, operation);
  const hostname = new URL(origin).hostname;
  const activeVersion = async () => {
    const id = await devHealth.activeWorkerVersion(path => cf(`${script}${path}`, `${deploymentLabel} Worker deployment readback`));
    if (!id) return null;
    const version = await cf(`${script}/versions/${id}`, `${deploymentLabel} Worker version readback`);
    requireValue(version.id === id, 'Cloudflare returned a different Worker version.');
    return version;
  };
  const deploymentAllowed = async current => {
    const currentTag = current?.annotations?.['workers/tag'];
    const deployedSha = /^(?<sha>[a-f0-9]{40})-\d+-\d+$/.exec(currentTag)?.groups.sha;
    if (!deployedSha) {
      const tip = (await github('/git/ref/heads/main', 'Main tip readback')).object?.sha;
      requireValue(shaPattern.test(tip), 'GitHub did not return the main tip SHA.');
      if (tip === sha) return true;
      const comparison = await github(`/compare/${sha}...${tip}`, 'Main ancestry readback');
      requireValue(comparison.status === 'ahead', 'The initial deployment must target a commit on main.');
      // Staging uses the approved release candidate even when main has advanced.
      return staging;
    }
    if (deployedSha === sha) return true;
    const comparison = await github(`/compare/${deployedSha}...${sha}`, `${deploymentLabel} Worker ancestry readback`);
    requireValue(['ahead', 'behind'].includes(comparison.status), 'The Worker commit ancestry is divergent.');
    return comparison.status === 'ahead';
  };
  const superseded = () => appendFileSync(env.GITHUB_OUTPUT, 'superseded=true\n');

  await checkDomain(cf, hostname, name);
  if (!await deploymentAllowed(await activeVersion())) return superseded();
  const digest = createHash('sha256');
  const files = assetFiles();
  checkAssetLimits(files.filter(file => file !== '_headers').map(file => statSync(join(assets, file)).size));
  for (const file of files) {
    digest.update(JSON.stringify([file, createHash('sha256').update(readFileSync(join(assets, file))).digest('hex')]));
  }
  const artifactDigest = digest.digest('hex');
  const tag = `${sha}-${buildId()}`;
  workerCommand(['versions', 'upload', '--tag', tag, '--message', artifactDigest],
    'Cloudflare rejected the Console V2 Worker version upload.');

  await checkDomain(cf, hostname, name);
  const previous = await activeVersion();
  if (!await deploymentAllowed(previous)) return superseded();
  if (dev || staging) {
    devHealth.recordPublication('console-v2', { origin, name, previous: previous?.id ?? null, tag },
      env.CLOUDFLARE_API_TOKEN);
  }
  const deploymentOutput = dev && join(env.RUNNER_TEMP, 'console-v2-deploy.ndjson');
  workerCommand(['versions', 'deploy', '--version-tag', `${tag}@100%`, '--yes'],
    'Cloudflare rejected the Console V2 Worker version deployment.',
    dev ? { ...env, WRANGLER_OUTPUT_FILE_PATH: deploymentOutput } : env);
  let versionId;
  if (dev) {
    // The latest deployments list can still point at the previous Worker during publication.
    const deploymentId = readWranglerDeploymentId(deploymentOutput, name);
    versionId = await confirmWorkerDeployment(cf, script, deploymentId, tag, artifactDigest);
  } else {
    const uploaded = await activeVersion();
    requireValue(uploaded?.annotations?.['workers/tag'] === tag
      && uploaded.annotations['workers/message'] === artifactDigest,
    'Active Cloudflare version does not match this checkout and asset digest.');
    versionId = uploaded.id;
  }
  await checkDomain(cf, hostname, name);
  appendFileSync(env.GITHUB_STEP_SUMMARY,
    `\nConsole V2 ${deploymentLabel} · commit \`${sha}\` · assets SHA-256 \`${artifactDigest}\` · Worker version \`${versionId}\`\n`
    + '\nCustom domain enabled. Provider subdomain and preview URLs disabled.\n');
}

function fetchAsset(origin, path, headers = {}) {
  return fetch(new URL(path, origin), {
    redirect: 'manual', signal: AbortSignal.timeout(10_000), headers: { 'Cache-Control': 'no-cache', ...headers },
  });
}

function isReadoutTimeout(error) {
  return error?.name === 'TimeoutError' || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(error?.cause?.code ?? error?.code);
}

async function checkReadoutProbe(stage, check) {
  try {
    return await check();
  } catch (error) {
    // Only deploy-authored messages can be logged safely.
    const reason = error instanceof DeployError ? error.message
      : isReadoutTimeout(error) || error?.name === 'AbortError' ? 'The probe timed out.' : 'The probe did not complete.';
    const Failure = error instanceof ServedEntryNotReady ? ServedEntryNotReady : DeployError;
    throw new Failure(`${stage} failed. ${reason}`);
  }
}

function requireStatus(response, status) {
  if (response.status !== status) {
    void response.body?.cancel().catch(() => {});
    throw new DeployError(`Expected HTTP ${status}, received HTTP ${response.status}.`);
  }
}

async function verifyFieldops(origin) {
  const base = `${FIELDOPS_BASE_PATH}/`;
  await checkReadoutProbe('FieldOps bare-path redirect', async () => {
    const redirect = await fetchAsset(origin, `${FIELDOPS_BASE_PATH}?check=1`);
    requireStatus(redirect, 307);
    requireValue(redirect.headers.get('location') === `${base}?check=1`,
      'Expected the directory location with the original query.');
  });

  const exportDir = join(assets, FIELDOPS_BASE_PATH);
  const bundles = await checkReadoutProbe('FieldOps export entry inventory', () => {
    const shell = readFileSync(join(exportDir, 'index.html'), 'utf8');
    const paths = [...shell.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/g)]
      .map(([, src]) => new URL(src, new URL(base, origin)).pathname)
      .filter(path => path.startsWith(`${base}_expo/static/`));
    requireValue(paths.length > 0, 'The export HTML has no Expo entry script.');
    return paths;
  });
  const javascript = /^(?:text|application)\/javascript\b/;
  const checks = [
    ['directory index', base, 'index.html', /^text\/html\b/],
    ['explicit index', `${base}index.html`, 'index.html', /^text\/html\b/],
    ['manifest.json', `${base}manifest.json`, 'manifest.json', /^application\/(?:manifest\+)?json\b/],
    ...['icon-192.png', 'icon-512.png'].map(name => [name, `${base}${name}`, name, /^image\/png\b/]),
    ...['sw.js', 'register-sw.js', mapWorker.filename, ...mapWorker.companions].map(name =>
      [name, `${base}${name}`, name, javascript]),
    ...bundles.map((path, index) => [`Expo entry bundle ${index + 1}`, path, path.slice(base.length), javascript]),
  ];
  const headers = await checkReadoutProbe('FieldOps expected header configuration', () => {
    const { vars } = JSON.parse(readFileSync(configPath(), 'utf8'));
    return buildFieldopsSecurityHeaders({
      supabaseUrl: vars.SUPABASE_URL,
      trustedExternalDataOrigins: vars.TRUSTED_EXTERNAL_DATA_ORIGINS,
      mapTileOrigins: vars.MAP_TILE_ORIGINS,
    });
  });
  for (const [name, path, file, mime] of checks) {
    await checkReadoutProbe(`FieldOps ${name}`, async () => {
      const response = await fetchAsset(origin, path);
      requireStatus(response, 200);
      requireValue(mime.test(response.headers.get('content-type') ?? ''), 'Unexpected MIME type.');
      requireValue(headers.every(({ key, value }) => response.headers.get(key) === value)
        && !response.headers.has('service-worker-allowed'), 'Unexpected security or service-worker headers.');
      const expected = readFileSync(join(exportDir, decodeURIComponent(file)));
      requireValue(Buffer.from(await response.arrayBuffer()).equals(expected), 'Served bytes differ from the export.');
    });
  }
  await checkReadoutProbe('FieldOps missing Expo asset', async () => {
    const missing = await fetchAsset(origin, `${base}_expo/static/missing-${buildId()}.js`, { Accept: 'text/html' });
    requireStatus(missing, 404);
  });
}

const fieldopsPwaTimeoutMs = 90_000;
// Keep browser and report data out of the public deploy log.
const fieldopsPwaTitles = new Set([
  'FieldOps web shell is installable and fits a mobile viewport',
  'FieldOps public shell can reload offline without caching API responses',
]);

function pwaSpecs(suites) {
  return suites.flatMap(suite => [...(suite.specs ?? []), ...pwaSpecs(suite.suites ?? [])]);
}

export function fieldopsPwaFailures(result) {
  if (result.error?.code === 'ETIMEDOUT') return [`FieldOps PWA runner timed out after ${fieldopsPwaTimeoutMs / 1000} seconds.`];
  if (result.signal) return [`FieldOps PWA runner was stopped by ${result.signal}.`];
  if (result.status === 0) return [];

  try {
    const report = JSON.parse(result.stdout);
    const failures = pwaSpecs(report.suites).filter(spec => fieldopsPwaTitles.has(spec.title)).flatMap(spec => {
      const failed = spec.tests.flatMap(test => test.results).filter(run => ['failed', 'timedOut', 'interrupted'].includes(run.status));
      if (!failed.length) return [];
      const timeout = failed.some(run => run.status === 'timedOut' || run.errors?.some(({ message }) =>
        /^(?:[^\r\n]*: )?(?:Timeout \d+ms exceeded|Timed out \d+ms)|^Timeout: \d+ms$/m.test(message)));
      const reason = timeout ? 'timed out' : failed.some(run => run.status === 'interrupted') ? 'was interrupted' : 'failed';
      return [`${spec.title} ${reason}.`];
    });
    if (failures.length) return failures;
  } catch {
    // A startup or reporter error may contain an origin, request data or environment values.
  }
  return ['FieldOps PWA runner failed before reporting a smoke check.'];
}

function verifyFieldopsPwa(origin) {
  const result = spawnSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '-c',
    'playwright.fieldops.config.ts', '--project=fieldops-android-web', '--reporter=json'], {
    env: {
      PATH: env.PATH, CI: 'true', HOME: env.HOME, ENV_FILE: '/dev/null', ENV_FILE_APPEND: '0',
      FIELDOPS_BASE_URL: new URL(`${FIELDOPS_BASE_PATH}/`, origin).href, FIELDOPS_PWA_SMOKE: '1',
    },
    timeout: fieldopsPwaTimeoutMs, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const failures = fieldopsPwaFailures(result);
  requireValue(failures.length === 0, failures.join('\n'));
}

async function verifyCommitMarker(origin, stage, waitForPropagation = false) {
  await checkReadoutProbe(stage, async () => {
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetchAsset(origin, markerPath());
      const plainText = response.headers.get('content-type')?.startsWith('text/plain');
      if (response.status === 200 && plainText) {
        if (await response.text() === `${sha}\n`) return;
      } else {
        void response.body?.cancel().catch(() => {});
      }
      if (!waitForPropagation || attempt >= 2) {
        requireStatus(response, 200);
        throw new DeployError(plainText ? 'Expected the exact commit marker.' : 'Unexpected marker MIME type.');
      }
      await delay(60_000);
    }
  });
}

export async function verifyDispatcher(session, readPolicy, organizationId) {
  const token = session?.access_token;
  requireValue(typeof token === 'string' && token && session.user?.role === 'authenticated'
    && session.user.app_metadata?.dev_design_sweep === dispatcherRole, dispatcherError);

  const result = await readPolicy(token);
  const policy = result?.eval;
  const caps = policy?.granted_capabilities;
  requireValue(result?.ok === true && policy?.allowed === true && policy.scope_type === scope
    && typeof organizationId === 'string' && policy.scope_id === organizationId
    && Array.isArray(policy.role_keys) && policy.role_keys.length === 1 && policy.role_keys[0] === dispatcherRole
    && Array.isArray(caps) && dispatcherRequired.every(cap => caps.includes(cap))
    && caps.every(cap => dispatcherRequired.includes(cap) || optional.includes(cap)), dispatcherError);
}

async function seedDispatcher(db, { organizationId, email, tag }, userId) {
  const rows = await ensureTenantRole(async (sql, params) => (await db.query(sql, params)).rows,
    organizationId, dispatcherRole, dispatcherRequired);
  requireFixture(rows.length === 1, dispatcherError);
  await db.query(`INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
    VALUES ($1, $2, $3, $4, $5, 'active', $6)`, [userId, organizationId, email, tag, dispatcherRole, scope]);
}

function dispatcherFixtureFailure(error, fallback) {
  if (error instanceof DeployError) return error;
  const stage = error instanceof FixtureError && Object.values(dispatcherFixtureStages).includes(error.code)
    ? error.code : fallback;
  return dispatcherStageError(stage, 'check failed', dispatcherError);
}

export async function runDispatcherReadout(environment, readShipment, runFixture = withDevFixture) {
  const staging = environment.DEPLOY_ENV === 'stg';
  const projectRef = environment.SUPABASE_PROJECT_REF;
  const projectUrl = preview.buildSupabaseProjectUrl(projectRef);
  await checkDispatcherStage('readout preconditions', () => {
    requireValue(scope === 'tenant' && [...dispatcherRequired, ...optional].every(cap => /^[a-z_]+\.read$/.test(cap))
      && (staging ? isStagingDeployRef(environment) : isDevDispatcherWorkflow(environment))
      && environment.GITHUB_ACTIONS === 'true' && shaPattern.test(environment.CI_EXPECTED_SHA || environment.GITHUB_SHA || '')
      && supabase.isCanonicalSupabaseProjectRef(projectRef)
      && normalizeTrustedOrigin(environment.VITE_SUPABASE_URL) === projectUrl,
    dispatcherError);
  }, undefined, dispatcherError);

  if (!staging) {
    const password = environment.DEV_SWEEP_DISPATCHER_PASSWORD;
    const apiKey = environment.VITE_SUPABASE_ANON_KEY;
    await checkDispatcherStage('sweep dispatcher credentials', () =>
      requireValue(isSweepPassword(password) && typeof apiKey === 'string' && apiKey, dispatcherError),
    undefined, dispatcherError);
    const { organizationId, shipmentKey, suffix } = sweepFixtureKeys(projectRef);
    const credentials = { email: sweepEmail(dispatcherRole, suffix), password };
    mask(credentials.email, dispatcherError);
    mask(credentials.password, dispatcherError);
    const signIn = async (readSession) => {
      const session = await readSession();
      verifyFixtureSession(session, session?.user?.id, dispatcherError);
      requireFixture(session.user.email === credentials.email, dispatcherError);
      return session;
    };
    const requestPasswordGrant = () => request(new URL('/auth/v1/token?grant_type=password', projectUrl),
      { apikey: apiKey }, 'POST', credentials);
    const signOut = async (accessToken) => {
      const response = await request(new URL('/auth/v1/logout?scope=local', projectUrl), {
        apikey: apiKey, authorization: 'Bearer ' + accessToken,
      }, 'POST');
      await response.body?.cancel();
      requireValue(response.ok, dispatcherError);
    };
    return readShipment({
      organizationId, projectUrl, credentials, tracking: shipmentKey.toUpperCase(), requestPasswordGrant, signIn, signOut,
    });
  }

  const receipt = await runFixture(environment, {
    allowStaging: true,
    prefix: 'stg-console-v2-probe',
    marker: 'stg_console_v2_probe',
    appMetadata: { dev_design_sweep: dispatcherRole },
    exit: dispatcherFixtureExit,
    seedUser: seedDispatcher,
  }, readShipment).catch(error => {
    throw dispatcherFixtureFailure(error, 'fixture setup');
  });
  if (receipt.cleanupErrors.length) {
    if (receipt.error) console.error(dispatcherFixtureFailure(receipt.error, 'fixture receipt').message);
    throw new DeployError(dispatcherCleanupError, dispatcherCleanupExit);
  }
  if (receipt.error || !receipt.cleaned) throw dispatcherFixtureFailure(receipt.error, 'fixture receipt');
}

export function verifyServedRoutes(origin, entryPath, entryBytes, wait = delay) {
  // During propagation, the marker, HTML and entry requests can reach different versions.
  return retry('Console V2 served routes', async () => {
    const nonces = [];
    for (const route of ['/', '/auth/callback?code=synthetic', '/operate/shipments']) {
      await checkReadoutProbe(`Console V2 HTML at ${route}`, async () => {
        const response = await fetchAsset(origin, route, { Accept: 'text/html' });
        requireStatus(response, 200);
        const csp = response.headers.get('content-security-policy');
        const html = await response.text();
        const nonce = /(?:^|;\s*)script-src\s+[^;]*'nonce-([A-Za-z0-9+/=]+)'/.exec(csp)?.[1];
        requireValue(response.headers.get('content-type')?.startsWith('text/html')
          && response.headers.get('cache-control') === 'no-store' && csp?.includes("frame-ancestors 'none'")
          && nonce && !nonces.includes(nonce) && html.includes(`<meta property="csp-nonce" nonce="${nonce}">`)
          && buildStaticSecurityHeaders().every(({ key, value }) => response.headers.get(key) === value),
        'Console V2 HTML did not serve a fresh nonce and the shared security headers.');
        nonces.push(nonce);
        const script = entryScript.exec(html);
        requireValue(script?.[0].includes(`nonce="${nonce}"`), 'The hashed Console V2 entry script is missing its CSP nonce.');
        if (script[1] !== entryPath) {
          throw new ServedEntryNotReady('Console V2 HTML did not reference the exact checkout entry script.');
        }
      });
      await checkReadoutProbe(`Console V2 entry script for ${route}`, async () => {
        const entry = await fetchAsset(origin, entryPath);
        if (entry.status === 404) {
          await entry.body?.cancel().catch(() => {});
          throw new ServedEntryNotReady('The exact checkout entry script returned HTTP 404.');
        }
        requireStatus(entry, 200);
        requireValue(Buffer.from(await entry.arrayBuffer()).equals(entryBytes),
          'The served entry script differs from the exact checkout build.');
      });
    }
  }, wait, { attempts: 3, quiet: true, retryable: error => error instanceof ServedEntryNotReady });
}

export async function cleanupDevFixtures(environment) {
  return checkDispatcherStage('stale fixture cleanup', async () => {
    requireValue(isDevDispatcherWorkflow(environment)
      && normalizeTrustedOrigin(environment.VITE_SUPABASE_URL) ===
        preview.buildSupabaseProjectUrl(environment.SUPABASE_PROJECT_REF), dispatcherError);
    await sweepDevFixtures(environment, devConsoleFixture, dispatcherFixtureExit);
  }, undefined, dispatcherError);
}

async function readout() {
  const origin = targetOrigin();
  await verifyCommitMarker(origin, `${deploymentLabel} initial commit marker`, true);
  const [entryPath, entryBytes] = await checkReadoutProbe('Console V2 export entry inventory', () => {
    const path = entryScript.exec(readFileSync(join(assets, 'index.html'), 'utf8'))?.[1];
    requireValue(path, 'The exact checkout build is missing its hashed entry script.');
    return [path, readFileSync(join(assets, path))];
  });
  await verifyServedRoutes(origin, entryPath, entryBytes);
  await checkReadoutProbe('Console V2 missing JavaScript asset', async () => {
    const missing = await fetchAsset(origin, `/assets/missing-${buildId()}.js`, { Accept: 'text/html' });
    requireStatus(missing, 404);
  });

  if (env.DEPLOY_ENV === 'dev') {
    await verifyFieldops(origin);
    verifyFieldopsPwa(origin);
    await verifyCommitMarker(origin, 'DEV commit marker after FieldOps');
    appendFileSync(env.GITHUB_STEP_SUMMARY, '\nFieldOps asset, header, PWA scope and offline shell readout passed.\n');
  }
  await runDispatcherReadout(env, fixture => readDispatcher(origin, fixture));
  appendFileSync(env.GITHUB_STEP_SUMMARY,
    env.DEPLOY_ENV === 'stg'
      ? '\nExact commit marker, security headers, live dispatcher shipment read, and fixture cleanup verified.\n'
      : '\nExact commit marker, security headers, live sweep dispatcher shipment read, and session cleanup verified.\n');
}

export async function readDispatcher(origin, {
  organizationId, projectUrl, credentials, requestPasswordGrant, signIn, signOut, tracking,
}) {
  const { chromium } = await import('@playwright/test');
  const { gotoSurface, waitForLiveResourceList, waitForLiveRpc } =
    await import('../../apps/console-v2/tests/e2e/fixtures.ts');
  const browserEnv = { ...env };
  delete browserEnv.SUPABASE_ACCESS_TOKEN;
  delete browserEnv.SUPABASE_DB_PASSWORD;
  delete browserEnv.DEV_SWEEP_JOURNEY_PASSWORDS;
  delete browserEnv.DEV_SWEEP_DISPATCHER_PASSWORD;
  const browser = await checkDispatcherStage('launch Chromium', () => chromium.launch({ env: browserEnv }));
  let signInTimer;
  let grant;
  let accessToken;
  let closing = false;
  let failure;
  try {
    const page = await checkDispatcherStage('open browser page', () =>
      browser.newPage({ baseURL: origin, serviceWorkers: 'block' }));
    // The persistent password stays in the Node process that makes the bound grant.
    const formCredentials = requestPasswordGrant
      ? { email: credentials.email, password: randomBytes(32).toString('base64url') }
      : credentials;
    const checkConsoleOrigin = () => requireValue(new URL(page.url()).origin === origin, dispatcherError);
    const dispatcher = Promise.withResolvers();
    let pendingSignIn = 'password sign-in request';
    let passwordUrlSeen = false;
    let passwordPostIntercepted = false;
    const checkBrowserStage = (stage, check, code, readStatus) => checkDispatcherStage(() => {
      if (!pendingSignIn) return stage;
      return `${stage} with ${pendingSignIn} pending, password URL seen=${passwordUrlSeen}, password POST intercepted=${passwordPostIntercepted}`;
    }, check, readStatus, code);
    // Verify the user and policy with the same session before the app can use it.
    await page.route(url => {
      if (url.pathname !== '/auth/v1/token' || url.searchParams.get('grant_type') !== 'password') return false;
      passwordUrlSeen = true;
      return true;
    }, async route => {
      const authRequest = route.request();
      const isPost = authRequest.method() === 'POST';
      passwordPostIntercepted ||= isPost;
      try {
        const authUrl = new URL(authRequest.url());
        if (authUrl.origin !== projectUrl || authUrl.username || authUrl.password) {
          throw dispatcherStageError('password sign-in request', 'check failed', dispatcherError);
        }
        if (!isPost) return await route.continue();
        let response;
        let status;
        const session = await checkDispatcherStage('password sign-in request', () => {
          checkConsoleOrigin();
          requireValue(authRequest.frame() === page.mainFrame(), dispatcherError);
          const posted = authRequest.postDataJSON();
          requireValue(!closing && !grant && posted?.email === formCredentials.email
            && posted?.password === formCredentials.password, dispatcherError);
          return signIn(() => {
            grant ??= (async () => {
              response = requestPasswordGrant ? await requestPasswordGrant()
                : await route.fetch({ maxRedirects: 0, timeout: 20_000 });
              status = requestPasswordGrant ? response.status : response.status();
              if (requestPasswordGrant && !response.ok) await response.body?.cancel();
              requireValue(status >= 200 && status <= 299, dispatcherError);
              const issued = await response.json();
              if (signOut && issued?.access_token) {
                mask(issued.access_token, dispatcherError);
                accessToken = issued.access_token;
              }
              return issued;
            })();
            return grant;
          });
        }, () => status, dispatcherError);
        if (closing) return await route.abort();
        pendingSignIn = 'dispatcher capability check';
        await checkDispatcherStage('user_capability_eval_v2', () => verifyDispatcher(session, token => jsonRequest(
          new URL('/rest/v1/rpc/user_capability_eval_v2', projectUrl), {
            method: 'POST',
            headers: {
              apikey: env.VITE_SUPABASE_ANON_KEY,
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              'Content-Profile': 'api',
            },
            body: JSON.stringify({ p_args: { capability_key: 'shipments.read' } }),
          }, dispatcherError,
        ), organizationId), undefined, dispatcherError);
        pendingSignIn = 'browser session handoff';
        await checkDispatcherStage(pendingSignIn, () => {
          requireValue(!closing, dispatcherError);
          checkConsoleOrigin();
          return route.fulfill(requestPasswordGrant ? {
            status, json: session, headers: { 'access-control-allow-origin': origin },
          } : { response });
        });
        pendingSignIn = null;
        dispatcher.resolve();
      } catch (error) {
        dispatcher.reject(error);
        await route.abort().catch(() => {});
      }
    });
    const signInDeadline = checkBrowserStage('dispatcher sign-in wait', () => new Promise((_, reject) => {
      signInTimer = setTimeout(() => reject(new DOMException('', 'TimeoutError')), dispatcherSignInWaitMs);
    }), dispatcherError);
    const shipmentsListStartedAt = performance.now();
    let shipmentsListStatus;
    await Promise.all([
      Promise.race([dispatcher.promise, signInDeadline]),
      checkBrowserStage('ui_me_v1', () => waitForLiveRpc(page, 'ui_me_v1')),
      checkBrowserStage('shipments resource list', async () => {
        try {
          const response = await waitForLiveResourceList(page, 'shipments');
          shipmentsListStatus = typeof response?.status === 'function' ? response.status() : response?.status;
          const successful = typeof response?.ok === 'function' ? response.ok() : response?.ok;
          requireValue(!response || successful, dispatcherError);
          return response;
        } finally {
          const durationMs = Math.round(performance.now() - shipmentsListStartedAt);
          console.log(`DEV_DISPATCHER_SHIPMENTS_LIST status=${shipmentsListStatus ?? 'timeout'} duration_ms=${durationMs}`);
        }
      }, dispatcherError, () => shipmentsListStatus),
      checkBrowserStage('Console navigation and sign-in UI', () =>
        gotoSurface(page, '/operate/shipments', formCredentials, checkConsoleOrigin)),
    ]);
    await checkDispatcherStage('shipments page URL', () => page.waitForURL(new URL('/operate/shipments', origin).href));
    await checkDispatcherStage('shipment tracking row', () =>
      page.locator('.dt__table tbody tr').getByText(tracking, { exact: true }).waitFor());
    await verifyCommitMarker(origin, `${deploymentLabel} commit marker after dispatcher shipment read`);
  } catch (error) {
    failure = error instanceof DeployError ? error : dispatcherStageError('browser setup', 'check failed');
  } finally {
    closing = true;
    clearTimeout(signInTimer);
    // A password grant can finish after a navigation check fails.
    await grant?.catch(() => {});
    const cleanup = [['close browser', () => browser.close()]];
    if (accessToken) cleanup.push(['end dispatcher session', () => signOut(accessToken)]);
    for (const [stage, action] of cleanup) {
      try {
        await checkDispatcherStage(stage, action, undefined, dispatcherError);
      } catch (error) {
        if (failure) console.error(error.message);
        else failure = error;
      }
    }
  }
  if (failure) throw failure;
}

const commands = {
  build: prepare,
  bundle: () => workerCommand(['versions', 'upload', '--dry-run'], 'Wrangler could not bundle Console V2.'),
  deploy,
  'cleanup-dev-fixtures': () => cleanupDevFixtures(env),
  readout,
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2];
  try {
    requireValue(Object.hasOwn(commands, command), 'Expected build, bundle, deploy, cleanup-dev-fixtures, or readout.');
    await commands[command]();
  } catch (error) {
    // Provider and browser errors can contain private origins or request data.
    console.error(error instanceof DeployError ? error.message : `Console V2 ${command} failed.`);
    process.exitCode = error instanceof DeployError ? error.exitCode : 1;
  }
}
