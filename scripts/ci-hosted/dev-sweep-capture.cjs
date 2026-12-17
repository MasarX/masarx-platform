'use strict';

// Read-only design sweep of deployed DEV (#456). It binds to the latest redacted DEV API caller
// proof from the nightly DEV promotion and to the build markers the deployed apps serve.
const { spawnSync } = require('node:child_process');
const { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { journeyAccounts } = require('../deploy/dev-journey-accounts.cjs');
const { isCanonicalSupabaseProjectRef } = require('../ops/workspace/supabase-api.js');
const { getDevWebAlias } = require('../ops/vercel/validate-build.js');
const { readServedSha, ServedBuildError } = require('./dev-journeys.cjs');

const REPOSITORY = 'MasarX/masarx-platform';
const WORKFLOW_REF = REPOSITORY + '/.github/workflows/dev-sweep-capture.yml@refs/heads/main';
// deploy.yml publishes DEV as the nightly promote-dev reusable call.
const PROOF_WORKFLOW = '.github/workflows/nightly.yml';
const PROOF_FILE = 'api-caller-proof-results.json';
const PROOF_ARTIFACT = /^dev-api-caller-proof-results-([1-9]\d*)-([1-9]\d*)$/;
const PROOF_CHECKS = ['controlled_public_probe', 'exact_test_cleanup', 'private_target_denial'];
const MARKERS = {
  'console-v2': (runId, attempt) => `__deploy/dev-build-${runId}-${attempt}.txt`,
  portal: (runId, attempt) => `_next/static/dev-build-${runId}-${attempt}.txt`,
};

const REPORT_SCHEMA = 'masarx.dev-sweep-capture.v1';
const APPS = ['landing', 'console-v2', 'portal'];
const LOCALES = ['en', 'ar'];
const THEMES = ['light', 'dark'];
const VIEWPORTS = { desktop: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } };
const CHECKS = ['axe', 'target-size', 'overflow', 'direction', 'raw-error', 'raw-key', 'uuid'];
const STATES = ['ready', 'loading', 'empty', 'error', 'denied', 'signed-out'];
// axe 4.x tags its WCAG 2.5.8 24px target-size rule wcag22aa.
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const RAW_KEY = /\b[a-z][a-z0-9]*(?:\.[A-Za-z][A-Za-z0-9_]*){2,}\b/g;
const RAW_ERROR = new RegExp([
  String.raw`\b(?:TypeError|ReferenceError|SyntaxError|RangeError|PGRST\d{3}|SQLSTATE|JWT expired|Failed to fetch)\b`,
  String.raw`\b(?:NetworkError|Cannot read properties|is not a function|violates row-level security)\b`,
  String.raw`\b(?:permission denied for|duplicate key value|undefined|NaN)\b`,
  String.raw`\[object Object\]`,
].join('|'), 'g');
const JWT = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/;

class BindingError extends Error {}

function isSweepCaptureWorkflow(env) {
  return env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted'
    && env.GITHUB_REPOSITORY === REPOSITORY && env.GITHUB_REF === 'refs/heads/main'
    && env.GITHUB_WORKFLOW_REF === WORKFLOW_REF
    && ['schedule', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME)
    && /^[a-f0-9]{40}$/.test(env.GITHUB_SHA || '') && /^[1-9]\d*$/.test(env.GITHUB_RUN_ID || '')
    && /^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT || '');
}

function sweepOrigins(env) {
  const consoleV2 = env.CONSOLE_V2_DEV_ORIGIN || '';
  const project = env.CLOUDFLARE_PAGES_PROJECT_LANDING || '';
  if (!/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(consoleV2) || !/^[a-z0-9-]+$/.test(project)) {
    throw new BindingError('Invalid DEV sweep origins');
  }
  return {
    landing: `https://dev.${project}.pages.dev`,
    'console-v2': consoleV2,
    portal: 'https://' + getDevWebAlias('portal', env.DEV_WEB_ORIGINS),
  };
}

