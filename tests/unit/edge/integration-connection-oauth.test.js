const { expectEdgeEnvelope, expectEdgeError } = require('./response-contract-helpers');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ts = require('typescript');
const { createHash, webcrypto } = require('crypto');

const functionsRoot = path.resolve(__dirname, '../../../supabase/functions');
const compiled = new Map();
const CONNECTION = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';
const USER = '22222222-2222-4222-8222-222222222222';
const SESSION = '33333333-3333-4333-8333-333333333333';
const ATTEMPT = '44444444-4444-4444-8444-444444444444';
const CLAIM = '55555555-5555-4555-8555-555555555555';
const ORIGIN = 'https://console.example.test';
const sha = (value, encoding = 'hex') => createHash('sha256').update(value).digest(encoding);
const tokens = { token_type: 'Bearer', access_token: 'private-access', refresh_token: 'private-refresh', expires_in: 60 };
const approved = {
  provider_key: 'approved-provider', authorization_url: 'https://identity.example.test/authorize', token_url: 'https://identity.example.test/token',
  client_id: 'owner-configured-client', scopes: ['shipments.read'],
  redirect_uri: `${ORIGIN}/api/automation-marketplace/oauth/callback`, console_origin: ORIGIN,
};
const jwt = (claims) => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.verified`;

function loadHandler({ env, createClient, fetch, resolveDns, console }) {
  let handler;
  const loaded = new Map();
  const context = vm.createContext({
    URL, URLSearchParams, Request, Response, Headers, TextEncoder, TextDecoder, Uint8Array, AbortController, DOMException,
    setTimeout, clearTimeout, atob, btoa, performance, crypto: webcrypto, fetch, console,
    Deno: { env: { get: (key) => env[key] }, serve: (fn) => { handler = fn; }, resolveDns, createHttpClient: (options) => ({ options }) },
  });
  const load = (filename) => {
    if (loaded.has(filename)) return loaded.get(filename).exports;
    const module = { exports: {} };
    loaded.set(filename, module);
    if (!compiled.has(filename)) {
      compiled.set(filename, ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        fileName: `${filename}.ts`, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText);
    }
    const localRequire = (specifier) => {
      if (specifier.startsWith('npm:@supabase/supabase-js@')) return { createClient };
      if (specifier.startsWith('./_shared/')) return load(path.join(functionsRoot, specifier.slice(2)));
      return load(path.resolve(path.dirname(filename), specifier));
    };
    new vm.Script(`(function(require, module, exports) {\n${compiled.get(filename)}\n})`, { filename })
      .runInContext(context)(localRequire, module, module.exports);
    return module.exports;
  };
  load(path.join(functionsRoot, 'integration-connection-oauth/index.ts'));
  return handler;
}

// The store models the four database operations: hashed single-use state bound to user, session and generation.
function setup({ env = {}, provider = {}, provided = () => Response.json(tokens), dns = ['93.184.216.34'] } = {}) {
  const store = {
    configured: true, denied: false, status: 'ready', generation: 0, session: SESSION, provider: { ...approved, ...provider },
    refreshToken: 'old-refresh', attempts: new Map(), finished: [],
  };
  const context = () => ({
    configured: true, connection_id: CONNECTION, provider_key: store.provider.provider_key, status: store.status,
    credential_generation: store.generation, provider_binding: { ...store.provider }, binding_hash: sha(JSON.stringify(store.provider)),
  });
  const refused = { data: null, error: { message: 'private database detail' } };
  const userRpc = jest.fn(async (name, args) => {
    if (store.denied) return refused;
    if (name === 'integration_connection_oauth_context_v1') return { data: store.configured ? context() : { configured: false }, error: null };
    store.attempts.set(args.p_state_hash, { ...args, session: store.session, ...context() });
    return { data: { attempt_id: ATTEMPT, binding_hash: context().binding_hash, credential_generation: store.generation }, error: null };
  });
  const serviceRpc = jest.fn(async (name, args) => {
    if (name === 'integration_connection_oauth_finish_v1') {
      store.finished.push(args);
      // As in the database: a working connection ends only when the provider refuses the stored grant.
      if (args.p_status === 'ready' || store.status !== 'ready' || args.p_status_reason === 'invalid_grant') store.status = args.p_status;
      return { data: { ok: true, connection_status: store.status }, error: null };
    }
    const attempt = store.attempts.get(args.p_state_hash);
    if (!attempt || attempt.claimed || args.p_actor_user_id !== USER || args.p_session_id !== attempt.session || args.p_operation !== attempt.p_operation) return refused;
    attempt.claimed = true;
    return { data: { ...attempt, attempt_id: ATTEMPT, claim_token: CLAIM, pkce_verifier: attempt.p_pkce_verifier, refresh_token: store.refreshToken }, error: null };
  });
  const getUser = jest.fn(async () => ({ data: { user: { id: USER } }, error: null }));
  const fetch = jest.fn(async () => provided());
  const resolveDns = jest.fn(async (_host, type) => type === 'A' ? dns : []);
  const console = { error: jest.fn(), warn: jest.fn(), log: jest.fn(), info: jest.fn() };
  const createClient = jest.fn((_url, key) => key === 'service' ? { rpc: serviceRpc } : { rpc: userRpc, auth: { getUser } });
  const handler = loadHandler({
    createClient, fetch, resolveDns, console,
    env: {
      EDGE_SUPABASE_URL: 'https://api.example.test', EDGE_SUPABASE_ANON_KEY: 'anon', EDGE_SUPABASE_SERVICE_ROLE_KEY: 'service',
      API_GATEWAY_CORS_ALLOW_ORIGINS: `${ORIGIN},https://other.example.test`, EDGE_ENVIRONMENT: 'stg',
      API_CALLER_GUARDED_EGRESS_PROXY_URL: 'https://egress.example.test', ...env,
    },
  });
  const call = async (body, headers = {}) => {
    const response = await handler(new Request('https://api.example.test/functions/v1/integration-connection-oauth', {
      method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { origin: ORIGIN, 'content-type': 'application/json', authorization: `Bearer ${jwt({ sub: USER, session_id: SESSION })}`, ...headers },
    }));
    const text = await response.text();
    expect(text).not.toMatch(/private-|old-refresh|private database detail/);
    expect(response.headers.get('cache-control')).toBe('no-store');
    return { status: response.status, body: JSON.parse(text) };
  };
  const start = async () => new URL((await call({ action: 'start', connection_id: CONNECTION })).body.authorization_url);
  return { store, userRpc, serviceRpc, getUser, fetch, console, createClient, handler, call, start };
}

