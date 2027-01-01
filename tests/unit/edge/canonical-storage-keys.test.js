const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '../../../supabase/functions');
const organizationId = randomUUID();
const foreignKey = `${randomUUID()}/fixture.pdf`;
const asRecord = value => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
let shared;
let cors;

beforeAll(async () => {
  shared = await import('../../../supabase/functions/_shared/mod.mjs');
  cors = await import('../../../supabase/functions/_shared/cors.mjs');
});

function evaluate(source, bindings) {
  const sandboxModule = { exports: {} };
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, { module: sandboxModule, exports: sandboxModule.exports, console, ...shared, ...bindings });
  return sandboxModule.exports;
}

function functions(name, names, bindings) {
  const filename = path.join(root, name, 'index.ts');
  const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true);
  const statements = source.statements.filter(statement =>
    ts.isVariableStatement(statement) &&
    statement.declarationList.declarations.some(declaration => names.includes(declaration.name.getText(source)))
  );
  expect(statements).toHaveLength(names.length);
  return evaluate(statements.map(statement => statement.getText(source)).join('\n') +
    '\nmodule.exports = { ' + names.join(', ') + ' };', bindings);
}

function handler(name, rpc, from, serviceRpc = async () => ({ data: true })) {
  let serve;
  const mockEnv = {
    EDGE_SUPABASE_URL: 'https://storage.example.test',
    EDGE_SUPABASE_ANON_KEY: 'anon',
    EDGE_SUPABASE_SERVICE_ROLE_KEY: 'service',
  };
  evaluate(fs.readFileSync(path.join(root, name, 'index.ts'), 'utf8'), {
    URL, Request, Response, Headers, Date,
    Deno: { serve: fn => { serve = fn; } },
    require(specifier) {
      if (specifier === 'npm:@supabase/supabase-js@2.119.0') {
        return { createClient: (_url, key, options) => {
          if (name !== 'ui-resource-download') return { rpc, storage: { from } };
          if (key === mockEnv.EDGE_SUPABASE_SERVICE_ROLE_KEY) return { rpc: serviceRpc, storage: { from } };
          expect(options.global.headers.Authorization).toBe('Bearer fixture');
          return { rpc };
        } };
      }
      if (specifier.endsWith('/mod.mjs')) return { ...shared, readEnv: key => mockEnv[key] || '' };
      if (specifier.endsWith('/cors.mjs')) return cors;
      if (specifier.endsWith('/label-storage-url.ts')) return require('../../../supabase/functions/_shared/label-storage-url');
      if (specifier.endsWith('/raster-images.mjs') || specifier.startsWith('npm:@xmldom/')) return {};
      throw new Error('Unexpected import ' + specifier);
    },
  });
  return serve;
}

test.each(['global/v1/logo.png', 'fonts/fixture.ttf'])('allows shared label asset %s on read only', key => {
  expect(shared.canonicalStorageKey(key, organizationId, { allowShared: true })).toBe(key);
  expect(shared.canonicalStorageKey(key, organizationId, { write: true })).toBeNull();
});

test('decodes a read key once and preserves spaces and the hash', () => {
  const key = organizationId + '/Quarter%201%20%23.pdf';
  expect(shared.canonicalStorageKey(key, organizationId)).toBe(organizationId + '/Quarter 1 #.pdf');
  expect(shared.canonicalStorageKey(key, organizationId, { write: true })).toBeNull();
});

test.each(['signed_url', 'delete'])('designer %s refuses a key outside the authorized organization', async mode => {
  const rpc = () => ({ single: async () => ({
    data: { ok: true, organization_id: organizationId, can_read: true, can_write: true },
    error: null,
  }) });
  const from = jest.fn();
  const serve = handler('label-designer-assets', rpc, from);
  const response = await serve(new Request('https://example.test/assets', {
    method: 'POST',
    headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
    body: JSON.stringify({ mode, path: foreignKey }),
  }));
  expect(response.status).toBe(403);
  expect(from).not.toHaveBeenCalled();
});

