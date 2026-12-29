'use strict';

const { readFileSync } = require('node:fs');
const { cloudflareApi } = require('../../config/ci/managed-hosting.json');
const { retry } = require('../ci-hosted/process.cjs');
const { restoreDevAlias } = require('../ops/vercel/validate-build');
const { verifySmoke } = require('../qa/verify-dev-edge-smoke.cjs');
const {
  HealthCheckFailure,
  checkHealth,
  checkIngressSchedules,
  isWorkerId,
  restoreWorker,
  workerApi,
  writeHealthSummary,
} = require('./dev-health.cjs');

const VALID_ENVIRONMENTS = new Set(['dev', 'stg', 'prod']);
const WEB_SURFACES = new Set(['console', 'portal', 'console-v2', 'landing']);
const DEFAULT_ROOT_SMOKE_SURFACES = new Set(['portal', 'console-v2', 'landing']);
const VALID_SURFACES = new Set([...WEB_SURFACES, 'ingress', 'database']);
const DEFAULT_CONCURRENCY = 4;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function defaultHealthPath(surface) {
  return surface === 'database' ? '/auth/v1/health' : '/healthz';
}

function defaultSmokePaths(surface) {
  // Console uses /healthz as readiness by default so intentional cross-origin
  // legacy redirects on / (CONSOLE_V2_LEGACY_REDIRECTS=true) do not false-fail.
  return DEFAULT_ROOT_SMOKE_SURFACES.has(surface) ? ['/'] : [];
}

function parseHttpsOrigin(raw) {
  const parsed = URL.canParse(raw) && new URL(raw);
  if (!parsed || parsed.protocol !== 'https:' || parsed.origin !== raw || parsed.port || parsed.username || parsed.password) {
    return null;
  }
  return parsed;
}

function pagesApi(projectName, account, token, request = fetch) {
  if (!/^[a-z0-9-]+$/.test(projectName) || !/^[a-f0-9]{32}$/.test(account) || !token) {
    throw new Error('Invalid Pages deployment configuration');
  }
  return async (path, method = 'GET') => {
    try {
      const response = await request(
        `${cloudflareApi}/accounts/${account}/pages/projects/${projectName}${path}`,
        {
          method,
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        },
      );
      if (response.ok) {
        const body = await response.json();
        if (body.success === true && body.result != null) return body.result;
      }
    } catch {
      // Provider responses can include identifying configuration.
    }
    throw new Error('Pages deployment request failed');
  };
}

async function restorePagesDeployment({ previous, candidate, envName, prodRollbackApproved = false }, cf) {
  // Cloudflare Pages /deployments/{id}/rollback mutates canonical_deployment (production only).
  if (envName !== 'prod') {
    throw new Error('Pages canonical_deployment rollback is production-only');
  }
  if (prodRollbackApproved !== true) {
    throw new Error('Production Pages rollback requires explicit owner approval');
  }
  if (!isWorkerId(previous) || !isWorkerId(candidate)) {
    throw new Error('Invalid Pages deployment identifiers');
  }
  const project = await cf('');
  const active = project?.canonical_deployment?.id ?? null;
  if (active === previous) return 'unchanged';
  if (active !== candidate) {
    throw new Error('Active Pages deployment changed or was not recorded');
  }
  await cf(`/deployments/${previous}/rollback`, 'POST');
  const readback = await cf('');
  if (readback?.canonical_deployment?.id !== previous) {
    throw new Error('Could not confirm the restored Pages deployment');
  }
  return 'restored';
}

