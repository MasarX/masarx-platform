const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const origin = 'https://' + ['stg', 'fixture', 'pages', 'dev'].join('.');
const project = 'https://' + ['a'.repeat(20), 'supabase', 'co'].join('.');
const fixture = { reference: 'F'.repeat(32), phoneLast3: String(123) };
const endpoint = project + '/functions/v1/public-shipment-tracking/';

function mockPublication({ wrongResult = false, wrongTarget = false, unauthorized = false } = {}) {
  let action;
  const calls = [];
  const page = {
    route: jest.fn(),
    goto: jest.fn(async () => ({ ok: () => true })),
    url: () => origin + '/track/',
    locator: jest.fn(form => ({
      locator: selector => ({
        fill: async value => calls.push([form, selector, value]),
        click: async () => {},
      }),
    })),
    waitForFunction: jest.fn(async (predicate, value) => {
      const previous = global.document;
      global.document = {
        querySelector(selector) {
          if (selector.includes('turnstile')) return { value: 'fixture-token' };
          return { querySelector: () => ({ textContent: wrongResult ? 'different shipment' : fixture.reference }) };
        },
      };
      try {
        if (!predicate(value)) throw new Error('incorrect rendered tracking result');
      } finally {
        global.document = previous;
      }
    }),
    waitForResponse: jest.fn(async predicate => {
      action = action === undefined ? 'lookup' : 'verify';
      const response = {
        url: () => (wrongTarget ? 'https://other.example.invalid' + new URL(endpoint).pathname : endpoint) + action,
        request: () => ({ method: () => 'POST' }),
        ok: () => !(unauthorized && action === 'verify'),
        json: async () => ({ ok: true }),
      };
      if (!predicate(response)) throw new Error('unexpected tracking publication');
      return response;
    }),
  };
  const close = jest.fn();
  const launch = jest.fn(async () => ({ newPage: async () => page, close }));
  return { launch, page, close, calls };
}

test('requires both real publication requests and the exact rendered synthetic tracking number', async () => {
  const { checkTracking } = await import('../../../scripts/ci-hosted/stg-journeys.mjs');
  const { launch, page, close, calls } = mockPublication();
  await checkTracking(origin, project, fixture, {}, launch);
  expect(page.goto).toHaveBeenCalledWith(origin + '/track/', { waitUntil: 'domcontentloaded' });
  expect(calls).toEqual([
    ['[data-track-lookup-form]', '[name="reference"]', fixture.reference],
    ['[data-track-verify-form]', '[name="phone_last3"]', fixture.phoneLast3],
  ]);
  expect(page.waitForResponse).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledTimes(1);
});

const trackingHeaders = {
  origin, 'content-type': 'application/json', accept: 'application/json', authorization: 'Bearer synthetic', apikey: 'synthetic',
};
const preflightHeaders = { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'POST',
  'access-control-allow-headers': 'content-type, apikey, authorization' };
function trackingRoute(url, body, headers = trackingHeaders) {
  return {
    request: () => ({ url: () => url, method: () => 'POST', headers: () => headers, postDataBuffer: () => body }),
    abort: jest.fn(async () => {}), fulfill: jest.fn(),
  };
}

test.each([undefined, 'ambient=present'])('tracking omits browser cookies across lookup and verification (initial %s)', async initial => {
  const { checkTracking } = await import('../../../scripts/ci-hosted/stg-journeys.mjs');
  const { launch, page } = mockPublication();
  await checkTracking(origin, project, fixture, {}, launch);
  const [, handle] = page.route.mock.calls[0];
  const seen = [];
  let cookie = initial;
  const gateway = (url, headers) => {
    seen.push(headers.cookie);
    const lookup = url === endpoint + 'lookup';
    const status = headers.cookie ? 403 : lookup ? 201 : 200;
    return Response.json({ ok: status < 400 }, { status, headers: {
      'access-control-allow-origin': origin, 'content-encoding': 'gzip', 'content-length': '100',
      ...(lookup && { 'set-cookie': 'lookup=present; Secure; HttpOnly' }),
    } });
  };
  const network = jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => options.method === 'OPTIONS'
    ? new Response(null, { status: 204, headers: preflightHeaders }) : gateway(url, options.headers));
  const routes = ['lookup', 'verify'].map(action => trackingRoute(endpoint + action, Buffer.from(' { "action": "' + action + '" } ')));
  try {
    for (const route of routes) {
      // Playwright's API request context attaches and stores cookies even for credentials: 'omit'.
      route.fetch = async () => {
        const response = gateway(route.request().url(), { ...trackingHeaders, cookie });
        cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
        return { status: () => response.status, headers: () => Object.fromEntries(response.headers) };
      };
      await handle(route);
    }
    expect(seen).toEqual([undefined, undefined]);
    expect(cookie).toBe(initial);
    for (const [index, route] of routes.entries()) {
      const req = route.request();
      expect(network).toHaveBeenCalledWith(req.url(), expect.objectContaining({
        method: 'POST', headers: trackingHeaders, body: req.postDataBuffer(),
        credentials: 'omit', redirect: 'manual', signal: expect.any(AbortSignal),
      }));
      expect(route.fulfill).toHaveBeenCalledWith({
        status: index ? 200 : 201, body: Buffer.from('{"ok":true}'),
        headers: { 'access-control-allow-origin': origin, 'content-type': 'application/json' },
      });
    }
  } finally {
    network.mockRestore();
  }
});

