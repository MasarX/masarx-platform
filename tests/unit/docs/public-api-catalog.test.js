const fs = require('fs');
const os = require('os');
const path = require('path');

const catalog = require('../../../scripts/docs/generate-public-api-catalog');
const source = require('../../../scripts/docs/public-api-source');
const edge = require('../../../scripts/edge/functions-registry');

const root = path.join(__dirname, '..', '..', '..');
const registryPath = path.join(root, 'config', 'edge', 'functions.json');
const openapiPath = path.join(root, 'docs', 'api', 'openapi.json');
const manifestPath = path.join(root, 'docs', 'api', 'operation-manifest.json');
const auditPath = path.join(root, 'config', 'edge', 'public-surface-audit.json');

describe('public API catalog', () => {
  test('publishes only public operations while retaining private audit classification', () => {
    const entries = catalog.loadRegistry(registryPath);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const audit = JSON.parse(fs.readFileSync(auditPath, 'utf8'));
    const spec = JSON.parse(fs.readFileSync(openapiPath, 'utf8'));
    const publicOperations = entries.flatMap((entry) => catalog.listRoutes(entry).flatMap((route) => route.methods.map((method) => ({ entry, route, method })))).filter(({ entry, route }) => catalog.isPublished(entry, route));

    expect(manifest.operations).toHaveLength(publicOperations.length);
    expect(audit.entries).toHaveLength(entries.flatMap((entry) => catalog.listRoutes(entry)).length);
    expect(new Set(audit.entries.map((entry) => entry.surface))).toEqual(new Set(['public', 'compatibility', 'browser-only', 'internal']));
    expect(manifest.operations.every((operation) => operation.surface === 'public')).toBe(true);
    for (const { entry, route, method } of publicOperations) {
      const operation = manifest.operations.find((item) => item.edge_function === entry.name && item.method === method && item.path === route.path);
      expect(operation).toEqual(expect.objectContaining({ path: route.path, surface: entry.surface, published: true }));
      expect(spec.paths[route.path][String(method).toLowerCase()]).toEqual(expect.objectContaining({ operationId: operation.operation_id, 'x-masarx-surface': entry.surface }));
    }
    for (const auditEntry of audit.entries.filter((entry) => entry.surface !== 'public')) {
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
    expect(artifacts.llms).toMatch(/\S\n$/);
    expect(artifacts.llms).not.toContain('browser-only');
    expect(artifacts.surfaceDoc).not.toContain('| browser-only |');
    expect(artifacts.openapi.replace(/\r\n/g, '\n')).toBe(fs.readFileSync(openapiPath, 'utf8').replace(/\r\n/g, '\n'));
  });

  test('maps webhook and gateway token auth to OpenAPI requirements', () => {
    const entries = catalog.loadRegistry(registryPath);
    const spec = JSON.parse(fs.readFileSync(openapiPath, 'utf8'));
    expect(spec.paths['/functions/v1/webhook-receiver'].post.security).toEqual(expect.arrayContaining([{ WebhookBearer: [] }, { WebhookHeader: [] }]));
    expect(spec.paths['/functions/v1/api-gateway']).toBeUndefined();
    expect(spec.components.securitySchemes.GatewayBearer).toBeUndefined();
    expect(catalog.buildOperations(entries).filter((operation) => operation.edge_function === 'api-gateway')).toHaveLength(0);
    const webhookSubroute = catalog.buildOperations(entries).find((operation) => operation.operation_id === 'edge_webhook_receiver_legacy_token_post');
    expect(webhookSubroute).toBeDefined();
    expect(webhookSubroute.auth_scheme).toBe('webhook');
    const gatewaySubroute = catalog.buildOperations(entries, { includePrivate: true }).find((operation) => operation.operation_id === 'edge_api_gateway_upstream_get');
    expect(gatewaySubroute.auth_scheme).toBe('gateway');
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

  const probe = { name: 'healthz', auth_mode: 'public_no_jwt', enabled: true };
  const route = { path: '/functions/v1/healthz', methods: ['GET', 'HEAD', 'OPTIONS'], version: 'v1',
    auth: probe.auth_mode, deprecated: false, sunset: null, description: 'Operational liveness and readiness probes for platform monitoring.' };
  const row = { name: probe.name, surface: 'internal', route };
  const inline = { ...probe, ...row };

  test('resolves inline healthz alongside split entries without publishing private routes', () => {
    const functionsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-'));
    try {
      fs.mkdirSync(path.join(functionsRoot, probe.name));
      fs.writeFileSync(path.join(functionsRoot, probe.name, 'index.ts'), 'if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) return;');
      expect(source.checkSourceAgainstRegistry({ functions: [inline] }, { functionsRoot })).toEqual([]);
      expect(source.checkSourceAgainstRegistry({ functions: [probe], public_api_catalog: [row] }, { functionsRoot })).toEqual([]);
      const file = path.join(functionsRoot, 'registry.json');
      const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      registry.functions.push(inline);
      fs.writeFileSync(file, JSON.stringify(registry));
      const entries = catalog.loadRegistry(file);
      expect(entries.at(-1)).toEqual(inline);
      expect(edge.loadRegistry(file, { strict: true, includeCatalogMetadata: true }).at(-1)).toEqual({
        name: probe.name, enabled: true, authMode: probe.auth_mode, surface: row.surface, route,
      });
      const { audit, ...published } = catalog.buildArtifacts(entries, {});
      expect(JSON.parse(audit).entries.at(-1)).toMatchObject({ edge_function: probe.name, methods: route.methods, published: false });
      expect(JSON.stringify(published)).not.toMatch(/healthz|label-designer-assets/);
      expect(catalog.buildSurfaceDoc([{ ...inline, enabled: false, surface: 'public' }])).not.toContain(route.path);
      expect(catalog.buildSurfaceDoc([{ ...inline, surface: 'public', route: { ...route, published: false } }])).not.toContain(route.path);
    } finally {
      fs.rmSync(functionsRoot, { recursive: true, force: true });
    }
  });

  test.each([
    [[probe], [], 'missing'],
    [[inline, inline], [], 'duplicate function'],
    [[probe], [row, row], 'duplicate public_api_catalog'],
    [[inline], [row], 'conflicting'],
    [[inline], [{ ...row, surface: 'public' }], 'conflicting'],
    [[], [row], 'orphaned'],
    [[probe], null, 'public_api_catalog[]'],
    [[probe], [null], 'invalid public_api_catalog'],
    [[probe], [{ ...row, auth_mode: 'supabase_jwt' }], 'invalid public_api_catalog'],
    [[probe], [{ ...row, enabled: false }], 'invalid public_api_catalog'],
    [[probe], [{ ...row, route: { ...route, auth: 'supabase_jwt' } }], 'route.auth conflicts'],
    [[{ ...inline, route: { ...route, auth_mode: 'supabase_jwt' } }], [], 'invalid route override'],
    [[{ ...inline, route: { ...route, methods: ['GET', 'get'] } }], [], 'duplicate operation'],
    [[{ ...inline, route: { ...route, methods: [] } }], [], 'route.methods'],
    [[{ ...inline, route: { ...route, subroutes: {} } }], [], 'invalid route list'],
  ])('rejects invalid registry %#', (functions, public_api_catalog, reason) => {
    const registry = { functions, public_api_catalog };
    expect(() => edge.resolveCatalog(registry)).toThrow(reason);
    expect(source.checkSourceAgainstRegistry(registry)).toEqual([expect.stringContaining(reason)]);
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
