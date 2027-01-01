const { createHash, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');
const yaml = require('yaml');

const source = readFileSync(resolve(__dirname, '../../../supabase/functions/api-caller/index.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const supabaseImport = ts.preProcessFile(source, true).importedFiles
  .find(({ fileName }) => fileName.startsWith('npm:@supabase/supabase-js@')).fileName;
const fixtureHost = name => [name, 'example', 'test'].join('.');
const httpsPrefix = ['https:', '', ''].join('/');
const providerHost = fixtureHost('provider');
const target = `${httpsPrefix}${providerHost}/call`;
const proxyUrl = `${httpsPrefix}${fixtureHost('proxy')}`;
const publicIpv4 = [8, 8, 8, 8].join('.');
const loopbackIpv4 = [127, 0, 0, 1].join('.');
const jobId = randomUUID();
const leaseToken = randomUUID();
let modules;

beforeAll(async () => {
  modules = {
    './_shared/inline-outbound-wake.mjs': await import('../../../supabase/functions/_shared/inline-outbound-wake.mjs'),
    './_shared/mod.mjs': await import('../../../supabase/functions/_shared/mod.mjs'),
    './egress.mjs': await import('../../../supabase/functions/api-caller/egress.mjs'),
    './invocation.mjs': await import('../../../supabase/functions/api-caller/invocation.mjs'),
    './proxy.mjs': await import('../../../supabase/functions/api-caller/proxy.mjs'),
    './renderer-auth.mjs': {},
    './auth.mjs': {
      authorizeEdgeRequest: async () => ({ ok: true }),
      authorizeApiCallerOperation: () => ({ ok: true }),
    },
  };
});

afterEach(() => jest.restoreAllMocks());

function loadWorker({
  env = {}, answers = { A: [publicIpv4], AAAA: [] }, spec = {}, policy = {}, reply, callMs = 0, rpcErrors = {}, withContext = false,
} = {}) {
  let now = 0;
  const rpcNames = [];
  const rpcArgs = {};
  const config = {
    EDGE_SUPABASE_URL: `${httpsPrefix}${fixtureHost('database')}`,
    EDGE_SUPABASE_ANON_KEY: ['anon', 'fixture'].join('-'),
    API_CALLER_DB_JWT: Array(3).fill('fixture').join('.'),
    ...env,
  };
  const rpc = async (name, args) => {
    rpcNames.push(name);
    rpcArgs[name] = args;
    return rpcErrors[name] ? { error: { message: rpcErrors[name] } } : rpcResults[name] ?? {};
  };
  const rpcResults = {
    claim_edge_job_by_id_v1: { data: [{ job_id: jobId, lease_token: leaseToken }] },
    get_claimed_edge_job_call_spec_v1: { data: { url: target, method: 'GET', ...spec } },
    resolve_effective_outbound_egress_policy_v1: { data: { enforce: true, policy } },
  };
  const deps = {
    ...modules,
    [supabaseImport]: { createClient: () => ({ rpc }) },
    './_shared/mod.mjs': {
      ...modules['./_shared/mod.mjs'],
      readEnv: key => config[key]?.trim() ?? '',
      withEdgeResponseContext: withContext ? modules['./_shared/mod.mjs'].withEdgeResponseContext : handler => handler,
    },
  };
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    now += callMs;
    return reply ?? new Response('ok');
  });
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const resolveDns = jest.fn(async (_host, type) => {
    const answer = answers[type];
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const client = {};
  const createHttpClient = jest.fn(() => client);
  const exports = {};
  let handler;
  runInNewContext(outputText, {
    exports, require: name => deps[name], Error, URL, Headers, Response, TextEncoder, fetch,
    Date: { now: () => now },
    Deno: { env: { get: key => config[key] }, resolveDns, createHttpClient, serve: fn => { handler = fn; } },
  });
  const invoke = async ({ headers = {}, payload = {} } = {}) => {
    const response = await handler(new Request(`${httpsPrefix}${fixtureHost('worker')}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ job_id: jobId, ...payload }),
    }));
    return { status: response.status, data: await response.json() };
  };
  return { invoke, fetch, warn, resolveDns, createHttpClient, client, rpcNames, rpcArgs };
}

const dev = { EDGE_ENVIRONMENT: 'dev' };
const bypassLog = 'egress_proxy_bypassed_dev';

test.each([
  ['STG', 'stg'],
  ['PROD', 'prod'],
  ['unset', undefined],
  ['unrecognized', 'unknown'],
  ['whitespace-padded DEV', ' dev '],
])('requires the proxy for environment case %s', async (_label, environment) => {
  const worker = loadWorker({ env: { EDGE_ENVIRONMENT: environment } });
  const { status, data } = await worker.invoke();
  expect(status).toBe(502);
  expect(data.result.error).toContain('guarded proxy transport is unavailable');
  expect(worker.resolveDns).not.toHaveBeenCalled();
  expect(worker.fetch).not.toHaveBeenCalled();
  expect(worker.warn).not.toHaveBeenCalled();
});

test('uses the configured proxy in DEV', async () => {
  const worker = loadWorker({ env: { ...dev, API_CALLER_GUARDED_EGRESS_PROXY_URL: proxyUrl } });
  expect((await worker.invoke()).status).toBe(200);
  expect(worker.createHttpClient).toHaveBeenCalledWith({ proxy: { url: proxyUrl } });
  expect(worker.fetch).toHaveBeenCalledWith(target, expect.objectContaining({ client: worker.client, redirect: 'manual' }));
  expect(worker.warn).not.toHaveBeenCalled();
});

test.each([
  ['empty proxy URL', { API_CALLER_GUARDED_EGRESS_PROXY_URL: '' }],
  ['username only', { API_CALLER_GUARDED_EGRESS_PROXY_USERNAME: ['fixture', 'user'].join('-') }],
])('requires a working proxy when any proxy setting is present (%s)', async (_label, settings) => {
  const worker = loadWorker({ env: { ...dev, ...settings } });
  expect((await worker.invoke()).status).toBe(502);
  expect(worker.fetch).not.toHaveBeenCalled();
  expect(worker.warn).not.toHaveBeenCalled();
});

test('checks both DNS families and logs one fixed code before direct dispatch in DEV', async () => {
  const noRecord = Object.assign(new Error('no AAAA record'), { name: 'NotFound' });
  const worker = loadWorker({ env: dev, answers: { A: [publicIpv4], AAAA: noRecord }, withContext: true });
  const requestId = randomUUID();
  const traceId = randomUUID().replaceAll('-', '');
  const headers = { 'x-correlation-id': requestId, traceparent: `00-${traceId}-0123456789abcdef-01` };
  expect((await worker.invoke({ headers })).status).toBe(200);
  expect(worker.resolveDns.mock.calls.map(([host, type]) => [host, type]))
    .toEqual([[providerHost, 'A'], [providerHost, 'AAAA']]);
  expect(worker.fetch).toHaveBeenCalledWith(target, expect.objectContaining({ redirect: 'manual' }));
  expect(worker.createHttpClient).not.toHaveBeenCalled();
  expect(worker.warn.mock.calls).toHaveLength(1);
  expect(JSON.parse(worker.warn.mock.calls[0][0])).toMatchObject({
    event: 'api_caller.egress_proxy_bypassed_dev',
    code: bypassLog,
    service: 'api-caller',
    request_id: requestId,
    correlation_id: requestId,
    trace_id: traceId,
    span_id: expect.stringMatching(/^[a-f0-9]{16}$/),
  });
  expect(worker.warn.mock.invocationCallOrder[0]).toBeLessThan(worker.fetch.mock.invocationCallOrder[0]);
});

test.each([
  ['IPv4 private 10/8', [10, 1, 2, 3].join('.')],
  ['IPv4 private /12', [172, 16, 1, 2].join('.')],
  ['IPv4 private /16', [192, 168, 1, 2].join('.')],
  ['IPv4 loopback', loopbackIpv4],
  ['IPv4 link-local', [169, 254, 10, 1].join('.')],
  ['IPv4 metadata', [169, 254, 169, 254].join('.')],
  ['IPv4 shared address space', [100, 64, 0, 1].join('.')],
  ['IPv4 unspecified', [0, 0, 0, 0].join('.')],
  ['IPv4 multicast', [224, 0, 0, 1].join('.')],
  ['IPv6 unique-local', ['fc00', '', '1'].join(':')],
  ['IPv6 metadata', ['fd00', 'ec2', '', '254'].join(':')],
  ['IPv6 link-local', ['fe80', '', '1'].join(':')],
  ['IPv6 loopback', ['', '', '1'].join(':')],
  ['IPv6 unspecified', ['', '', ''].join(':')],
  ['IPv6 multicast', ['ff02', '', '1'].join(':')],
  ['IPv4-mapped loopback', ['', '', 'ffff', loopbackIpv4].join(':')],
  ['IPv4-mapped public address', ['', '', 'ffff', publicIpv4].join(':')],
])('refuses a DNS answer containing %s in DEV', async (_label, address) => {
  const answers = address.includes(':') ? { A: [], AAAA: [address] } : { A: [address], AAAA: [] };
  const worker = loadWorker({ env: dev, answers });
  const { status, data } = await worker.invoke();
  expect(status).toBe(502);
  expect(data.result.error).toContain('non-public address');
  expect(worker.fetch).not.toHaveBeenCalled();
  expect(worker.warn).not.toHaveBeenCalled();
});

test.each([
  ['public IPv4 and unique-local IPv6', { A: [publicIpv4], AAAA: [['fd00', '', '1'].join(':')] }, 'non-public address'],
  ['AAAA lookup error', { A: [publicIpv4], AAAA: new Error('DNS failure') }, 'AAAA DNS lookup failed'],
  ['no address records', { A: [], AAAA: [] }, 'DNS produced no addresses'],
])('refuses DEV DNS answers that fail validation (%s)', async (_label, answers, message) => {
  const worker = loadWorker({ env: dev, answers });
  const { status, data } = await worker.invoke();
  expect(status).toBe(502);
  expect(data.result.error).toContain(message);
  expect(worker.fetch).not.toHaveBeenCalled();
  expect(worker.warn).not.toHaveBeenCalled();
});

test('honors the existing approved HTTP hostname rule in DEV', async () => {
  const url = target.replace('https:', 'http:');
  const unapproved = loadWorker({ env: dev, spec: { url } });
  expect((await unapproved.invoke()).data.result.error).toContain('only https');
  expect(unapproved.fetch).not.toHaveBeenCalled();

  const approved = loadWorker({ env: dev, spec: { url, http_allowed_host: new URL(url).hostname } });
  expect((await approved.invoke()).status).toBe(200);
  expect(approved.fetch).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: 'manual' }));
});

test('never follows redirects during the DEV bypass even when the job policy allows redirects', async () => {
  const worker = loadWorker({
    env: dev,
    policy: { follow_redirects: true },
    reply: new Response(null, { status: 302, headers: { location: `${httpsPrefix}${fixtureHost('other')}/` } }),
  });
  expect((await worker.invoke()).data.result.status).toBe(302);
  expect(worker.fetch).toHaveBeenCalledTimes(1);
  expect(worker.warn.mock.calls).toHaveLength(1);
  expect(JSON.parse(worker.warn.mock.calls[0][0])).toMatchObject({
    event: 'api_caller.egress_proxy_bypassed_dev',
    code: bypassLog,
    service: 'api-caller',
  });
});

test('ignores environment claims in request headers and server-resolved job fields', async () => {
  const worker = loadWorker({ spec: { EDGE_ENVIRONMENT: 'dev', environment: 'dev' } });
  const { status, data } = await worker.invoke({ headers: { 'edge-environment': 'dev', 'x-edge-environment': 'dev' } });
  expect(status).toBe(502);
  expect(data.result.error).toContain('guarded proxy transport is unavailable');
  expect(worker.fetch).not.toHaveBeenCalled();
  expect(worker.warn).not.toHaveBeenCalled();

  const invalid = await worker.invoke({ payload: { EDGE_ENVIRONMENT: 'dev' } });
  expect(invalid.status).toBe(422);
});

test('DEV deploy writes the environment marker and verifies its digest before uploading functions', () => {
  const deployPath = resolve(__dirname, '../../../.github/workflows/main.yml');
  const workflow = yaml.parse(readFileSync(deployPath, 'utf8'));
  const { run } = workflow.jobs.database.steps.find(step => step.id === 'deploy');
  const write = 'if [[ "$DEPLOY_ENV" == dev ]]; then\n  printf \'EDGE_ENVIRONMENT=%s\\n\' "$DEPLOY_ENV" >> "$secret_file"\nfi';
  expect(run).toContain(write);
  expect(run.indexOf(write)).toBeLessThan(run.indexOf('secrets set'));
  const verifier = [...run.matchAll(/secrets list[^\n]+\|\n\s+node -e '([\s\S]+?)' 2>\/dev\/null/g)].at(-1);
  expect(verifier.index).toBeLessThan(run.indexOf('functions deploy'));
  const digest = value => createHash('sha256').update(value).digest('hex');
  const credentials = ['LABEL_RENDERER_SIGNING_KEY', 'LABEL_RENDERER_GATEWAY_JWT', 'EDGE_INTERNAL_CALLER_ROLES'];
  const local = [...credentials.map(name => `${name}=fixture`), 'EDGE_ENVIRONMENT=dev'].join('\n');
  const listed = credentials.map(name => ({ name, value: digest('fixture') }));
  const verify = (environment, marker) => {
    const entries = marker === undefined ? listed : [...listed, { name: 'EDGE_ENVIRONMENT', value: digest(marker) }];
    const dependencies = name => name === 'node:fs'
      ? { readFileSync: file => file === 0 ? JSON.stringify(entries) : local }
      : { createHash };
    const runtime = { env: { DEPLOY_ENV: environment, EDGE_SECRET_FILE: 'fixture.env' }, exit: () => { throw new Error('digest mismatch'); } };
    new Function('require', 'process', verifier[1])(dependencies, runtime);
  };
  expect(() => verify('dev', 'dev')).not.toThrow();
  expect(() => verify('dev', 'stg')).toThrow('digest mismatch');
  expect(() => verify('dev')).toThrow('digest mismatch');
});

test.each(['stg', 'prod'])('%s refuses direct transport even for an exactly allowlisted public IP', async (environment) => {
  const worker = loadWorker({
    env: { EDGE_ENVIRONMENT: environment },
    spec: { url: `${httpsPrefix}${publicIpv4}/call` },
    policy: { transport_mode: 'direct_trusted_host', domain_allowlist: [publicIpv4] },
  });
  const { status, data } = await worker.invoke();
  expect(status).toBe(502);
  expect(data.result.error).toContain('staging and production require guarded proxy transport');
  expect(worker.resolveDns).not.toHaveBeenCalled();
  expect(worker.fetch).not.toHaveBeenCalled();
});

test.each(['stg', 'dev', undefined])('staging only accepts its own Edge environment marker digest (%s)', marker => {
  const deployPath = resolve(__dirname, '../../../.github/workflows/main.yml');
  const workflow = yaml.parse(readFileSync(deployPath, 'utf8'));
  const { run } = workflow.jobs.database.steps.find(step => step.id === 'deploy');
  const mint = run.match(/node <<'NODE'\n([\s\S]+?)\nNODE/);
  const writeFileSync = jest.fn();
  const deps = name => name === 'node:fs'
    ? { writeFileSync }
    : { buildEdgeDbJwtBundle: () => ({
      marketing_db_jwt: ['fixture', Buffer.from(JSON.stringify({ role: 'edge_marketing_role' })).toString('base64url'),
        'fixture'].join('.'),
    }) };
  const runtime = { env: { DEPLOY_ENV: 'stg', EDGE_SECRET_FILE: 'fixture.env' }, exit: jest.fn() };
  new Function('require', 'process', 'console', mint[1])(deps, runtime, { log: jest.fn() });
  expect(runtime.exit).not.toHaveBeenCalled();
  const local = writeFileSync.mock.calls[0][1];
  expect(local).toMatch(/^EDGE_ENVIRONMENT=stg$/m);

  const readBack = run.match(/secrets list[^\n]+\|\n\s+node -e '([\s\S]+?)' 2>\/dev\/null/);
  const recorded = [['MARKETING_DB_JWT', local.match(/^MARKETING_DB_JWT=(.+)$/m)[1]]];
  if (marker !== undefined) recorded.push(['EDGE_ENVIRONMENT', marker]);
  const listed = recorded.map(([name, value]) => ({ name, value: createHash('sha256').update(value).digest('hex') }));
  const verifyDeps = name => name === 'node:fs'
    ? { readFileSync: file => file === 0 ? JSON.stringify(listed) : local }
    : { createHash };
  expect(run.indexOf('secrets set')).toBeLessThan(readBack.index);
  expect(readBack.index).toBeLessThan(run.indexOf('functions deploy'));
  new Function('require', 'process', readBack[1])(verifyDeps, runtime);
  expect(runtime.exit.mock.calls).toEqual(marker === 'stg' ? [] : [[1]]);
});

describe('database round trips per single-job call', () => {
  const renew = 'renew_claimed_edge_job_lease_v1';
  const beforeSend = [
    'claim_edge_job_by_id_v1', 'get_claimed_edge_job_call_spec_v1',
    'resolve_effective_outbound_egress_policy_v1', renew,
  ];

  test.each([
    ['a quick call', 59_999, 5, []],
    ['a slow call', 60_000, 6, [renew]],
  ])('%s renews the lease again only when it is no longer fresh', async (_label, callMs, count, renewals) => {
    const worker = loadWorker({ env: dev, callMs });
    expect((await worker.invoke()).status).toBe(200);
    expect(worker.rpcNames).toEqual([...beforeSend, ...renewals, 'mark_claimed_edge_job_success_v1']);
    expect(worker.rpcNames).toHaveLength(count);
  });

  test('a failed policy read still renews before recording the failure', async () => {
    const worker = loadWorker({
      env: dev, rpcErrors: { resolve_effective_outbound_egress_policy_v1: 'unavailable' },
    });
    expect((await worker.invoke()).status).toBe(502);
    expect(worker.fetch).not.toHaveBeenCalled();
    expect(worker.rpcNames).toEqual([...beforeSend, 'mark_claimed_edge_job_failure_v1']);
  });

  test('a lost lease before sending never reaches the provider or a finalizer', async () => {
    const worker = loadWorker({ env: dev, rpcErrors: { [renew]: 'active lease not found' } });
    expect((await worker.invoke()).status).toBe(500);
    expect(worker.fetch).not.toHaveBeenCalled();
    expect(worker.rpcNames).toEqual([...beforeSend, renew]);
  });

  test('a lease lost during a quick call is still refused by the finalizer', async () => {
    const worker = loadWorker({
      env: dev, rpcErrors: { mark_claimed_edge_job_success_v1: 'active lease not found' },
    });
    const { status, data } = await worker.invoke();
    expect(status).toBe(500);
    expect(data.error).toBe('internal_error');
    expect(worker.rpcNames.at(-1)).toBe('mark_claimed_edge_job_success_v1');
  });
});

describe('what the database learns about a request without an answer', () => {
  test('a bounded egress timeout keeps the same public reason in the 502 and job failure', async () => {
    const worker = loadWorker({ env: dev, withContext: true });
    const error = 'Egress deadline exceeded';
    jest.useFakeTimers();
    try {
      worker.fetch.mockImplementationOnce(async (_url, { signal }) => {
        jest.advanceTimersByTime(1000);
        signal.throwIfAborted();
      });
      const result = await worker.invoke({ payload: { timeout_seconds: 1 } });
      expect(result).toMatchObject({
        status: 502, data: {
          success: false, error: { code: 'http_502' }, result: { status: 0, completed: false, error },
        },
      });
      expect(worker.rpcArgs.mark_claimed_edge_job_failure_v1).toMatchObject({ p_status_code: 0, p_error: error });
    } finally {
      jest.useRealTimers();
    }
  });

  test.each([
    'Egress deadline exceeded', 'Egress deadline exceeded: detail', 'Egress policy violation: detail',
    'Guarded egress proxy request failed', 'Guarded egress proxy request failed: detail',
  ])(
    'a transport exception cannot supply the public failure reason (%s)', async message => {
      const worker = loadWorker({ env: dev, withContext: true });
      worker.fetch.mockRejectedValueOnce(new Error(message));
      const result = await worker.invoke();
      expect(result).toMatchObject({ status: 502, data: { result: { error: 'upstream_request_failed' } } });
      expect(worker.rpcArgs.mark_claimed_edge_job_failure_v1.p_error).toBe('upstream_request_failed');
    },
  );

  // The texts are what the pinned Edge runtime (1.77.1) reports for each case.
  const before = cause => `error sending request for url (${target}): client error (Connect): ${cause}`;
  const after = cause => `error sending request from 127.0.0.1:1 for ${target} (127.0.0.1:2): client error (SendRequest): ${cause}`;
  const failWith = async (message, { env = dev, ...options } = {}) => {
    const worker = loadWorker({ env, ...options });
    worker.fetch.mockRejectedValue(new TypeError(message));
    expect((await worker.invoke()).status).toBe(502);
    expect(worker.fetch).toHaveBeenCalled();
    return worker.rpcArgs.mark_claimed_edge_job_failure_v1;
  };

  test.each([
    ['name not found', before('dns error: failed to lookup address information: Name or service not known')],
    ['connection refused', before('tcp connect error: Connection refused (os error 111)')],
    ['no route', before('tcp connect error: Network is unreachable (os error 101)')],
    ['TLS handshake', before('tls handshake eof')],
    ['proxy without a tunnel', before('unsuccessful tunnel')],
  ])('%s: the request was not sent', async (_label, message) => {
    expect(await failWith(message)).toMatchObject({ p_status_code: 0, p_body: { code: 'request_not_sent' } });
    // The guarded proxy hides the text of the error, but not this fact.
    expect(await failWith(message, { env: { ...dev, API_CALLER_GUARDED_EGRESS_PROXY_URL: proxyUrl } }))
      .toMatchObject({ p_body: { code: 'request_not_sent' }, p_error: 'Guarded egress proxy request failed' });
  });

  test.each([
    ['closed after sending', after('connection closed before message completed')],
    ['broken answer', after('invalid HTTP version parsed')],
    ['timeout', 'Signal timed out.'],
    ['an unknown text', 'something new'],
    ['a text that only mentions the phase', 'proxy said: client error (Connect)'],
  ])('%s: nobody knows', async (_label, message) => {
    expect(await failWith(message)).toMatchObject({ p_status_code: 0, p_body: { code: 'request_outcome_unknown' } });
    expect(await failWith(message, { env: { ...dev, API_CALLER_GUARDED_EGRESS_PROXY_URL: proxyUrl } }))
      .toMatchObject({ p_body: { code: 'request_outcome_unknown' } });
  });

  test('an answer that breaks off or is too long arrived after sending', async () => {
    const worker = loadWorker({ env: dev, policy: { max_response_bytes: 1 }, reply: new Response('too long') });
    expect((await worker.invoke()).status).toBe(502);
    expect(worker.rpcArgs.mark_claimed_edge_job_failure_v1).toMatchObject({ p_status_code: 0, p_body: { code: 'request_outcome_unknown' } });
  });

  test('our own rules stop a request before it is sent', async () => {
    const worker = loadWorker({ env: dev, answers: { A: [loopbackIpv4], AAAA: [] } });
    expect((await worker.invoke()).status).toBe(502);
    expect(worker.fetch).not.toHaveBeenCalled();
    expect(worker.rpcArgs.mark_claimed_edge_job_failure_v1).toMatchObject({ p_status_code: 0, p_body: { code: 'request_not_sent' } });
  });

  test('a target that failed after a redirect can have been reached before', async () => {
    const worker = loadWorker({ env: { ...dev, API_CALLER_GUARDED_EGRESS_PROXY_URL: proxyUrl }, policy: { follow_redirects: true, max_redirects: 2 } });
    worker.fetch.mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: `${target}/next` } }))
      .mockRejectedValueOnce(new TypeError(before('tls handshake eof')));
    expect((await worker.invoke()).status).toBe(502);
    expect(worker.fetch).toHaveBeenCalledTimes(2);
    expect(worker.rpcArgs.mark_claimed_edge_job_failure_v1).toMatchObject({ p_body: { code: 'request_outcome_unknown' } });
  });

  test('an answer of the target is stored as it is', async () => {
    const worker = loadWorker({ env: dev, reply: Response.json({ code: 'request_not_sent' }, { status: 503 }) });
    expect((await worker.invoke()).data.result.status).toBe(503);
    expect(worker.rpcArgs.mark_claimed_edge_job_failure_v1).toMatchObject({ p_status_code: 503, p_body: { code: 'request_not_sent' } });
  });
});