test('starts with PKCE and stores only the state hash, never showing the verifier', async () => {
  const h = setup();
  const url = await h.start();
  const [stateHash, attempt] = [...h.store.attempts][0];
  expect(stateHash).toBe(sha(url.searchParams.get('state')));
  expect(Object.fromEntries(url.searchParams)).toMatchObject({
    response_type: 'code', client_id: approved.client_id, redirect_uri: approved.redirect_uri, scope: 'shipments.read',
    code_challenge_method: 'S256', code_challenge: sha(attempt.p_pkce_verifier, 'base64url'),
  });
  expect(url.href).not.toContain(attempt.p_pkce_verifier);
  expect(h.serviceRpc).not.toHaveBeenCalled();
});

test('completes the callback once through the guarded proxy and keeps tokens server-side', async () => {
  const h = setup();
  const state = (await h.start()).searchParams.get('state');
  const done = await h.call({ action: 'callback', state, code: 'one-use-code' });
  expect(done.status).toBe(200);
  expectEdgeEnvelope(done.body, { ok: true, connection_id: CONNECTION, status: 'connected' });
  const [target, init] = h.fetch.mock.calls[0];
  expect(target).toBe(approved.token_url);
  expect(init).toMatchObject({ method: 'POST', redirect: 'manual', client: { options: { proxy: { url: 'https://egress.example.test' } } } });
  expect(Object.fromEntries(new URLSearchParams(init.body))).toEqual({
    client_id: approved.client_id, grant_type: 'authorization_code', code: 'one-use-code',
    code_verifier: [...h.store.attempts.values()][0].p_pkce_verifier, redirect_uri: approved.redirect_uri,
  });
  expect(h.store.finished).toEqual([expect.objectContaining({
    p_attempt_id: ATTEMPT, p_claim_token: CLAIM, p_status: 'ready', p_status_reason: null,
    p_secret_payload: { access_token: 'private-access', token_type: 'Bearer', refresh_token: 'private-refresh' },
  })]);
  expect((await h.call({ action: 'callback', state, code: 'one-use-code' })).status).toBe(409);
  expect(h.fetch).toHaveBeenCalledTimes(1);
  for (const log of Object.values(h.console)) expect(log).not.toHaveBeenCalled();
});

