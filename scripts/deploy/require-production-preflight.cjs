'use strict';

const { execFileSync } = require('node:child_process');
const { hostedUrlProblem, validatePublicBuildConfig } = require('../ops/vercel/validate-build.js');
const { EDGE_DB_JWT_REQUIREMENTS, inspectEdgeDbJwtClaims } = require('../ops/workspace/jwt-rest-auth.js');
const { readEnvFile } = require('../utils/env-file.js');

const projectRefPattern = /^[a-z]{20}$/;
const turnstileTestKey = /^[123]x0{10,}[A-F]{2}$/;
const splitList = value => String(value ?? '').split(',').map(entry => entry.trim()).filter(Boolean);

// Settings the operator exports for the web, app and Landing surfaces.
const requiredOrigins = [
  'CONSOLE_BASE_URL', 'CONSOLE_V2_PROD_ORIGIN', 'PORTAL_BASE_URL', 'FIELDOPS_BASE_URL',
  'LANDING_SITE_URL', 'CORS_ALLOW_ORIGIN',
];

// Function secrets in EDGE_SECRET_FILE. The names match the ones deploy.yml writes for DEV and staging.
const edgeOrigins = [
  'EDGE_SUPABASE_URL', 'EDGE_PUBLIC_SUPABASE_URL', 'API_CALLER_GUARDED_EGRESS_PROXY_URL',
  'API_GATEWAY_CORS_ALLOW_ORIGINS', 'CONSOLE_V2_ORIGIN', 'PORTAL_ORIGIN',
  'CONSOLE_WEBHOOK_TESTER_ORIGIN', 'DRIVER_SIGNUP_CORS_ALLOW_ORIGINS', 'LABEL_RENDERER_CORS_ALLOW_ORIGINS',
  'MARKETING_CORS_ALLOW_ORIGINS', 'PUBLIC_TRACKING_CORS_ALLOW_ORIGINS', 'TENANT_SIGNUP_CORS_ALLOW_ORIGINS',
];
const edgeOptionalOrigins = [
  'CONSOLE_V2_ALLOWED_ORIGINS', 'PORTAL_ALLOWED_ORIGINS',
];
const edgeSingleOrigins = new Set([
  'CONSOLE_V2_ORIGIN', 'CONSOLE_WEBHOOK_TESTER_ORIGIN', 'PORTAL_ORIGIN',
]);
const edgeRequired = [
  'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY',
  'API_CALLER_GUARDED_EGRESS_PROXY_PASSWORD', 'API_CALLER_GUARDED_EGRESS_PROXY_USERNAME',
  'EDGE_INTERNAL_CALLER_ROLES', 'MARKETING_IP_HASH_SALT', 'MARKETING_TURNSTILE_SECRET_KEY',
];
const edgeExact = { EDGE_ENVIRONMENT: 'prod', EDGE_REQUIRE_DB_JWT: '1', EDGE_ALLOW_SERVICE_ROLE_FALLBACK: '0' };
const edgeJwtRoles = {
  ...EDGE_DB_JWT_REQUIREMENTS,
  LABEL_RENDERER_GATEWAY_JWT: 'edge_renderer_gateway_role',
  MARKETING_DB_JWT: 'edge_marketing_role',
};
const edgeForbidden = [
  'CI_SIMULATED_PROVIDER_URL', 'EDGE_SMOKE_ALLOW', 'METRICS_ECHO_TEST_ENABLED',
  'PUBLIC_EDGE_LOCAL_QA_ENABLED', 'PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS',
];

