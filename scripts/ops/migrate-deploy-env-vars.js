#!/usr/bin/env node
/**
 * migrate-deploy-env-vars.js
 *
 * Purpose:
 *   Move non-sensitive deploy configuration from GitHub Environment *secrets*
 *   to GitHub Environment *variables* for policy-eligible stages (dev, stg).
 *
 * Why:
 *   - Secrets should be reserved for sensitive values (tokens/keys/passwords).
 *   - Non-sensitive identifiers belong in variables declared in
 *     config/ci/deploy-surfaces.json for the selected stage.
 *
 * What it does:
 *   - Resolves the target GitHub Environment and allowed variable policy from
 *     config/ci/deploy-surfaces.json before making any external mutation.
 *   - Rejects unsupported targets and stages whose policy allows zero variables
 *     (such as prod).
 *   - Resolves Supabase project refs by name: <prefix>-<stage>
 *   - Fetches the Supabase legacy anon JWT via the Management API (token
 *     required) and validates its role and project ref before any mutation.
 *   - Builds and validates the entire write plan against the stage policy before
 *     any mutation, writing only policy-allowed current key names:
 *       SUPABASE_PROJECT_REF, NEXT_PUBLIC_SUPABASE_URL,
 *       NEXT_PUBLIC_SUPABASE_ANON_KEY (and DEPLOY_TARGET_ENV when allowed)
 *   - Dry-run by default; pass --apply to execute GitHub writes.
 *   - Optionally deletes legacy env-scoped secrets matching the validated
 *     migrated variable keys (--delete-secrets).
 *
 * Usage:
 *   node scripts/ops/migrate-deploy-env-vars.js --envs dev,stg
 *   node scripts/ops/migrate-deploy-env-vars.js --envs dev,stg --apply
 *   node scripts/ops/migrate-deploy-env-vars.js --envs dev,stg --apply --delete-secrets
 */
/* eslint-disable no-console */
const { spawnSync } = require('child_process');
const { loadEnv } = require('../utils/load-env');
const { listProjects, getApiKeys } = require('./workspace/supabase-api');
const {
  loadDeploySurfaceRegistry,
  compileRegistry,
  getSurfaceById,
  getSurfaceAllowedKeysForStage,
  keyAllowed,
} = require('./ci/deploy-surface-registry');
const {
  buildEnvPolicyMap,
  SECRET_ONLY_IDENTIFIER_KEYS,
} = require('./ci/env-isolation-lint');

function die(msg) {
  console.error(`[migrate-env-vars] ${msg}`);
  process.exit(1);
}

function parseArgs(argv = process.argv.slice(2)) {
  const out = {
    repo: '',
    projectPrefix: '',
    config: '',
    envs: ['dev', 'stg'],
    dryRun: true,
    deleteSecrets: false,
  };
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a) continue;
    if (a === '--repo') out.repo = args[++i] || '';
    else if (a.startsWith('--repo=')) out.repo = a.split('=').slice(1).join('=');
    else if (a === '--project-prefix') out.projectPrefix = args[++i] || '';
    else if (a.startsWith('--project-prefix=')) out.projectPrefix = a.split('=').slice(1).join('=');
    else if (a === '--config') out.config = args[++i] || '';
    else if (a.startsWith('--config=')) out.config = a.split('=').slice(1).join('=');
    else if (a === '--envs') out.envs = String(args[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a.startsWith('--envs=')) out.envs = a.split('=').slice(1).join('=').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--apply') out.dryRun = false;
    else if (a === '--dry-run' || a === '--dry') out.dryRun = true;
    else if (a === '--delete-secrets' || a === '--delete') out.deleteSecrets = true;
  }
  return out;
}

function gh(args, opts = {}) {
  return spawnSync('gh', args, { encoding: 'utf8', ...opts });
}

function ensureGhAuth() {
  const res = gh(['auth', 'status']);
  if (res.status === 0) return;
  throw new Error('gh auth status failed. Login with `gh auth login` (or set GH_TOKEN/GITHUB_TOKEN).');
}

