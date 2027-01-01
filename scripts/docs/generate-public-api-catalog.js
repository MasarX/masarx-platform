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
const { SURFACES, METHODS, parseUtcDate, validateVersionedLink, listRoutes, resolveCatalog } = require('../edge/functions-registry');

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
}

function stableStringify(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function writeOrCheck(filePath, content, check) {
  const current = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n') : null;
  if (check) {
    if (current !== content) throw new Error(`Drift detected: ${path.relative(ROOT, filePath)}. Regenerate the public catalog and SDK.`);
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const output = filePath === OPENAPI_PATH ? content.replace(/\n/g, '\r\n') : content;
  fs.writeFileSync(filePath, output, 'utf8');
}

function loadRegistry(registryPath = REGISTRY_PATH) {
  return resolveCatalog(readJson(registryPath));
}

function operationId(entry, method, route = entry.route) {
  const suffix = route?.id ? `_${String(route.id).replace(/[^a-z0-9]+/gi, '_')}` : '';
  return `edge_${entry.name.replace(/[^a-z0-9]+/gi, '_')}${suffix}_${String(method).toLowerCase()}`;
}

function isPublished(entry, route = entry.route) {
  return entry.enabled !== false && entry.surface === 'public' && route?.published !== false;
}

function resolvedAuthScheme(entry, route = entry.route) {
  return route.auth_scheme || entry.route.auth_scheme || null;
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
  const scheme = resolvedAuthScheme(entry, route);
  const security = scheme === 'webhook' ? [{ WebhookBearer: [] }, { WebhookHeader: [] }, { WebhookQueryToken: [] }]
    : entry.auth_mode === 'supabase_jwt' ? [{ SupabaseJWT: [] }] : [];
  // The required path parameter can authenticate on its own, without a second credential.
  if (scheme === 'webhook' && route.path.includes('{token}')) security.push({});
  const json = { type: 'object', additionalProperties: true };
  const pathParameters = Array.from(route.path.matchAll(/{([A-Za-z0-9_]+)}/g), (match) => ({
    name: match[1], in: 'path', required: true, schema: { type: 'string' },
    ...(scheme === 'webhook' && match[1] === 'token' && { description: 'Legacy webhook credential. This token authenticates the request when no header or query token is supplied. Prefer header authentication on the base route.' }),
  }));
  const operation = {
    tags: ['Edge API'],
    operationId: operationId(entry, method, route),
    summary: `${entry.name}${route.id ? ` ${route.id}` : ''} Edge Function`,
    description: `${route.description} English and Arabic clients receive the same versioned contract. Tenant, client, and role boundaries are enforced server-side.`,
    ...(security.length ? { security } : {}),
    ...(pathParameters.length ? { parameters: pathParameters } : {}),
    ...(['post', 'put', 'patch'].includes(String(method).toLowerCase()) ? {
      requestBody: { required: false, content: { 'application/json': { schema: json } } },
    } : {}),
    responses: {
      '200': { description: 'Request accepted or completed.', content: { 'application/json': { schema: json } }, ...deprecationHeaders(route) },
      '400': { description: 'The request is invalid.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }, ...deprecationHeaders(route) },
      '401': { description: 'Authentication is missing or invalid.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }, ...deprecationHeaders(route) },
      '403': { description: 'The caller is not allowed to use this tenant-scoped operation.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }, ...deprecationHeaders(route) },
      '429': { description: 'Rate limit exceeded. Retry after the response headers permit.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }, ...deprecationHeaders(route) },
    },
    'x-masarx-surface': entry.surface,
    'x-masarx-edge-function': entry.name,
    'x-masarx-api-version': route.version, 'x-masarx-auth-mode': entry.auth_mode,
    ...(scheme && { 'x-masarx-auth-scheme': scheme }),
  };
  if (route.deprecated) {
    operation.deprecated = true;
    operation['x-masarx-sunset'] = route.sunset;
    operation['x-masarx-deprecation-link'] = route.deprecation_link;
  }
  return operation;
}

function buildOperations(spec) {
  const operations = [];
  const ids = new Set();
  const schemes = spec.components?.securitySchemes ?? {};
  for (const [key, scheme] of Object.entries(schemes)) {
    if (scheme.type === 'apiKey' && !['header', 'query', 'cookie'].includes(scheme.in)) throw new Error(`Invalid apiKey location: ${key}`);
  }
  for (const [path, item] of Object.entries(spec.paths)) {
    const version = path.match(/^\/(?:api\/|functions\/)?(v\d+)\//)?.[1];
    if (!version || (path.startsWith('/api/') && !path.startsWith('/api/v1/'))) continue;
    if (path.startsWith('/functions/') && item['x-masarx-surface'] !== 'public') continue;
    for (const [method, op] of Object.entries(item)) {
      if (!METHODS.has(method) || 'x-masarx-pack' in op) continue;
      if ([item, op].some(row => 'x-masarx-surface' in row && row['x-masarx-surface'] !== 'public')) continue;
      const id = op.operationId;
      const statuses = Object.keys(op.responses || {});
      if (typeof id !== 'string' || !id.trim() || ids.has(id) || !statuses.length) throw new Error(`Invalid or duplicate operation: ${method} ${path} (${id})`);
      const security = op.security ?? spec.security ?? [];
      for (const key of security.flatMap(Object.keys)) if (!Object.hasOwn(schemes, key)) throw new Error(`${id}: unknown security scheme ${key}`);
      ids.add(id);
      operations.push({
        operation_id: id, edge_function: op['x-masarx-edge-function'] ?? null, method: method.toUpperCase(), path, version,
        surface: 'public', published: true, response_statuses: statuses, security,
        auth_mode: op['x-masarx-auth-mode'] ?? null, auth_scheme: op['x-masarx-auth-scheme'] ?? null,
        tenant_boundary: 'tenant-and-role-scoped', deprecated: op.deprecated === true,
        sunset: op['x-masarx-sunset'] ?? null, deprecation_link: op['x-masarx-deprecation-link'] ?? null,
      });
    }
  }
  return operations;
}

function buildManifest(spec) {
  return {
    manifest_version: '1.2', generated_from: 'docs/api/openapi.json',
    visibility: 'public',
    versioning: {
      strategy: 'URL path prefix', current: 'v1',
      compatibility: 'Existing v1 operations remain available during the published sunset window.',
      deprecation_headers: ['Deprecation', 'Sunset', 'Link; rel="deprecation"'], policy: 'docs/api/versioning.md',
    },
    operations: buildOperations(spec),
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

function applyOpenApi(spec, entries) {
  const out = structuredClone(spec);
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
  for (const scheme of ['WebhookPathToken', 'GatewayBearer', 'GatewayHeader', 'GatewayQueryToken', 'GatewayPathToken']) delete out.components.securitySchemes[scheme];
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
  const manifest = buildManifest(out);
  const digestInput = JSON.stringify(manifest.operations);
  out['x-masarx-catalog-digest'] = crypto.createHash('sha256').update(digestInput).digest('hex').slice(0, 16);
  const versionInput = structuredClone(out);
  delete versionInput.info.version;
  out.info.version = `contract-${crypto.createHash('sha256').update(stableStringify(versionInput), 'utf8').digest('hex').slice(0, 12)}`;
  return { out, manifest };
}

function buildLlms(manifest) {
  const lines = [
    '# MasarX Public API', '', '> Machine-readable API context for AI assistants and SDK tooling.', '',
    '## Canonical references', '- OpenAPI 3.1: [openapi.json](./openapi.json)', '- Operation manifest: [operation-manifest.json](./operation-manifest.json)', '- Versioning and sunset policy: [versioning.md](./versioning.md)', '',
    '## Boundaries', '- Use the `/v1` contract for new integrations. Compatibility operations are provider adapters and can be sunset with the policy above.', '- Every tenant-scoped request is authorized on the server. Do not infer access from a client-provided tenant or organization identifier.', '- Browser-only and platform-internal operations are intentionally absent from this public catalog.', '- Arabic and English clients use the same JSON shapes. Set the preferred locale through the existing request or account settings contract.', '', '## Published operations',
  ];
  for (const operation of manifest.operations) lines.push(`- ${operation.method} ${operation.path} — ${operation.operation_id} (${operation.surface})`);
  lines.push('', '## العربية', 'استخدم عقد `/v1` للتكاملات الجديدة. تحافظ المنصة على عزل المستأجر والصلاحيات على الخادم، وتدعم العربية والإنجليزية بنفس أشكال JSON.', '');
  return lines.join('\n');
}

function buildSurfaceDoc(entries) {
  const lines = ['# Public API surface', '', '> Generated from `config/edge/functions.json`. Browser-only and internal classifications remain in the private audit artifact.', '', '| Edge Function | Surface | Route | Auth | Published | English boundary | الحد العربي |', '| --- | --- | --- | --- | --- | --- | --- |'];
  for (const entry of entries) {
    for (const route of listRoutes(entry)) {
      if (!isPublished(entry, route)) continue;
      lines.push(`| \`${entry.name}\` | ${entry.surface} | \`${route.path}\` | ${entry.auth_mode} | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |`);
    }
  }
  lines.push('', 'Browser-only and internal routes are omitted from all public artifacts. Their full classification is retained in `config/edge/public-surface-audit.json` for private audit and drift checks.');
  return `${lines.join('\n')}\n`;
}

function buildArtifacts(entries, spec) {
  const { out, manifest } = applyOpenApi(spec, entries);
  return { openapi: stableStringify(out), manifest: stableStringify(manifest), llms: buildLlms(manifest), surfaceDoc: buildSurfaceDoc(entries), audit: stableStringify(buildAudit(entries)) };
}

function checkSource(entries) {
  const failures = sourceInventory.checkSourceAgainstRegistry({ functions: entries });
  if (failures.length) throw new Error(`Source/catalog drift detected:\n- ${failures.join('\n- ')}`);
}

function main(argv = process.argv.slice(2)) {
  const entries = loadRegistry();
  checkSource(entries);
  const artifacts = buildArtifacts(entries, readJson(OPENAPI_PATH));
  const files = { openapi: OPENAPI_PATH, manifest: MANIFEST_PATH, llms: LLMS_PATH, surfaceDoc: SURFACE_DOC_PATH, audit: AUDIT_PATH };
  for (const [key, file] of Object.entries(files)) writeOrCheck(file, artifacts[key], argv.includes('--check'));
  console.log(`[public-api-catalog] ${JSON.parse(artifacts.manifest).operations.length} public operations.`);
}

if (require.main === module) {
  try { main(); } catch (error) { console.error(`[public-api-catalog] FAILED: ${error.message}`); process.exit(1); }
}

module.exports = {
  SURFACES, METHODS, loadRegistry, listRoutes, isPublished, operationId, resolvedAuthScheme, readJson,
  parseUtcDate, validateVersionedLink, writeOrCheck, buildOperation, buildOperations, buildManifest, buildAudit,
  applyOpenApi, buildLlms, buildSurfaceDoc, buildArtifacts, checkSource, main,
};
