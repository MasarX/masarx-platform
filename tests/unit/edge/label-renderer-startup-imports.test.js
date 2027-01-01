const { randomUUID } = require('node:crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ts = require('typescript');

const filename = path.resolve(__dirname, '../../../supabase/functions/label-renderer/index.ts');
const source = fs.readFileSync(filename, 'utf8');
const compiled = ts.transpileModule(source, {
  fileName: filename,
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const pdfSpecifier = 'npm:pdf-lib@1.17.1';
const legacyFontSpecifier = 'npm:@pdf-lib/fontkit@1.1.1';
const heavy = [
  pdfSpecifier, 'npm:qrcode-generator@1.5.2',
  'npm:fontkit@2.0.4', 'npm:bidi-js@1.1.0', 'npm:bwip-js@4.11.2',
];
let cors;
let edgeHelpers;
let errorResponse;
let pdfFontkit;
let inlineWake;

beforeAll(async () => {
  cors = await import('../../../supabase/functions/_shared/cors.mjs');
  edgeHelpers = await import('../../../supabase/functions/_shared/mod.mjs');
  errorResponse = await import('../../../supabase/functions/label-renderer/error-response.mjs');
  pdfFontkit = await import('../../../supabase/functions/_shared/pdf-fontkit.mjs');
  inlineWake = await import('../../../supabase/functions/_shared/inline-outbound-wake.mjs');
});

// Execute the real entrypoint and private construction boundaries with substituted
// external modules. This is isolate-loading proof, not native JWT/PDF/DB proof.
function loadRenderer({ hotpath, pdfLoad, pdfModule, fontModule = {}, bidiModule, bidiFailure, env = {}, client, fetch, File,
  authorized = false, resolveCorsPolicy = cors.resolveCorsPolicy, setTimeout: schedule = setTimeout } = {}) {
  const imports = [];
  const reachedPdf = new Error('fixture reached PDF construction');
  const createPdf = jest.fn(() => { throw reachedPdf; });
  const bidiFactory = jest.fn(() => {
    if (bidiFailure) throw bidiFailure;
    return bidiModule ? bidiModule() : { getEmbeddingLevels() {}, getReorderedString: value => value };
  });
  const authorize = jest.fn(() => authorized ? { ok: true } : { ok: false, status: 401, message: 'Authentication required' });
  const logStructured = jest.fn();
  let handler;
  const sandbox = vm.createContext({
    Request, Response, Headers, URL, TextEncoder, TextDecoder, Uint8Array, Error, crypto, AbortSignal, File, fetch,
    console, performance, setTimeout: schedule, clearTimeout, atob, btoa,
    Deno: { env: { get: () => undefined }, serve: fn => { handler = fn; } },
  });
  const module = { exports: {} };
  // Expose private functions only in the test copy; unchanged production still loads for the red wave.
  const expose = '\nmodule.exports = { ensureRendererDeps: typeof ensureRendererDeps === "undefined" ? undefined : ensureRendererDeps, logRenderer, renderTemplatePdf, buildFallbackPdf, buildBundleDocument, handleBundleRequest, handlePrintRequest };';
  const execute = vm.runInContext('(function(require,module,exports){\n' + compiled + expose + '\n})',
    sandbox, { filename, timeout: 2000 });
  const pdf = pdfModule ?? {
    PDFDocument: { create: createPdf }, rgb: jest.fn(), degrees: jest.fn(),
    StandardFonts: { Helvetica: 'Helvetica', HelveticaBold: 'HelveticaBold' },
  };
  const mocks = {
    'npm:@supabase/supabase-js@2.119.0': { createClient: jest.fn(() => {
      if (client) return client;
      throw new Error('unexpected database access');
    }) },
    './_shared/mod.mjs': { ...edgeHelpers, logStructured, readEnv: key => env[key] ?? '' },
    './_shared/cors.mjs': { ...cors, resolveCorsPolicy },
    './_shared/pdf-fontkit.mjs': pdfFontkit,
    './_shared/inline-outbound-wake.mjs': inlineWake,
    './error-response.mjs': errorResponse,
    './font-asset.ts': require('../../../supabase/functions/label-renderer/font-asset'),
    './auth.mjs': { authorizeLabelRendererRequest: authorize, resolveLabelRendererOperation: () => 'jobs',
      verifyLabelRendererToken: async () => ({ ok: authorized }) },
    './_shared/db-hotpath.ts': { executeHotpathRpc: hotpath, hotpathModeEnabled: mode => mode === 'direct_pooler' },
    './_shared/label-storage-url.ts': require('../../../supabase/functions/_shared/label-storage-url'),
    './_shared/asset-cache.ts': require('../../../supabase/functions/_shared/asset-cache'),
    [pdfSpecifier]: pdf,
    'npm:qrcode-generator@1.5.2': { default: jest.fn() },
    [legacyFontSpecifier]: { default: require('@pdf-lib/fontkit') },
    'npm:fontkit@2.0.4': fontModule,
    'npm:bidi-js@1.1.0': { default: bidiFactory },
  };
  execute(specifier => {
    if (heavy.includes(specifier) || specifier === legacyFontSpecifier) imports.push(specifier);
    if (specifier === './barcode.ts') return require('../../../supabase/functions/label-renderer/barcode');
    if (specifier === 'npm:bwip-js@4.11.2') return { default: require('bwip-js') };
    if (!Object.hasOwn(mocks, specifier)) throw new Error('Unexpected module: ' + specifier);
    if (specifier === pdfSpecifier && pdfLoad) return pdfLoad().then(() => pdf);
    return mocks[specifier];
  }, module, module.exports);
  return { api: module.exports, handler, imports, createPdf, bidiFactory, reachedPdf, authorize, logStructured };
}

function rendererPdfModule(pdf) {
  return {
    ...pdf,
    PDFDocument: {
      async create() {
        const doc = await pdf.PDFDocument.create();
        const addPage = doc.addPage.bind(doc);
        // pdf-lib validates page-size arrays against its own realm.
        doc.addPage = page => addPage(Array.isArray(page) ? Array.from(page) : page);
        return doc;
      },
    },
  };
}

describe('label renderer CORS', () => {
  const endpoint = 'https://edge.example.test/functions/v1/label-renderer';
  const allowedOrigin = 'https://designer.example.test';
  const unlistedOrigin = 'https://unlisted.example.test';
  const hostedEnv = { LABEL_RENDERER_CORS_ALLOW_ORIGINS: allowedOrigin };
  const correlationId = '3907cb15-6dba-4564-b5b8-c35cdd974376';

  test.each([
    [allowedOrigin, allowedOrigin],
    [unlistedOrigin, null],
    [null, null],
  ])('sets ACAO on POST according to Origin %s', async (origin, allowOrigin) => {
    const { handler } = loadRenderer({ env: hostedEnv });
    const headers = new Headers({ 'content-type': 'application/json', 'x-correlation-id': correlationId });
    if (origin) headers.set('origin', origin);
    const response = await handler(new Request(endpoint, { method: 'POST', headers, body: '{}' }));
    expect(response.status).toBe(401);
    expect(response.headers.get('x-correlation-id')).toBe(correlationId);
    expect(response.headers.get('access-control-allow-origin')).toBe(allowOrigin);
    expect(response.headers.get('vary').split(', ')).toContain('Origin');
  });

  test.each([
    ['listed origin', hostedEnv, allowedOrigin, allowedOrigin],
    ['unlisted origin', hostedEnv, unlistedOrigin, null],
    ['missing allowlist', {}, allowedOrigin, null],
  ])('returns an empty 204 preflight for %s', async (_case, env, origin, allowOrigin) => {
    const { handler } = loadRenderer({ env });
    const allowHeaders = 'authorization, x-client-info, apikey, content-type';
    const response = await handler(new Request(endpoint, {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': allowHeaders,
        'x-correlation-id': correlationId,
      },
    }));
    expect(response.status).toBe(204);
    expect(response.headers.get('x-correlation-id')).toBe(correlationId);
    expect(await response.text()).toBe('');
    expect(response.headers.get('access-control-allow-origin')).toBe(allowOrigin);
    expect(response.headers.get('access-control-allow-headers')).toBe(allowOrigin ? allowHeaders : null);
    expect(response.headers.get('access-control-allow-methods')).toBe(allowOrigin ? 'POST, OPTIONS' : null);
  });

  test('returns the request correlation ID when parsing rejects the method', async () => {
    const { handler } = loadRenderer();
    const response = await handler(new Request(endpoint, { headers: { 'x-correlation-id': correlationId } }));
    expect(response.status).toBe(500);
    expect(response.headers.get('x-correlation-id')).toBe(correlationId);
  });

  test('returns a marked 500 when header evaluation and logging throw before dispatch', async () => {
    const request = new Request(endpoint, { method: 'POST' });
    const requestHeaders = request.headers;
    const { handler, authorize, logStructured } = loadRenderer();
    const nativeHeaders = globalThis.Headers;
    // The shared wrapper clones immutable request headers. Make only that clone
    // fail at header evaluation so the renderer catch path remains covered.
    globalThis.Headers = function FailingRequestHeaders(init) {
      const headers = new nativeHeaders(init);
      if (init === requestHeaders) headers.get = () => {
        throw new ReferenceError('fixture request detail');
      };
      return headers;
    };
    logStructured.mockImplementationOnce(() => { throw new Error('fixture log detail'); });

    let response;
    try {
      response = await handler(request);
    } finally {
      globalThis.Headers = nativeHeaders;
    }
    expect(response.status).toBe(500);
    expect(response.headers.get('x-correlation-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.headers.get('x-masarx-renderer-transport')).toBe('1');
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(await response.json()).toMatchObject({ error: { code: 'renderer_internal', class: 'unknown' } });
    expect(authorize).not.toHaveBeenCalled();
  });

  test.each([
    ['CORS evaluation', false],
    ['CORS evaluation and logging', true],
  ])('keeps the request correlation ID when %s throw before dispatch', async (_failure, loggingFails) => {
    const resolveCorsPolicy = jest.fn(() => { throw new ReferenceError('fixture CORS detail'); });
    const { handler, authorize, logStructured } = loadRenderer({ env: hostedEnv, resolveCorsPolicy });
    if (loggingFails) logStructured.mockImplementationOnce(() => { throw new Error('fixture log detail'); });
    const request = new Request(endpoint, {
      method: 'POST',
      headers: { origin: allowedOrigin, 'x-correlation-id': correlationId },
    });

    const response = await handler(request);
    expect(resolveCorsPolicy).toHaveBeenCalledWith(request, expect.objectContaining({ hostedAllowedOrigins: allowedOrigin }));
    expect(logStructured).toHaveBeenLastCalledWith('error', 'label_renderer.request_failed', expect.any(Object));
    expect(response.status).toBe(500);
    expect(response.headers.get('x-correlation-id')).toBe(correlationId);
    expect(response.headers.get('x-masarx-renderer-transport')).toBe('1');
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(await response.json()).toMatchObject({ error: { code: 'renderer_internal', class: 'unknown' } });
    expect(authorize).not.toHaveBeenCalled();
  });

  test('uses local QA origins only on a loopback endpoint', async () => {
    const origin = 'http://localhost:3000';
    const { handler } = loadRenderer({ env: { PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS: origin } });
    const init = { method: 'OPTIONS', headers: { origin } };
    const local = await handler(new Request('http://localhost:54321/functions/v1/label-renderer', init));
    const hosted = await handler(new Request(endpoint, init));
    expect(local.headers.get('access-control-allow-origin')).toBe(origin);
    expect(hosted.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('label renderer internal errors', () => {
  const previewEnv = {
    EDGE_SUPABASE_URL: 'https://fixture.test',
    EDGE_SUPABASE_ANON_KEY: 'fixture-anon',
  };

  test.each([
    [null, 'config_missing'],
    [Object.defineProperty({ severity: 'ERROR' }, 'code', {
      get() { throw new Error('fixture classification detail'); },
    }), 'unknown'],
    [new Error('fixture timeout detail'), 'unknown'],
    [{ code: '42501', details: 'fixture detail', hint: null }, '42501'],
    [{ code: '42501\n', details: 'fixture detail', hint: null }, 'unknown'],
    [{ code: 'ABCDE', message: 'fixture detail' }, 'unknown'],
  ])('returns only the safe preview error envelope for %j (%s)', async (failure, expectedClass) => {
    const renderer = loadRenderer({
      env: failure ? previewEnv : {},
      client: { rpc: () => { throw failure; } },
    });
    const response = await renderer.handler(new Request('https://fixture.test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'designer_preview', user_jwt: 'fixture-session', draft_id: 'draft', shipment_id: 'shipment',
      }),
    }));
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: { code: 'renderer_internal', class: expectedClass } });
    expect(renderer.logStructured).toHaveBeenCalledWith('error', 'label_renderer.request_failed', {
      service: 'label-renderer',
      correlation_id: expect.any(String),
      trace_id: expect.any(String),
      error_type: expect.any(String),
    });
  });

  test('keeps bundle artifact failures on the fixed upload error contract', async () => {
    const fileFailure = new Error('fixture artifact detail');
    const File = jest.fn(() => { throw fileFailure; });
    const pdf = require('pdf-lib');
    const renderer = loadRenderer({
      pdfModule: rendererPdfModule(pdf),
      env: { ...previewEnv, LABEL_RENDERER_DB_JWT: 'fixture-db-jwt' },
      client: {
        rpc: jest.fn(name => ({
          data: name === 'resolve_label_files_for_bundle' ? [{ label_id: 'label' }] : null,
          error: null,
        })),
        from: jest.fn(() => ({ insert: async () => ({ error: null }) })),
      },
      fetch: jest.fn().mockResolvedValue(Response.json({})),
      File,
    });
    const response = await renderer.api.handleBundleRequest(
      { organization_id: 'fixture-org', expires_seconds: 60 },
      { kind: 'provider', providerName: 'fixture' },
    );
    expect(File).toHaveBeenCalledTimes(1);
    expect(response).toEqual({
      statusCode: 500,
      body: { status: 'failed', error: 'upload_failed', error_class: 'unknown', reason: 'upload_failed' },
    });
  });
});

describe('label renderer response privacy', () => {
  const upstreamText = 'untrusted upstream diagnostic';
  const dbError = { code: '42501', message: upstreamText, details: upstreamText, hint: null };
  const job = { id: 'job', organization_id: 'org', attempts: 0 };
  const template = { renderer_config: { blocks: [{ type: 'text', fallback: 'Synthetic label' }] } };
  const composed = { job: { ...job, template }, payload: {} };
  const row = { job_id: job.id, composed };
  const integration = { kind: 'provider', providerName: 'fixture' };
  const shipment = { shipment_id: 'shipment' };
  const env = { EDGE_SUPABASE_URL: 'https://fixture.test', EDGE_SUPABASE_ANON_KEY: 'fixture-anon' };
  const success = (data = null) => ({ data, error: null });
  const failure = (error = dbError) => ({ data: null, error });

  function expectSafe(result, status, fields) {
    expect(result.statusCode).toBe(status);
    expect(result.body).toMatchObject(fields);
    expect(JSON.stringify(result.body)).not.toContain(upstreamText);
  }

  function printRenderer({ policy, rpcs = {}, pdfSize = 1, unavailable, uploadFailure, pageFailure } = {}) {
    const settings = {
      default_expires_seconds: 60,
      print_sync_bundle_strategy: 'direct',
      print_sync_bundle_return_mode: 'file_path_only',
      single_file_passthrough_enabled: false,
      print_sync_lease_recovery_max_attempts: 1,
      ...policy,
    };
    const responses = {
      resolve_settings_merged: success(settings),
      request_label_generation_bulk_compact_v1: success({ job_ids: [job.id] }),
      lease_and_compose_label_payloads_compact: success([row]),
      lease_label_jobs_by_ids_compact: success([job]),
      lease_label_jobs_by_ids: success([job]),
      compose_label_payloads: success([row]),
      ...rpcs,
    };
    const rpc = jest.fn((name, args) => typeof responses[name] === 'function'
      ? responses[name](args) : responses[name] ?? success());
    const hotpath = jest.fn((_mode, name, args) => rpc(name, args));
    const renderer = loadRenderer({
      env: { ...env, LABEL_RENDERER_DB_JWT: 'fixture-db-jwt' },
      hotpath,
      client: {
        rpc,
        from: () => ({ insert: async () => success() }),
      },
      fetch: async (_url, { method }) => unavailable || (uploadFailure && method === 'PUT')
        ? new Response(upstreamText, { status: 502 }) : Response.json({}),
      pdfModule: {
        PDFDocument: {
          load: async () => ({ getPageIndices: () => [0] }),
          create: async () => ({
            getPageCount: () => 1,
            copyPages: async (_doc, pages) => pages,
            addPage: () => {
              if (pageFailure) throw new Error(upstreamText);
              return { drawText() {}, getWidth: () => 288 };
            },
            embedFont: async () => ({ widthOfTextAtSize: () => 15 }),
            save: async () => new Uint8Array(pdfSize),
          }),
        },
        StandardFonts: { Helvetica: 'Helvetica', HelveticaBold: 'HelveticaBold' },
        rgb: () => ({}),
        degrees: () => ({}),
      },
      File: class {},
      setTimeout: resolve => queueMicrotask(resolve),
    });
    return {
      ...renderer,
      rpc, hotpath,
      print: (input = { shipments: [shipment] }) => renderer.api.handlePrintRequest(
        { organization_id: 'org', ...input }, 'correlation', integration,
      ),
      bundle: () => renderer.api.handleBundleRequest({ organization_id: 'org' }, integration),
    };
  }

  function expectPrintFailure(result, status, step, code, errorClass) {
    const fields = { error: code, error_class: errorClass };
    expectSafe(result, status, {
      ...fields,
      steps: expect.arrayContaining([expect.objectContaining({ step, ...fields })]),
    });
  }

  test.each([
    ['direct', 'request_label_generation_bulk_compact_v1', 'enqueue_label_jobs', 'enqueue_label_jobs_failed', {}],
    ['direct', 'request_label_generation_target_v1', 'enqueue_label_jobs', 'enqueue_label_jobs_failed',
      { targets: [{ target_type: 'shipment', target_id: 'shipment' }] }],
    ['direct', 'lease_and_compose_label_payloads_compact', 'render_label_jobs', 'compact_compose_failed', {}],
    ['direct', 'complete_label_jobs', 'bundle_labels', 'complete_label_jobs_failed', {}],
    ['merge', 'lease_label_jobs_by_ids', 'render_label_jobs', 'lease_label_jobs_by_ids_failed', {}],
    ['merge', 'compose_label_payloads', 'render_label_jobs', 'compose_label_payloads_failed', {}],
    ['merge', 'complete_label_jobs', 'render_label_jobs', 'complete_label_jobs_failed', {}],
  ])('%s print classifies %s failure in the response and step', async (strategy, rpc, step, code, input) => {
    const renderer = printRenderer({
      policy: { print_sync_bundle_strategy: strategy, print_sync_compact_enabled: false },
      rpcs: { [rpc]: failure() },
    });
    const result = await renderer.print(Object.keys(input).length ? input : undefined);
    expectPrintFailure(result, 500, step, code, '42501');
  });

  test('classifies storage outage in both direct-print and bundle 503 responses', async () => {
    const renderer = printRenderer({ unavailable: true });
    expectPrintFailure(await renderer.print(), 503, 'render_label_jobs', 'label_bucket_unavailable', 'unknown');
    expectSafe(await renderer.bundle(), 503, {
      status: 'failed', reason: 'label_bucket_unavailable', error: 'label_bucket_unavailable', error_class: 'unknown',
    });
  });

  test('classifies render and bundle upload errors in their 500 response and step', async () => {
    expectPrintFailure(await printRenderer({ pageFailure: true }).print(),
      500, 'render_label_jobs', 'render_failure', 'unknown');
    expectPrintFailure(await printRenderer({ uploadFailure: true }).print(),
      500, 'bundle_labels', 'bundle_upload_failed', 'unknown');
  });

  const combined = 'lease_and_compose_label_payloads_compact';
  const another = { job_id: 'next', composed: { ...composed, job: { ...composed.job, id: 'next' } } };
  const ids = [job.id, another.job_id];
  const bulk = { request_label_generation_bulk_compact_v1: success({ job_ids: ids }) };
  const admissionCalls = renderer => renderer.rpc.mock.calls.filter(([name]) =>
    /^(lease_|get_label_jobs_status|compose_label_payloads|complete_label_jobs)/.test(name));

  test.each(['rest_rpc', 'direct_pooler'])('%s refuses two jobs with one slot without partial debit', async mode => {
    let slots = 1;
    const debits = [];
    const claim = ({ p_job_ids: requested, p_max_jobs: max }) => {
      if (Math.min(requested.length, max) > slots) return success([]);
      debits.push(...requested);
      slots -= requested.length;
      return success(requested.map(id => id === job.id ? row : another).reverse());
    };
    const partial = () => {
      debits.push(job.id);
      return success([row]);
    };
    const renderer = printRenderer({
      policy: { edge_db_mode: mode, render_max_jobs: 1 },
      rpcs: { ...bulk, [combined]: claim, lease_label_jobs_by_ids_compact: partial, lease_label_jobs_by_ids: partial },
    });
    const args = { p_organization_id: 'org', p_job_ids: ids, p_max_jobs: 2, p_lease_seconds: 60 };
    expectSafe(await renderer.print(), 500, { error: 'lease_label_jobs_by_ids_compact missing rows' });
    expect(debits).toEqual([]);
    expect(admissionCalls(renderer)).toEqual([[combined, args]]);
    slots = 2;
    expectSafe(await renderer.print(), 200, { status: 'ok', artifact_kind: 'bundle' });
    expect(debits).toEqual(ids);
    const calls = admissionCalls(renderer);
    expect(calls.map(([name]) => name)).toEqual([combined, combined, 'complete_label_jobs']);
    expect(calls[1][1]).toEqual(args);
    expect(calls[2][1].p_results.map(result => result.job_id)).toEqual(ids);
    expect(renderer.hotpath.mock.calls.filter(([, name]) => name === combined)).toHaveLength(mode === 'direct_pooler' ? 2 : 0);
  });

  test.each(['in_progress', 'succeeded'])('never adopts a foreign %s job after refusal', async status => {
    const renderer = printRenderer({
      policy: { print_sync_compact_enabled: false },
      rpcs: {
        [combined]: success([]), lease_label_jobs_by_ids_compact: success([]), lease_label_jobs_by_ids: success([]),
        get_label_jobs_status: success([{ job_id: job.id, status, updated_at: new Date().toISOString() }]),
      },
    });
    expectSafe(await renderer.print(), 500, { error: 'lease_label_jobs_by_ids_compact missing rows' });
    expect(admissionCalls(renderer).map(([name]) => name)).toEqual([combined]);
  });

  test('retries only an empty atomic response with the same complete set and tenant', async () => {
    const claim = jest.fn().mockReturnValueOnce(success([])).mockReturnValue(success([row, another]));
    const renderer = printRenderer({
      policy: { print_sync_lease_recovery_max_attempts: 2, print_sync_compact_enabled: false },
      rpcs: { ...bulk, [combined]: claim },
    });
    expectSafe(await renderer.print(), 200, { artifact_kind: 'bundle' });
    const args = { p_organization_id: 'org', p_job_ids: ids, p_max_jobs: 2, p_lease_seconds: 60 };
    expect(admissionCalls(renderer)).toEqual([[combined, args], [combined, args], ['complete_label_jobs', expect.anything()]]);
  });

  test.each([
    ['partial', [row]],
    ['duplicate', [row, row]],
    ['unexpected', [row, { ...another, job_id: 'other' }]],
    ['mismatched job', [row, { ...another, composed }]],
    ['wrong tenant', [row, { ...another, composed: { ...composed, job: { id: 'next', organization_id: 'elsewhere' } } }]],
    ['missing payload', [row, { ...another, composed: { job: another.composed.job } }]],
  ])('rejects %s atomic rows before any page or completion', async (_reason, rows) => {
    const renderer = printRenderer({
      policy: { print_sync_lease_recovery_max_attempts: 2 }, pageFailure: true,
      rpcs: { ...bulk, [combined]: success(rows) },
    });
    expectPrintFailure(await renderer.print(), 500, 'render_label_jobs', 'compact_compose_failed', 'unknown');
    expect(admissionCalls(renderer).map(([name]) => name)).toEqual([combined]);
  });

  test('stops on a classified fault while retrying an empty claim', async () => {
    const claim = jest.fn().mockReturnValueOnce(success([])).mockReturnValue(failure());
    const renderer = printRenderer({
      policy: { print_sync_lease_recovery_max_attempts: 3 }, rpcs: { [combined]: claim },
    });
    expectPrintFailure(await renderer.print(), 500, 'render_label_jobs', 'compact_compose_failed', '42501');
    expect(admissionCalls(renderer).map(([name]) => name)).toEqual([combined, combined]);
  });

  test.each(['rest_rpc', 'direct_pooler'])('%s never replays a failed single-file claim', async mode => {
    const renderer = printRenderer({
      policy: { single_file_passthrough_enabled: true, edge_db_mode: mode, print_sync_lease_recovery_max_attempts: 2 },
      rpcs: { [combined]: failure() },
    });
    expectPrintFailure(await renderer.print(), 500, 'render_label_jobs', 'compact_compose_failed', '42501');
    expect(admissionCalls(renderer).map(([name]) => name)).toEqual([combined]);
  });

  test.each([[1, 'single_file'], [1025, 'bundle']])('uses one lease for a %i byte passthrough candidate', async (pdfSize, kind) => {
    const renderer = printRenderer({
      policy: { single_file_passthrough_enabled: true, single_file_passthrough_max_bytes: 1024 }, pdfSize,
    });
    expectSafe(await renderer.print(), 200, { status: 'ok', artifact_kind: kind });
    expect(admissionCalls(renderer).map(([name]) => name)).toEqual([combined, 'complete_label_jobs']);
  });

  test.each([['rest_rpc', false], ['rest_rpc', true], ['direct_pooler', false], ['direct_pooler', true]])(
    '%s never replays passthrough completion after a lost reply (upload failure %s)', async (mode, uploadFailure) => {
      const renderer = printRenderer({
        policy: { single_file_passthrough_enabled: true, edge_db_mode: mode }, uploadFailure,
        rpcs: { complete_label_jobs: failure() },
      });
      expectPrintFailure(await renderer.print(), 500, 'render_label_jobs', 'single_file_passthrough_failed', '42501');
      expect(admissionCalls(renderer)).toEqual([[combined, expect.anything()], ['complete_label_jobs', {
        p_results: [expect.objectContaining({ status: uploadFailure ? 'failed' : 'succeeded' })],
      }]]);
    },
  );

  test.each([100, 101])('completes all %i jobs at the atomic claim boundary', async count => {
    const organization_id = randomUUID();
    const jobs = Array.from({ length: count }, (_, index) => 'job-' + index);
    const compose = ({ p_job_ids }) => success(p_job_ids.map(id => ({
      job_id: id, composed: { ...composed, job: { ...composed.job, id, organization_id } },
    })));
    const renderer = printRenderer({
      policy: { render_max_jobs: 50 },
      rpcs: {
        request_label_generation_bulk_compact_v1: success({ job_ids: jobs }),
        [combined]: compose,
        lease_label_jobs_by_ids: ({ p_job_ids, p_max_jobs }) =>
          success(p_job_ids.slice(0, p_max_jobs).map(id => ({ ...job, id, organization_id }))),
        compose_label_payloads: compose,
        resolve_label_bundle_targets_for_file_urls: ({ p_file_urls }) =>
          success(p_file_urls.map((file_url, i) => ({ file_url, input_index: i + 1 }))),
      },
    });
    expectSafe(await renderer.print({ organization_id, shipments: [shipment] }), 200, { status: 'ok', bundle: { counts: { bundled: count, placeholders: 0 } } });
    const calls = admissionCalls(renderer);
    const completed = calls.filter(([name]) => name === 'complete_label_jobs').map(([, args]) => args.p_results);
    expect(completed.map(batch => batch.length)).toEqual(count === 100 ? [100] : [50, 50, 1]);
    expect(completed.flat().map(result => result.job_id)).toEqual(jobs);
    expect(calls.filter(([name]) => name === combined)).toHaveLength(count === 100 ? 1 : 0);
  });

  test.each([combined, 'complete_label_jobs'])('can use REST when the pooler never dispatched %s', async rpc => {
    const renderer = printRenderer({ policy: { edge_db_mode: 'direct_pooler' } });
    renderer.hotpath.mockImplementation((_mode, name, args) =>
      name === rpc ? { ...failure(), notDispatched: true } : renderer.rpc(name, args));
    expectSafe(await renderer.print(), 200, { status: 'ok', artifact_kind: 'bundle' });
    expect(renderer.hotpath.mock.calls.slice(1).map(([, name]) => name)).toEqual([combined, 'complete_label_jobs']);
    expect(admissionCalls(renderer).map(([name]) => name)).toEqual([combined, 'complete_label_jobs']);
  });

  test('guards failed merge uploads with the original lease even on a lost reply', async () => {
    const lease = { attempts: 2, last_attempt_at: '2026-01-01T00:00:00Z', lease_expires_at: '2026-01-01T00:01:00Z' };
    const complete = jest.fn(() => ({ ...failure(new Error('lost reply')), notDispatched: false }));
    const renderer = printRenderer({
      policy: { print_sync_bundle_strategy: 'merge', edge_db_mode: 'direct_pooler' }, uploadFailure: true,
      rpcs: { lease_label_jobs_by_ids: success([{ ...job, ...lease }]), complete_label_jobs: complete },
    });
    expectPrintFailure(await renderer.print(), 500, 'render_label_jobs', 'complete_label_jobs_failed', 'unknown');
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0][0].p_results.leased_results_v1).toMatchObject([
      { job_id: job.id, status: 'failed', error_reason: 'upload_failed', expected_lease: lease },
    ]);
  });

  const oversized = [job.id, ...Array.from({ length: 100 }, (_, index) => 'job-' + index)];
  const oversizedBulk = { request_label_generation_bulk_compact_v1: success({ job_ids: oversized }) };
  test('above the SQL cap, recovers an empty lease then merges only the leased subset', async () => {
    const lease = jest.fn().mockReturnValueOnce(success([])).mockReturnValue(success([job]));
    const renderer = printRenderer({
      policy: { render_max_calls: 2 },
      rpcs: { ...oversizedBulk, lease_label_jobs_by_ids: lease },
    });
    expectSafe(await renderer.print(), 504, { reason: 'label_jobs_timeout', pending_jobs: 100 });
    const args = expect.objectContaining({ p_job_ids: oversized, p_organization_id: 'org' });
    expect(admissionCalls(renderer)).toEqual([
      ['lease_label_jobs_by_ids', args],
      ['get_label_jobs_status', args],
      ['lease_label_jobs_by_ids', args],
      ['compose_label_payloads', { p_job_ids: [job.id] }],
      ['complete_label_jobs', { p_results: [expect.objectContaining({ job_id: job.id, status: 'succeeded' })] }],
    ]);
  });

  test.each([null, {}, [{ ...job, organization_id: 'foreign' }], [{ ...job, id: 'unknown' }], [job, job]].map(data => [data]))(
    'rejects an invalid merge lease subset (%j)', async leased => {
      const renderer = printRenderer({
        policy: Array.isArray(leased) ? { print_sync_bundle_strategy: 'merge' } : { render_max_calls: 2 },
        rpcs: { ...(Array.isArray(leased) ? bulk : oversizedBulk), lease_label_jobs_by_ids: success(leased) },
      });
      expectPrintFailure(await renderer.print(), 500, 'render_label_jobs', 'lease_label_jobs_by_ids_failed', 'unknown');
      expect(admissionCalls(renderer).map(([name]) => name)).toEqual(['lease_label_jobs_by_ids']);
    },
  );

  test('uses the fixed per-job upload reason in results returned by a later print failure', async () => {
    const lease = jest.fn().mockReturnValueOnce(success([job])).mockReturnValue(failure());
    const renderer = printRenderer({
      policy: { print_sync_bundle_strategy: 'merge', render_max_jobs: 1 },
      rpcs: {
        request_label_generation_bulk_compact_v1: success({ job_ids: [job.id, 'another-job'] }),
        lease_label_jobs_by_ids: lease,
      },
      uploadFailure: true,
    });
    expectSafe(await renderer.print(), 500, {
      error: 'lease_label_jobs_by_ids_failed', error_class: '42501',
      steps: expect.arrayContaining([expect.objectContaining({
        results: [expect.objectContaining({ status: 'failed', reason: 'upload_failed', error_class: 'unknown' })],
      })]),
    });
    expect(lease).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['label_designer_whoami', failure(), 403, 'auth_required', '42501'],
    ['label_designer_whoami', success({ ok: false, error: { message: upstreamText } }), 403, 'auth_required', 'unknown'],
    ['draft', failure(), 404, 'draft_not_found', '42501'],
    ['label_designer_get_sample_payload', failure(), 400, 'payload_missing', '42501'],
    ['label_designer_get_sample_payload', success({ ok: false, error: { message: upstreamText } }), 400, 'payload_missing', 'unknown'],
    ['render', null, 200, 'render_failure', 'unknown'],
  ])('classifies designer preview failure at %s (case %#)', async (stage, failedResult, status, code, errorClass) => {
    const responses = {
      label_designer_whoami: success({ ok: true, organization_id: 'org' }),
      draft: success({ draft_value: { templates: { shipping: {} } } }),
      label_designer_get_sample_payload: success({ ok: true, payload: {} }),
      [stage]: failedResult,
    };
    const renderer = loadRenderer({
      env,
      client: {
        rpc: name => ({ single: async () => responses[name] ?? failure() }),
        from: () => ({ select: () => ({ eq: () => ({ single: async () => responses.draft }) }) }),
      },
      pdfLoad: () => Promise.reject(new Error(upstreamText)),
    });
    const response = await renderer.handler(new Request(env.EDGE_SUPABASE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'designer_preview', user_jwt: 'fixture-session', draft_id: 'draft', shipment_id: 'shipment',
      }),
    }));
    const result = { statusCode: response.status, body: await response.json() };
    expectSafe(result, status, { ok: false, error: { code, class: errorClass } });
    if (status === 400 || status === 200) {
      expect(result.body.validation).toEqual({ ok: false, error: { code: 'validation_failed', class: '42501' } });
    }
  });

  test('direct pooler binds tenant scope on all targeted leases and recovery', async () => {
    const fileName = path.resolve(__dirname, '../../../supabase/functions/_shared/db-hotpath.ts');
    const { outputText } = ts.transpileModule(fs.readFileSync(fileName, 'utf8'), {
      fileName,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const sql = Object.assign(jest.fn(), { unsafe: jest.fn(async () => []) });
    const mocks = {
      'npm:postgres@3.4.9': { default: () => sql },
      './mod.mjs': { readEnv: () => 'postgresql://fixture.invalid' },
    };
    const exports = {};
    vm.runInNewContext(outputText, { exports, require: key => mocks[key], URL });
    const args = { p_organization_id: 'org', p_job_ids: ['job'], p_lease_seconds: 90, p_max_jobs: 2 };
    for (const name of ['lease_label_jobs_by_ids', 'lease_label_jobs_by_ids_compact',
      'lease_and_compose_label_payloads_compact', 'get_label_jobs_status']) {
      const result = await exports.executeHotpathRpc('direct_pooler', name, args);
      expect(result.error).toBeNull();
      const status = name === 'get_label_jobs_status';
      const types = status ? '$1::uuid[], $2::uuid' : '$1::uuid[], $2::int, $3::int, $4::uuid';
      expect(sql.unsafe).toHaveBeenLastCalledWith(
        `select * from public.${name}(${types})`,
        status ? [['job'], 'org'] : [['job'], 90, 2, 'org'],
      );
    }
    sql.unsafe.mockRejectedValueOnce(new Error('lost reply'));
    expect(await exports.executeHotpathRpc('direct_pooler', combined, args)).toMatchObject({
      data: null, notDispatched: false,
    });
    const offline = {};
    mocks['./mod.mjs'].readEnv = () => '';
    vm.runInNewContext(outputText, { exports: offline, require: key => mocks[key], URL });
    expect(await offline.executeHotpathRpc('direct_pooler', combined, args)).toMatchObject({
      data: null, notDispatched: true,
    });
  });

  test.each([job.id, null])('single worker requires a safe ID before composition (target=%s)', async id => {
    const rpc = jest.fn(() => ({ single: async () => success(null) }));
    const renderer = loadRenderer({
      env: { ...env, LABEL_RENDERER_DB_JWT: randomUUID() },
      client: { rpc },
      authorized: true,
    });
    const response = await renderer.handler(new Request(env.EDGE_SUPABASE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ organization_id: job.organization_id, job_id: id }),
    }));
    expect(response.status).toBe(204);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('lease_label_job', {
      p_job_id: id, p_organization_id: job.organization_id, p_lease_seconds: 120, p_require_unique_id: true,
    });
  });

  test.each([job.organization_id, null])('targeted worker forwards organization %s without falling back to the queue', async org => {
    const rpc = jest.fn(() => success([]));
    const renderer = loadRenderer({
      env: { ...env, LABEL_RENDERER_DB_JWT: randomUUID() },
      client: { rpc },
      authorized: true,
    });
    const response = await renderer.handler(new Request(env.EDGE_SUPABASE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ organization_id: org, job_ids: [job.id, job.id] }),
    }));
    expect(response.status).toBe(204);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('lease_label_jobs_by_ids', {
      p_job_ids: [job.id], p_organization_id: org, p_lease_seconds: 120, p_max_jobs: 1,
    });
  });

  test.each([false, true])('classifies per-job compose and render failures in worker responses (batch=%s)', async batch => {
    const rpc = jest.fn(name => {
      switch (name) {
        case 'lease_label_job': return { single: async () => success(job) };
        case 'lease_label_jobs': return success([job, { ...job, id: 'next-job' }]);
        case 'compose_label_payload': return {
          single: async () => batch ? success(composed) : failure(),
        };
        default: return success();
      }
    });
    const renderer = loadRenderer({
      env: { ...env, LABEL_RENDERER_DB_JWT: 'fixture-db-jwt' },
      client: { rpc, from: () => ({ insert: async () => success() }) },
      fetch: async () => Response.json({}),
      authorized: true,
      pdfLoad: () => Promise.reject(new Error(upstreamText)),
    });
    const response = await renderer.handler(new Request(env.EDGE_SUPABASE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ max_jobs: batch ? 2 : 1 }),
    }));
    const result = { statusCode: response.status, body: await response.json() };
    const resultFields = batch
      ? { status: 'ok', jobs: [
        expect.objectContaining({ status: 'failed', error: 'label_render_failed', error_class: 'unknown' }),
        expect.objectContaining({ status: 'failed', error: 'label_render_failed', error_class: 'unknown' }),
      ] }
      : { status: 'failed', reason: 'compose_label_payload_failed', error_class: '42501' };
    expectSafe(result, 200, resultFields);
    expect(JSON.stringify(rpc.mock.calls)).not.toContain(upstreamText);
  });

  test.each([
    ['recovered', 1],
    ['exhausted single', 1],
    ['exhausted', 2],
    ['lost acknowledgement', 1],
    ['legacy database', 1],
  ])('reports failed job persistence when completion is %s', async (outcome, count) => {
    const requestCorrelationId = '550e8400-e29b-41d4-a716-446655440606';
    const requestTraceId = '11112222333344445555666677778888';
    const shipmentId = '99990000-0000-4000-8000-000000000606';
    const started = '2026-01-01T00:00:00.123456Z';
    const leased = Array.from({ length: count }, (_, index) => ({
      ...job, id: String(index), shipment_id: shipmentId, attempts: index + 1,
      last_attempt_at: started, lease_expires_at: '2026-01-01T00:02:00.123456Z',
    }));
    const complete = jest.fn();
    if (outcome === 'lost acknowledgement') {
      complete.mockRejectedValueOnce(new Error(upstreamText)).mockResolvedValueOnce(failure({ ...dbError, code: 'P0001' }));
    } else if (outcome === 'legacy database') {
      complete.mockImplementation(({ p_results }) => Array.isArray(p_results) ? success() : failure());
    } else {
      complete.mockResolvedValueOnce(failure({ ...dbError, code: '40001' }));
      if (outcome === 'recovered') complete.mockResolvedValueOnce(success());
      else complete.mockRejectedValueOnce(new Error(upstreamText));
    }
    const rpc = jest.fn((name, params) => {
      switch (name) {
        case 'lease_label_job': return { single: async () => success(leased[0]) };
        case 'lease_label_jobs': return success(leased);
        case 'compose_label_payload': return { single: async () => failure() };
        case 'complete_label_jobs': return complete(params);
        default: return success();
      }
    });
    const renderer = loadRenderer({
      env: { ...env, LABEL_RENDERER_DB_JWT: randomUUID() },
      client: { rpc, from: () => ({ insert: async () => success() }) },
      fetch: async () => Response.json({}),
      authorized: true,
      setTimeout: resolve => queueMicrotask(resolve),
    });
    const response = await renderer.handler(new Request(env.EDGE_SUPABASE_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-correlation-id': requestCorrelationId,
        traceparent: `00-${requestTraceId}-00f067aa0ba902b7-01`,
      },
      body: JSON.stringify({ max_jobs: count }),
    }));
    const body = await response.json();
    const saved = outcome === 'recovered';
    const fields = leased.map(item => ({
      job_id: item.id, status: 'failed', reason: 'compose_label_payload_failed',
      error_class: '42501', state_persisted: saved,
    }));
    expectSafe({ statusCode: response.status, body }, saved ? 200 : 500, count === 1 ? fields[0] : { jobs: fields });
    if (!saved) {
      expect(body.state_persisted).toBe(false);
      expect(body.counts.state_not_persisted).toBe(count);
      expect(body.error.code).toBe('renderer_internal');
    }
    expect(complete.mock.calls[0][0].p_results.leased_results_v1).toEqual(leased.map(item => expect.objectContaining({
      job_id: item.id, status: 'failed', error_reason: 'compose_label_payload_failed',
      expected_lease: { attempts: item.attempts, last_attempt_at: started, lease_expires_at: item.lease_expires_at },
    })));
    expect(complete).toHaveBeenCalledTimes(2);
    expect(rpc.mock.calls.some(([name]) => name === 'get_label_jobs_status')).toBe(false);
    expect(complete.mock.calls[1]).toEqual(complete.mock.calls[0]);
    expect(rpc.mock.calls.filter(([name]) => name.startsWith('lease_'))).toHaveLength(1);
    expect(rpc.mock.calls.filter(([name]) => name === 'compose_label_payload')).toHaveLength(count);
    for (const item of leased) {
      expect(renderer.logStructured).toHaveBeenCalledWith('warn', 'label_renderer.complete_label_jobs_retry',
        expect.objectContaining({
          correlation_id: requestCorrelationId,
          trace_id: requestTraceId,
          job_id: item.id,
          shipment_id: shipmentId,
          attempt: 1,
        }));
      if (!saved) {
        expect(renderer.logStructured).toHaveBeenCalledWith('error', 'label_renderer.complete_label_jobs_failed',
          expect.objectContaining({
            correlation_id: requestCorrelationId,
            trace_id: requestTraceId,
            job_id: item.id,
            shipment_id: shipmentId,
            attempt: 2,
            stage: 'complete_label_jobs',
          }));
      }
    }
    expect(JSON.stringify(renderer.logStructured.mock.calls)).not.toContain(upstreamText);
  });

  test('logs structured diagnostic and surfaces failure_log_persisted: false when bundle upload failure decision log fails', async () => {
    const orgId = '22d717aa-49fc-4ac2-9bd2-b100fd7a3d11';
    const correlationId = '550e8400-e29b-41d4-a716-446655440606';
    const traceId = 'abcdef0123456789abcdef0123456789';
    const renderer = printRenderer({
      uploadFailure: true,
      rpcs: {
        [combined]: success([{ ...row, composed: { ...composed, job: { ...composed.job, organization_id: orgId } } }]),
        log_decision: () => Promise.resolve({
          data: null,
          error: { code: '23505', message: `secret decision log failure ${upstreamText}` },
        }),
      },
    });
    const result = await renderer.api.handlePrintRequest(
      { organization_id: orgId, shipments: [shipment] },
      correlationId,
      integration,
      traceId,
    );

    expect(result.statusCode).toBe(500);
    expect(result.body.failure_log_persisted).toBe(false);
    expect(renderer.logStructured).toHaveBeenCalledWith(
      'warn',
      'edge.failure_diagnostic.write_failed',
      expect.objectContaining({
        service: 'label-renderer',
        correlation_id: correlationId,
        trace_id: traceId,
        organization_id: orgId,
        record_kind: 'label_bundle_upload_failure_decision',
        db_error_code: '23505',
      }),
    );
    expect(JSON.stringify(renderer.logStructured.mock.calls)).not.toContain(upstreamText);
  });

  test.each(['embedded font', 'embedding error', 'save error', 'encoder error'])(
    'handles the Arabic label fixture with %s', async result => {
    const pdf = require('pdf-lib');
    const fontkit = require('fontkit');
    const fontFile = result === 'encoder error'
      ? '@fontsource/noto-sans-arabic/files/noto-sans-arabic-arabic-400-normal.woff2'
      : '@fontsource/noto-sans-arabic/files/noto-sans-arabic-arabic-400-normal.woff';
    const fontBytes = fs.readFileSync(require.resolve(fontFile));
    const orgId = '22d717aa-49fc-4ac2-9bd2-b100fd7a3d11';
    const requestId = '3907cb15-6dba-4564-b5b8-c35cdd974376';
    const fontAsset = `${orgId}/arabic-label.woff`;
    const arabicJob = { ...job, organization_id: orgId };
    const arabicComposed = {
      job: { ...arabicJob, template: { renderer_config: { blocks: [
        { type: 'text', x: 24, y: 24, width: 240, height: 24, font_size: 12, value_path: 'shipment_metadata.label_text' },
      ] } } },
      payload: {
        shipment_metadata: { label_text: 'ID سم' },
        label_render_policy: { arabic: { enabled: true, direction: 'rtl', font_asset_regular: fontAsset } },
      },
    };
    const fail = jest.fn(() => { throw new RangeError(upstreamText); });
    const createSubset = jest.fn();
    const fontModule = {
      create(bytes) {
        if (result === 'embedding error') fail();
        const font = fontkit.create(bytes);
        const makeSubset = font.createSubset.bind(font);
        font.createSubset = () => {
          createSubset();
          return Object.assign(makeSubset(), { encode: fail });
        };
        return font;
      },
    };
    const pdfModule = rendererPdfModule(pdf);
    if (result === 'save error') {
      const create = pdfModule.PDFDocument.create;
      pdfModule.PDFDocument.create = async () => {
        const doc = await create();
        doc.save = async () => fail();
        return doc;
      };
    }
    const storage = jest.fn(async url => url.endsWith(fontAsset) ? new Response(fontBytes) : Response.json({}));
    const renderer = loadRenderer({
      env: { ...env, LABEL_RENDERER_DB_JWT: 'fixture-db-jwt' },
      authorized: true,
      client: {
        rpc(name) {
          if (name === 'lease_label_job') return { single: async () => success(arabicJob) };
          if (name === 'compose_label_payload') return { single: async () => success(arabicComposed) };
          return success();
        },
        from: () => ({ insert: async () => success() }),
      },
      pdfModule,
      bidiModule: require('bidi-js'),
      fontModule,
      fetch: storage,
      File: require('node:buffer').File,
    });
    const response = await renderer.handler(new Request(env.EDGE_SUPABASE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-correlation-id': requestId },
      body: JSON.stringify({ organization_id: orgId, job_id: arabicJob.id }),
    }));
    const body = await response.json();
    const upload = storage.mock.calls.find(([, options]) => options.method === 'PUT');
    expect(response.status).toBe(200);
    expect(response.headers.get('x-correlation-id')).toBe(requestId);
    expect(createSubset).toHaveBeenCalledTimes(result === 'encoder error' ? 1 : 0);
    if (result !== 'embedded font') {
      expect(fail).toHaveBeenCalledTimes(1);
      expectSafe({ statusCode: response.status, body }, 200, {
        status: 'failed', reason: 'label_render_failed', error_class: 'unknown',
      });
      expect(upload).toBeUndefined();
      const preflight = await renderer.handler(new Request(env.EDGE_SUPABASE_URL, { method: 'OPTIONS' }));
      expect(preflight.status).toBe(204);
      return;
    }

    expect(body.status).toBe('ok');
    expect(upload).toBeDefined();
    const document = await pdf.PDFDocument.load(await upload[1].body.arrayBuffer());
    expect(document.getPageCount()).toBe(1);
    const { PDFName, PDFDict, PDFArray, PDFRawStream, decodePDFRawStream } = pdf;
    const page = document.getPage(0).node;
    const fonts = page.Resources().lookup(PDFName.of('Font'), PDFDict);
    const [arabicFontName, arabicFontRef] = fonts.entries().find(([, ref]) =>
      document.context.lookup(ref, PDFDict).get(PDFName.of('Subtype')) === PDFName.of('Type0'));
    const arabicFont = document.context.lookup(arabicFontRef, PDFDict);
    const descendant = arabicFont.lookup(PDFName.of('DescendantFonts'), PDFArray).lookup(0, PDFDict);
    const descriptor = descendant.lookup(PDFName.of('FontDescriptor'), PDFDict);
    const embedded = descriptor.lookup(PDFName.of('FontFile2'), PDFRawStream);
    const embeddedBytes = Buffer.from(decodePDFRawStream(embedded).decode());
    expect(embeddedBytes.readUInt32BE(0)).toBe(0x00010000);
    const fixtureFont = fontkit.create(fontBytes);
    expect(fontkit.create(embeddedBytes).numGlyphs).toBe(fixtureFont.numGlyphs);
    const text = fixtureFont.layout('سم').glyphs
      .map(glyph => glyph.id.toString(16).padStart(4, '0')).join('').toUpperCase();
    const stream = page.lookup(PDFName.of('Contents'), PDFArray).lookup(0, PDFRawStream);
    const operators = Buffer.from(decodePDFRawStream(stream).decode()).toString('ascii').split('\n');
    expect(operators.some(line => line.startsWith(`${arabicFontName} `) && line.endsWith(' Tf'))).toBe(true);
    expect(operators).toContain(`<${text}> Tj`);
  });
});

