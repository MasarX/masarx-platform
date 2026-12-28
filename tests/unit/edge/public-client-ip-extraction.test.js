const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const ts = require('typescript');

const functionsRoot = path.resolve(__dirname, '../../../supabase/functions');
const HOSTED = 'https://landing.example.test';
const ID = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';
const SALT = 'fixture-ip-hash-salt';
const MARKETING_JWT = ['e30', Buffer.from(JSON.stringify({ role: 'edge_marketing_role' })).toString('base64url'), 'fixture'].join('.');
const compiledCache = new Map();

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function loadHandler(name) {
  const env = {
    EDGE_SUPABASE_URL: 'https://db.example.test',
    EDGE_SUPABASE_ANON_KEY: 'fixture.anon.jwt',
    EDGE_SUPABASE_SECRET_KEY: 'sb_secret_fixture',
    MARKETING_DB_JWT: MARKETING_JWT,
    MARKETING_CORS_ALLOW_ORIGINS: HOSTED,
    MARKETING_IP_HASH_SALT: SALT,
    PUBLIC_TRACKING_CORS_ALLOW_ORIGINS: HOSTED,
    PUBLIC_TRACKING_IP_HASH_SALT: SALT,
    TENANT_SIGNUP_CORS_ALLOW_ORIGINS: HOSTED,
    TENANT_SIGNUP_IP_HASH_SALT: SALT,
    DRIVER_SIGNUP_CORS_ALLOW_ORIGINS: HOSTED,
    DRIVER_SIGNUP_IP_HASH_SALT: SALT,
  };
  const rpcCalls = [];
  const serviceClient = {
    rpc: async (rpcName, input) => {
      rpcCalls.push({ name: rpcName, input });
      if (rpcName === 'marketplace_public_entry_resolve_v1') {
        return { data: { ok: true, organization_id: ID, organization_slug: 'owned-org' }, error: null };
      }
      if (rpcName === 'tenant_signup_policy_v1' || rpcName === 'marketplace_compliance_policy_v1') {
        return { data: { enabled: true, turnstile: { required: false } }, error: null };
      }
      return { data: { ok: true, id: ID, status: 'pending' }, error: null };
    },
  };
  let handler;
  const sandbox = vm.createContext({
    Request, Response, Headers, URL, URLSearchParams, TextEncoder, TextDecoder,
    AbortController, AbortSignal, performance, crypto: crypto.webcrypto, setTimeout, clearTimeout, btoa, atob,
    console: { log() {}, warn() {}, error() {} },
    Deno: { env: { get: (key) => env[key] }, serve: (fn) => { handler = fn; } },
    fetch: async (url, options = {}) => {
      const target = String(url);
      if (target.includes('/rest/v1/rpc/')) {
        const rpcName = target.split('/rest/v1/rpc/')[1];
        rpcCalls.push({ name: rpcName, input: JSON.parse(String(options.body || '{}')) });
        return Response.json({ ok: true, id: ID });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    },
  });
  const cache = new Map();
  function load(filename) {
    const resolved = path.resolve(filename);
    if (!resolved.startsWith(functionsRoot + path.sep)) throw new Error('Unexpected module path');
    if (cache.has(resolved)) return cache.get(resolved).exports;
    const mod = { exports: {} };
    cache.set(resolved, mod);
    if (!compiledCache.has(resolved)) {
      compiledCache.set(resolved, ts.transpileModule(fs.readFileSync(resolved, 'utf8'), {
        fileName: resolved.replace(/\.mjs$/, '.ts'),
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText);
    }
    const execute = vm.runInContext(`(function(require,module,exports){\n${compiledCache.get(resolved)}\n})`, sandbox, {
      filename: resolved,
      timeout: 1000,
    });
    execute((specifier) => {
      if (specifier === 'npm:@supabase/supabase-js@2.119.0') {
        return { createClient: () => serviceClient };
      }
      if (!specifier.startsWith('.')) throw new Error(`Unexpected external module: ${specifier}`);
      return load(path.resolve(path.dirname(resolved), specifier));
    }, mod, mod.exports);
    return mod.exports;
  }
  load(path.join(functionsRoot, name, 'index.ts'));
  return { handler, rpcCalls };
}

function buildRequest(name, headers) {
  const suffix = name === 'public-shipment-tracking' ? '/session' : '';
  return new Request(`https://edge.example.test/functions/v1/${name}${suffix}`, {
    method: 'POST',
    headers: {
      origin: HOSTED,
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({
      email: 'person@example.test',
      company: 'Example Co',
      full_name: 'Person Name',
      organization_name: 'Example Co',
      entry_key: 'owned-entry',
      session_token: 'fixture-session-token',
    }),
  });
}

function extractIpHash(name, rpcCalls) {
  if (name === 'public-shipment-tracking') {
    return rpcCalls.find((c) => c.name === 'public_tracking_session_v1')?.input?.p_input?.ip_hash;
  }
  if (name === 'tenant-signup-intake') {
    return rpcCalls.find((c) => c.name === 'tenant_signup_request_create_v1')?.input?.p_ip_hash;
  }
  if (name === 'driver-signup-intake') {
    return rpcCalls.find((c) => c.name === 'marketplace_participant_request_create_v1')?.input?.p_ip_hash;
  }
  if (name === 'marketing-lead-intake') {
    return rpcCalls.find((c) => c.name === 'marketing_lead_request_create_v1')?.input?.p_ip_hash;
  }
  return null;
}

const publicFunctions = [
  'public-shipment-tracking',
  'tenant-signup-intake',
  'driver-signup-intake',
  'marketing-lead-intake',
];

describe('public edge client IP extraction', () => {
  test.each(publicFunctions)('%s uses the rightmost proxy-appended X-Forwarded-For address instead of leftmost client values', async (name) => {
    const first = loadHandler(name);
    const second = loadHandler(name);
    const expectedHash = sha256Hex(`${SALT}:203.0.113.9`);

    const res1 = await first.handler(buildRequest(name, { 'x-forwarded-for': '198.51.100.1, 203.0.113.9' }));
    const res2 = await second.handler(buildRequest(name, { 'x-forwarded-for': '198.51.100.2, 203.0.113.9' }));

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(extractIpHash(name, first.rpcCalls)).toBe(expectedHash);
    expect(extractIpHash(name, second.rpcCalls)).toBe(expectedHash);
  });

  test.each(publicFunctions)('%s rejects non-IP strings in X-Forwarded-For and fails closed', async (name) => {
    const app = loadHandler(name);
    const res = await app.handler(buildRequest(name, { 'x-forwarded-for': 'arbitrary-key-value' }));
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'server_misconfigured' } });
    expect(extractIpHash(name, app.rpcCalls)).toBeUndefined();
  });

  test.each(publicFunctions)('%s prioritizes valid single-IP cf-connecting-ip and supports IPv6', async (name) => {
    const app = loadHandler(name);
    const res = await app.handler(buildRequest(name, {
      'cf-connecting-ip': '2001:db8::42',
      'x-real-ip': '198.51.100.10',
      'x-forwarded-for': '198.51.100.1, 203.0.113.9',
    }));
    expect(res.status).toBe(200);
    expect(extractIpHash(name, app.rpcCalls)).toBe(sha256Hex(`${SALT}:2001:db8::42`));
  });

  test.each(publicFunctions)('%s ignores comma-delimited cf-connecting-ip and falls back to valid rightmost X-Forwarded-For', async (name) => {
    const app = loadHandler(name);
    const res = await app.handler(buildRequest(name, {
      'cf-connecting-ip': '198.51.100.1, 198.51.100.2',
      'x-forwarded-for': '198.51.100.1, 203.0.113.9',
    }));
    expect(res.status).toBe(200);
    expect(extractIpHash(name, app.rpcCalls)).toBe(sha256Hex(`${SALT}:203.0.113.9`));
  });
});