test.each([
  ['upload', { file_name: 'logo.png', file_base64: 'Zg==' }],
  ['delete', { path: organizationId + '/designer/logo.png' }],
])('designer %s of a shared image is refused to an account that may only read them', async (mode, body) => {
  const rpc = () => ({ single: async () => ({
    data: { ok: true, organization_id: organizationId, can_read: true, can_write: false },
    error: null,
  }) });
  const from = jest.fn();
  const response = await handler('label-designer-assets', rpc, from)(new Request('https://example.test/assets', {
    method: 'POST',
    headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
    body: JSON.stringify({ mode, ...body }),
  }));
  expect(response.status).toBe(403);
  expect((await response.json()).error.code).toBe('access_denied');
  expect(from).not.toHaveBeenCalled();
});

test('designer upload rejects a generated key with an invalid filename segment', async () => {
  const rpc = () => ({ single: async () => ({
    data: { ok: true, organization_id: organizationId, can_write: true },
    error: null,
  }) });
  const from = jest.fn();
  const serve = handler('label-designer-assets', rpc, from);
  const response = await serve(new Request('https://example.test/assets', {
    method: 'POST',
    headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'upload', file_name: '.', file_base64: 'Zg==' }),
  }));
  expect(response.status).toBe(400);
  expect((await response.json()).error.code).toBe('invalid_file_name');
  expect(from).not.toHaveBeenCalled();
});

test('designer preview refreshes organization assets and leaves the shared asset cache intact', async () => {
  const fetchAsset = jest.fn(async () => new Uint8Array([1]));
  const { prepareDesignerPreviewSnapshot } = functions('label-renderer', ['prepareDesignerPreviewSnapshot'], {
    asRecord,
    normalizeString: value => typeof value === 'string' ? value.trim() : undefined,
    fetchAsset,
  });
  const ownKey = organizationId + '/designer/logo.png';
  const sharedKey = 'global/v1/logo.png';
  const assets = [foreignKey, ownKey, sharedKey].map((key, index) => ({ name: 'asset-' + index, path: key }));
  const result = await prepareDesignerPreviewSnapshot({ assets }, 'fixture', organizationId);
  expect(result.assetsUnknownRefs).toEqual(['asset-0']);
  expect(fetchAsset.mock.calls).toEqual([[ownKey, true], [sharedKey, false]]);
});

test('stored snapshot refuses an asset key outside the job organization', async () => {
  const fetchAsset = jest.fn();
  const { loadTemplateAssets } = functions('label-renderer', ['registerAssetKeys', 'loadTemplateAssets'], { fetchAsset });
  const missing = [];
  const result = await loadTemplateAssets({ asset_refs: [{ name: 'logo', path: foreignKey }] }, {}, organizationId, missing);
  expect(result.size).toBe(0);
  expect(missing).toEqual(['logo']);
  expect(fetchAsset).not.toHaveBeenCalled();
});

test('policy font lookup refuses a key outside the job organization', async () => {
  const fetchAsset = jest.fn();
  const { renderTemplateBlocksToPage } = functions('label-renderer', ['renderTemplateBlocksToPage'], {
    asRecord, fetchAsset, normalizeString: value => value, hasArabic: () => true,
    shouldRenderBlock: () => true, resolvePathValue: () => 'نص', stringifyValue: value => value,
    selectFont: jest.fn(), sanitizePdfText: value => value, stripNonAscii: () => '',
  });
  const result = await renderTemplateBlocksToPage({
    label_render_policy: { arabic: { enabled: true, font_asset_regular: foreignKey } },
  }, { organization_id: organizationId }, { renderer_config: { blocks: [{ type: 'text' }] } }, {
    pdfDoc: {}, page: {}, fontCache: new Map(), dotPt: 1,
  });
  expect(result.renderedBlocks).toBe(0);
  expect(fetchAsset).not.toHaveBeenCalled();
});