describe('label renderer lazy dependency startup', () => {
  test('resolves every shared renderer dependency from the deployable function bundle', () => {
    const barcodeSource = fs.readFileSync(path.resolve(__dirname, '../../../supabase/functions/label-renderer/barcode.ts'), 'utf8');
    expect(source).not.toMatch(/from [\"']\.\.\/_shared\//);
    expect(barcodeSource).not.toMatch(/from [\"']\.\.\/_shared\//);
  });

  test('fails closed during production startup when required settings are absent', () => {
    expect(() => loadRenderer({ env: { EDGE_ENVIRONMENT: 'prod' } })).toThrow(
      '[label-renderer] Invalid production configuration. Set',
    );
  });

  test('module registration, OPTIONS and generic unauthenticated denial do not load renderer dependencies', async () => {
    const renderer = loadRenderer();
    expect(typeof renderer.handler).toBe('function');
    expect(renderer.imports).toEqual([]);
    expect(renderer.logStructured.mock.calls.filter(([, event]) => event === 'label_renderer.supabase_config_missing'))
      .toEqual([['error', 'label_renderer.supabase_config_missing', { service: 'label-renderer' }]]);
    const preflight = await renderer.handler(new Request('https://fixture.test', { method: 'OPTIONS' }));
    expect(preflight.status).toBe(204);
    expect(renderer.authorize).not.toHaveBeenCalled();
    const denied = await renderer.handler(new Request('https://fixture.test', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }));
    expect(denied.status).toBe(401);
    expect(renderer.authorize).toHaveBeenCalledTimes(1);
    expect(renderer.imports).toEqual([]);
    expect(renderer.bidiFactory).not.toHaveBeenCalled();
  });

  test('designer preview retains its own authentication denial without dependency loading', async () => {
    const renderer = loadRenderer();
    const denied = await renderer.handler(new Request('https://fixture.test', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'designer_preview' }),
    }));
    expect(denied.status).toBe(401);
    expect((await denied.json()).error.code).toBe('auth_required');
    expect(renderer.authorize).not.toHaveBeenCalled();
    expect(renderer.imports).toEqual([]);
  });

  test('concurrent first rendering calls await one shared dependency load and initialize Bidi once', async () => {
    let release;
    const pdfLoad = new Promise(resolve => { release = resolve; });
    const renderer = loadRenderer({ pdfLoad: () => pdfLoad });
    const calls = [
      renderer.api.renderTemplatePdf({}, {}, {}),
      renderer.api.buildFallbackPdf({}, {}),
      renderer.api.buildBundleDocument([], { downloadConcurrency: 1, chunkSize: 1 }),
    ];
    // Attach observers immediately; no detached rejection or timing-based sleep.
    const settled = Promise.allSettled(calls);
    const first = renderer.api.ensureRendererDeps();
    expect(renderer.api.ensureRendererDeps()).toBe(first);
    await Promise.resolve();
    expect(renderer.createPdf).not.toHaveBeenCalled();
    expect(renderer.bidiFactory).not.toHaveBeenCalled();
    release();
    const results = await settled;
    expect(results).toHaveLength(3);
    for (const result of results) {
      expect(result.status).toBe('rejected');
      expect(result.reason).toBe(renderer.reachedPdf);
    }
    expect(renderer.createPdf).toHaveBeenCalledTimes(3);
    expect(renderer.imports.slice().sort()).toEqual(heavy.slice().sort());
    expect(renderer.bidiFactory).toHaveBeenCalledTimes(1);
    await renderer.api.ensureRendererDeps();
    expect(renderer.imports).toHaveLength(heavy.length);
  });

  test.each(['dependency', 'bidi initialization'])('a failed %s load stays failed without partial rendering or implicit retry', async kind => {
    const failure = new Error('fixture dependency unavailable');
    const renderer = loadRenderer(kind === 'dependency'
      ? { pdfLoad: () => Promise.reject(failure) } : { bidiFailure: failure });
    const first = renderer.api.ensureRendererDeps();
    await expect(first).rejects.toBe(failure);
    expect(renderer.api.ensureRendererDeps()).toBe(first);
    await expect(renderer.api.buildFallbackPdf({}, {})).rejects.toBe(failure);
    expect(renderer.createPdf).not.toHaveBeenCalled();
    expect(renderer.imports.slice().sort()).toEqual(heavy.slice().sort());
  });

  test('every actual PDF construction site, including composed printing, directly awaits the shared loader', () => {
    const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
    const creates = [];
    function visit(node) {
      if (ts.isCallExpression(node) && node.expression.getText(ast) === 'PDFDocument.create') {
        let statement = node;
        while (statement && !ts.isVariableStatement(statement)) statement = statement.parent;
        expect(statement).toBeDefined();
        expect(ts.isBlock(statement.parent)).toBe(true);
        const siblings = Array.from(statement.parent.statements);
        const previous = siblings[siblings.indexOf(statement) - 1];
        expect(previous && previous.getText(ast)).toBe('await ensureRendererDeps();');
        creates.push(node);
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
    expect(creates).toHaveLength(4);
  });
});

describe('label renderer structured error logging', () => {
  test.each([
    ['upstream fetch failed', 'external_dependency'],
    ['request timed out', 'timeout'],
    ['unauthorized storage call', 'auth'],
  ])('drops free-form error text and logs only error_type for %s', (prefix, expectedType) => {
    const renderer = loadRenderer();
    renderer.logStructured.mockClear();
    const jobId = randomUUID();
    const syntheticPath = ['', 'srv', 'fixture', randomUUID(), 'template.pdf'].join('/');
    const syntheticCred = [
      ['Bear', 'er'].join(''),
      [['ey', 'J0eXAi'].join(''), randomUUID().replaceAll('-', ''), randomUUID().replaceAll('-', '')].join('.'),
    ].join(' ');
    const failure = new Error(`${prefix} reading ${syntheticPath} (${syntheticCred})`);

    renderer.api.logRenderer('error', 'template_asset_download_failed', {
      job_id: jobId,
      error: failure,
    });

    expect(renderer.logStructured).toHaveBeenCalledTimes(1);
    const [level, event, context] = renderer.logStructured.mock.calls[0];
    expect(level).toBe('error');
    expect(event).toBe('label_renderer.template_asset_download_failed');
    expect(context).toEqual({
      service: 'label-renderer',
      job_id: jobId,
      error_type: expectedType,
    });
    expect(context).not.toHaveProperty('error');
    expect(context).not.toHaveProperty('message');
    expect(context).not.toHaveProperty('stack');
    const serialized = JSON.stringify(context);
    expect(serialized).not.toContain(syntheticPath);
    expect(serialized).not.toContain(syntheticCred);
    expect(serialized).not.toContain(failure.message);
    expect(serialized).not.toContain(failure.stack);
  });

  test('omits error_type when logRenderer is called without an error', () => {
    const renderer = loadRenderer();
    renderer.logStructured.mockClear();
    const jobId = randomUUID();

    renderer.api.logRenderer('warn', 'template_snapshot_fallback', { job_id: jobId });

    expect(renderer.logStructured).toHaveBeenCalledTimes(1);
    const [level, event, context] = renderer.logStructured.mock.calls[0];
    expect(level).toBe('warn');
    expect(event).toBe('label_renderer.template_snapshot_fallback');
    expect(context).toEqual({ service: 'label-renderer', job_id: jobId });
    expect(context).not.toHaveProperty('error_type');
    expect(context).not.toHaveProperty('error');
  });
});
