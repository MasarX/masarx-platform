const fs = require('node:fs');
const { isIP } = require('node:net');
const path = require('node:path');

function readJwt(key) {
  const parts = String(key ?? '').split('.');
  if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) return null;
  try {
    const [header, payload] = parts.slice(0, 2).map(part => JSON.parse(Buffer.from(part, 'base64url')));
    return typeof header?.alg === 'string' && header.alg && payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

function validatePublicKey(key = '', name = 'NEXT_PUBLIC_SUPABASE_ANON_KEY') {
  if (/^sb_publishable_.+$/.test(key) || readJwt(key)?.role === 'anon') return;
  throw new Error(`${name} must be an anon JWT or sb_publishable_ key`);
}

// Staging and production builds. Everything else (local, CI, DEV) may use loopback and synthetic values.
function isHostedRelease(env = process.env) {
  return ['stg', 'prod'].includes(env.DEPLOY_ENV?.trim()) || env.VERCEL_ENV === 'production'
    || ['stg', 'production'].includes(env.FIELDOPS_BUILD_PROFILE?.trim());
}

/** Says why a value cannot be a hosted address, or null. Never includes the value. */
function hostedUrlProblem(value) {
  if (!String(value ?? '').trim()) return 'is required';
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    return 'must be an absolute HTTPS URL';
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    return 'must be an absolute HTTPS URL without credentials';
  }
  const host = url.hostname.replace(/^\[|\]$|\.$/g, '');
  if (isIP(host) || !host.includes('.') || /(^|\.)(localhost|local|internal|invalid|test|example)$/.test(host)
      || /^example\.|(^|\.)example\.(com|net|org)$/.test(host)) {
    return 'must not use a local or placeholder host';
  }
  return null;
}

/**
 * Checks the public Supabase settings that a build copies into browser or app code, and any other public URLs.
 * A secret key is refused in every environment. Hosted releases also need real, matching values.
 */
function validatePublicBuildConfig(env, {
  urlName = 'NEXT_PUBLIC_SUPABASE_URL', keyName = 'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  hosted = isHostedRelease(env), required = hosted, keyRequired = required, optionalUrls = [],
} = {}) {
  const problems = [];
  const url = env[urlName]?.trim();
  const key = env[keyName]?.trim();
  const claims = readJwt(key);
  if (key?.startsWith('sb_secret_') || (claims?.role && claims.role !== 'anon')) {
    problems.push(`${keyName} must not hold a secret or privileged key`);
  } else if (keyRequired && !key) {
    problems.push(`${keyName} is required`);
  } else if (hosted && key) {
    try {
      validatePublicKey(key, keyName);
    } catch (error) {
      problems.push(error.message);
    }
  }
  if (required && !url) problems.push(`${urlName} is required`);
  if (hosted && url) {
    const problem = hostedUrlProblem(url);
    if (problem) problems.push(`${urlName} ${problem}`);
    // Managed projects carry their reference in the host, so a value from another environment is detectable.
    const ref = problem ? null : /^([a-z]{20})\.supabase\.co$/.exec(new URL(url).hostname)?.[1];
    if (ref && claims?.ref && claims.ref !== ref) problems.push(`${keyName} belongs to a different project than ${urlName}`);
    if (ref && env.SUPABASE_PROJECT_REF && env.SUPABASE_PROJECT_REF !== ref) {
      problems.push(`${urlName} does not match SUPABASE_PROJECT_REF`);
    }
  }
  if (hosted) {
    for (const name of optionalUrls) {
      const problem = env[name]?.trim() ? hostedUrlProblem(env[name]) : null;
      if (problem) problems.push(`${name} ${problem}`);
    }
  }
  if (problems.length) throw new Error(`Invalid public build configuration: ${problems.join('; ')}.`);
}

function verifyPrebuilt(root = process.cwd()) {
  root = path.resolve(root);
  const functions = path.join(root, '.vercel/output/functions');
  if (!fs.existsSync(functions)) throw new Error('Prebuilt functions directory is missing');
  const configs = [];
  const visited = new Set();
  function walk(directory) {
    const real = fs.realpathSync(directory);
    if (visited.has(real)) return;
    visited.add(real);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(directory, entry.name);
      if (entry.name.endsWith('.func')) configs.push(path.join(file, '.vc-config.json'));
      else if (entry.isDirectory() || (entry.isSymbolicLink() && fs.statSync(file).isDirectory())) walk(file);
    }
  }
  walk(functions);
  if (!configs.length) throw new Error('No prebuilt function configs found');
  const sources = new Set();
  for (const file of configs) {
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const source of Object.values(config.filePathMap || {})) sources.add(source);
  }
  if (!sources.size) throw new Error('No prebuilt file maps found');
  const missing = [];
  for (const source of sources) {
    if (typeof source !== 'string' || !source) throw new Error('Invalid prebuilt file-map source');
    const file = path.join(root, source);
    const relative = path.relative(root, file);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Prebuilt file map escapes the deployment root');
    if (!fs.existsSync(file)) {
      missing.push(source);
      if (missing.length === 5) break;
    }
  }
  if (missing.length) throw new Error('Missing prebuilt files (first 5):\n' + missing.join('\n'));
  return { functions: configs.length, files: sources.size };
}