/** Lists every problem in the production settings. Messages name the setting and never include its value. */
function productionConfigProblems(env, edge, now = Date.now()) {
  const problems = [];
  const checkOrigins = (name, value) => {
    const entries = splitList(value);
    if (!entries.length) problems.push(`${name} is required`);
    for (const entry of entries) {
      const problem = hostedUrlProblem(entry) ?? (new URL(entry).origin === entry ? null : 'must list exact origins');
      if (problem) {
        problems.push(`${name} ${problem}`);
        break;
      }
    }
  };

  const ref = env.SUPABASE_PROJECT_REF ?? '';
  const otherRefs = splitList(env.NONPROD_SUPABASE_PROJECT_REFS);
  if (!projectRefPattern.test(ref)) problems.push('SUPABASE_PROJECT_REF must be a 20-letter project reference');
  if (new Set(otherRefs).size < 2 || !otherRefs.every(other => projectRefPattern.test(other))) {
    problems.push('NONPROD_SUPABASE_PROJECT_REFS must list the DEV and staging project references');
  }
  if (otherRefs.includes(ref)) problems.push('SUPABASE_PROJECT_REF is a DEV or staging project');

  try {
    validatePublicBuildConfig(env, { hosted: true });
  } catch (error) {
    problems.push(error.message.replace(/\.$/, ''));
  }
  for (const name of requiredOrigins) checkOrigins(name, env[name]);
  if (edge) {
    try {
      validatePublicBuildConfig(edge, {
        hosted: true,
        urlName: 'EDGE_SUPABASE_URL',
        keyName: 'SUPABASE_ANON_KEY',
      });
    } catch (error) {
      problems.push(`Edge ${error.message.replace(/^Invalid public build configuration: /, '').replace(/\.$/, '')}`);
    }
  }
  if (!splitList(env.CORS_ALLOW_ORIGIN).includes(env.CONSOLE_V2_PROD_ORIGIN)) {
    problems.push('CORS_ALLOW_ORIGIN must include CONSOLE_V2_PROD_ORIGIN');
  }
  if (!env.LANDING_TURNSTILE_SITE_KEY?.trim() || turnstileTestKey.test(env.LANDING_TURNSTILE_SITE_KEY.trim())) {
    problems.push('LANDING_TURNSTILE_SITE_KEY must be a real Turnstile site key');
  }

  if (!edge) return [...problems, 'EDGE_SECRET_FILE is missing or unreadable'];
  for (const [name, expected] of Object.entries(edgeExact)) {
    if (edge[name] !== expected) problems.push(`Edge ${name} must be ${expected}`);
  }
  for (const name of edgeOrigins) {
    checkOrigins(`Edge ${name}`, edge[name]);
    if (edgeSingleOrigins.has(name) && String(edge[name] ?? '').includes(',')) {
      problems.push(`Edge ${name} must be a single HTTPS origin`);
    }
  }
  for (const name of edgeOptionalOrigins) {
    if (edge[name] !== undefined && String(edge[name]).trim() !== '') checkOrigins(`Edge ${name}`, edge[name]);
  }
  for (const name of edgeRequired) if (!edge[name]?.trim()) problems.push(`Edge ${name} is required`);
  for (const name of edgeForbidden) if (edge[name] !== undefined) problems.push(`Edge ${name} is test-only and must be absent`);
  if (turnstileTestKey.test(edge.MARKETING_TURNSTILE_SECRET_KEY?.trim() ?? '')) {
    problems.push('Edge MARKETING_TURNSTILE_SECRET_KEY is a Cloudflare test key');
  }
  if (!/^[a-f0-9]{64}$/.test(edge.LABEL_RENDERER_SIGNING_KEY ?? '')) {
    problems.push('Edge LABEL_RENDERER_SIGNING_KEY must be 64 hexadecimal characters');
  }
  for (const [name, expectedRole] of Object.entries(edgeJwtRoles)) {
    const { valid, reason } = inspectEdgeDbJwtClaims({
      name, token: edge[name], expectedRole, expectedIssuer: 'supabase', supabaseUrl: env.NEXT_PUBLIC_SUPABASE_URL,
      nowSec: Math.floor(now / 1000),
    });
    if (!valid) problems.push(`Edge ${name} is not a usable ${expectedRole} token (${reason})`);
  }

  for (const [prefix, settings] of [['', env], ['Edge ', edge]]) {
    for (const [name, value] of Object.entries(settings)) {
      if (settings === env && !/^(CONSOLE_|CORS_|LANDING_|NEXT_PUBLIC_|SUPABASE_URL$)/.test(name)) continue;
      if (otherRefs.some(other => projectRefPattern.test(other) && String(value).includes(other))) {
        problems.push(`${prefix}${name} points to a DEV or staging project`);
      }
    }
  }
  return problems;
}

function requireProductionPreflight({ appRun, repo, tag, sha }, exec = execFileSync) {
  if (!appRun || !/^[a-z\d_.-]+\/[a-z\d_.-]+$/i.test(repo) ||
      !/^v\d+\.\d+\.\d+$/.test(tag) || !/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error('invalid production preflight configuration');
  }

  const [org, name] = repo.split('/');
  // https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow
  const endpoint = `repos/${repo}/actions/workflows/main.yml/runs?head_sha=${sha}&event=workflow_dispatch&per_page=100`;
  const read = path => {
    try {
      return JSON.parse(exec('python', [
        '-I', appRun, '--org', org, '--repo', name, 'gh', 'api', '--paginate', '--slurp', path,
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, windowsHide: true }));
    } catch {
      throw new Error('could not read production preflight runs');
    }
  };
  const pages = read(endpoint);
  if (!Array.isArray(pages) || !pages.every(page => Array.isArray(page?.workflow_runs))) {
    throw new Error('invalid production preflight run inventory');
  }

  let latest;
  for (const { workflow_runs: runs } of pages) {
    for (const run of runs) {
      if (run?.head_branch !== tag || run.head_sha !== sha || run.event !== 'workflow_dispatch') continue;
      if (!Number.isSafeInteger(run.id) || run.id <= 0) throw new Error('invalid production preflight run ID');
      if (!latest || run.id > latest.id) latest = run;
    }
  }
  if (latest?.status !== 'completed' || latest.conclusion !== 'success') {
    throw new Error('latest production preflight for the release tag and SHA must complete successfully');
  }
  // main.yml also runs other operations. Only the job behind the prod environment reviewer is a preflight.
  const jobPages = read(`repos/${repo}/actions/runs/${latest.id}/jobs?per_page=100`);
  if (!Array.isArray(jobPages) || !jobPages.some(page => Array.isArray(page?.jobs)
      && page.jobs.some(job => job?.name === 'production-preflight' && job.conclusion === 'success'))) {
    throw new Error('latest production preflight for the release tag and SHA must pass the prod environment review');
  }
  return latest.id;
}

if (require.main === module && process.argv[2] === 'config') {
  let edge = null;
  try {
    edge = readEnvFile(process.env.EDGE_SECRET_FILE);
  } catch {
    // Reported below without the path or contents.
  }
  const problems = productionConfigProblems(process.env, edge);
  for (const problem of problems) console.error(`production_config=fail ${problem}`);
  if (problems.length) process.exitCode = 1;
  else console.log('production_config=pass');
} else if (require.main === module) {
  const [appRun, repo, tag, sha] = process.argv.slice(2);
  try {
    const id = requireProductionPreflight({ appRun, repo, tag, sha });
    console.log(`production_preflight_run=${id}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { productionConfigProblems, requireProductionPreflight };
