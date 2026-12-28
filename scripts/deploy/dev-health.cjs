'use strict';

const { createCipheriv, createDecipheriv, randomBytes, scryptSync } = require('node:crypto');
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
const { cloudflareApi } = require('../../config/ci/managed-hosting.json');
const { retry } = require('../ci-hosted/process.cjs');
const { restoreDevAlias, validatePublicKey } = require('../ops/vercel/validate-build');

const workerVersion = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const saltBytes = 16;
const headerBytes = saltBytes + 12;
const tagBytes = 16;

function receiptCipher(surface, secret, env, header, create) {
  if (!secret) throw new Error('Missing receipt secret');
  const context = Buffer.from(`dev-health:${surface}:${env.GITHUB_RUN_ID}:${env.GITHUB_RUN_ATTEMPT}`);
  const salt = Buffer.concat([header.subarray(0, saltBytes), context]);
  const key = scryptSync(secret, salt, 32);
  return create('aes-256-gcm', key, header.subarray(saltBytes)).setAAD(context);
}

function recordPublication(surface, publication, secret, env = process.env) {
  const header = randomBytes(headerBytes);
  const cipher = receiptCipher(surface, secret, env, header, createCipheriv);
  const data = Buffer.concat([cipher.update(JSON.stringify(publication)), cipher.final()]);
  const sealed = Buffer.concat([header, cipher.getAuthTag(), data]).toString('base64url');
  // Actions logs step inputs. Only authenticated ciphertext leaves the publishing job.
  appendFileSync(env.GITHUB_OUTPUT, `publication=${env.GITHUB_RUN_ATTEMPT}.${sealed}\n`);
}

function readPublication(surface, receipt, secret, env) {
  const [attempt, sealed] = receipt.split('.');
  // A failed-job rerun inherits outputs from jobs that did not run in this attempt.
  if (attempt !== env.GITHUB_RUN_ATTEMPT) return null;
  const data = Buffer.from(sealed, 'base64url');
  const ciphertextOffset = headerBytes + tagBytes;
  const decipher = receiptCipher(surface, secret, env, data.subarray(0, headerBytes), createDecipheriv)
    .setAuthTag(data.subarray(headerBytes, ciphertextOffset));
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(ciphertextOffset)), decipher.final()]));
}

class HealthCheckFailure extends Error {}

async function checkHealth({ origin, path = '/', apiKey, protectionBypass }, request = fetch, wait) {
  const start = URL.canParse(origin) && new URL(origin);
  if (!start || start.protocol !== 'https:' || start.origin !== origin || start.port ||
      !['/', '/healthz', '/auth/v1/health'].includes(path)) {
    throw new HealthCheckFailure('invalid-target');
  }
  const headers = apiKey ? { apikey: apiKey } : {};
  if (protectionBypass) headers['x-vercel-protection-bypass'] = protectionBypass;
  if (path === '/') headers.Accept = 'text/html';
  return retry('dev health check', async () => {
    let url = new URL(path, start);
    const signal = AbortSignal.timeout(5_000);
    for (let redirects = 0; redirects <= 3; redirects++) {
      let response;
      try {
        response = await request(url, {
          cache: 'no-store',
          redirect: 'manual',
          signal,
          headers,
        });
      } catch (error) {
        throw new HealthCheckFailure(signal.aborted || error?.name === 'TimeoutError' ? 'timeout' : 'request-failed');
      }
      const { status } = response;
      if (path === '/healthz' && status === 200) {
        // A placeholder page can also answer 200. Require the service's own readiness response.
        const health = await response.json().catch(() => null);
        if (health?.ok === true) return;
        throw new HealthCheckFailure(signal.aborted ? 'timeout' : 'invalid-health-response');
      }
      await response.body?.cancel().catch(() => {});
      if (path === '/' ? response.ok : status === 200) return;
      if (path !== '/' || ![301, 302, 303, 307, 308].includes(status)) {
        throw new HealthCheckFailure(Number.isInteger(status) && status >= 100 && status <= 599
          ? `http-${status}` : 'invalid-http-status');
      }
      const location = response.headers.get('location');
      if (!location || !URL.canParse(location, url)) throw new HealthCheckFailure('invalid-redirect');
      url = new URL(location, url);
      if (url.username || url.password) throw new HealthCheckFailure('credentialed-redirect');
      if (url.origin !== start.origin) throw new HealthCheckFailure('cross-origin-redirect');
    }
    throw new HealthCheckFailure('redirect-limit');
  }, wait, { attempts: 3, retryable: error => error instanceof HealthCheckFailure, quiet: true });
}

