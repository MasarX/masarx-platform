const fs = require('fs');
const os = require('os');
const path = require('path');

const catalog = require('../../../scripts/docs/generate-public-api-catalog');

const root = path.join(__dirname, '..', '..', '..');
const registryPath = path.join(root, 'config', 'edge', 'functions.json');
const openapiPath = path.join(root, 'docs', 'api', 'openapi.json');
const manifestPath = path.join(root, 'docs', 'api', 'operation-manifest.json');

describe('public API catalog', () => {
  test('classifies every enabled Edge Function and publishes every non-internal route', () => {
    const entries = catalog.loadRegistry(registryPath);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const spec = JSON.parse(fs.readFileSync(openapiPath, 'utf8'));
    const registryOperations = entries.flatMap((entry) => entry.route.methods.map((method) => ({ entry, method })));

    expect(registryOperations).toHaveLength(manifest.operations.length);
    expect(new Set(entries.map((entry) => entry.surface))).toEqual(new Set(['public', 'compatibility', 'browser-only', 'internal']));
    for (const { entry, method } of registryOperations) {
      const operation = manifest.operations.find((item) => item.edge_function === entry.name && item.method === method);
      expect(operation).toEqual(expect.objectContaining({
        path: entry.route.path,
        surface: entry.surface,
        published: entry.surface !== 'internal',
      }));
      const pathItem = spec.paths[entry.route.path];
      if (entry.surface === 'internal') {
        expect(pathItem).toBeUndefined();
      } else {
        expect(pathItem[String(method).toLowerCase()]).toEqual(expect.objectContaining({
          operationId: operation.operation_id,
          'x-masarx-surface': entry.surface,
        }));
      }
    }
  });

  test('renders deterministic English and Arabic references from the same manifest', () => {
    const entries = catalog.loadRegistry(registryPath);
    const artifacts = catalog.buildArtifacts(entries, JSON.parse(fs.readFileSync(openapiPath, 'utf8')));
    expect(artifacts.manifest).toBe(fs.readFileSync(manifestPath, 'utf8'));
    expect(artifacts.llms).toContain('## العربية');
    expect(artifacts.surfaceDoc).toContain('| الحد العربي |');
    expect(artifacts.openapi.replace(/\r\n/g, '\n')).toBe(fs.readFileSync(openapiPath, 'utf8').replace(/\r\n/g, '\n'));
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
