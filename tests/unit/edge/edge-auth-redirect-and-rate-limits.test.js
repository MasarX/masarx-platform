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
        return require('@xmldom/xmldom');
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

describe('ui-resource-download workflow_runs.output_url origin and HTTPS enforcement', () => {
  function buildDownloadHandler(outputUrl, env = {}) {
    const createClient = () => ({
      rpc: async (name) => {
        if (name === 'ui_get_workflow_run_output_status_v1') {
          return {
            data: {
              organization_id: TOKEN,
              output_url: outputUrl,
              status_checked_at: '2026-12-28T00:00:00Z',
            },
            error: null,
          };
        }
        throw new Error(`Unexpected RPC: ${name}`);
      },
      storage: { from: () => ({ createSignedUrls: jest.fn() }) },
    });
    return loadEdgeHandler('ui-resource-download', { createClient, env });
  }

  test.each([
    ['javascript URI', 'javascript:alert(1)'],
    ['data URI', 'data:text/html,<script>alert(1)</script>'],
    ['non-HTTPS Supabase URL', 'http://db.example.test/storage/v1/object/sign/labels/org/1.pdf'],
    ['unlisted HTTPS origin', 'https://evil.example.test/phish.html'],
    ['HTTPS URL with embedded credentials', 'https://user:pass@db.example.test/storage/v1/object/sign/labels/org/1.pdf'],
    ['protocol-relative URL', '//evil.example.test/phish.html'],
  ])('refuses workflow_runs.output_url when %s', async (_label, badUrl) => {
    const handler = buildDownloadHandler(badUrl, {
      UI_RESOURCE_DOWNLOAD_ALLOWED_ORIGINS: 'https://cdn.example.test',
    });
    const res = await handler(new Request('https://db.example.test/functions/v1/ui-resource-download?workflow_run_id=run-1', {
      headers: { authorization: 'Bearer user-jwt' },
    }));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).not.toHaveProperty('url');
  });

  test.each([
    ['HTTPS Supabase origin', 'https://db.example.test/storage/v1/object/sign/labels/org/1.pdf?token=ok', {}],
    ['configured HTTPS allowed origin', 'https://cdn.example.test/labels/1.pdf', { UI_RESOURCE_DOWNLOAD_ALLOWED_ORIGINS: 'https://cdn.example.test' }],
  ])('returns workflow_runs.output_url for valid %s', async (_label, goodUrl, env) => {
    const handler = buildDownloadHandler(goodUrl, env);
    const res = await handler(new Request('https://db.example.test/functions/v1/ui-resource-download?workflow_run_id=run-1', {
      headers: { authorization: 'Bearer user-jwt' },
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      url: goodUrl,
      expires_at: '2026-12-28T00:00:00Z',
    });
  });
});

describe('label-designer-assets active SVG refusal and attachment signed URLs', () => {
  function buildAssetHandler() {
    const upload = jest.fn(async () => ({ error: null }));
    const createSignedUrls = jest.fn(async (paths) => ({
      data: [{ signedUrl: `https://db.example.test/storage/v1/object/sign/label-render-assets/${paths[0]}?token=ok` }],
      error: null,
    }));
    const createClient = () => ({
      rpc: () => ({
        single: async () => ({
          data: { ok: true, organization_id: TOKEN, can_read: true, can_write: true },
          error: null,
        }),
      }),
      storage: { from: () => ({ upload, createSignedUrls }) },
    });
    const handler = loadEdgeHandler('label-designer-assets', { createClient });
    return { handler, upload, createSignedUrls };
  }

  const uploadSvg = (handler, svgText) => handler(new Request('https://edge.example.test/functions/v1/label-designer-assets', {
    method: 'POST',
    headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
    body: JSON.stringify({
      mode: 'upload',
      file_name: 'logo.svg',
      content_type: 'image/svg+xml',
      file_base64: Buffer.from(svgText, 'utf8').toString('base64'),
    }),
  }));

  test.each([
    ['script element', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
    ['root onload handler', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>'],
    ['child onclick handler', '<svg xmlns="http://www.w3.org/2000/svg"><g onclick="alert(1)"><rect width="10" height="10"/></g></svg>'],
    ['foreignObject element', '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject></svg>'],
    ['external image href', '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example.test/leak.png"/></svg>'],
    ['external xlink:href on use', '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="https://evil.example.test/sprite.svg#x"/></svg>'],
    ['javascript href on anchor', '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><text>x</text></a></svg>'],
    ['external @import in style', '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://evil.example.test/x.css");</style><rect width="10" height="10"/></svg>'],
    ['external url() in fill', '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://evil.example.test/p.svg#g)"/></svg>'],
    ['SMIL animate element', '<svg xmlns="http://www.w3.org/2000/svg"><animate attributeName="href" to="javascript:alert(1)"/></svg>'],
    ['xml-stylesheet processing instruction', '<?xml-stylesheet type="text/xsl" href="https://evil.example.test/x.xsl"?><svg xmlns="http://www.w3.org/2000/svg"/>'],
  ])('refuses active SVG upload (%s) before storage', async (_label, svgText) => {
    const { handler, upload } = buildAssetHandler();
    const res = await uploadSvg(handler, svgText);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: { code: 'invalid_image' } });
    expect(upload).not.toHaveBeenCalled();
  });

  test('accepts normal vector SVG logo with defs, local style url(#id), and local use #ref', async () => {
    const { handler, upload } = buildAssetHandler();
    const normalLogo = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40">',
      '<defs><linearGradient id="g1"><stop offset="0%" stop-color="#0ea5e9"/></linearGradient><g id="mark"><circle cx="10" cy="10" r="8"/></g></defs>',
      '<style>.brand{fill:url(#g1);stroke:#111;}</style>',
      '<rect class="brand" width="120" height="40" rx="4"/>',
      '<use href="#mark"/><text x="24" y="25">MasarX</text>',
      '</svg>',
    ].join('');
    const res = await uploadSvg(handler, normalLogo);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, path: `${TOKEN}/designer/logo.svg` });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  test('signs existing SVG and non-raster assets with download:true (attachment) while keeping raster inline', async () => {
    const { handler, createSignedUrls } = buildAssetHandler();
    const svgPath = `${TOKEN}/designer/legacy-logo.svg`;
    const svgRes = await handler(new Request('https://edge.example.test/functions/v1/label-designer-assets', {
      method: 'POST',
      headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'signed_url', path: svgPath, expires_seconds: 120 }),
    }));
    expect(svgRes.status).toBe(200);
    expect(createSignedUrls).toHaveBeenLastCalledWith([svgPath], 120, { download: true });

    const legacyPath = `${TOKEN}/designer/logo.asset`;
    const legacyRes = await handler(new Request('https://edge.example.test/functions/v1/label-designer-assets', {
      method: 'POST',
      headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'signed_url', path: legacyPath, expires_seconds: 120 }),
    }));
    expect(legacyRes.status).toBe(200);
    expect(createSignedUrls).toHaveBeenLastCalledWith([legacyPath], 120, { download: true });

    const pngPath = `${TOKEN}/designer/logo.png`;
    const pngRes = await handler(new Request('https://edge.example.test/functions/v1/label-designer-assets', {
      method: 'POST',
      headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'signed_url', path: pngPath, expires_seconds: 120 }),
    }));
    expect(pngRes.status).toBe(200);
    expect(createSignedUrls).toHaveBeenLastCalledWith([pngPath], 120);
  });
});
