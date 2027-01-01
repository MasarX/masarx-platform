const { expectEdgeEnvelope, expectEdgeError, UUID } = require('./response-contract-helpers');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const ts = require('typescript');

const functionsRoot = path.resolve(__dirname, '../../../supabase/functions');
const HOSTED = 'https://landing.example.test';
const EXISTING_ID = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';
const ATTEMPT_ID = '0b0e7f5e-52ef-4f3a-9d0f-3f0f3f6c2a11';
const privateReceipt = {
  receipt_digest: crypto.createHash('sha256').update(ATTEMPT_ID).digest('hex'),
  status_token: crypto.randomUUID(),
};
const TASK_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = '22222222-2222-4222-8222-222222222222';
const MARKETING_JWT = ['e30', Buffer.from(JSON.stringify({ role: 'edge_marketing_role' })).toString('base64url'), 'fixture'].join('.');
const compiledCache = new Map();

function loadHandler(name, {
  createResult = {},
  marketingRpcBody = { ok: true, id: EXISTING_ID },
  inviteRedirectTo = 'https://console.example.test/auth/callback',
  inviteUserByEmailImpl = null,
  createUserImpl = null,
  reviewApplyResult = { data: { ok: true, status: 'approved' }, error: null },
  withEdgeRuntime = true,
} = {}) {
  const env = {
    EDGE_SUPABASE_URL: 'https://db.example.test',
    EDGE_SUPABASE_ANON_KEY: 'fixture.anon.jwt',
    EDGE_SUPABASE_SECRET_KEY: 'sb_secret_fixture',
    MARKETING_DB_JWT: MARKETING_JWT,
    MARKETING_CORS_ALLOW_ORIGINS: HOSTED,
    MARKETING_IP_HASH_SALT: 'fixture-salt',
    TENANT_SIGNUP_CORS_ALLOW_ORIGINS: HOSTED,
    TENANT_SIGNUP_IP_HASH_SALT: 'fixture-salt',
  };
  const calls = [];
  const logs = [];
  const waitUntilTasks = [];
  const serviceClient = {
    rpc: async (rpcName, input) => {
      calls.push({ kind: 'rpc', name: rpcName, input });
      if (rpcName === 'tenant_signup_policy_v1') {
        return {
          data: {
            enabled: true,
            turnstile: { required: false },
            onboarding: { invite_redirect_to: inviteRedirectTo },
          },
          error: null,
        };
      }
      if (rpcName === 'tenant_signup_request_create_v1') {
        return { data: { ok: true, id: EXISTING_ID, ...privateReceipt, ...createResult }, error: null };
      }
      if (rpcName === 'tenant_signup_review_apply_v1') {
        return reviewApplyResult;
      }
      if (rpcName === 'tenant_signup_request_record_error_v1') {
        return { data: { ok: true }, error: null };
      }
      throw new Error(`Unexpected RPC: ${rpcName}`);
    },
    from: (table) => {
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: async () => {
          calls.push({ kind: 'table', table });
          return {
            data: {
              id: EXISTING_ID,
              status: 'pending',
              email: 'person@example.test',
              full_name: 'Person',
              organization_name: 'Example Co',
            },
            error: null,
          };
        },
      };
      return query;
    },
    auth: {
      admin: {
        inviteUserByEmail: async (email, options) => {
          calls.push({ kind: 'invite', email, options });
          if (inviteUserByEmailImpl) return inviteUserByEmailImpl(email, options);
          return { data: { user: { id: EXISTING_ID } }, error: null };
        },
        createUser: async (input) => {
          calls.push({ kind: 'create_user', input });
          if (createUserImpl) return createUserImpl(input);
          return { data: { user: { id: EXISTING_ID } }, error: null };
        },
      },
    },
  };
  let handler;
  const captureLog = (level) => (...args) => {
    logs.push({ level, text: args.map((item) => String(item)).join(' ') });
  };
  const sandbox = vm.createContext({
    Request, Response, Headers, URL, URLSearchParams, TextEncoder, TextDecoder,
    AbortController, AbortSignal, performance, crypto: crypto.webcrypto, setTimeout, clearTimeout, btoa, atob,
    console: { log: captureLog('log'), warn: captureLog('warn'), error: captureLog('error') },
    ...(withEdgeRuntime ? { EdgeRuntime: { waitUntil: (promise) => { waitUntilTasks.push(promise); } } } : {}),
    Deno: { env: { get: (key) => env[key] }, serve: (fn) => { handler = fn; } },
    fetch: async (url, options = {}) => {
      const target = String(url);
      if (target.includes('/rest/v1/rpc/')) {
        calls.push({ kind: 'fetch', url: target, body: JSON.parse(String(options.body || '{}')) });
        return Response.json(marketingRpcBody);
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
  return { handler, calls, logs, waitUntilTasks };
}

function makeRequest(name, body = {}) {
  return new Request(`https://edge.example.test/functions/v1/${name}`, {
    method: 'POST',
    headers: {
      origin: HOSTED,
      'content-type': 'application/json',
      'x-real-ip': '203.0.113.4',
    },
    body: JSON.stringify({
      email: 'Person@Example.Test',
      full_name: 'Person Name',
      organization_name: 'Example Co',
      company: 'Example Co',
      ...body,
    }),
  });
}

function expectApprovalLogContext(logs, record, response) {
  const requestId = response.headers.get('x-request-id');
  expect(requestId).toMatch(UUID);
  expect(record).toMatchObject({
    service: 'tenant-signup-intake',
    request_id: requestId,
    correlation_id: response.headers.get('x-correlation-id'),
    trace_id: response.headers.get('traceparent').split('-')[1],
    span_id: expect.stringMatching(/^[a-f0-9]{16}$/),
  });
  const serialized = JSON.stringify(logs);
  for (const value of [ATTEMPT_ID, EXISTING_ID, ...Object.values(privateReceipt)]) {
    expect(serialized).not.toContain(value);
  }
}

function expectLeadReceipt(response, body, id) {
  const requestId = response.headers.get('x-request-id');
  expect(requestId).toMatch(UUID);
  expect(response.headers.get('x-correlation-id')).toBe(requestId);
  expect(response.headers.get('traceparent').split('-')[1]).toBe(requestId.replaceAll('-', ''));
  expect(body).toEqual({ ok: true, id });
}

describe('public intake deduplication boundaries', () => {
  test.each([
    [true, 'pending'],
    [true, 'approved'],
    [true, 'rejected'],
    [false, 'pending'],
    [false, 'approved'],
    [false, 'rejected'],
  ])(
    'tenant-signup-intake (auto_approve=%s) returns identical neutral pending shape for fresh and deduplicated %s requests without running auto-approval on matches',
    async (autoApprove, existingStatus) => {
      const freshApp = loadHandler('tenant-signup-intake', {
        createResult: {
          id: ATTEMPT_ID,
          status: 'pending',
          deduped: false,
          auto_approve: autoApprove,
        },
      });
      const dedupedApp = loadHandler('tenant-signup-intake', {
        createResult: {
          id: EXISTING_ID,
          attempt_id: ATTEMPT_ID,
          status: existingStatus,
          deduped: true,
          auto_approve: autoApprove,
        },
      });

      const freshRes = await freshApp.handler(makeRequest('tenant-signup-intake'));
      const dedupedRes = await dedupedApp.handler(makeRequest('tenant-signup-intake'));

      expect(freshRes.status).toBe(200);
      expect(dedupedRes.status).toBe(200);
      const freshBody = await freshRes.json();
      const dedupedBody = await dedupedRes.json();
      const stableFresh = { ...freshBody, correlation_id: undefined, request_id: undefined, trace_id: undefined };
      const stableDeduped = { ...dedupedBody, correlation_id: undefined, request_id: undefined, trace_id: undefined };
      expect(stableDeduped).toEqual(stableFresh);
      expectEdgeEnvelope(freshBody, {
        ok: true, status: 'pending', queue_status: 'pending', request_id: expect.any(String),
        auto_approve: autoApprove, auto_approve_applied: false,
      });
      expectEdgeEnvelope(dedupedBody, {
        ok: true, status: 'pending', queue_status: 'pending', request_id: expect.any(String),
        auto_approve: autoApprove, auto_approve_applied: false,
      });
      // New requests in auto mode schedule auto-approval via waitUntil after replying.
      expect(freshApp.waitUntilTasks).toHaveLength(autoApprove ? 1 : 0);
      expect(dedupedApp.waitUntilTasks).toHaveLength(0);
      await Promise.all(freshApp.waitUntilTasks);
      expect(freshApp.calls.some((c) => c.kind === 'invite')).toBe(autoApprove);
      expect(freshApp.logs.filter((entry) => entry.level === 'error')).toEqual([]);
      // Matched requests never trigger approval or invite side effects.
      expect(dedupedApp.calls.some((c) => c.kind === 'table')).toBe(false);
      expect(dedupedApp.calls.some((c) => c.kind === 'invite')).toBe(false);
      expect(dedupedApp.calls.some((c) => c.name === 'tenant_signup_review_apply_v1')).toBe(false);
    },
  );

  test('tenant-signup-intake returns pending before auto-approval finishes so fresh and matched timing match', async () => {
    let releaseInvite = null;
    const inviteBlocked = new Promise((resolve) => {
      releaseInvite = () => resolve({ data: { user: { id: EXISTING_ID } }, error: null });
    });
    const app = loadHandler('tenant-signup-intake', {
      createResult: { id: ATTEMPT_ID, status: 'pending', deduped: false, auto_approve: true },
      inviteUserByEmailImpl: () => inviteBlocked,
    });

    const res = await app.handler(makeRequest('tenant-signup-intake'));
    expect(res.status).toBe(200);
    expectEdgeEnvelope(await res.json(), {
      ok: true, status: 'pending', queue_status: 'pending', request_id: expect.any(String),
      auto_approve: true, auto_approve_applied: false,
    });
    // Response returned before approval completed (review_apply has not run while invite is blocked).
    expect(app.waitUntilTasks).toHaveLength(1);
    expect(app.calls.some((c) => c.name === 'tenant_signup_review_apply_v1')).toBe(false);

    releaseInvite();
    await Promise.all(app.waitUntilTasks);
    expect(app.calls.some((c) => c.kind === 'invite')).toBe(true);
    expect(app.calls.some((c) => c.name === 'tenant_signup_review_apply_v1')).toBe(true);
    expect(app.logs.filter((entry) => entry.level === 'error')).toEqual([]);
  });

  test.each([
    [
      'missing invite_redirect_to returns ok:false',
      { inviteRedirectTo: null },
      'invite_redirect_required',
    ],
    [
      'review_apply RPC failure returns ok:false',
      { reviewApplyResult: { data: null, error: { message: 'db_write_failed' } } },
      'review_apply_failed',
    ],
    [
      'auth user creation throws structured code',
      {
        inviteUserByEmailImpl: async () => ({ data: null, error: { message: 'invite_failed' } }),
        createUserImpl: async () => ({ data: null, error: { message: 'create_auth_user_failed' } }),
      },
      'create_auth_user_failed',
    ],
    [
      'unexpected freeform exception sanitizes PII from logged code',
      {
        inviteUserByEmailImpl: async () => {
          throw new Error('Auth outage for person@example.test');
        },
      },
      'auto_approve_exception',
    ],
  ])(
    'tenant-signup-intake auto-approve still answers 200 pending and logs error code when %s',
    async (_label, overrides, expectedCode) => {
      const app = loadHandler('tenant-signup-intake', {
        createResult: { id: ATTEMPT_ID, status: 'pending', deduped: false, auto_approve: true },
        ...overrides,
      });

      const res = await app.handler(makeRequest('tenant-signup-intake'));
      expect(res.status).toBe(200);
      expectEdgeEnvelope(await res.json(), {
        ok: true, status: 'pending', queue_status: 'pending', request_id: expect.any(String),
        auto_approve: true, auto_approve_applied: false,
      });

      expect(app.waitUntilTasks).toHaveLength(1);
      await Promise.all(app.waitUntilTasks);

      const errorRecords = app.logs
        .filter((entry) => entry.level === 'error')
        .map((entry) => JSON.parse(entry.text));
      const failureLog = errorRecords.find((record) => record.event === 'tenant_signup_auto_approve_failed');
      expectApprovalLogContext(app.logs, failureLog, res);
      expect(failureLog).toMatchObject({
        level: 'error',
        event: 'tenant_signup_auto_approve_failed',
        code: expectedCode,
      });
      expect(JSON.stringify(failureLog)).not.toContain('person@example.test');
    },
  );

  test.each([
    [
      'review_apply returns last_error_code',
      {
        inviteUserByEmailImpl: async () => ({ data: null, error: { message: 'smtp_down for person@example.test' } }),
        createUserImpl: async () => ({ data: { user: { id: EXISTING_ID } }, error: null }),
        reviewApplyResult: { data: { ok: true, status: 'approved', last_error_code: 'invite_email_failed' }, error: null },
      },
    ],
    [
      'invite fallback succeeds without DB echoing last_error_code',
      {
        inviteUserByEmailImpl: async () => ({ data: null, error: { message: 'smtp_down for person@example.test' } }),
        createUserImpl: async () => ({ data: { user: { id: EXISTING_ID } }, error: null }),
        reviewApplyResult: { data: { ok: true, status: 'approved' }, error: null },
      },
    ],
  ])(
    'tenant-signup-intake logs invite_email_failed without PII when approval succeeds but invite email fails (%s)',
    async (_label, overrides) => {
      const app = loadHandler('tenant-signup-intake', {
        createResult: { id: ATTEMPT_ID, status: 'pending', deduped: false, auto_approve: true },
        ...overrides,
      });

      const res = await app.handler(makeRequest('tenant-signup-intake'));
      expect(res.status).toBe(200);
      expectEdgeEnvelope(await res.json(), {
        ok: true, status: 'pending', queue_status: 'pending', request_id: expect.any(String),
        auto_approve: true, auto_approve_applied: false,
      });

      expect(app.waitUntilTasks).toHaveLength(1);
      await Promise.all(app.waitUntilTasks);

      const errorRecords = app.logs
        .filter((entry) => entry.level === 'error')
        .map((entry) => JSON.parse(entry.text));
      const inviteFailureLog = errorRecords.find((record) => record.event === 'tenant_signup_auto_approve_invite_failed');
      expectApprovalLogContext(app.logs, inviteFailureLog, res);
      expect(inviteFailureLog).toMatchObject({
        level: 'error',
        event: 'tenant_signup_auto_approve_invite_failed',
        code: 'invite_email_failed',
      });
      const serialized = JSON.stringify(inviteFailureLog);
      expect(serialized).not.toContain('person@example.test');
      expect(serialized).not.toContain('Person');
      expect(serialized).not.toContain('smtp_down');
    },
  );

  test('tenant-signup-intake does not synthesize invite_email_failed when review_apply returns ok:true for a non-approved status', async () => {
    const app = loadHandler('tenant-signup-intake', {
      createResult: { id: ATTEMPT_ID, status: 'pending', deduped: false, auto_approve: true },
      inviteUserByEmailImpl: async () => ({ data: null, error: { message: 'smtp_down' } }),
      createUserImpl: async () => ({ data: { user: { id: EXISTING_ID } }, error: null }),
      reviewApplyResult: { data: { ok: true, status: 'rejected' }, error: null },
    });
    const res = await app.handler(makeRequest('tenant-signup-intake'));
    expect(res.status).toBe(200);
    await Promise.all(app.waitUntilTasks);
    expect(app.logs.filter((entry) => entry.level === 'error')).toEqual([]);
  });

  test('tenant-signup-intake without EdgeRuntime still completes auto-approval and logs failures with no unhandled rejection', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const okApp = loadHandler('tenant-signup-intake', {
        withEdgeRuntime: false,
        createResult: { id: ATTEMPT_ID, status: 'pending', deduped: false, auto_approve: true },
      });
      const okRes = await okApp.handler(makeRequest('tenant-signup-intake'));
      expect(okRes.status).toBe(200);
      expect(okApp.waitUntilTasks).toHaveLength(0);
      await new Promise((resolve) => setImmediate(resolve));
      expect(okApp.calls.some((c) => c.kind === 'invite')).toBe(true);
      expect(okApp.calls.some((c) => c.name === 'tenant_signup_review_apply_v1')).toBe(true);
      expect(okApp.logs.filter((entry) => entry.level === 'error')).toEqual([]);

      const failApp = loadHandler('tenant-signup-intake', {
        withEdgeRuntime: false,
        createResult: { id: ATTEMPT_ID, status: 'pending', deduped: false, auto_approve: true },
        inviteUserByEmailImpl: async () => {
          throw new Error('create_auth_user_failed');
        },
      });
      const failRes = await failApp.handler(makeRequest('tenant-signup-intake'));
      expect(failRes.status).toBe(200);
      expect(failApp.waitUntilTasks).toHaveLength(0);
      await new Promise((resolve) => setImmediate(resolve));
      const errorRecords = failApp.logs
        .filter((entry) => entry.level === 'error')
        .map((entry) => JSON.parse(entry.text));
      expect(errorRecords).toContainEqual(expect.objectContaining({
        level: 'error',
        event: 'tenant_signup_auto_approve_failed',
        request_id: expect.any(String),
        code: 'create_auth_user_failed',
      }));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test.each([
    ['missing ok flag', { id: ATTEMPT_ID }],
    ['non-boolean ok', { ok: 'yes', id: ATTEMPT_ID }],
    ['missing id on new lead', { ok: true }],
    ['blank id on new lead', { ok: true, id: '   ' }],
    ['array response', [{ ok: true, id: ATTEMPT_ID }]],
    ['scalar response', 'ok'],
  ])('marketing-lead-intake fails closed on malformed RPC response (%s)', async (_label, marketingRpcBody) => {
    const app = loadHandler('marketing-lead-intake', { marketingRpcBody });
    const res = await app.handler(makeRequest('marketing-lead-intake'));
    expect(res.status).toBe(500);
    expectEdgeError(await res.json(), 'rpc_failed');
  });

  test('marketing-lead-intake hides deduplication and internal workflow IDs with uniform shape', async () => {
    const freshApp = loadHandler('marketing-lead-intake', {
      marketingRpcBody: {
        ok: true,
        id: ATTEMPT_ID,
        task_id: TASK_ID,
        workflow_run_id: RUN_ID,
        dispatch_id: '33333333-3333-4333-8333-333333333333',
        binding_workflow_run_id: '44444444-4444-4444-8444-444444444444',
      },
    });
    const dedupedApp = loadHandler('marketing-lead-intake', {
      marketingRpcBody: {
        ok: true,
        deduped: true,
        id: EXISTING_ID,
        attempt_id: ATTEMPT_ID,
        task_id: TASK_ID,
        workflow_run_id: RUN_ID,
      },
    });

    const freshRes = await freshApp.handler(makeRequest('marketing-lead-intake'));
    const dedupedRes = await dedupedApp.handler(makeRequest('marketing-lead-intake'));

    expect(freshRes.status).toBe(200);
    expect(dedupedRes.status).toBe(200);
    const freshBody = await freshRes.json();
    const dedupedBody = await dedupedRes.json();

    expectLeadReceipt(freshRes, freshBody, ATTEMPT_ID);
    expectLeadReceipt(dedupedRes, dedupedBody, ATTEMPT_ID);
    expect(dedupedBody.id).not.toBe(EXISTING_ID);
    expect(dedupedBody).not.toHaveProperty('deduped');
    expect(dedupedBody).not.toHaveProperty('task_id');
    expect(dedupedBody).not.toHaveProperty('workflow_run_id');
    expect(freshBody).not.toHaveProperty('dispatch_id');
    expect(freshApp.calls[0].body.p_email).toBe('person@example.test');
  });

  test('marketing-lead-intake synthesizes an opaque reference when a deduped DB response has no attempt_id', async () => {
    const dedupedApp = loadHandler('marketing-lead-intake', {
      marketingRpcBody: {
        ok: true,
        deduped: true,
        id: EXISTING_ID,
        task_id: TASK_ID,
        workflow_run_id: RUN_ID,
      },
    });
    const res = await dedupedApp.handler(makeRequest('marketing-lead-intake'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expectLeadReceipt(res, body, expect.stringMatching(UUID));
    expect(body.ok).toBe(true);
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(body.id).not.toBe(EXISTING_ID);
  });
});
