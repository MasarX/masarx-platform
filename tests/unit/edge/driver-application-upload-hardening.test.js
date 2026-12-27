const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const ts = require('typescript');

const functionsRoot = path.resolve(__dirname, '../../../supabase/functions');
const ORIGIN = 'https://landing.example.test';
const TOKEN = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';
const RETRY = '22222222-2222-4222-8222-222222222222';
const ATTEMPT = '33333333-3333-4333-8333-333333333333';
const compiled = new Map();

// Minimal valid 1x1 PNG container (signature + IHDR + IDAT + IEND).
const VALID_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
// Minimal valid JPEG container (SOI + SOF0 + SOS + entropy + EOI).
const VALID_JPEG_BYTES = Uint8Array.from([
  0xff, 0xd8,
  0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
  0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00,
  0xff, 0xd9,
]);
const VALID_JPEG_BASE64 = Buffer.from(VALID_JPEG_BYTES).toString('base64');
const VALID_PDF_BASE64 = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8').toString('base64');

function load(name) {
  const calls = [];
  let handler;
  const client = {
    rpc: async (rpcName, args) => {
      calls.push([rpcName, args]);
      if (rpcName === 'driver_application_document_reserve_v1') {
        const manifest = args.p_documents.map((d, i) => ({
          ...d,
          storage_bucket: 'fieldops-evidence',
          storage_key: `driver-applications/request/${ATTEMPT}/${i}`,
        }));
        return { data: { ok: true, new_attempt: true, attempt_id: ATTEMPT, manifest }, error: null };
      }
      if (rpcName === 'driver_application_document_apply_v1') {
        return { data: { ok: true, status: 'pending', attempt_id: ATTEMPT, application_state: 'documents_resubmitted' }, error: null };
      }
      if (rpcName === 'marketplace_application_status_by_token_v1') {
        return { data: { ok: true, status: 'pending', application_state: 'pending_review' }, error: null };
      }
      throw new Error(`Unexpected RPC: ${rpcName}`);
    },
    storage: {
      from: (bucket) => ({
        upload: async (key, bytes, options) => {
          calls.push(['upload', { bucket, key, bytes, options }]);
          return { data: { path: key }, error: null };
        },
        remove: async (keys) => ({ data: keys, error: null }),
      }),
    },
  };
  const env = {
    EDGE_SUPABASE_URL: 'https://db.example.test',
    EDGE_SUPABASE_SECRET_KEY: 'sb_secret_fixture',
    DRIVER_SIGNUP_CORS_ALLOW_ORIGINS: ORIGIN,
  };
  const sandbox = vm.createContext({
    Request, Response, Headers, URL, URLSearchParams, TextEncoder, TextDecoder,
    Uint8Array, ArrayBuffer, crypto: crypto.webcrypto, atob, btoa, setTimeout, clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    Deno: { env: { get: (key) => env[key] }, serve: (fn) => { handler = fn; } },
  });
  const cache = new Map();
  function moduleAt(file) {
    const resolved = path.resolve(file);
    if (cache.has(resolved)) return cache.get(resolved);
    const exports = {};
    cache.set(resolved, exports);
    if (!compiled.has(resolved)) {
      compiled.set(resolved, ts.transpileModule(fs.readFileSync(resolved, 'utf8'), {
        fileName: resolved.replace(/\.mjs$/, '.ts'),
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText);
    }
    const fn = vm.runInContext(`(function(require,exports){${compiled.get(resolved)}\n})`, sandbox);
    fn((spec) => spec === 'npm:@supabase/supabase-js@2.119.0'
      ? { createClient: () => client }
      : moduleAt(path.resolve(path.dirname(resolved), spec)), exports);
    return exports;
  }
  moduleAt(path.join(functionsRoot, name, 'index.ts'));
  return {
    calls,
    sendRaw: (body) => handler(new Request(`https://edge.example.test/functions/v1/${name}`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body,
    })),
    send: (payload) => handler(new Request(`https://edge.example.test/functions/v1/${name}`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })),
  };
}

