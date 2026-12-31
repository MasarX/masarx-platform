const { expectEdgeError } = require('./response-contract-helpers');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const ts = require('typescript');

const functionsRoot = path.resolve(__dirname, '../../../supabase/functions');
const landingRoot = path.resolve(__dirname, '../../../docs/marketing/landing-v2');
const ORIGIN = 'https://landing.example.test';
const TOKEN = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';
const RETRY = '22222222-2222-4222-8222-222222222222';
const ATTEMPT = '33333333-3333-4333-8333-333333333333';
const ORG = '00000000-0000-0000-0000-000000000000';
const REQUEST_ID = '55555555-5555-4555-8555-555555555555';
const compiled = new Map();

// Minimal valid 1x1 PNG container (signature + IHDR + IDAT + IEND).
const VALID_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const VALID_PNG_BYTES = Buffer.from(VALID_PNG_BASE64, 'base64');
// Minimal valid JPEG container (SOI + SOF0 + SOS + entropy + EOI).
const VALID_JPEG_BYTES = Buffer.from([
  0xff, 0xd8,
  0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
  0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00,
  0xff, 0xd9,
]);
const VALID_JPEG_BASE64 = VALID_JPEG_BYTES.toString('base64');
const VALID_PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
const VALID_PDF_BASE64 = VALID_PDF_BYTES.toString('base64');
// ISO BMFF / HEIC header ("....ftypheic").
const HEIC_BYTES = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x68, 0x65, 0x69, 0x63, 0x00, 0x00, 0x00, 0x00,
  0x6d, 0x69, 0x66, 0x31, 0x68, 0x65, 0x69, 0x63,
]);
// Synthetic camera/scanner trailers & prefixes matching review-2826 layouts.
const SAMSUNG_TRAILER_JPEG = Buffer.concat([VALID_JPEG_BYTES, Buffer.from('SEFT\x00\x00\x00\x08SEFH', 'binary')]);
const MPF_SECOND_IMAGE_JPEG = Buffer.concat([VALID_JPEG_BYTES, VALID_JPEG_BYTES]);
const MOTION_PHOTO_JPEG = Buffer.concat([
  VALID_JPEG_BYTES,
  Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
]);
const ZERO_PADDED_JPEG = Buffer.concat([VALID_JPEG_BYTES, Buffer.from([0x00, 0x00, 0x00, 0x00])]);
const NEWLINE_TRAILING_JPEG = Buffer.concat([VALID_JPEG_BYTES, Buffer.from('\n', 'utf8')]);
const TRAILING_BYTES_PNG = Buffer.concat([VALID_PNG_BYTES, Buffer.from([0xde, 0xad, 0xbe, 0xef])]);
const BOM_PDF = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), VALID_PDF_BYTES]);
const LEADING_NEWLINE_PDF = Buffer.concat([Buffer.from('\r\n\n', 'utf8'), VALID_PDF_BYTES]);
const PJL_HEADER_PDF = Buffer.concat([Buffer.from('\x1b%-12345X@PJL ENTER LANGUAGE=PDF\r\n', 'utf8'), VALID_PDF_BYTES]);
const PAST_1024_PDF = Buffer.concat([Buffer.alloc(1024, 0x20), VALID_PDF_BYTES]);
const BOM_JSON = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"reference":"owned"}', 'utf8')]);

function load(name) {
  const calls = [];
  let handler;
  const client = {
    rpc: async (rpcName, args) => {
      if (rpcName === 'driver_application_rate_limit_v1') {
        return { data: { ok: true }, error: null };
      }
      calls.push([rpcName, args]);
      if (rpcName === 'driver_application_document_reserve_v1') {
        const manifest = args.p_documents.map((d, i) => ({
          ...d,
          storage_bucket: 'fieldops-evidence',
          storage_key: `${ORG}/driver-applications/${REQUEST_ID}/${ATTEMPT}/${i + 1}-${d.sha256}`,
        }));
        return { data: { ok: true, new_attempt: true, attempt_id: ATTEMPT, organization_id: ORG, request_id: REQUEST_ID, manifest }, error: null };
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
    DRIVER_SIGNUP_IP_HASH_SALT: 'fixture-driver-salt',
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
      headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-real-ip': '203.0.113.10' },
      body,
    })),
    send: (payload) => handler(new Request(`https://edge.example.test/functions/v1/${name}`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-real-ip': '203.0.113.10' },
      body: JSON.stringify(payload),
    })),
  };
}