function vercelAliasApi(surface, alias, envName, { VERCEL_ORG_ID, VERCEL_PROJECT_ID, VERCEL_TOKEN }, request) {
  if (!['console', 'portal'].includes(surface) || !VALID_ENVIRONMENTS.has(envName) ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(alias) ||
      !VERCEL_ORG_ID || !VERCEL_PROJECT_ID || !VERCEL_TOKEN) {
    throw new Error(`Invalid ${envName} web alias configuration`);
  }
  if (envName !== 'dev' && alias.startsWith(`${surface}-dev.`)) {
    throw new Error(`Refusing DEV web alias hostname in ${envName}`);
  }
  async function vercel(endpoint, operation, body, allowMissing = false) {
    const url = new URL(endpoint, 'https://api.vercel.com');
    url.searchParams.set('teamId', VERCEL_ORG_ID);
    try {
      const response = await request(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
        headers: { authorization: `Bearer ${VERCEL_TOKEN}`, 'content-type': 'application/json' },
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
      });
      if (response.ok) return await response.json();
      if (allowMissing && response.status === 404) return null;
    } catch {
      // Provider errors can contain private domain and deployment details.
    }
    throw new Error(`${envName} web ${operation} failed`);
  }

  async function verifyDomain() {
    const domain = await vercel(`/v9/projects/${encodeURIComponent(VERCEL_PROJECT_ID)}/domains/${alias}`, 'domain lookup');
    if (domain.name !== alias || domain.projectId !== VERCEL_PROJECT_ID || !domain.verified || domain.redirect) {
      throw new Error(`${envName} web domain binding failed`);
    }
  }

  async function currentAlias() {
    const current = await vercel(`/v4/aliases/${alias}`, 'current alias lookup', undefined, true);
    if (current && (current.alias !== alias || current.projectId !== VERCEL_PROJECT_ID)) {
      throw new Error(`${envName} web current alias binding failed`);
    }
    return current;
  }

  const getDeployment = id => vercel(`/v13/deployments/${encodeURIComponent(id)}`, 'deployment lookup');
  const assignAlias = id => vercel(`/v2/deployments/${encodeURIComponent(id)}/aliases`, 'alias assignment', { alias });
  return { assignAlias, currentAlias, getDeployment, verifyDomain };
}

function isAllowedVercelTarget(envName, target) {
  if (envName === 'prod') return target === 'production';
  if (envName === 'stg') return target == null || target === 'preview' || target === 'staging';
  return target == null || target === 'preview';
}

async function restoreVercelAlias(surface, { origin, previous, candidate, envName = 'dev', prodRollbackApproved = false }, env, request = fetch) {
  if (!VALID_ENVIRONMENTS.has(envName)) {
    throw new Error('Invalid Vercel alias rollback environment');
  }
  if (envName === 'dev') {
    return restoreDevAlias(surface, { origin, previous, candidate }, env, request);
  }
  if (envName === 'prod' && prodRollbackApproved !== true) {
    throw new Error('Production web alias rollback requires explicit owner approval');
  }
  const parsed = parseHttpsOrigin(origin);
  if (!parsed) throw new Error(`Invalid ${envName} web origin`);
  const alias = parsed.hostname;
  const { assignAlias, currentAlias, getDeployment, verifyDomain } = vercelAliasApi(surface, alias, envName, env, request);
  await verifyDomain();
  const current = (await currentAlias())?.deploymentId ?? null;
  if (current === previous) return 'unchanged';
  if (current !== candidate) throw new Error(`Active ${envName} web alias moved`);
  if (!previous) throw new Error(`No previous ${envName} web deployment to restore`);
  const deployment = await getDeployment(previous);
  if (deployment.id !== previous || deployment.projectId !== env.VERCEL_PROJECT_ID ||
      deployment.readyState !== 'READY' || !isAllowedVercelTarget(envName, deployment.target)) {
    throw new Error(`Previous ${envName} web deployment binding failed`);
  }
  await assignAlias(previous);
  if ((await currentAlias())?.deploymentId !== previous) {
    throw new Error(`Could not confirm the restored ${envName} web alias`);
  }
  return 'restored';
}

