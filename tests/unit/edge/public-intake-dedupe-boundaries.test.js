const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const ts = require('typescript');

const functionsRoot = path.resolve(__dirname, '../../../supabase/functions');
const HOSTED = 'https://landing.example.test';
const EXISTING_ID = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';
const ATTEMPT_ID = '0b0e7f5e-52ef-4f3a-9d0f-3f0f3f6c2a11';
const TASK_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = '22222222-2222-4222-8222-222222222222';
const MARKETING_JWT = ['e30', Buffer.from(JSON.stringify({ role: 'edge_marketing_role' })).toString('base64url'), 'fixture'].join('.');
const compiledCache = new Map();

function loadHandler(name, { createResult = {}, marketingRpcBody = { ok: true, id: EXISTING_ID } } = {}) {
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
  const serviceClient = {
    rpc: async (rpcName, input) => {
      calls.push({ kind: 'rpc', name: rpcName, input });
      if (rpcName === 'tenant_signup_policy_v1') {
        return {
          data: {
            enabled: true,
            turnstile: { required: false },
            onboarding: { invite_redirect_to: 'https://console.example.test/auth/callback' },
          },
          error: null,
        };
      }
      if (rpcName === 'tenant_signup_request_create_v1') {
        return { data: { ok: true, id: EXISTING_ID, ...createResult }, error: null };
      }
      if (rpcName === 'tenant_signup_review_apply_v1') {
        return { data: { ok: true, status: 'approved' }, error: null };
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
          return { data: { user: { id: EXISTING_ID } }, error: null };
        },
      },
    },
  };
  let handler;
  const sandbox = vm.createContext({
    Request, Response, Headers, URL, URLSearchParams, TextEncoder, TextDecoder,
    AbortController, AbortSignal, performance, crypto: crypto.webcrypto, setTimeout, clearTimeout, btoa, atob,
    console: { log() {}, warn() {}, error() {} },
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
  return { handler, calls };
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
      expect(dedupedBody).toEqual(freshBody);
      expect(dedupedBody).toEqual({
        ok: true,
        status: 'pending',
        queue_status: 'pending',
        request_id: ATTEMPT_ID,
        auto_approve: autoApprove,
        auto_approve_applied: false,
      });
      // New requests in auto mode still run auto-approval (so the invite email carries the result).
      expect(freshApp.calls.some((c) => c.kind === 'invite')).toBe(autoApprove);
      // Matched requests never trigger approval or invite side effects.
      expect(dedupedApp.calls.some((c) => c.kind === 'table')).toBe(false);
      expect(dedupedApp.calls.some((c) => c.kind === 'invite')).toBe(false);
      expect(dedupedApp.calls.some((c) => c.name === 'tenant_signup_review_apply_v1')).toBe(false);
    },
  );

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
    expect(await res.json()).toEqual({ ok: false, error: { code: 'rpc_failed' } });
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

    expect(freshBody).toEqual({ ok: true, id: ATTEMPT_ID });
    expect(dedupedBody).toEqual(freshBody);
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
    expect(Object.keys(body).sort()).toEqual(['id', 'ok']);
    expect(body.ok).toBe(true);
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(body.id).not.toBe(EXISTING_ID);
  });
});
