const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const ts = require('typescript');

const functionsRoot = path.resolve(__dirname, '../../../supabase/functions');
const ORIGIN = 'https://landing.example.test';
const CONSOLE_ORIGIN = 'https://console.example.test';
const PORTAL_ORIGIN = 'https://portal.example.test';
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
    PORTAL_ORIGIN: PORTAL_ORIGIN,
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
          return {
            data: {
              ok: true,
              password_reset_intent_id: 'intent-1',
              email: 'person@example.test',
              access_scope_type: 'tenant',
              sessions_ended: 1,
            },
            error: null,
          };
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
        env: { CONSOLE_V2_ORIGIN: originValue, PORTAL_ORIGIN: '' },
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
      expect(await res.json()).toMatchObject({ ok: false, error: { code: 'password_reset_configuration_unavailable' } });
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
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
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
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'server_misconfigured' } });
    expect(rpcCalls).toEqual([]);
  });

  test('driver-application-documents enforces per-address rate limit before reading up to 16 MiB body', async () => {
    const rpcCalls = [];
    const createClient = () => ({
      rpc: async (name, args) => {
        rpcCalls.push([name, args]);
        return { data: { ok: false, error: { code: 'rate_limited' } }, error: null };
      },
    });
    const handler = loadEdgeHandler('driver-application-documents', { createClient });
    let bodyRead = false;
    const req = {
      method: 'POST',
      url: 'https://edge.example.test/functions/v1/driver-application-documents',
      headers: new Headers({ origin: ORIGIN, 'content-type': 'application/json', 'x-real-ip': '203.0.113.10' }),
      get body() {
        bodyRead = true;
        throw new Error('Request body must not be read before rate limit');
      },
    };
    const res = await handler(req);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
    expect(bodyRead).toBe(false);
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0][0]).toBe('driver_application_rate_limit_v1');
  });

  test('landing page keeps retry key on 429 during receipt check and shows AR/EN wait guidance', () => {
    const landingRoot = path.resolve(__dirname, '../../../docs/marketing/landing-v2');
    const appSource = fs.readFileSync(path.join(landingRoot, 'app.js'), 'utf8');
    const contentSource = fs.readFileSync(path.join(landingRoot, 'content.js'), 'utf8');
    expect(appSource).toContain("response.status === 429 || data?.error?.code === 'rate_limited'");
    expect(appSource).toContain("setDriverDocumentsStatus('driver_documents_rate_limited_pending')");
    expect(appSource).toContain("setDriverStatusLookup('driver_status_rate_limited', 'error')");
    expect(contentSource).toContain('driver_documents_rate_limited_pending:');
    expect(contentSource).toContain('still being checked');
    expect(contentSource).toContain('لا يزال التحقق من الإيصال جاريًا');
    expect(contentSource).toContain('driver_status_rate_limited:');
    expect(contentSource).toContain('يرجى الانتظار قليلًا');
  });
});

