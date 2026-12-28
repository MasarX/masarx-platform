const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { readEgressMode } = require('./guarded-egress.cjs');
const { retry } = require('../ci-hosted/process.cjs');
const { buildSupabaseProjectUrl } = require('../ops/workspace/preview-project');
const { createEdgeDbJwt } = require('../ops/workspace/edge-db-jwt');
const { getSupabaseMgmtUrl } = require('../ops/workspace/supabase-api');
const { primarySessionPoolerHost, sessionPoolerUrl } = require('../utils/supabase-pooler');

const TRANSIENT_NETWORK_CODES = new Set([
  'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ETIMEDOUT',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

class TransientProofReadError extends Error {}

function isPublishedDevCandidate(env) {
  const publication = /^([a-f0-9]{40}):([1-9][0-9]*)$/.exec(env.API_CALLER_PUBLICATION || '');
  const expectedSha = env.EXPECTED_SHA || env.GITHUB_SHA || '';
  return env.GITHUB_ACTIONS === 'true'
    && env.DEPLOY_ENV === 'dev'
    && env.GITHUB_REF === 'refs/heads/main'
    && /^[a-f0-9]{40}$/.test(expectedSha)
    && /^[1-9][0-9]*$/.test(env.GITHUB_RUN_ATTEMPT || '')
    && publication?.[1] === expectedSha
    // A failed-job rerun keeps successful dependencies from an earlier attempt of this run.
    && BigInt(publication[2]) <= BigInt(env.GITHUB_RUN_ATTEMPT);
}

function readDeployedMode(listed) {
  const devDigest = createHash('sha256').update('dev').digest('hex');
  const environment = Array.isArray(listed) && listed.find(entry => entry?.name === 'EDGE_ENVIRONMENT');
  if (environment?.value !== devDigest) return null;
  const mode = readEgressMode(listed, 'dev');
  return mode === 'proxy' ? 'guarded_proxy' : mode;
}

function readEvidence(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    // Missing or partial evidence must never reveal raw file contents.
    return null;
  }
}

const PROOF_FAILURE_STAGES = [
  'fixture_transaction', 'fixture_template', 'fixture_workflow_start',
  'insert_error', 'insert_accepted', 'fixture_rollback', 'fixture_commit', 'fixture_policy',
  'queue_row_verification', 'probe_response', 'probe_row_verification', 'cleanup_delete', 'cleanup_verify',
];
const PROOF_DATABASE_CODE_TOKENS = ['outbound_url_invalid'];
const PROOF_WORKFLOW_CODE_TOKENS = ['workflow_run_missing', 'workflow_steps_missing'];

function projectFailureReason(reason) {
  const stage = PROOF_FAILURE_STAGES.includes(reason?.stage) ? reason.stage : 'other';
  if (stage === 'fixture_workflow_start' && reason.sqlstate === undefined
    && PROOF_WORKFLOW_CODE_TOKENS.includes(reason.code_token)) {
    return { stage, code_token: reason.code_token };
  }
  if (stage === 'other' || typeof reason?.sqlstate !== 'string' || !/^[A-Z0-9]{5}$/.test(reason.sqlstate)) {
    return { stage };
  }
  return {
    stage,
    sqlstate: reason.sqlstate,
    // Only source-defined constants matching the lowercase code-token contract may be published.
    code_token: PROOF_DATABASE_CODE_TOKENS.includes(reason.code_token) ? reason.code_token : 'other',
  };
}

function summarizeProof(receipt, jestReport) {
  const receiptChecks = Array.isArray(receipt?.checks) ? receipt.checks : [];
  const checks = receiptChecks
    .filter(check => ['private_target_denial', 'controlled_public_probe', 'exact_test_cleanup'].includes(check?.id)
      && ['passed', 'failed', 'not_run'].includes(check.status))
    .map(({ id, status, failure_reason }) => status === 'failed'
      ? { id, status, failure_reason: projectFailureReason(failure_reason) }
      : { id, status });
  const suites = Array.isArray(jestReport?.testResults) ? jestReport.testResults : [];
  const failedTests = suites
    .flatMap(suite => Array.isArray(suite?.assertionResults) ? suite.assertionResults : [])
    // The selected suite builds its titles from source literals and synthetic fixture labels.
    .filter(test => test?.status === 'failed' && typeof test.fullName === 'string'
      && test.fullName.length > 0 && !/[^a-z0-9 ,_-]/i.test(test.fullName))
    .map(test => test.fullName);
  return { checks, failedTests };
}

function printProofFailure(summary, log = console.error) {
  for (const { id, status, failure_reason } of summary.checks) {
    const reason = failure_reason
      ? ' (' + [failure_reason.stage, failure_reason.sqlstate, failure_reason.code_token].filter(Boolean).join(', ') + ')'
      : '';
    log('Check ' + id + ': ' + status + reason);
  }
  for (const title of summary.failedTests) log('Failed test: ' + title);
}

async function run(env, request = fetch, runTests = spawnSync, wait) {
  const projectRef = env.SUPABASE_PROJECT_REF;
  if (!isPublishedDevCandidate(env) || !/^[a-z]{20}$/.test(projectRef || '') || env.SUPABASE_MGMT_URL
    || !env.SUPABASE_ACCESS_TOKEN || !env.SUPABASE_DB_PASSWORD || !env.SUPABASE_JWT_SECRET || !env.RUNNER_TEMP) {
    throw new Error('Invalid DEV API proof binding or credentials');
  }

  const management = getSupabaseMgmtUrl() + '/v1/projects/' + projectRef;
  function read(path, failure) {
    return retry('DEV API proof read', async attempt => {
      const signal = AbortSignal.timeout(15_000);
      let transient;
      try {
        const response = await request(management + path, {
          cache: 'no-store',
          headers: { authorization: 'Bearer ' + env.SUPABASE_ACCESS_TOKEN },
          redirect: 'error',
          signal,
        });
        if (response.ok) return await response.json();
        void response.body?.cancel().catch(() => {});
        const { status } = response;
        transient = status === 408 || status === 429 || (status >= 500 && status < 600);
      } catch (error) {
        transient = signal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError'
          || TRANSIENT_NETWORK_CODES.has(error?.cause?.code ?? error?.code);
      }
      // Report only proof-authored messages in the public run.
      if (transient) throw new TransientProofReadError(`${failure} after ${attempt} attempts`);
      throw new Error(failure);
    }, wait, { attempts: 3, retryable: error => error instanceof TransientProofReadError, quiet: true });
  }

  const unreadable = 'DEV API proof could not read the live API caller SHA';
  const deployed = await read('/functions/api-caller', unreadable);
  const entrypoint = deployed?.slug === 'api-caller' && deployed.status === 'ACTIVE'
    && typeof deployed.entrypoint_path === 'string'
    && /(?:^|\/)index-([a-f0-9]{40})\.ts$/.exec(deployed.entrypoint_path);
  if (!entrypoint) throw new Error(unreadable);
  const [, liveSha] = entrypoint;
  const publicationSha = env.API_CALLER_PUBLICATION.split(':')[0];
  if (liveSha !== publicationSha) {
    throw new Error(`DEV API proof SHA mismatch (publication ${publicationSha}, live ${liveSha})`);
  }

  const egressMode = readDeployedMode(await read('/secrets', 'DEV API proof could not read the deployed egress mode'));
  if (!egressMode) throw new Error('Deployed DEV egress mode is absent or invalid');
  if (egressMode !== 'dev_direct') throw new Error('DEV API proof requires the approved direct egress lane');

  const poolerHost = primarySessionPoolerHost(await read('/config/database/pooler', 'DEV API proof could not read the database pooler'));
  if (!poolerHost) throw new Error('DEV API proof database pooler is absent or invalid');
  const databaseUrl = sessionPoolerUrl(poolerHost, projectRef, env.SUPABASE_DB_PASSWORD);
  const invokeToken = createEdgeDbJwt({ secret: env.SUPABASE_JWT_SECRET, role: 'edge_api_caller_role', ttlSec: 300 });
  const receiptPath = join(env.RUNNER_TEMP, 'api-caller-egress-receipt.json');
  const rawResultsPath = join(env.RUNNER_TEMP, 'api-caller-jest-raw.json');
  const resultsPath = join(env.RUNNER_TEMP, 'api-caller-proof-results.json');
  const result = runTests('npm', ['run', 'test:integration', '--', '--runTestsByPath',
    'tests/integration/edge/api-caller-e2e.test.js', '--reporters=default', '--json', '--outputFile=' + rawResultsPath], {
    // Assertion diffs may contain outbound response data. Publish only projected evidence.
    stdio: 'ignore',
    env: {
      ...env,
      DATABASE_URL: databaseUrl,
      SUPABASE_URL: buildSupabaseProjectUrl(projectRef),
      EDGE_TASK_TOKEN: invokeToken,
      RUN_EDGE_E2E: 'true',
      API_CALLER_GUARDED_EGRESS_PROOF_LANE: 'dev',
      API_CALLER_GUARDED_EGRESS_PROOF_SHA: env.EXPECTED_SHA || env.GITHUB_SHA,
      API_CALLER_DEPLOYED_EGRESS_ACTIVE_SHA: liveSha,
      API_CALLER_DEPLOYED_EGRESS_MODE: egressMode,
      API_CALLER_DEPLOYED_EGRESS_PROOF_RECEIPT_PATH: receiptPath,
    },
  });
  const summary = summarizeProof(readEvidence(receiptPath), readEvidence(rawResultsPath));
  if (result.status !== 0) printProofFailure(summary);
  try {
    rmSync(receiptPath, { force: true });
    rmSync(rawResultsPath, { force: true });
    writeFileSync(resultsPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  } catch {
    throw new Error('DEV API proof results could not be saved');
  }
  if (result.status !== 0) throw new Error('Deployed DEV API caller proof failed');
}

if (require.main === module) {
  run(process.env).catch(error => {
    console.error('::error::' + error.message);
    process.exitCode = 1;
  });
}

module.exports = { isPublishedDevCandidate, readDeployedMode, projectFailureReason, run, summarizeProof, printProofFailure };
