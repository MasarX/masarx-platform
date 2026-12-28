'use strict';

const { appendFileSync, readFileSync } = require('node:fs');
const { isPreviewOrigin } = require('../ci-hosted/dev-e2e-previews.cjs');
const { validatePublicKey } = require('../ops/vercel/validate-build');
const { HealthCheckFailure, checkHealth } = require('./dev-health.cjs');

const providerOrigins = {
  landing: /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.pages\.dev$/,
  ingress: /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/,
};

const stagingLifecycle = new Set(['stg-admit', 'stg-reset', 'stg-database', 'stg-backup-restore', 'stg-wipe']);

function requiredStagingPublishers({ jobs }) {
  // stg-database exports this inventory and stg-summary consumes it. Every staging job that is not part of the
  // database lifecycle publishes a surface.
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

async function checkStagingHealth(surface, env, probe = checkHealth) {
  if (env.DEPLOY_ENV !== 'stg' || env.DEPLOY_TARGET_ENV !== 'stg') throw new HealthCheckFailure('staging target required');

  const origin = env.STG_HEALTH_ORIGIN;
  if (surface === 'database') {
    if (!/^[a-z]{20}$/.test(env.SUPABASE_PROJECT_REF)) throw new HealthCheckFailure('invalid Supabase target');
    const apiKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    validatePublicKey(apiKey);
    await probe({ origin: `https://${env.SUPABASE_PROJECT_REF}.supabase.co`, path: '/auth/v1/health', apiKey });
  } else if (surface === 'console' || surface === 'portal') {
    if (!isPreviewOrigin(origin)) throw new HealthCheckFailure('missing Vercel preview publication');
    await probe({ origin, protectionBypass: env.STG_VERCEL_HEALTH_BYPASS });
  } else {
    if (!Object.hasOwn(providerOrigins, surface) || !providerOrigins[surface].test(origin)) {
      throw new HealthCheckFailure('missing staging publication');
    }
    await probe({ origin, path: surface === 'ingress' ? '/healthz' : '/' });
  }
}

if (require.main === module) {
  const surface = process.argv[2];
  checkStagingHealth(surface, process.env).then(() => {
    if (surface === 'database') {
      const { parse } = require('yaml');
      const workflow = parse(readFileSync('.github/workflows/main.yml', 'utf8'));
      const publishers = requiredStagingPublishers(workflow);
      appendFileSync(process.env.GITHUB_OUTPUT, `staging_publishers=${JSON.stringify(publishers)}\n`);
    }
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Staging ${surface} health passed\n`);
  }).catch(error => {
    // Other errors can contain provider or configuration details.
    const reason = error instanceof HealthCheckFailure ? error.message : 'unexpected-error';
    const name = ['database', 'console', 'portal', ...Object.keys(providerOrigins)].includes(surface) ? surface : 'unknown';
    console.error(`Staging ${name} health failed reason=${reason}`);
    process.exitCode = 1;
  });
}

module.exports = { checkStagingHealth, requiredStagingPublishers };