describe('ui-resource-download workflow_runs.output_url origin and HTTPS enforcement', () => {
  function buildDownloadHandler(outputUrl, env = {}) {
    const createClient = () => ({
      rpc: async (name) => {
        if (name === 'audit_sensitive_access_v1') return { data: null, error: null };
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
    expect(await res.json()).toMatchObject({
      url: goodUrl,
      expires_at: '2026-12-28T00:00:00Z',
    });
  });
});

describe('label-designer-assets active SVG refusal and attachment signed URLs', () => {
  function buildAssetHandler({ storedContentTypes = {} } = {}) {
    const upload = jest.fn(async () => ({ error: null }));
    const info = jest.fn(async (filePath) => {
      if (Object.hasOwn(storedContentTypes, filePath)) {
        return { data: { contentType: storedContentTypes[filePath] }, error: null };
      }
      return { data: null, error: { message: 'not found' } };
    });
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
      storage: { from: () => ({ upload, info, createSignedUrls }) },
    });
    const handler = loadEdgeHandler('label-designer-assets', { createClient });
    return { handler, upload, info, createSignedUrls };
  }

  const uploadSvg = (handler, svgText, fileName = 'logo.svg', contentType = 'image/svg+xml') => handler(
    new Request('https://edge.example.test/functions/v1/label-designer-assets', {
      method: 'POST',
      headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'upload',
        file_name: fileName,
        content_type: contentType,
        file_base64: Buffer.from(svgText, 'utf8').toString('base64'),
      }),
    }),
  );

  // All 25 active/external SVG samples must be refused before storage.
  test.each([
    ['1. script element', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'svg_active_content'],
    ['2. mixed-case Script element', '<svg xmlns="http://www.w3.org/2000/svg"><ScRiPt>alert(1)</ScRiPt></svg>', 'svg_active_content'],
    ['3. namespaced svg:script element', '<svg:svg xmlns:svg="http://www.w3.org/2000/svg"><svg:script>alert(1)</svg:script></svg:svg>', 'svg_active_content'],
    ['4. root onload handler', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>', 'svg_active_content'],
    ['5. child onclick handler', '<svg xmlns="http://www.w3.org/2000/svg"><g onclick="alert(1)"><rect width="10" height="10"/></g></svg>', 'svg_active_content'],
    ['6. onerror handler', '<svg xmlns="http://www.w3.org/2000/svg"><image href="#x" onerror="alert(1)"/></svg>', 'svg_active_content'],
    ['7. SMIL onbegin handler', '<svg xmlns="http://www.w3.org/2000/svg"><g onbegin="alert(1)"/></svg>', 'svg_active_content'],
    ['8. foreignObject element', '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject></svg>', 'svg_active_content'],
    ['9. external image href', '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example.test/leak.png"/></svg>', 'svg_external_reference'],
    ['10. external xlink:href on use', '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="https://evil.example.test/sprite.svg#x"/></svg>', 'svg_external_reference'],
    ['11. javascript href on anchor', '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><text>x</text></a></svg>', 'svg_active_content'],
    ['12. entity-encoded javascript href', '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#x6a;avascript:alert(1)"><text>x</text></a></svg>', 'svg_active_content'],
    ['13. data:text/html href', '<svg xmlns="http://www.w3.org/2000/svg"><a href="data:text/html,&lt;script&gt;alert(1)&lt;/script&gt;"><text>x</text></a></svg>', 'svg_active_content'],
    ['14. data:image/svg+xml href', '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/svg+xml,&lt;svg/&gt;"/></svg>', 'svg_active_content'],
    ['15. plain CSS @import', '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://evil.example.test/x.css");</style><rect width="10" height="10"/></svg>', 'svg_external_reference'],
    ['16. CDATA CSS @import', '<svg xmlns="http://www.w3.org/2000/svg"><style><![CDATA[@import url("https://evil.example.test/x.css");]]></style></svg>', 'svg_external_reference'],
    ['17. external url() in fill', '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://evil.example.test/p.svg#g)"/></svg>', 'svg_external_reference'],
    ['18. CSS backslash-escaped import', '<svg xmlns="http://www.w3.org/2000/svg"><style>@\\69mport "https://evil.example.test/x.css";</style></svg>', 'svg_external_reference'],
    ['19. CSS backslash-escaped url', '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:\\75rl("https://evil.example.test/x.svg#a")}</style></svg>', 'svg_external_reference'],
    ['20. CSS image-set external load', '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{background-image:image-set("https://evil.example.test/a.png" 1x)}</style></svg>', 'svg_external_reference'],
    ['21. srcset external load', '<svg xmlns="http://www.w3.org/2000/svg"><image href="#ok" srcset="https://evil.example.test/a.png 1x"/></svg>', 'svg_external_reference'],
    ['22. xml:base external base URI', '<svg xmlns="http://www.w3.org/2000/svg" xml:base="https://evil.example.test/"><rect width="10" height="10"/></svg>', 'svg_external_reference'],
    ['23. SMIL animate element', '<svg xmlns="http://www.w3.org/2000/svg"><animate attributeName="href" to="javascript:alert(1)"/></svg>', 'svg_active_content'],
    ['24. xml-stylesheet processing instruction', '<?xml-stylesheet type="text/xsl" href="https://evil.example.test/x.xsl"?><svg xmlns="http://www.w3.org/2000/svg"/>', 'svg_active_content'],
    ['25. DOCTYPE internal subset ATTLIST default onload', '<!DOCTYPE svg [<!ATTLIST svg onload CDATA "alert(1)">]><svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>', 'svg_active_content'],
    ['26. CSS escape backslash in presentation fill attribute', '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="\\75rl(https://evil.example.test/p.svg#g)"/></svg>', 'svg_external_reference'],
    ['27. CSS comment marks inside string around external url', '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:url("https://evil.example.test/a/*") url("*/#ok")}</style></svg>', 'svg_external_reference'],
    ['28. unclosed url( at end of style block', '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{background:url(https://evil.example.test/a</style></svg>', 'svg_external_reference'],
    ['29. comment marks inside unquoted url(#...)', '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:url(#ok/*);background:url(https://evil.example.test/a)/*)}</style></svg>', 'svg_external_reference'],
    ['30. CSS string broken by a line break before external url', '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{content:"\n/*";fill:url(https://evil.example.test/a);content:"*/"}</style></svg>', 'svg_external_reference'],
    ['31. CSS string broken by a line break before comment-split url', '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{content:"\n";fill:u/**/rl(https://evil.example.test/a)}</style></svg>', 'svg_external_reference'],
    ['32. CSS string broken by a line break with comment hiding quote', '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{content:"\n/* "; */fill:u/**/rl(https://evil.example.test/a)}</style></svg>', 'svg_external_reference'],
  ])('refuses active/external SVG upload (%s) before storage', async (_label, svgText, expectedReason) => {
    const { handler, upload } = buildAssetHandler();
    const res = await uploadSvg(handler, svgText);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: false,
      error: { code: 'invalid_image', reason: expectedReason, message: expect.any(String) },
    });
    expect(upload).not.toHaveBeenCalled();
  });

  test.each([
    ['embedded raster image', '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,iVBORw0KGgo="/></svg>', 'svg_embedded_image'],
    ['embedded CSS @font-face', '<svg xmlns="http://www.w3.org/2000/svg"><style>@font-face{font-family:x;src:local("Arial")}</style><text>Hi</text></svg>', 'svg_embedded_font'],
    ['embedded SVG <font> element', '<svg xmlns="http://www.w3.org/2000/svg"><defs><font id="f1"><font-face font-family="f1"/></font></defs></svg>', 'svg_embedded_font'],
  ])('returns a clear reason when refusing %s in SVG', async (_label, svgText, expectedReason) => {
    const { handler, upload } = buildAssetHandler();
    const res = await uploadSvg(handler, svgText);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: { code: 'invalid_image', reason: expectedReason, message: expect.any(String) },
    });
    expect(upload).not.toHaveBeenCalled();
  });

  test.each([
    ['Illustrator vector logo', [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">',
      '<svg version="1.1" id="Layer_1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40">',
      '<style type="text/css">.st0{fill:#0EA5E9;}</style>',
      '<path class="st0" d="M10,10 H110 V30 H10 Z"/>',
      '</svg>',
    ].join('')],
    ['Figma vector logo', [
      '<svg width="120" height="40" viewBox="0 0 120 40" fill="none" xmlns="http://www.w3.org/2000/svg">',
      '<defs><linearGradient id="paint0_linear"><stop stop-color="#0EA5E9"/><stop offset="1" stop-color="#0369A1"/></linearGradient>',
      '<clipPath id="clip0"><rect width="120" height="40" rx="4"/></clipPath></defs>',
      '<g clip-path="url(#clip0)"><rect width="120" height="40" fill="url(#paint0_linear)"/><use href="#mark"/></g>',
      '</svg>',
    ].join('')],
    ['Inkscape vector logo', [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" sodipodi:docname="C:\\Users\\designer\\logo.svg" width="120" height="40" viewBox="0 0 120 40">',
      '<g inkscape:label="Layer 1" inkscape:groupmode="layer"><path d="M4 20 L116 20" stroke="#111827" stroke-width="4"/></g>',
      '</svg>',
    ].join('')],
  ])('accepts plain %s export', async (_label, svgLogo) => {
    const { handler, upload } = buildAssetHandler();
    const res = await uploadSvg(handler, svgLogo);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, path: `${TOKEN}/designer/logo.svg` });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  test('refuses SVG bytes uploaded under a raster extension like logo.png', async () => {
    const { handler, upload } = buildAssetHandler();
    const plainSvg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>';
    const res = await uploadSvg(handler, plainSvg, 'logo.png', 'application/octet-stream');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'image_mime_mismatch' } });
    expect(upload).not.toHaveBeenCalled();
  });

  test('decides forced download from stored content type rather than filename extension', async () => {
    const spoofedPngPath = `${TOKEN}/designer/logo.png`;
    const realPngPath = `${TOKEN}/designer/real.png`;
    const legacyJpgPath = `${TOKEN}/designer/photo.jpg`;
    const unknownMimePath = `${TOKEN}/designer/legacy.jpg`;
    const { handler, createSignedUrls } = buildAssetHandler({
      storedContentTypes: {
        [spoofedPngPath]: 'image/svg+xml',
        [realPngPath]: 'image/png',
        [legacyJpgPath]: 'image/jpg',
      },
    });

    // Legacy logo.png that actually stores image/svg+xml MUST be signed with download: true.
    const spoofedRes = await handler(new Request('https://edge.example.test/functions/v1/label-designer-assets', {
      method: 'POST',
      headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'signed_url', path: spoofedPngPath, expires_seconds: 120 }),
    }));
    expect(spoofedRes.status).toBe(200);
    expect(createSignedUrls).toHaveBeenLastCalledWith([spoofedPngPath], 120, { download: true });

    // Unknown/missing stored content type fails closed to download: true.
    const unknownRes = await handler(new Request('https://edge.example.test/functions/v1/label-designer-assets', {
      method: 'POST',
      headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'signed_url', path: unknownMimePath, expires_seconds: 120 }),
    }));
    expect(unknownRes.status).toBe(200);
    expect(createSignedUrls).toHaveBeenLastCalledWith([unknownMimePath], 120, { download: true });

    // Verified stored raster image/png stays inline.
    const realRes = await handler(new Request('https://edge.example.test/functions/v1/label-designer-assets', {
      method: 'POST',
      headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'signed_url', path: realPngPath, expires_seconds: 120 }),
    }));
    expect(realRes.status).toBe(200);
    expect(createSignedUrls).toHaveBeenLastCalledWith([realPngPath], 120);

    // Stored image/jpg alias is treated as image/jpeg (inline).
    const jpgRes = await handler(new Request('https://edge.example.test/functions/v1/label-designer-assets', {
      method: 'POST',
      headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'signed_url', path: legacyJpgPath, expires_seconds: 120 }),
    }));
    expect(jpgRes.status).toBe(200);
    expect(createSignedUrls).toHaveBeenLastCalledWith([legacyJpgPath], 120);
  });
});
