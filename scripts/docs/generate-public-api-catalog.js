#!/usr/bin/env node
/* eslint-disable no-console */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const REGISTRY_PATH = path.join(ROOT, 'config', 'edge', 'functions.json');
const OPENAPI_PATH = path.join(ROOT, 'docs', 'api', 'openapi.json');
const MANIFEST_PATH = path.join(ROOT, 'docs', 'api', 'operation-manifest.json');
const LLMS_PATH = path.join(ROOT, 'docs', 'api', 'llms.txt');
const SURFACE_DOC_PATH = path.join(ROOT, 'docs', 'api', 'public-surface.md');
const SURFACES = new Set(['public', 'compatibility', 'browser-only', 'internal']);
const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace']);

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
  // Keep the repository's existing OpenAPI artifact line ending so adding a
  // catalog operation does not turn every pre-existing generated line into a
  // review diff. Drift comparisons normalize both forms above.
  const output = filePath === OPENAPI_PATH ? content.replace(/\n/g, '\r\n') : content;
  fs.writeFileSync(filePath, output, 'utf8');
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
    const route = entry.route;
    if (!route || typeof route.path !== 'string' || !route.path.startsWith('/')) throw new Error(`${entry.name}: route.path is required`);
    if (!Array.isArray(route.methods) || route.methods.length === 0) throw new Error(`${entry.name}: route.methods is required`);
    for (const method of route.methods) {
      if (!METHODS.has(String(method).toLowerCase())) throw new Error(`${entry.name}: invalid route method ${method}`);
    }
    if (route.version !== 'v1') throw new Error(`${entry.name}: route.version must be v1`);
    if (typeof route.deprecated !== 'boolean') throw new Error(`${entry.name}: route.deprecated must be boolean`);
    if (route.deprecated && typeof route.sunset !== 'string') throw new Error(`${entry.name}: deprecated routes need a sunset date`);
  }
  return registry.functions.map((sourceEntry) => ({
    ...sourceEntry,
    ...(catalogByName.get(sourceEntry.name) || {}),
  }));
}

function operationId(entry, method) {
  return `edge_${entry.name.replace(/[^a-z0-9]+/gi, '_')}_${method.toLowerCase()}`;
}

function isPublished(entry) {
  return entry.enabled !== false && entry.surface !== 'internal';
}

function responseSchema() {
  return { type: 'object', additionalProperties: true };
}

