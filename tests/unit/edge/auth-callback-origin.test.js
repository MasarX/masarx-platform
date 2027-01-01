const { expectEdgeError } = require('./response-contract-helpers');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const ts = require('typescript');

const functionsRoot = path.resolve(__dirname, '../../../supabase/functions');
const CONSOLE_ORIGIN = 'https://console-v2.example.test';
const CONSOLE_ALT_ORIGIN = 'https://console-alt.example.test';
const PORTAL_ORIGIN = 'https://portal.example.test';
const PORTAL_ALT_ORIGIN = 'https://portal-alt.example.test';
const ATTACKER_ORIGIN = 'https://attacker.example.test';
const ORG = '11111111-1111-4111-8111-111111111111';
const ACTOR = '22222222-2222-4222-8222-222222222222';
const TARGET = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';
const CLIENT_ID = '55555555-5555-4555-8555-555555555555';
const SENDER_ID = '66666666-6666-4666-8666-666666666666';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const compiledCache = new Map();

function loadTsModule(relativePath, { env = {}, createClient } = {}) {
  let handler;
  const sandbox = vm.createContext({
    Request, Response, Headers, URL, URLSearchParams, TextEncoder, TextDecoder,
    Uint8Array, ArrayBuffer, AbortController, AbortSignal, performance,
    crypto: crypto.webcrypto, setTimeout, clearTimeout, btoa, atob,
    console: { log() {}, warn() {}, error() {} },
    Deno: { env: { get: (key) => env[key] }, serve: (fn) => { handler = fn; } },
    fetch: async () => { throw new Error('no network'); },
  });
  const cache = new Map();
  function load(filename) {
    const resolved = path.resolve(filename);
    if (cache.has(resolved)) return cache.get(resolved).exports;
    const mod = { exports: {} };
    cache.set(resolved, mod);
    if (!compiledCache.has(resolved)) {
      compiledCache.set(resolved, ts.transpileModule(fs.readFileSync(resolved, 'utf8'), {
        fileName: resolved.replace(/\.mjs$/, '.ts'),
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText);
    }
    const code = compiledCache.get(resolved);
    vm.runInContext(`(function(require,module,exports){\n${code}\n})`, sandbox, {
      filename: resolved,
      timeout: 2000,
    })((specifier) => {
      if (specifier.startsWith('npm:')) return { createClient };
      const local = specifier.startsWith('./_shared/')
        ? path.join(functionsRoot, specifier)
        : path.resolve(path.dirname(resolved), specifier);
      return load(local);
    }, mod, mod.exports);
    return mod.exports;
  }
  const exports = load(path.join(functionsRoot, relativePath));
  return { exports, handler };
}

describe('auth-callback-origin shared resolver', () => {
  const { exports: helper } = loadTsModule('_shared/auth-callback-origin.ts');
  const config = {
    consoleV2Origin: CONSOLE_ORIGIN,
    consoleV2AllowedOrigins: CONSOLE_ALT_ORIGIN,
    portalOrigin: PORTAL_ORIGIN,
    portalAllowedOrigins: PORTAL_ALT_ORIGIN,
  };

  test.each([
    ['client', `${PORTAL_ORIGIN}/auth/callback`],
    ['sender', `${PORTAL_ORIGIN}/auth/callback`],
    ['tenant', `${CONSOLE_ORIGIN}/auth/callback`],
    ['platform', `${CONSOLE_ORIGIN}/auth/callback`],
  ])('resolves default surface callback for %s scope', (scope, expected) => {
    expect(helper.resolveAuthCallbackUrl({ accessScopeType: scope, config })).toBe(expected);
  });

  test.each([
    ['client', `${PORTAL_ALT_ORIGIN}/auth/callback`, `${PORTAL_ALT_ORIGIN}/auth/callback`],
    ['sender', `${PORTAL_ALT_ORIGIN}/auth/callback`, `${PORTAL_ALT_ORIGIN}/auth/callback`],
    ['tenant', `${CONSOLE_ALT_ORIGIN}/auth/callback`, `${CONSOLE_ALT_ORIGIN}/auth/callback`],
    ['platform', `${CONSOLE_ALT_ORIGIN}/auth/callback`, `${CONSOLE_ALT_ORIGIN}/auth/callback`],
  ])('accepts allowlisted same-surface caller override for %s scope', (scope, override, expected) => {
    expect(helper.resolveAuthCallbackUrl({
      accessScopeType: scope,
      callerRedirectTo: override,
      config,
    })).toBe(expected);
  });

  test.each([
    ['untrusted origin for client', 'client', `${ATTACKER_ORIGIN}/auth/callback`, `${PORTAL_ORIGIN}/auth/callback`],
    ['cross-surface Console origin for client', 'client', `${CONSOLE_ORIGIN}/auth/callback`, `${PORTAL_ORIGIN}/auth/callback`],
    ['cross-surface Console origin for sender', 'sender', `${CONSOLE_ORIGIN}/auth/callback`, `${PORTAL_ORIGIN}/auth/callback`],
    ['cross-surface Portal origin for tenant', 'tenant', `${PORTAL_ORIGIN}/auth/callback`, `${CONSOLE_ORIGIN}/auth/callback`],
    ['cross-surface Portal origin for platform', 'platform', `${PORTAL_ORIGIN}/auth/callback`, `${CONSOLE_ORIGIN}/auth/callback`],
    ['allowlisted Portal origin with tampered path', 'client', `${PORTAL_ALT_ORIGIN}/open-redirect`, `${PORTAL_ORIGIN}/auth/callback`],
    ['allowlisted Portal origin with query string', 'client', `${PORTAL_ALT_ORIGIN}/auth/callback?next=https://evil.test`, `${PORTAL_ORIGIN}/auth/callback`],
    ['allowlisted Portal origin with hash fragment', 'sender', `${PORTAL_ALT_ORIGIN}/auth/callback#frag`, `${PORTAL_ORIGIN}/auth/callback`],
    ['allowlisted Portal origin with credentials', 'client', `https://user:pass@portal-alt.example.test/auth/callback`, `${PORTAL_ORIGIN}/auth/callback`],
    ['loopback caller override', 'client', 'https://localhost:3000/auth/callback', `${PORTAL_ORIGIN}/auth/callback`],
    ['non-HTTPS caller override', 'tenant', 'http://console-alt.example.test/auth/callback', `${CONSOLE_ORIGIN}/auth/callback`],
  ])('ignores %s and falls back to target surface default', (_label, scope, override, expected) => {
    expect(helper.resolveAuthCallbackUrl({
      accessScopeType: scope,
      callerRedirectTo: override,
      config,
    })).toBe(expected);
  });

  test.each([
    ['unknown scope', { accessScopeType: 'partner', config }],
    ['empty scope', { accessScopeType: '', config }],
    ['missing Portal config for client', { accessScopeType: 'client', config: { consoleV2Origin: CONSOLE_ORIGIN } }],
    ['missing Portal config for sender', { accessScopeType: 'sender', config: { consoleV2Origin: CONSOLE_ORIGIN } }],
    ['missing Console config for tenant', { accessScopeType: 'tenant', config: { portalOrigin: PORTAL_ORIGIN } }],
    ['missing Console config for platform', { accessScopeType: 'platform', config: { portalOrigin: PORTAL_ORIGIN } }],
    ['malformed Portal origin (HTTP)', { accessScopeType: 'client', config: { portalOrigin: 'http://portal.example.test' } }],
    ['malformed Portal origin (loopback)', { accessScopeType: 'client', config: { portalOrigin: 'https://localhost:3000' } }],
    ['malformed Portal origin (.local)', { accessScopeType: 'client', config: { portalOrigin: 'https://portal.local' } }],
    ['malformed Portal origin (path)', { accessScopeType: 'client', config: { portalOrigin: `${PORTAL_ORIGIN}/portal` } }],
    ['malformed Portal allowlist (wildcard)', { accessScopeType: 'client', config: { portalOrigin: PORTAL_ORIGIN, portalAllowedOrigins: '*' } }],
    ['comma-separated primary Portal origin', { accessScopeType: 'client', config: { portalOrigin: `${PORTAL_ORIGIN},${PORTAL_ALT_ORIGIN}` } }],
  ])('fails closed for %s', (_label, params) => {
    expect(helper.resolveAuthCallbackUrl(params)).toBe('');
  });

  test('uses first PORTAL_ALLOWED_ORIGINS entry as default when PORTAL_ORIGIN is omitted', () => {
    expect(helper.resolveAuthCallbackUrl({
      accessScopeType: 'sender',
      config: { portalAllowedOrigins: `${PORTAL_ORIGIN},${PORTAL_ALT_ORIGIN}` },
    })).toBe(`${PORTAL_ORIGIN}/auth/callback`);
  });
});

describe('tenant-user-invite scope-aware callback routing', () => {
  const expectUnifiedError = (body, code) => {
    expect(body).toMatchObject({ ok: false, error: { code } });
    expect(body.correlation_id).toMatch(UUID);
    expect(body.request_id).toBe(body.correlation_id);
    expect(body.trace_id).toMatch(/^[0-9a-f]{32}$/i);
  };
  function loadInvite({ env = {}, preflight = {} } = {}) {
    const inviteCalls = [];
    const applyCalls = [];
    const environment = {
      EDGE_SUPABASE_URL: 'https://db.example.test',
      EDGE_SUPABASE_ANON_KEY: 'synthetic-anon',
      EDGE_SUPABASE_SECRET_KEY: 'sb_secret_fixture',
      CONSOLE_V2_ORIGIN: CONSOLE_ORIGIN,
      CONSOLE_V2_ALLOWED_ORIGINS: CONSOLE_ALT_ORIGIN,
      PORTAL_ORIGIN: PORTAL_ORIGIN,
      PORTAL_ALLOWED_ORIGINS: PORTAL_ALT_ORIGIN,
      ...env,
    };
    const createClient = () => ({
      auth: {
        admin: {
          inviteUserByEmail: async (email, options) => {
            inviteCalls.push({ email, options });
            return { data: { user: { id: TARGET } }, error: null };
          },
          updateUserById: async () => ({ error: null }),
          createUser: async () => ({ data: { user: { id: TARGET } }, error: null }),
          listUsers: async () => ({ data: { users: [] }, error: null }),
        },
      },
      rpc: async (name, args) => {
        if (name === 'tenant_user_invite_assert_operator_v1') {
          return { data: { organization_id: ORG, organization_name: 'Tenant', actor_user_id: ACTOR }, error: null };
        }
        if (name === 'tenant_user_invite_reserve_v1') {
          const needsSeat = !preflight.existing_user_id && args.p_args.access_scope_type === 'tenant';
          return { data: { ok: true, reservation_id: needsSeat ? 'seat' : null }, error: null };
        }
        if (name === 'tenant_user_invite_seat_finalize_v1') {
          return { data: { ok: true, status: 'finalized' }, error: null };
        }
        if (name === 'tenant_user_invite_resend_assert_v1') {
          return { data: { ok: true }, error: null };
        }
        if (name === 'tenant_user_invite_apply_v1') {
          applyCalls.push(args.p_args);
          if (args.p_args.preflight_only) {
            return { data: { ok: true, existing_user_id: null, ...preflight }, error: null };
          }
          return {
            data: {
              ok: true,
              user_id: args.p_args.auth_user_id,
              invite_redirect_to: args.p_args.invite_redirect_to,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      },
    });
    const { handler } = loadTsModule('tenant-user-invite/index.ts', { env: environment, createClient });
    return {
      inviteCalls,
      applyCalls,
      send: async (body) => {
        const res = await handler(new Request('https://edge.example.test/functions/v1/tenant-user-invite', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer synthetic.user.token' },
          body: JSON.stringify(body),
        }));
        return { status: res.status, body: await res.json() };
      },
    };
  }

  test.each([
    ['client', CLIENT_ID, 'client_admin', `${PORTAL_ORIGIN}/auth/callback`],
    ['sender', SENDER_ID, 'sender_user', `${PORTAL_ORIGIN}/auth/callback`],
    ['tenant', null, 'ops_admin', `${CONSOLE_ORIGIN}/auth/callback`],
    ['platform', null, 'super_admin', `${CONSOLE_ORIGIN}/auth/callback`],
  ])('routes %s invite callback to the target surface and ignores untrusted redirect', async (scope, scopeId, roleKey, expected) => {
    const fn = loadInvite();
    const res = await fn.send({
      email: `${scope}@example.test`,
      full_name: `Test ${scope}`,
      role_key: roleKey,
      access_scope_type: scope,
      ...(scopeId ? { access_scope_id: scopeId } : {}),
      invite_redirect_to: `${ATTACKER_ORIGIN}/auth/callback`,
    });
    expect(res.status).toBe(200);
    expect(fn.inviteCalls[0].options.redirectTo).toBe(expected);
    expect(res.body.result.invite_redirect_to).toBe(expected);
  });

  test('ignores Console V2 redirect sent by Console UI when inviting a Portal client or sender user', async () => {
    for (const [scope, scopeId, roleKey] of [
      ['client', CLIENT_ID, 'client_admin'],
      ['sender', SENDER_ID, 'sender_user'],
    ]) {
      const fn = loadInvite();
      const res = await fn.send({
        email: `${scope}@example.test`,
        full_name: 'Portal User',
        role_key: roleKey,
        access_scope_type: scope,
        access_scope_id: scopeId,
        invite_redirect_to: `${CONSOLE_ORIGIN}/auth/callback`,
      });
      expect(res.status).toBe(200);
      expect(fn.inviteCalls[0].options.redirectTo).toBe(`${PORTAL_ORIGIN}/auth/callback`);
    }
  });

  test('honors allowlisted Portal origin override for Portal invites', async () => {
    const fn = loadInvite();
    const res = await fn.send({
      email: 'client@example.test',
      full_name: 'Client Admin',
      role_key: 'client_admin',
      access_scope_type: 'client',
      access_scope_id: CLIENT_ID,
      invite_redirect_to: `${PORTAL_ALT_ORIGIN}/auth/callback`,
    });
    expect(res.status).toBe(200);
    expect(fn.inviteCalls[0].options.redirectTo).toBe(`${PORTAL_ALT_ORIGIN}/auth/callback`);
  });

  test.each(['client', 'sender'])('fails closed with 503 for %s invite when Portal origin config is missing', async (scope) => {
    const fn = loadInvite({ env: { PORTAL_ORIGIN: '', PORTAL_ALLOWED_ORIGINS: '' } });
    const res = await fn.send({
      email: `${scope}@example.test`,
      full_name: 'Portal User',
      role_key: scope === 'client' ? 'client_admin' : 'sender_user',
      access_scope_type: scope,
      access_scope_id: scope === 'client' ? CLIENT_ID : SENDER_ID,
      invite_redirect_to: `${PORTAL_ORIGIN}/auth/callback`,
    });
    expect(res.status).toBe(503);
    expectUnifiedError(res.body, 'invite_configuration_unavailable');
    expect(fn.inviteCalls).toEqual([]);
    expect(fn.applyCalls).toEqual([]);
  });

  test.each(['tenant', 'platform'])('fails closed with 503 for %s invite when Console V2 origin config is missing', async (scope) => {
    const fn = loadInvite({ env: { CONSOLE_V2_ORIGIN: '', CONSOLE_V2_ALLOWED_ORIGINS: '' } });
    const res = await fn.send({
      email: `${scope}@example.test`,
      full_name: 'Staff User',
      role_key: 'ops_admin',
      access_scope_type: scope,
      invite_redirect_to: `${CONSOLE_ORIGIN}/auth/callback`,
    });
    expect(res.status).toBe(503);
    expectUnifiedError(res.body, 'invite_configuration_unavailable');
    expect(fn.inviteCalls).toEqual([]);
  });

  test('routes resend for an existing Portal user to Portal even if payload omitted access_scope_type', async () => {
    const fn = loadInvite({
      preflight: { existing_user_id: TARGET, existing_access_scope_type: 'sender' },
    });
    const res = await fn.send({
      email: 'existing-sender@example.test',
      full_name: 'Existing Sender',
      role_key: 'sender_user',
      resend_existing_invite: true,
      invite_redirect_to: `${CONSOLE_ORIGIN}/auth/callback`,
    });
    expect(res.status).toBe(200);
    expect(fn.inviteCalls[0].options.redirectTo).toBe(`${PORTAL_ORIGIN}/auth/callback`);
    expect(res.body.result.invite_redirect_to).toBe(`${PORTAL_ORIGIN}/auth/callback`);
  });

  test('refuses unsupported access_scope_type safely with 400 unavailable', async () => {
    const fn = loadInvite();
    const res = await fn.send({
      email: 'bad-scope@example.test',
      full_name: 'Bad Scope',
      role_key: 'ops_admin',
      access_scope_type: 'partner',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('tenant_user_invite_unavailable');
    expect(fn.inviteCalls).toEqual([]);
  });
});

describe('user-password-reset scope-aware callback routing', () => {
  function loadReset({ env = {}, scopeType = 'tenant', requestError = null } = {}) {
    const calls = [];
    const environment = {
      EDGE_SUPABASE_URL: 'https://db.example.test',
      EDGE_SUPABASE_ANON_KEY: 'synthetic-anon',
      EDGE_SUPABASE_SERVICE_ROLE_KEY: 'synthetic.service.key',
      CONSOLE_V2_ORIGIN: CONSOLE_ORIGIN,
      CONSOLE_V2_ALLOWED_ORIGINS: CONSOLE_ALT_ORIGIN,
      PORTAL_ORIGIN: PORTAL_ORIGIN,
      PORTAL_ALLOWED_ORIGINS: PORTAL_ALT_ORIGIN,
      ...env,
    };
    const createClient = (_url, key) => {
      const who = key === environment.EDGE_SUPABASE_SERVICE_ROLE_KEY ? 'service' : 'user';
      return {
        rpc: async (name, args) => {
          calls.push([who, name, args]);
          if (name === 'complete_password_reset_v1') return { error: null };
          if (requestError) return { error: requestError };
          return {
            data: {
              ok: true,
              password_reset_intent_id: 'intent-1',
              email: 'person@example.test',
              access_scope_type: scopeType,
              sessions_ended: 1,
            },
            error: null,
          };
        },
        auth: {
          resetPasswordForEmail: async (email, options) => {
            calls.push([who, 'resetPasswordForEmail', email, options]);
            return { error: null };
          },
        },
      };
    };
    const { handler } = loadTsModule('user-password-reset/index.ts', { env: environment, createClient });
    return {
      calls,
      send: async (body, token = 'operator-jwt') => {
        const res = await handler(new Request('https://edge.example.test/functions/v1/user-password-reset', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        }));
        return { status: res.status, body: await res.json() };
      },
    };
  }

  test.each([
    ['client', `${PORTAL_ORIGIN}/auth/callback`],
    ['sender', `${PORTAL_ORIGIN}/auth/callback`],
    ['tenant', `${CONSOLE_ORIGIN}/auth/callback`],
    ['platform', `${CONSOLE_ORIGIN}/auth/callback`],
  ])('routes %s password reset callback to target surface and ignores untrusted redirect', async (scope, expected) => {
    const app = loadReset({ scopeType: scope });
    const res = await app.send({
      target_user_id: TARGET,
      reason: 'Lost device',
      redirect_to: `${ATTACKER_ORIGIN}/auth/callback`,
    });
    expect(res.status).toBe(200);
    expect(app.calls[1]).toEqual(['service', 'resetPasswordForEmail', 'person@example.test', { redirectTo: expected }]);
  });

  test('ignores Console V2 redirect_to when resetting a Portal client or sender user', async () => {
    for (const scope of ['client', 'sender']) {
      const app = loadReset({ scopeType: scope });
      const res = await app.send({
        target_user_id: TARGET,
        reason: 'Account recovery',
        redirect_to: `${CONSOLE_ORIGIN}/auth/callback`,
      });
      expect(res.status).toBe(200);
      expect(app.calls[1]).toEqual([
        'service',
        'resetPasswordForEmail',
        'person@example.test',
        { redirectTo: `${PORTAL_ORIGIN}/auth/callback` },
      ]);
    }
  });

  test('honors allowlisted Portal origin override for Portal password resets', async () => {
    const app = loadReset({ scopeType: 'client' });
    const res = await app.send({
      target_user_id: TARGET,
      reason: 'Account recovery',
      redirect_to: `${PORTAL_ALT_ORIGIN}/auth/callback`,
    });
    expect(res.status).toBe(200);
    expect(app.calls[1]).toEqual([
      'service',
      'resetPasswordForEmail',
      'person@example.test',
      { redirectTo: `${PORTAL_ALT_ORIGIN}/auth/callback` },
    ]);
  });

  test.each(['client', 'sender'])('fails closed with 503 before revoking sessions when Portal origin is missing for %s target', async (scope) => {
    const app = loadReset({
      scopeType: scope,
      env: { PORTAL_ORIGIN: '', PORTAL_ALLOWED_ORIGINS: '' },
    });
    const res = await app.send({
      target_user_id: TARGET,
      reason: 'Lost device',
      redirect_to: `${PORTAL_ORIGIN}/auth/callback`,
    });
    expect(res.status).toBe(503);
    expectEdgeError(res.body, 'password_reset_configuration_unavailable');
    expect(app.calls).toEqual([]);
  });

  test.each(['tenant', 'platform'])('fails closed with 503 before revoking sessions when Console V2 origin is missing for %s target', async (scope) => {
    const app = loadReset({
      scopeType: scope,
      env: { CONSOLE_V2_ORIGIN: '', CONSOLE_V2_ALLOWED_ORIGINS: '' },
    });
    const res = await app.send({
      target_user_id: TARGET,
      reason: 'Lost device',
      redirect_to: `${CONSOLE_ORIGIN}/auth/callback`,
    });
    expect(res.status).toBe(503);
    expectEdgeError(res.body, 'password_reset_configuration_unavailable');
    expect(app.calls).toEqual([]);
  });

  test('does not leak Portal vs Console target scope or touch DB when caller is unauthorized and PORTAL_ORIGIN is missing', async () => {
    for (const scopeType of ['client', 'tenant']) {
      const app = loadReset({
        scopeType,
        requestError: { code: '42501' },
        env: { PORTAL_ORIGIN: '', PORTAL_ALLOWED_ORIGINS: '' },
      });
      const res = await app.send({ target_user_id: TARGET, reason: 'Probe' });
      expect(res.status).toBe(503);
      expectEdgeError(res.body, 'password_reset_configuration_unavailable');
      expect(app.calls).toEqual([]);
    }
  });

  test('fails closed when force_password_reset_v1 omits access_scope_type', async () => {
    const app = loadReset({ scopeType: '' });
    const res = await app.send({ target_user_id: TARGET, reason: 'Lost device' });
    expect(res.status).toBe(503);
    expectEdgeError(res.body, 'password_reset_configuration_unavailable');
    expect(app.calls).toHaveLength(2);
    expect(app.calls[1][1]).toBe('complete_password_reset_v1');
  });
});
