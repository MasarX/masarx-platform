'use strict';

const { createHash } = require('node:crypto');
const { appendFileSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

const candidate = /^refs\/tags\/v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-rc\.[1-9]\d*$/;
const digest = value => createHash('sha256').update(value).digest('hex');

async function stagingTarget(env, { bind = false, request = fetch } = {}) {
  const ref = env.SUPABASE_PROJECT_REF;
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_RUN_ATTEMPT !== '1' ||
      env.DEPLOY_TARGET_ENV !== 'stg' || !candidate.test(env.GITHUB_REF ?? '') ||
      env.GITHUB_WORKFLOW_REF !== env.GITHUB_REPOSITORY + '/.github/workflows/deploy-stg.yml@' + env.GITHUB_REF ||
      !/^[a-z]{20}$/.test(ref ?? '') || !env.SUPABASE_ACCESS_TOKEN ||
      env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/$/, '') !== 'https://' + ref + '.supabase.co') {
    throw new Error('Staging database configuration or candidate context could not be verified.');
  }

  const binding = digest(ref);
  if (!bind && env.STG_DATABASE_BINDING !== binding) {
    throw new Error('Staging database differs from the database admitted to this run.');
  }

  async function management(path, options) {
    const response = await request('https://api.supabase.com/v1/projects/' + ref + path, {
      ...options,
      headers: {
        authorization: 'Bearer ' + env.SUPABASE_ACCESS_TOKEN,
        'content-type': 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (!response?.ok) throw new Error('Staging database Management API request failed.');
    return response.json().catch(() => { throw new Error('Staging database Management API returned invalid JSON.'); });
  }

  // This marker lives on the resolved Supabase project, independently of GitHub's environment variables.
  const secrets = await management('/secrets');
  const markers = Array.isArray(secrets) ? secrets.filter(secret => secret?.name === 'EDGE_ENVIRONMENT') : [];
  if (markers.length !== 1 || markers[0].value !== digest('stg')) {
    throw new Error('Supabase did not identify the target project as staging.');
  }
  return { binding, management };
}

async function main(mode, env) {
  if (!['bind', 'verify', 'clean'].includes(mode)) throw new Error('Invalid staging database operation.');
  const { binding, management } = await stagingTarget(env, { bind: mode === 'bind' });
  if (mode === 'bind') appendFileSync(env.GITHUB_OUTPUT, 'binding=' + binding + '\n');
  if (mode === 'clean') {
    const query = readFileSync(join(__dirname, 'stg-database-clean.sql'), 'utf8');
    const result = await management('/database/query', {
      method: 'POST',
      body: JSON.stringify({ query, read_only: false }),
    });
    if (!Array.isArray(result)) throw new Error('Staging database cleanup did not return a SQL result.');
  }
}

if (require.main === module) {
  main(process.argv[2], process.env).catch(error => {
    console.error('::error::' + error.message);
    process.exitCode = 1;
  });
}

module.exports = { stagingTarget };
