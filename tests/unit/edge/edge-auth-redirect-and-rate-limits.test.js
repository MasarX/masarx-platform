const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const ts = require('typescript');

const functionsRoot = path.resolve(__dirname, '../../../supabase/functions');
const ORIGIN = 'https://landing.example.test';
const CONSOLE_ORIGIN = 'https://console.example.test';
const TOKEN = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';
const RETRY = '22222222-2222-4222-8222-222222222222';
const ATTEMPT = '33333333-3333-4333-8333-333333333333';
const compiledCache = new Map();

function loadEdgeHandler(name, { env = {}, createClient, fetchImpl } = {}) {
  const environment = {
    EDGE_SUPABASE_URL: 'https://db.example.test',
    EDGE_SUPABASE_ANON_KEY: 'fixture.anon.jwt',
    EDGE_SUPABASE_SERVICE_ROLE_KEY: 'fixture.service.jwt',
    EDGE_SUPABASE_SECRET_KEY: 'sb_secret_fixture',
    DRIVER_SIGNUP_CORS_ALLOW_ORIGINS: ORIGIN,
    DRIVER_SIGNUP_IP_HASH_SALT: 'fixture-driver-salt',
    CONSOLE_V2_ORIGIN: CONSOLE_ORIGIN,
    ...env,
  };
  let handler;
  const sandbox = vm.createContext({
    Request, Response, Headers, URL, URLSearchParams, TextEncoder, TextDecoder,
    Uint8Array, ArrayBuffer, Blob, AbortController, AbortSignal, performance,
    crypto: crypto.webcrypto, setTimeout, clearTimeout, btoa, atob,
    console: { log() {}, warn() {}, error() {} },
    Deno: { env: { get: (key) => environment[key] }, serve: (fn) => { handler = fn; } },
    fetch: fetchImpl || (() => { throw new Error('Unexpected fetch'); }),
  });
  const cache = new Map();
  function load(file) {
    const resolved = path.resolve(file);
    if (!resolved.startsWith(functionsRoot + path.sep)) throw new Error(`Unexpected path: ${resolved}`);
    if (cache.has(resolved)) return cache.get(resolved).exports;
    const mod = { exports: {} };
    cache.set(resolved, mod);
    if (!compiledCache.has(resolved)) {
      compiledCache.set(resolved, ts.transpileModule(fs.readFileSync(resolved, 'utf8'), {
        fileName: resolved.replace(/\.mjs$/, '.ts'),
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText);
    }
    const fn = vm.runInContext(`(function(require,module,exports){\n${compiledCache.get(resolved)}\n})`, sandbox, {
      filename: resolved,
      timeout: 2000,
    });
    fn((specifier) => {
      if (specifier === 'npm:@supabase/supabase-js@2.119.0') {
        return { createClient };
      }
      if (specifier === 'npm:@xmldom/xmldom@0.9.12') {
        return { DOMParser: class { parseFromString() { throw new Error('not needed'); } } };
      }
      if (!specifier.startsWith('.')) throw new Error(`Unexpected module: ${specifier}`);
      return load(path.resolve(path.dirname(resolved), specifier));
    }, mod, mod.exports);
    return mod.exports;
  }
  load(path.join(functionsRoot, name, 'index.ts'));
  return handler;
}

describe('label-designer-assets pre-body auth and body size cap', () => {
  test('rejects unauthenticated requests before reading the request body', async () => {
    const createClient = jest.fn();
    const handler = loadEdgeHandler('label-designer-assets', { createClient });
    let bodyRead = false;
    const req = {
      method: 'POST',
      url: 'https://edge.example.test/functions/v1/label-designer-assets',
      headers: new Headers({ 'content-type': 'application/json' }),
      get body() {
        bodyRead = true;
        throw new Error('Request body must not be read before auth');
      },
      async text() {
        bodyRead = true;
        throw new Error('Request body must not be read before auth');
      },
    };
    const res = await handler(req);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'auth_required' } });
    expect(bodyRead).toBe(false);
    expect(createClient).not.toHaveBeenCalled();
  });

  test('rejects oversized bodies (> 8 MiB) with 413 before JSON parsing or RPC calls', async () => {
    const createClient = jest.fn();
    const handler = loadEdgeHandler('label-designer-assets', { createClient });
    const huge = JSON.stringify({ mode: 'upload', file_name: 'a.png', file_base64: 'A'.repeat(8 * 1024 * 1024 + 128) });
    const res = await handler(new Request('https://edge.example.test/functions/v1/label-designer-assets', {
      method: 'POST',
      headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: huge,
    }));
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'payload_too_large' } });
    expect(createClient).not.toHaveBeenCalled();
  });
});