describe('driver-application-documents upload byte validation and headers', () => {
  test.each([
    ['HEIC photo named .jpg claiming image/jpeg', { type: 'id', file_name: 'IMG_0001.jpg', content_type: 'image/jpeg', base64: HEIC_BYTES.toString('base64') }],
    ['disallowed image/heic content type', { type: 'id', file_name: 'IMG_0001.heic', content_type: 'image/heic', base64: HEIC_BYTES.toString('base64') }],
    ['HTML claiming image/png', { type: 'id', file_name: 'id.png', content_type: 'image/png', base64: Buffer.from('<script>alert(1)</script>').toString('base64') }],
    ['HTML claiming image/jpeg', { type: 'id', file_name: 'id.jpg', content_type: 'image/jpeg', base64: Buffer.from('<html><body>x</body></html>').toString('base64') }],
    ['HTML claiming application/pdf', { type: 'license', file_name: 'license.pdf', content_type: 'application/pdf', base64: Buffer.from('<svg onload=alert(1)>').toString('base64') }],
    ['PDF header past first 1024 bytes', { type: 'license', file_name: 'offset.pdf', content_type: 'application/pdf', base64: PAST_1024_PDF.toString('base64') }],
    ['non-JSON HTML claiming application/json', { type: 'meta', file_name: 'meta.json', content_type: 'application/json', text: '<script>alert(1)</script>' }],
    ['scalar string claiming application/json', { type: 'meta', file_name: 'meta.json', content_type: 'application/json', text: '"just-a-string"' }],
    ['PNG bytes claiming application/pdf', { type: 'id', file_name: 'id.pdf', content_type: 'application/pdf', base64: VALID_PNG_BASE64 }],
  ])('rejects mismatched or unsupported file type (%s) with dedicated error code before reserve', async (_label, doc) => {
    const app = load('driver-application-documents');
    const res = await app.send({ token: TOKEN, retry_key: RETRY, documents: [doc] });
    expect(res.status).toBe(400);
    expectEdgeError(await res.json(), 'unsupported_document_file_type');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(app.calls).toEqual([]);
  });

  test('rejects unknown document fields and unknown top-level fields with invalid_document_manifest before reserve', async () => {
    const appDoc = load('driver-application-documents');
    const resDoc = await appDoc.send({
      token: TOKEN,
      retry_key: RETRY,
      documents: [{ type: 'license', file_name: 'ok.pdf', content_type: 'application/pdf', base64: VALID_PDF_BASE64, unexpected: true }],
    });
    expect(resDoc.status).toBe(400);
    expectEdgeError(await resDoc.json(), 'invalid_document_manifest');
    expect(appDoc.calls).toEqual([]);

    const appTop = load('driver-application-documents');
    const resTop = await appTop.send({
      token: TOKEN,
      retry_key: RETRY,
      unexpected_flag: true,
      documents: [{ type: 'license', file_name: 'ok.pdf', content_type: 'application/pdf', base64: VALID_PDF_BASE64 }],
    });
    expect(resTop.status).toBe(400);
    expectEdgeError(await resTop.json(), 'invalid_document_manifest');
    expect(appTop.calls).toEqual([]);
  });

  test.each([
    ['valid PNG', { type: 'id', file_name: 'id.png', content_type: 'image/png', base64: VALID_PNG_BASE64 }],
    ['PNG with 4 trailing bytes after IEND', { type: 'id', file_name: 'id-trailing.png', content_type: 'image/png', base64: TRAILING_BYTES_PNG.toString('base64') }],
    ['valid JPEG', { type: 'id', file_name: 'id.jpg', content_type: 'image/jpeg', base64: VALID_JPEG_BASE64 }],
    ['JPEG with Samsung-style trailer', { type: 'id', file_name: 'samsung.jpg', content_type: 'image/jpeg', base64: SAMSUNG_TRAILER_JPEG.toString('base64') }],
    ['JPEG with second image after first (MPF)', { type: 'id', file_name: 'hdr-mpf.jpg', content_type: 'image/jpeg', base64: MPF_SECOND_IMAGE_JPEG.toString('base64') }],
    ['JPEG motion photo with MP4 appended', { type: 'id', file_name: 'motion.jpg', content_type: 'image/jpeg', base64: MOTION_PHOTO_JPEG.toString('base64') }],
    ['JPEG with zero padding after EOI', { type: 'id', file_name: 'padded.jpg', content_type: 'image/jpeg', base64: ZERO_PADDED_JPEG.toString('base64') }],
    ['JPEG with trailing newline after EOI', { type: 'id', file_name: 'newline.jpg', content_type: 'image/jpeg', base64: NEWLINE_TRAILING_JPEG.toString('base64') }],
    ['valid PDF', { type: 'license', file_name: 'license.pdf', content_type: 'application/pdf', base64: VALID_PDF_BASE64 }],
    ['PDF with UTF-8 BOM before %PDF-', { type: 'license', file_name: 'bom.pdf', content_type: 'application/pdf', base64: BOM_PDF.toString('base64') }],
    ['PDF with leading newline before %PDF-', { type: 'license', file_name: 'leading-nl.pdf', content_type: 'application/pdf', base64: LEADING_NEWLINE_PDF.toString('base64') }],
    ['PDF with printer PJL header within first 1024 bytes', { type: 'license', file_name: 'scanner-pjl.pdf', content_type: 'application/pdf', base64: PJL_HEADER_PDF.toString('base64') }],
    ['valid JSON object', { type: 'meta', file_name: 'meta.json', content_type: 'application/json', text: '{"reference":"owned"}' }],
    ['JSON object with UTF-8 BOM', { type: 'meta', file_name: 'meta-bom.json', content_type: 'application/json', base64: BOM_JSON.toString('base64') }],
  ])('accepts %s, sets defensive headers, and pins non-active upload contentType', async (_label, doc) => {
    const app = load('driver-application-documents');
    const res = await app.send({ token: TOKEN, retry_key: RETRY, documents: [doc] });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    const upload = app.calls.find((c) => c[0] === 'upload');
    expect(upload).toBeDefined();
    expect(upload[1].options).toEqual({ upsert: false, contentType: doc.content_type });
  });

  test.each([
    ['double dots inside Latin file name', 'licence..jpg', 'licence..jpg'],
    ['double dots inside Arabic file name', 'رخصة..jpg', 'رخصة..jpg'],
    ['name longer than 180 chars is shortened', `${'a'.repeat(200)}.jpg`, 'a'.repeat(180)],
    ['path separators are stripped instead of refused', '../dir/escape.pdf', '..direscape.pdf'],
    ['backslash separators are stripped', 'dir\\escape.pdf', 'direscape.pdf'],
    ['control characters are stripped', 'ok\n\r\t.pdf', 'ok.pdf'],
    ['dot-only fallback after cleaning', '../..', 'document'],
  ])('cleans file name (%s) instead of refusing the upload', async (_label, rawName, expectedName) => {
    const app = load('driver-application-documents');
    const res = await app.send({
      token: TOKEN,
      retry_key: RETRY,
      documents: [{ type: 'license', file_name: rawName, content_type: 'application/pdf', base64: VALID_PDF_BASE64 }],
    });
    expect(res.status).toBe(200);
    const reserve = app.calls.find((c) => c[0] === 'driver_application_document_reserve_v1');
    expect(reserve[1].p_documents[0].file_name).toBe(expectedName);
    expect(reserve[1].p_documents[0].file_name.length).toBeLessThanOrEqual(180);
    expect(reserve[1].p_documents[0].file_name).not.toMatch(/[\/\\\x00-\x1f\x7f]/);
  });

  test('keeps shared raster-images helpers strict-EOF and rejects driver-applications keys in canonicalStorageKey', async () => {
    const raster = await import(path.join(functionsRoot, '_shared/raster-images.mjs'));
    expect(raster.isJpegContainer(VALID_JPEG_BYTES)).toBe(true);
    expect(raster.isJpegContainer(SAMSUNG_TRAILER_JPEG)).toBe(false);
    expect(raster.isPngContainer(VALID_PNG_BYTES)).toBe(true);
    expect(raster.isPngContainer(TRAILING_BYTES_PNG)).toBe(false);

    const mod = await import(path.join(functionsRoot, '_shared/mod.mjs'));
    expect(mod.canonicalStorageKey(`driver-applications/${TOKEN}/${ATTEMPT}/1-abc`, TOKEN)).toBeNull();
  });

  test('landing page maps unsupported_document_file_type to Arabic and English guidance copy', () => {
    const appSource = fs.readFileSync(path.join(landingRoot, 'app.js'), 'utf8');
    const contentSource = fs.readFileSync(path.join(landingRoot, 'content.js'), 'utf8');
    expect(appSource).toContain("data?.error?.code === 'unsupported_document_file_type'");
    expect(appSource).toContain("'driver_documents_unsupported_type'");
    const match = contentSource.match(/driver_documents_unsupported_type:\s*\{\s*en:\s*"([^"]+)",\s*ar:\s*"([^"]+)"\s*\}/);
    expect(match).not.toBeNull();
    expect(match[1]).toMatch(/JPEG.*PDF/i);
    expect(match[2]).toMatch(/JPEG.*PDF/i);
  });
});

describe('driver-application-status error sanitization', () => {
  test('does not reflect raw JSON parser error details in invalid_json responses', async () => {
    const app = load('driver-application-status');
    const res = await app.sendRaw('{"token": PRIVATE_UNQUOTED_SNIPPET');
    expect(res.status).toBe(400);
    const body = await res.json();
    expectEdgeError(body, 'invalid_json');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_UNQUOTED_SNIPPET');
    expect(app.calls).toEqual([]);
  });
});