test('bundle rejects an out-of-scope target before both bulk signing and fallback download', async () => {
  const storageCreateSignedUrls = jest.fn();
  const storageDownloadObject = jest.fn();
  const { collectBundleTargets, buildBundleDocument } = functions('label-renderer', [
    'normalizeBundleFilePathCandidate', 'dedupeBundleTargets', 'collectBundleTargets',
    'downloadLabelPdf', 'createSignedUrlsForBundle', 'mapWithConcurrency', 'buildBundleDocument',
  ], {
    LABEL_BUCKET: 'labels', performance, ensureRendererDeps: async () => {},
    callRpcWithPublicFallback: async () => ({ data: [{ label_id: 'fixture', file_url: foreignKey }], error: null }),
    PDFDocument: { create: async () => ({
      embedFont: async () => ({}), addPage: () => ({ drawRectangle() {}, drawText() {} }),
      getPageCount: () => 1, save: async () => new Uint8Array(),
    }) },
    StandardFonts: {}, rgb: jest.fn(), storageCreateSignedUrls, storageDownloadObject,
  });
  const targets = await collectBundleTargets({ organization_id: organizationId, label_ids: ['fixture'] });
  const result = await buildBundleDocument(targets, { downloadConcurrency: 1, chunkSize: 1 });
  expect(result.placeholders).toMatchObject([{ labelId: 'fixture', fileUrl: null }]);
  expect(storageCreateSignedUrls).not.toHaveBeenCalled();
  expect(storageDownloadObject).not.toHaveBeenCalled();
});

test.each([
  ['workflow output', '?workflow_run_id=fixture', 500, {
    ui_get_workflow_run_output_status_v1: { organization_id: organizationId, output_file_path: foreignKey, output_bucket: 'labels' },
  }],
  ['POD asset', '?resource=shipment_pod_asset&id=fixture&shipment_id=shipment', 404, {
    ui_get_shipment_pod_asset_download_v1: [{ storage_key: foreignKey, storage_bucket: 'fieldops-evidence' }],
    ui_get_resource_v1: { organization_id: organizationId },
  }],
  ['a driver paper', '?resource=driver_kyc_file&id=paper', 404, {
    ui_get_driver_kyc_file_v1: [{ organization_id: organizationId, storage_key: foreignKey, storage_bucket: 'fieldops-evidence' }],
  }],
  ['a support file', '?resource=support_case_file&id=message', 404, {
    ui_get_support_case_file_v1: [{ organization_id: organizationId, storage_key: foreignKey, storage_bucket: 'fieldops-evidence' }],
  }],
  ['a refused support file', '?resource=support_case_file&id=message', 404, { ui_get_support_case_file_v1: null }],
  ['a refused driver paper', '?resource=driver_kyc_file&id=paper', 404, { ui_get_driver_kyc_file_v1: null }],
])('UI resource download rejects %s outside the authorized organization', async (_label, query, status, results) => {
  const from = jest.fn();
  const serve = handler('ui-resource-download', async name => ({ data: results[name] }), from);
  const response = await serve(new Request('https://example.test/download' + query, {
    headers: { authorization: 'Bearer fixture' },
  }));
  expect(response.status).toBe(status);
  expect(from).not.toHaveBeenCalled();
});

test('UI resource download signs a driver paper the caller may review', async () => {
  const createSignedUrls = jest.fn(async () => ({ data: [{ signedUrl: 'https://storage.example.test/paper' }] }));
  const from = jest.fn(() => ({ createSignedUrls }));
  const rpc = jest.fn(async () => ({
    data: [{
      organization_id: organizationId, storage_key: `${organizationId}/kyc/paper.jpg`,
      storage_bucket: 'fieldops-evidence', mime_type: 'image/jpeg',
    }],
  }));
  const response = await handler('ui-resource-download', rpc, from)(
    new Request('https://example.test/download?resource=driver_kyc_file&id=paper', {
      headers: { authorization: 'Bearer fixture' },
    }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ mime_type: 'image/jpeg' });
  expect(rpc).toHaveBeenCalledWith('ui_get_driver_kyc_file_v1', { p_submission_id: 'paper' });
  expect(from).toHaveBeenCalledWith('fieldops-evidence');
  expect(createSignedUrls).toHaveBeenCalledWith([`${organizationId}/kyc/paper.jpg`], expect.any(Number));
});

