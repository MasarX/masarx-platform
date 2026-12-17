#!/usr/bin/env node
'use strict';

/* eslint-disable no-console */

const { spawnSync } = require('child_process');
const {
  loadDeploySurfaceRegistry,
  compileRegistry,
  getSurfaceById,
  getSurfaceAllowedKeysForStage,
  keyAllowed,
} = require('./deploy-surface-registry');
const { buildEnvPolicyMap } = require('./env-isolation-lint');

// Explicit mapping from current stg/dev DB environment variables in
// config/ci/deploy-surfaces.json to repository-level public DB variables.
// Retired keys (SUPABASE_ORG_ID, SUPABASE_REGION, SUPABASE_POOLER_HOST,
// SUPABASE_POOLER_PORT, SUPABASE_PREFER_MANAGEMENT_API_KEYS) are no longer
// allowed in deploy-surfaces.json and are not required.
const SOURCE_TO_TARGET_DB_VARIABLES = Object.freeze([
  Object.freeze({ source: 'SUPABASE_PROJECT_REF', target: 'SUPABASE_PROJECT_ID' }),
  Object.freeze({ source: 'NEXT_PUBLIC_SUPABASE_URL', target: 'SUPABASE_URL' }),
  Object.freeze({ source: 'NEXT_PUBLIC_SUPABASE_ANON_KEY', target: 'SUPABASE_ANON_KEY' }),
]);

const PUBLIC_RELEASE_FAST_DB_VARIABLES = Object.freeze(
  SOURCE_TO_TARGET_DB_VARIABLES.map((entry) => entry.target),
);

const FORBIDDEN_SECRET_VARIABLES = Object.freeze([
  'DATABASE_URL',
  'DATABASE_URL_DIRECT',
  'LOADTEST_DATABASE_URL',
  'SUPABASE_ACCESS_TOKEN',
  'SUPABASE_DB_PASSWORD',
  'SUPABASE_JWT_SECRET',
  'SUPABASE_SECRET_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'WEBHOOK_DB_JWT',
  'API_CALLER_DB_JWT',
  'API_GATEWAY_DB_JWT',
  'LABEL_RENDERER_DB_JWT',
]);

// DELIVERY.md: DEPLOY_TARGET_ENV and SUPABASE_PROJECT_REF must remain scoped to
// GitHub Environments and absent at repository level.
const FORBIDDEN_ENV_SCOPED_REPO_VARIABLES = Object.freeze([
  'DEPLOY_TARGET_ENV',
  'SUPABASE_PROJECT_REF',
]);

function parseArgs(argv = process.argv.slice(2)) {
  const out = {
    repo: '',
    sourceEnv: 'stg',
    apply: false,
    config: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '').trim();
    if (arg === '--repo' && argv[i + 1]) {
      out.repo = String(argv[++i] || '').trim();
    } else if ((arg === '--source-env' || arg === '--environment') && argv[i + 1]) {
      out.sourceEnv = String(argv[++i] || '').trim();
    } else if (arg === '--config' && argv[i + 1]) {
      out.config = String(argv[++i] || '').trim();
    } else if (arg === '--apply') {
      out.apply = true;
    }
  }

  return out;
}

function die(message) {
  console.error(`[release-fast-db-vars] ${message}`);
  process.exit(1);
}

function runGh(args, options = {}) {
  const result = spawnSync('gh', args, {
    encoding: 'utf8',
    ...options,
  });
  if (result.status !== 0) {
    const stderr = String(result.stderr || '').trim();
    const stdout = String(result.stdout || '').trim();
    throw new Error(stderr || stdout || `gh ${args.join(' ')} failed with exit ${result.status}`);
  }
  return String(result.stdout || '');
}

function resolveRepoSlug(explicitRepo = '') {
  if (explicitRepo) return explicitRepo;
  const url = runGh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();
  if (!url) throw new Error('Unable to resolve repository slug with gh repo view.');
  return url;
}

function loadCompiledRegistry(configPath = '') {
  const { registry } = loadDeploySurfaceRegistry({ configPath });
  return compileRegistry(registry);
}

