const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomBytes } = require('node:crypto');

const origin = 'https://gateway.example.test';
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = role => [encode({ alg: 'HS256' }), encode({ role }), randomBytes(32).toString('base64url')].join('.');
const bindings = {
  UPSTREAM_ORIGIN: origin,
  TENANT_STORAGE_ERASURE_ENABLED: 'true',
  TENANT_STORAGE_ERASURE_TOKEN: randomBytes(32).toString('base64url'),
  SUPABASE_ANON_KEY: jwt('anon'),
};
let scheduled;
let post;
beforeAll(async () => {
  const worker = await import(pathToFileURL(path.resolve(
    __dirname, '../../../tooling/apps/api-ingress-worker/src/index.mjs'
  )).href);
  scheduled = worker.default.scheduled;
});
beforeEach(() => {
  post = jest.spyOn(globalThis, 'fetch').mockImplementation(async url =>
    new Response(null, { status: url.pathname.endsWith('/outbound-wake') ? 202 : 200 }));
});
afterEach(() => jest.restoreAllMocks());

test('default hold leaves only the existing outbound tick', async () => {
  await scheduled({}, { UPSTREAM_ORIGIN: origin });
  expect(post.mock.calls.map(([url]) => url.pathname)).toEqual(['/functions/v1/outbound-wake']);
});

test('scheduled dispatch carries only the gateway JWT, dedicated token and empty object', async () => {
  await scheduled({}, bindings);
  expect(post).toHaveBeenCalledTimes(2);
  expect(post).toHaveBeenCalledWith(new URL('/functions/v1/tenant-storage-erasure', origin), {
    method: 'POST', redirect: 'error', body: '{}', signal: expect.any(AbortSignal),
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + bindings.SUPABASE_ANON_KEY,
      'x-tenant-storage-erasure-token': bindings.TENANT_STORAGE_ERASURE_TOKEN,
    },
  });
});

test.each([
  { SUPABASE_ANON_KEY: jwt('service_role') },
  { SUPABASE_ANON_KEY: 'malformed' },
  { TENANT_STORAGE_ERASURE_TOKEN: undefined },
  { TENANT_STORAGE_ERASURE_TOKEN: 'x'.repeat(31) },
  { TENANT_STORAGE_ERASURE_TOKEN: 'x'.repeat(129) },
  { TENANT_STORAGE_ERASURE_TOKEN: 'sb_secret_' + 'x'.repeat(32) },
  { TENANT_STORAGE_ERASURE_TOKEN: 'x'.repeat(32) + '/' },
])('unsafe dispatch config fails closed without suppressing outbound wake (%#)', async invalid => {
  await expect(scheduled({}, { ...bindings, ...invalid })).rejects.toThrow('unconfigured');
  expect(post.mock.calls.map(([url]) => url.pathname)).toEqual(['/functions/v1/outbound-wake']);
});

test('a rejected dispatch is surfaced without repeating the mutation', async () => {
  post.mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockResolvedValueOnce(new Response(null, { status: 502 }));
  await expect(scheduled({}, bindings)).rejects.toThrow('Tenant erasure dispatch failed');
  expect(post).toHaveBeenCalledTimes(2);
});