describe('driver-application-documents upload byte validation and headers', () => {
  test.each([
    ['HTML claiming image/png', { type: 'id', file_name: 'id.png', content_type: 'image/png', base64: Buffer.from('<script>alert(1)</script>').toString('base64') }],
    ['HTML claiming image/jpeg', { type: 'id', file_name: 'id.jpg', content_type: 'image/jpeg', base64: Buffer.from('<html><body>x</body></html>').toString('base64') }],
    ['HTML claiming application/pdf', { type: 'license', file_name: 'license.pdf', content_type: 'application/pdf', base64: Buffer.from('<svg onload=alert(1)>').toString('base64') }],
    ['non-JSON HTML claiming application/json', { type: 'meta', file_name: 'meta.json', content_type: 'application/json', text: '<script>alert(1)</script>' }],
    ['scalar string claiming application/json', { type: 'meta', file_name: 'meta.json', content_type: 'application/json', text: '"just-a-string"' }],
    ['PNG bytes claiming application/pdf', { type: 'id', file_name: 'id.pdf', content_type: 'application/pdf', base64: VALID_PNG_BASE64 }],
  ])('rejects mismatched file bytes (%s) before reserve or storage upload', async (_label, doc) => {
    const app = load('driver-application-documents');
    const res = await app.send({ token: TOKEN, retry_key: RETRY, documents: [doc] });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: { code: 'invalid_document_manifest' } });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(app.calls).toEqual([]);
  });

  test.each([
    ['path traversal file_name', { type: 'license', file_name: '../escape.pdf', content_type: 'application/pdf', base64: VALID_PDF_BASE64 }],
    ['backslash path file_name', { type: 'license', file_name: 'dir\\escape.pdf', content_type: 'application/pdf', base64: VALID_PDF_BASE64 }],
    ['control char file_name', { type: 'license', file_name: 'ok\n.pdf', content_type: 'application/pdf', base64: VALID_PDF_BASE64 }],
    ['unknown document field', { type: 'license', file_name: 'ok.pdf', content_type: 'application/pdf', base64: VALID_PDF_BASE64, unexpected: true }],
  ])('rejects unsafe descriptor (%s) before reserve', async (_label, doc) => {
    const app = load('driver-application-documents');
    const res = await app.send({ token: TOKEN, retry_key: RETRY, documents: [doc] });
    expect(res.status).toBe(400);
    expect(app.calls).toEqual([]);
  });

  test('rejects unknown top-level fields before reserve', async () => {
    const app = load('driver-application-documents');
    const res = await app.send({
      token: TOKEN,
      retry_key: RETRY,
      unexpected_flag: true,
      documents: [{ type: 'license', file_name: 'ok.pdf', content_type: 'application/pdf', base64: VALID_PDF_BASE64 }],
    });
    expect(res.status).toBe(400);
    expect(app.calls).toEqual([]);
  });

  test.each([
    ['valid PNG', { type: 'id', file_name: 'id.png', content_type: 'image/png', base64: VALID_PNG_BASE64 }],
    ['valid JPEG', { type: 'id', file_name: 'id.jpg', content_type: 'image/jpeg', base64: VALID_JPEG_BASE64 }],
    ['valid PDF', { type: 'license', file_name: 'license.pdf', content_type: 'application/pdf', base64: VALID_PDF_BASE64 }],
    ['valid JSON object', { type: 'meta', file_name: 'meta.json', content_type: 'application/json', text: '{"reference":"owned"}' }],
  ])('accepts %s and sets defensive response headers', async (_label, doc) => {
    const app = load('driver-application-documents');
    const res = await app.send({ token: TOKEN, retry_key: RETRY, documents: [doc] });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(app.calls.some((c) => c[0] === 'upload')).toBe(true);
  });
});

describe('driver-application-status error sanitization', () => {
  test('does not reflect raw JSON parser error details in invalid_json responses', async () => {
    const app = load('driver-application-status');
    const res = await app.sendRaw('{"token": PRIVATE_UNQUOTED_SNIPPET');
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toEqual({ ok: false, error: { code: 'invalid_json' } });
    expect(JSON.stringify(body)).not.toContain('PRIVATE_UNQUOTED_SNIPPET');
    expect(app.calls).toEqual([]);
  });
});