const requestOptions = () => ({ redirect: 'error', signal: AbortSignal.timeout(20_000) });

function devAliasApi(surface, alias, { VERCEL_ORG_ID, VERCEL_PROJECT_ID, VERCEL_TOKEN }, request) {
  if (!['console', 'portal'].includes(surface) || !alias?.startsWith(`${surface}-dev.`) ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(alias) || !VERCEL_ORG_ID || !VERCEL_PROJECT_ID || !VERCEL_TOKEN) {
    throw new Error('Invalid DEV web alias configuration');
  }
  async function vercel(endpoint, operation, body, allowMissing = false) {
    const url = new URL(endpoint, 'https://api.vercel.com');
    url.searchParams.set('teamId', VERCEL_ORG_ID);
    try {
      const response = await request(url, {
        ...requestOptions(),
        headers: { authorization: `Bearer ${VERCEL_TOKEN}`, 'content-type': 'application/json' },
        method: body ? 'POST' : 'GET',
        body: JSON.stringify(body),
      });
      if (response.ok) return await response.json();
      if (allowMissing && response.status === 404) return null;
    } catch {
      // Provider errors can contain private domain and deployment details.
    }
    throw new Error(`DEV web ${operation} failed`);
  }

  async function verifyDomain() {
    const domain = await vercel(`/v9/projects/${encodeURIComponent(VERCEL_PROJECT_ID)}/domains/${alias}`, 'domain lookup');
    if (domain.name !== alias || domain.projectId !== VERCEL_PROJECT_ID || !domain.verified || domain.redirect) {
      throw new Error('DEV web domain binding failed');
    }
  }

  async function currentAlias() {
    const current = await vercel(`/v4/aliases/${alias}`, 'current alias lookup', undefined, true);
    if (current && (current.alias !== alias || current.projectId !== VERCEL_PROJECT_ID)) {
      throw new Error('DEV web current alias binding failed');
    }
    return current;
  }

  const getDeployment = id => vercel(`/v13/deployments/${encodeURIComponent(id)}`, 'deployment lookup');
  const assignAlias = id => vercel(`/v2/deployments/${encodeURIComponent(id)}/aliases`, 'alias assignment', { alias });
  return { assignAlias, currentAlias, getDeployment, verifyDomain };
}

async function restoreDevAlias(surface, { origin, previous, candidate }, env, request = fetch) {
  const alias = new URL(origin).hostname;
  const { assignAlias, currentAlias, getDeployment, verifyDomain } = devAliasApi(surface, alias, env, request);
  await verifyDomain();
  const current = (await currentAlias())?.deploymentId ?? null;
  if (current === previous) return 'unchanged';
  if (current !== candidate) throw new Error('Active DEV web alias moved');
  if (!previous) throw new Error('No previous DEV web deployment to restore');
  const deployment = await getDeployment(previous);
  if (deployment.id !== previous || deployment.projectId !== env.VERCEL_PROJECT_ID ||
      deployment.readyState !== 'READY' || (deployment.target != null && deployment.target !== 'preview')) {
    throw new Error('Previous DEV web deployment binding failed');
  }
  await assignAlias(previous);
  if ((await currentAlias())?.deploymentId !== previous) throw new Error('Could not confirm the restored DEV web alias');
  return 'restored';
}

function getDevWebAlias(surface, origins = '') {
  const aliases = new Set(origins.split(',').map(origin =>
    origin.trim().match(/^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/)?.[1],
  ).filter(host => host?.startsWith(`${surface}-dev.`)));
  if (aliases.size !== 1) throw new Error('Invalid DEV web alias configuration');
  return [...aliases][0];
}