test('UI resource download signs a support file for two minutes at most', async () => {
  const createSignedUrls = jest.fn(async () => ({ data: [{ signedUrl: 'https://storage.example.test/file' }] }));
  const from = jest.fn(() => ({ createSignedUrls }));
  const key = `${organizationId}/support/${randomUUID()}/${randomUUID()}.pdf`;
  const rpc = jest.fn(async () => ({
    data: [{ organization_id: organizationId, storage_key: key, storage_bucket: 'fieldops-evidence', mime_type: 'application/pdf' }],
  }));
  const response = await handler('ui-resource-download', rpc, from)(
    new Request('https://example.test/download?resource=support_case_file&id=message&expires_seconds=3600', {
      headers: { authorization: 'Bearer fixture' },
    }),
  );
  expect(response.status).toBe(200);
  expect(rpc).toHaveBeenCalledWith('ui_get_support_case_file_v1', { p_message_id: 'message' });
  expect(createSignedUrls).toHaveBeenCalledWith([key], 120);
});

describe('platform export downloads', () => {
  const now = Date.UTC(2026, 11, 30);
  const id = randomUUID();
  const bucket = 'platform-exports';
  const key = `${bucket}/${id}/export.json`;
  const deadline = seconds => new Date(now + seconds * 1000).toISOString();
  const record = { job_id: id, bucket, key, expires_at: deadline(16.5) };

  const rpc = jest.fn();
  const createSignedUrls = jest.fn();
  const from = jest.fn(() => ({ createSignedUrls }));
  let serve;
  const audit = jest.fn(async () => ({ data: true }));
  beforeAll(() => { serve = handler('ui-resource-download', rpc, from, audit); });
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Date, 'now').mockReturnValue(now);
  });
  afterEach(() => jest.restoreAllMocks());

  async function download(data, signedSeconds = 16, requestId = id) {
    const payload = Buffer.from(JSON.stringify({ exp: now / 1000 + signedSeconds })).toString('base64url');
    const token = signedSeconds === null ? 'invalid' : ['fixture', payload, 'signature'].join('.');
    const signedUrl = `https://storage.example.test/storage/v1/object/sign/${bucket}/${key}?token=${token}`;
    createSignedUrls.mockResolvedValue({ data: [{ signedUrl }] });
    rpc.mockResolvedValue({ data, error: data ? null : { message: 'denied' } });
    const response = await serve(new Request('https://example.test/download?expires_seconds=86400', {
      method: 'POST',
      headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
      body: JSON.stringify({
        resource: 'platform_export', id: requestId, expires_seconds: 999999,
        expires_at: deadline(86400), bucket: 'labels', key: foreignKey,
      }),
    }));
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    return { response, signedUrl };
  }

  test.each([[16.5, 16], [3600, 120]])('bounds the signed lifetime with %s seconds left', async (left, ttl) => {
    const { response, signedUrl } = await download({ ...record, expires_at: deadline(left) }, ttl);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      url: signedUrl, expires_at: deadline(ttl),
      correlation_id: expect.any(String), request_id: expect.any(String), trace_id: expect.any(String),
    });
    expect(rpc).toHaveBeenCalledWith('platform_export_download_v1', { p_job_id: id });
    expect(from).toHaveBeenCalledWith(bucket);
    expect(createSignedUrls).toHaveBeenCalledWith([key], ttl);
    expect(audit).toHaveBeenCalledWith('platform_export_audit_download_v1', { p_job_id: id });
    expect(audit.mock.invocationCallOrder[0]).toBeGreaterThan(createSignedUrls.mock.invocationCallOrder[0]);
  });

  test.each([
    ['denied', null],
    ['wrong job', { ...record, job_id: randomUUID() }],
    ['another bucket', { ...record, bucket: 'labels' }],
    ['another file in the job folder', { ...record, key: `${key}.bak` }],
    ['another job folder', { ...record, key: `${bucket}/${foreignKey}` }],
    ['traversal', { ...record, key: `${bucket}/${id}/../file` }],
    ['encoded traversal', { ...record, key: `${bucket}/${id}/%2e%2e/file` }],
    ['expired', { ...record, expires_at: deadline(0) }],
    ['less than a second left', { ...record, expires_at: deadline(0.9) }],
    ['missing deadline', { ...record, expires_at: null }],
  ])('never signs a file with %s', async (_case, data) => {
    const { response } = await download(data);
    expect(response.status).toBe(404);
    expect(from).not.toHaveBeenCalled();
  });

  test.each([
    ['conflicting identifiers', () => serve(new Request(`https://example.test/download?resource=platform_export&id=${id}&workflow_run_id=other`, {
      headers: { authorization: 'Bearer fixture' },
    }))],
    ['a malformed job UUID', async () => (await download(record, 16, 'invalid')).response],
  ])('rejects %s before authorization', async (_case, request) => {
    const response = await request();
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });

  test.each([{ error: 'unavailable' }, { data: false }, { data: null }])('withholds links on audit failure %p', async failure => {
    audit.mockResolvedValueOnce(failure);
    const { response, signedUrl } = await download(record);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(signedUrl);
  });

  test.each([[121, 3600], [600, 3600], [17, 16.5], [0, 16.5], [null, 16.5]])('withholds an invalid Storage expiry (%s with %ss left)', async (seconds, left) => {
    const { response, signedUrl } = await download({ ...record, expires_at: deadline(left) }, seconds);
    expect(response.status).toBe(502);
    expect(audit).not.toHaveBeenCalled();
    expect(await response.text()).not.toContain(signedUrl);
  });
});

