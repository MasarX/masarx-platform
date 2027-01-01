const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ts = require('typescript');
const { createHmac, randomBytes, webcrypto } = require('crypto');

const repoRoot = path.resolve(__dirname, '../../..');
const functionsRoot = path.join(repoRoot, 'supabase/functions');
const entrypoint = path.join(functionsRoot, 'webhook-receiver/index.ts');
const REQUEST_ID = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';
const INBOX_ID = '22222222-2222-4222-8222-222222222222';
const CANONICAL_ID = '33333333-3333-4333-8333-333333333333';
const BODY_ID = '44444444-4444-4444-8444-444444444444';

// Cache only transpiled source. Each handler still gets a fresh VM and module state.
const compiledCache = new Map();

// Run the complete production entrypoint and its actual local shared modules.
// Only the environment, HTTP boundary and background lifetime are substituted.
function loadHandler({ result, env = {}, rpcStatus = 200, jobs = [], dispatchStatus = 200, rpcError, backgroundGate, rejectDbJwtStatus, entrypointName = 'webhook-receiver', fetchImpl } = {}) {
  const environment = {
    EDGE_SUPABASE_URL: 'http://127.0.0.1:54321',
    WEBHOOK_DB_JWT: 'fixture.db.jwt',
    PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS: 'http://127.0.0.1:3333',
    ...env,
  };
  const logs = [];
  const background = [];
  const calls = [];
  let handler;
  const sandbox = vm.createContext({
    Request, Response, Headers, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, AbortSignal,
    performance, crypto: webcrypto, setTimeout, clearTimeout, btoa, atob,
    console: Object.fromEntries(['log', 'warn', 'error'].map(level => [
      level, line => logs.push(JSON.parse(line)),
    ])),
    Deno: { env: { get: name => environment[name] }, serve: fn => { handler = fn; } },
    // EdgeRuntime is process-owned runtime state; request headers cannot alter it.
    EdgeRuntime: { waitUntil: promise => background.push(promise) },
    fetch: async (url, options) => {
      const target = new URL(url);
      const call = {
        url: String(url), headers: new Headers(options.headers), body: JSON.parse(options.body),
        method: options.method, redirect: options.redirect, signal: options.signal,
      };
      calls.push(call);
      const expectedOrigin = new URL(environment.EDGE_SUPABASE_URL).origin;
      if (target.origin !== expectedOrigin) throw new Error('Unexpected network origin');
      if (fetchImpl) return fetchImpl(target, call, options);
      if (rejectDbJwtStatus &&
          ['/rest/v1/rpc/workflow_intake_webhook', '/rest/v1/rpc/get_webhook_edge_dispatch_jobs'].includes(target.pathname) &&
          call.headers.get('apikey') === environment.WEBHOOK_DB_JWT) {
        return new Response(JSON.stringify({
          code: 'PGRST301', message: 'Invalid JWT',
        }), { status: rejectDbJwtStatus });
      }

      if (target.pathname === '/rest/v1/rpc/workflow_intake_webhook') {
        if (rpcError) throw rpcError;
        return new Response(JSON.stringify(result ?? {}), { status: rpcStatus });
      }
      if (target.pathname === '/rest/v1/rpc/get_webhook_edge_dispatch_jobs') {
        if (backgroundGate) await backgroundGate;
        return new Response(JSON.stringify(jobs), { status: 200 });
      }
      if (target.pathname === '/functions/v1/api-caller') {
        return new Response(JSON.stringify({ success: dispatchStatus < 400 }), { status: dispatchStatus });
      }
      throw new Error('Unexpected request: ' + target.pathname);
    },
  });
  const cache = new Map();
  function load(filename) {
    const resolved = path.resolve(filename);
    if (!resolved.startsWith(functionsRoot + path.sep)) throw new Error('Unexpected module path');
    if (cache.has(resolved)) return cache.get(resolved).exports;
    const loadedModule = { exports: {} };
    cache.set(resolved, loadedModule);
    let compiled = compiledCache.get(resolved);
    if (!compiled) {
      compiled = ts.transpileModule(fs.readFileSync(resolved, 'utf8'), {
        fileName: resolved.replace(/\.mjs$/, '.ts'),
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      compiledCache.set(resolved, compiled);
    }
    const execute = vm.runInContext('(function(require,module,exports){\n' + compiled + '\n})', sandbox, {
      filename: resolved, timeout: 1000,
    });
    execute(specifier => {
      if (!specifier.startsWith('.')) throw new Error('Unexpected external module');
      return load(path.resolve(path.dirname(resolved), specifier));
    }, loadedModule, loadedModule.exports);
    return loadedModule.exports;
  }
  load(entrypointName === 'webhook-receiver' ? entrypoint : path.join(functionsRoot, entrypointName, 'index.ts'));
  if (typeof handler !== 'function') throw new Error('Production Deno.serve was not registered');
  return { handler, calls, logs, drain: () => Promise.all(background) };
}

const inlineWake = '/functions/v1/outbound-wake';

function expectInlineWake(call) {
  expect(new URL(call.url).search).toBe('?inline=1');
  expect(call).toMatchObject({ method: 'POST', redirect: 'error', body: {}, signal: expect.any(AbortSignal) });
  expect([...call.headers]).toEqual([['content-type', 'application/json']]);
}

function request({ method = 'POST', headers = {}, body = '{"event":{"id":"evt-identity","type":"shipment.created"}}' } = {}) {
  return new Request('http://127.0.0.1:54321/functions/v1/webhook-receiver', {
    method,
    headers: {
      authorization: 'Bearer fixture-source-token',
      'content-type': 'application/json',
      'x-correlation-id': REQUEST_ID,
      origin: 'http://127.0.0.1:3333',
      ...headers,
    },
    ...(method === 'POST' ? { body } : {}),
  });
}

describe('gateway full entrypoint auth composition', () => {
  const intake = '/rest/v1/rpc/workflow_intake_api_gateway_v1';
  const progress = '/rest/v1/rpc/progress_api_gateway_request_workflow_v1';
  const lookup = '/rest/v1/rpc/get_api_gateway_edge_dispatch_jobs_v1';

  test('gateway logs keep trace correlation and exclude request paths and RPC bodies', async () => {
    const personalValue = ['Example', 'Recipient'].join('-');
    const app = loadHandler({
      entrypointName: 'api-gateway',
      env: { API_GATEWAY_DB_JWT: 'fixture.db.jwt' },
      fetchImpl: async () => Response.json({ payload: personalValue }, { status: 502 }),
    });
    const req = new Request(`http://127.0.0.1:54321/functions/v1/api-gateway/t/fixture-client-token/v1/${personalValue}`, {
      headers: { 'x-correlation-id': REQUEST_ID, 'x-request-id': personalValue },
    });

    const response = await app.handler(req);
    expect(response.status).toBe(500);
    expect(app.logs.find(log => log.event === 'edge.rpc.intake_failed')).toMatchObject({
      trace_id: REQUEST_ID.replace(/-/g, ''), request_id: REQUEST_ID, rpc_status: 502,
    });
    expect(JSON.stringify(app.logs)).not.toContain(personalValue);
  });
  const dispatch = '/functions/v1/api-caller';
  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
  });
  const gatewayRequest = () => new Request('http://127.0.0.1:54321/functions/v1/api-gateway/shipments', {
    method: 'POST', headers: { authorization: 'Bearer fixture-client-token', 'content-type': 'application/json' },
    body: '{"reference":"fixture-reference"}',
  });
  const gateway = (fetchImpl, env = {}) => loadHandler({
    entrypointName: 'api-gateway', fetchImpl,
    env: { API_GATEWAY_DB_JWT: 'fixture.db.jwt', EDGE_SUPABASE_SECRET_KEY: 'sb_secret_fixture', ...env },
  });

  test.each([401, 403])('gateway retries allowed secret after JWT %s', async status => {
    const app = gateway((target, call) => {
      if (target.pathname === dispatch) return json({ success: true, result: { status: 200, body: {} } });
      if (![intake, progress, lookup].includes(target.pathname)) throw new Error('Unexpected RPC');
      if (call.headers.get('apikey') === 'fixture.db.jwt') return json({ code: 'PGRST301', message: 'Invalid JWT' }, status);
      if (target.pathname === intake) return json({
        action: 'accepted_async', status: 202, body: {},
        workflow_run_id: INBOX_ID, api_gateway_request_id: CANONICAL_ID,
      });
      return json(target.pathname === lookup ? [{ job_id: BODY_ID }] : {});
    }, { API_GATEWAY_REQUIRE_DB_JWT: 'false' });
    const response = await app.handler(gatewayRequest());
    await app.drain();
    expect(response.status).toBe(202);
    expect(app.calls.map(call => new URL(call.url).pathname)).toEqual([
      intake, intake, progress, progress, lookup, lookup, dispatch, progress, progress,
    ]);
    for (const index of [0, 2, 4, 7]) {
      const [jwt, secret] = app.calls.slice(index, index + 2);
      expect(jwt.headers.get('apikey')).toBe('fixture.db.jwt');
      expect(jwt.headers.get('authorization')).toBe('Bearer fixture.db.jwt');
      expect(secret.headers.get('apikey')).toBe('sb_secret_fixture');
      expect(secret.headers.get('authorization')).toBeNull();
      expect(secret.body).toEqual(jwt.body);
      for (const call of [jwt, secret]) {
        expect(call.headers.get('content-profile')).toBe('api');
        expect(call.headers.get('accept-profile')).toBe('api');
      }
    }
    expect(app.calls[6].headers.get('authorization')).toBe('Bearer fixture.db.jwt');
    const exposed = JSON.stringify(app.logs) + await response.text();
    for (const credential of ['fixture.db.jwt', 'sb_secret_fixture', 'fixture-client-token']) expect(exposed).not.toContain(credential);
    expect(app.logs.some(log => log.event === 'edge.accepted_async.background_failed')).toBe(false);
  });

  test('gateway strict default never retries configured secret', async () => {
    const app = gateway(() => json({ code: 'PGRST301', message: 'Invalid JWT' }, 401));
    const response = await app.handler(gatewayRequest());
    await app.drain();
    expect(response.status).toBe(500);
    expect(app.calls).toHaveLength(1);
    expect(app.calls[0].headers.get('apikey')).toBe('fixture.db.jwt');
    expect(await response.text()).toContain('\"error\":{\"code\":\"http_500\"}');
  });

  test.each(['transport-error', 'null-body', 'failed-response'])('gateway safely handles %s intake', async mode => {
    const app = gateway(() => {
      if (mode === 'transport-error') throw new Error('fixture transport unavailable');
      return json(mode === 'null-body' ? null : { message: 'fixture upstream failure' }, mode === 'failed-response' ? 500 : 200);
    });
    const response = await app.handler(gatewayRequest());
    await app.drain();
    expect(response.status).toBe(500);
    expect(app.calls).toHaveLength(1);
    expect(new URL(app.calls[0].url).pathname).toBe(intake);
    const exposed = await response.text();
    expect(exposed).toContain('\"error\":{\"code\":\"http_500\"}');
    for (const text of ['fixture upstream failure', 'fixture transport unavailable', 'fixture.db.jwt', 'sb_secret_fixture']) expect(exposed).not.toContain(text);
  });

  test.each([
    ['governed local', {
      EDGE_SUPABASE_URL: 'http://xqpjiyiztkhwlxxwurxilvmo.example.invalid:8000',
      PUBLIC_EDGE_LOCAL_QA_ENABLED: '1',
    }, false],
    ['hosted', {
      EDGE_SUPABASE_URL: 'https://project.supabase.co',
    }, true],
  ])('%s runtime uses the admitted accepted-async lifetime', async (_label, env, responseBeforeRelease) => {
    let releaseLookup;
    const lookupGate = new Promise(resolve => { releaseLookup = resolve; });
    let markLookupStarted;
    const lookupStarted = new Promise(resolve => { markLookupStarted = resolve; });
    const app = gateway(async target => {
      if (target.pathname === intake) {
        return json({
          action: 'accepted_async', status: 202, body: {},
          workflow_run_id: INBOX_ID, api_gateway_request_id: CANONICAL_ID,
        });
      }
      if (target.pathname === progress) return json({ status: 'completed' });
      if (target.pathname === lookup) {
        markLookupStarted();
        await lookupGate;
        return json([]);
      }
      throw new Error('Unexpected RPC');
    }, env);

    let responseSettled = false;
    const responsePromise = app.handler(gatewayRequest()).then(response => {
      responseSettled = true;
      return response;
    });
    await lookupStarted;
    await new Promise(resolve => setImmediate(resolve));
    expect(responseSettled).toBe(responseBeforeRelease);

    releaseLookup();
    const response = await responsePromise;
    await app.drain();
    expect(response.status).toBe(202);
    expect(app.logs.some(log => log.event === 'edge.accepted_async.background_failed')).toBe(false);
  });

  test('signals the inline relay after committed workflow progress without a direct job', async () => {
    const app = gateway(target => {
      if (target.pathname === intake) return json({
        action: 'accepted_async', status: 202, body: {},
        workflow_run_id: INBOX_ID, api_gateway_request_id: CANONICAL_ID,
      });
      if (target.pathname === lookup) return json([]);
      if (target.pathname === progress) {
        const response = json({ status: 'completed' });
        if (app.calls.filter(call => call.url.endsWith(progress)).length === 1) {
          response.headers.set('x-masarx-inline-outbound-wake', '1');
        }
        return response;
      }
      if (target.pathname === inlineWake) return new Response(null, { status: 202 });
      throw new Error('Unexpected request');
    });

    const response = await app.handler(gatewayRequest());
    await app.drain();

    expect(response.status).toBe(202);
    expect(app.calls.map(call => new URL(call.url).pathname)).toEqual([
      intake, progress, lookup, progress, lookup, progress, inlineWake,
    ]);
    expectInlineWake(app.calls.at(-1));
  });

  test('gateway times out a stalled intake RPC and bounds the api-caller call', async () => {
    const stalled = gateway((_target, _call, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    }), { API_GATEWAY_RPC_TIMEOUT_MS: '10' });
    const response = await stalled.handler(gatewayRequest());
    expect(response.status).toBe(500);
    expect(stalled.calls).toHaveLength(1);

    const proxied = gateway(target => target.pathname === intake
      ? json({ action: 'proxy', outbound_call_id: INBOX_ID, timeout_seconds: 5 })
      : json({ success: true, result: { status: 200, headers: {}, body: {} } }));
    expect((await proxied.handler(gatewayRequest())).status).toBe(200);
    expect(proxied.calls[1].signal).toBeInstanceOf(AbortSignal);
  });

  test('gateway passes a rate limit with Retry-After through', async () => {
    const app = gateway(() => json({
      action: 'error', status: 429, headers: { 'content-type': 'application/json', 'retry-after': '120' }, body: { error: 'rate_limited' },
    }));
    const response = await app.handler(gatewayRequest());
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('120');
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'rate_limited' } });
  });

  test.each(['application/json', 'text/plain'])('gateway answers 413 to an oversize %s body before intake', async contentType => {
    const app = gateway(() => json({}));
    const response = await app.handler(new Request('http://127.0.0.1:54321/functions/v1/api-gateway/t/fixture-client-token/v1/orders', {
      method: 'POST', headers: { 'content-type': contentType }, body: JSON.stringify('x'.repeat(2 * 1024 * 1024)),
    }));
    expect(response.status).toBe(413);
    expect(app.calls).toEqual([]);
  });

  test('gateway answers 400 to a malformed path', async () => {
    const app = gateway(() => json({}));
    const response = await app.handler(new Request('http://127.0.0.1:54321/functions/v1/api-gateway/t/%zz/v1/orders'));
    expect(response.status).toBe(400);
    expect(app.calls).toEqual([]);
  });

  describe('client API keys', () => {
    // Made at runtime: a literal key would look like a leaked one.
    const clientKey = () => 'mxk_' + randomBytes(32).toString('hex');
    const base = 'http://127.0.0.1:54321/functions/v1/api-gateway';
    const call = (path, headers = {}) => new Request(base + path, { headers });

    test.each(['authorization', 'x-webhook-token'])('passes the key in %s to intake and returns its answer without a provider call', async header => {
      const key = clientKey();
      const app = gateway(() => json({
        action: 'respond', status: 200, headers: { 'content-type': 'application/json' },
        body: { reference: 'ORDER-1', status: 'created' }, correlation_id: CANONICAL_ID,
      }));
      const response = await app.handler(call('/api/v1/shipments/ORDER-1', {
        [header]: header === 'authorization' ? 'Bearer ' + key : key,
      }));
      await app.drain();
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({ reference: 'ORDER-1', status: 'created' });
      expect(app.calls.map(entry => new URL(entry.url).pathname)).toEqual([intake]);
      expect(app.calls[0].body).toMatchObject({ p_token: key, p_method: 'GET', p_path: '/api/v1/shipments/ORDER-1' });
      expect(JSON.stringify(app.logs) + text).not.toContain(key);
    });

    test.each(['path', 'query'])('refuses a key in the address (%s) before intake', async place => {
      const key = clientKey();
      const app = gateway(() => json({}));
      const response = await app.handler(place === 'path'
        ? call('/t/' + key + '/api/v1/shipments/ORDER-1')
        : call('/api/v1/shipments/ORDER-1?token=' + key));
      expect(response.status).toBe(401);
      const text = await response.text();
      expect(text).toContain('\"error\":{\"code\":\"http_401\"}');
      expect(app.calls).toEqual([]);
      expect(JSON.stringify(app.logs) + text).not.toContain(key);
    });

    test('still accepts a token that staff issued in the address', async () => {
      const app = gateway(() => json({ action: 'error', status: 404, body: { error: 'route_not_found' } }));
      expect((await app.handler(call('/t/fixture-client-token/api/ship'))).status).toBe(404);
      expect(app.calls).toHaveLength(1);
    });

    test('replays the original shipment and correlation ID with an accurate UTF-8 byte length', async () => {
      const body = { shipment: { client_reference_number: 'طلب-1' } };
      const app = gateway(() => json({ action: 'respond', status: 201, body, correlation_id: CANONICAL_ID }));
      const key = clientKey();
      const replies = [];
      for (const id of [CANONICAL_ID, REQUEST_ID]) {
        const response = await app.handler(new Request(base + '/api/v1/shipments', {
          method: 'POST', headers: {
            authorization: 'Bearer ' + key, 'Idempotency-Key': 'same-order', 'x-correlation-id': id,
            'content-type': 'application/json',
          }, body: JSON.stringify(body.shipment),
        }));
        const text = await response.text();
        expect(response.status).toBe(201);
        expect(response.headers.get('x-correlation-id')).toBe(CANONICAL_ID);
        expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(text)));
        expect(JSON.parse(text)).toEqual({ ...body, correlation_id: CANONICAL_ID });
        replies.push(text);
      }
      expect(replies[1]).toBe(replies[0]);
      expect(app.calls.map(c => c.body.p_headers['idempotency-key'])).toEqual(['same-order', 'same-order']);
    });

    const mismatch = {
      type: 'https://masarx.dev/problems/idempotency-key-reused', title: 'Idempotency key reused with a different request',
      status: 409, detail: 'The Idempotency-Key was already used with a different request fingerprint.',
      code: 'idempotency_key_mismatch',
    };

    test('rebuilds a typed conflict from local copy and canonical IDs, ignoring RPC diagnostics', async () => {
      const app = gateway(() => json({
        action: 'error', status: 409, correlation_id: CANONICAL_ID,
        headers: { 'content-type': 'application/problem+json; charset=utf-8', 'content-length': '3', 'x-request-id': BODY_ID },
        body: {
          ...mismatch, title: 'private title', detail: 'private detail', detail_ar: 'private translation',
          message: 'private message', error: 'private exception', stack: 'private stack',
          correlation_id: BODY_ID, request_id: BODY_ID, instance: 'private instance', trace_id: 'private trace',
        },
      }));
      const request = gatewayRequest();
      request.headers.set('x-correlation-id', REQUEST_ID);
      const traceId = INBOX_ID.replaceAll('-', '');
      request.headers.set('traceparent', `00-${traceId}-0123456789abcdef-01`);
      const response = await app.handler(request);
      expect(response.status).toBe(409);
      expect(response.headers.get('content-type')).toBe('application/problem+json');
      expect(response.headers.has('content-length')).toBe(false);
      expect(response.headers.get('x-correlation-id')).toBe(CANONICAL_ID);
      expect(response.headers.get('x-request-id')).toBe(REQUEST_ID);
      expect(response.headers.get('traceparent').split('-')[1]).toBe(traceId);
      const problem = await response.json();
      expect(problem).toEqual({
        ...mismatch, instance: `urn:masarx:request:${CANONICAL_ID}`,
        correlation_id: CANONICAL_ID, request_id: REQUEST_ID, trace_id: traceId,
        message: mismatch.detail, error: { code: mismatch.code },
        detail_ar: 'سبق استخدام مفتاح منع التكرار مع طلب مختلف.',
      });

      const Ajv2020 = require('ajv/dist/2020');
      const addFormats = require('ajv-formats');
      const spec = JSON.parse(fs.readFileSync(path.join(repoRoot, 'docs/api/openapi.json'), 'utf8'));
      const op = spec.paths['/api/v1/shipments'].post;
      expect(op.parameters).toContainEqual({ $ref: '#/components/parameters/IdempotencyKeyHeader' });
      const schema = op.responses[409].content['application/problem+json'].schema;
      const validate = addFormats(new Ajv2020()).addKeyword('components').compile({ ...schema, components: spec.components });
      expect(validate(problem)).toBe(true);
      for (const key of Object.keys(problem)) {
        const incomplete = { ...problem };
        delete incomplete[key];
        expect(validate(incomplete)).toBe(false);
      }
      for (const change of [
        { type: 'urn:wrong' }, { status: 400 }, { title: 'private' }, { detail: 'private' },
        { detail_ar: 'private' }, { message: 'private' }, { error: { code: 'wrong' } },
        { request_id: 'invalid' }, { correlation_id: 'invalid' }, { trace_id: 'invalid' },
        { instance: 'urn:invalid' }, { error: { code: mismatch.code, stack: 'private' } }, { extra: true },
      ]) expect(validate({ ...problem, ...change })).toBe(false);
    });

    test.each([
      ['error', 409, { status: 400 }], ['error', 409, { type: 'urn:private' }],
      ['error', 409, { detail: null }], ['respond', 409, {}], ['respond', 500, {}],
      ['accepted_async', 400, {}], ['error', 409, { title: ' ' }], ['error', 409, { code: mismatch.code.toUpperCase() }],
    ])('sanitizes %s %i with a malformed or unexpected mismatch %j', async (action, status, change) => {
      const app = gateway(() => json({
        action, status, outbound_call_id: INBOX_ID, headers: { 'content-type': 'application/problem+json' },
        body: { ...mismatch, title: 'private title', detail: 'private detail', message: 'diagnostic text', ...change },
      }));
      const response = await app.handler(gatewayRequest());
      await app.drain();
      expect(app.calls).toHaveLength(1);
      expect(response.status).toBe(status);
      expect(response.headers.has('content-length')).toBe(false);
      const body = await response.json();
      expect(body.code).not.toBe(mismatch.code);
      expect(body.error.code).toBe(`http_${status}`);
      expect(body.correlation_id).toBe(response.headers.get('x-correlation-id'));
      expect(JSON.stringify(body)).not.toMatch(/private|diagnostic/);
    });

    test('does not turn diagnostic text into public reason codes on a failed respond action', async () => {
      const app = gateway(() => json({
        action: 'respond', status: 500, headers: { 'content-type': 'application/octet-stream' },
        body: { code: 'private database error', error: 'private diagnostics', message: 'internal exception' },
      }));
      const response = await app.handler(gatewayRequest());
      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body).toMatchObject({ code: 'http_500', error: { code: 'http_500' } });
      expect(JSON.stringify(body)).not.toContain('private');
    });

    test('a problem media type alone cannot bypass error sanitization', async () => {
      const app = gateway(() => json({
        action: 'error', status: 409, headers: { 'content-type': 'application/problem+json' },
        body: { error: 'client_reference_in_use', stack: 'private diagnostics', message: 'private database failure' },
      }));
      const response = await app.handler(gatewayRequest());
      expect(response.status).toBe(409);
      const text = await response.text();
      expect(text).not.toContain('private');
      expect(JSON.parse(text).error.code).toBe('client_reference_in_use');
    });

    test('passes a refusal through', async () => {
      const app = gateway(() => json({ action: 'error', status: 401, body: { error: 'invalid_token' } }));
      const response = await app.handler(call('/api/v1/shipments/ORDER-1', { authorization: 'Bearer ' + clientKey() }));
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toMatchObject({ error: { code: 'invalid_token' } });
    });
  });

  test('gateway local lifetime admission is sourced from process configuration', () => {
    const source = fs.readFileSync(path.join(functionsRoot, 'api-gateway/index.ts'), 'utf8');
    expect(source).toContain('readEnv("PUBLIC_EDGE_LOCAL_QA_ENABLED") === "1"');
    expect(source).not.toMatch(/headers\.get\([^)]*PUBLIC_EDGE_LOCAL_QA_ENABLED/);
  });
});


