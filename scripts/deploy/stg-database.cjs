'use strict';

const { createHash } = require('node:crypto');
const { appendFileSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { decodeJwtPayload } = require('../utils/jwt');

const candidate = /^refs\/tags\/v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-rc\.[1-9]\d*$/;
const shaPattern = /^[a-f0-9]{40}$/;
const continuousMain = env => env.DEPLOY_CONTINUOUS_STG === 'true' && env.GITHUB_REF === 'refs/heads/main';
const manualMainDispatch = env => env.GITHUB_EVENT_NAME === 'workflow_dispatch'
  && env.GITHUB_REF === 'refs/heads/main'
  && env.GITHUB_WORKFLOW_REF === `${env.GITHUB_REPOSITORY}/.github/workflows/deploy-stg.yml@refs/heads/main`
  && shaPattern.test(env.EXPECTED_SHA ?? '');
const digest = value => createHash('sha256').update(value).digest('hex');
const task = 'staging-database-cleanup';
const cleaned = 'Staging database cleanup verified';
const authorized = 'Staging database mutation authorized';
const untouched = 'Staging database mutation never authorized';

async function jsonRequest(request, url, token, options, provider) {
  const response = await request(url, {
    ...options,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...options?.headers },
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  }).catch(() => null);
  if (!response?.ok) throw new Error('Staging ' + provider + ' request failed.');
  return response.json().catch(() => { throw new Error('Staging ' + provider + ' returned invalid JSON.'); });
}

async function stagingTarget(env, { bind = false, request = fetch } = {}) {
  const ref = env.SUPABASE_PROJECT_REF;
  const candidateContext = candidate.test(env.GITHUB_REF ?? '');
  const continuousContext = continuousMain(env)
    && env.GITHUB_WORKFLOW_REF === `${env.GITHUB_REPOSITORY}/.github/workflows/main.yml@refs/heads/main`;
  const manualContext = manualMainDispatch(env);
  const supportedEvent = env.GITHUB_EVENT_NAME === 'push' || env.GITHUB_EVENT_NAME === 'workflow_dispatch';
  if (env.GITHUB_ACTIONS !== 'true' || !supportedEvent || env.GITHUB_RUN_ATTEMPT !== '1' ||
      env.DEPLOY_TARGET_ENV !== 'stg' ||
      (!candidateContext && !continuousContext && !manualContext) ||
      (candidateContext && env.GITHUB_WORKFLOW_REF !== env.GITHUB_REPOSITORY + '/.github/workflows/deploy-stg.yml@' + env.GITHUB_REF) ||
      !/^[a-z]{20}$/.test(ref ?? '') || !env.SUPABASE_ACCESS_TOKEN ||
      env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/$/, '') !== 'https://' + ref + '.supabase.co') {
    throw new Error('Staging database configuration or candidate context could not be verified.');
  }

  const binding = digest(ref);
  if (!bind && env.STG_DATABASE_BINDING !== binding) {
    throw new Error('Staging database differs from the database admitted to this run.');
  }

  const management = (path, options) => jsonRequest(request,
    'https://api.supabase.com/v1/projects/' + ref + path, env.SUPABASE_ACCESS_TOKEN, options, 'Management API');

  // This marker lives on the resolved Supabase project, independently of GitHub's environment variables.
  const secrets = await management('/secrets');
  const markers = Array.isArray(secrets) ? secrets.filter(secret => secret?.name === 'EDGE_ENVIRONMENT') : [];
  if (markers.length !== 1 || markers[0].value !== digest('stg')) {
    throw new Error('Supabase did not identify the target project as staging.');
  }
  return { binding, management };
}

async function inventory(management) {
  const objects = await management('/database/query', {
    method: 'POST',
    body: JSON.stringify({
      // The provider's restricted read-only role may not see objects protected by RLS.
      query: 'SELECT bucket_id, name FROM storage.objects ORDER BY bucket_id, name',
      read_only: false,
    }),
  });
  if (!Array.isArray(objects) || objects.some(row =>
    typeof row?.bucket_id !== 'string' || !row.bucket_id || typeof row.name !== 'string' || !row.name)) {
    throw new Error('Staging Storage inventory could not be verified.');
  }
  return objects;
}

async function requireEmptyStorage(management) {
  if ((await inventory(management)).length) {
    throw new Error('Staging Storage contains existing objects. The database reset is held.');
  }
}

async function emptyCandidateStorage(management, ref, request = fetch) {
  const objects = await inventory(management);
  if (!objects.length) return;
  const keys = await management('/api-keys?reveal=true');
  const serviceKeys = Array.isArray(keys) ? keys.filter(key => key?.name === 'service_role') : [];
  const token = serviceKeys[0]?.api_key;
  const claims = decodeJwtPayload(token);
  if (serviceKeys.length !== 1 || claims?.ref !== ref || claims.role !== 'service_role') {
    throw new Error('Staging Storage key could not be bound to the admitted project.');
  }
  const buckets = new Map();
  for (const { bucket_id: bucket, name } of objects) {
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(name);
  }
  for (const [bucket, names] of buckets) {
    const url = 'https://' + ref + '.supabase.co/storage/v1/object/' + encodeURIComponent(bucket);
    for (let index = 0; index < names.length; index += 1000) {
      await jsonRequest(request, url, token, {
        method: 'DELETE', headers: { apikey: token }, body: JSON.stringify({ prefixes: names.slice(index, index + 1000) }),
      }, 'Storage API');
    }
  }
  await requireEmptyStorage(management);
}

