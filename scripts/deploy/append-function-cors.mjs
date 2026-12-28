import { appendFileSync } from 'node:fs';
import { parseCorsOriginAllowlist } from '../../supabase/functions/_shared/cors.mjs';
import vercelValidation from '../ops/vercel/validate-build.js';

const { getDevWebAlias } = vercelValidation;

const allowedOriginKeys = {
  API_GATEWAY_CORS_ALLOW_ORIGINS: ['API_GATEWAY_CORS_ALLOW_ORIGINS'],
  // Console V2: webhook tester preflights, and where tenant/platform auth callbacks land.
  CONSOLE_WEBHOOK_TESTER_ORIGIN: ['CONSOLE_WEBHOOK_TESTER_ORIGIN', 'CONSOLE_V2_ORIGIN'],
  // Optional extra HTTPS origins for Console V2 auth callbacks.
  CONSOLE_V2_ALLOWED_ORIGINS: ['CONSOLE_V2_ALLOWED_ORIGINS'],
  LABEL_RENDERER_CORS_ALLOW_ORIGINS: ['LABEL_RENDERER_CORS_ALLOW_ORIGINS'],
  // Set each landing facade's primary key so legacy fallbacks cannot override this value.
  LANDING_CORS_ALLOW_ORIGINS: [
    'MARKETING_CORS_ALLOW_ORIGINS',
    'TENANT_SIGNUP_CORS_ALLOW_ORIGINS',
    'DRIVER_SIGNUP_CORS_ALLOW_ORIGINS',
  ],
  // Portal: where client/sender invitation and password reset links land.
  PORTAL_ORIGIN: ['PORTAL_ORIGIN'],
  // Optional extra HTTPS origins for Portal auth callbacks.
  PORTAL_ALLOWED_ORIGINS: ['PORTAL_ALLOWED_ORIGINS'],
  PUBLIC_TRACKING_CORS_ALLOW_ORIGINS: ['PUBLIC_TRACKING_CORS_ALLOW_ORIGINS'],
  // Optional extra HTTPS origins for workflow_runs.output_url in ui-resource-download.
  UI_RESOURCE_DOWNLOAD_ALLOWED_ORIGINS: ['UI_RESOURCE_DOWNLOAD_ALLOWED_ORIGINS'],
};

const optionalOriginVars = new Set([
  'CONSOLE_V2_ALLOWED_ORIGINS',
  'PORTAL_ALLOWED_ORIGINS',
  'UI_RESOURCE_DOWNLOAD_ALLOWED_ORIGINS',
]);
const singleOriginVars = new Set(['CONSOLE_WEBHOOK_TESTER_ORIGIN', 'PORTAL_ORIGIN']);

function resolveConfiguredValue(variable, env) {
  const raw = env[variable];
  if (variable === 'PORTAL_ORIGIN' && (raw === undefined || raw === '')) {
    // DEV derives its canonical Portal alias from CORS_ALLOW_ORIGIN until PORTAL_DEV_ORIGIN is exported explicitly.
    if (env.DEPLOY_ENV === 'dev' && env.CORS_ALLOW_ORIGIN) {
      try {
        return `https://${getDevWebAlias('portal', env.CORS_ALLOW_ORIGIN)}`;
      } catch {
        return '';
      }
    }
  }
  return raw;
}

const lines = [];
const counts = [];
for (const [variable, keys] of Object.entries(allowedOriginKeys)) {
  const value = resolveConfiguredValue(variable, process.env);
  // Production must have Console V2 origin: without it, tenant/platform auth invitations and resets fail.
  if (!value && variable === 'CONSOLE_WEBHOOK_TESTER_ORIGIN' && process.env.DEPLOY_ENV !== 'prod') {
    // Leave the secret unset: the receiver then denies cross-origin preflights, and no empty value reaches `secrets set`.
    // shortcut: an origin set by an earlier deploy stays until removed with `secrets unset`; add that step if an environment drops its Console V2 origin.
    counts.push(`${variable}: 0 origin(s)`);
    continue;
  }
  if (!value && optionalOriginVars.has(variable)) {
    continue;
  }
  if (!value) {
    console.error(`::error::Set the ${variable} environment variable for hosted function CORS.`);
    process.exit(1);
  }
  const { origins, invalid } = parseCorsOriginAllowlist(value);
  if (invalid.length || value.split(',').some(entry => !entry || /[\s*]/u.test(entry))) {
    console.error(`::error::${variable} must be a comma-separated list of exact non-loopback HTTPS origins without whitespace or wildcards.`);
    process.exit(1);
  }
  if (singleOriginVars.has(variable) && value.includes(',')) {
    console.error(`::error::${variable} must be a single HTTPS origin.`);
    process.exit(1);
  }
  for (const key of keys) lines.push(`${key}=${[...origins].join(',')}\n`);
  counts.push(`${variable}: ${origins.size} origin(s)`);
}

appendFileSync(process.env.EDGE_SECRET_FILE, lines.join(''));
for (const count of counts) console.log(count);