test('refresh keeps the old refresh token when the provider returns none', async () => {
  const h = setup({ provided: () => Response.json({ ...tokens, refresh_token: undefined }) });
  expectEdgeEnvelope((await h.call({ action: 'refresh', connection_id: CONNECTION })).body, { ok: true, connection_id: CONNECTION, status: 'refreshed' });
  expect(h.store.finished[0].p_secret_payload.refresh_token).toBe('old-refresh');
});

// Was 'reauth_required' for every case: cancelling, or one failed renewal, emptied credentials that still worked.
test.each([['ready', 'unchanged'], ['draft', 'reauth_required']])('a refusal at the provider ends the attempt of a %s connection without a token request', async (before, status) => {
  const h = setup();
  h.store.status = before;
  const state = (await h.start()).searchParams.get('state');
  expectEdgeEnvelope((await h.call({ action: 'callback', state, denied: true })).body, { ok: false, connection_id: CONNECTION, status });
  expect(h.fetch).not.toHaveBeenCalled();
  expect(h.store.finished[0]).toMatchObject({ p_status: 'reauth_required', p_secret_payload: null, p_status_reason: 'authorization_denied' });
});

test.each([
  ['provider error', { provided: () => Response.json({ error: 'private-provider-error' }, { status: 400 }) }],
  ['provider outage', { provided: () => Response.json({ error: 'invalid_grant' }, { status: 503 }) }],
  ['timeout', { provided: () => { throw new DOMException('private-timeout', 'TimeoutError'); } }],
  ['redirect', { provided: () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.test' } }) }],
  ['non-JSON body', { provided: () => new Response(JSON.stringify(tokens), { headers: { 'content-type': 'text/plain' } }) }],
  ['oversized body', { provided: () => Response.json({ ...tokens, padding: 'x'.repeat(70_000) }) }],
  ['wrong token type', { provided: () => Response.json({ ...tokens, token_type: 'mac' }) }],
  ['private address', { dns: ['10.0.0.5'] }],
])('%s keeps the working connection and is never retried', async (_name, options) => {
  const h = setup(options);
  expectEdgeEnvelope((await h.call({ action: 'refresh', connection_id: CONNECTION })).body, { ok: false, connection_id: CONNECTION, status: 'unchanged' });
  expect(h.fetch.mock.calls.length).toBeLessThanOrEqual(1);
  expect(h.store.finished).toEqual([expect.objectContaining({ p_status_reason: 'token_exchange_failed', p_secret_payload: null })]);
});

test.each([400, 401])('only a refused grant (%s invalid_grant) asks for a new sign-in after a renewal', async (status) => {
  const h = setup({ provided: () => Response.json({ error: 'invalid_grant', error_description: 'private-detail' }, { status }) });
  expectEdgeEnvelope((await h.call({ action: 'refresh', connection_id: CONNECTION })).body, { ok: false, connection_id: CONNECTION, status: 'reauth_required' });
  expect(h.store.finished).toEqual([expect.objectContaining({ p_status_reason: 'invalid_grant', p_secret_payload: null })]);
});

test('a refused code keeps the working connection', async () => {
  const h = setup({ provided: () => Response.json({ error: 'invalid_grant' }, { status: 400 }) });
  const state = (await h.start()).searchParams.get('state');
  expect((await h.call({ action: 'callback', state, code: 'one-use-code' })).body.status).toBe('unchanged');
  expect(h.store.finished[0].p_status_reason).toBe('token_exchange_failed');
});

test('a callback from another session is refused before any token request', async () => {
  const h = setup();
  const state = (await h.start()).searchParams.get('state');
  const other = jwt({ sub: USER, session_id: '66666666-6666-4666-8666-666666666666' });
  const refused = await h.call({ action: 'callback', state, code: 'one-use-code' }, { authorization: `Bearer ${other}` });
  expect(refused.status).toBe(409);
  expectEdgeError(refused.body, 'oauth_attempt_unconfirmed');
  expect(h.fetch).not.toHaveBeenCalled();
});

test('a provider setup changed after the start is refused', async () => {
  const h = setup();
  const state = (await h.start()).searchParams.get('state');
  h.store.provider.token_url = 'https://changed.example.test/token';
  expect((await h.call({ action: 'callback', state, code: 'one-use-code' })).status).toBe(409);
  expect(h.fetch).not.toHaveBeenCalled();
});

test.each([
  ['another redirect path', { redirect_uri: `${ORIGIN}/elsewhere` }],
  ['another redirect origin', { redirect_uri: 'https://other.example.test/api/automation-marketplace/oauth/callback' }],
  ['a plain HTTP token address', { token_url: 'http://identity.example.test/token' }],
  ['an odd token port', { token_url: 'https://identity.example.test:8443/token' }],
])('refuses provider setup with %s', async (_name, provider) => {
  const h = setup({ provider });
  expect((await h.call({ action: 'start', connection_id: CONNECTION })).status).toBe(403);
  expect(h.store.attempts.size).toBe(0);
});

test('access is decided by the user session and the approved origin', async () => {
  const h = setup();
  const start = { action: 'start', connection_id: CONNECTION };
  expect((await h.call(start, { authorization: '' })).status).toBe(401);
  expect((await h.call(start, { authorization: `Bearer ${jwt({ sub: SESSION, session_id: SESSION })}` })).status).toBe(401);
  expect((await h.call(start, { origin: 'https://evil.example.test' })).body.error.code).toBe('origin_not_allowed');
  expect((await h.call(start, { origin: 'https://other.example.test' })).body.error.code).toBe('origin_mismatch');
  h.getUser.mockResolvedValueOnce({ data: { user: null }, error: { message: 'expired' } });
  expect((await h.call(start)).status).toBe(401);
  h.store.denied = true;
  expect((await h.call(start)).body.error.code).toBe('connection_not_authorized');
  expect(h.store.attempts.size).toBe(0);
  expect(h.createClient.mock.calls.every(([, key]) => key === 'anon')).toBe(true);
});

test.each([
  '{', {}, { action: 'start', connection_id: 'x' }, { action: 'start', connection_id: CONNECTION, redirect_uri: 'https://evil.example.test' },
  { action: 'callback', state: 'x', code: 'c' }, { action: 'callback', state: `${CONNECTION}.${'a'.repeat(43)}` },
  { action: 'callback', state: `${CONNECTION}.${'a'.repeat(43)}`, code: 'c'.repeat(4097) }, 'x'.repeat(9000),
])('refuses malformed request %#', async (body) => {
  const h = setup();
  expect((await h.call(body)).status).toBe(400);
  expect(h.createClient).not.toHaveBeenCalled();
});

test.each([
  ['no provider setup', {}, false],
  ['no guarded proxy', { API_CALLER_GUARDED_EGRESS_PROXY_URL: undefined }, true],
  ['private guarded proxy', { API_CALLER_GUARDED_EGRESS_PROXY_URL: 'https://10.0.0.5' }, true],
  ['no service key', { EDGE_SUPABASE_SERVICE_ROLE_KEY: undefined }, true],
])('%s stops before an attempt starts', async (_name, env, configured) => {
  const h = setup({ env });
  h.store.configured = configured;
  const refused = await h.call({ action: 'refresh', connection_id: CONNECTION });
  expect(refused.status).toBe(503);
  expectEdgeError(refused.body, 'oauth_not_configured');
  expect(h.store.attempts.size).toBe(0);
});