function buildOperation(entry, method) {
  const auth = entry.auth_mode === 'supabase_jwt';
  const deprecationHeaders = entry.route.deprecated ? {
    headers: {
      Deprecation: { schema: { type: 'string', const: 'true' }, description: 'This operation is deprecated.' },
      Sunset: { schema: { type: 'string', format: 'date-time' }, description: 'UTC date after which removal is allowed.' },
      Link: { schema: { type: 'string' }, description: 'Link to the deprecation explanation.' },
    },
  } : {};
  const pathParameters = Array.from(entry.route.path.matchAll(/{([A-Za-z0-9_]+)}/g), (match) => ({
    name: match[1], in: 'path', required: true, schema: { type: 'string' },
  }));
  return {
    tags: [entry.surface === 'compatibility' ? 'Compatibility' : entry.surface === 'browser-only' ? 'Browser and mobile' : 'Edge API'],
    operationId: operationId(entry, method),
    summary: `${entry.name} Edge Function`,
    description: `${entry.route.description} English and Arabic clients receive the same versioned contract. Tenant, client, and role boundaries are enforced server-side.`,
    ...(auth ? { security: [{ SupabaseJWT: [] }] } : {}),
    ...(pathParameters.length ? { parameters: pathParameters } : {}),
    ...(['post', 'put', 'patch'].includes(method.toLowerCase()) ? {
      requestBody: { required: false, content: { 'application/json': { schema: responseSchema() } } },
    } : {}),
    responses: {
      '200': { description: 'Request accepted or completed.', content: { 'application/json': { schema: responseSchema() } }, ...deprecationHeaders },
      '400': { description: 'The request is invalid.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }, ...deprecationHeaders },
      '401': { description: 'Authentication is missing or invalid.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }, ...deprecationHeaders },
      '403': { description: 'The caller is not allowed to use this tenant-scoped operation.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }, ...deprecationHeaders },
      '429': { description: 'Rate limit exceeded. Retry after the response headers permit.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }, ...deprecationHeaders },
    },
    'x-masarx-surface': entry.surface,
    'x-masarx-edge-function': entry.name,
    'x-masarx-api-version': entry.route.version,
    ...(entry.route.deprecated ? {
      deprecated: true,
      'x-masarx-sunset': entry.route.sunset,
    } : {}),
  };
}

function buildManifest(entries) {
  const operations = entries.flatMap((entry) => entry.route.methods.map((method) => ({
    operation_id: operationId(entry, method),
    edge_function: entry.name,
    method: String(method).toUpperCase(),
    path: entry.route.path,
    version: entry.route.version,
    surface: entry.surface,
    published: isPublished(entry),
    auth_mode: entry.auth_mode,
    tenant_boundary: entry.surface === 'internal' ? 'platform-only' : 'tenant-and-role-scoped',
    deprecated: entry.route.deprecated,
    sunset: entry.route.sunset,
  })));
  return {
    manifest_version: '1.0',
    generated_from: 'config/edge/functions.json',
    versioning: {
      strategy: 'URL path prefix',
      current: 'v1',
      compatibility: 'Existing v1 operations remain available during the published sunset window.',
      deprecation_headers: ['Deprecation', 'Sunset', 'Link; rel="deprecation"'],
      policy: 'docs/api/versioning.md',
    },
    operations,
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
    type: 'http', scheme: 'bearer', bearerFormat: 'JWT',
    description: 'Supabase access token. Authorization and tenant isolation are enforced server-side.',
  };
  out.paths = out.paths || {};
  for (const entry of entries.filter(isPublished)) {
    out.paths[entry.route.path] = out.paths[entry.route.path] || {};
    for (const method of entry.route.methods) {
      const key = String(method).toLowerCase();
      out.paths[entry.route.path][key] = buildOperation(entry, method);
    }
    out.paths[entry.route.path]['x-masarx-surface'] = entry.surface;
  }
  const digestInput = JSON.stringify(manifest.operations);
  out['x-masarx-catalog-digest'] = crypto.createHash('sha256').update(digestInput).digest('hex').slice(0, 16);
  return out;
}

function buildLlms(manifest) {
  const published = manifest.operations.filter((operation) => operation.published);
  const lines = [
    '# MasarX Public API',
    '',
    '> Machine-readable API context for AI assistants and SDK tooling.',
    '',
    '## Canonical references',
    '- OpenAPI 3.1: [openapi.json](./openapi.json)',
    '- Operation manifest: [operation-manifest.json](./operation-manifest.json)',
    '- Versioning and sunset policy: [versioning.md](./versioning.md)',
    '- Surface classification: [public-surface.md](./public-surface.md)',
    '',
    '## Boundaries',
    '- Use the `/v1` contract for new integrations. Compatibility operations are provider adapters and can be sunset with the policy above.',
    '- Every tenant-scoped request is authorized on the server. Do not infer access from a client-provided tenant or organization identifier.',
    '- Browser-only operations require an allowed application origin and are not server-to-server SDK operations.',
    '- Arabic and English clients use the same JSON shapes. Set the preferred locale through the existing request or account settings contract.',
    '',
    '## Published operations',
  ];
  for (const operation of published) {
    lines.push(`- ${operation.method} ${operation.path} — ${operation.operation_id} (${operation.surface})`);
  }
  lines.push('', '## العربية', 'استخدم عقد `/v1` للتكاملات الجديدة. تحافظ المنصة على عزل المستأجر والصلاحيات على الخادم، وتدعم العربية والإنجليزية بنفس أشكال JSON.', '');
  return `${lines.join('\n')}\n`;
}

function buildSurfaceDoc(entries) {
  const lines = [
    '# Public API surface classification', '',
    '> Generated from `config/edge/functions.json`. Run `npm run docs:api:generate` after changing an Edge Function route.', '',
    '| Edge Function | Surface | Route | Auth | Published | English boundary | الحد العربي |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const entry of entries) {
    const boundary = entry.surface === 'internal' ? 'Platform-only' : entry.surface === 'browser-only' ? 'Allowed browser/mobile origin' : entry.surface === 'compatibility' ? 'Compatibility adapter' : 'Tenant and role scoped';
    const ar = entry.surface === 'internal' ? 'للمنصة فقط' : entry.surface === 'browser-only' ? 'مصدر متصفح أو تطبيق مسموح' : entry.surface === 'compatibility' ? 'مسار توافق' : 'محدد بالمستأجر والصلاحية';
    lines.push(`| \`${entry.name}\` | ${entry.surface} | \`${entry.route.path}\` | ${entry.auth_mode} | ${isPublished(entry) ? 'yes' : 'no'} | ${boundary} | ${ar} |`);
  }
  lines.push('', 'Internal routes are deliberately excluded from `openapi.json`. A route may be published without being anonymous because its Edge Function and downstream RLS still enforce authorization.');
  return `${lines.join('\n')}\n`;
}

function buildArtifacts(entries, spec) {
  const manifest = buildManifest(entries);
  return {
    openapi: stableStringify(applyOpenApi(spec, entries, manifest)),
    manifest: stableStringify(manifest),
    llms: buildLlms(manifest),
    surfaceDoc: buildSurfaceDoc(entries),
  };
}

function parseArgs(argv) {
  return { check: argv.includes('--check') };
}

function main(argv = process.argv.slice(2)) {
  const { check } = parseArgs(argv);
  const entries = loadRegistry();
  const manifest = buildManifest(entries);
  const artifacts = buildArtifacts(entries, readJson(OPENAPI_PATH));
  writeOrCheck(OPENAPI_PATH, artifacts.openapi, check);
  writeOrCheck(MANIFEST_PATH, artifacts.manifest, check);
  writeOrCheck(LLMS_PATH, artifacts.llms, check);
  writeOrCheck(SURFACE_DOC_PATH, artifacts.surfaceDoc, check);
  console.log(`[public-api-catalog] ${check ? 'OK' : 'Wrote'} ${manifest.operations.length} operations (${manifest.operations.filter((operation) => operation.published).length} published).`);
}

if (require.main === module) {
  try { main(); } catch (error) { console.error(`[public-api-catalog] FAILED: ${error.message}`); process.exit(1); }
}

module.exports = {
  SURFACES,
  loadRegistry,
  isPublished,
  operationId,
  writeOrCheck,
  buildManifest,
  applyOpenApi,
  buildLlms,
  buildSurfaceDoc,
  buildArtifacts,
  main,
};