test('tracking POSTs stay on the verified Edge origin even on redirects', async () => {
  const { checkTracking } = await import('../../../scripts/ci-hosted/stg-journeys.mjs');
  const { launch, page } = mockPublication();
  await checkTracking(origin, project, fixture, {}, launch);
  const [, handle] = page.route.mock.calls[0];
  const attempt = url => trackingRoute(url, Buffer.from('{}'));
  const external = attempt('https://other.example.test/functions/v1/public-shipment-tracking/verify');
  const cookie = trackingRoute(endpoint + 'lookup', Buffer.from('{}'), { ...trackingHeaders, cookie: 'ambient=present' });
  const redirect = attempt(endpoint + 'lookup');
  const direct = attempt(endpoint + 'verify');
  const missing = attempt(endpoint + 'lookup');
  const denied = attempt(endpoint + 'verify');
  const blocked = attempt(endpoint + 'lookup');
  const unauthorized = attempt(endpoint + 'verify');
  const responses = [
    new Response(null, { status: 307, headers: { location: external.request().url(), 'access-control-allow-origin': origin } }),
    Response.json({ ok: true }, { headers: { 'access-control-allow-origin': origin } }),
    Response.json({ ok: true }),
    Response.json({ ok: true }, { headers: { 'access-control-allow-origin': project } }),
    Response.json({ ok: false }, { status: 401, headers: { 'access-control-allow-origin': origin, 'set-cookie': 'failed=yes' } }),
  ];
  const network = jest.spyOn(global, 'fetch').mockImplementation(async (_, options) => options.method === 'OPTIONS'
    ? new Response(null, { status: 204, headers: preflightHeaders }) : responses.shift());
  try {
    await handle(external);
    await handle(cookie);
    expect(network).not.toHaveBeenCalled();
    for (const route of [redirect, direct, missing, denied, unauthorized]) await handle(route);
    network.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await handle(blocked);
    expect(network.mock.calls.map(([, options]) => options.method)).toEqual([
      ...Array(5).fill(['OPTIONS', 'POST']).flat(), 'OPTIONS',
    ]);
    expect(network).toHaveBeenCalledWith(endpoint + 'verify', expect.objectContaining({
      method: 'OPTIONS', redirect: 'manual', headers: { origin, 'access-control-request-method': 'POST',
        'access-control-request-headers': 'apikey,authorization,content-type' },
    }));
    expect(network.mock.calls.every(([url]) => url.startsWith(endpoint))).toBe(true);
  } finally {
    network.mockRestore();
  }
  for (const route of [external, cookie, redirect, missing, denied, blocked]) {
    expect(route.abort).toHaveBeenCalledTimes(1);
    expect(route.fulfill).not.toHaveBeenCalled();
  }
  expect(direct.fulfill).toHaveBeenCalledTimes(1);
  expect(unauthorized.fulfill).toHaveBeenCalledWith({
    status: 401, body: Buffer.from('{"ok":false}'),
    headers: { 'access-control-allow-origin': origin, 'content-type': 'application/json' },
  });
});

test.each([
  [{ wrongResult: true }, 'incorrect rendered tracking result'],
  [{ wrongTarget: true }, 'unexpected tracking publication'],
  [{ unauthorized: true }, 'published tracking verify'],
])('fails a broken candidate tracking publication (%j)', async (options, expected) => {
  const { checkTracking } = await import('../../../scripts/ci-hosted/stg-journeys.mjs');
  const { launch, close } = mockPublication(options);
  await expect(checkTracking(origin, project, fixture, {}, launch)).rejects.toThrow(expected);
  expect(close).toHaveBeenCalledTimes(1);
});