// Newest completed nightly run on main that published a proof artifact for its own run id.
async function selectProof(api) {
  const { workflow_runs: runs } = await api('/actions/workflows/nightly.yml/runs?branch=main&status=completed&per_page=20');
  for (const run of Array.isArray(runs) ? runs : []) {
    if (run?.head_branch !== 'main' || run.path !== PROOF_WORKFLOW || !/^[a-f0-9]{40}$/.test(run.head_sha || '')
      || !['schedule', 'workflow_dispatch'].includes(run.event) || !Number.isSafeInteger(run.id)) continue;
    const { artifacts } = await api(`/actions/runs/${run.id}/artifacts?per_page=100`);
    const proofs = (Array.isArray(artifacts) ? artifacts : []).flatMap(artifact => {
      const match = PROOF_ARTIFACT.exec(artifact?.name || '');
      return match && match[1] === String(run.id) && !artifact.expired && artifact.workflow_run?.id === run.id
        && artifact.workflow_run.head_sha === run.head_sha ? [{ artifact, attempt: Number(match[2]) }] : [];
    }).sort((a, b) => b.attempt - a.attempt);
    if (!proofs.length) continue;
    const [{ artifact, attempt }] = proofs;
    return { runId: String(run.id), attempt, sha: run.head_sha, artifactName: artifact.name };
  }
  throw new BindingError('No DEV API caller proof artifact on main');
}

async function requireProofJob(api, proof) {
  for (let page = 1; page <= 5; page += 1) {
    const { jobs } = await api(`/actions/runs/${proof.runId}/attempts/${proof.attempt}/jobs?per_page=100&page=${page}`);
    const list = Array.isArray(jobs) ? jobs : [];
    const job = list.find(entry => /(?:^|\/ )api-caller-proof$/.test(entry?.name || ''));
    if (job) {
      if (job.conclusion !== 'success') break;
      return;
    }
    if (list.length < 100) break;
  }
  throw new BindingError('DEV API caller proof job did not pass');
}

function parseProof(text) {
  let proof;
  try {
    proof = JSON.parse(text);
  } catch {
    throw new BindingError('DEV API caller proof is unreadable');
  }
  if (!Array.isArray(proof?.checks) || !Array.isArray(proof.failedTests)) {
    throw new BindingError('DEV API caller proof is malformed');
  }
  if (proof.failedTests.length) throw new BindingError('DEV API caller proof has failed tests');
  const ids = proof.checks.map(check => check?.id).sort();
  if (ids.join() !== PROOF_CHECKS.join() || proof.checks.some(check => check.status !== 'passed')) {
    throw new BindingError('DEV API caller proof checks did not pass');
  }
  return { checks: ids.length, failedTests: 0 };
}

function downloadProof(proof, dir, env, run = spawnSync) {
  const result = run('gh', ['run', 'download', proof.runId, '--repo', REPOSITORY, '--name', proof.artifactName,
    '--dir', dir], { env: { PATH: env.PATH, HOME: env.HOME, GH_TOKEN: env.GH_TOKEN }, stdio: 'ignore' });
  const file = join(dir, PROOF_FILE);
  if (result.status !== 0 || !existsSync(file)) throw new BindingError('DEV API caller proof artifact is missing');
  return readFileSync(file, 'utf8');
}

// A failed-job rerun keeps the app deploys of an earlier attempt, so accept the newest served attempt.
async function findServedMarkers(origins, proof, request = fetch) {
  const served = {};
  for (const [app, markerAt] of Object.entries(MARKERS)) {
    for (let attempt = proof.attempt; !served[app]; attempt -= 1) {
      try {
        await readServedSha(origins[app], markerAt(proof.runId, attempt), proof.runId, proof.sha, request);
        served[app] = markerAt(proof.runId, attempt);
      } catch (error) {
        if (!(error instanceof ServedBuildError) || error.message !== 'DEV build marker unavailable' || attempt <= 1) {
          throw new BindingError(`DEV ${app} does not serve the proven build`);
        }
      }
    }
  }
  return served;
}

