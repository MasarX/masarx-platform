const { expectEdgeEnvelope } = require('./response-contract-helpers');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const file = path.resolve(__dirname, '../../../supabase/functions/support-case-files/index.ts');
const org = randomUUID();
const supportCase = randomUUID();
const message = randomUUID();
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const key = `${org}/support/${supportCase}/${randomUUID()}.png`;
const slot = { organization_id: org, storage_bucket: 'fieldops-evidence', storage_key: key };
let shared;
let cors;
beforeAll(async () => {
  shared = await import('../../../supabase/functions/_shared/mod.mjs');
  cors = await import('../../../supabase/functions/_shared/cors.mjs');
});

function start({ slotAnswer = { data: slot }, sendAnswer = { data: { ok: true, replayed: false, support_message_id: message } }, uploadAnswer = {} } = {}) {
  const env = { EDGE_SUPABASE_URL: 'https://api.example.test', EDGE_SUPABASE_ANON_KEY: 'anon', EDGE_SUPABASE_SERVICE_ROLE_KEY: 'service' };
  const rpc = jest.fn(async (name) => (name === 'support_case_file_slot_v1' ? slotAnswer : sendAnswer));
  const upload = jest.fn(async () => uploadAnswer);
  const remove = jest.fn(async () => ({}));
  const clients = [];
  let serve;
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, {
    exports: {}, Request, Response, Headers, Blob, FormData, Uint8Array, crypto: globalThis.crypto ?? require('node:crypto').webcrypto,
    Deno: { serve: (handler) => { serve = handler; } },
    require(name) {
      if (name.startsWith('npm:@supabase')) {
        return {
          createClient: (_url, apiKey, options) => {
            const authorization = new Headers(options.global?.headers).get('authorization');
            clients.push({ apiKey, authorization, fetch: options.global?.fetch });
            return { rpc, storage: { from: () => ({ upload, remove }) } };
          },
        };
      }
      return name.endsWith('/cors.mjs') ? cors : { ...shared, readEnv: (name) => env[name] || '' };
    },
  });
  const send = (bytes = png, { name = 'photo.png', type = 'image/png', fields = {}, headers = { authorization: 'Bearer caller' } } = {}) => {
    const form = new FormData();
    if (bytes) form.set('file', new Blob([bytes], { type }), name);
    for (const [field, value] of Object.entries({ support_case_id: supportCase, idempotency_key: 'k1', body: 'see it', ...fields })) form.set(field, value);
    return serve(new Request('https://api.example.test/functions/v1/support-case-files', { method: 'POST', headers, body: form }));
  };
  return { send, serve: (request) => serve(request), rpc, upload, remove, clients };
}

test('stores the bytes at the place the database gave and sends them as the caller', async () => {
  const app = start();
  const response = await app.send();
  expect(response.status).toBe(200);
  expectEdgeEnvelope(await response.json(), { ok: true, replayed: false, support_message_id: message });
  const args = { support_case_id: supportCase, idempotency_key: 'k1', body: 'see it', internal: false, file_name: 'photo.png',
    mime_type: 'image/png', size_bytes: png.length, sha256: createHash('sha256').update(png).digest('hex') };
  expect(app.rpc.mock.calls.map(([name, value]) => [name, { ...value.p_args }])).toEqual([
    ['support_case_file_slot_v1', args], ['support_case_file_send_v1', args]]);
  expect(app.upload).toHaveBeenCalledWith(key, expect.anything(), { contentType: 'image/png', upsert: false });
  expect(app.clients).toEqual([
    { apiKey: 'anon', authorization: 'Bearer caller', fetch: shared.fetchSupabase },
    { apiKey: 'service', authorization: null, fetch: shared.fetchSupabase },
  ]);
  expect(app.remove).not.toHaveBeenCalled();
});

test('the bytes decide the type, not the browser', async () => {
  const app = start();
  expect((await app.send(new TextEncoder().encode('<script>1</script>'))).status).toBe(415);
  expect((await app.send(new TextEncoder().encode('<svg/>'), { type: 'image/svg+xml', name: 'a.svg' })).status).toBe(415);
  expect(app.rpc).not.toHaveBeenCalled();
  await app.send(new TextEncoder().encode('%PDF-1.7 x'), { type: 'image/png' });
  expect(app.rpc.mock.calls[0][1].p_args.mime_type).toBe('application/pdf');
});

test('refuses without a sign-in, without a file, and over the size bound before asking the database', async () => {
  const app = start();
  expect((await app.send(png, { headers: {} })).status).toBe(401);
  expect((await app.send(null)).status).toBe(400);
  expect((await app.serve(new Request('https://api.example.test/x', { method: 'POST', body: '{}', headers: { authorization: 'Bearer caller', 'content-type': 'application/json' } }))).status).toBe(415);
  expect((await app.serve(new Request('https://api.example.test/x', { method: 'POST', body: new Uint8Array(12 * 1024 * 1024),
    headers: { authorization: 'Bearer caller', 'content-type': 'multipart/form-data; boundary=x' } }))).status).toBe(413);
  expect(app.rpc).not.toHaveBeenCalled();
});

test.each([
  ['42501', 'support_file_forbidden', 403, 'support_file_forbidden'],
  ['42501', 'Capability denied: support.write', 403, 'support_file_forbidden'],
  ['54000', 'support_file_limit_reached', 409, 'support_file_limit_reached'],
  ['XX000', 'internal detail', 502, 'support_file_failed'],
])('stores nothing when the database refuses (%s %s)', async (code, text, status, answer) => {
  const app = start({ slotAnswer: { error: { code, message: text } } });
  const response = await app.send();
  expect(response.status).toBe(status);
  expect((await response.json()).error.code).toBe(answer);
  expect(app.upload).not.toHaveBeenCalled();
});

test('never stores outside the organization the database named', async () => {
  const app = start({ slotAnswer: { data: { ...slot, storage_key: `${randomUUID()}/support/x.png` } } });
  expect((await app.send()).status).toBe(502);
  expect(app.upload).not.toHaveBeenCalled();
});

test('a repeat of a sent file stores and sends nothing', async () => {
  const app = start({ slotAnswer: { data: { ...slot, support_message_id: message } } });
  expectEdgeEnvelope(await (await app.send()).json(), { ok: true, replayed: true, support_message_id: message });
  expect(app.upload).not.toHaveBeenCalled();
});

test('takes away only a file this request stored, and only when the database surely refused', async () => {
  const refused = { error: { code: '55000', message: 'support_file_case_closed' } };
  const own = start({ sendAnswer: refused });
  expect((await own.send()).status).toBe(409);
  expect(own.remove).toHaveBeenCalledWith([key]);
  const earlier = start({ sendAnswer: refused, uploadAnswer: { error: { statusCode: '409', name: 'StorageApiError' } } });
  await earlier.send();
  expect(earlier.remove).not.toHaveBeenCalled();
  const unknown = start({ sendAnswer: { error: { message: 'fetch failed' } } });
  expect((await unknown.send()).status).toBe(502);
  expect(unknown.remove).not.toHaveBeenCalled();
});

test('continues when an earlier try already stored the same file', async () => {
  const app = start({ uploadAnswer: { error: { statusCode: '409', name: 'StorageApiError' } } });
  expect((await app.send()).status).toBe(200);
});
