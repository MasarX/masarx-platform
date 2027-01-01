const fs = require('fs');
const os = require('os');
const path = require('path');

const catalog = require('../../../scripts/docs/generate-public-api-catalog');
const source = require('../../../scripts/docs/public-api-source');
const edge = require('../../../scripts/edge/functions-registry');
const sdk = require('../../../scripts/api/generate-sdk.cjs');
const root = path.join(__dirname, '..', '..', '..');
const openapiPath = path.join(root, 'docs', 'api', 'openapi.json');
const manifestPath = path.join(root, 'docs', 'api', 'operation-manifest.json');
const auditPath = path.join(root, 'config', 'edge', 'public-surface-audit.json');

describe('public API catalog', () => {
  let functionsRoot;
  beforeAll(() => { functionsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-')); });
  afterAll(() => fs.rmSync(functionsRoot, { recursive: true, force: true }));
  const entries = catalog.loadRegistry();
  const manifest = catalog.readJson(manifestPath);
  const spec = catalog.readJson(openapiPath);
  const artifacts = catalog.buildArtifacts(entries, spec);
  test('publishes only public operations while retaining private audit classification', () => {
    const audit = JSON.parse(fs.readFileSync(auditPath, 'utf8'));
    const publicOperations = entries.flatMap((entry) => catalog.listRoutes(entry).flatMap((route) => route.methods.map((method) => ({ entry, route, method })))).filter(({ entry, route }) => catalog.isPublished(entry, route));

    expect(manifest.operations.filter(op => op.edge_function)).toHaveLength(publicOperations.length);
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
    expect(artifacts.manifest).toBe(fs.readFileSync(manifestPath, 'utf8'));
    expect(artifacts.audit).toBe(fs.readFileSync(auditPath, 'utf8'));
    expect(artifacts.llms).toContain('## Published operations');
    expect(artifacts.llms).toMatch(/\S\n$/);
    expect(artifacts.llms).not.toContain('browser-only');
    expect(artifacts.surfaceDoc).not.toContain('| browser-only |');
    expect(artifacts.openapi.replace(/\r\n/g, '\n')).toBe(fs.readFileSync(openapiPath, 'utf8').replace(/\r\n/g, '\n'));
  });

  test('publishes every OpenAPI method, path and status in deterministic SDK and documentation outputs', () => {
    const schema = sdk.generate({}, manifest, spec);
    expect(schema).toBe(fs.readFileSync(path.join(root, 'packages/api-sdk/src/generated/schema.d.ts'), 'utf8'));
    expect(artifacts.llms).toBe(fs.readFileSync(path.join(root, 'docs/api/llms.txt'), 'utf8'));
    const ids = [];
    for (const [url, item] of Object.entries(spec.paths)) for (const [verb, op] of Object.entries(item)) {
      if (!op.operationId) continue;
      ids.push(op.operationId);
      const method = verb.toUpperCase();
      const statuses = Object.keys(op.responses);
      expect(manifest.operations).toContainEqual(expect.objectContaining({ operation_id: op.operationId, method, path: url, response_statuses: statuses }));
      expect(artifacts.llms).toContain(`- ${method} ${url} — ${op.operationId} (public)`);
      const type = schema.split(`  "${op.operationId}": {`)[1].split('\n  };')[0];
      expect(type).toContain(`method: '${verb}';`);
      expect(type).toContain(`path: "${url}";`);
      expect([...type.matchAll(/^      (\d+):/gm)].map(match => match[1])).toEqual(statuses);
    }
    expect(ids).toEqual(expect.arrayContaining(['postWebhook', 'client_api_create_shipment', 'client_api_read_shipment']));
    expect(manifest.operations.map(op => op.operation_id)).toEqual(ids);
  });

  test('excludes private operations and provider mirrors from the SDK inventory', () => {
    const op = spec.paths['/v1/webhook'].post;
    expect(catalog.buildOperations({ paths: {
      '/api/mirror': { post: op }, '/v1/internal': { post: { ...op, 'x-masarx-surface': 'internal' } },
      '/api/v1/mirror': { post: { ...op, 'x-masarx-pack': 'provider' } }, '/v1/ui': { 'x-masarx-surface': 'browser-only', post: op },
    } })).toEqual([]);
    expect(() => sdk.generate({}, { operations: manifest.operations.slice(1) }, spec)).toThrow('differs');
  });

  test('keeps legacy path authentication explicit and all security schemes valid and resolvable', () => {
    const schemes = spec.components.securitySchemes;
    for (const scheme of Object.values(schemes)) if (scheme.type === 'apiKey') expect(['header', 'query', 'cookie']).toContain(scheme.in);
    for (const op of manifest.operations) for (const key of op.security.flatMap(Object.keys)) expect(schemes[key]).toBeDefined();
    const legacy = spec.paths['/functions/v1/webhook-receiver/{token}'].post;
    expect(legacy.parameters).toContainEqual(expect.objectContaining({ name: 'token', in: 'path', required: true, description: expect.stringContaining('authenticates') }));
    expect(legacy.security).toEqual([...spec.paths['/functions/v1/webhook-receiver'].post.security, {}]);
    expect(() => catalog.buildOperations({ ...spec, components: {} })).toThrow('unknown security scheme');
    const invalid = { ...schemes, Bad: { type: 'apiKey', in: 'path', name: 'token' } };
    expect(() => catalog.buildOperations({ ...spec, components: { securitySchemes: invalid } })).toThrow('Invalid apiKey location');
    expect(artifacts.openapi).not.toContain('WebhookPathToken');
    expect(spec.paths['/functions/v1/webhook-receiver'].post.security).toEqual(expect.arrayContaining([{ WebhookBearer: [] }, { WebhookHeader: [] }]));
    expect(spec.paths['/functions/v1/api-gateway']).toBeUndefined();
    expect(schemes.GatewayBearer).toBeUndefined();
    expect(manifest.operations.find(op => op.operation_id === legacy.operationId).auth_scheme).toBe('webhook');
    const gateway = entries.find(entry => entry.name === 'api-gateway');
    expect(catalog.resolvedAuthScheme(gateway, gateway.route.subroutes[0])).toBe('gateway');
  });

  test('webhook aliases inherit the canonical responses, including quota headers and problem details', () => {
    const input = structuredClone(spec);
    const responses = input.paths['/v1/webhook'].post.responses;
    const hidden = structuredClone(spec);
    hidden.paths['/v1/webhook'].post['x-masarx-surface'] = 'internal';
    expect(() => catalog.applyOpenApi(hidden, entries)).toThrow('invalid public response source');
    expect(responses['202']).toBeDefined();
    expect(responses['429'].headers['Retry-After']).toBeDefined();
    const quota = ['RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset', 'Retry-After'];
    const headers = Object.fromEntries(quota.map(key => [key, { schema: { type: 'integer' } }]));
    for (const item of [input.paths['/v1/webhook'].post, input.paths['/api/v1/shipments'].post, input.paths['/api/v1/shipments/{reference}'].get]) {
      item.responses[429].headers = headers;
      for (const [status, response] of Object.entries(item.responses)) if (+status >= 400) {
        response.content = { 'application/problem+json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } };
      }
    }
    const aliases = structuredClone(entries);
    const webhook = aliases.find(entry => entry.name === 'webhook-receiver');
    for (const route of catalog.listRoutes(webhook)) Object.assign(route, { deprecated: true, sunset: '2027-01-01T00:00:00Z', deprecation_link: '/v1/policy' });
    const { out, manifest } = catalog.applyOpenApi(input, aliases);
    const schema = sdk.generate({}, manifest, out);
    expect(out.paths['/functions/v1/tenant-signup-intake'].post.responses[400].content['application/json'].schema.$ref).toBe('#/components/schemas/LegacyEdgeError');
    for (const path of ['/api/v1/shipments', '/api/v1/shipments/{reference}']) expect(out.paths[path]).toEqual(input.paths[path]);
    for (const suffix of ['', '/{token}']) {
      const path = '/functions/v1/webhook-receiver' + suffix;
      expect(spec.paths[path].post.responses).toEqual(spec.paths['/v1/webhook'].post.responses);
      expect(out.paths[path].post.responses).toMatchObject(responses);
      const type = schema.split(`path: "${path}";`)[1].split('\n  };')[0];
      for (const name of [...quota, 'Deprecation', 'Sunset', 'Link']) expect(type.split('429: ')[1].split('\n')[0]).toContain(name);
      expect(type).toMatch(/429: .*application\/problem\+json/);
    }
    delete webhook.route.response_source;
    expect(() => catalog.applyOpenApi(input, aliases)).toThrow('invalid public response source');
  });

  test('fails closed on source/catalog drift', () => {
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
    const file = path.join(functionsRoot, 'artifact.json');
    fs.writeFileSync(file, '{}\n');
    expect(() => catalog.writeOrCheck(file, '{"ok":true}\n', true)).toThrow('Drift detected');
  });

  const probe = { name: 'healthz', auth_mode: 'public_no_jwt', enabled: true };
  const route = { path: '/functions/v1/healthz', methods: ['GET', 'HEAD', 'OPTIONS'], version: 'v1',
    auth: probe.auth_mode, deprecated: false, sunset: null, description: 'Operational liveness and readiness probes for platform monitoring.' };
  const row = { name: probe.name, surface: 'internal', route };
  const inline = { ...probe, ...row };

  test('resolves inline healthz alongside split entries without publishing private routes', () => {
    const browser = { ...probe, name: 'fixture-browser' };
    const split = { name: browser.name, surface: 'browser-only', route: { ...route, path: `/functions/v1/${browser.name}` } };
    const registry = { functions: [browser, inline], public_api_catalog: [split] };
    for (const { name } of registry.functions) {
      fs.mkdirSync(path.join(functionsRoot, name));
      fs.writeFileSync(path.join(functionsRoot, name, 'index.ts'), 'if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) return;');
    }
    expect(source.checkSourceAgainstRegistry({ functions: [inline] }, { functionsRoot })).toEqual([]);
    expect(source.checkSourceAgainstRegistry({ functions: [probe], public_api_catalog: [row] }, { functionsRoot })).toEqual([]);
    expect(source.checkSourceAgainstRegistry(registry, { functionsRoot })).toEqual([]);
    const file = path.join(functionsRoot, 'registry.json');
    fs.writeFileSync(file, JSON.stringify(registry));
    const entries = catalog.loadRegistry(file);
    expect(entries).toEqual([{ ...browser, ...split }, inline]);
    const deployed = edge.loadRegistry(file, { strict: true, includeCatalogMetadata: true });
    expect(deployed).toEqual([split, row].map(entry => ({ ...entry, enabled: true, authMode: probe.auth_mode })));
    const { audit, ...published } = catalog.buildArtifacts(entries, { info: {}, paths: {}, components: { schemas: {}, securitySchemes: {} } });
    const privateRoute = (edge_function, surface) => ({ edge_function, surface, methods: ['GET', 'HEAD', 'OPTIONS'], published: false });
    expect(JSON.parse(audit).entries).toMatchObject([privateRoute(browser.name, 'browser-only'), privateRoute(probe.name, 'internal')]);
    expect(JSON.stringify(published)).not.toMatch(/healthz|fixture-browser/);
    expect(catalog.buildSurfaceDoc([{ ...inline, enabled: false, surface: 'public' }])).not.toContain(route.path);
    expect(catalog.buildSurfaceDoc([{ ...inline, surface: 'public', route: { ...route, published: false } }])).not.toContain(route.path);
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
    const file = path.join(functionsRoot, 'functions.json');
    fs.writeFileSync(file, JSON.stringify({ functions: [{ name: 'missing-surface', route: { path: '/x', methods: ['POST'], version: 'v1', deprecated: false, sunset: null } }] }));
    expect(() => catalog.loadRegistry(file)).toThrow('surface must be public, compatibility, browser-only, or internal');
  });
});
