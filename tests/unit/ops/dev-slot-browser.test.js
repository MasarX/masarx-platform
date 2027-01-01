const { randomBytes, randomUUID } = require('node:crypto');
const { accountKeys, formatUuid, journeyAccounts, sweepFixtureKeys } = require('../../../scripts/deploy/dev-journey-accounts.cjs');
const { dispatcher } = require('../../../config/dev/sweep-roles.json');

const roles = ['dispatcher', 'sender_user', 'sender_user_other', 'sender_user_empty'];
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = claims => [encode({ alg: 'HS256' }), encode(claims), randomBytes(32).toString('base64url')].join('.');
const release = 'a'.repeat(40);
const slotId = randomUUID();
const passwords = JSON.stringify(Object.fromEntries(accountKeys.map(key => [key, randomBytes(32).toString('base64url')])));
const accounts = journeyAccounts(slotId, passwords);
const { organizationId, clientId } = sweepFixtureKeys(slotId);
const hosts = Object.fromEntries(['portal', 'landing', 'kong', 'console-v2', 'console'].map(key => [key, key + '.example.test']));
const gateway = 'https://' + hosts.kong;
const key = token({ role: 'anon', exp: 4102444800 });
const profile = JSON.stringify({ hosts, anon_key: key });
const receipt = {
  organizationId, clientId, senderId: accounts.sender_user.scopeId,
  reference: accounts.sender_user.shipment.tracking_number,
};
let proveDevSlotBrowser;
let slotUserId;
let sha256;
let manifest;

function input() {
  const target = { release, slotId, environment: 'dev', synthetic: true, manifestDigest: sha256(manifest) };
  return { target, manifest, passwords, profile, receipt: { ...receipt } };
}

// Use the real form, scope, list and tracking helpers with only the browser boundary replaced.
function playwright() {
  return {
    chromium: {}, request: {},
    expect: actual => ({
      toBe: expected => expect(actual).toBe(expected),
      toHaveURL: url => expect(actual.url()).toBe(url),
      toHaveAttribute: () => {}, not: { toHaveAttribute: () => {} },
      toHaveText: text => expect(actual.textContent()).toBe(text),
      toBeVisible: () => expect(actual.visible).toBe(true),
      toHaveCount: count => expect(actual.count()).toBe(count),
    }),
  };
}

beforeAll(async () => {
  jest.doMock('@playwright/test', playwright);
  jest.unstable_mockModule('@playwright/test', playwright);
  ({ proveDevSlotBrowser } = await import('../../../scripts/deploy/dev-slot-browser.mjs'));
  ({ slotUserId } = await import('../../../scripts/deploy/dev-slot-journeys.mjs'));
  const { journeyFixture } = await import('../../../scripts/deploy/dev-sweep-users.mjs');
  receipt.phoneLast3 = journeyFixture(slotId).tracking.phoneLast3;
  const runtime = await import('../../../config/ops/images/dev-runtime/profile.mjs');
  sha256 = runtime.sha256;
  const { makeManifest } = await import('../../../config/ops/images/dev-runtime/manifest.mjs');
  manifest = JSON.stringify(makeManifest({
    env: {
      GITHUB_SHA: release, GITHUB_REPOSITORY: runtime.REPOSITORY, GITHUB_REF: 'refs/heads/main',
      GITHUB_REF_PROTECTED: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '2',
      GITHUB_WORKFLOW_REF: runtime.REPOSITORY + '/.github/workflows/main.yml@refs/heads/main',
    },
    digests: Object.fromEntries(runtime.PRODUCTS.map(product => [product, sha256(product)])),
    profile, edgeInventory: '[]',
  }), null, 2) + '\n';
});

afterEach(() => jest.restoreAllMocks());