function cleanupRecord(env, binding, request = fetch) {
  const targetSha = (env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.EXPECTED_SHA) || env.GITHUB_SHA;
  if (!env.GH_TOKEN || !/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? '') ||
      !/^[1-9]\d*$/.test(env.GITHUB_RUN_ID ?? '') || !shaPattern.test(targetSha ?? '')) {
    throw new Error('Staging cleanup record configuration is invalid.');
  }
  const records = '/deployments';
  const api = (path, body) => jsonRequest(request, 'https://api.github.com/repos/' + env.GITHUB_REPOSITORY + path,
    env.GH_TOKEN, {
      headers: { accept: 'application/vnd.github+json' },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    }, 'cleanup record');
  const requireId = id => {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Staging cleanup record ID is invalid.');
    return id;
  };
  const statuses = id => records + '/' + requireId(id) + '/statuses';
  async function state(id) {
    const list = await api(statuses(id) + '?per_page=1');
    if (!Array.isArray(list)) throw new Error('Staging cleanup status is invalid.');
    return list[0];
  }
  const expected = { binding, run: env.GITHUB_RUN_ID };
  async function current() {
    const id = requireId(Number(env.STG_CLEANUP_ID));
    const entry = await api(records + '/' + id);
    if (entry?.id !== id || entry.task !== task || entry.environment !== 'stg' || entry.sha !== targetSha ||
        entry.payload?.binding !== expected.binding || entry.payload?.run !== expected.run) {
      throw new Error('Staging cleanup record does not match this candidate and database.');
    }
    const prior = await state(id);
    if (prior && (prior.state !== 'in_progress' || prior.description !== authorized)) {
      throw new Error('Staging cleanup record is not open.');
    }
    return { id, active: Boolean(prior) };
  }
  async function status(id, state, description) {
    const reply = await api(statuses(id), { state, description, auto_inactive: false });
    if (reply?.state !== state || reply?.description !== description) {
      throw new Error('Staging cleanup status did not persist.');
    }
  }
  return {
    async open() {
      const history = await api(records + '?environment=stg&task=' + task + '&per_page=1');
      if (!Array.isArray(history)) throw new Error('Staging cleanup history is invalid.');
      if (history.length) {
        const id = requireId(history[0].id);
        const last = await state(id);
        if (last?.state !== 'inactive' || ![cleaned, untouched].includes(last.description)) {
          appendFileSync(env.GITHUB_STEP_SUMMARY, 'Staging held: prior deployment record ' + id + ' has no verified cleanup.\n');
          throw new Error('Staging is held by an unresolved cleanup obligation.');
        }
      }
      const created = await api(records, {
        task, environment: 'stg', ref: targetSha, payload: expected, transient_environment: true,
        production_environment: false, auto_merge: false, required_contexts: [],
      });
      return requireId(created?.id);
    },
    current,
    async start() {
      const { id, active } = await current();
      if (active) throw new Error('Staging database mutation was already authorized.');
      await status(id, 'in_progress', authorized);
    },
    async close() {
      const { id, active } = await current();
      await status(id, 'inactive', active ? cleaned : untouched);
    },
  };
}

async function runStagingDatabase(mode, env, request = fetch) {
  if (!['bind', 'verify', 'open', 'start', 'wipe-storage', 'clean', 'close'].includes(mode)) {
    throw new Error('Invalid staging database operation.');
  }
  const { binding, management } = await stagingTarget(env, { bind: mode === 'bind', request });
  if (mode === 'bind') appendFileSync(env.GITHUB_OUTPUT, 'binding=' + binding + '\n');
  if (mode === 'verify' || mode === 'bind') return;

  if (mode === 'clean') {
    const query = readFileSync(join(__dirname, 'stg-database-clean.sql'), 'utf8');
    const result = await management('/database/query', { method: 'POST', body: JSON.stringify({ query, read_only: false }) });
    if (!Array.isArray(result)) throw new Error('Staging database cleanup did not return a SQL result.');
    return;
  }

  const record = cleanupRecord(env, binding, request);
  if (mode === 'open' || mode === 'start') await requireEmptyStorage(management);
  if (mode === 'open') {
    const id = await record.open();
    appendFileSync(env.GITHUB_OUTPUT, 'id=' + id + '\n');
    appendFileSync(env.GITHUB_STEP_SUMMARY, 'Staging cleanup obligation recorded in deployment ' + id + '.\n');
  }
  if (mode === 'start') await record.start();
  if (mode === 'wipe-storage') {
    const { active } = await record.current();
    if (active) await emptyCandidateStorage(management, env.SUPABASE_PROJECT_REF, request);
    process.stdout.write(active ? 'required\n' : 'untouched\n');
  }
  if (mode === 'close') await record.close();
}

if (require.main === module) {
  runStagingDatabase(process.argv[2], process.env).catch(error => {
    console.error('::error::' + error.message);
    process.exitCode = 1;
  });
}

module.exports = { cleanupRecord, emptyCandidateStorage, requireEmptyStorage, runStagingDatabase, stagingTarget };
