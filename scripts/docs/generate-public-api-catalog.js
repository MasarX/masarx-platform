#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sourceInventory = require('./public-api-source');

const ROOT = path.join(__dirname, '..', '..');
const REGISTRY_PATH = path.join(ROOT, 'config', 'edge', 'functions.json');
const OPENAPI_PATH = path.join(ROOT, 'docs', 'api', 'openapi.json');
const MANIFEST_PATH = path.join(ROOT, 'docs', 'api', 'operation-manifest.json');
const LLMS_PATH = path.join(ROOT, 'docs', 'api', 'llms.txt');
const SURFACE_DOC_PATH = path.join(ROOT, 'docs', 'api', 'public-surface.md');
const AUDIT_PATH = path.join(ROOT, 'config', 'edge', 'public-surface-audit.json');
const SURFACES = new Set(['public', 'compatibility', 'browser-only', 'internal']);
const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace']);
const PUBLIC_SURFACES = new Set(['public', 'compatibility']);
const VERSIONED_PATH = /(?:^|\/)v[0-9]+(?:\/|$)/;

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
}

function stableStringify(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function writeOrCheck(filePath, content, check) {
  const current = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n') : null;
  if (check) {
    if (current !== content) throw new Error(`Drift detected: ${path.relative(ROOT, filePath)}. Re-run npm run docs:api:generate.`);
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const output = filePath === OPENAPI_PATH ? content.replace(/\n/g, '\r\n') : content;
  fs.writeFileSync(filePath, output, 'utf8');
}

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

function validateRoute(route, name) {
  if (!route || typeof route.path !== 'string' || !route.path.startsWith('/')) throw new Error(`${name}: route.path is required`);
  if (!Array.isArray(route.methods) || route.methods.length === 0) throw new Error(`${name}: route.methods is required`);
  for (const method of route.methods) {
    if (!METHODS.has(String(method).toLowerCase())) throw new Error(`${name}: invalid route method ${method}`);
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

function loadRegistry(registryPath = REGISTRY_PATH) {
  const registry = readJson(registryPath);
  if (!Array.isArray(registry.functions)) throw new Error('config/edge/functions.json must contain functions[]');
  const catalogByName = new Map(
    Array.isArray(registry.public_api_catalog)
      ? registry.public_api_catalog.map((entry) => [entry.name, entry])
      : [],
  );
  const names = new Set();
  for (const sourceEntry of registry.functions) {
    const entry = { ...sourceEntry, ...(catalogByName.get(sourceEntry.name) || {}) };
    if (!entry || typeof entry.name !== 'string' || !entry.name) throw new Error('Every Edge Function needs a name');
    if (names.has(entry.name)) throw new Error(`Duplicate Edge Function: ${entry.name}`);
    names.add(entry.name);
    if (!SURFACES.has(entry.surface)) throw new Error(`${entry.name}: surface must be public, compatibility, browser-only, or internal`);
    const routes = listRoutes(entry);
    if (routes.length === 0) throw new Error(`${entry.name}: at least one route is required`);
    routes.forEach((route) => validateRoute(route, entry.name));
  }
  return registry.functions.map((sourceEntry) => ({
    ...sourceEntry,
    ...(catalogByName.get(sourceEntry.name) || {}),
  }));
}

function listRoutes(entry) {
  return [entry.route, ...(Array.isArray(entry.routes) ? entry.routes : []), ...(Array.isArray(entry.route?.subroutes) ? entry.route.subroutes : [])].filter(Boolean);
}

function operationId(entry, method, route = entry.route) {
  const suffix = route?.id ? `_${String(route.id).replace(/[^a-z0-9]+/gi, '_')}` : '';
  return `edge_${entry.name.replace(/[^a-z0-9]+/gi, '_')}${suffix}_${String(method).toLowerCase()}`;
}

function isPublished(entry, route = entry.route) {
  return entry.enabled !== false && PUBLIC_SURFACES.has(entry.surface) && route?.published !== false;
}

function responseSchema() {
  return { type: 'object', additionalProperties: true };
}

function securityRequirements(entry, route = entry.route) {
  if (route?.auth_scheme === 'webhook' || entry.route?.auth_scheme === 'webhook' || entry.name === 'webhook-receiver') {
    const requirements = [{ WebhookBearer: [] }, { WebhookHeader: [] }, { WebhookQueryToken: [] }];
    if (route?.path?.includes('{token}')) requirements.push({ WebhookPathToken: [] });
    return requirements;
  }
  if (route?.auth_scheme === 'gateway' || entry.route?.auth_scheme === 'gateway' || entry.name === 'api-gateway') {
    const requirements = [{ GatewayBearer: [] }, { GatewayHeader: [] }, { GatewayQueryToken: [] }];
    if (route?.path?.includes('{gateway_token}')) requirements.push({ GatewayPathToken: [] });
    return requirements;
  }
  if (entry.auth_mode === 'supabase_jwt') return [{ SupabaseJWT: [] }];
  return [];
}

function deprecationHeaders(route) {
  if (!route.deprecated) return {};
  const sunset = parseUtcDate(route.sunset, 'route.sunset');
  const link = validateVersionedLink(route.deprecation_link);
  return {
    headers: {
      Deprecation: { schema: { type: 'string', const: 'true' }, example: 'true', description: 'This operation is deprecated.' },
      Sunset: { schema: { type: 'string', format: 'date-time' }, example: sunset.toISOString(), description: 'UTC instant after which removal is allowed.' },
      Link: { schema: { type: 'string' }, example: `<${link}>; rel="deprecation"`, description: 'Versioned deprecation policy link.' },
    },
  };
}

function buildOperation(entry, method, route = entry.route) {
  const security = securityRequirements(entry, route);
  const pathParameters = Array.from(route.path.matchAll(/{([A-Za-z0-9_]+)}/g), (match) => ({
    name: match[1], in: 'path', required: true, schema: { type: 'string' },
  }));
  const operation = {
    tags: [entry.surface === 'compatibility' ? 'Compatibility' : 'Edge API'],
    operationId: operationId(entry, method, route),
    summary: `${entry.name}${route.id ? ` ${route.id}` : ''} Edge Function`,
    description: `${route.description} English and Arabic clients receive the same versioned contract. Tenant, client, and role boundaries are enforced server-side.`,
    ...(security.length ? { security } : {}),
    ...(pathParameters.length ? { parameters: pathParameters } : {}),
    ...(['post', 'put', 'patch'].includes(String(method).toLowerCase()) ? {
      requestBody: { required: false, content: { 'application/json': { schema: responseSchema() } } },
    } : {}),
    responses: {
      '200': { description: 'Request accepted or completed.', content: { 'application/json': { schema: responseSchema() } }, ...deprecationHeaders(route) },
      '400': { description: 'The request is invalid.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }, ...deprecationHeaders(route) },
      '401': { description: 'Authentication is missing or invalid.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }, ...deprecationHeaders(route) },
      '403': { description: 'The caller is not allowed to use this tenant-scoped operation.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }, ...deprecationHeaders(route) },
      '429': { description: 'Rate limit exceeded. Retry after the response headers permit.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }, ...deprecationHeaders(route) },
    },
    'x-masarx-surface': entry.surface,
    'x-masarx-edge-function': entry.name,
    'x-masarx-api-version': route.version,
  };
  if (route.deprecated) {
    operation.deprecated = true;
    operation['x-masarx-sunset'] = route.sunset;
    operation['x-masarx-deprecation-link'] = route.deprecation_link;
  }
  return operation;
}

function buildOperations(entries, { includePrivate = false } = {}) {
  return entries.flatMap((entry) => listRoutes(entry).flatMap((route) => route.methods.map((method) => ({
    operation_id: operationId(entry, method, route),
    edge_function: entry.name,
    method: String(method).toUpperCase(),
    path: route.path,
    version: route.version,
    surface: entry.surface,
    published: isPublished(entry, route),
    auth_mode: entry.auth_mode,
    auth_scheme: route.auth_scheme || null,
    tenant_boundary: entry.surface === 'internal' ? 'platform-only' : entry.surface === 'browser-only' ? 'browser-origin-and-role-scoped' : 'tenant-and-role-scoped',
    deprecated: route.deprecated,
    sunset: route.deprecated ? route.sunset : null,
    deprecation_link: route.deprecated ? route.deprecation_link : null,
  }))).filter((operation) => includePrivate || operation.published));
}

function buildManifest(entries) {
  return {
    manifest_version: '1.1',
    generated_from: 'config/edge/functions.json',
    visibility: 'public',
    versioning: {
      strategy: 'URL path prefix', current: 'v1',
      compatibility: 'Existing v1 operations remain available during the published sunset window.',
      deprecation_headers: ['Deprecation', 'Sunset', 'Link; rel="deprecation"'], policy: 'docs/api/versioning.md',
    },
    operations: buildOperations(entries),
  };
}

function buildAudit(entries) {
  return {
    audit_version: '1.0', generated_from: 'config/edge/functions.json', visibility: 'private',
    entries: entries.flatMap((entry) => listRoutes(entry).map((route) => ({
      edge_function: entry.name, surface: entry.surface, enabled: entry.enabled !== false,
      route: route.path, methods: route.methods.map((method) => String(method).toUpperCase()),
      published: isPublished(entry, route), auth_mode: entry.auth_mode,
    }))),
  };
}

function applyOpenApi(spec, entries, manifest) {
  const out = JSON.parse(JSON.stringify(spec));
  out.openapi = '3.1.0';
  out.info = out.info || {};
  out.info['x-masarx-api-version'] = 'v1';
  out.info['x-masarx-versioning-policy'] = 'docs/api/versioning.md';
  out.info['x-masarx-operation-manifest'] = 'operation-manifest.json';
  out.info['x-masarx-public-surface-source'] = 'config/edge/functions.json';
  out.components = out.components || {};
  out.components.securitySchemes = out.components.securitySchemes || {};
  out.components.securitySchemes.SupabaseJWT = {
    type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Supabase access token. Authorization and tenant isolation are enforced server-side.',
  };
  out.components.securitySchemes.WebhookBearer = {
    type: 'http', scheme: 'bearer', bearerFormat: 'webhook_source_token', description: 'Webhook source bearer token.',
  };
  out.components.securitySchemes.WebhookHeader = { type: 'apiKey', name: 'x-webhook-token', in: 'header', description: 'Webhook source token header.' };
  out.components.securitySchemes.WebhookQueryToken = { type: 'apiKey', name: 'token', in: 'query', description: 'Migration-only webhook token query parameter.' };
  out.components.securitySchemes.WebhookPathToken = { type: 'apiKey', name: 'token', in: 'path', description: 'Legacy webhook token path. Header bearer authentication is preferred.' };
  out.components.securitySchemes.GatewayBearer = { type: 'http', scheme: 'bearer', bearerFormat: 'client_api_key', description: 'Client API key in an Authorization bearer header.' };
  out.components.securitySchemes.GatewayHeader = { type: 'apiKey', name: 'x-webhook-token', in: 'header', description: 'Client API key header accepted by the compatibility gateway.' };
  out.components.securitySchemes.GatewayQueryToken = { type: 'apiKey', name: 'token', in: 'query', description: 'Migration-only gateway token query parameter.' };
  out.components.securitySchemes.GatewayPathToken = { type: 'apiKey', name: 'gateway_token', in: 'path', description: 'Legacy gateway path token. Header bearer authentication is preferred.' };
  out.paths = out.paths || {};
  for (const routePath of Object.keys(out.paths)) {
    if (routePath.startsWith('/functions/v1/')) delete out.paths[routePath];
  }
  for (const entry of entries) {
    for (const route of listRoutes(entry)) {
      if (!isPublished(entry, route)) continue;
      out.paths[route.path] = out.paths[route.path] || {};
      for (const method of route.methods) {
        const key = String(method).toLowerCase();
        out.paths[route.path][key] = buildOperation(entry, method, route);
      }
      out.paths[route.path]['x-masarx-surface'] = entry.surface;
    }
  }
  const digestInput = JSON.stringify(manifest.operations);
  out['x-masarx-catalog-digest'] = crypto.createHash('sha256').update(digestInput).digest('hex').slice(0, 16);
  return out;
}

function buildLlms(manifest) {
  const lines = [
    '# MasarX Public API', '', '> Machine-readable API context for AI assistants and SDK tooling.', '',
    '## Canonical references', '- OpenAPI 3.1: [openapi.json](./openapi.json)', '- Operation manifest: [operation-manifest.json](./operation-manifest.json)', '- Versioning and sunset policy: [versioning.md](./versioning.md)', '',
    '## Boundaries', '- Use the `/v1` contract for new integrations. Compatibility operations are provider adapters and can be sunset with the policy above.', '- Every tenant-scoped request is authorized on the server. Do not infer access from a client-provided tenant or organization identifier.', '- Browser-only and platform-internal operations are intentionally absent from this public catalog.', '- Arabic and English clients use the same JSON shapes. Set the preferred locale through the existing request or account settings contract.', '', '## Published operations',
  ];
  for (const operation of manifest.operations) lines.push(`- ${operation.method} ${operation.path} — ${operation.operation_id} (${operation.surface})`);
  lines.push('', '## العربية', 'استخدم عقد `/v1` للتكاملات الجديدة. تحافظ المنصة على عزل المستأجر والصلاحيات على الخادم، وتدعم العربية والإنجليزية بنفس أشكال JSON.', '');
  return `${lines.join('\n')}\n`;
}

function buildSurfaceDoc(entries) {
  const lines = ['# Public API surface', '', '> Generated from `config/edge/functions.json`. Browser-only and internal classifications remain in the private audit artifact.', '', '| Edge Function | Surface | Route | Auth | Published | English boundary | الحد العربي |', '| --- | --- | --- | --- | --- | --- | --- |'];
  for (const entry of entries) {
    if (!PUBLIC_SURFACES.has(entry.surface)) continue;
    for (const route of listRoutes(entry)) {
      const boundary = entry.surface === 'compatibility' ? 'Compatibility adapter' : 'Tenant and role scoped';
      lines.push(`| \`${entry.name}\` | ${entry.surface} | \`${route.path}\` | ${entry.auth_mode} | yes | ${boundary} | ${entry.surface === 'compatibility' ? 'مسار توافق' : 'محدد بالمستأجر والصلاحية'} |`);
    }
  }
  lines.push('', 'Browser-only and internal routes are omitted from all public artifacts. Their full classification is retained in `config/edge/public-surface-audit.json` for private audit and drift checks.');
  return `${lines.join('\n')}\n`;
}

function buildArtifacts(entries, spec) {
  const manifest = buildManifest(entries);
  return { openapi: stableStringify(applyOpenApi(spec, entries, manifest)), manifest: stableStringify(manifest), llms: buildLlms(manifest), surfaceDoc: buildSurfaceDoc(entries), audit: stableStringify(buildAudit(entries)) };
}

function checkSource(entries) {
  const registry = { functions: entries, public_api_catalog: entries };
  const failures = sourceInventory.checkSourceAgainstRegistry(registry);
  if (failures.length) throw new Error(`Source/catalog drift detected:\n- ${failures.join('\n- ')}`);
}

function parseArgs(argv) {
  return { check: argv.includes('--check'), skipSource: argv.includes('--skip-source-check') };
}

function main(argv = process.argv.slice(2)) {
  const { check, skipSource } = parseArgs(argv);
  const entries = loadRegistry();
  if (!skipSource) checkSource(entries);
  const manifest = buildManifest(entries);
  const artifacts = buildArtifacts(entries, readJson(OPENAPI_PATH));
  writeOrCheck(OPENAPI_PATH, artifacts.openapi, check);
  writeOrCheck(MANIFEST_PATH, artifacts.manifest, check);
  writeOrCheck(LLMS_PATH, artifacts.llms, check);
  writeOrCheck(SURFACE_DOC_PATH, artifacts.surfaceDoc, check);
  writeOrCheck(AUDIT_PATH, artifacts.audit, check);
  console.log(`[public-api-catalog] ${check ? 'OK' : 'Wrote'} ${manifest.operations.length} public operations.`);
}

if (require.main === module) {
  try { main(); } catch (error) { console.error(`[public-api-catalog] FAILED: ${error.message}`); process.exit(1); }
}

module.exports = {
  SURFACES, PUBLIC_SURFACES, METHODS, loadRegistry, listRoutes, isPublished, operationId, securityRequirements,
  parseUtcDate, validateVersionedLink, writeOrCheck, buildOperation, buildOperations, buildManifest, buildAudit,
  applyOpenApi, buildLlms, buildSurfaceDoc, buildArtifacts, checkSource, main,
};