function fixture(fault) {
  const grants = [];
  const handoffs = [];
  const preflights = [];
  const consoleOrigin = 'https://' + hosts['console-v2'];
  const portalOrigin = 'https://' + hosts.portal;
  const landingOrigin = 'https://' + hosts.landing;
  const cors = (origin, kind) => fault === kind + ' missing' ? {}
    : { 'access-control-allow-origin': fault === kind + ' denied' ? gateway : fault === 'wildcard' ? '*' : origin };
  const logouts = [];
  const markers = [];
  const contexts = [];
  const calls = [];
  const closed = jest.fn();
  const frame = {};
  let session;
  const network = jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
    const { hostname, pathname } = new URL(url);
    const service = hostname.split('.')[0];
    expect(options.redirect).toBe('manual');
    expect(options.signal).toBeInstanceOf(AbortSignal);
    if (pathname === '/__masarx_health') {
      markers.push(service);
      const stale = fault === 'initial' || (fault === 'final' && markers.length === 8);
      return Response.json({ commit: stale ? 'b'.repeat(40) : release, service: fault === 'service' ? 'other' : service },
        { headers: { 'cache-control': 'no-store' } });
    }
    if (service === 'console') {
      const destination = 'https://' + hosts['console-v2'] + (pathname === '/' ? '/' : '/console/resources/shipments');
      return new Response(null, { status: fault === 'status' ? 302 : 307,
        headers: { location: fault === 'redirect' && pathname !== '/' ? destination + '?next=other' : destination } });
    }
    expect(url.startsWith(gateway + '/')).toBe(true);
    if (options.method === 'OPTIONS') {
      const { origin, 'access-control-request-headers': names } = options.headers;
      preflights.push([origin, pathname, names]);
      expect(options.headers).toEqual({ origin, 'access-control-request-method': 'POST', 'access-control-request-headers': names });
      const kind = pathname.startsWith('/functions') ? 'tracking' : pathname.startsWith('/rest') ? 'rpc'
        : origin === portalOrigin ? 'portal' : 'auth';
      return new Response(null, { status: fault === kind + ' OPTIONS' ? 403 : fault === 'OPTIONS redirect' ? 307 : 204,
        headers: { ...cors(origin, kind + ' preflight'), 'access-control-allow-methods': fault === 'method' ? 'GET' : 'POST, OPTIONS',
          'access-control-allow-headers': fault === 'headers' ? 'apikey,content-type'
            : fault === 'no authorization' ? '*' : names.toUpperCase() } });
    }
    expect(options.headers.apikey).toBe(key);
    expect(options.headers.cookie).toBeUndefined();
    const tracking = pathname.startsWith('/functions/');
    if (tracking || (pathname.startsWith('/rest/') && options.headers.origin)) {
      expect(options.method).toBe('POST');
      expect(options.headers.authorization).toBe('Bearer ' + (tracking || fault === 'session' ? key : session.access_token));
      expect(options.body).toEqual(Buffer.from(JSON.stringify({ pathname })));
      const headers = { ...cors(options.headers.origin, tracking ? 'tracking' : 'rpc'), 'set-cookie': 'gateway=present' };
      return Response.json({ ok: true }, { headers, status: fault === 'forward' ? 307 : 200 });
    }
    if (pathname === '/auth/v1/token') {
      const role = roles[grants.length];
      const { email, password } = accounts[role];
      expect(JSON.parse(options.body)).toEqual({ email, password });
      const id = fault === 'user' || (fault === 'sender id' && role === 'sender_user_other')
        ? randomUUID() : slotUserId(slotId, role);
      session = {
        user: { email, id, role: 'authenticated', app_metadata: { dev_design_sweep: fault === 'role' ? 'other' : role } },
        access_token: token({ sub: fault === 'subject' ? randomUUID() : id, role: 'authenticated' }),
        refresh_token: randomBytes(20).toString('hex'),
      };
      grants.push(session.access_token);
      const origin = role === 'dispatcher' ? consoleOrigin : portalOrigin;
      return Response.json(session, { headers: { ...cors(origin, role === 'dispatcher' ? 'auth' : 'portal'), 'set-cookie': 'auth=present' } });
    }
    expect(options.headers.authorization).toBe('Bearer ' + session.access_token);
    if (pathname === '/auth/v1/logout') {
      expect(url).toBe(gateway + '/auth/v1/logout?scope=local');
      logouts.push(session.access_token);
      return new Response(null, { status: fault === 'logout' ? 503 : 204 });
    }
    expect(pathname).toBe('/rest/v1/rpc/user_capability_eval_v2');
    return Response.json({ ok: true, eval: { allowed: fault !== 'policy', scope_type: dispatcher.scope,
      scope_id: organizationId, role_keys: ['dispatcher'], granted_capabilities: dispatcher.required } });
  });

  async function routed(handle, req) {
    const pathname = new URL(req.url()).pathname;
    const fulfill = jest.fn();
    await handle({ request: () => ({ ...req, postDataBuffer: () => Buffer.from(JSON.stringify({ pathname })) }),
      abort: jest.fn(async () => {}), fulfill });
    expect(fulfill).toHaveBeenCalledWith({
      status: 200, body: Buffer.from('{"ok":true}'),
      headers: { 'content-type': 'application/json', 'access-control-allow-origin': fault === 'wildcard' ? '*' : req.headers().origin },
    });
  }

  function newContext(options) {
    expect(options).toEqual({ acceptDownloads: false, serviceWorkers: 'block' });
    const role = roles[contexts.length];
    const account = accounts[role];
    const consoleApp = role === 'dispatcher';
    const references = consoleApp ? [accounts.sender_user, accounts.sender_user_other] : account.shipment ? [account] : [];
    const rendered = references.map(item => item.shipment.tracking_number);
    const waiters = [];
    let currentUrl;
    let route;
    const fields = {};
    const origin = consoleApp ? consoleOrigin : portalOrigin;
    const headers = () => ({ origin, apikey: key, 'content-type': 'application/json', 'content-profile': 'api',
      authorization: 'Bearer ' + (fault === 'session' ? key : session.access_token) });
    async function emit(name, payload, resource) {
      const result = {
        url: () => gateway + '/rest/v1/rpc/' + name,
        request: () => ({ url: result.url, isNavigationRequest: () => false, method: () => 'POST',
          frame: () => frame, headers, allHeaders: headers, postDataJSON: () => ({ p_resource: resource }) }),
        ok: () => true, json: () => payload,
      };
      await routed(route, result.request());
      const waiter = waiters.find(entry => entry.match(result));
      if (!waiter) throw new Error('RPC did not match');
      waiter.resolve(result);
      calls.push(name);
    }
    function list() {
      const items = references.map(({ shipment, scopeId }) => ({
        id: formatUuid(shipment.tracking_number.toLowerCase()),
        tracking_number: shipment.tracking_number, sender_id: scopeId, client_id: clientId, organization_id: organizationId,
      }));
      if (fault === 'wrong client') items[0].client_id = randomUUID();
      if (fault === 'duplicate') items[1] = items[0];
      if (fault === 'nonempty' && role === 'sender_user_empty') items.push({});
      if (fault === 'sibling' && role === 'sender_user_other') items[0].sender_id = receipt.senderId;
      const resource = consoleApp ? 'shipments' : 'shipment_directory';
      return emit('ui_list_resource_v1', { resource, offset: 0, total: items.length, has_more: false, items }, resource);
    }
    async function click() {
      expect(fields.email).toBe(account.email);
      expect(fields.password).not.toBe(account.password);
      const url = (fault === 'origin' ? 'https://other.example.test' : gateway) + '/auth/v1/token?grant_type=password';
      const req = { method: () => 'POST', url: () => url, frame: () => frame, isNavigationRequest: () => false,
        postDataJSON: () => fields, headers: () => ({ origin: fault === 'foreign origin' ? landingOrigin : origin,
          ...(fault === 'auth cookie' && { cookie: 'ambient=present' }),
          apikey: key, authorization: 'Bearer ' + key, 'content-type': 'application/json;charset=UTF-8',
          'x-client-info': 'fixture', 'x-supabase-api-version': 'fixture', 'sec-fetch-mode': 'cors', accept: '*/*' }) };
      let handedOff = false;
      const attempt = { request: () => req, abort: jest.fn(async () => {}), fulfill: ({ status, body, headers }) => {
        handoffs.push(role);
        expect(status).toBe(200);
        expect(headers['set-cookie']).toBeUndefined();
        expect(headers['access-control-allow-origin']).toBe(fault === 'wildcard' ? '*' : origin);
        handedOff = body === JSON.stringify(session);
      } };
      const pending = route(attempt);
      if (fault === 'late grant') throw new Error(passwords);
      await pending;
      if (!handedOff) throw new Error(passwords);
      if (fault === 'repeat') await route(attempt);
      if (consoleApp) {
        await emit('ui_me_v1', { user: { ...session.user, user_type: role }, org: { id: fault === 'org' ? randomUUID() : organizationId },
          access_scope: { scope_type: 'tenant', scope_id: null }, support_session: null });
        await list();
      }
    }
    const locator = selector => ({
      visible: true, locator, and() { return this; }, or() { return this; }, first() { return this; },
      getByTestId: locator, isVisible: () => false, waitFor: () => {},
      count: () => selector.includes('tbody') ? rendered.length : 0,
      click: selector === 'button' || selector.startsWith('button[') ? click : () => {},
      fill: value => { fields[selector.toLowerCase()] = value; },
      evaluate: (_, values) => Object.assign(fields, values),
      textContent: () => selector.endsWith('scopeType') ? 'sender' : fault === 'scope' ? randomUUID() : account.scopeId,
      getByText: text => ({
        visible: rendered.includes(text) || (!rendered.length && text === 'No shipments yet.'),
        count: () => rendered.includes(text) || fault === 'leak' ? 1 : 0,
        waitFor: () => expect(rendered).toContain(text),
      }),
    });
    const page = {
      setDefaultTimeout: jest.fn(), locator, getByTestId: locator, getByRole: locator, getByLabel: locator, keyboard: { press: () => {} },
      mainFrame: () => frame, context: () => context, url: () => currentUrl,
      goto: async url => { currentUrl = url; if (url.endsWith('/resources/shipments')) await list(); },
      waitForURL: url => expect(currentUrl).toBe(url),
      waitForResponse: match => new Promise(resolve => waiters.push({ match, resolve })),
    };
    const context = {
      newPage: () => page, routeWebSocket: jest.fn(), route: (_, handler) => { route = handler; },
      cookies: () => [{ name: 'session', value: JSON.stringify(session) }],
      close: jest.fn(async () => { if (fault === 'close') throw new Error(passwords); }),
    };
    contexts.push(context);
    return context;
  }
  const tracking = [];
  const page = {
    route: jest.fn(), goto: async () => ({ ok: () => true }), url: () => 'https://' + hosts.landing + '/track/',
    locator: () => ({ locator: () => ({ fill: value => tracking.push(value), click: jest.fn() }) }),
    waitForFunction: jest.fn(async () => { if (fault === 'challenge') throw new Error(passwords); }),
    waitForResponse: async match => {
      const result = { url: () => gateway + '/functions/v1/public-shipment-tracking/' + (tracking.length === 1 ? 'lookup' : 'verify'),
        request: () => ({ url: result.url, method: () => 'POST', headers: () => ({ origin: landingOrigin,
          'content-type': 'application/json', apikey: key, authorization: 'Bearer ' + key }) }),
        ok: () => true, json: () => ({ ok: true }) };
      await routed(page.route.mock.calls[0][1], result.request());
      expect(match(result)).toBe(true);
      return result;
    },
  };
  const launch = jest.fn(async () => ({ newContext, newPage: () => page, close: closed }));
  return { network, markers, grants, handoffs, preflights, logouts, launch, tracking, contexts, closed, calls };
}

