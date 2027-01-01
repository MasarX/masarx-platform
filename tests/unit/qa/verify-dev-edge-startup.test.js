jest.mock('node:timers/promises', () => ({ setTimeout: jest.fn().mockResolvedValue(undefined) }));

const { setTimeout: delay } = require('node:timers/promises');
const { verifyStartup } = require('../../../scripts/qa/verify-dev-edge-startup.cjs');
const { functions } = require('../../../config/edge/functions.json');
const { functionsForDeploy } = require('../../../scripts/edge/functions-registry');

beforeEach(() => delay.mockClear());

const ref = 'a'.repeat(20);
const jwt = role => ['header', Buffer.from(JSON.stringify({ role, ref })).toString('base64url'), 'signature'].join('.');

test('checks every enabled DEV function with a read-only request and uses the anon JWT only where required', async () => {
  const probe = jest.fn(async () => new Response(null, { status: 404 }));
  const results = await verifyStartup(ref, jwt('anon'), probe);
  const enabled = functionsForDeploy(functions, 'dev');
  expect(results.map(result => result.name)).toEqual(enabled.map(entry => entry.name));
  expect(probe.mock.calls).toHaveLength(enabled.length);
  for (const [index, { name, auth_mode }] of enabled.entries()) {
    const [url, request] = probe.mock.calls[index];
    expect(url).toBe(`https://${ref}.supabase.co/functions/v1/${name}`);
    expect(request).toMatchObject({ method: 'OPTIONS', redirect: 'error' });
    expect(request.headers).toEqual(auth_mode === 'supabase_jwt' ? { authorization: `Bearer ${jwt('anon')}` } : {});
  }
  expect(results.every(result => !result.passed)).toBe(true);
});

test('includes the public healthz route in the read-only startup contract', async () => {
  const trace = '00000000-0000-4000-8000-000000000000';
  const probe = jest.fn(async url => url.endsWith('/healthz')
    ? new Response(null, { status: 200, headers: { 'x-deno-execution-id': trace } })
    : new Response(null, { status: 404 }));

  const results = await verifyStartup(ref, jwt('anon'), probe);

  expect(results.find(result => result.name === 'healthz')).toEqual({
    name: 'healthz', status: 200, tracePresent: true, passed: true,
  });
  const [, request] = probe.mock.calls.find(([url]) => url.endsWith('/healthz'));
  expect(request).toMatchObject({ method: 'OPTIONS', redirect: 'error' });
  expect(request.headers).toEqual({});
});

test.each([
  [204, true, false, true],
  [204, false, false, false],
  [204, true, true, false],
  [503, true, false, false],
])('checks the preflight response (status %i, trace %s, platform error %s) with result %s', async (status, tracePresent, platformError, passed) => {
  const probe = async () => new Response(null, {
    status,
    headers: {
      ...(tracePresent && { 'x-deno-execution-id': '00000000-0000-4000-8000-000000000000' }),
      ...(platformError && { 'sb-error-code': 'BOOT_ERROR' }),
    },
  });
  const results = await verifyStartup(ref, jwt('anon'), probe);
  expect(results.find(result => result.name === 'label-renderer')).toMatchObject({ status, tracePresent, passed });
});

test('rejects a privileged JWT before making any requests', async () => {
  const probe = jest.fn();
  await expect(verifyStartup(ref, jwt('service_role'), probe)).rejects.toThrow('A DEV legacy anon JWT is required');
  expect(probe).not.toHaveBeenCalled();
});

test('reports a persistently rejected request as unavailable after three attempts', async () => {
  const probe = jest.fn(async url => {
    if (url.endsWith('/label-renderer')) throw new TypeError('fetch failed');
    return new Response(null, { status: 404 });
  });
  const results = await verifyStartup(ref, jwt('anon'), probe);
  expect(results.find(result => result.name === 'label-renderer')).toEqual({
    name: 'label-renderer', status: 'unavailable', tracePresent: false, passed: false,
  });
  expect(probe.mock.calls.filter(([url]) => url.endsWith('/label-renderer'))).toHaveLength(3);
  expect(delay.mock.calls).toEqual([[250], [500]]);
});

test.each([502, 503, 504])('recovers from a rejected request and a transient HTTP %i', async status => {
  const labelProbe = jest.fn()
    .mockRejectedValueOnce(new TypeError('fetch failed'))
    .mockResolvedValueOnce(new Response(null, { status }))
    .mockResolvedValueOnce(new Response(null, {
      status: 204, headers: { 'x-deno-execution-id': '00000000-0000-4000-8000-000000000000' },
    }));
  const probe = async (url, request) => url.endsWith('/label-renderer')
    ? labelProbe(request)
    : new Response(null, { status: 404 });
  const results = await verifyStartup(ref, jwt('anon'), probe);
  expect(results.find(result => result.name === 'label-renderer')).toMatchObject({ status: 204, passed: true });
  const signals = labelProbe.mock.calls.map(([request]) => request.signal);
  expect(signals).toHaveLength(3);
  expect(signals.every(signal => signal instanceof AbortSignal)).toBe(true);
  expect(new Set(signals).size).toBe(3);
});

test('limits transient HTTP retries and stops on a marked platform error', async () => {
  const probe = jest.fn(async url => {
    if (url.endsWith('/label-renderer')) return new Response(null, { status: 503 });
    if (url.endsWith('/webhook-receiver')) {
      return new Response(null, { status: 503, headers: { 'sb-error-code': 'BOOT_ERROR' } });
    }
    return new Response(null, { status: 404 });
  });
  const results = await verifyStartup(ref, jwt('anon'), probe);
  for (const [name, attempts] of [['label-renderer', 3], ['webhook-receiver', 1]]) {
    expect(results.find(result => result.name === name)).toMatchObject({ status: 503, passed: false });
    expect(probe.mock.calls.filter(([url]) => url.endsWith('/' + name))).toHaveLength(attempts);
  }
});

test('rejects an enabled function without an expected preflight status before sending requests', async () => {
  const probe = jest.fn();
  functions.push({ name: 'missing-startup-status', enabled: true });
  try {
    await expect(verifyStartup(ref, jwt('anon'), probe))
      .rejects.toThrow('Define a read-only startup response for each enabled DEV function');
    expect(probe).not.toHaveBeenCalled();
  } finally {
    functions.pop();
  }
});
