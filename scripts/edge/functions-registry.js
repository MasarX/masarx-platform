#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const DEFAULT_REGISTRY_PATH = path.join(__dirname, '..', '..', 'config', 'edge', 'functions.json');

const SURFACES = new Set(['public', 'compatibility', 'browser-only', 'internal']);
const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace']);
const CLASSIFICATION_FIELDS = ['surface', 'route', 'routes'];
const hasInlineCatalog = item => CLASSIFICATION_FIELDS.some(key => Object.hasOwn(item ?? {}, key));
const VERSIONED_PATH = /(?:^|\/)v[0-9]+(?:\/|$)/;

function parseUtcDate(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be an ISO-8601 UTC timestamp`);
  const raw = value.trim();
  if (!/(?:Z|[+\-]00:00)$/.test(raw)) throw new Error(`${label} must use UTC (Z or +00:00)`);
  const timestamp = Date.parse(raw);
  if (!Number.isFinite(timestamp)) throw new Error(`${label} must be an ISO-8601 UTC timestamp`);
  return new Date(timestamp);
}

function validateVersionedLink(value, label = 'route.deprecation_link') {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required for deprecated routes`);
  const raw = value.trim();
  let parsed;
  try { parsed = new URL(raw, 'https://docs.masarx.example.invalid'); } catch { throw new Error(`${label} must be a valid URL or path`); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error(`${label} must use http(s)`);
  if (!VERSIONED_PATH.test(parsed.pathname)) throw new Error(`${label} must include a versioned path such as /v1/`);
  return raw;
}

function validateRoute(route, { name, auth_mode: authMode }, operations) {
  const prefix = `/functions/v1/${name}`;
  if (!route || typeof route.path !== 'string' || (route.path !== prefix && !route.path.startsWith(prefix + '/'))) throw new Error(`${name}: invalid route.path`);
  if (!Array.isArray(route.methods) || route.methods.length === 0) throw new Error(`${name}: route.methods is required`);
  if (route.auth !== undefined && route.auth !== authMode) throw new Error(`${name}: route.auth conflicts with auth_mode`);
  if ('auth_mode' in route || 'authMode' in route || 'surface' in route) throw new Error(`${name}: invalid route override`);
  if (route.auth_scheme !== undefined && (authMode !== 'public_no_jwt' || !['gateway', 'webhook'].includes(route.auth_scheme))) {
    throw new Error(`${name}: invalid route.auth_scheme`);
  }
  if (route.published !== undefined && typeof route.published !== 'boolean') throw new Error(`${name}: invalid published flag`);
  for (const method of route.methods) {
    if (typeof method !== 'string' || !METHODS.has(method.toLowerCase())) throw new Error(`${name}: invalid route method ${method}`);
    const operation = `${method.toUpperCase()} ${route.path}`;
    if (operations.has(operation)) throw new Error(`${name}: duplicate operation ${operation}`);
    operations.add(operation);
  }
  if (route.version !== 'v1') throw new Error(`${name}: route.version must be v1`);
  if (typeof route.deprecated !== 'boolean') throw new Error(`${name}: route.deprecated must be boolean`);
  if (route.deprecated) {
    const sunset = parseUtcDate(route.sunset, `${name}: route.sunset`);
    validateVersionedLink(route.deprecation_link, `${name}: route.deprecation_link`);
    route.sunset = sunset.toISOString();
  } else if (route.sunset !== null && route.sunset !== undefined) {
    throw new Error(`${name}: non-deprecated routes must set sunset to null`);
  }
}

function listRoutes({ name, route, routes = [] }) {
  const { subroutes = [] } = route || {};
  if (!Array.isArray(routes) || !Array.isArray(subroutes)) throw new Error(`${name}: invalid route list`);
  return [route, ...routes, ...subroutes];
}

function resolveCatalog({ functions, public_api_catalog: catalog = [] }) {
  if (!Array.isArray(functions) || !Array.isArray(catalog)) throw new Error('Expected functions[] and optional public_api_catalog[]');
  const byName = new Map();
  for (const row of catalog) {
    if (typeof row?.name !== 'string' || !row.name || Object.keys(row).some(key => key !== 'name' && !CLASSIFICATION_FIELDS.includes(key))) {
      throw new Error(`${row?.name}: invalid public_api_catalog entry`);
    }
    if (byName.has(row.name)) throw new Error(`${row.name}: duplicate public_api_catalog entry`);
    byName.set(row.name, row);
  }
  const names = new Set();
  const entries = functions.map(item => {
    const name = item?.name;
    if (typeof name !== 'string' || !/^[a-z0-9-]+$/.test(name) || names.has(name)) throw new Error(`${name}: invalid or duplicate function name`);
    names.add(name);
    const inline = hasInlineCatalog(item);
    if (inline && byName.has(name)) throw new Error(`${name}: conflicting inline and separate classifications`);
    if (!inline && !byName.has(name)) throw new Error(`${name}: missing public_api_catalog classification`);
    const entry = { ...item, ...byName.get(name) };
    if (!SURFACES.has(entry.surface)) throw new Error(`${name}: surface must be public, compatibility, browser-only, or internal`);
    if (!['supabase_jwt', 'public_no_jwt'].includes(item.auth_mode)) throw new Error(`${name}: invalid auth_mode`);
    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') throw new Error(`${name}: invalid enabled flag`);
    const operations = new Set();
    for (const route of listRoutes(entry)) validateRoute(route, entry, operations);
    return entry;
  });
  for (const name of byName.keys()) if (!names.has(name)) throw new Error(`${name}: orphaned public_api_catalog entry`);
  return entries;
}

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
  // Legacy deployment-only registries have no catalog metadata.
  const classified = strict || includeCatalogMetadata || data.public_api_catalog !== undefined || items.some(hasInlineCatalog);
  const entries = classified ? resolveCatalog({ functions: items, public_api_catalog: data.public_api_catalog }) : items;
  return entries.map((item) => {
    const name = String(item.name || '').trim();
    if (!name) {
      throw new Error('[edge/functions-registry] Function entry missing name');
    }
    const authMode = String(item.auth_mode || item.authMode || 'supabase_jwt').trim().toLowerCase();
    const enabled = item.enabled !== false;
    return {
      name, authMode, enabled, ...('environments' in item && { environments: item.environments }),
      ...(includeCatalogMetadata && { surface: item.surface, route: item.route, ...('routes' in item && { routes: item.routes }) }),
    };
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
  SURFACES, METHODS, parseUtcDate, validateVersionedLink, listRoutes, resolveCatalog,
  DEFAULT_REGISTRY_PATH,
  loadRegistry,
  functionsForDeploy,
  planDeploy,
};