test('binds both marker passes, four distinct sessions, exact authenticated rows and real tracking steps', async () => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const run = fixture();
  await proveDevSlotBrowser(input(), run.launch);
  expect(log).not.toHaveBeenCalled();
  expect(run.markers).toEqual([...Array(2)].flatMap(() => ['console', 'console-v2', 'portal', 'landing']));
  expect(run.launch.mock.calls).toEqual([[{ env: {} }], [{ env: {} }]]);
  expect(new Set(run.grants).size).toBe(4);
  expect(run.handoffs).toEqual(roles);
  const auth = ['/auth/v1/token', 'apikey,authorization,content-type,x-client-info,x-supabase-api-version'];
  const rpc = name => ['/rest/v1/rpc/' + name, 'apikey,authorization,content-profile,content-type'];
  expect(run.preflights).toEqual([
    ...[auth, rpc('ui_me_v1'), rpc('ui_list_resource_v1')].map(row => ['https://' + hosts['console-v2'], ...row]),
    ...Array(3).fill([auth, rpc('ui_list_resource_v1')]).flat().map(row => ['https://' + hosts.portal, ...row]),
    ...['lookup', 'verify'].map(action => ['https://' + hosts.landing,
      '/functions/v1/public-shipment-tracking/' + action, 'apikey,authorization,content-type']),
  ]);
  const requests = run.network.mock.calls.filter(([url, options]) => url.includes('/token?') && options.method === 'POST');
  expect(requests.map(([, options]) => options.headers.origin)).toEqual(roles.map(role =>
    'https://' + (role === 'dispatcher' ? hosts['console-v2'] : hosts.portal)));
  expect(run.logouts).toEqual(run.grants);
  expect(run.calls).toEqual(['ui_me_v1', ...Array(4).fill('ui_list_resource_v1')]);
  expect(run.tracking).toEqual([receipt.reference, receipt.phoneLast3]);
  expect(run.closed).toHaveBeenCalledTimes(2);
  for (const context of run.contexts) expect(context.close).toHaveBeenCalledTimes(1);
});