function getRepoSlugFromGitRemote() {
  const res = spawnSync('git', ['config', '--get', 'remote.origin.url'], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error('Unable to read git remote origin URL');
  const url = String(res.stdout || '').trim();
  const m = url.match(/github\.com[:/](.+?)\/(.+?)(\.git)?$/i);
  if (!m) throw new Error(`Unsupported remote URL: ${url}`);
  return `${m[1]}/${m[2]}`;
}

function setEnvVariable(repo, envName, key, value, { dryRun }) {
  const v = String(value == null ? '' : value);
  if (!v.trim()) throw new Error(`Refusing to set empty variable: ${envName}:${key}`);
  if (dryRun) {
    console.log(`[migrate-env-vars] (dry-run) set variable ${envName}:${key}`);
    return;
  }
  const res = gh(['variable', 'set', key, '--repo', repo, '--env', envName], {
    input: v,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (res.status !== 0) {
    throw new Error(`Failed to set variable ${envName}:${key}: ${(res.stderr || '').trim() || res.status}`);
  }
  console.log(`[migrate-env-vars] Set variable ${envName}:${key}`);
}

function deleteEnvSecretViaApi(repo, envName, key, { dryRun }) {
  const ownerRepo = String(repo || '').trim();
  if (!ownerRepo.includes('/')) throw new Error(`Invalid repo slug: ${repo}`);
  const [owner, repoName] = ownerRepo.split('/', 2);
  const path = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/environments/${encodeURIComponent(envName)}/secrets/${encodeURIComponent(key)}`;
  if (dryRun) {
    console.log(`[migrate-env-vars] (dry-run) delete secret ${envName}:${key}`);
    return;
  }
  const res = gh(['api', '-X', 'DELETE', path], { stdio: ['ignore', 'pipe', 'pipe'] });
  if (res.status === 0) {
    console.log(`[migrate-env-vars] Deleted secret ${envName}:${key}`);
    return;
  }
  const err = (res.stderr || res.stdout || '').trim();
  throw new Error(`Failed to delete secret ${envName}:${key}: ${err || res.status}`);
}

function expectedProjectName(projectPrefix, envName) {
  const prefix = String(projectPrefix || '').trim();
  if (!prefix) return '';
  if (envName === 'dev') return `${prefix}-dev`;
  if (envName === 'stg') return `${prefix}-stg`;
  if (envName === 'prod') return `${prefix}-prod`;
  return `${prefix}-${envName}`;
}

function loadCompiledRegistry(configPath = '') {
  const { registry } = loadDeploySurfaceRegistry({ configPath });
  return compileRegistry(registry);
}

function resolveStageTarget(stage, compiled) {
  const stageNorm = String(stage || '').trim().toLowerCase();
  const dbSurface = getSurfaceById(compiled, 'db');
  if (!dbSurface) {
    throw new Error('Deploy surface registry is missing required "db" surface.');
  }
  const supportedStages = Array.isArray(dbSurface?.deploy?.stages)
    ? dbSurface.deploy.stages.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)
    : [];
  if (!stageNorm || !supportedStages.includes(stageNorm)) {
    throw new Error(
      `Unsupported deploy target stage "${stage}": expected one of ${supportedStages.join(', ')}.`,
    );
  }
  const ghEnvName = String(dbSurface?.env?.deploy_env_name_by_stage?.[stageNorm] || '').trim();
  if (!ghEnvName) {
    throw new Error(`Missing GitHub environment mapping for db stage "${stageNorm}".`);
  }
  const { allowedSecrets: dbAllowedSecrets, allowedVars: dbAllowedVars } = getSurfaceAllowedKeysForStage(
    dbSurface,
    stageNorm,
  );
  const envPolicyMap = buildEnvPolicyMap(compiled);
  const envPolicy = envPolicyMap.get(ghEnvName);
  if (!envPolicy) {
    throw new Error(`Environment "${ghEnvName}" for stage "${stageNorm}" is absent from compiled environment policy.`);
  }
  return {
    stage: stageNorm,
    ghEnvName,
    dbAllowedSecrets,
    dbAllowedVars,
    envPolicy,
  };
}

function resolveGitHubEnvironmentName(stage, compiled = loadCompiledRegistry()) {
  return resolveStageTarget(stage, compiled).ghEnvName;
}

function assertWritableStageTarget(target) {
  const dbVarsRaw = Array.isArray(target?.dbAllowedVars?.raw) ? target.dbAllowedVars.raw : [];
  const envVarsRaw = Array.isArray(target?.envPolicy?.allowedVarsRaw) ? target.envPolicy.allowedVarsRaw : [];
  if (dbVarsRaw.length === 0 || envVarsRaw.length === 0) {
    throw new Error(
      `Refusing to write variables to stage "${target.stage}" (environment "${target.ghEnvName}"): ` +
      'stage policy allows zero variables.',
    );
  }
}

function assertValidLegacyAnonJwt(anonKey, expectedProjectRef, contextLabel = '') {
  const label = contextLabel ? ` for ${contextLabel}` : '';
  const ref = String(expectedProjectRef || '').trim();
  if (!ref) {
    throw new Error(`Missing target project ref${label} for legacy anon JWT validation.`);
  }
  const match = typeof anonKey === 'string' && anonKey.match(/^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/);
  if (!match) {
    throw new Error(
      `Invalid NEXT_PUBLIC_SUPABASE_ANON_KEY${label}: expected a 3-segment legacy anon JWT, ` +
      'not a publishable or opaque key.',
    );
  }
  let header;
  let claims;
  try {
    header = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(match[2], 'base64url').toString('utf8'));
  } catch {
    throw new Error(
      `Invalid NEXT_PUBLIC_SUPABASE_ANON_KEY${label}: unable to decode base64url JWT header/payload JSON.`,
    );
  }
  if (!header || typeof header !== 'object' || Array.isArray(header)) {
    throw new Error(`Invalid NEXT_PUBLIC_SUPABASE_ANON_KEY${label}: JWT header must be a JSON object.`);
  }
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
    throw new Error(`Invalid NEXT_PUBLIC_SUPABASE_ANON_KEY${label}: JWT payload must be a JSON object.`);
  }
  if (claims.role !== 'anon') {
    throw new Error(
      `Invalid NEXT_PUBLIC_SUPABASE_ANON_KEY${label}: expected JWT payload role="anon", ` +
      `got ${JSON.stringify(claims.role ?? null)}.`,
    );
  }
  if (claims.ref !== ref) {
    throw new Error(
      `Invalid NEXT_PUBLIC_SUPABASE_ANON_KEY${label}: JWT payload ref=${JSON.stringify(claims.ref ?? null)} ` +
      `does not match target project ref "${ref}".`,
    );
  }
  return claims;
}

function selectLegacyAnonJwt(keys, { stage = '', ghEnvName = '', projectRef = '' } = {}) {
  const label = [stage, projectRef ? `(${projectRef})` : ''].filter(Boolean).join(' ') || ghEnvName || 'target stage';
  const legacyAnon = String(keys?.legacyAnon || '').trim();
  if (!legacyAnon) {
    throw new Error(
      `Unable to fetch legacy anon JWT for ${label}: Supabase Management API returned no legacyAnon key ` +
      '(publishable keys are not accepted for NEXT_PUBLIC_SUPABASE_ANON_KEY).',
    );
  }
  assertValidLegacyAnonJwt(legacyAnon, projectRef, label);
  return legacyAnon;
}

function buildStageVariables({ stage, projectRef, supabaseUrl, anonKey, dbAllowedVars }) {
  assertValidLegacyAnonJwt(anonKey, projectRef, `${stage} (${projectRef})`);
  const variables = [
    { key: 'SUPABASE_PROJECT_REF', value: projectRef },
    { key: 'NEXT_PUBLIC_SUPABASE_URL', value: supabaseUrl },
    { key: 'NEXT_PUBLIC_SUPABASE_ANON_KEY', value: anonKey },
  ];
  if (keyAllowed('DEPLOY_TARGET_ENV', dbAllowedVars)) {
    variables.push({ key: 'DEPLOY_TARGET_ENV', value: stage });
  }
  return variables;
}

function validateMigrationPlan(plan, compiled) {
  if (!Array.isArray(plan) || plan.length === 0) {
    throw new Error('Migration write plan is empty.');
  }
  const seenStages = new Set();
  for (const entry of plan) {
    if (!entry || typeof entry !== 'object') {
      throw new Error('Invalid migration plan entry.');
    }
    const target = resolveStageTarget(entry.stage, compiled);
    assertWritableStageTarget(target);
    if (seenStages.has(target.stage)) {
      throw new Error(`Duplicate stage "${target.stage}" in migration plan.`);
    }
    seenStages.add(target.stage);

    if (String(entry.ghEnvName || '').trim() !== target.ghEnvName) {
      throw new Error(
        `Plan environment mismatch for stage "${target.stage}": expected "${target.ghEnvName}", got "${entry.ghEnvName}".`,
      );
    }

    const variables = Array.isArray(entry.variables) ? entry.variables : [];
    if (variables.length === 0) {
      throw new Error(`Stage "${target.stage}" write plan has zero variables.`);
    }

    const plannedVarKeys = new Set();
    const plannedVarRawValues = new Map();
    for (const item of variables) {
      const key = String(item?.key || '').trim();
      const rawValue = String(item?.value == null ? '' : item.value);
      const value = rawValue.trim();
      if (!key) {
        throw new Error(`Empty variable key in write plan for stage "${target.stage}".`);
      }
      if (!value) {
        throw new Error(`Refusing to set empty variable ${target.ghEnvName}:${key}.`);
      }
      if (plannedVarKeys.has(key)) {
        throw new Error(`Duplicate variable "${key}" in write plan for stage "${target.stage}".`);
      }
      if (SECRET_ONLY_IDENTIFIER_KEYS.includes(key)) {
        throw new Error(
          `Refusing to write secret-only identifier "${key}" as a variable in "${target.ghEnvName}".`,
        );
      }
      if (!keyAllowed(key, target.dbAllowedVars) || !keyAllowed(key, target.envPolicy.allowedVarsCompiled)) {
        throw new Error(
          `Variable "${key}" is not allowed by deploy-surfaces.json for stage "${target.stage}" (environment "${target.ghEnvName}").`,
        );
      }
      if (keyAllowed(key, target.envPolicy.allowedSecretsCompiled)) {
        throw new Error(
          `Refusing to write "${key}" as a variable in "${target.ghEnvName}": key is allowed as a secret.`,
        );
      }
      plannedVarKeys.add(key);
      plannedVarRawValues.set(key, rawValue);
    }

    if (plannedVarRawValues.has('NEXT_PUBLIC_SUPABASE_ANON_KEY')) {
      const targetProjectRef = String(plannedVarRawValues.get('SUPABASE_PROJECT_REF') || '').trim();
      if (!targetProjectRef) {
        throw new Error(
          `Refusing to write NEXT_PUBLIC_SUPABASE_ANON_KEY in "${target.ghEnvName}" without a matching SUPABASE_PROJECT_REF.`,
        );
      }
      assertValidLegacyAnonJwt(
        plannedVarRawValues.get('NEXT_PUBLIC_SUPABASE_ANON_KEY'),
        targetProjectRef,
        `${target.stage} (${target.ghEnvName})`,
      );
    }

    const secretsToDelete = Array.isArray(entry.deleteSecrets) ? entry.deleteSecrets : [];
    for (const secretKeyRaw of secretsToDelete) {
      const secretKey = String(secretKeyRaw || '').trim();
      if (!secretKey) {
        throw new Error(`Empty secret key in delete plan for stage "${target.stage}".`);
      }
      if (keyAllowed(secretKey, target.envPolicy.allowedSecretsCompiled)) {
        throw new Error(
          `Refusing to delete allowed secret "${secretKey}" in environment "${target.ghEnvName}".`,
        );
      }
      if (!plannedVarKeys.has(secretKey)) {
        throw new Error(
          `Refusing to delete secret "${secretKey}" in "${target.ghEnvName}" without a matching planned variable write.`,
        );
      }
    }
  }
  return plan;
}

async function buildMigrationPlan({
  envs,
  projectPrefix,
  projects,
  token,
  compiled,
  deleteSecrets = false,
  getApiKeysFn = getApiKeys,
}) {
  const stageList = (Array.isArray(envs) ? envs : []).map((s) => String(s || '').trim()).filter(Boolean);
  if (!stageList.length) {
    throw new Error('No environments specified (use --envs dev,stg)');
  }

  // Validate every requested stage target and policy eligibility before any API calls or writes.
  const targets = stageList.map((stage) => {
    const target = resolveStageTarget(stage, compiled);
    assertWritableStageTarget(target);
    return target;
  });

  const plan = [];
  for (const target of targets) {
    const expectedName = expectedProjectName(projectPrefix, target.stage);
    if (!expectedName) throw new Error('Unable to determine expected Supabase project name');

    const p = (Array.isArray(projects) ? projects : []).find(
      (proj) => String(proj?.name || '').trim() === expectedName,
    ) || null;
    if (!p) {
      const available = (Array.isArray(projects) ? projects : [])
        .map((proj) => String(proj?.name || '').trim())
        .filter(Boolean)
        .sort();
      throw new Error(
        `Supabase project not found: name='${expectedName}'. Available sample: ${available.slice(0, 10).join(', ')}`,
      );
    }

    const projectRef = String(p.ref || p.project_ref || p.id || '').trim();
    if (!projectRef) throw new Error(`Missing project ref for ${target.stage} (${expectedName})`);

    // objectives:allow SUPABASE_URL Justification: derive canonical Supabase URL from dynamic project ref during GitHub env migration
    const supabaseUrl = `https://${projectRef}.supabase.co`;

    let keys = await getApiKeysFn(projectRef, token, { preferModern: false });
    if (!String(keys?.legacyAnon || '').trim()) {
      // If reveal=false returned unmasked publishable keys while masking legacy keys,
      // retry once with reveal=true so legacyAnon is retrieved before failing.
      const revealed = await getApiKeysFn(projectRef, token, { preferModern: false, reveal: true });
      if (String(revealed?.legacyAnon || '').trim()) {
        keys = revealed;
      }
    }
    const anonKey = selectLegacyAnonJwt(keys, {
      stage: target.stage,
      ghEnvName: target.ghEnvName,
      projectRef,
    });

    const variables = buildStageVariables({
      stage: target.stage,
      projectRef,
      supabaseUrl,
      anonKey,
      dbAllowedVars: target.dbAllowedVars,
    });

    plan.push({
      stage: target.stage,
      ghEnvName: target.ghEnvName,
      variables,
      deleteSecrets: deleteSecrets ? variables.map((item) => item.key) : [],
    });
  }

  return validateMigrationPlan(plan, compiled);
}

function executeMigrationPlan({
  repo,
  plan,
  compiled,
  dryRun = true,
  setEnvVariableFn = setEnvVariable,
  deleteEnvSecretFn = deleteEnvSecretViaApi,
}) {
  validateMigrationPlan(plan, compiled);
  for (const entry of plan) {
    for (const item of entry.variables) {
      setEnvVariableFn(repo, entry.ghEnvName, item.key, item.value, { dryRun });
    }
    for (const secretKey of entry.deleteSecrets) {
      deleteEnvSecretFn(repo, entry.ghEnvName, secretKey, { dryRun });
    }
  }
}

async function main() {
  loadEnv();
  const args = parseArgs();
  ensureGhAuth();

  const repo = String(args.repo || '').trim() || getRepoSlugFromGitRemote();
  const repoName = repo.split('/').pop() || '';
  const projectPrefix = String(args.projectPrefix || '').trim() || repoName;

  const envs = (Array.isArray(args.envs) ? args.envs : []).map((s) => String(s || '').trim()).filter(Boolean);
  if (!envs.length) throw new Error('No environments specified (use --envs dev,stg)');

  const compiled = loadCompiledRegistry(args.config);
  for (const envName of envs) {
    const target = resolveStageTarget(envName, compiled);
    assertWritableStageTarget(target);
  }

  const token = String(process.env.SUPABASE_ACCESS_TOKEN || '').trim();
  const orgId = String(process.env.SUPABASE_ORG_ID || '').trim();
  if (!token) throw new Error('Missing SUPABASE_ACCESS_TOKEN in ENV_FILE');
  if (!orgId) throw new Error('Missing SUPABASE_ORG_ID in ENV_FILE');

  const projects = await listProjects({ token, organizationId: orgId });

  console.log(
    `[migrate-env-vars] Repo=${repo} Prefix=${projectPrefix} Envs=${envs.join(',')} ` +
    `DryRun=${args.dryRun ? '1' : '0'} DeleteSecrets=${args.deleteSecrets ? '1' : '0'}`,
  );

  const plan = await buildMigrationPlan({
    envs,
    projectPrefix,
    projects,
    token,
    compiled,
    deleteSecrets: args.deleteSecrets,
  });

  executeMigrationPlan({
    repo,
    plan,
    compiled,
    dryRun: args.dryRun,
  });

  console.log('[migrate-env-vars] Done.');
}

if (require.main === module) {
  main().catch((err) => die(err && err.message ? err.message : String(err)));
}

module.exports = {
  parseArgs,
  expectedProjectName,
  loadCompiledRegistry,
  resolveStageTarget,
  resolveGitHubEnvironmentName,
  assertWritableStageTarget,
  assertValidLegacyAnonJwt,
  selectLegacyAnonJwt,
  buildStageVariables,
  validateMigrationPlan,
  buildMigrationPlan,
  executeMigrationPlan,
};
