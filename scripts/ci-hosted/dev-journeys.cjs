'use strict';

const { spawnSync } = require('node:child_process');
const { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { journeyAccounts } = require('../deploy/dev-journey-accounts.cjs');
const { isCanonicalSupabaseProjectRef } = require('../ops/workspace/supabase-api.js');
const { getDevWebAlias } = require('../ops/vercel/validate-build.js');

const surfaces = ['console', 'portal'];

class ServedBuildError extends Error {}

async function readServedSha(origin, marker, runId, expectedSha, request = fetch) {
  if (!/^\d+$/.test(runId || '') || !/^[a-f0-9]{40}$/.test(expectedSha || '') ||
      !/^_next\/static\/dev-build-\d+-[1-9]\d*\.txt$/.test(marker || '') ||
      !marker.startsWith('_next/static/dev-build-' + runId + '-')) {
    throw new ServedBuildError('Invalid DEV build binding');
  }

  const response = await request(new URL('/' + marker, origin), {
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
  });
  if (response.status !== 200) throw new ServedBuildError('DEV build marker unavailable');
  const body = await response.text();
  if (body !== expectedSha + '\n') throw new ServedBuildError('DEV build marker mismatch');
  return body.trim();
}

async function run(env, setStage = () => {}) {
  if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
      env.GITHUB_REPOSITORY !== 'MasarX/masarx-platform' || env.GITHUB_REF !== 'refs/heads/main' ||
      !['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME) || env.DEPLOY_ENV !== 'dev' ||
      !env.RUNNER_TEMP || !env.GITHUB_STEP_SUMMARY || !env.GITHUB_OUTPUT ||
      !isCanonicalSupabaseProjectRef(env.SUPABASE_PROJECT_REF)) {
    throw new Error('Invalid DEV signed-in job context');
  }

  setStage('sweep account setup');
  const accounts = journeyAccounts(env.SUPABASE_PROJECT_REF, env.DEV_SWEEP_JOURNEY_PASSWORDS);
  for (const { password } of Object.values(accounts)) {
    console.log(`::add-mask::${password.replaceAll('%', '%25')}`);
  }

  setStage('web origin setup');
  const origins = surfaces.map(surface => 'https://' + getDevWebAlias(surface, env.DEV_WEB_ORIGINS));
  if (!await runPublishedJourneys(env, origins, accounts, { setStage })) process.exitCode = 1;
}

async function runPublishedJourneys(env, origins, accounts, { markerRequest = fetch, previewStorage, setStage = () => {} } = {}) {
  const markers = [env.CONSOLE_BUILD_MARKER, env.PORTAL_BUILD_MARKER];
  const readShas = () => Promise.all(origins.map((origin, index) =>
    readServedSha(origin, markers[index], env.GITHUB_RUN_ID, env.GITHUB_SHA, markerRequest)));
  setStage('initial build verification');
  const [consoleSha, portalSha] = await readShas();
  setStage('browser setup');
  const privateDir = mkdtempSync(join(env.RUNNER_TEMP, 'dev-journey-auth-'));
  try {
    const credentials = join(privateDir, 'accounts.json');
    writeFileSync(credentials, JSON.stringify(accounts), { flag: 'wx', mode: 0o600 });
    const browserEnv = {
      ...env,
      E2E_SWEEP_CREDENTIALS_FILE: credentials,
      CONSOLE_BASE_URL: origins[0],
      PORTAL_BASE_URL: origins[1],
      E2E_CONSOLE_SERVED_SHA: consoleSha,
      E2E_PORTAL_SERVED_SHA: portalSha,
      E2E_REQUIRE_BASE_URLS: 'true',
      ...(previewStorage && { E2E_PREVIEW_COOKIE_FILE: previewStorage }),
    };
    delete browserEnv.DEV_SWEEP_JOURNEY_PASSWORDS;
    setStage('browser launch');
    const result = spawnSync(process.execPath, [
      'node_modules/@playwright/test/cli.js', 'test', '-c', 'scripts/ci-hosted/dev-journeys.config.cjs',
    ], { env: browserEnv, stdio: 'ignore' });
    if (result.error) throw new Error('DEV journey browser launch failed');

    // Keep evidence only if the same deployed builds still serve after the browser exits.
    setStage('final build verification');
    await readShas();
    setStage('evidence report');
    if (!existsSync(join(env.RUNNER_TEMP, 'dev-journey-report.json'))) {
      throw new Error('DEV journey results missing');
    }
    setStage('evidence output');
    appendFileSync(env.GITHUB_OUTPUT, 'evidence_ready=true\n');
    return result.status === 0;
  } finally {
    try {
      rmSync(privateDir, { recursive: true, force: true });
    } catch (error) {
      setStage('credentials cleanup');
      throw error;
    }
  }
}

async function main(env) {
  let stage = 'job context';
  try {
    await run(env, value => { stage = value; });
  } catch {
    console.error('DEV signed-in journeys failed during ' + stage + '.');
    process.exitCode = 1;
  }
}

if (require.main === module) main(process.env);

module.exports = { readServedSha, run, main, runPublishedJourneys, ServedBuildError };
