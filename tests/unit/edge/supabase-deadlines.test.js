const { createClient } = require('@supabase/supabase-js');

const origin = 'https://project.example.test';
const url = origin + '/rest/v1/rpc/test';
const attempts = [{ label: 'user' }, { label: 'service' }];
let shared;
const originalFetch = global.fetch;

beforeAll(async () => {
  shared = await import('../../../supabase/functions/_shared/mod.mjs');
});

beforeEach(() => {
  jest.useFakeTimers();
  global.fetch = jest.fn();
});

afterEach(() => {
  global.fetch = originalFetch;
  jest.useRealTimers();
});

const rpc = (signal) => shared.invokeSupabaseRpcWithAuthFallback({
  url, authAttempts: attempts, timeoutMs: 100, fetchInit: { signal },
});

const client = () => createClient(origin, 'fixture-key', {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  db: { schema: 'api' },
  global: { fetch: shared.fetchSupabase, headers: { Authorization: 'Bearer fixture-user' } },
});

test.each([200, 401])('RPC HTTP %i headers do not end or restart the body deadline', async status => {
  const text = jest.fn(() => new Promise(() => {}));
  const headers = Promise.withResolvers();
  global.fetch.mockReturnValue(headers.promise);
  const pending = rpc();
  await jest.advanceTimersByTimeAsync(75);
  expect(text).not.toHaveBeenCalled();
  headers.resolve({ status, ok: status === 200, text });
  await jest.advanceTimersByTimeAsync(24);
  expect(text).toHaveBeenCalledTimes(1);
  const signal = global.fetch.mock.calls[0][1].signal;
  expect(signal.aborted).toBe(false);
  await jest.advanceTimersByTimeAsync(1);
  expect(signal.aborted).toBe(true);
  await expect(pending).resolves.toEqual({
    ok: false, attempted: attempts[0], response: null, timedOut: true, authRetry: false,
    body: { code: 'edge_rpc_timeout', message: 'RPC request timed out after 100ms' },
  });
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('caller cancellation during RPC body read propagates without retry or timeout reclassification', async () => {
  const caller = new AbortController();
  const reason = new Error('caller cancelled');
  global.fetch.mockResolvedValue({ text: () => new Promise(() => {}) });
  const cancelled = expect(rpc(caller.signal)).rejects.toBe(reason);
  await jest.advanceTimersByTimeAsync(0);
  caller.abort(reason);
  await jest.advanceTimersByTimeAsync(0);
  expect(jest.getTimerCount()).toBe(0);
  await cancelled;
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('ordinary RPC body failures retain their identity and release the timer', async () => {
  const failure = new TypeError('read failed');
  global.fetch.mockResolvedValue({ text: async () => { throw failure; } });
  await expect(rpc()).rejects.toBe(failure);
  expect(jest.getTimerCount()).toBe(0);
});

test.each([
  ['RPC', sdk => sdk.rpc('test'), 10000],
  ['REST', sdk => sdk.from('items').select(), 10000],
  ['Auth', sdk => sdk.auth.admin.listUsers(), 10000],
  ['Storage', sdk => sdk.storage.from('files').createSignedUrl('file', 30), 15000],
])('%s SDK calls stop a stalled fetch even when the transport ignores abort', async (_, call, budget) => {
  global.fetch.mockImplementation(() => new Promise(() => {}));
  const pending = Promise.resolve(call(client()));
  await jest.advanceTimersByTimeAsync(budget - 1);
  const signal = global.fetch.mock.calls[0][1].signal;
  expect(signal?.aborted).toBe(false);
  await jest.advanceTimersByTimeAsync(1);
  expect(signal.aborted).toBe(true);
  const result = await pending;
  expect(result.error.message).toContain('request timed out after ' + budget + 'ms');
  expect(result.error.message).not.toContain(origin);
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('SDK Storage streams the first chunk and cancels a stalled tail', async () => {
  const cancel = jest.fn();
  global.fetch.mockResolvedValue(new Response(new ReadableStream({
    start(controller) { controller.enqueue(Uint8Array.of(11)); },
    cancel,
  })));
  const { data } = await client().storage.from('files').download('file').asStream();
  const reader = data.getReader();
  await expect(reader.read()).resolves.toEqual({ done: false, value: Uint8Array.of(11) });
  const next = expect(reader.read()).rejects.toMatchObject({ code: 'edge_request_timeout' });
  await jest.advanceTimersByTimeAsync(15000);
  expect(cancel).toHaveBeenCalledTimes(1);
  await next;
});

test('a caller signal does not replace the SDK budget and earlier cancellation wins', async () => {
  global.fetch.mockImplementation(() => new Promise(() => {}));
  const caller = new AbortController();
  const pending = shared.fetchSupabase(new Request(url, { signal: caller.signal }));
  const reason = new Error('stopped');
  caller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  expect(global.fetch.mock.calls[0][1].signal.aborted).toBe(true);
  await expect(shared.fetchSupabase(url, { signal: caller.signal })).rejects.toBe(reason);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

test('healthy SDK RPC and Storage preserve schema, identity, and binary data', async () => {
  const sdk = client();
  global.fetch.mockResolvedValueOnce(Response.json([{ id: 7 }]))
    .mockResolvedValueOnce(new Response(Uint8Array.of(9, 8), { headers: { 'Content-Type': 'image/png' } }));
  await expect(sdk.rpc('test')).resolves.toMatchObject({ data: [{ id: 7 }], error: null, status: 200 });
  const { data, error } = await sdk.storage.from('files').download('file');
  expect(error).toBeNull();
  expect(data.type).toBe('image/png');
  expect(new Uint8Array(await data.arrayBuffer())).toEqual(Uint8Array.of(9, 8));
  expect(new Headers(global.fetch.mock.calls[0][1].headers).get('content-profile')).toBe('api');
  for (const [, init] of global.fetch.mock.calls) {
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-user');
    expect(new Headers(init.headers).get('apikey')).toBe('fixture-key');
    expect(init.signal?.aborted).toBe(false);
  }
  await jest.advanceTimersByTimeAsync(15000);
  expect(global.fetch.mock.calls.every(([, init]) => !init.signal.aborted)).toBe(true);
});

test('an SDK AbortSignal cannot disable the deadline during a stalled JSON body', async () => {
  const caller = new AbortController();
  const cancel = jest.fn();
  global.fetch.mockResolvedValue(new Response(new ReadableStream({ cancel })));
  const pending = Promise.resolve(client().from('items').select().abortSignal(caller.signal));
  await jest.advanceTimersByTimeAsync(10000);
  expect(cancel).toHaveBeenCalledTimes(1);
  const result = await pending;
  expect(result.error.message).toContain('request timed out after 10000ms');
  expect(caller.signal.aborted).toBe(false);
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('SDK caller cancellation after headers stops the body and releases the timer', async () => {
  const caller = new AbortController();
  const cancel = jest.fn();
  global.fetch.mockResolvedValue(new Response(new ReadableStream({ cancel })));
  const response = await shared.fetchSupabase(url, { signal: caller.signal });
  const reason = new Error('cancelled by caller');
  const read = expect(response.text()).rejects.toBe(reason);
  caller.abort(reason);
  await read;
  expect(cancel).toHaveBeenCalledWith(reason);
  await jest.advanceTimersByTimeAsync(0);
  expect(jest.getTimerCount()).toBe(0);
});

test.each([false, true])('the wake wrapper still sees the RPC URL, redirect=%s and reservation', async redirected => {
  const { createInlineWakeRpcFetch } = await import('../../../supabase/functions/_shared/inline-outbound-wake.mjs');
  const response = Response.json({ ok: true }, { headers: { 'x-masarx-inline-outbound-wake': '1' } });
  Object.defineProperties(response, { url: { value: url }, redirected: { value: redirected } });
  global.fetch.mockResolvedValueOnce(response).mockResolvedValueOnce(new Response(null, { status: 202 }));
  const fetchRpc = createInlineWakeRpcFetch(origin, 'fixture', shared.fetchSupabase);
  const result = await fetchRpc(url, { method: 'POST' });
  expect(await result.json()).toEqual({ ok: true });
  expect(global.fetch.mock.calls.map(([request]) => request)).toEqual(redirected ? [url] :
    [url, origin + '/functions/v1/outbound-wake?inline=1']);
});

test('rejects an overflowing timer before starting a request', async () => {
  await expect(shared.invokeSupabaseRpcWithAuthFallback({
    url, authAttempts: attempts, timeoutMs: 2 ** 31,
  })).rejects.toMatchObject({ code: 'edge_invalid_timeout' });
  expect(global.fetch).not.toHaveBeenCalled();
});
