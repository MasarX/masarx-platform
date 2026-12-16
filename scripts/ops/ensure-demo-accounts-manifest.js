#!/usr/bin/env node
/**
 * ensure-demo-accounts-manifest.js
 *
 * Ensures Playwright E2E has a usable demo-accounts manifest at runtime.
 *
 * Why:
 * - The UI E2E suite runs in STRICT mode in CI (`STRICT_E2E_GATE_ENV=true`) and fails if the
 *   demo accounts manifest is missing.
 * - Provisioning is safe in non-production environments when guarded.
 *
 * Behavior:
 * - If the manifest exists and `--force` is not set: validate and no-op.
 * - If missing (or `--force` is set):
 *   - In non-strict mode without `DEMO_ACCOUNTS_PROVISION_GUARD`: skip.
 *   - Refuses to provision in production unless `DEMO_ACCOUNTS_ALLOW_PRODUCTION=true`.
 *   - Otherwise fails closed and points to the synthetic browser-role seeder
 *     (`scripts/ci/nightly-local.cjs` `browser-accounts` / `DEMO_ACCOUNTS_PATH`).
 *
 * Inputs:
 * - CLI:
 *   - --out <path> (default: $DEMO_ACCOUNTS_PATH or tmp/demo-accounts.json)
 *   - --config <path> (default: config/demo/demo-accounts.json)
 *   - --force (fail closed instead of accepting an existing manifest)
 * - Env (read-only):
 *   - DEMO_ACCOUNTS_PROVISION_GUARD=enabled|true|1
 *   - DEMO_ACCOUNTS_ALLOW_PRODUCTION=true|false
 *   - STRICT_E2E_GATE_ENV=true|false
 *   - CI=true|false
 */
/* eslint-disable no-console */
const fs = require('fs');
const path = require('path');
const { parseFlagArgs } = require('../utils/cli-args');
const { loadEnv } = require('../utils/load-env');

function isTruthy(value) {
  return /^(1|true|yes|on|enabled)$/i.test(String(value || '').trim());
}

function isStrict(env) {
  return isTruthy(env.STRICT_E2E_GATE_ENV) || isTruthy(env.CI);
}

function die(msg) {
  console.error(`[ensure-demo-accounts] ${msg}`);
  process.exit(1);
}

function parseArgs(argvInput) {
  const args = parseFlagArgs(Array.isArray(argvInput) ? argvInput : []);
  const outPath = String(args.out || '').trim();
  const configPath = String(args.config || '').trim();
  const force = isTruthy(args.force);
  return { outPath, configPath, force };
}

function resolveManifestPath({ args, env, cwd }) {
  const explicit = String(args.outPath || '').trim();
  if (explicit) return path.isAbsolute(explicit) ? explicit : path.resolve(cwd, explicit);
  const fromEnv = String(env.DEMO_ACCOUNTS_PATH || '').trim();
  if (fromEnv) return path.isAbsolute(fromEnv) ? fromEnv : path.resolve(cwd, fromEnv);
  return path.resolve(cwd, 'tmp', 'demo-accounts.json');
}

function resolveConfigPath({ args, cwd }) {
  const explicit = String(args.configPath || '').trim();
  if (explicit) return path.isAbsolute(explicit) ? explicit : path.resolve(cwd, explicit);
  return path.resolve(cwd, 'config', 'demo', 'demo-accounts.json');
}

function guardAllowsProvision(env) {
  return isTruthy(env.DEMO_ACCOUNTS_PROVISION_GUARD);
}

function isProductionEnv(env) {
  // Prod deploy runs export PROD_DEPLOY_GUARD=enabled in the prod GH environment.
  if (isTruthy(env.PROD_DEPLOY_GUARD)) return true;
  const deployEnvName = String(
    env.DEPLOY_ENV || env.DEPLOY_ENV_NAME || env.GITHUB_ENVIRONMENT_NAME || env.GITHUB_ENVIRONMENT || ''
  )
    .trim()
    .toLowerCase();
  return deployEnvName === 'prod' || /-prod$/.test(deployEnvName);
}

function validateManifestContents({ manifestPath, fsImpl }) {
  let raw = '';
  try {
    raw = String(fsImpl.readFileSync(manifestPath, 'utf8') || '');
  } catch (e) {
    throw new Error(`Unable to read manifest: ${e.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`Manifest JSON parse failed: ${e.message}`);
  }
  const users = Array.isArray(parsed?.users) ? parsed.users : [];
  if (users.length === 0) {
    throw new Error('Manifest contains no users; provisioning did not produce a usable user pool.');
  }
  return { ok: true, userCount: users.length };
}

function ensureDemoAccountsManifest({
  argv,
  env,
  cwd = process.cwd(),
  fsImpl = fs,
} = {}) {
  const args = parseArgs(argv || []);
  const manifestPath = resolveManifestPath({ args, env: env || {}, cwd });
  const strict = isStrict(env || {});
  const exists = fsImpl.existsSync(manifestPath);

  if (exists && !args.force) {
    const validated = validateManifestContents({ manifestPath, fsImpl });
    console.log(`[ensure-demo-accounts] OK: manifest present (${validated.userCount} user(s)) at ${path.relative(cwd, manifestPath)}`);
    return { ok: true, action: 'exists', manifestPath, userCount: validated.userCount };
  }

  const rel = path.relative(cwd, manifestPath);
  const canProvision = guardAllowsProvision(env || {});
  if (!canProvision) {
    if (strict) {
      throw new Error(
        [
          `Demo accounts manifest is missing (${rel}) and strict mode is enabled.`,
          'Seed synthetic browser accounts with scripts/ci/nightly-local.cjs (browser-accounts) and set DEMO_ACCOUNTS_PATH to the generated manifest,',
          'or pass --out pointing to an existing manifest.',
        ].join('\n'),
      );
    }
    console.log(`[ensure-demo-accounts] Skip: manifest missing (${rel}) and DEMO_ACCOUNTS_PROVISION_GUARD is not truthy.`);
    return { ok: true, action: 'skipped', manifestPath, reason: 'guard_disabled' };
  }

  if (isProductionEnv(env || {}) && !isTruthy((env || {}).DEMO_ACCOUNTS_ALLOW_PRODUCTION)) {
    throw new Error(
      [
        'Refusing to provision demo accounts in production.',
        'Set DEMO_ACCOUNTS_ALLOW_PRODUCTION=true only if you explicitly accept creating test identities in production.',
      ].join(' '),
    );
  }

  throw new Error(
    [
      `Demo accounts manifest is missing or refresh was forced (${rel}), and standalone demo-account provisioning has been removed.`,
      'Seed synthetic browser accounts with scripts/ci/nightly-local.cjs (browser-accounts) and set DEMO_ACCOUNTS_PATH to the generated manifest.',
    ].join(' '),
  );
}

function main() {
  loadEnv();
  try {
    ensureDemoAccountsManifest({ argv: process.argv.slice(2), env: process.env });
  } catch (e) {
    die(e.message || String(e));
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  parseArgs,
  resolveManifestPath,
  resolveConfigPath,
  isStrict,
  guardAllowsProvision,
  isProductionEnv,
  validateManifestContents,
  ensureDemoAccountsManifest,
};