async function checkLegacyRedirect({ origin, expectedOrigin, protectionBypass }, request = fetch, wait) {
  const start = parseHttpsOrigin(origin);
  const target = parseHttpsOrigin(expectedOrigin);
  if (!start || !target) throw new HealthCheckFailure('invalid-target');
  const headers = { Accept: 'text/html' };
  if (protectionBypass) headers['x-vercel-protection-bypass'] = protectionBypass;
  return retry('legacy redirect check', async () => {
    const signal = AbortSignal.timeout(5_000);
    let response;
    try {
      response = await request(new URL('/', start), {
        cache: 'no-store',
        redirect: 'manual',
        signal,
        headers,
      });
    } catch (error) {
      throw new HealthCheckFailure(signal.aborted || error?.name === 'TimeoutError' ? 'timeout' : 'request-failed');
    }
    const { status } = response;
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    if (!REDIRECT_STATUSES.has(status)) {
      throw new HealthCheckFailure(Number.isInteger(status) && status >= 100 && status <= 599
        ? `http-${status}` : 'invalid-http-status');
    }
    if (!location || !URL.canParse(location, start)) throw new HealthCheckFailure('invalid-redirect');
    const resolved = new URL(location, start);
    if (resolved.username || resolved.password) throw new HealthCheckFailure('credentialed-redirect');
    if (resolved.origin !== target.origin) throw new HealthCheckFailure('unexpected-redirect-origin');
  }, wait, { attempts: 3, retryable: error => error instanceof HealthCheckFailure, quiet: true });
}

async function runBounded(items, concurrency, fn) {
  const limit = Math.max(1, Math.min(Number.isInteger(concurrency) ? concurrency : DEFAULT_CONCURRENCY, items.length || 1));
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index], index);
    }
  }));
  return results;
}

async function probeSurface(target, { request, wait, log }) {
  const { surface, origin, apiKey, protectionBypass, ingress, legacyRedirectOrigin } = target;
  if (!VALID_SURFACES.has(surface)) {
    throw new HealthCheckFailure('unknown-surface');
  }
  const healthPath = target.healthPath ?? defaultHealthPath(surface);
  const smokePaths = Array.isArray(target.smokePaths) ? target.smokePaths : defaultSmokePaths(surface);

  if (surface === 'ingress' && ingress) {
    const cf = workerApi(ingress.name, ingress.accountId, ingress.token, request);
    await checkIngressSchedules({ candidate: ingress.candidate, expectedCrons: ingress.expectedCrons }, cf);
    log.log('ingress cron-schedules=verified');
  }

  await checkHealth({ origin, path: healthPath, apiKey, protectionBypass }, request, wait);

  if (surface === 'console' && legacyRedirectOrigin) {
    await checkLegacyRedirect({ origin, expectedOrigin: legacyRedirectOrigin, protectionBypass }, request, wait);
  }

  for (const smokePath of smokePaths) {
    if (smokePath === healthPath) continue;
    if (surface === 'console' && legacyRedirectOrigin && smokePath === '/') continue;
    await checkHealth({ origin, path: smokePath, apiKey, protectionBypass }, request, wait);
  }
}

async function executeRollback(target, { envName = 'dev', prodRollbackApproved = false, request, wait }) {
  const { surface, origin, apiKey, protectionBypass, rollback } = target;
  if (!rollback) return 'unavailable';
  if (envName === 'prod' && prodRollbackApproved !== true) return 'owner-approval-required';

  let outcome;
  if (rollback.kind === 'worker') {
    const cf = workerApi(rollback.name, rollback.accountId, rollback.token, request);
    outcome = await restoreWorker(rollback, cf);
  } else if (rollback.kind === 'vercel-alias') {
    outcome = await restoreVercelAlias(
      rollback.surface ?? surface,
      { origin, previous: rollback.previous, candidate: rollback.candidate, envName, prodRollbackApproved },
      {
        VERCEL_ORG_ID: rollback.orgId,
        VERCEL_PROJECT_ID: rollback.projectId,
        VERCEL_TOKEN: rollback.token,
      },
      request,
    );
  } else if (rollback.kind === 'pages') {
    const cf = pagesApi(rollback.projectName, rollback.accountId, rollback.token, request);
    outcome = await restorePagesDeployment({ ...rollback, envName, prodRollbackApproved }, cf);
  } else if (rollback.kind === 'custom' && typeof rollback.restore === 'function') {
    outcome = await rollback.restore(target);
  } else {
    return 'unavailable';
  }

  if (!['restored', 'unchanged'].includes(outcome)) return outcome;
  if (!origin) return `${outcome}-unverified`;

  const healthPath = target.healthPath ?? defaultHealthPath(surface);
  try {
    await checkHealth({ origin, path: healthPath, apiKey, protectionBypass }, request, wait);
    return outcome;
  } catch (error) {
    // Allow rollback to a previous web release that predates /healthz.
    if (WEB_SURFACES.has(surface) && healthPath === '/healthz' && error instanceof HealthCheckFailure && error.message === 'http-404') {
      try {
        if (surface === 'console' && target.legacyRedirectOrigin) {
          await checkLegacyRedirect({ origin, expectedOrigin: target.legacyRedirectOrigin, protectionBypass }, request, wait);
        } else {
          await checkHealth({ origin, path: '/', apiKey, protectionBypass }, request, wait);
        }
        return outcome;
      } catch {
        return `${outcome}-unhealthy`;
      }
    }
    return `${outcome}-unhealthy`;
  }
}