test('preserves gateway wildcard origins on requests without ambient credentials', async () => {
  const run = fixture('wildcard');
  await proveDevSlotBrowser(input(), run.launch);
  expect(run.handoffs).toEqual(roles);
  expect(run.logouts).toEqual(run.grants);
});

test.each([
  ['environment', arg => { arg.target.environment = 'other'; }],
  ['synthetic', arg => { arg.target.synthetic = false; }],
  ['release', arg => { arg.target.release = 'b'.repeat(40); }],
  ['manifest', arg => { arg.manifest += ' '; }],
  ['profile', arg => { arg.profile = profile.replace(hosts.kong, 'other.example.test'); }],
  ['slot', arg => { arg.target.slotId = randomUUID(); }],
  ['phone', arg => { arg.receipt.phoneLast3 = receipt.phoneLast3 === '100' ? '101' : '100'; }],
  ['client', arg => { arg.receipt.clientId = randomUUID(); }],
  ['sender', arg => { arg.receipt.senderId = randomUUID(); }],
  ['shipment', arg => { arg.receipt.reference = 'F'.repeat(32); }],
  ['credentials', arg => { arg.passwords = '{}'; }],
])('refuses an unbound %s before any request', async (_, mutate) => {
  const run = fixture();
  const args = input();
  mutate(args);
  await expect(proveDevSlotBrowser(args, run.launch)).rejects.toThrow('failed at configuration');
  expect(run.network).not.toHaveBeenCalled();
  expect(run.launch).not.toHaveBeenCalled();
});

