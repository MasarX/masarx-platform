'use strict';

const { REGIONAL_POOLER_HOST } = require('../utils/supabase-pooler');

const present = value => /\S/.test(value);
const token = value => /^\S+$/.test(value);

// Every setting the staging deploy and backup workflows stop on, with the format they accept.
const variables = {
  DEPLOY_TARGET_ENV: value => value === 'stg',
  SUPABASE_PROJECT_REF: value => /^[a-z]{20}$/.test(value),
  NEXT_PUBLIC_SUPABASE_URL: (value, env) => value.replace(/\/$/, '') === `https://${env.SUPABASE_PROJECT_REF}.supabase.co`,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: token,
  CLOUDFLARE_WORKER_CONSOLE_V2: value => /^[a-z][a-z0-9-]{0,62}$/.test(value),
  CLOUDFLARE_PAGES_PROJECT_LANDING: value => /^[a-z0-9-]+$/.test(value),
  LANDING_TURNSTILE_SITE_KEY: token,
};
const secrets = {
  SUPABASE_ACCESS_TOKEN: token,
  SUPABASE_DB_PASSWORD: present,
  SUPABASE_JWT_SECRET: present,
  CLOUDFLARE_API_TOKEN: token,
  CLOUDFLARE_ACCOUNT_ID: token,
  CLOUDFLARE_CONSOLE_V2_API_TOKEN: token,
  CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID: token,
  VERCEL_TOKEN: token,
  VERCEL_ORG_ID: token,
  VERCEL_PROJECT_ID_CONSOLE: token,
  VERCEL_PROJECT_ID_PORTAL: token,
  MARKETING_TURNSTILE_SECRET_KEY: token,
  MARKETING_IP_HASH_SALT: present,
  STG_CONSOLE_HEALTH_BYPASS: token,
  STG_PORTAL_HEALTH_BYPASS: token,
  STG_BACKUP_POOLER_HOST: value => REGIONAL_POOLER_HOST.test(value),
  STG_BACKUP_PASSPHRASE: value => /^[a-fA-F0-9]{64}$/.test(value),
};
const appAllowlists = ['CORS_ALLOW_ORIGIN', 'API_GATEWAY_CORS_ALLOW_ORIGINS', 'LABEL_RENDERER_CORS_ALLOW_ORIGINS'];
const publicAllowlists = ['LANDING_CORS_ALLOW_ORIGINS', 'PUBLIC_TRACKING_CORS_ALLOW_ORIGINS'];
// Console publishes at generated preview URLs, so its stable origin is checked only when supplied.
// Portal staging origin is required because Edge auth callbacks fail closed without PORTAL_ORIGIN.
const optionalOrigins = ['CONSOLE_STG_ORIGIN'];
const optionalAllowlists = ['CONSOLE_V2_ALLOWED_ORIGINS', 'PORTAL_ALLOWED_ORIGINS'];

// Returns setting names and statuses only. Never add a value or a parser error to these lists.
async function checkStagingEnv(env) {
  const { parseCorsOriginAllowlist } = await import('../../supabase/functions/_shared/cors.mjs');
  const problems = [];
  const report = (name, status) => problems.push(`${name}: ${status}`);
  const origins = value => {
    const parsed = parseCorsOriginAllowlist(value);
    return parsed.invalid.length || value.split(',').some(entry => !entry || /[\s*]/.test(entry)) ? null : parsed.origins;
  };
  const supplied = name => {
    if (present(env[name] ?? '')) return true;
    report(name, 'missing');
    return false;
  };

  for (const [name, valid] of Object.entries({ ...variables, ...secrets })) {
    if (supplied(name) && !valid(env[name], env)) report(name, 'malformed');
  }

  const required = new Map();
  const readOrigin = name => {
    if (origins(env[name])?.size === 1 && !env[name].includes(',') && !new URL(env[name]).port) required.set(name, env[name]);
    else report(name, 'malformed');
  };
  if (supplied('CONSOLE_V2_STG_ORIGIN')) readOrigin('CONSOLE_V2_STG_ORIGIN');
  if (supplied('PORTAL_STG_ORIGIN')) readOrigin('PORTAL_STG_ORIGIN');
  const unchecked = optionalOrigins.filter(name => !present(env[name] ?? ''));
  for (const name of optionalOrigins) if (!unchecked.includes(name)) readOrigin(name);
  for (const name of optionalAllowlists) {
    if (present(env[name] ?? '') && !origins(env[name])) report(name, 'malformed');
  }

  for (const name of [...appAllowlists, ...publicAllowlists]) {
    if (!supplied(name)) continue;
    const allowed = origins(env[name]);
    if (!allowed) report(name, 'malformed');
    else if (appAllowlists.includes(name)) {
      for (const [origin, value] of required) if (!allowed.has(value)) report(name, `does not include ${origin}`);
    }
  }
  return { problems, unchecked };
}

if (require.main === module) {
  checkStagingEnv(process.env).then(({ problems, unchecked }) => {
    for (const name of unchecked) console.log(`${name}: not set, so its CORS entries were not checked`);
    for (const problem of problems) console.error(problem);
    if (problems.length) process.exitCode = 1;
    console.log(`stg_env_check=${problems.length ? 'fail' : 'pass'}`);
  }).catch(() => {
    console.error('Staging settings could not be checked.');
    process.exitCode = 1;
  });
}

module.exports = { checkStagingEnv };