async function rollbackPlan(plan, options = {}) {
  const {
    request = fetch,
    wait,
    concurrency = DEFAULT_CONCURRENCY,
    prodRollbackApproved = false,
    summaryPath,
    log = console,
  } = options;

  const envName = plan?.envName;
  if (!VALID_ENVIRONMENTS.has(envName)) {
    throw new Error('Invalid deployment verification environment');
  }
  const surfaces = Array.isArray(plan?.surfaces) ? plan.surfaces : [];
  if (surfaces.length === 0) {
    log.error('post-deploy rollback=no-surfaces');
    return { ok: false, rollbackOutcomes: new Map() };
  }

  const rollbackOutcomes = new Map();
  await runBounded(surfaces, concurrency, async (target) => {
    const label = VALID_SURFACES.has(target?.surface) ? target.surface : 'unknown';
    if (!target?.rollback) {
      rollbackOutcomes.set(label, 'unavailable');
      log.log(`${label} rollback=unavailable`);
      return;
    }
    try {
      const outcome = await executeRollback(target, { envName, prodRollbackApproved, request, wait });
      rollbackOutcomes.set(label, outcome);
      log.log(`${label} rollback=${outcome}`);
    } catch {
      rollbackOutcomes.set(label, 'failed');
      log.error(`${label} rollback=failed`);
    }
  });

  writeHealthSummary(summaryPath, { deployFailed: false, healthResults: new Map(), rollbackOutcomes });
  const ok = [...rollbackOutcomes.values()].every(outcome => ['restored', 'unchanged'].includes(outcome));
  return { ok, rollbackOutcomes };
}

async function verifyAndRollback(plan, options = {}) {
  const {
    request = fetch,
    wait,
    concurrency = DEFAULT_CONCURRENCY,
    prodRollbackApproved = false,
    summaryPath,
    log = console,
    runEdgeSmoke = verifySmoke,
  } = options;

  const envName = plan?.envName;
  if (!VALID_ENVIRONMENTS.has(envName)) {
    throw new Error('Invalid deployment verification environment');
  }
  const surfaces = Array.isArray(plan?.surfaces) ? plan.surfaces : [];
  if (surfaces.length === 0) {
    log.error('post-deploy health=no-surfaces');
    return { ok: false, healthResults: new Map(), edgeSmoke: null, rollbackOutcomes: new Map() };
  }

  const healthResults = new Map();
  let failed = false;

  await runBounded(surfaces, concurrency, async (target) => {
    const label = VALID_SURFACES.has(target?.surface) ? target.surface : 'unknown';
    try {
      await probeSurface(target, { request, wait, log });
      healthResults.set(label, { ok: true });
      log.log(`${label} health=passed`);
    } catch (error) {
      failed = true;
      const reason = error instanceof HealthCheckFailure ? error.message : 'unexpected-error';
      healthResults.set(label, { ok: false, reason });
      log.error(`${label} health=failed reason=${reason}`);
    }
  });

  let edgeSmoke = null;
  if (plan.edgeSmoke) {
    if (envName !== 'dev') {
      // verify-dev-edge-smoke.cjs uses the DEV function inventory (including dev-only functions)
      // and DEV legacy anon JWT validation. Fail closed rather than running it against stg/prod.
      failed = true;
      healthResults.set('edge-smoke', { ok: false, reason: 'edge-smoke-dev-only' });
      log.error('edge-smoke health=failed reason=edge-smoke-dev-only');
    } else {
      try {
        const { projectRef, anonKey, origins, registry } = plan.edgeSmoke;
        edgeSmoke = await runEdgeSmoke(projectRef, anonKey, origins, request, registry);
        const edgeFailed = edgeSmoke.some(entry => entry.outcome === 'FAIL');
        if (edgeFailed) {
          failed = true;
          healthResults.set('edge-smoke', { ok: false, reason: 'edge-smoke-failed' });
          log.error('edge-smoke health=failed reason=edge-smoke-failed');
        } else {
          healthResults.set('edge-smoke', { ok: true });
          log.log('edge-smoke health=passed');
        }
      } catch {
        failed = true;
        healthResults.set('edge-smoke', { ok: false, reason: 'edge-smoke-error' });
        log.error('edge-smoke health=failed reason=edge-smoke-error');
      }
    }
  }

  const rollbackOutcomes = new Map();
  if (!failed) {
    writeHealthSummary(summaryPath, { deployFailed: false, healthResults, rollbackOutcomes });
    return { ok: true, healthResults, edgeSmoke, rollbackOutcomes };
  }

  const ownerGated = envName === 'prod' && prodRollbackApproved !== true;
  await runBounded(surfaces, concurrency, async (target) => {
    const label = VALID_SURFACES.has(target?.surface) ? target.surface : 'unknown';
    if (!target?.rollback) {
      rollbackOutcomes.set(label, 'unavailable');
      log.log(`${label} rollback=unavailable`);
      return;
    }
    if (ownerGated) {
      rollbackOutcomes.set(label, 'owner-approval-required');
      log.log(`${label} rollback=owner-approval-required`);
      return;
    }
    try {
      const outcome = await executeRollback(target, { envName, prodRollbackApproved, request, wait });
      rollbackOutcomes.set(label, outcome);
      log.log(`${label} rollback=${outcome}`);
    } catch {
      rollbackOutcomes.set(label, 'failed');
      log.error(`${label} rollback=failed`);
    }
  });

  writeHealthSummary(summaryPath, { deployFailed: false, healthResults, rollbackOutcomes });
  return { ok: false, healthResults, edgeSmoke, rollbackOutcomes };
}