test.each([
  ...['initial', 'service', 'status', 'redirect'].map(fault => [fault, 'initial frontend verification', 0]),
  ['origin', 'dispatcher', 0],
  ...['auth OPTIONS', 'OPTIONS redirect', 'auth preflight missing', 'auth preflight denied', 'method', 'headers',
    'foreign origin', 'no authorization', 'auth cookie']
    .map(fault => [fault, 'dispatcher', 0]),
  ...['user', 'subject', 'auth missing', 'auth denied', 'rpc OPTIONS', 'rpc missing', 'rpc denied']
    .map(fault => [fault, 'dispatcher', 1]),
  ['portal OPTIONS', 'sender_user', 1], ['portal denied', 'sender_user', 2], ['sender id', 'sender_user_other', 3],
  ...['tracking OPTIONS', 'tracking preflight denied', 'tracking missing', 'tracking denied']
    .map(fault => [fault, 'tracking', 4]),
  ...['org', 'session', 'role', 'policy', 'repeat', 'forward', 'late grant', 'wrong client', 'duplicate', 'close', 'logout']
    .map(fault => [fault, 'dispatcher', 1]),
  ['scope', 'sender_user', 2], ['leak', 'sender_user', 2], ['sibling', 'sender_user_other', 3],
  ['nonempty', 'sender_user_empty', 4], ['challenge', 'tracking', 4], ['final', 'final frontend verification', 4],
])('fails closed on %s with a safe stage and session cleanup', async (fault, stage, count) => {
  const run = fixture(fault);
  await expect(proveDevSlotBrowser(input(), run.launch)).rejects.toEqual(new Error('Synthetic DEV browser proof failed at ' + stage));
  expect(run.grants).toHaveLength(count);
  if (['user', 'subject', 'sender id', 'auth missing', 'auth denied', 'portal denied'].includes(fault)) {
    expect(run.handoffs).toEqual(roles.slice(0, count - 1));
  }
  expect(run.logouts).toEqual(run.grants);
  expect(run.closed).toHaveBeenCalledTimes(stage === 'initial frontend verification' ? 0 : count < 4 || stage === 'sender_user_empty' ? 1 : 2);
  for (const context of run.contexts) expect(context.close).toHaveBeenCalledTimes(1);
});