describe.each([
  ['Edge function', () => path.join(root, 'resource-import-studio/index.ts')],
  ['Portal and Console route', () => path.resolve(root, '../../apps/shared/resource-import-route.ts')],
])('import readback in the %s', (_surface, file) => {
  const hydrate = (from, artifacts) => {
    const source = ts.createSourceFile('import.ts', fs.readFileSync(file(), 'utf8'), ts.ScriptTarget.Latest, true);
    const statement = source.statements.find(entry => (ts.isFunctionDeclaration(entry) && entry.name?.text === 'hydrateArtifacts') ||
      (ts.isVariableStatement(entry) && entry.declarationList.declarations[0].name.getText(source) === 'hydrateArtifacts'));
    const { hydrateArtifacts } = evaluate(statement.getText(source) + '\nmodule.exports = { hydrateArtifacts };', {
      asRecord, asString: value => typeof value === 'string' ? value.trim() : '',
      IMPORT_BUCKET: 'tabular-imports', SIGNED_URL_TTL_SECONDS: 3600,
    });
    return hydrateArtifacts({ storage: { from } }, { organization_id: organizationId, artifacts });
  };

  test.each([
    ['a key outside the run organization', 'tabular-imports', () => foreignKey],
    ['a key that leaves the run organization', 'tabular-imports', () => organizationId + '/../fixture.pdf'],
    ['delivery evidence', 'fieldops-evidence', () => organizationId + '/evidence/identity.jpg'],
    ['a rendered label', 'labels', () => organizationId + '/labels/label.pdf'],
  ])('refuses to sign %s', async (_label, storage_bucket, key) => {
    const from = jest.fn();
    const artifacts = [{ storage_bucket, storage_key: key() }];
    expect((await hydrate(from, artifacts)).artifacts).toEqual(artifacts);
    expect(from).not.toHaveBeenCalled();
  });

  test('signs an import file of the run organization', async () => {
    const key = organizationId + '/imports/recipients/1-ملف.csv';
    const signedUrl = 'https://storage.example.test/file';
    const from = jest.fn(() => ({
      createSignedUrls: async keys => ({ data: keys.map(() => ({ signedUrl })), error: null }),
      createSignedUrl: async () => ({ data: { signedUrl }, error: null }),
    }));
    const run = await hydrate(from, [{ storage_bucket: 'tabular-imports', storage_key: key }]);
    expect(run.artifacts[0].signed_url).toBe(signedUrl);
    expect(from).toHaveBeenCalledWith('tabular-imports');
  });
});