function resolveSourceEnvironmentPolicy(sourceEnv, compiled = loadCompiledRegistry()) {
  const envName = String(sourceEnv || '').trim();
  const dbSurface = getSurfaceById(compiled, 'db');
  if (!dbSurface) {
    throw new Error('Deploy surface registry is missing required "db" surface.');
  }

  const byStage = dbSurface?.env?.deploy_env_name_by_stage || {};
  const matchedEntry = Object.entries(byStage).find(
    ([, mappedEnv]) => String(mappedEnv || '').trim() === envName,
  );
  if (!matchedEntry) {
    const supported = Object.values(byStage).map((v) => String(v || '').trim()).filter(Boolean);
    throw new Error(
      `Unsupported source environment "${envName}" for db surface (expected one of: ${supported.join(', ')}).`,
    );
  }

  const [stage] = matchedEntry;
  const { allowedVars: dbAllowedVars } = getSurfaceAllowedKeysForStage(dbSurface, stage);
  const envPolicy = buildEnvPolicyMap(compiled).get(envName);
  if (!envPolicy) {
    throw new Error(`Source environment "${envName}" is missing from compiled environment policy.`);
  }

  const unsupportedSources = SOURCE_TO_TARGET_DB_VARIABLES
    .map((entry) => entry.source)
    .filter((sourceKey) => !keyAllowed(sourceKey, dbAllowedVars) || !keyAllowed(sourceKey, envPolicy.allowedVarsCompiled));
  if (unsupportedSources.length) {
    throw new Error(
      `Source environment "${envName}" (stage "${stage}") policy does not allow required source variable(s): ` +
      `${unsupportedSources.join(', ')}`,
    );
  }

  return {
    stage,
    sourceEnv: envName,
    dbAllowedVars,
    envPolicy,
  };
}

function readEnvironmentVariables({ repo, sourceEnv }) {
  const raw = runGh([
    'variable',
    'list',
    '--repo',
    repo,
    '--env',
    sourceEnv,
    '--json',
    'name,value',
  ]);
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`Unexpected gh variable list output for environment ${sourceEnv}.`);
  }
  return parsed;
}

function buildDesiredVariables(records) {
  const byName = new Map();
  for (const record of records || []) {
    const name = String(record?.name || '').trim();
    const value = String(record?.value || '').trim();
    if (!name || !value) continue;
    byName.set(name, value);
  }

  const desired = new Map();
  for (const { source, target } of SOURCE_TO_TARGET_DB_VARIABLES) {
    const value = byName.get(source);
    if (value) desired.set(target, value);
  }
  return desired;
}

function validateDesiredVariables(desired) {
  const missing = SOURCE_TO_TARGET_DB_VARIABLES.filter(({ target }) => !desired.has(target));
  if (missing.length) {
    const formatted = missing.map(({ target, source }) => `${target} (from ${source})`);
    throw new Error(`Missing required public DB variable(s) in source environment: ${formatted.join(', ')}`);
  }

  const forbiddenSecrets = FORBIDDEN_SECRET_VARIABLES.filter((name) => desired.has(name));
  if (forbiddenSecrets.length) {
    throw new Error(`Refusing to sync secret-only variable(s) as repository variables: ${forbiddenSecrets.join(', ')}`);
  }

  const forbiddenEnvScoped = FORBIDDEN_ENV_SCOPED_REPO_VARIABLES.filter((name) => desired.has(name));
  if (forbiddenEnvScoped.length) {
    throw new Error(
      `Refusing to sync environment-scoped variable(s) to repository level: ${forbiddenEnvScoped.join(', ')}`,
    );
  }
}

function syncVariables({ repo, desired, apply }) {
  const names = Array.from(desired.keys()).sort();
  if (!apply) {
    console.log(`[release-fast-db-vars] Dry run: would sync ${names.length} repo variable(s): ${names.join(', ')}`);
    return;
  }

  for (const name of names) {
    runGh(['variable', 'set', name, '--repo', repo, '--body', desired.get(name)]);
    console.log(`[release-fast-db-vars] Synced ${name}`);
  }
  console.log(`[release-fast-db-vars] Synced ${names.length} repo variable(s).`);
}

function runSync({
  argv = [],
  compiled = null,
  resolveRepoSlugFn = resolveRepoSlug,
  readEnvironmentVariablesFn = readEnvironmentVariables,
  syncVariablesFn = syncVariables,
} = {}) {
  const args = parseArgs(argv);
  const compiledRegistry = compiled || loadCompiledRegistry(args.config);
  const sourcePolicy = resolveSourceEnvironmentPolicy(args.sourceEnv, compiledRegistry);
  const repo = resolveRepoSlugFn(args.repo);
  const records = readEnvironmentVariablesFn({ repo, sourceEnv: sourcePolicy.sourceEnv });
  const desired = buildDesiredVariables(records);
  validateDesiredVariables(desired);
  syncVariablesFn({ repo, desired, apply: args.apply });
  return { args, sourcePolicy, repo, desired };
}

function main() {
  runSync({ argv: process.argv.slice(2) });
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    die(error && error.message ? error.message : String(error));
  }
}

module.exports = {
  SOURCE_TO_TARGET_DB_VARIABLES,
  PUBLIC_RELEASE_FAST_DB_VARIABLES,
  FORBIDDEN_SECRET_VARIABLES,
  FORBIDDEN_ENV_SCOPED_REPO_VARIABLES,
  parseArgs,
  loadCompiledRegistry,
  resolveSourceEnvironmentPolicy,
  buildDesiredVariables,
  validateDesiredVariables,
  syncVariables,
  runSync,
};
