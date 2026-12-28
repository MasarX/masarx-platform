'use strict';

const { readFileSync } = require('node:fs');
const { cloudflareApi } = require('../../config/ci/managed-hosting.json');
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
const VALID_SURFACES = new Set([...WEB_SURFACES, 'ingress', 'database']);
const DEFAULT_CONCURRENCY = 4;

function defaultHealthPath(surface) {
  return surface === 'database' ? '/auth/v1/health' : '/healthz';
}

function defaultSmokePaths(surface) {
  return WEB_SURFACES.has(surface) ? ['/'] : [];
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

async function restorePagesDeployment({ previous, candidate }, cf) {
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
  const { surface, origin, apiKey, protectionBypass, ingress } = target;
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
  for (const smokePath of smokePaths) {
    if (smokePath === healthPath) continue;
    await checkHealth({ origin, path: smokePath, apiKey, protectionBypass }, request, wait);
  }
}

async function executeRollback(target, { request, wait }) {
  const { surface, origin, apiKey, protectionBypass, rollback } = target;
  if (!rollback) return 'unavailable';

  let outcome;
  if (rollback.kind === 'worker') {
    const cf = workerApi(rollback.name, rollback.accountId, rollback.token, request);
    outcome = await restoreWorker(rollback, cf);
  } else if (rollback.kind === 'vercel-alias') {
    outcome = await restoreDevAlias(
      rollback.surface ?? surface,
      { origin, previous: rollback.previous, candidate: rollback.candidate },
      {
        VERCEL_ORG_ID: rollback.orgId,
        VERCEL_PROJECT_ID: rollback.projectId,
        VERCEL_TOKEN: rollback.token,
      },
      request,
    );
  } else if (rollback.kind === 'pages') {
    const cf = pagesApi(rollback.projectName, rollback.accountId, rollback.token, request);
    outcome = await restorePagesDeployment(rollback, cf);
  } else if (rollback.kind === 'custom' && typeof rollback.restore === 'function') {
    outcome = await rollback.restore(target);
  } else {
    return 'unavailable';
  }

  if (outcome !== 'restored') return outcome;
  if (!origin) return 'restored-unverified';

  const healthPath = target.healthPath ?? defaultHealthPath(surface);
  try {
    await checkHealth({ origin, path: healthPath, apiKey, protectionBypass }, request, wait);
    return 'restored';
  } catch (error) {
    // Allow rollback to a previous web release that predates /healthz.
    if (WEB_SURFACES.has(surface) && healthPath === '/healthz' && error instanceof HealthCheckFailure && error.message === 'http-404') {
      try {
        await checkHealth({ origin, path: '/', apiKey, protectionBypass }, request, wait);
        return 'restored';
      } catch {
        return 'restored-unhealthy';
      }
    }
    return 'restored-unhealthy';
  }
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

  const rollbackOutcomes = new Map();
  if (!failed) {
    writeHealthSummary(summaryPath, { deployFailed: false, healthResults, rollbackOutcomes });
    return { ok: true, healthResults, edgeSmoke, rollbackOutcomes };
  }

  const ownerGated = envName === 'prod' && !prodRollbackApproved;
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
      const outcome = await executeRollback(target, { request, wait });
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
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--plan' && i + 1 < argv.length) planPath = argv[++i];
    else if (argv[i] === '--env' && i + 1 < argv.length) envName = argv[++i];
  }
  return { planPath, envName };
}

async function main() {
  const { planPath, envName } = parseArgs(process.argv.slice(2));
  if (!planPath) throw new Error('Missing --plan <path|-> argument');
  const raw = planPath === '-' ? readFileSync(0, 'utf8') : readFileSync(planPath, 'utf8');
  const plan = JSON.parse(raw);
  if (envName) plan.envName = envName;
  const result = await verifyAndRollback(plan, {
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
  defaultHealthPath,
  defaultSmokePaths,
  executeRollback,
  pagesApi,
  probeSurface,
  restorePagesDeployment,
  verifyAndRollback,
};
