const fs = require('fs');
const os = require('os');
const path = require('path');

const catalog = require('../../../scripts/docs/generate-public-api-catalog');
const source = require('../../../scripts/docs/public-api-source');

const root = path.join(__dirname, '..', '..', '..');
const registryPath = path.join(root, 'config', 'edge', 'functions.json');
const openapiPath = path.join(root, 'docs', 'api', 'openapi.json');
const manifestPath = path.join(root, 'docs', 'api', 'operation-manifest.json');
const auditPath = path.join(root, 'config', 'edge', 'public-surface-audit.json');

describe('public API catalog', () => {
  test('publishes only public and compatibility operations while retaining private audit classification', () => {
    const entries = catalog.loadRegistry(registryPath);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const audit = JSON.parse(fs.readFileSync(auditPath, 'utf8'));
    const spec = JSON.parse(fs.readFileSync(openapiPath, 'utf8'));
    const publicOperations = entries.flatMap((entry) => catalog.listRoutes(entry).flatMap((route) => route.methods.map((method) => ({ entry, route, method })))).filter(({ entry, route }) => catalog.isPublished(entry, route));

    expect(manifest.operations).toHaveLength(publicOperations.length);
    expect(audit.entries).toHaveLength(entries.flatMap((entry) => catalog.listRoutes(entry)).length);
    expect(new Set(audit.entries.map((entry) => entry.surface))).toEqual(new Set(['public', 'compatibility', 'browser-only', 'internal']));
    for (const { entry, route, method } of publicOperations) {
      const operation = manifest.operations.find((item) => item.edge_function === entry.name && item.method === method && item.path === route.path);
      expect(operation).toEqual(expect.objectContaining({ path: route.path, surface: entry.surface, published: true }));
      expect(spec.paths[route.path][String(method).toLowerCase()]).toEqual(expect.objectContaining({ operationId: operation.operation_id, 'x-masarx-surface': entry.surface }));
    }
    for (const auditEntry of audit.entries.filter((entry) => !['public', 'compatibility'].includes(entry.surface))) {
      expect(manifest.operations.some((item) => item.edge_function === auditEntry.edge_function)).toBe(false);
      expect(spec.paths[auditEntry.route]).toBeUndefined();
    }
  });

  test('renders deterministic references from the same public manifest', () => {
    const entries = catalog.loadRegistry(registryPath);
    const artifacts = catalog.buildArtifacts(entries, JSON.parse(fs.readFileSync(openapiPath, 'utf8')));
    expect(artifacts.manifest).toBe(fs.readFileSync(manifestPath, 'utf8'));
    expect(artifacts.audit).toBe(fs.readFileSync(auditPath, 'utf8'));
    expect(artifacts.llms).toContain('## Published operations');
    expect(artifacts.llms).not.toContain('browser-only');
    expect(artifacts.surfaceDoc).not.toContain('| browser-only |');
    expect(artifacts.openapi.replace(/\r\n/g, '\n')).toBe(fs.readFileSync(openapiPath, 'utf8').replace(/\r\n/g, '\n'));
  });

  test('maps webhook and gateway token auth to OpenAPI requirements', () => {
    const spec = JSON.parse(fs.readFileSync(openapiPath, 'utf8'));
    expect(spec.paths['/functions/v1/webhook-receiver'].post.security).toEqual(expect.arrayContaining([{ WebhookBearer: [] }, { WebhookHeader: [] }]));
    expect(spec.paths['/functions/v1/api-gateway'].get.security).toEqual(expect.arrayContaining([{ GatewayBearer: [] }, { GatewayHeader: [] }]));
  });

  test('fails closed on source/catalog drift', () => {
    const entries = catalog.loadRegistry(registryPath);
    const broken = entries.map((entry) => entry.name === 'marketing-lead-intake' ? { ...entry, route: { ...entry.route, methods: ['POST'], subroutes: [] }, } : entry);
    expect(() => catalog.checkSource(broken)).toThrow('source accepts GET');
    expect(source.extractSourceMethods(source.readSource('driver-application-status'))).toEqual(['GET', 'POST']);
  });

  test('validates UTC sunset and versioned deprecation links', () => {
    expect(catalog.parseUtcDate('2027-01-01T00:00:00Z', 'sunset').toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(() => catalog.parseUtcDate('2027-01-01T00:00:00+04:00', 'sunset')).toThrow('UTC');
    expect(() => catalog.validateVersionedLink('/docs/deprecation')).toThrow('versioned path');
    expect(catalog.validateVersionedLink('/v1/deprecation')).toBe('/v1/deprecation');
  });

  test('fails closed on undocumented route metadata', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-public-api-'));
    try {
      const file = path.join(temp, 'artifact.json');
      fs.writeFileSync(file, '{}\n');
      expect(() => catalog.writeOrCheck(file, '{"ok":true}\n', true)).toThrow('Drift detected');
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  test('rejects an invalid or incomplete surface classification', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-public-api-'));
    try {
      const file = path.join(temp, 'functions.json');
      fs.writeFileSync(file, JSON.stringify({ functions: [{ name: 'missing-surface', route: { path: '/x', methods: ['POST'], version: 'v1', deprecated: false, sunset: null } }] }));
      expect(() => catalog.loadRegistry(file)).toThrow('surface must be public, compatibility, browser-only, or internal');
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
