'use strict';

const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { isPreviewOrigin } = require('../ci-hosted/dev-e2e-previews.cjs');
const { validatePublicKey } = require('../ops/vercel/validate-build');
const {
  HealthCheckFailure, activeWorkerVersion, checkHealth, isWorkerId, readPublication,
  recordPublication, restoreWorker, rollBack, workerApi, workerCrons,
} = require('./dev-health.cjs');

const providerOrigins = {
  landing: /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.pages\.dev$/,
  ingress: /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/,
};

const stagingLifecycle = new Set([
  'stg-admit', 'stg-reset', 'stg-database', 'stg-rollback', 'stg-backup-restore', 'stg-wipe',
]);

function requiredStagingPublishers({ jobs }) {
  // stg-database exports this inventory and stg-summary consumes it. Every staging job that is not part of the
  // database or rollback lifecycle publishes a surface.
  const publishers = Object.keys(jobs).filter(name => {
    const environment = jobs[name].environment;
    return (environment?.name ?? environment) === 'stg' && !stagingLifecycle.has(name);
  });
  for (const name of publishers) {
    if (!Object.hasOwn(jobs[name].outputs ?? {}, 'staging_healthy') || !jobs['stg-summary'].needs.includes(name)) {
      throw new Error(`staging publisher missing health output or summary dependency: ${name}`);
    }
  }
  if (!publishers.length) throw new Error('missing staging publisher inventory');
  return publishers;
}

function requireStagingEnv(env) {
  if (env.DEPLOY_ENV !== 'stg' || env.DEPLOY_TARGET_ENV !== 'stg') {
    throw new HealthCheckFailure('staging target required');
  }
}

async function checkStagingHealth(surface, env, probe = checkHealth) {
  requireStagingEnv(env);

  const origin = env.STG_HEALTH_ORIGIN;
  if (surface === 'database') {
    if (!/^[a-z]{20}$/.test(env.SUPABASE_PROJECT_REF)) throw new HealthCheckFailure('invalid Supabase target');
    const apiKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    validatePublicKey(apiKey);
    await probe({ origin: `https://${env.SUPABASE_PROJECT_REF}.supabase.co`, path: '/auth/v1/health', apiKey });
  } else if (surface === 'console' || surface === 'portal') {
    if (!isPreviewOrigin(origin)) throw new HealthCheckFailure('missing Vercel preview publication');
    if (env.GITHUB_OUTPUT && env.VERCEL_TOKEN && env.GITHUB_RUN_ID && env.GITHUB_RUN_ATTEMPT) {
      recordPublication(surface, { origin, immutablePreview: true }, env.VERCEL_TOKEN, env);
    }
    await probe({ origin, protectionBypass: env.STG_VERCEL_HEALTH_BYPASS });
  } else {
    if (!Object.hasOwn(providerOrigins, surface) || !providerOrigins[surface].test(origin)) {
      throw new HealthCheckFailure('missing staging publication');
    }
    await probe({ origin, path: surface === 'ingress' ? '/healthz' : '/' });
  }
}

async function prepareStagingIngress(env = process.env, request = fetch) {
  requireStagingEnv(env);
  const configPath = 'tooling/apps/api-ingress-worker/deploy.json';
  const { name, triggers } = JSON.parse(readFileSync(configPath, 'utf8'));
  const expectedCrons = [...(triggers?.crons ?? [])].sort();
  if (!name?.endsWith('-stg') || !expectedCrons.length) {
    throw new HealthCheckFailure('invalid staging ingress configuration');
  }
  const token = env.CLOUDFLARE_API_TOKEN;
  const cf = workerApi(name, env.CLOUDFLARE_ACCOUNT_ID, token, request);
  const previous = await activeWorkerVersion(cf);
  const previousCrons = previous ? await workerCrons(cf) : [];
  const tag = `stg-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  const publication = { name, previous, previousCrons, tag };
  recordPublication('ingress', publication, token, env);
  if (env.RUNNER_TEMP) {
    writeFileSync(
      join(env.RUNNER_TEMP, 'stg-ingress-predeploy.json'),
      JSON.stringify({ ...publication, expectedCrons }),
      { mode: 0o600 },
    );
  }
  return { ...publication, expectedCrons };
}

function recordStagingIngress(env = process.env) {
  requireStagingEnv(env);
  const predeployPath = join(env.RUNNER_TEMP, 'stg-ingress-predeploy.json');
  const outputPath = join(env.RUNNER_TEMP, 'ingress-deploy.ndjson');
  if (!existsSync(predeployPath) || !existsSync(outputPath)) {
    throw new HealthCheckFailure('missing staging ingress deploy metadata');
  }
  const publication = JSON.parse(readFileSync(predeployPath, 'utf8'));
  const record = readFileSync(outputPath, 'utf8').trim().split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
    .find(entry => entry.type === 'deploy' && entry.worker_name === publication.name);
  const origin = record?.targets?.find(target => providerOrigins.ingress.test(target));
  if (!isWorkerId(record?.version_id) || !origin) {
    throw new HealthCheckFailure('missing staging ingress publication');
  }
  const completed = {
    ...publication,
    candidate: record.version_id,
    origin,
    path: '/healthz',
  };
  recordPublication('ingress', completed, env.CLOUDFLARE_API_TOKEN, env);
  return completed;
}

function recordStagingLanding(env = process.env) {
  requireStagingEnv(env);
  if (!/^[a-z0-9-]+$/.test(env.CLOUDFLARE_PAGES_PROJECT_LANDING ?? '')) {
    throw new HealthCheckFailure('invalid staging landing project');
  }
  const origin = `https://stg.${env.CLOUDFLARE_PAGES_PROJECT_LANDING}.pages.dev`;
  recordPublication('landing', { origin }, env.CLOUDFLARE_API_TOKEN, env);
  return { origin };
}