describe('batched import file signing in the Edge function', () => {
  const importKey = index => `${organizationId}/imports/recipients/${index}.csv`;
  const artifact = (storage_key, storage_bucket = 'tabular-imports') => ({ storage_bucket, storage_key });
  const signAll = async keys => ({ data: keys.map(key => ({ error: null, signedUrl: `signed:${key}` })), error: null });
  const hydrate = async (createSignedUrls, artifacts) => {
    const { hydrateArtifacts } = functions('resource-import-studio', ['hydrateArtifacts'], {
      asRecord, IMPORT_BUCKET: 'tabular-imports', SIGNED_URL_TTL_SECONDS: 3600,
    });
    const from = jest.fn(() => ({ createSignedUrls }));
    const run = await hydrateArtifacts({ storage: { from } }, { organization_id: organizationId, artifacts });
    return { artifacts: run.artifacts, from };
  };

  test.each([[0, []], [1, [1]], [100, [100]], [101, [100, 1]], [250, [100, 100, 50]]])(
    'signs %i files in batches of %j', async (count, sizes) => {
      const sign = jest.fn(signAll);
      const input = Array.from({ length: count }, (_, index) => artifact(importKey(index)));
      const { artifacts } = await hydrate(sign, input);
      expect(sign.mock.calls.map(([keys]) => keys.length)).toEqual(sizes);
      expect(artifacts).toEqual(input.map(entry => ({ ...entry, signed_url: `signed:${entry.storage_key}` })));
    });

  test('never sends a foreign key or another bucket in a mixed batch, and keeps the order', async () => {
    const sign = jest.fn(signAll);
    const input = [artifact(foreignKey), artifact(importKey(1)), artifact(importKey(2), 'labels'), artifact(importKey(3))];
    const { artifacts } = await hydrate(sign, input);
    expect(sign.mock.calls).toEqual([[[importKey(1), importKey(3)], 3600]]);
    expect(artifacts).toEqual([
      input[0], { ...input[1], signed_url: `signed:${importKey(1)}` },
      input[2], { ...input[3], signed_url: `signed:${importKey(3)}` },
    ]);
  });

  test('signs a repeated file once and returns the link on every entry', async () => {
    const sign = jest.fn(signAll);
    const { artifacts } = await hydrate(sign, [artifact(importKey(1)), artifact(importKey(1))]);
    expect(sign.mock.calls).toEqual([[[importKey(1)], 3600]]);
    expect(artifacts.map(entry => entry.signed_url)).toEqual([`signed:${importKey(1)}`, `signed:${importKey(1)}`]);
  });

  test('a file that cannot be signed does not shift or remove the other links', async () => {
    const sign = async keys => ({
      data: keys.map((key, index) => index === 1 ? { error: 'not found', signedUrl: null } : { error: null, signedUrl: `signed:${key}` }),
      error: null,
    });
    const { artifacts } = await hydrate(sign, [1, 2, 3].map(index => artifact(importKey(index))));
    expect(artifacts.map(entry => entry.signed_url)).toEqual([`signed:${importKey(1)}`, undefined, `signed:${importKey(3)}`]);
  });

  test.each([
    ['rejects', async () => { throw new Error('offline'); }],
    ['returns an error', async () => ({ data: null, error: { message: 'offline' } })],
  ])('keeps every file and the other batches when one batch %s', async (_label, fail) => {
    const sign = keys => keys.includes(importKey(0)) ? fail() : signAll(keys);
    const { artifacts } = await hydrate(sign, Array.from({ length: 101 }, (_, index) => artifact(importKey(index))));
    expect(artifacts).toHaveLength(101);
    expect(artifacts.filter(entry => entry.signed_url)).toEqual([{ ...artifact(importKey(100)), signed_url: `signed:${importKey(100)}` }]);
  });
});