describe('webhook full entrypoint intake timeout', () => {
  test('configured timeout aborts intake without dispatch or credential disclosure', async () => {
    let signal;
    let guard;
    const app = loadHandler({
      env: { WEBHOOK_RPC_TIMEOUT_MS: '10' },
      fetchImpl: (target, _call, options) => {
        expect(target.pathname).toBe('/rest/v1/rpc/workflow_intake_webhook');
        signal = options.signal;
        return new Promise((_resolve, reject) => {
          // eslint-disable-next-line no-restricted-syntax -- Fail if the expected intake timeout never settles the request.
          guard = setTimeout(() => reject(new Error('Intake timeout was not applied')), 1000);
          const abort = () => reject(Object.assign(new Error('fixture.db.jwt timeout'), { name: 'AbortError' }));
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        });
      },
    });
    try {
      const response = await app.handler(request());
      await app.drain();
      expect(signal.aborted).toBe(true);
      expect(app.calls).toHaveLength(1);
      expect(response.status).toBe(500);
      const exposed = await response.text() + JSON.stringify(app.logs);
      expect(exposed).toContain('\"error\":{\"code\":\"http_500\"}');
      expect(exposed).not.toContain('fixture.db.jwt');
      expect(exposed).not.toContain('fixture-source-token');
    } finally { clearTimeout(guard); }
  });
});
describe('webhook full entrypoint canonical identity', () => {
  test.each([
    [202, { status: 'accepted_async', workflow_run_id: BODY_ID, followup_workflow_run_id: INBOX_ID }],
    [200, { provider_receipt: 'stored', items: [1, 2] }],
  ])('preserves the stored %i ACK across distinct deliveries and traces', async (status, body) => {
    const receipts = [];
    for (const [ack, id] of [['ack_sent', REQUEST_ID], ['ack_replayed', BODY_ID]]) {
      const app = loadHandler({ result: { status, body, correlation_id: CANONICAL_ID, ack_outcome: ack } });
      const response = await app.handler(request({ headers: { 'x-correlation-id': id } }));
      expect(response.status).toBe(status);
      expect(response.headers.get('x-correlation-id')).toBe(CANONICAL_ID);
      expect(response.headers.get('x-request-id')).toBe(id);
      expect(response.headers.get('traceparent').split('-')[1]).toBe(id.replaceAll('-', ''));
      receipts.push(await response.text());
    }
    expect(receipts[1]).toBe(receipts[0]);
    expect(JSON.parse(receipts[0])).toEqual({ ...body, correlation_id: CANONICAL_ID });
  });

  test('malformed JSON returns the fixed public error without parser input or an intake call', async () => {
    const app = loadHandler();
    const response = await app.handler(request({ body: 'synthetic-invalid-input' }));
    expect(response.status).toBe(400);
    expect(response.headers.get('x-correlation-id')).toBe(REQUEST_ID);
    expect(await response.json()).toEqual({
      status: 400, code: 'invalid_json_payload', error: 'Invalid JSON payload', message: 'Invalid JSON payload',
      correlation_id: REQUEST_ID, request_id: REQUEST_ID, trace_id: REQUEST_ID.replaceAll('-', ''),
    });
    expect(JSON.stringify(app.logs)).not.toContain('synthetic-invalid-input');
    expect(app.calls).toEqual([]);
  });

  test('invalid persisted correlation cannot override a validated request ID', async () => {
    const app = loadHandler({ result: { status: 200, body: { ok: true }, correlation_id: 'forged' } });
    const response = await app.handler(request());
    expect(response.headers.get('x-correlation-id')).toBe(REQUEST_ID);
    expect(await response.json()).toEqual({ ok: true, correlation_id: REQUEST_ID });
  });

  test.each([
    ['async default', 202, { status: 'accepted_async', correlation_id: BODY_ID }, 'ack_sent'],
    ['sync default', 200, { status: 'accepted' }, 'ack_sent'],
    ['custom ACK', 201, { provider_receipt: 'custom-value' }, 'ack_sent'],
    ['HMAC error', 400, { error: 'HMAC signature mismatch' }, 'ack_failed'],
    ['source denial', 401, { error: 'Unauthorized webhook source' }, 'ack_failed'],
    ['intent denial', 400, { error: 'shipment_update_payload_ambiguous' }, 'ack_failed'],
    ['idempotency denial', 400, { error: 'Missing required idempotency key' }, 'ack_failed'],
    ['policy failure', 500, { error: 'Webhook ingest policy not configured' }, 'ack_failed'],
    ['replayed success', 202, { status: 'accepted_async', correlation_id: BODY_ID }, 'ack_replayed'],
    ['replayed HMAC error', 400, { error: 'HMAC signature mismatch' }, 'ack_replayed'],
  ])('%s uses DB correlation in response and observability', async (_label, status, body, ackOutcome) => {
    const app = loadHandler({ result: {
      correlation_id: CANONICAL_ID, status, body, ack_outcome: ackOutcome,
      headers: { 'x-provider-receipt': 'retained', 'x-correlation-id': BODY_ID },
      response_outcome: status >= 400 ? 'response_failed' : 'response_sent',
    } });
    const response = await app.handler(request());
    await app.drain();
    const value = await response.json();
    expect(response.status).toBe(status);
    expect(response.headers.get('x-correlation-id')).toBe(CANONICAL_ID);
    expect(value.correlation_id).toBe(CANONICAL_ID);
    expect(response.headers.get('x-provider-receipt')).toBe('retained');
    expect(response.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:3333');
    if (body.provider_receipt) expect(value.provider_receipt).toBe(body.provider_receipt);
    expect(app.logs.find(record => record.event === 'webhook_http_response')).toMatchObject({
      correlation_id: CANONICAL_ID, response_status: status,
    });
    expect(app.calls).toHaveLength(1);
    expect(app.calls[0].headers.get('content-profile')).toBe('api');
    expect(app.calls[0].headers.get('accept-profile')).toBe('api');
    expect(app.calls[0].body.p_headers['x-correlation-id']).toBe(REQUEST_ID);
    expect(JSON.stringify(app.logs)).not.toContain('fixture-source-token');
  });

  test('forwards an unbound shipment create receipt without a tracking resource', async () => {
    const body = {
      status: 'accepted_async', correlation_id: CANONICAL_ID, workflow_run_id: BODY_ID,
    };
    const app = loadHandler({ result: {
      status: 202, body, canonical_intent: 'shipment.create', ack_outcome: 'ack_sent',
      response_outcome: 'response_sent', correlation_id: CANONICAL_ID,
      webhook_id: INBOX_ID, workflow_run_id: BODY_ID,
    } });
    const response = await app.handler(request());
    await app.drain();

    expect(response.status).toBe(202);
    expect(response.headers.get('x-correlation-id')).toBe(CANONICAL_ID);
    expect(await response.json()).toMatchObject(body);
  });

  test.each([
    [{ correlation_id: BODY_ID }, BODY_ID],
    [{ webhook: { correlation_id: BODY_ID } }, BODY_ID],
    [{ status: 'accepted' }, REQUEST_ID],
  ])('retains older-response fallback without querying tables (case %#)', async (body, expected) => {
    const app = loadHandler({ result: { status: 202, body } });
    const response = await app.handler(request());
    await app.drain();
    expect(response.headers.get('x-correlation-id')).toBe(expected);
    expect((await response.json()).correlation_id).toBe(expected);
    expect(app.calls).toHaveLength(1);
  });

  test('preserves custom scalar ACK while putting canonical identity in headers', async () => {
    const app = loadHandler({ result: { status: 200, body: 'provider-ok', correlation_id: CANONICAL_ID } });
    const response = await app.handler(request());
    await app.drain();
    expect(await response.text()).toBe('provider-ok');
    expect(response.headers.get('x-correlation-id')).toBe(CANONICAL_ID);
  });

  test('dispatch consumes inbox identity and canonical correlation without delaying ACK', async () => {
    let release;
    const backgroundGate = new Promise(resolve => { release = resolve; });
    let deadline;
    const app = loadHandler({
      result: { status: 202, body: {}, correlation_id: CANONICAL_ID, webhook_id: INBOX_ID },
      jobs: [{ job_id: 'job-identity', timeout_seconds: 3 }],
      dispatchStatus: 503, backgroundGate,
    });
    try {
      const response = await Promise.race([
        app.handler(request()),
        new Promise((_resolve, reject) => {
          // eslint-disable-next-line no-restricted-syntax -- Fail if the acknowledgement waits for background dispatch.
          deadline = setTimeout(() => reject(new Error('ACK waited for background dispatch')), 1000);
        }),
      ]);
      expect(response.status).toBe(202);
      expect(app.calls.some(call => call.url.endsWith('/functions/v1/api-caller'))).toBe(false);
    } finally {
      clearTimeout(deadline);
      release();
      await app.drain();
    }
    expect(app.calls[1].body).toEqual({ p_webhook_id: INBOX_ID });
    expect(app.calls[2].headers.get('x-correlation-id')).toBe(CANONICAL_ID);
    expect(app.calls[2].body).toEqual({ job_id: 'job-identity', timeout_seconds: 3 });
    expect(app.logs.find(record => record.event === 'edge.dispatch.invoke_failed')).toMatchObject({
      correlation_id: CANONICAL_ID,
    });
  });

  // Database round trips per delivery. Only a delivery that starts work can own immediate jobs.
  test.each([
    ['new delivery', { status: 202, ack_outcome: 'ack_sent' }, 2, 1],
    ['older response without an outcome', { status: 202 }, 2, 1],
    ['replayed delivery', { status: 202, ack_outcome: 'ack_replayed' }, 1, 0],
    ['replayed rejection', { status: 400, ack_outcome: 'ack_replayed' }, 1, 0],
    ['recorded rejection', { status: 400, ack_outcome: 'ack_failed' }, 1, 0],
  ])('%s uses only the database calls it needs', async (_label, outcome, databaseCalls, dispatches) => {
    const app = loadHandler({
      result: { ...outcome, body: { status: 'stored' }, correlation_id: CANONICAL_ID, webhook_id: INBOX_ID },
      jobs: [{ job_id: 'job-round-trips' }],
    });
    const response = await app.handler(request());
    await app.drain();
    expect(response.status).toBe(outcome.status);
    expect((await response.json()).correlation_id).toBe(CANONICAL_ID);
    const paths = app.calls.map(call => new URL(call.url).pathname);
    expect(paths.filter(name => name.startsWith('/rest/v1/rpc/'))).toHaveLength(databaseCalls);
    expect(paths.filter(name => name === '/functions/v1/api-caller')).toHaveLength(dispatches);
  });

  test('a replayed delivery still signals a wake its intake reserved', async () => {
    const intake = '/rest/v1/rpc/workflow_intake_webhook';
    const app = loadHandler({
      fetchImpl: target => target.pathname === intake
        ? Response.json({ status: 202, webhook_id: INBOX_ID, ack_outcome: 'ack_replayed' }, {
          headers: { 'x-masarx-inline-outbound-wake': '1' },
        })
        : new Response(null, { status: 202 }),
    });
    expect((await app.handler(request())).status).toBe(202);
    await app.drain();
    expect(app.calls.map(call => new URL(call.url).pathname)).toEqual([intake, inlineWake]);
    expectInlineWake(app.calls[1]);
  });

  test.each([
    ['missing token', { headers: { authorization: '' } }, 401],
    ['invalid JSON', { body: '{' }, 400],
    ['method', { method: 'GET', headers: { origin: '' } }, 405],
    ['CORS method', { method: 'GET' }, 403],
    ['denied origin', { headers: { origin: 'https://untrusted.invalid' } }, 403],
  ])('%s remains a pre-DB rejection with request identity', async (_label, options, status) => {
    const app = loadHandler();
    const response = await app.handler(request(options));
    await app.drain();
    expect(response.status).toBe(status);
    expect(response.headers.get('x-correlation-id')).toBe(REQUEST_ID);
    expect((await response.json()).correlation_id).toBe(REQUEST_ID);
    expect(app.calls).toEqual([]);
  });

  test.each([
    ['recorded', undefined],
    ['suppressed', 'budget_exhausted'],
    ['suppressed', 'budget_busy'],
    ['suppressed', 'recorder_unavailable'],
    ['suppressed', 'policy_disabled'],
  ])('source rejection exposes only safe logging outcome %s/%s without another RPC', async (status, reason) => {
    const app = loadHandler({ result: {
      status: 401, correlation_id: CANONICAL_ID,
      ack_outcome: 'ack_failed', response_outcome: 'response_failed', response_mode: 'accepted_async',
      body: { error: 'Unauthorized webhook source' },
      auth_rejection_logging: { status, reason, source_id: 'private-source', organization_id: 'private-org', id: 'private-record' },
    } });
    const response = await app.handler(request());
    await app.drain();
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body).toEqual({
      code: 'edge.response.error', error: { code: 'http_401' },
      status: 401, correlation_id: CANONICAL_ID, request_id: REQUEST_ID, trace_id: REQUEST_ID.replace(/-/g, ''),
    });
    expect(body).not.toHaveProperty('auth_rejection_logging');
    expect(app.calls).toHaveLength(1);
    expect(app.calls[0].url).toMatch(/\/rpc\/workflow_intake_webhook$/);
    expect(app.logs.find(record => record.event === 'webhook_http_response')).toMatchObject({
      correlation_id: CANONICAL_ID, rejection_log_status: status, rejection_log_reason: reason ?? null,
    });
    for (const secret of ['fixture-source-token', 'private-source', 'private-org', 'private-record']) {
      expect(JSON.stringify(app.logs)).not.toContain(secret);
    }
  });

  test('acknowledges committed webhook intake before its credential-free inline wake completes', async () => {
    let finishWake;
    const wakeResponse = new Promise(resolve => { finishWake = resolve; });
    const intake = '/rest/v1/rpc/workflow_intake_webhook';
    const lookup = '/rest/v1/rpc/get_webhook_edge_dispatch_jobs';
    const app = loadHandler({
      fetchImpl: target => {
        if (target.pathname === intake) {
          return Response.json({ status: 202, webhook_id: INBOX_ID, body: { status: 'accepted_async' } }, {
            headers: { 'x-masarx-inline-outbound-wake': '1' },
          });
        }
        if (target.pathname === lookup) return Response.json([]);
        if (target.pathname === inlineWake) return wakeResponse;
        throw new Error('Unexpected request');
      },
    });

    const response = await app.handler(request());
    expect(response.status).toBe(202);
    expect(response.headers.has('x-masarx-inline-outbound-wake')).toBe(false);
    finishWake(new Response(null, { status: 202 }));
    await app.drain();

    expect(app.calls.map(call => new URL(call.url).pathname)).toEqual([
      intake, lookup, inlineWake,
    ]);
    expectInlineWake(app.calls.at(-1));
  });

  test('preserves the committed webhook acknowledgement if the inline signal fails', async () => {
    const failureBody = 'private fixture failure';
    const app = loadHandler({
      fetchImpl: target => {
        if (target.pathname.endsWith('/workflow_intake_webhook')) {
          return Response.json({ status: 202, webhook_id: INBOX_ID }, {
            headers: { 'x-masarx-inline-outbound-wake': '1' },
          });
        }
        if (target.pathname.endsWith('/get_webhook_edge_dispatch_jobs')) return Response.json([]);
        if (target.pathname === inlineWake) return new Response(failureBody, { status: 503 });
        throw new Error('Unexpected request');
      },
    });

    const response = await app.handler(request());
    await app.drain();
    expect(response.status).toBe(202);
    expect(app.logs.find(log => log.event === 'edge.inline_wake.signal_failed')).toMatchObject({
      service: 'webhook-receiver',
    });
    expect(JSON.stringify(app.logs) + await response.text()).not.toContain(failureBody);
  });

  test.each([401, 403])('reuses configured JWT then allowed secret fallback after %s auth rejection for intake and dispatch lookup', async rejectDbJwtStatus => {
    const app = loadHandler({
      env: {
        WEBHOOK_REQUIRE_DB_JWT: 'false',
        EDGE_SUPABASE_SECRET_KEY: 'sb_secret_fixture_f303',
        EDGE_SUPABASE_SERVICE_ROLE_KEY: 'fixture-service-disallowed',
      },
      rejectDbJwtStatus,
      result: { status: 202, body: { status: 'accepted_async' }, correlation_id: CANONICAL_ID, webhook_id: INBOX_ID },
      jobs: [{ job_id: 'job-f303', timeout_seconds: 3 }],
    });
    const response = await app.handler(request());
    const body = await response.json();
    await app.drain();
    expect(response.status).toBe(202);
    expect(body).toMatchObject({ status: 'accepted_async', correlation_id: CANONICAL_ID });
    expect(response.headers.get('x-correlation-id')).toBe(CANONICAL_ID);
    expect(app.calls.map(call => new URL(call.url).pathname)).toEqual([
      '/rest/v1/rpc/workflow_intake_webhook', '/rest/v1/rpc/workflow_intake_webhook',
      '/rest/v1/rpc/get_webhook_edge_dispatch_jobs', '/rest/v1/rpc/get_webhook_edge_dispatch_jobs',
      '/functions/v1/api-caller',
    ]);
    for (const start of [0, 2]) {
      const [jwt, secret] = app.calls.slice(start, start + 2);
      expect(jwt.headers.get('apikey')).toBe('fixture.db.jwt');
      expect(jwt.headers.get('authorization')).toBe('Bearer fixture.db.jwt');
      expect(secret.headers.get('apikey')).toBe('sb_secret_fixture_f303');
      expect(secret.headers.get('authorization')).toBeNull();
      expect(secret.body).toEqual(jwt.body);
      for (const call of [jwt, secret]) {
        expect(call.headers.get('content-profile')).toBe('api');
        expect(call.headers.get('accept-profile')).toBe('api');
      }
    }
    expect(app.calls[0].body.p_token).toBe('fixture-source-token');
    expect(app.calls[0].body.p_headers['x-correlation-id']).toBe(REQUEST_ID);
    expect(app.calls[2].body).toEqual({ p_webhook_id: INBOX_ID });
    expect(app.calls[4].headers.get('authorization')).toBe('Bearer fixture.db.jwt');
    expect(app.calls[4].headers.get('x-correlation-id')).toBe(CANONICAL_ID);
    expect(app.calls[4].body).toEqual({ job_id: 'job-f303', timeout_seconds: 3 });
    for (const secret of ['fixture.db.jwt', 'sb_secret_fixture_f303', 'fixture-service-disallowed', 'fixture-source-token']) {
      expect(JSON.stringify(app.logs)).not.toContain(secret);
      expect(JSON.stringify(body)).not.toContain(secret);
    }
  });

  test('strict default does not use a configured secret after DB JWT rejection', async () => {
    const app = loadHandler({ env: { EDGE_SUPABASE_SECRET_KEY: 'sb_secret_fixture_f303' }, rejectDbJwtStatus: 401 });
    const response = await app.handler(request());
    await app.drain();
    expect(response.status).toBe(500);
    expect(app.calls).toHaveLength(1);
    expect(app.calls[0].headers.get('apikey')).toBe('fixture.db.jwt');
    expect(JSON.stringify(await response.json())).not.toContain('Invalid JWT');
    expect(JSON.stringify(app.logs)).not.toContain('sb_secret_fixture_f303');
  });

  test.each(['', 'fixture-service-not-authorized'])('secret-only intake without permitted internal JWT skips dispatch (%s)', async serviceKey => {
    const app = loadHandler({
      env: { WEBHOOK_DB_JWT: '', WEBHOOK_REQUIRE_DB_JWT: 'false', EDGE_SUPABASE_SECRET_KEY: 'sb_secret_fixture_f303', EDGE_SUPABASE_SERVICE_ROLE_KEY: serviceKey },
      result: { status: 202, body: {}, correlation_id: CANONICAL_ID, webhook_id: INBOX_ID },
      jobs: [{ job_id: 'must-not-dispatch' }],
    });
    const response = await app.handler(request());
    await app.drain();
    expect(response.status).toBe(202);
    expect(app.calls).toHaveLength(1);
    expect(app.calls[0].url).toMatch(/\/rpc\/workflow_intake_webhook$/);
    expect(app.calls[0].headers.get('apikey')).toBe('sb_secret_fixture_f303');
    expect(app.calls[0].headers.get('authorization')).toBeNull();
  });

  test('OPTIONS remains pre-DB and preserves CORS identity', async () => {
    const app = loadHandler();
    const response = await app.handler(request({ method: 'OPTIONS', headers: {
      'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type',
    } }));
    await app.drain();
    expect(response.status).toBe(204);
    expect(response.headers.get('x-correlation-id')).toBe(REQUEST_ID);
    expect(app.calls).toEqual([]);
  });

  test('OPTIONS allows the signed tester preflight from an allowed origin', async () => {
    const app = loadHandler();
    const response = await app.handler(request({ method: 'OPTIONS', headers: {
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization, apikey, content-type, x-client-info, x-webhook-token, idempotency-key, x-signature, x-correlation-id',
    } }));

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:3333');
    expect(response.headers.get('access-control-allow-headers')?.split(/,\s*/)).toContain('x-signature');
    expect(app.calls).toEqual([]);
  });

  test.each(['content-type', 'content-type, x-signature'])(
    'OPTIONS rejects a denied origin requesting %s',
    async requestedHeaders => {
      const app = loadHandler();
      const response = await app.handler(request({ method: 'OPTIONS', headers: {
        origin: 'https://untrusted.invalid',
        'access-control-request-method': 'POST',
        'access-control-request-headers': requestedHeaders,
      } }));

      expect(response.status).toBe(403);
      expect(response.headers.has('access-control-allow-origin')).toBe(false);
      expect(response.headers.has('access-control-allow-headers')).toBe(false);
      await expect(response.json()).resolves.toMatchObject({ code: 'cors_request_denied' });
      expect(app.calls).toEqual([]);
    },
  );

  describe('hosted webhook preflight', () => {
    const origin = 'https://console.example.test';
    const receiverUrl = 'https://edge.example.test/functions/v1/webhook-receiver';
    const preflight = requestOrigin => new Request(
      receiverUrl,
      {
        method: 'OPTIONS',
        headers: {
          origin: requestOrigin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type, x-signature',
        },
      },
    );

    test('echoes the configured Console V2 origin and allows the signed request headers', async () => {
      const app = loadHandler({ env: { CONSOLE_WEBHOOK_TESTER_ORIGIN: origin } });
      const response = await app.handler(preflight(origin));

      expect(response.status).toBe(204);
      expect(response.headers.get('access-control-allow-origin')).toBe(origin);
      expect(response.headers.get('access-control-allow-methods')?.split(/,\s*/)).toContain('POST');
      expect(response.headers.get('access-control-allow-headers')?.split(/,\s*/)).toContain('x-signature');
      expect(app.calls).toEqual([]);
    });

    test.each([
      [origin, 'https://unlisted.example.invalid'],
      [origin, 'http://console.example.test'],
      [origin, 'https://console.example.test:8443'],
      [origin, 'https://other.console.example.test'],
      [undefined, origin],
      ['', origin],
      ['*', origin],
      [`${origin},*`, origin],
    ])('refuses hosted preflight with config %j and origin %s', async (configured, requestOrigin) => {
      const app = loadHandler({ env: { CONSOLE_WEBHOOK_TESTER_ORIGIN: configured } });
      const response = await app.handler(preflight(requestOrigin));

      expect(response.status).toBe(403);
      expect(response.headers.has('access-control-allow-origin')).toBe(false);
      expect(response.headers.has('access-control-allow-headers')).toBe(false);
      expect(response.headers.has('access-control-allow-methods')).toBe(false);
      await expect(response.json()).resolves.toMatchObject({ code: 'cors_request_denied' });
      expect(app.calls).toEqual([]);
    });

    test('forwards a signed server POST without an Origin header to intake', async () => {
      const body = '{"event":{"id":"signed-server-post","type":"shipment.created"}}';
      const signature = createHmac('sha256', 'fixture-signing-key').update(body).digest('hex');
      const sourceToken = 'fixture-source-token';
      const app = loadHandler({
        env: { CONSOLE_WEBHOOK_TESTER_ORIGIN: `${origin},*` },
        result: { status: 202, body: { status: 'accepted_async' } },
      });
      const response = await app.handler(new Request(receiverUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-webhook-token': sourceToken,
          'x-signature': signature,
        },
        body,
      }));
      await app.drain();

      expect(response.status).toBe(202);
      expect(response.headers.has('access-control-allow-origin')).toBe(false);
      expect(app.calls).toHaveLength(1);
      expect(new URL(app.calls[0].url).pathname).toBe('/rest/v1/rpc/workflow_intake_webhook');
      expect(app.calls[0].body).toMatchObject({
        p_token: sourceToken,
        p_raw_body: body,
        p_headers: { 'x-signature': signature },
      });
    });
  });

  test('POST forwards the signature to intake and preserves a signature rejection', async () => {
    const signature = 'invalid-signature';
    const app = loadHandler({ result: { status: 400, body: { error: 'HMAC signature mismatch' } } });
    const response = await app.handler(request({ headers: { 'x-signature': signature } }));
    await app.drain();

    expect(app.calls).toHaveLength(1);
    expect(new URL(app.calls[0].url).pathname).toBe('/rest/v1/rpc/workflow_intake_webhook');
    expect(app.calls[0].body.p_headers['x-signature']).toBe(signature);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'http_400' } });
  });

  test('passes a rate limit with Retry-After through', async () => {
    const app = loadHandler({ result: {
      status: 429, headers: { 'content-type': 'application/json', 'retry-after': '120' }, body: { error: 'rate_limited' },
    } });
    const response = await app.handler(request());
    await app.drain();
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('120');
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'rate_limited' } });
  });

  test('answers 413 to an oversize body before intake', async () => {
    const app = loadHandler();
    const response = await app.handler(request({ body: JSON.stringify({ note: 'x'.repeat(2 * 1024 * 1024) }) }));
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ code: 'payload_too_large' });
    expect(app.calls).toEqual([]);
  });

  test('missing DB credentials remains fail-closed without a service-role fallback', async () => {
    const app = loadHandler({ env: { WEBHOOK_DB_JWT: '', EDGE_SUPABASE_SERVICE_ROLE_KEY: 'fixture-service-key' } });
    const response = await app.handler(request());
    await app.drain();
    expect(response.status).toBe(500);
    expect(app.calls).toEqual([]);
    expect(JSON.stringify(app.logs)).not.toContain('fixture-service-key');
  });

  test.each([
    [{ rpcStatus: 503, result: { message: 'unavailable' } }],
    [{ rpcError: new Error('offline') }],
  ])('RPC transport failure retains request identity and does not dispatch (case %#)', async options => {
    const app = loadHandler(options);
    const response = await app.handler(request());
    await app.drain();
    expect(response.status).toBe(500);
    expect(response.headers.get('x-correlation-id')).toBe(REQUEST_ID);
    expect(app.calls).toHaveLength(1);
  });

  test.each([
    ['ci', 202], [undefined, 202], ['stg', 401], ['prod', 401],
  ])('the smoke shortcut in %s answers %i without a token', async (environment, status) => {
    const app = loadHandler({ env: { EDGE_SMOKE_ALLOW: '1', EDGE_ENVIRONMENT: environment } });
    const response = await app.handler(new Request('https://edge.example.test/webhook-receiver', {
      method: 'POST', headers: { 'x-smoke-test': 'edge-allow' }, body: '{}',
    }));
    expect(response.status).toBe(status);
    expect(app.calls).toEqual([]);
  });

  test('post-intake dispatch lookup aborts at WEBHOOK_RPC_TIMEOUT_MS and still signals reserved inline wake', async () => {
    const app = loadHandler({
      env: { WEBHOOK_RPC_TIMEOUT_MS: '25' },
      fetchImpl: (target, _call, options) => {
        if (target.pathname === '/rest/v1/rpc/workflow_intake_webhook') {
          return new Response(JSON.stringify({
            status: 202,
            webhook_id: INBOX_ID,
            body: { status: 'accepted' },
          }), {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'x-masarx-inline-outbound-wake': '1',
            },
          });
        }
        if (target.pathname === '/rest/v1/rpc/get_webhook_edge_dispatch_jobs') {
          expect(options.signal).toBeInstanceOf(AbortSignal);
          return new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted', 'AbortError'));
            }, { once: true });
          });
        }
        if (target.pathname === inlineWake) {
          return new Response(null, { status: 202 });
        }
        throw new Error('Unexpected request: ' + target.pathname);
      },
    });

    const response = await app.handler(request());
    await app.drain();

    expect(response.status).toBe(202);
    expect(app.calls.map(call => new URL(call.url).pathname)).toEqual([
      '/rest/v1/rpc/workflow_intake_webhook',
      '/rest/v1/rpc/get_webhook_edge_dispatch_jobs',
      inlineWake,
    ]);
    expectInlineWake(app.calls[2]);
  });

  test('post-intake api-caller dispatch sets redirect=error, finite AbortSignal, and isolates job timeouts', async () => {
    const firstJobId = '55555555-5555-4555-8555-555555555555';
    const secondJobId = '66666666-6666-4666-8666-666666666666';
    const app = loadHandler({
      fetchImpl: (target, call) => {
        if (target.pathname === '/rest/v1/rpc/workflow_intake_webhook') {
          return new Response(JSON.stringify({
            status: 202,
            webhook_id: INBOX_ID,
            body: { status: 'accepted' },
          }), {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'x-masarx-inline-outbound-wake': '1',
            },
          });
        }
        if (target.pathname === '/rest/v1/rpc/get_webhook_edge_dispatch_jobs') {
          return new Response(JSON.stringify([
            { job_id: firstJobId, timeout_seconds: -5 },
            { job_id: secondJobId, timeout_seconds: 9999 },
          ]), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (target.pathname === '/functions/v1/api-caller') {
          if (call.body.job_id === firstJobId) {
            return Promise.reject(new DOMException('The operation timed out', 'TimeoutError'));
          }
          return new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (target.pathname === inlineWake) {
          return new Response(null, { status: 202 });
        }
        throw new Error('Unexpected request: ' + target.pathname);
      },
    });

    const response = await app.handler(request());
    await app.drain();

    expect(response.status).toBe(202);
    const dispatchCalls = app.calls.filter(call => new URL(call.url).pathname === '/functions/v1/api-caller');
    expect(dispatchCalls).toHaveLength(2);
    for (const call of dispatchCalls) {
      expect(call.redirect).toBe('error');
      expect(call.signal).toBeInstanceOf(AbortSignal);
    }
    expect(app.logs.find(log => log.event === 'edge.dispatch.invoke_failed')).toMatchObject({
      outbound_call_id: firstJobId,
    });
    const wakeCall = app.calls.find(call => new URL(call.url).pathname === inlineWake);
    expectInlineWake(wakeCall);
  });
});