describe('user-password-reset server-pinned CONSOLE_V2_ORIGIN redirect', () => {
  test('ignores caller redirect_to and uses server CONSOLE_V2_ORIGIN/auth/callback', async () => {
    const calls = [];
    const createClient = (_url, key) => ({
      rpc: async (name, args) => {
        calls.push([name, args]);
        if (name === 'force_password_reset_v1') {
          return { data: { ok: true, password_reset_intent_id: 'intent-1', email: 'person@example.test', sessions_ended: 1 }, error: null };
        }
        return { error: null };
      },
      auth: {
        resetPasswordForEmail: async (email, options) => {
          calls.push(['resetPasswordForEmail', email, options, key]);
          return { error: null };
        },
      },
    });
    const handler = loadEdgeHandler('user-password-reset', { createClient });
    const res = await handler(new Request('https://edge.example.test/functions/v1/user-password-reset', {
      method: 'POST',
      headers: { authorization: 'Bearer operator-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({
        target_user_id: TOKEN,
        reason: 'Compromised device',
        redirect_to: 'https://attacker.example/auth/callback',
      }),
    }));
    expect(res.status).toBe(200);
    expect(calls).toContainEqual([
      'resetPasswordForEmail',
      'person@example.test',
      { redirectTo: `${CONSOLE_ORIGIN}/auth/callback` },
      'fixture.service.jwt',
    ]);
  });

  test.each(['', 'http://console.example.test', 'https://localhost:3000'])(
    'fails closed with 503 when CONSOLE_V2_ORIGIN is invalid (%j)',
    async (originValue) => {
      const createClient = jest.fn();
      const handler = loadEdgeHandler('user-password-reset', {
        env: { CONSOLE_V2_ORIGIN: originValue },
        createClient,
      });
      const res = await handler(new Request('https://edge.example.test/functions/v1/user-password-reset', {
        method: 'POST',
        headers: { authorization: 'Bearer operator-jwt', 'content-type': 'application/json' },
        body: JSON.stringify({
          target_user_id: TOKEN,
          reason: 'Compromised device',
          redirect_to: 'https://console.example.test/auth/callback',
        }),
      }));
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, error: { code: 'password_reset_configuration_unavailable' } });
      expect(createClient).not.toHaveBeenCalled();
    },
  );
});

describe('driver-application-status and driver-application-documents per-address rate limiting', () => {
  test.each([
    ['driver-application-status', 'driver_application_status', { token: TOKEN }, 'marketplace_application_status_by_token_v1'],
    ['driver-application-documents', 'driver_application_documents', { token: TOKEN, retry_key: RETRY, mode: 'readback' }, 'driver_application_document_readback_v1'],
  ])('%s enforces per-address rate limit before business RPC and returns 429 when exceeded', async (fnName, action, body, businessRpc) => {
    const rpcCalls = [];
    const createClient = () => ({
      rpc: async (name, args) => {
        rpcCalls.push([name, args]);
        if (name === 'driver_application_rate_limit_v1') {
          return { data: { ok: false, error: { code: 'rate_limited' } }, error: null };
        }
        return { data: { ok: true, status: 'pending', state: 'not_found', attempt_id: ATTEMPT }, error: null };
      },
    });
    const handler = loadEdgeHandler(fnName, { createClient });
    const res = await handler(new Request(`https://edge.example.test/functions/v1/${fnName}`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-real-ip': '203.0.113.10' },
      body: JSON.stringify(body),
    }));
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ ok: false, error: { code: 'rate_limited' } });
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0][0]).toBe('driver_application_rate_limit_v1');
    expect(rpcCalls[0][1]).toEqual({
      p_action: action,
      p_ip_hash: crypto.createHash('sha256').update('fixture-driver-salt:203.0.113.10').digest('hex'),
    });
    expect(rpcCalls.some(([name]) => name === businessRpc)).toBe(false);
  });

  test.each([
    ['driver-application-status', { token: TOKEN }],
    ['driver-application-documents', { token: TOKEN, retry_key: RETRY, mode: 'readback' }],
  ])('%s fails closed with 500 when hosted IP or hash salt is absent', async (fnName, body) => {
    const rpcCalls = [];
    const createClient = () => ({
      rpc: async (name, args) => {
        rpcCalls.push([name, args]);
        return { data: { ok: true }, error: null };
      },
    });
    const handler = loadEdgeHandler(fnName, { env: { DRIVER_SIGNUP_IP_HASH_SALT: '' }, createClient });
    const res = await handler(new Request(`https://edge.example.test/functions/v1/${fnName}`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: { code: 'server_misconfigured' } });
    expect(rpcCalls).toEqual([]);
  });
});