const consolePreview = 'https://console-123456789-fixture.vercel.app';
const portalPreview = 'https://portal-987654321-fixture.vercel.app';
const previewOrigins = [consolePreview, portalPreview];
const previewEnv = {
  CONSOLE_BUILD_MARKER: '_next/static/dev-build-7-1.txt',
  PORTAL_BUILD_MARKER: '_next/static/dev-build-7-2.txt',
  GITHUB_RUN_ID: '7',
  GITHUB_SHA: 'a'.repeat(40),
  STG_CONSOLE_HEALTH_BYPASS: 'synthetic-console-bypass',
};
const consoleMarker = consolePreview + '/' + previewEnv.CONSOLE_BUILD_MARKER;
const portalMarker = portalPreview + '/' + previewEnv.PORTAL_BUILD_MARKER;
const providerCookie = {
  name: 'preview-fixture', value: 'synthetic-cookie', domain: '.' + new URL(consolePreview).hostname,
  path: '/', secure: true, httpOnly: true, expires: -1, sameSite: 'Lax',
};

function mockPreview({ protectedPreview = true, redirect = '/' + previewEnv.CONSOLE_BUILD_MARKER,
  sha = previewEnv.GITHUB_SHA, cookie = providerCookie } = {}) {
  const cookies = [];
  return {
    get: jest.fn(async (_url, options) => {
      if (options.headers['x-vercel-set-bypass-cookie']) {
        const headers = { location: redirect };
        if (cookie) headers['set-cookie'] = cookie.name + '=' + cookie.value + '; Domain=' + cookie.domain +
          '; Path=/; Secure; HttpOnly; SameSite=Lax';
        // Playwright stores the cookie from the response even with redirects disabled.
        if (cookie) cookies.push(cookie);
        return { status: () => 307, headers: () => headers };
      }
      return { status: () => (!protectedPreview || cookies.length) ? 200 : 401, text: async () => sha + '\n' };
    }),
    storageState: jest.fn(async () => ({ cookies })),
    dispose: jest.fn(async () => {}),
  };
}

test('exchanges the bypass header for a cookie and reads the same preview marker without the header', async () => {
  const { withVerifiedPreviews } = await import('../../../scripts/ci-hosted/stg-journeys.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'stg-preview-fixture-'));
  const output = join(directory, 'state.json');
  const consoleContext = mockPreview();
  const portalContext = mockPreview({ protectedPreview: false });
  const newContext = jest.fn().mockResolvedValueOnce(consoleContext).mockResolvedValueOnce(portalContext);
  const markerOptions = { maxRedirects: 0, timeout: 10_000, headers: { 'cache-control': 'no-store' } };

  try {
    await withVerifiedPreviews(previewEnv, previewOrigins, output, async markerRequest => {
      expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual({
        cookies: [{ ...providerCookie, domain: new URL(consolePreview).hostname }], origins: [],
      });
      await expect(markerRequest(new URL('https://other.example.invalid/marker'))).rejects.toThrow('preview marker origin');
      const marker = await markerRequest(new URL(consoleMarker));
      expect(await marker.text()).toBe(previewEnv.GITHUB_SHA + '\n');
    }, newContext);
    expect(consoleContext.get.mock.calls).toEqual([
      [consoleMarker, { ...markerOptions, headers: { ...markerOptions.headers,
        'x-vercel-protection-bypass': previewEnv.STG_CONSOLE_HEALTH_BYPASS, 'x-vercel-set-bypass-cookie': 'true' } }],
      [consoleMarker, markerOptions],
      [consoleMarker, markerOptions],
    ]);
    expect(portalContext.get.mock.calls).toEqual([[portalMarker, markerOptions]]);
    expect(consoleContext.dispose).toHaveBeenCalledTimes(1);
    expect(portalContext.dispose).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  [{ redirect: portalMarker }, 'preview protection redirect', 1],
  [{ cookie: null }, 'preview protection cookie binding', 1],
  [{ sha: 'b'.repeat(40) }, 'DEV build marker mismatch', 2],
])('rejects a failed preview binding before opening any journey (%j)', async (options, reason, requestCount) => {
  const { withVerifiedPreviews } = await import('../../../scripts/ci-hosted/stg-journeys.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'stg-preview-fixture-'));
  const output = join(directory, 'state.json');
  const context = mockPreview(options);
  const newContext = jest.fn().mockResolvedValue(context);
  const use = jest.fn();

  try {
    await expect(withVerifiedPreviews(previewEnv, previewOrigins, output, use, newContext)).rejects.toThrow(reason);
    expect(use).not.toHaveBeenCalled();
    expect(existsSync(output)).toBe(false);
    expect(newContext).toHaveBeenCalledTimes(1);
    expect(context.get).toHaveBeenCalledTimes(requestCount);
    for (const [url, request] of context.get.mock.calls) {
      expect(url).toBe(consoleMarker);
      expect(request.maxRedirects).toBe(0);
    }
    expect(context.get.mock.calls.slice(1).every(([, request]) =>
      !Object.hasOwn(request.headers, 'x-vercel-protection-bypass'))).toBe(true);
    expect(context.dispose).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
