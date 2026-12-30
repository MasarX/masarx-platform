#!/usr/bin/env node
/* eslint-disable no-console */
const fs = require('fs');
const path = require('path');

const DEFAULT_REGISTRY_PATH = path.join(__dirname, '..', '..', 'config', 'edge', 'functions.json');

function loadRegistry(registryPath = DEFAULT_REGISTRY_PATH, { strict = false, includeCatalogMetadata = false } = {}) {
  const resolved = path.resolve(registryPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`[edge/functions-registry] Registry file not found at ${resolved}`);
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new Error(`[edge/functions-registry] Failed to parse JSON from ${resolved}: ${e.message}`);
  }
  const items = Array.isArray(data) ? data : (Array.isArray(data.functions) ? data.functions : null);
  if (!items) {
    throw new Error('[edge/functions-registry] Expected an array or { functions: [...] }');
  }
  const catalogByName = new Map(
    Array.isArray(data.public_api_catalog)
      ? data.public_api_catalog.map((entry) => [entry.name, entry])
      : [],
  );
  const names = new Set();
  return items.map((item) => {
    const catalog = catalogByName.get(item?.name) || item;
    if (strict) {
      if (typeof item?.name !== 'string' || !/^[a-z0-9-]+$/.test(item.name) || names.has(item.name)) {
        throw new Error('[edge/functions-registry] Invalid or duplicate function name');
      }
      if (item.auth_mode !== 'supabase_jwt' && item.auth_mode !== 'public_no_jwt') {
        throw new Error(`[edge/functions-registry] Invalid auth_mode for ${item.name}`);
      }
      if (!['public', 'compatibility', 'browser-only', 'internal'].includes(catalog.surface)) {
        throw new Error(`[edge/functions-registry] Invalid surface for ${item.name}`);
      }
      if (!catalog.route || typeof catalog.route.path !== 'string' || !Array.isArray(catalog.route.methods)) {
        throw new Error(`[edge/functions-registry] Missing route metadata for ${item.name}`);
      }
      names.add(item.name);
    }
    const name = String(item.name || '').trim();
    if (!name) {
      throw new Error('[edge/functions-registry] Function entry missing name');
    }
    const authMode = String(item.auth_mode || item.authMode || 'supabase_jwt').trim().toLowerCase();
    const enabled = item.enabled !== false;
    const entry = {
      name,
      authMode,
      enabled,
      ...('environments' in item && { environments: item.environments }),
    };
    if (includeCatalogMetadata) {
      if (catalog.surface !== undefined) entry.surface = catalog.surface;
      if (catalog.route !== undefined) entry.route = catalog.route;
    }
    return entry;
  });
}

function functionsForDeploy(entries, environment) {
  return entries.filter(entry => entry.enabled === true && (!('environments' in entry) ||
    (Array.isArray(entry.environments) && entry.environments.includes(environment))));
}

function planDeploy(entries, environment) {
  const enabled = functionsForDeploy(entries, environment);
  const withJwt = [];
  const noVerifyJwt = [];
  for (const entry of enabled) {
    const mode = entry.authMode;
    if (mode === 'public_no_jwt' || mode === 'none') {
      noVerifyJwt.push(entry);
    } else {
      withJwt.push(entry);
    }
  }
  return { withJwt, noVerifyJwt };
}

if (require.main === module) {
  try {
    const entries = loadRegistry();
    const { withJwt, noVerifyJwt } = planDeploy(entries, process.env.DEPLOY_ENV);
    console.log(
      '[edge/functions-registry] withJwt:',
      withJwt.map((f) => f.name).join(', ') || '(none)',
    );
    console.log(
      '[edge/functions-registry] noVerifyJwt:',
      noVerifyJwt.map((f) => f.name).join(', ') || '(none)',
    );
  } catch (e) {
    console.error('[edge/functions-registry] Failed:', e.message);
    process.exit(1);
  }
}

module.exports = {
  DEFAULT_REGISTRY_PATH,
  loadRegistry,
  functionsForDeploy,
  planDeploy,
};

