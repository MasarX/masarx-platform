'use strict';

const { appendFileSync } = require('node:fs');
const { isPreviewOrigin } = require('../ci-hosted/dev-e2e-previews.cjs');
const { validatePublicKey } = require('../ops/vercel/validate-build');
const { checkHealth } = require('./dev-health.cjs');

const providerOrigins = {
  landing: /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.pages\.dev$/,
  ingress: /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/,
};

async function checkStagingHealth(surface, env, probe = checkHealth) {
  if (env.DEPLOY_ENV !== 'stg' || env.DEPLOY_TARGET_ENV !== 'stg') throw new Error('staging target required');

  const origin = env.STG_HEALTH_ORIGIN;
  if (surface === 'database') {
    if (!/^[a-z]{20}$/.test(env.SUPABASE_PROJECT_REF)) throw new Error('invalid Supabase target');
    const apiKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    validatePublicKey(apiKey);
    await probe({ origin: `https://${env.SUPABASE_PROJECT_REF}.supabase.co`, path: '/auth/v1/health', apiKey });
  } else if (surface === 'console' || surface === 'portal') {
    if (!isPreviewOrigin(origin)) throw new Error('missing Vercel preview publication');
    await probe({ origin, protectionBypass: env.STG_VERCEL_HEALTH_BYPASS });
  } else {
    if (!Object.hasOwn(providerOrigins, surface) || !providerOrigins[surface].test(origin)) {
      throw new Error('missing staging publication');
    }
    await probe({ origin, path: surface === 'ingress' ? '/healthz' : '/' });
  }
}

if (require.main === module) {
  const surface = process.argv[2];
  checkStagingHealth(surface, process.env).then(() => {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Staging ${surface} health passed\n`);
  }).catch(() => {
    console.error('Staging surface health failed');
    process.exitCode = 1;
  });
}

module.exports = { checkStagingHealth };
