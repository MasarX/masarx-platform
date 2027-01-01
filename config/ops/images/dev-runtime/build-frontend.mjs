import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { COMMIT, readProfile, sha256 } from './profile.mjs';

const [service, commit] = process.argv.slice(2);
if (!COMMIT.test(commit ?? '')) throw new Error('A source commit SHA is required');
const { key, origins, bytes } = readProfile(readFileSync('/run/secrets/browser_profile', 'utf8'), {
  synthetic: process.env.MASARX_SYNTHETIC_BUILD === '1',
});
if (process.env.BROWSER_PROFILE_SEAL && sha256(bytes) !== 'sha256:' + process.env.BROWSER_PROFILE_SEAL) {
  throw new Error('Browser profile build seal mismatch');
}
const env = {
  ...process.env,
  NEXT_PUBLIC_SUPABASE_URL: origins.kong,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: key,
  NEXT_TELEMETRY_DISABLED: '1',
  DEPLOY_ENV: 'dev',
};
const marker = { commit, service };
const run = (...args) => execFileSync('npm', args, { env, stdio: 'inherit' });

switch (service) {
  case 'console':
  case 'portal':
    env.NEXT_OUTPUT_STANDALONE = '1';
    if (service === 'portal') env.NEXT_PUBLIC_LANDING_ORIGIN = origins.landing;
    if (service === 'console') {
      env.CONSOLE_V2_LEGACY_REDIRECTS = 'true';
      env.CONSOLE_V2_ORIGIN = origins['console-v2'];
    }
    mkdirSync(`apps/${service}/public`, { recursive: true });
    writeFileSync(`apps/${service}/public/__masarx_health`, JSON.stringify(marker));
    run('run', 'build', '--workspace', `@masarx/${service}`);
    break;
  case 'console-v2':
    Object.assign(env, {
      VITE_USE_SEED: 'false',
      VITE_SUPABASE_URL: origins.kong,
      VITE_SUPABASE_ANON_KEY: key,
      VITE_AUTH_REDIRECT_URL: origins["console-v2"] + "/auth/callback",
      CONSOLE_V2_CSP_NONCE_PLACEHOLDER: 'MASARX_CSP_NONCE',
    });
    run('run', 'build', '--workspace', '@masarx/console-v2');
    break;
  case 'landing': {
    const siteKey = readFileSync('/run/secrets/turnstile_site_key', 'utf8').trim();
    if (process.env.LANDING_INPUT_SEAL && sha256(siteKey) !== 'sha256:' + process.env.LANDING_INPUT_SEAL) {
      throw new Error('Turnstile site key build seal mismatch');
    }
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(siteKey)) throw new Error('Invalid Turnstile site key');
    const functions = {
      LANDING_CONTACT_ENDPOINT: 'marketing-lead-intake',
      LANDING_TENANT_SIGNUP_ENDPOINT: 'tenant-signup-intake',
      LANDING_DRIVER_SIGNUP_ENDPOINT: 'driver-signup-intake',
      LANDING_DRIVER_APPLICATION_STATUS_ENDPOINT: 'driver-application-status',
      LANDING_DRIVER_APPLICATION_DOCUMENTS_ENDPOINT: 'driver-application-documents',
      LANDING_TRACKING_ENDPOINT: 'public-shipment-tracking',
    };
    Object.assign(env, {
      LANDING_SITE_URL: origins.landing,
      LANDING_APP_URL: origins.console,
      LANDING_PORTAL_URL: origins.portal,
      LANDING_TURNSTILE_SITE_KEY: siteKey,
      ...Object.fromEntries(Object.entries(functions).map(([name, fn]) => [name, `${origins.kong}/functions/v1/${fn}`])),
    });
    env.LANDING_DRIVER_STATUS_ENDPOINT = env.LANDING_DRIVER_APPLICATION_STATUS_ENDPOINT;
    run('run', 'build:landing');
    break;
  }
  default:
    throw new Error('Unknown frontend image');
}

if (service === 'console-v2' || service === 'landing') {
  writeFileSync('/tmp/release.json', JSON.stringify({ ...marker, gateway: origins.kong }));
}