function parseArgs(argv) {
  let planPath = '';
  let envName = '';
  let rollbackOnly = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--plan' && i + 1 < argv.length) planPath = argv[++i];
    else if (argv[i] === '--env' && i + 1 < argv.length) envName = argv[++i];
    else if (argv[i] === '--rollback') rollbackOnly = true;
  }
  return { planPath, envName, rollbackOnly };
}

function resolvePlanEnv(plan, cliEnvName) {
  if (cliEnvName && !VALID_ENVIRONMENTS.has(cliEnvName)) {
    throw new Error('Invalid --env argument');
  }
  if (plan?.envName !== undefined && !VALID_ENVIRONMENTS.has(plan.envName)) {
    throw new Error('Invalid plan envName');
  }
  if (plan?.envName && cliEnvName && plan.envName !== cliEnvName) {
    throw new Error('CLI --env conflicts with plan envName');
  }
  const resolved = plan?.envName || cliEnvName;
  if (!VALID_ENVIRONMENTS.has(resolved)) {
    throw new Error('Missing deployment verification environment');
  }
  return { ...plan, envName: resolved };
}

async function main() {
  const { planPath, envName, rollbackOnly } = parseArgs(process.argv.slice(2));
  if (!planPath) throw new Error('Missing --plan <path|-> argument');
  const raw = planPath === '-' ? readFileSync(0, 'utf8') : readFileSync(planPath, 'utf8');
  const plan = resolvePlanEnv(JSON.parse(raw), envName);
  const run = rollbackOnly ? rollbackPlan : verifyAndRollback;
  const result = await run(plan, {
    prodRollbackApproved: process.env.PROD_ROLLBACK_APPROVED === 'true',
    summaryPath: process.env.GITHUB_STEP_SUMMARY,
  });
  if (!result.ok) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error?.message || 'Post-deploy verification failed');
    process.exitCode = 1;
  });
}

module.exports = {
  checkLegacyRedirect,
  defaultHealthPath,
  defaultSmokePaths,
  executeRollback,
  rollbackPlan,
  pagesApi,
  probeSurface,
  resolvePlanEnv,
  restorePagesDeployment,
  restoreVercelAlias,
  verifyAndRollback,
};