function writeStagingRollbackSummary(summaryPath, rollbackOutcomes) {
  if (!summaryPath) return;
  const surfaces = [...rollbackOutcomes.keys()].sort();
  if (!surfaces.length) return;
  const lines = [
    '### Post-deploy staging rollback',
    '',
    '| Surface | Rollback |',
    '| --- | --- |',
  ];
  for (const surface of surfaces) {
    lines.push(`| ${surface} | ${rollbackOutcomes.get(surface)} |`);
  }
  const unresolved = surfaces.filter(surface => !['restored', 'unchanged'].includes(rollbackOutcomes.get(surface)));
  if (unresolved.length) {
    lines.push('', `Needs an operator: ${unresolved.join(', ')}. See "Post-deploy health and rollback" in DELIVERY.md.`);
  }
  appendFileSync(summaryPath, `${lines.join('\n')}\n`);
}

async function rollbackStaging(env = process.env, log = console, request = fetch) {
  requireStagingEnv(env);
  const cloudflare = env.CLOUDFLARE_API_TOKEN;
  const surfaces = {
    'console-v2': [
      env.CLOUDFLARE_CONSOLE_V2_API_TOKEN,
      publication => restoreWorker(
        publication,
        workerApi(publication.name, env.CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID, env.CLOUDFLARE_CONSOLE_V2_API_TOKEN, request),
      ),
    ],
    ingress: [
      cloudflare,
      publication => restoreWorker(
        publication,
        workerApi(publication.name, env.CLOUDFLARE_ACCOUNT_ID, cloudflare, request),
      ),
    ],
    console: [
      env.VERCEL_TOKEN,
      async publication => (publication.immutablePreview ? 'unchanged' : 'unavailable'),
    ],
    portal: [
      env.VERCEL_TOKEN,
      async publication => (publication.immutablePreview ? 'unchanged' : 'unavailable'),
    ],
    landing: [cloudflare],
  };

  const rollbackOutcomes = new Map();
  let hadFailure = false;

  await Promise.all(Object.entries(surfaces).map(async ([surface, [token, restore]]) => {
    const receipt = env[`${surface.toUpperCase().replace('-', '_')}_PUBLICATION`];
    if (!receipt) return;
    let publication;
    try {
      publication = readPublication(surface, receipt, token, env);
    } catch {
      publication = null;
    }
    if (!publication) {
      hadFailure = true;
      rollbackOutcomes.set(surface, 'failed');
      log.error(`staging ${surface} rollback=failed`);
      return;
    }
    try {
      const outcome = await rollBack(publication, restore, request);
      rollbackOutcomes.set(surface, outcome);
      log.log(`staging ${surface} rollback=${outcome}`);
      if (['failed', 'restored-unhealthy'].includes(outcome)) hadFailure = true;
    } catch {
      hadFailure = true;
      rollbackOutcomes.set(surface, 'failed');
      log.error(`staging ${surface} rollback=failed`);
    }
  }));

  if (env.STG_DATABASE_RESULT && env.STG_DATABASE_RESULT !== 'skipped') {
    rollbackOutcomes.set('database', 'unavailable');
    log.log('staging database rollback=unavailable');
  }

  writeStagingRollbackSummary(env.GITHUB_STEP_SUMMARY, rollbackOutcomes);
  return { ok: !hadFailure, outcomes: Object.fromEntries(rollbackOutcomes) };
}

if (require.main === module) {
  const command = process.argv[2];
  const run = async () => {
    if (command === 'prepare-ingress') {
      await prepareStagingIngress(process.env);
      return;
    }
    if (command === 'record-ingress') {
      recordStagingIngress(process.env);
      return;
    }
    if (command === 'record-landing') {
      recordStagingLanding(process.env);
      return;
    }
    if (command === 'rollback') {
      const { ok } = await rollbackStaging(process.env);
      if (!ok) process.exitCode = 1;
      return;
    }
    await checkStagingHealth(command, process.env);
    if (command === 'database') {
      const { parse } = require('yaml');
      const workflow = parse(readFileSync('.github/workflows/main.yml', 'utf8'));
      const publishers = requiredStagingPublishers(workflow);
      appendFileSync(process.env.GITHUB_OUTPUT, `staging_publishers=${JSON.stringify(publishers)}\n`);
    }
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Staging ${command} health passed\n`);
  };
  run().catch(error => {
    // Other errors can contain provider or configuration details.
    const reason = error instanceof HealthCheckFailure ? error.message : 'unexpected-error';
    const known = ['database', 'console', 'portal', 'prepare-ingress', 'record-ingress', 'record-landing', 'rollback',
      ...Object.keys(providerOrigins)];
    const name = known.includes(command) ? command : 'unknown';
    console.error(`Staging ${name} health failed reason=${reason}`);
    process.exitCode = 1;
  });
}

module.exports = {
  checkStagingHealth, prepareStagingIngress, recordStagingIngress, recordStagingLanding,
  requiredStagingPublishers, rollbackStaging,
};
