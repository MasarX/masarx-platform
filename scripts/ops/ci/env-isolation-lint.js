#!/usr/bin/env node
/**
 * env-isolation-lint.js
 *
 * Enforces deploy isolation by asserting each GitHub Environment only contains
 * secrets/vars that are allowed for its surface or utility role
 * (SSOT: config/ci/deploy-surfaces.json).
 *
 * Notes:
 * - Only key names are inspected (GitHub does not allow reading secret values).
 * - Dedicated approval-only environments must contain zero secrets/vars.
 * - Production environments require at least one required reviewer.
 * - Any temporary drift allowance must carry an explicit owner and non-expired
 *   YYYY-MM-DD UTC expires_on date.
 *
 * Modes:
 * - warn: print violations, exit 0
 * - enforce: print violations, exit 1
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  loadDeploySurfaceRegistry,
  compileRegistry,
  listSurfaceIds,
  getSurfaceById,
  getSurfaceAllowedKeysForStage,
  keyAllowed,
  compileKeyPatterns,
} = require('./deploy-surface-registry');

const LEGACY_ENV_ALIAS_PATTERN = /(?:-(?:staging|production)$)|(?:^(?:staging|production)-approval(?:$|-))/i;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const SECRET_ONLY_IDENTIFIER_KEYS = Object.freeze([
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID',
  'VERCEL_ORG_ID',
  'VERCEL_PROJECT_ID_CONSOLE',
  'VERCEL_PROJECT_ID_PORTAL',
]);
const repoRoot = path.resolve(__dirname, '..', '..', '..');

function fail(msg) {
  throw new Error(`[env-isolation-lint] ${msg}`);
}

function die(msg) {
  const text = String(msg || '');
  console.error(text.startsWith('[env-isolation-lint]') ? text : `[env-isolation-lint] ${text}`);
  process.exit(1);
}

function normalizeMode(input) {
  const raw = String(input || '').trim().toLowerCase();
  if (!raw) return 'warn';
  if (raw === 'enforce' || raw === 'error' || raw === 'fail') return 'enforce';
  if (raw === 'warn' || raw === 'warning') return 'warn';
  if (raw === 'off' || raw === 'skip' || raw === 'disabled') return 'off';
  fail(`Invalid --mode: ${raw} (expected warn|enforce|off)`);
}

function parseArgs(argv) {
  const out = { repo: '', config: '', mode: '', env: '', 'env-policy': '' };
  const args = Array.isArray(argv) ? argv.slice() : process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] || '').trim();
    if (!a) continue;
    if (a === '--repo') out.repo = String(args[++i] || '').trim();
    else if (a.startsWith('--repo=')) out.repo = a.split('=').slice(1).join('=').trim();
    else if (a === '--config') out.config = String(args[++i] || '').trim();
    else if (a.startsWith('--config=')) out.config = a.split('=').slice(1).join('=').trim();
    else if (a === '--mode') out.mode = String(args[++i] || '').trim();
    else if (a.startsWith('--mode=')) out.mode = a.split('=').slice(1).join('=').trim();
    else if (a === '--env') out.env = String(args[++i] || '').trim();
    else if (a.startsWith('--env=')) out.env = a.split('=').slice(1).join('=').trim();
    else if (a === '--env-policy') out['env-policy'] = String(args[++i] || '').trim();
    else if (a.startsWith('--env-policy=')) out['env-policy'] = a.split('=').slice(1).join('=').trim();
  }
  return out;
}

function normalizeList(values) {
  return (Array.isArray(values) ? values : [])
    .map((value) => String(value || '').trim())
    .filter(Boolean);
}

function normalizeKeyArrayField(value, { context }) {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    fail(`Invalid key list at ${context} (expected array of strings).`);
  }
  const out = [];
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string' || !value[i].trim()) {
      fail(`Invalid key entry at ${context}[${i}] (expected non-empty string).`);
    }
    out.push(value[i].trim());
  }
  return out;
}

function resolveUtcDateString(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) {
    fail(`Invalid reference clock for drift policy expiry validation: ${String(now)}`);
  }
  return date.toISOString().slice(0, 10);
}

function parseStrictIsoDate(raw, { context }) {
  if (typeof raw !== 'string') {
    fail(`Missing or invalid expires_on at ${context} (expected YYYY-MM-DD string).`);
  }
  const value = raw.trim();
  const match = ISO_DATE_PATTERN.exec(value);
  if (!match) {
    fail(`Invalid expires_on "${value}" at ${context} (expected YYYY-MM-DD).`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() + 1 !== month
    || parsed.getUTCDate() !== day
  ) {
    fail(`Invalid calendar date expires_on "${value}" at ${context}.`);
  }
  return value;
}

function validateAllowanceMetadata(entry, { context, now = new Date() }) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    fail(`Invalid drift allowance at ${context} (expected object with non-empty owner and expires_on).`);
  }
  const owner = typeof entry.owner === 'string' ? entry.owner.trim() : '';
  if (!owner) {
    fail(`Missing non-empty owner at ${context}.`);
  }
  const expiresOn = parseStrictIsoDate(entry.expires_on, { context });
  const todayUtc = resolveUtcDateString(now);
  if (expiresOn < todayUtc) {
    fail(`Expired drift allowance at ${context}: expires_on=${expiresOn} < today_utc=${todayUtc} (owner=${owner}).`);
  }
  return { owner, expiresOn };
}

function compileUnmanagedEnvironmentPolicy(rawPolicy, { now = new Date() } = {}) {
  const raw = rawPolicy && typeof rawPolicy === 'object' ? rawPolicy : {};
  const allowNames = normalizeList(raw.allow_unmanaged_environment_names);
  const allowNamePatterns = normalizeList(raw.allow_unmanaged_environment_name_patterns);

  const rawLegacyAliases = raw.allow_legacy_environment_alias_names;
  const allowLegacyAliasEntries = [];
  if (rawLegacyAliases != null) {
    if (!Array.isArray(rawLegacyAliases)) {
      fail('Invalid allow_legacy_environment_alias_names policy (expected array of owned allowance objects).');
    }
    for (let i = 0; i < rawLegacyAliases.length; i++) {
      const context = `allow_legacy_environment_alias_names[${i}]`;
      const row = rawLegacyAliases[i];
      const metadata = validateAllowanceMetadata(row, { context, now });
      const envName = typeof row.env_name === 'string' ? row.env_name.trim() : '';
      if (!envName) {
        fail(`Missing non-empty env_name at ${context}.`);
      }
      allowLegacyAliasEntries.push({
        env_name: envName,
        owner: metadata.owner,
        expires_on: metadata.expiresOn,
      });
    }
  }

  const allowLegacyAliasNames = allowLegacyAliasEntries.map((entry) => entry.env_name);
  const allowNamesExact = new Set(allowNames);
  const allowLegacyAliasSet = new Set(allowLegacyAliasNames);
  const allowNamesRegex = allowNamePatterns.map((pattern) => {
    const source = pattern.startsWith('re:') ? pattern.slice('re:'.length) : pattern;
    try {
      return new RegExp(source);
    } catch (e) {
      fail(`Invalid unmanaged env allowlist regex "${pattern}": ${e.message}`);
    }
  });
  return {
    allowNames,
    allowNamePatterns,
    allowLegacyAliasEntries,
    allowLegacyAliasNames,
    allowNamesExact,
    allowLegacyAliasSet,
    allowNamesRegex,
  };
}

function normalizeExtraKeyEntry(entry, { context, now = new Date() }) {
  const metadata = validateAllowanceMetadata(entry, { context, now });
  const vars = normalizeKeyArrayField(entry.vars, { context: `${context}.vars` });
  const secrets = normalizeKeyArrayField(entry.secrets, { context: `${context}.secrets` });
  return {
    owner: metadata.owner,
    expires_on: metadata.expiresOn,
    vars,
    secrets,
    varsCompiled: compileKeyPatterns(vars, { context: `${context}.vars` }),
    secretsCompiled: compileKeyPatterns(secrets, { context: `${context}.secrets` }),
  };
}

function compileExtraKeyPolicy(rawPolicy, { now = new Date() } = {}) {
  const raw = rawPolicy && typeof rawPolicy === 'object' ? rawPolicy : {};
  const byEnv = new Map();
  const byEnvPattern = [];

  const byEnvRaw = raw.allow_extra_keys_by_environment;
  if (byEnvRaw != null) {
    if (!byEnvRaw || typeof byEnvRaw !== 'object' || Array.isArray(byEnvRaw)) {
      fail('Invalid allow_extra_keys_by_environment policy (expected object keyed by env name).');
    }
    for (const [envNameRaw, entry] of Object.entries(byEnvRaw)) {
      const envName = String(envNameRaw || '').trim();
      if (!envName) {
        fail('Invalid allow_extra_keys_by_environment policy (empty environment key).');
      }
      byEnv.set(envName, normalizeExtraKeyEntry(entry, {
        context: `allow_extra_keys_by_environment.${envName}`,
        now,
      }));
    }
  }

  const byPatternRaw = raw.allow_extra_keys_by_environment_patterns;
  if (byPatternRaw != null) {
    if (!Array.isArray(byPatternRaw)) {
      fail('Invalid allow_extra_keys_by_environment_patterns policy (expected array).');
    }
    for (let i = 0; i < byPatternRaw.length; i++) {
      const context = `allow_extra_keys_by_environment_patterns[${i}]`;
      const row = byPatternRaw[i];
      const normalized = normalizeExtraKeyEntry(row, { context, now });
      const patternSource = typeof row.env_name_pattern === 'string' ? row.env_name_pattern.trim() : '';
      if (!patternSource) {
        fail(`Missing env_name_pattern at ${context}`);
      }
      let envRegex = null;
      try {
        envRegex = new RegExp(patternSource);
      } catch (e) {
        fail(`Invalid env_name_pattern at ${context}: ${e.message}`);
      }
      byEnvPattern.push({
        envRegex,
        owner: normalized.owner,
        expires_on: normalized.expires_on,
        vars: normalized.vars,
        secrets: normalized.secrets,
        varsCompiled: normalized.varsCompiled,
        secretsCompiled: normalized.secretsCompiled,
      });
    }
  }

  return { byEnv, byEnvPattern };
}

function mergeKeyPatternCompilers(base, extra, { context }) {
  const baseSafe = base && typeof base === 'object' ? base : { exact: new Set(), regex: [], raw: [] };
  const extraSafe = extra && typeof extra === 'object' ? extra : { exact: new Set(), regex: [], raw: [] };
  const raw = Array.from(
    new Set([...(Array.isArray(baseSafe.raw) ? baseSafe.raw : []), ...(Array.isArray(extraSafe.raw) ? extraSafe.raw : [])]),
  ).sort();
  return compileKeyPatterns(raw, { context });
}

function resolveEnvExtraKeyAllowances(envName, compiledPolicy) {
  const name = String(envName || '').trim();
  if (!name || !compiledPolicy) {
    return {
      varsCompiled: compileKeyPatterns([], { context: 'allow_extra_keys_by_environment.<none>.vars' }),
      secretsCompiled: compileKeyPatterns([], { context: 'allow_extra_keys_by_environment.<none>.secrets' }),
      varsRaw: [],
      secretsRaw: [],
    };
  }

  const varRaw = [];
  const secretRaw = [];
  const byEnv = compiledPolicy.byEnv instanceof Map ? compiledPolicy.byEnv : new Map();
  const byEnvPattern = Array.isArray(compiledPolicy.byEnvPattern) ? compiledPolicy.byEnvPattern : [];

  const exact = byEnv.get(name);
  if (exact) {
    varRaw.push(...(Array.isArray(exact.vars) ? exact.vars : []));
    secretRaw.push(...(Array.isArray(exact.secrets) ? exact.secrets : []));
  }

  for (const row of byEnvPattern) {
    const re = row?.envRegex;
    if (!(re instanceof RegExp) || !re.test(name)) continue;
    varRaw.push(...(Array.isArray(row.vars) ? row.vars : []));
    secretRaw.push(...(Array.isArray(row.secrets) ? row.secrets : []));
  }

  const varsRaw = Array.from(new Set(varRaw)).sort();
  const secretsRaw = Array.from(new Set(secretRaw)).sort();

  return {
    varsCompiled: compileKeyPatterns(varsRaw, { context: `allow_extra_keys_by_environment.${name}.vars` }),
    secretsCompiled: compileKeyPatterns(secretsRaw, { context: `allow_extra_keys_by_environment.${name}.secrets` }),
    varsRaw,
    secretsRaw,
  };
}

function resolveEnvPolicyPath(policyPathArg) {
  const raw = String(policyPathArg || '').trim() || 'config/ci/environment-drift-policy.json';
  return path.isAbsolute(raw) ? raw : path.join(repoRoot, raw);
}

function loadEnvironmentDriftPolicy({ policyPath, now = new Date() } = {}) {
  const filePath = resolveEnvPolicyPath(policyPath);
  if (!fs.existsSync(filePath)) {
    fail(`Missing unmanaged environment policy file: ${path.relative(repoRoot, filePath)}`);
  }
  let parsed = null;
  try {
    parsed = JSON.parse(String(fs.readFileSync(filePath, 'utf8') || '').replace(/^\uFEFF/, ''));
  } catch (e) {
    fail(`Invalid JSON in unmanaged environment policy (${path.relative(repoRoot, filePath)}): ${e.message}`);
  }
  if (!parsed || typeof parsed !== 'object') {
    fail(`Invalid unmanaged environment policy shape: ${path.relative(repoRoot, filePath)}`);
  }
  if (parsed.version !== 1) {
    fail(
      `Unsupported unmanaged environment policy version in ${path.relative(repoRoot, filePath)}: ` +
      `${String(parsed.version || '<missing>')} (expected 1)`,
    );
  }
  const compiled = compileUnmanagedEnvironmentPolicy(parsed, { now });
  const compiledExtraKeyPolicy = compileExtraKeyPolicy(parsed, { now });
  return {
    ...compiled,
    compiledExtraKeyPolicy,
    filePath,
  };
}

function isUnmanagedEnvironmentAllowed(envName, compiledPolicy) {
  const name = String(envName || '').trim();
  if (!name) return false;
  if (!compiledPolicy) return false;
  if (compiledPolicy.allowNamesExact.has(name)) return true;
  for (const re of compiledPolicy.allowNamesRegex) {
    if (re.test(name)) return true;
  }
  return false;
}

function collectEnvironmentCatalogViolations({
  expectedEnvs,
  actualEnvs,
  unmanagedPolicy,
  includeUnmanaged = true,
}) {
  const expectedSet = new Set(normalizeList(expectedEnvs));
  const actualList = Array.from(new Set(normalizeList(actualEnvs))).sort();
  const violations = [];

  for (const expected of expectedSet) {
    if (!actualList.includes(expected)) {
      violations.push({
        env: expected,
        kind: 'missing_environment',
      });
    }
  }

  if (!includeUnmanaged) return violations;

  for (const actual of actualList) {
    if (expectedSet.has(actual)) continue;
    if (LEGACY_ENV_ALIAS_PATTERN.test(actual)) {
      if (unmanagedPolicy?.allowLegacyAliasSet?.has(actual)) continue;
      violations.push({
        env: actual,
        kind: 'legacy_environment_alias',
      });
      continue;
    }
    if (isUnmanagedEnvironmentAllowed(actual, unmanagedPolicy)) continue;
    violations.push({
      env: actual,
      kind: 'unexpected_unmanaged_environment',
    });
  }

  return violations;
}

function ghJson(args) {
  const res = spawnSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (res.status !== 0) {
    const msg = (res.stderr || res.stdout || '').trim() || String(res.status);
    throw new Error(msg);
  }
  const raw = String(res.stdout || '').trim();
  if (!raw) return null;
  return JSON.parse(raw);
}

function listEnvSecrets(repo, envName) {
  const payload = ghJson(['secret', 'list', '--repo', repo, '--env', envName, '--json', 'name']);
  const arr = Array.isArray(payload) ? payload : [];
  return arr.map((s) => String(s?.name || '').trim()).filter(Boolean).sort();
}

function listEnvVars(repo, envName) {
  const payload = ghJson(['variable', 'list', '--repo', repo, '--env', envName, '--json', 'name']);
  const arr = Array.isArray(payload) ? payload : [];
  return arr.map((v) => String(v?.name || '').trim()).filter(Boolean).sort();
}

function getEnvRequiredReviewerCount(repo, envName) {
  const payload = ghJson(['api', `repos/${repo}/environments/${envName}`]);
  const rules = Array.isArray(payload?.protection_rules) ? payload.protection_rules : [];
  for (const rule of rules) {
    if (String(rule?.type || '').trim().toLowerCase() !== 'required_reviewers') continue;
    const users = Array.isArray(rule?.reviewers) ? rule.reviewers : [];
    const teams = Array.isArray(rule?.teams) ? rule.teams : [];
    return users.length + teams.length;
  }
  return 0;
}

function listRepoEnvironments(repo) {
  const names = [];
  let page = 1;
  while (page <= 10) {
    const payload = ghJson(['api', `repos/${repo}/environments?per_page=100&page=${page}`]);
    const batch = Array.isArray(payload?.environments) ? payload.environments : [];
    for (const env of batch) {
      const name = String(env?.name || '').trim();
      if (name) names.push(name);
    }
    if (batch.length < 100) break;
    page += 1;
  }
  return Array.from(new Set(names)).sort();
}

function assertNoForbiddenVarKeys(envName, allowedSecretsCompiled, allowedVarsCompiled) {
  for (const key of SECRET_ONLY_IDENTIFIER_KEYS) {
    if (keyAllowed(key, allowedVarsCompiled)) {
      fail(`Secret-only identifier "${key}" cannot be allowed as a variable in env "${envName}".`);
    }
  }
  for (const key of allowedVarsCompiled.exact) {
    if (keyAllowed(key, allowedSecretsCompiled)) {
      fail(`Key "${key}" cannot be allowed as both a secret and a variable in env "${envName}".`);
    }
  }
  for (const key of allowedSecretsCompiled.exact) {
    if (keyAllowed(key, allowedVarsCompiled)) {
      fail(`Key "${key}" cannot be allowed as both a secret and a variable in env "${envName}".`);
    }
  }
  const secretRegexPatterns = new Set(
    (Array.isArray(allowedSecretsCompiled.raw) ? allowedSecretsCompiled.raw : []).filter((entry) =>
      entry.startsWith('re:'),
    ),
  );
  for (const pattern of Array.isArray(allowedVarsCompiled.raw) ? allowedVarsCompiled.raw : []) {
    if (pattern.startsWith('re:') && secretRegexPatterns.has(pattern)) {
      fail(`Pattern "${pattern}" cannot be allowed as both a secret and a variable in env "${envName}".`);
    }
  }
}

function buildEnvPolicyMap(compiled, { extraKeyPolicy } = {}) {
  const map = new Map();

  function upsertDeployOrChecks(envName, incoming) {
    const name = String(envName || '').trim();
    if (!name) return;
    const existing = map.get(name);
    if (!existing) {
      map.set(name, {
        ...incoming,
        surfaceIds: incoming.surfaceId ? [incoming.surfaceId] : [],
        stages: incoming.stage ? [incoming.stage] : [],
      });
      return;
    }

    if (existing.kind !== 'deploy' && !existing.kind.startsWith('checks:')) {
      fail(`Conflicting environment role for env '${name}': existing=${existing.kind} next=${incoming.kind}`);
    }
    if (existing.requireReviewers !== incoming.requireReviewers) {
      fail(
        `Conflicting reviewer policy for env '${name}': ` +
        `existing=${existing.requireReviewers ? '1' : '0'} next=${incoming.requireReviewers ? '1' : '0'}`,
      );
    }

    const allowedSecretsCompiled = mergeKeyPatternCompilers(
      existing.allowedSecretsCompiled,
      incoming.allowedSecretsCompiled,
      { context: `env:${name}.allowed_secrets` },
    );
    const allowedVarsCompiled = mergeKeyPatternCompilers(
      existing.allowedVarsCompiled,
      incoming.allowedVarsCompiled,
      { context: `env:${name}.allowed_vars` },
    );
    const surfaceIds = Array.from(new Set([
      ...(Array.isArray(existing.surfaceIds) ? existing.surfaceIds : []),
      ...(incoming.surfaceId ? [incoming.surfaceId] : []),
    ])).sort();
    const stages = Array.from(new Set([
      ...(Array.isArray(existing.stages) ? existing.stages : []),
      ...(incoming.stage ? [incoming.stage] : []),
    ])).sort();

    map.set(name, {
      ...existing,
      surfaceId: surfaceIds.join(','),
      surfaceIds,
      stage: stages.length === 1 ? stages[0] : existing.stage,
      stages,
      allowedSecretsCompiled,
      allowedVarsCompiled,
      allowedSecretsRaw: allowedSecretsCompiled.raw || [],
      allowedVarsRaw: allowedVarsCompiled.raw || [],
    });
  }

  function upsertApproval(envName, incoming) {
    const name = String(envName || '').trim();
    if (!name) return;
    const existing = map.get(name);
    if (!existing) {
      map.set(name, {
        ...incoming,
        surfaceIds: incoming.surfaceId ? [incoming.surfaceId] : [],
        stages: incoming.stage ? [incoming.stage] : [],
      });
      return;
    }

    if (existing.kind === 'deploy') {
      if (incoming.requireReviewers && !existing.requireReviewers) {
        fail(`Conflicting reviewer policy for shared deploy/approval env '${name}'.`);
      }
      const surfaceIds = Array.from(new Set([
        ...(Array.isArray(existing.surfaceIds) ? existing.surfaceIds : []),
        ...(incoming.surfaceId ? [incoming.surfaceId] : []),
      ])).sort();
      map.set(name, {
        ...existing,
        surfaceId: surfaceIds.join(','),
        surfaceIds,
        requireReviewers: existing.requireReviewers || incoming.requireReviewers,
      });
      return;
    }

    if (!existing.kind.startsWith('approval:')) {
      fail(`Conflicting environment role for env '${name}': existing=${existing.kind} next=${incoming.kind}`);
    }
    if (existing.requireReviewers !== incoming.requireReviewers) {
      fail(
        `Conflicting reviewer policy for approval env '${name}': ` +
        `existing=${existing.requireReviewers ? '1' : '0'} next=${incoming.requireReviewers ? '1' : '0'}`,
      );
    }
    const surfaceIds = Array.from(new Set([
      ...(Array.isArray(existing.surfaceIds) ? existing.surfaceIds : []),
      ...(incoming.surfaceId ? [incoming.surfaceId] : []),
    ])).sort();
    map.set(name, {
      ...existing,
      surfaceId: surfaceIds.join(','),
      surfaceIds,
    });
  }

  const surfaceIds = listSurfaceIds(compiled);
  for (const surfaceId of surfaceIds) {
    const surface = getSurfaceById(compiled, surfaceId);
    if (!surface) continue;

    const stages = Array.isArray(surface?.deploy?.stages) ? surface.deploy.stages : [];
    for (const stage of stages) {
      const stageNorm = String(stage || '').trim().toLowerCase();
      const envName = String(surface?.env?.deploy_env_name_by_stage?.[stage] || '').trim();
      if (!envName) continue;
      const { allowedSecrets, allowedVars } = getSurfaceAllowedKeysForStage(surface, stageNorm);
      upsertDeployOrChecks(envName, {
        envName,
        surfaceId,
        kind: 'deploy',
        stage: stageNorm,
        requireReviewers: stageNorm === 'prod',
        allowedSecretsCompiled: allowedSecrets,
        allowedVarsCompiled: allowedVars,
        allowedSecretsRaw: allowedSecrets.raw || [],
        allowedVarsRaw: allowedVars.raw || [],
      });
    }

    const checksByStage = surface?.env?.checks_env_name_by_stage && typeof surface.env.checks_env_name_by_stage === 'object'
      ? surface.env.checks_env_name_by_stage
      : {};
    for (const [stage, envNameRaw] of Object.entries(checksByStage)) {
      const stageNorm = String(stage || '').trim().toLowerCase();
      const envName = String(envNameRaw || '').trim();
      if (!envName) continue;
      const { allowedSecrets, allowedVars } = getSurfaceAllowedKeysForStage(surface, stageNorm);
      upsertDeployOrChecks(envName, {
        envName,
        surfaceId,
        kind: `checks:${stageNorm}`,
        stage: stageNorm,
        requireReviewers: stageNorm === 'prod',
        allowedSecretsCompiled: allowedSecrets,
        allowedVarsCompiled: allowedVars,
        allowedSecretsRaw: allowedSecrets.raw || [],
        allowedVarsRaw: allowedVars.raw || [],
      });
    }

    const approvalCommit = surface?.env?.approval_env_commit_by_stage && typeof surface.env.approval_env_commit_by_stage === 'object'
      ? surface.env.approval_env_commit_by_stage
      : {};
    const approvalSurface = surface?.env?.approval_env_surface_by_stage && typeof surface.env.approval_env_surface_by_stage === 'object'
      ? surface.env.approval_env_surface_by_stage
      : {};

    for (const [stage, envNameRaw] of Object.entries(approvalCommit)) {
      const envName = String(envNameRaw || '').trim();
      if (!envName) continue;
      const stageNorm = String(stage || '').trim().toLowerCase();
      upsertApproval(envName, {
        envName,
        surfaceId,
        kind: 'approval:commit',
        stage: stageNorm,
        requireReviewers: stageNorm === 'prod',
        allowedSecretsCompiled: { exact: new Set(), regex: [], raw: [] },
        allowedVarsCompiled: { exact: new Set(), regex: [], raw: [] },
        allowedSecretsRaw: [],
        allowedVarsRaw: [],
      });
    }
    for (const [stage, envNameRaw] of Object.entries(approvalSurface)) {
      const envName = String(envNameRaw || '').trim();
      if (!envName) continue;
      const stageNorm = String(stage || '').trim().toLowerCase();
      upsertApproval(envName, {
        envName,
        surfaceId,
        kind: 'approval:surface',
        stage: stageNorm,
        requireReviewers: stageNorm === 'prod',
        allowedSecretsCompiled: { exact: new Set(), regex: [], raw: [] },
        allowedVarsCompiled: { exact: new Set(), regex: [], raw: [] },
        allowedSecretsRaw: [],
        allowedVarsRaw: [],
      });
    }
  }

  for (const utility of compiled?.utilityEnvironments || []) {
    const envName = String(utility?.env_name || '').trim();
    if (!envName) continue;
    if (map.has(envName)) {
      fail(`Utility environment '${envName}' conflicts with an existing deploy or approval environment.`);
    }
    const allowedSecretsCompiled = utility.allowedSecrets || { exact: new Set(), regex: [], raw: [] };
    const allowedVarsCompiled = utility.allowedVars || { exact: new Set(), regex: [], raw: [] };
    map.set(envName, {
      envName,
      surfaceId: '',
      surfaceIds: [],
      kind: 'utility',
      stage: '',
      stages: [],
      workflowConsumers: Array.isArray(utility.workflowConsumers) ? utility.workflowConsumers.slice() : [],
      requireReviewers: Boolean(utility.requireReviewers),
      allowedSecretsCompiled,
      allowedVarsCompiled,
      allowedSecretsRaw: allowedSecretsCompiled.raw || [],
      allowedVarsRaw: allowedVarsCompiled.raw || [],
    });
  }

  for (const [envName, policy] of map.entries()) {
    let allowedSecretsCompiled = mergeKeyPatternCompilers(
      policy.allowedSecretsCompiled,
      null,
      { context: `env:${envName}.allowed_secrets` },
    );
    let allowedVarsCompiled = mergeKeyPatternCompilers(
      policy.allowedVarsCompiled,
      null,
      { context: `env:${envName}.allowed_vars` },
    );

    if (!policy.kind.startsWith('approval:')) {
      const extras = resolveEnvExtraKeyAllowances(envName, extraKeyPolicy);
      allowedSecretsCompiled = mergeKeyPatternCompilers(
        allowedSecretsCompiled,
        extras.secretsCompiled,
        { context: `env:${envName}.allowed_secrets` },
      );
      allowedVarsCompiled = mergeKeyPatternCompilers(
        allowedVarsCompiled,
        extras.varsCompiled,
        { context: `env:${envName}.allowed_vars` },
      );
    }

    assertNoForbiddenVarKeys(envName, allowedSecretsCompiled, allowedVarsCompiled);

    map.set(envName, {
      ...policy,
      allowedSecretsCompiled,
      allowedVarsCompiled,
      allowedSecretsRaw: allowedSecretsCompiled.raw || [],
      allowedVarsRaw: allowedVarsCompiled.raw || [],
    });
  }

  return map;
}

function lintKeySet(keys, allowCompiled) {
  const arr = Array.isArray(keys) ? keys : [];
  const extra = [];
  for (const k of arr) {
    if (!keyAllowed(k, allowCompiled)) extra.push(k);
  }
  return extra;
}

function evaluateEnvironmentPolicy({ policy, secrets, vars, requiredReviewerCount }) {
  const extraSecrets = lintKeySet(secrets, policy.allowedSecretsCompiled);
  const rawVars = Array.isArray(vars) ? vars : [];
  const secretMatchingVars = rawVars.filter(
    (key) => keyAllowed(key, policy.allowedSecretsCompiled) || SECRET_ONLY_IDENTIFIER_KEYS.includes(key),
  );
  const extraVars = [];
  const seenExtraVars = new Set();
  for (const key of rawVars) {
    if (!keyAllowed(key, policy.allowedVarsCompiled) || secretMatchingVars.includes(key)) {
      if (!seenExtraVars.has(key)) {
        seenExtraVars.add(key);
        extraVars.push(key);
      }
    }
  }
  const reviewerViolation = policy.requireReviewers ? requiredReviewerCount < 1 : requiredReviewerCount > 0;
  if (!extraSecrets.length && !extraVars.length && !reviewerViolation) {
    return null;
  }
  return {
    env: policy.envName,
    kind: policy.kind,
    surface_id: policy.surfaceId,
    reviewers_expected: policy.requireReviewers ? '>=1' : '0',
    reviewers_actual: requiredReviewerCount,
    extra_secrets: extraSecrets,
    extra_vars: extraVars,
    ...(secretMatchingVars.length ? { secret_matching_vars: secretMatchingVars } : {}),
  };
}

async function main() {
  const args = parseArgs();
  const mode = normalizeMode(args.mode || process.env.ENV_ISOLATION_LINT_MODE || 'warn');
  if (mode === 'off') {
    console.log('[env-isolation-lint] Skipping (mode=off).');
    return;
  }

  const repo = String(args.repo || '').trim() || String(process.env.GITHUB_REPOSITORY || '').trim();
  if (!repo || !repo.includes('/')) fail('Missing --repo and GITHUB_REPOSITORY not set (expected owner/repo).');

  const { registry } = loadDeploySurfaceRegistry({ configPath: args.config });
  const compiled = compileRegistry(registry);
  const unmanagedPolicy = loadEnvironmentDriftPolicy({ policyPath: args['env-policy'] });
  const envPolicy = buildEnvPolicyMap(compiled, { extraKeyPolicy: unmanagedPolicy.compiledExtraKeyPolicy });

  const onlyEnv = String(args.env || '').trim();
  const envNames = onlyEnv ? [onlyEnv] : Array.from(envPolicy.keys()).sort();
  const repoEnvNames = listRepoEnvironments(repo);
  const violations = collectEnvironmentCatalogViolations({
    expectedEnvs: envNames,
    actualEnvs: repoEnvNames,
    unmanagedPolicy,
    includeUnmanaged: !onlyEnv,
  }).map((entry) => ({
    ...entry,
    extra_secrets: [],
    extra_vars: [],
  }));
  const missingEnvSet = new Set(
    violations
      .filter((entry) => entry.kind === 'missing_environment')
      .map((entry) => entry.env),
  );

  for (const envName of envNames) {
    if (missingEnvSet.has(envName)) continue;
    const policy = envPolicy.get(envName);
    if (!policy) {
      violations.push({ env: envName, kind: 'unknown', extra_secrets: [], extra_vars: [] });
      continue;
    }

    let secrets = [];
    let vars = [];
    try {
      secrets = listEnvSecrets(repo, envName);
    } catch (e) {
      violations.push({
        env: envName,
        kind: policy.kind,
        error: `Unable to list env secrets: ${e.message}`,
        extra_secrets: [],
        extra_vars: [],
      });
      continue;
    }
    try {
      vars = listEnvVars(repo, envName);
    } catch (e) {
      violations.push({
        env: envName,
        kind: policy.kind,
        error: `Unable to list env vars: ${e.message}`,
        extra_secrets: [],
        extra_vars: [],
      });
      continue;
    }

    let requiredReviewerCount = 0;
    try {
      requiredReviewerCount = getEnvRequiredReviewerCount(repo, envName);
    } catch (e) {
      violations.push({
        env: envName,
        kind: policy.kind,
        error: `Unable to read environment protection rules: ${e.message}`,
        extra_secrets: [],
        extra_vars: [],
      });
      continue;
    }

    const violation = evaluateEnvironmentPolicy({
      policy,
      secrets,
      vars,
      requiredReviewerCount,
    });
    if (violation) {
      violations.push(violation);
    }
  }

  if (violations.length === 0) {
    console.log(`[env-isolation-lint] OK: ${envNames.length} environment(s) validated.`);
    return;
  }

  const lines = [];
  lines.push(`[env-isolation-lint] Found ${violations.length} environment isolation violation(s).`);
  for (const v of violations) {
    const extraSecrets = Array.isArray(v.extra_secrets) ? v.extra_secrets : [];
    const extraVars = Array.isArray(v.extra_vars) ? v.extra_vars : [];
    const header = `- env=${v.env} kind=${v.kind}${v.surface_id ? ` surface=${v.surface_id}` : ''}`;
    lines.push(header);
    if (v.error) lines.push(`  error=${v.error}`);
    if (v.reviewers_expected != null) lines.push(`  reviewers_expected=${v.reviewers_expected} reviewers_actual=${v.reviewers_actual}`);
    if (extraSecrets.length) lines.push(`  extra_secrets=${extraSecrets.join(', ')}`);
    if (extraVars.length) lines.push(`  extra_vars=${extraVars.join(', ')}`);
    if (Array.isArray(v.secret_matching_vars) && v.secret_matching_vars.length) {
      lines.push(`  secret_matching_vars=${v.secret_matching_vars.join(', ')}`);
    }
  }
  const msg = lines.join('\n');

  if (mode === 'warn') {
    console.warn(msg);
    return;
  }

  die(msg);
}

if (require.main === module) {
  Promise.resolve(main()).catch((e) => die(e && e.message ? e.message : String(e)));
}

module.exports = {
  SECRET_ONLY_IDENTIFIER_KEYS,
  normalizeMode,
  resolveUtcDateString,
  parseStrictIsoDate,
  validateAllowanceMetadata,
  listRepoEnvironments,
  buildEnvPolicyMap,
  compileExtraKeyPolicy,
  resolveEnvExtraKeyAllowances,
  mergeKeyPatternCompilers,
  compileUnmanagedEnvironmentPolicy,
  loadEnvironmentDriftPolicy,
  isUnmanagedEnvironmentAllowed,
  collectEnvironmentCatalogViolations,
  lintKeySet,
  evaluateEnvironmentPolicy,
};