async function recheckServedMarkers(origins, proof, served, request = fetch) {
  for (const [app, marker] of Object.entries(served)) {
    try {
      await readServedSha(origins[app], marker, proof.runId, proof.sha, request);
    } catch {
      throw new BindingError(`DEV ${app} changed build during the sweep`);
    }
  }
}

function redactIds(value) {
  return String(value).replace(UUID, '<uuid>');
}

function scanText(text) {
  const findings = [];
  const uuids = String(text).match(UUID) || [];
  if (uuids.length) findings.push({ check: 'uuid', count: uuids.length, samples: [] });
  const keys = [...new Set((String(text).match(RAW_KEY) || []).filter(key => /[a-z][A-Z]|_/.test(key)))];
  if (keys.length) findings.push({ check: 'raw-key', count: keys.length, samples: keys.slice(0, 3) });
  const errors = [...new Set(String(text).match(RAW_ERROR) || [])];
  if (errors.length) findings.push({ check: 'raw-error', count: errors.length, samples: errors.slice(0, 3) });
  return findings;
}

function axeFindings(violations) {
  return (Array.isArray(violations) ? violations : []).map(({ id, impact, nodes }) => ({
    check: id === 'target-size' ? 'target-size' : 'axe',
    rule: id,
    impact: impact ?? null,
    count: nodes.length,
    samples: nodes.slice(0, 3).map(node => redactIds([].concat(node.target).join(' '))),
  }));
}

function captureId({ app, screen, locale, theme, viewport }) {
  return [app, screen, locale, theme, viewport].join('-');
}

function validateCapture(capture) {
  const keys = ['app', 'screen', 'locale', 'theme', 'viewport', 'path', 'signedIn', 'state', 'screenshot', 'findings'];
  const valid = capture && keys.every(key => Object.hasOwn(capture, key))
    && capture.id === captureId(capture) && /^[a-z0-9-]+$/.test(capture.screen)
    && APPS.includes(capture.app) && LOCALES.includes(capture.locale) && THEMES.includes(capture.theme)
    && Object.hasOwn(VIEWPORTS, capture.viewport) && typeof capture.signedIn === 'boolean'
    && STATES.includes(capture.state) && /^\/[\w./-]*$/.test(capture.path)
    && (capture.screenshot === null || capture.screenshot === `screens/${capture.id}.png`)
    && (capture.error === undefined || /^[a-z-]+$/.test(capture.error))
    && Array.isArray(capture.findings) && capture.findings.every(finding => CHECKS.includes(finding?.check)
      && Number.isInteger(finding.count) && finding.count > 0 && Array.isArray(finding.samples));
  if (!valid) throw new Error('Invalid DEV sweep capture');
  return capture;
}

function buildReport({ captures, gaps, binding, run, generatedAt }) {
  const findings = Object.fromEntries(CHECKS.map(check => [check, 0]));
  for (const { findings: list } of captures) for (const { check, count } of list) findings[check] += count;
  return {
    schema: REPORT_SCHEMA,
    generatedAt,
    run,
    binding,
    matrix: { apps: APPS, locales: LOCALES, themes: THEMES, viewports: VIEWPORTS },
    summary: {
      captures: captures.length,
      errors: captures.filter(capture => capture.error).length,
      gaps: gaps.length,
      findings,
    },
    captures: [...captures].sort((a, b) => a.id.localeCompare(b.id)),
    gaps,
  };
}

// The report is public evidence: refuse it if any credential or session token reached it.
function serializeReport(report, secrets) {
  const text = JSON.stringify(report, null, 2) + '\n';
  if (secrets.some(secret => secret && text.includes(secret)) || JWT.test(text)) {
    throw new Error('DEV sweep report contains a credential');
  }
  return text;
}