function workerApi(name, account, token, request = fetch) {
  if (!/^[a-z0-9-]+$/.test(name) || !/^[a-f0-9]{32}$/.test(account) || !token) {
    throw new Error('Invalid Worker deployment configuration');
  }
  return async (path, payload, method = payload === undefined ? 'GET' : 'POST') => {
    try {
      const response = await request(`${cloudflareApi}/accounts/${account}/workers/scripts/${name}${path}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: payload && JSON.stringify(payload),
      });
      if (response.ok) {
        const body = await response.json();
        if (body.success === true && body.result != null) return body.result;
      }
    } catch {
      // Provider responses can include identifying configuration.
    }
    throw new Error('Worker deployment request failed');
  };
}

async function activeWorkerVersion(cf) {
  const { deployments } = await cf('/deployments');
  if (Array.isArray(deployments) && deployments.length === 0) return null;
  const versions = deployments?.[0]?.versions;
  if (versions?.length === 1 && versions[0].percentage === 100 && workerVersion.test(versions[0].version_id)) {
    return versions[0].version_id;
  }
  throw new Error('Expected one active Worker version');
}

function isWorkerId(value) {
  return typeof value === 'string' && workerVersion.test(value);
}

async function readWorkerDeploymentVersion(cf, deploymentId) {
  if (!isWorkerId(deploymentId)) return null;
  const deployment = await cf('/deployments/' + deploymentId);
  const versions = deployment?.versions;
  const version = versions?.[0];
  if (deployment?.id !== deploymentId || !Array.isArray(versions) || versions.length !== 1 ||
      version?.percentage !== 100 || !isWorkerId(version.version_id)) return null;
  return version.version_id;
}

async function workerCrons(cf) {
  const { schedules } = await cf('/schedules');
  if (!Array.isArray(schedules) || schedules.some(schedule => typeof schedule?.cron !== 'string' || !schedule.cron.trim())) {
    throw new Error('Invalid Worker cron schedules');
  }
  return schedules.map(({ cron }) => cron).sort();
}

async function checkIngressSchedules({ candidate, expectedCrons }, cf) {
  if (!workerVersion.test(candidate) || !expectedCrons?.length) {
    throw new HealthCheckFailure('missing-ingress-schedule-evidence');
  }
  let active;
  let crons;
  try {
    active = await activeWorkerVersion(cf);
    crons = await workerCrons(cf);
  } catch {
    throw new HealthCheckFailure('ingress-schedule-readback-failed');
  }
  if (active !== candidate) throw new HealthCheckFailure('ingress-version-mismatch');
  if (JSON.stringify(crons) !== JSON.stringify(expectedCrons)) {
    throw new HealthCheckFailure('ingress-schedule-mismatch');
  }
}

async function restoreWorker({ previous, candidate, tag, previousCrons }, cf) {
  const active = await activeWorkerVersion(cf);
  if (active !== previous) {
    const matches = active && (candidate
      ? active === candidate
      : tag && (await cf(`/versions/${active}`)).annotations?.['workers/tag'] === tag);
    if (!matches) throw new Error('Active Worker version changed or was not recorded');
  }

  // Cron schedules belong to the script and do not follow version rollbacks.
  let schedulesRestored = false;
  if (active && previousCrons && JSON.stringify(await workerCrons(cf)) !== JSON.stringify(previousCrons)) {
    await cf('/schedules', previousCrons.map(cron => ({ cron })), 'PUT');
    if (JSON.stringify(await workerCrons(cf)) !== JSON.stringify(previousCrons)) {
      throw new Error('Could not confirm the restored Worker cron schedules');
    }
    schedulesRestored = true;
  }
  if (active === previous) return schedulesRestored ? 'restored' : 'unchanged';
  if (!workerVersion.test(previous)) throw new Error('No previous Worker version to restore');
  const deployment = await cf('/deployments', {
    strategy: 'percentage', versions: [{ version_id: previous, percentage: 100 }],
  });
  if (await readWorkerDeploymentVersion(cf, deployment?.id) !== previous) {
    throw new Error('Could not confirm the restored Worker version');
  }
  return 'restored';
}

async function publishIngress(env) {
  const config = 'tooling/apps/api-ingress-worker/deploy.json';
  const { name, triggers } = JSON.parse(readFileSync(config, 'utf8'));
  const expectedCrons = [...triggers.crons].sort();
  if (!name.endsWith('-dev')) throw new Error('Expected dev ingress Worker');
  const token = env.CLOUDFLARE_API_TOKEN;
  const cf = workerApi(name, env.CLOUDFLARE_ACCOUNT_ID, token);
  const previous = await activeWorkerVersion(cf);
  const previousCrons = previous ? await workerCrons(cf) : [];
  // Wrangler emits the deploy record after attaching triggers. The tag covers a partial publish.
  const tag = `dev-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  const publication = { name, previous, previousCrons, tag };
  recordPublication('ingress', publication, token, env);
  const output = join(env.RUNNER_TEMP, 'ingress-deploy.ndjson');
  const deploy = spawnSync('tooling/apps/deploy/node_modules/.bin/wrangler', ['deploy', '--config', config, '--tag', tag], {
    env: { ...env, WRANGLER_OUTPUT_FILE_PATH: output },
    stdio: 'ignore',
    timeout: 45_000,
    killSignal: 'SIGKILL',
  });
  const record = existsSync(output) && readFileSync(output, 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).find(entry => entry.type === 'deploy' && entry.worker_name === name);
  const origin = record?.targets?.find(target => /^https:\/\/[a-z0-9.-]+\.workers\.dev$/.test(target));
  if (workerVersion.test(record?.version_id)) {
    recordPublication('ingress', {
      ...publication, candidate: record.version_id, origin, path: '/healthz', expectedCrons,
    }, token, env);
  }
  if (deploy.status !== 0 || !origin || !workerVersion.test(record?.version_id)) {
    throw new Error('Dev ingress publication failed');
  }
}

function writeHealthSummary(summaryPath, { deployFailed, healthResults, rollbackOutcomes }) {
  if (!summaryPath) return;
  const surfaces = [...new Set([...healthResults.keys(), ...rollbackOutcomes.keys()])].sort();
  if (surfaces.length === 0) return;
  const lines = [
    '### Post-deploy health & rollback',
    '',
    '| Surface | Health | Rollback |',
    '| --- | --- | --- |',
  ];
  for (const surface of surfaces) {
    const result = healthResults.get(surface);
    const health = deployFailed && !result
      ? 'skipped (deploy-failed)'
      : result?.ok ? 'passed' : `failed (${result?.reason || 'unknown'})`;
    lines.push(`| ${surface} | ${health} | ${rollbackOutcomes.get(surface) || 'not-needed'} |`);
  }
  const unresolved = surfaces.filter(surface =>
    rollbackOutcomes.has(surface) && !['restored', 'unchanged'].includes(rollbackOutcomes.get(surface)));
  if (unresolved.length) {
    lines.push('', `Needs an operator: ${unresolved.join(', ')}. See "Post-deploy health and rollback" in DELIVERY.md.`);
  }
  appendFileSync(summaryPath, `${lines.join('\n')}\n`);
}

async function rollBack(publication, restore, request = fetch) {
  const outcome = restore ? await restore(publication) : 'unavailable';
  if (outcome !== 'restored') return outcome;
  // A partial publication has no recorded address to probe.
  if (!publication.origin) return 'restored-unverified';
  try {
    await checkHealth(publication, request);
    return 'restored';
  } catch {
    return 'restored-unhealthy';
  }
}

async function runHealth(env = process.env, log = console) {
  const vercel = env.VERCEL_TOKEN;
  const cloudflare = env.CLOUDFLARE_API_TOKEN;
  const workers = {
    'console-v2': [env.CLOUDFLARE_CONSOLE_V2_API_TOKEN, env.CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID],
    ingress: [cloudflare, env.CLOUDFLARE_ACCOUNT_ID],
  };
  const surfaces = {
    console: [vercel, publication => restoreDevAlias('console', publication, { ...env, VERCEL_PROJECT_ID: env.VERCEL_PROJECT_ID_CONSOLE })],
    portal: [vercel, publication => restoreDevAlias('portal', publication, { ...env, VERCEL_PROJECT_ID: env.VERCEL_PROJECT_ID_PORTAL })],
    'console-v2': [workers['console-v2'][0], publication => restoreWorker(publication, workerApi(publication.name, workers['console-v2'][1], workers['console-v2'][0]))],
    landing: [cloudflare],
    ingress: [cloudflare, publication => restoreWorker(publication, workerApi(publication.name, workers.ingress[1], cloudflare))],
    database: [env.DEV_CONSOLE_HEALTH_BYPASS],
  };
  const deployFailed = env.DEPLOY_FAILED === 'true';
  let failed = deployFailed;
  const rollback = [];
  const healthResults = new Map();
  await Promise.all(Object.entries(surfaces).map(async ([surface, [token, restore]]) => {
    const receipt = env[`${surface.toUpperCase().replace('-', '_')}_PUBLICATION`];
    if (!receipt) return;
    let publication;
    let refusal = 'stale-publication';
    try {
      publication = readPublication(surface, receipt, token, env);
    } catch {
      refusal = 'unreadable-publication';
    }
    if (!publication) {
      // This job reruns only after a failure, which already rolled back the earlier publications.
      // Skipping one would report a release that is no longer served as healthy.
      failed = true;
      healthResults.set(surface, { ok: false, reason: refusal });
      log.error(`${surface} health=${refusal}`);
      rollback.push({ surface });
      return;
    }
    rollback.push({ surface, publication, restore });
    if (deployFailed) return;
    try {
      if (surface === 'ingress') {
        await checkIngressSchedules(publication, workerApi(publication.name, workers.ingress[1], token));
        log.log('ingress cron-schedules=verified');
      }
      await checkHealth(publication);
      healthResults.set(surface, { ok: true });
      log.log(`${surface} health=passed`);
    } catch (error) {
      failed = true;
      const reason = error instanceof HealthCheckFailure ? error.message : 'unexpected-error';
      healthResults.set(surface, { ok: false, reason });
      log.error(`${surface} health=failed reason=${reason}`);
    }
  }));
  const rollbackOutcomes = new Map();
  if (!failed && healthResults.size === 0) {
    log.error('health=no-publications');
    return false;
  }
  if (!failed) {
    writeHealthSummary(env.GITHUB_STEP_SUMMARY, { deployFailed, healthResults, rollbackOutcomes });
    return true;
  }

  await Promise.all(rollback.map(async ({ surface, publication, restore }) => {
    try {
      const outcome = await rollBack(publication, restore);
      rollbackOutcomes.set(surface, outcome);
      log.log(`${surface} rollback=${outcome}`);
    } catch {
      rollbackOutcomes.set(surface, 'failed');
      log.error(`${surface} rollback=failed`);
    }
  }));
  writeHealthSummary(env.GITHUB_STEP_SUMMARY, { deployFailed, healthResults, rollbackOutcomes });
  return false;
}

async function main() {
  const env = process.env;
  if (env.DEPLOY_ENV !== 'dev' || env.GITHUB_REF !== 'refs/heads/main') {
    throw new Error('Expected dev deployment from main');
  }
  if (process.argv[2] === 'landing') {
    recordPublication('landing', { origin: `https://${env.DEPLOY_ENV}.${env.CLOUDFLARE_PAGES_PROJECT_LANDING}.pages.dev` },
      env.CLOUDFLARE_API_TOKEN);
  } else if (process.argv[2] === 'database') {
    if (!/^[a-z]{20}$/.test(env.SUPABASE_PROJECT_REF)) throw new Error('Invalid dev database project configuration');
    validatePublicKey(env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
    recordPublication('database', {
      origin: `https://${env.SUPABASE_PROJECT_REF}.supabase.co`,
      path: '/auth/v1/health',
      apiKey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    }, env.DEV_CONSOLE_HEALTH_BYPASS);
  } else if (process.argv[2] === 'ingress') {
    await publishIngress(env);
  } else if (process.argv[2] === 'check' && !await runHealth()) {
    process.exitCode = 1;
  }
}

if (require.main === module) main().catch(() => {
  console.error('Dev deployment health handling failed');
  process.exitCode = 1;
});

module.exports = {
  HealthCheckFailure, activeWorkerVersion, checkHealth, checkIngressSchedules, isWorkerId, readPublication, readWorkerDeploymentVersion,
  recordPublication, restoreWorker, rollBack, runHealth, workerApi, workerCrons, writeHealthSummary,
};