async function assignAndVerifyDevAlias(surface, deploymentUrl, marker, env, request = fetch, record = () => {}) {
  const { DEV_WEB_ORIGINS, VERCEL_PROJECT_ID, GITHUB_API_URL, GITHUB_REPOSITORY, GH_TOKEN } = env;
  const GITHUB_SHA = env.CI_EXPECTED_SHA || env.GITHUB_SHA;
  const shaPattern = /^[a-f0-9]{40}$/;
  const alias = getDevWebAlias(surface, DEV_WEB_ORIGINS);
  if (!shaPattern.test(GITHUB_SHA) ||
      !GITHUB_API_URL || !GITHUB_REPOSITORY || !GH_TOKEN ||
      !/^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(deploymentUrl) ||
      !/^_next\/static\/dev-build-\d+-\d+\.txt$/.test(marker)) {
    throw new Error('Invalid DEV web alias configuration');
  }
  const { assignAlias, currentAlias, getDeployment, verifyDomain } = devAliasApi(surface, alias, env, request);

  async function github(endpoint) {
    try {
      const response = await request(new URL(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}${endpoint}`), {
        ...requestOptions(),
        headers: { authorization: `Bearer ${GH_TOKEN}`, accept: 'application/vnd.github+json' },
      });
      if (response.ok) return await response.json();
    } catch {
      // A failed lookup must not allow an alias write.
    }
    throw new Error('Could not verify DEV web deployment commit order');
  }

  await verifyDomain();
  const host = new URL(deploymentUrl).hostname;
  const deployment = await getDeployment(host);
  if (deployment.url !== host || deployment.projectId !== VERCEL_PROJECT_ID ||
      deployment.readyState !== 'READY' || (deployment.target != null && deployment.target !== 'preview') ||
      !deployment.id || deployment.meta?.devCommitSha !== GITHUB_SHA) {
    throw new Error('DEV web deployment binding failed');
  }

  // The workflow serializes deployments for this alias. Its binding includes assignments whose probe failed.
  const current = await currentAlias();
  const meta = current?.deployment?.meta;
  const deployedSha = meta?.devCommitSha ?? meta?.githubCommitSha ?? meta?.gitCommitSha;
  if (!shaPattern.test(deployedSha)) {
    // A new or legacy alias without commit metadata can be claimed only by the main tip.
    const tip = (await github('/git/ref/heads/main'))?.object?.sha;
    if (!shaPattern.test(tip)) throw new Error('Could not verify DEV web deployment commit order');
    if (GITHUB_SHA !== tip) {
      console.log('Skipped stable DEV alias assignment: current deployment has no commit metadata and this run is behind main');
      return false;
    }
  } else if (deployedSha !== GITHUB_SHA) {
    const comparison = await github(`/compare/${deployedSha}...${GITHUB_SHA}`);
    if (comparison?.status === 'behind') {
      console.log('Skipped stable DEV alias assignment: a newer commit is already deployed');
      return false;
    }
    if (comparison?.status !== 'ahead') throw new Error('Could not verify DEV web deployment commit order');
  }

  record({ origin: `https://${alias}`, previous: current?.deploymentId ?? null, candidate: deployment.id }, current);
  await assignAlias(deployment.id);

  const markerUrl = new URL(`/${marker}`, `https://${alias}`);
  const deadline = performance.now() + 120_000;
  for (let attempt = 1; performance.now() < deadline; attempt++) {
    let status = 'none';
    let matches = false;
    try {
      const response = await request(markerUrl, {
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(Math.min(5_000, Math.ceil(deadline - performance.now()))),
      });
      status = response.status;
      if (status === 200) matches = await response.text() === `${GITHUB_SHA}\n`;
      else void response.body?.cancel().catch(() => {});
    } catch {
      // Request errors can contain the private address.
    }
    console.log(`DEV web alias probe attempt=${attempt} status=${status}`);
    if (matches && performance.now() < deadline) return true;
    const remaining = deadline - performance.now();
    if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(5_000, remaining)));
  }
  throw new Error('DEV web alias did not serve the new build within 120 seconds');
}

async function main() {
  try {
    if (process.argv[2] === 'public-key') validatePublicKey(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
    else if (process.argv[2] === 'prebuilt') {
      const result = verifyPrebuilt();
      console.log(`Verified ${result.files} mapped files across ${result.functions} prebuilt functions`);
    } else if (process.argv[2] === 'dev-alias') {
      const { recordPublication } = require('../../deploy/dev-health.cjs');
      const surface = process.argv[3];
      if (await assignAndVerifyDevAlias(...process.argv.slice(3, 6), process.env, fetch, (publication, current) => {
        if (current && !publication.previous) throw new Error('Could not identify the previous DEV web deployment');
        recordPublication(surface, publication, process.env.VERCEL_TOKEN);
      })) {
        if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'served_build_marker=' + process.argv[5] + '\n');
        console.log('Verified stable DEV alias serves the new build');
      }
    } else throw new Error('Usage: validate-build.js public-key|prebuilt|dev-alias <surface> <deployment-url> <build-marker>');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {
  hostedUrlProblem, isHostedRelease, readJwt, validatePublicBuildConfig, validatePublicKey, verifyPrebuilt,
  assignAndVerifyDevAlias, restoreDevAlias, getDevWebAlias,
};
if (require.main === module) main();