function githubApi(env, request = fetch) {
  return async path => {
    const response = await request(`${env.GITHUB_API_URL || 'https://api.github.com'}/repos/${REPOSITORY}${path}`, {
      headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + env.GH_TOKEN },
      redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new BindingError('GitHub run read failed');
    return response.json();
  };
}

async function run(env, setStage = () => {}) {
  if (!isSweepCaptureWorkflow(env) || !env.RUNNER_TEMP || !env.GITHUB_OUTPUT || !env.GITHUB_STEP_SUMMARY
    || !env.GH_TOKEN || !isCanonicalSupabaseProjectRef(env.SUPABASE_PROJECT_REF)) {
    throw new Error('Invalid DEV sweep job context');
  }
  setStage('sweep account setup');
  const accounts = journeyAccounts(env.SUPABASE_PROJECT_REF, env.DEV_SWEEP_JOURNEY_PASSWORDS);
  for (const { password } of Object.values(accounts)) console.log(`::add-mask::${password.replaceAll('%', '%25')}`);
  setStage('origin setup');
  const origins = sweepOrigins(env);

  setStage('proof selection');
  const api = githubApi(env);
  const proof = await selectProof(api);
  await requireProofJob(api, proof);
  const privateDir = mkdtempSync(join(env.RUNNER_TEMP, 'dev-sweep-private-'));
  const output = join(env.RUNNER_TEMP, 'dev-sweep-capture');
  try {
    setStage('proof verification');
    const proofSummary = parseProof(downloadProof(proof, join(privateDir, 'proof'), env));
    setStage('initial build verification');
    const served = await findServedMarkers(origins, proof);

    setStage('browser sweep');
    mkdirSync(join(output, 'screens'), { recursive: true });
    const browserEnv = { ...env };
    delete browserEnv.DEV_SWEEP_JOURNEY_PASSWORDS;
    delete browserEnv.GH_TOKEN;
    const { sweep } = require('./dev-sweep-browser.cjs');
    const { captures, gaps } = await sweep({ origins, accounts, output, env: browserEnv });

    // Keep evidence only if the same proven builds still serve after the browser exits.
    setStage('final build verification');
    await recheckServedMarkers(origins, proof, served);
    setStage('report');
    captures.forEach(validateCapture);
    if (!captures.length) throw new Error('DEV sweep captured nothing');
    const report = buildReport({
      captures, gaps, generatedAt: new Date().toISOString(),
      run: { id: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, sha: env.GITHUB_SHA },
      binding: {
        proofRunId: proof.runId, proofAttempt: proof.attempt, proofArtifact: proof.artifactName, sha: proof.sha,
        proof: proofSummary, servedMarkers: served,
        landing: 'unbound: DEV Landing publishes no served build marker',
      },
    });
    const secrets = Object.values(accounts).flatMap(({ email, password }) => [email, password]).concat(env.GH_TOKEN);
    writeFileSync(join(output, 'report.json'), serializeReport(report, secrets), { mode: 0o644 });
    appendFileSync(env.GITHUB_OUTPUT, 'evidence_ready=true\n');
    const { summary } = report;
    appendFileSync(env.GITHUB_STEP_SUMMARY, `\nDEV sweep bound to nightly run ${proof.runId} attempt ${proof.attempt}`
      + ` (commit \`${proof.sha}\`): ${summary.captures} captures, ${summary.errors} capture errors,`
      + ` ${summary.gaps} unreachable matrix cells. Findings: `
      + CHECKS.map(check => `${check} ${summary.findings[check]}`).join(', ') + '.\n');
    return summary.errors === 0;
  } finally {
    rmSync(privateDir, { recursive: true, force: true });
  }
}

async function main(env) {
  let stage = 'job context';
  try {
    if (!await run(env, value => { stage = value; })) process.exitCode = 1;
  } catch (error) {
    const reason = error instanceof BindingError ? ': ' + error.message : '';
    console.error(`DEV sweep capture failed during ${stage}${reason}.`);
    process.exitCode = 1;
  }
}

if (require.main === module) main(process.env);

module.exports = {
  AXE_TAGS, APPS, CHECKS, LOCALES, THEMES, VIEWPORTS, BindingError,
  axeFindings, buildReport, captureId, downloadProof, findServedMarkers, isSweepCaptureWorkflow, main, parseProof,
  recheckServedMarkers, redactIds, requireProofJob, run, scanText, selectProof, serializeReport, sweepOrigins,
  validateCapture,
};
