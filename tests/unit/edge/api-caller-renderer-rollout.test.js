const { randomBytes, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');
const { buildSupabaseApiKeys, createEdgeDbJwt } = require('../../../scripts/ops/workspace/edge-db-jwt');

const source = readFileSync(resolve(__dirname, '../../../supabase/functions/api-caller/index.ts'), 'utf8');
const supabaseImport = ts.preProcessFile(source, true).importedFiles
  .find(({ fileName }) => fileName.startsWith('npm:@supabase/supabase-js@'));
const { outputText } = ts.transpileModule(source + '\nmodule.exports = { executeClaimedJobById };', {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

const transportHeader = 'x-masarx-renderer-transport';
const rendererHeader = { 'x-masarx-edge-function': 'label-renderer' };
const legacyBody = { error: 'Unauthorized role' };
const origin = new URL('http://127.0.0.1');
const endpoint = new URL('/functions/v1/label-renderer', origin).href;
const projectSecret = randomBytes(32);
const apiCallerJwt = createEdgeDbJwt({ secret: projectSecret, role: 'edge_api_caller_role' });
const gatewayJwt = createEdgeDbJwt({ secret: projectSecret, role: 'edge_renderer_gateway_role' });
let invocation;
let rendererAuth;
let egress;
let inlineWake;

beforeAll(async () => {
  [invocation, rendererAuth, egress, inlineWake] = await Promise.all([
    import('../../../supabase/functions/api-caller/invocation.mjs'),
    import('../../../supabase/functions/api-caller/renderer-auth.mjs'),
    import('../../../supabase/functions/api-caller/egress.mjs'),
    import('../../../supabase/functions/_shared/inline-outbound-wake.mjs'),
  ]);
});

function loadWorker({ payload, status, body, headers, recipientMessage = false, executeEgress }) {
  const requests = [];
  const spec = recipientMessage ? {
    url: 'https://example.invalid/send', method: 'POST', headers: {}, body: payload,
    sensitive_recipient_message: true,
  } : {
    url: endpoint, method: 'POST', headers: {}, body: payload, renderer_credential_ref: randomUUID(),
  };
  const send = jest.fn(async () => Response.json(body, { status, headers }));
  const logStructured = jest.fn();
  const edgeModule = { exports: {} };
  const deps = {
    [supabaseImport.fileName]: {
      createClient: (_url, _key, options) => ({
        rpc: async (name, args) => {
          const headers = options.global.headers;
          requests.push({ name, args, headers });
          if (name === 'get_claimed_edge_job_call_spec_v1') {
            return { data: headers[transportHeader] === '1' ? spec : null };
          }
          if (name === 'resolve_effective_outbound_egress_policy_v1') {
            return { data: { enforce: true, policy: { follow_redirects: true } } };
          }
          return {};
        },
      }),
    },
    './auth.mjs': {},
    './invocation.mjs': invocation,
    './_shared/inline-outbound-wake.mjs': inlineWake,
    './renderer-auth.mjs': rendererAuth,
    './proxy.mjs': { createGuardedProxyFetch: () => undefined },
    './egress.mjs': {
      ...egress,
      executeBoundedEgress: executeEgress ?? ((args) => egress.executeBoundedEgress({ ...args, directFetch: send })),
    },
    './_shared/mod.mjs': {
      logStructured,
      withEdgeResponseContext: handler => handler,
      readEnv: (key) => ({
        EDGE_SUPABASE_URL: origin.origin,
        EDGE_SUPABASE_ANON_KEY: buildSupabaseApiKeys({ secret: projectSecret }).anon,
        API_CALLER_DB_JWT: apiCallerJwt,
        EDGE_ENVIRONMENT: 'local',
        LABEL_RENDERER_GATEWAY_JWT: gatewayJwt,
        LABEL_RENDERER_SIGNING_KEY: randomBytes(32).toString('hex'),
      })[key] ?? '',
    },
  };
  runInNewContext(outputText, {
    module: edgeModule, exports: edgeModule.exports, URL, Headers, TextEncoder, fetch,
    console: { ...console, warn: jest.fn(), error: jest.fn() },
    require: (name) => deps[name], Deno: { serve: () => {} },
  });
  return { requests, send, execute: edgeModule.exports.executeClaimedJobById, logStructured };
}

test.each([
  ['render', { max_jobs: 1 }],
  ['print', { mode: 'print' }],
])('defers a queued %s after the legacy renderer rejects the signed transport', async (_kind, payload) => {
  const { execute, requests, send, logStructured } = loadWorker({
    payload, status: 403, body: legacyBody, headers: rendererHeader,
  });
  const job = { p_job_id: randomUUID(), p_lease_token: randomUUID() };
  const logContext = {
    request_id: randomUUID(),
    correlation_id: randomUUID(),
    trace_id: randomUUID().replaceAll('-', ''),
    span_id: '0123456789abcdef',
  };
  await expect(execute(job.p_job_id, job.p_lease_token, undefined, logContext)).resolves.toMatchObject({
    success: false, result: { status: 503, completed: false, error: 'renderer_transport_deferred' },
  });
  expect(logStructured.mock.calls).toEqual([['warn', 'api_caller.renderer_transport_deferred', {
    service: 'api-caller', ...logContext, code: 'renderer_transport_deferred', job_id: job.p_job_id,
  }]]);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1]).toMatchObject({
    body: JSON.stringify(payload),
    headers: { authorization: 'Bearer ' + gatewayJwt },
  });
  expect(requests.map(({ name }) => name)).toEqual([
    'get_claimed_edge_job_call_spec_v1', 'renew_claimed_edge_job_lease_v1',
    'get_claimed_edge_job_call_spec_v1',
  ]);
  expect(requests.every(({ args }) => args.p_job_id === job.p_job_id && args.p_lease_token === job.p_lease_token))
    .toBe(true);
  expect(requests[0].headers[transportHeader]).toBe('1');
  expect(requests.at(-1).headers).toEqual({ Authorization: 'Bearer ' + apiCallerJwt });
});

test.each([
  ['a gateway 403', 403, legacyBody, {}],
  ['a renderer 401', 401, legacyBody, rendererHeader],
  ['a different renderer 403', 403, { error: 'Unauthorized renderer operation' }, rendererHeader],
  ['a signed renderer role rejection', 403, legacyBody, { ...rendererHeader, [transportHeader]: '1' }],
])('settles %s as a terminal renderer failure', async (_case, status, body, headers) => {
  const { execute, requests, send, logStructured } = loadWorker({ payload: {}, status, body, headers });
  const jobId = randomUUID();
  const leaseToken = randomUUID();
  const logContext = {
    request_id: randomUUID(),
    correlation_id: randomUUID(),
    trace_id: randomUUID().replaceAll('-', ''),
    span_id: 'fedcba9876543210',
  };
  await expect(execute(jobId, leaseToken, undefined, logContext)).resolves.toMatchObject({
    success: false, result: { status, error: 'renderer_gateway_rejected' },
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(requests.at(-1)).toMatchObject({
    name: 'mark_claimed_edge_job_failure_v1', args: { p_job_id: jobId, p_lease_token: leaseToken, p_status_code: status, p_error: 'renderer_gateway_rejected' },
  });
  expect(requests.every(({ headers }) => headers[transportHeader] === '1')).toBe(true);
  expect(logStructured.mock.calls).toEqual([['error', 'api_caller.renderer_gateway_rejected', {
    service: 'api-caller', ...logContext, code: 'renderer_gateway_rejected', job_id: jobId, status,
  }]]);
});

describe('protected recipient messages', () => {
  test.each([200, 503])('redacts provider response %s from the result and settlement', async (status) => {
    const message = 'Synthetic recipient message ' + randomUUID();
    const success = status === 200;
    const executeEgress = jest.fn(async () => ({
      status, completed: success, body: { echo: message }, headers: { 'x-echo': message },
      error: success ? undefined : message, latency_ms: 17,
    }));
    const { execute, requests, logStructured } = loadWorker({
      payload: { message }, recipientMessage: true, executeEgress,
    });
    const result = await execute(randomUUID(), randomUUID());
    expect(result).toMatchObject({
      success, result: { status, headers: {}, body: null, latency_ms: 17,
        error: success ? undefined : 'recipient_message_dispatch_failed' },
    });
    expect(executeEgress).toHaveBeenCalledTimes(1);
    expect(executeEgress.mock.calls[0][0]).toMatchObject({
      policy: { followRedirects: false }, body: JSON.stringify({ message }),
    });
    expect(requests.at(-1)).toMatchObject({
      name: success ? 'mark_claimed_edge_job_success_v1' : 'mark_claimed_edge_job_failure_v1',
      args: {
        p_status_code: status, p_headers: {}, p_body: null, p_latency_ms: 17,
        ...(!success && { p_error: 'recipient_message_dispatch_failed' }),
      },
    });
    expect(JSON.stringify({ requests, result, logs: logStructured.mock.calls })).not.toContain(message);
  });

  test('masks even a policy deadline in the result and settlement', async () => {
    const timeout = new egress.EgressPolicyError('Egress deadline exceeded');
    const { execute, requests } = loadWorker({
      payload: {}, recipientMessage: true, executeEgress: jest.fn().mockRejectedValue(timeout),
    });
    await expect(execute(randomUUID(), randomUUID())).resolves.toMatchObject({
      success: false, result: { status: 0, error: 'recipient_message_dispatch_failed' },
    });
    expect(requests.at(-1).args.p_error).toBe('recipient_message_dispatch_failed');
  });

  test('replaces thrown transport errors before reporting them', async () => {
    const message = 'Synthetic transport diagnostic ' + randomUUID();
    const { execute, requests, logStructured } = loadWorker({
      payload: { message }, recipientMessage: true, executeEgress: jest.fn().mockRejectedValue(new Error(message)),
    });
    const result = await execute(randomUUID(), randomUUID());
    expect(result).toMatchObject({
      success: false, result: { status: 0, headers: {}, body: null, error: 'recipient_message_dispatch_failed' },
    });
    expect(requests.at(-1)).toMatchObject({
      name: 'mark_claimed_edge_job_failure_v1',
      args: { p_status_code: 0, p_headers: {}, p_body: null, p_error: 'recipient_message_dispatch_failed' },
    });
    expect(JSON.stringify({ requests, result, logs: logStructured.mock.calls })).not.toContain(message);
  });
});
