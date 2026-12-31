const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ts = require('typescript');

const functionsRoot = path.resolve(__dirname, '../../../supabase/functions');
const compiled = ts.transpileModule(fs.readFileSync(path.join(functionsRoot, 'user-password-reset/index.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const target = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';
const consoleOrigin = 'https://console.example.test';
const portalOrigin = 'https://portal.example.test';
const redirect = `${consoleOrigin}/auth/callback`;
const portalRedirect = `${portalOrigin}/auth/callback`;
const env = {
  EDGE_SUPABASE_URL: 'https://db.example.test',
  EDGE_SUPABASE_ANON_KEY: 'synthetic-anon',
  EDGE_SUPABASE_SERVICE_ROLE_KEY: 'synthetic.service.key',
  CONSOLE_V2_ORIGIN: consoleOrigin,
  PORTAL_ORIGIN: portalOrigin,
};

function load({ requestError = null, sendError = null, sendThrows = false, completeError = null, envOverrides = {}, scopeType = 'tenant' } = {}) {
  const effectiveEnv = { ...env, ...envOverrides };
  const calls = [];
  const logs = [];
  let handler;
  const createClient = (_url, key, config) => {
    const who = key === env.EDGE_SUPABASE_SERVICE_ROLE_KEY ? 'service' : config.global.headers.Authorization;
    return {
      rpc: async (name, args) => {
        calls.push([who, name, args]);
        if (name === 'complete_password_reset_v1') return { error: completeError };
        return requestError ? { error: requestError } : { data: {
          ok: true, password_reset_intent_id: 'intent-1', email: 'person@example.test', access_scope_type: scopeType, sessions_ended: 2,
        } };
      },
      auth: { resetPasswordForEmail: async (email, options) => {
        calls.push([who, 'email', email, options]);
        if (sendThrows) throw new Error('offline');
        return { error: sendError };
      } },
    };
  };
  const moduleCache = new Map();
  const sandbox = vm.createContext({
    Request, Response, URL, console: { error: () => {} }, Deno: { serve: (fn) => { handler = fn; } },
  });
  const loadShared = (filename) => {
    const resolved = path.resolve(filename);
    if (moduleCache.has(resolved)) return moduleCache.get(resolved).exports;
    const mod = { exports: {} };
    moduleCache.set(resolved, mod);
    const code = ts.transpileModule(fs.readFileSync(resolved, 'utf8'), {
      fileName: resolved.replace(/\.mjs$/, '.ts'),
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    vm.runInContext(`(function(require,module,exports){${code}\n})`, sandbox)((specifier) => {
      return loadShared(path.resolve(path.dirname(resolved), specifier));
    }, mod, mod.exports);
    return mod.exports;
  };
  vm.runInContext(`(function(require,exports){${compiled}\n})`, sandbox)((specifier) => {
    if (specifier.startsWith('npm:')) return { createClient };
    if (specifier === './_shared/mod.mjs') return {
      withEdgeResponseContext: (handler) => handler,
      logStructured: (level, event, context) => { logs.push({ level, event, context }); },
      resolveCorrelationId: (req) => req.headers.get('x-correlation-id') || '550e8400-e29b-41d4-a716-446655440000',
      resolveTraceContext: (_req, correlationId) => {
        const traceId = correlationId.replaceAll('-', '');
        return {
          trace_id: traceId,
          span_id: '00f067aa0ba902b7',
          traceparent: `00-${traceId}-00f067aa0ba902b7-01`,
          tracestate: null,
        };
      },
      extractToken: (req) => req.headers.get('authorization')?.replace(/^Bearer /, '') || '',
      parseRequestBody: async (req) => ({ json: await req.json() }),
      readEnv: (key) => effectiveEnv[key] || '',
    };
    if (specifier.startsWith('./_shared/')) {
      return loadShared(path.join(functionsRoot, specifier));
    }
    throw new Error(`Unexpected import: ${specifier}`);
  }, {});
  const sendRaw = async (body, token = 'operator', extraHeaders = {}) => {
    const response = await handler(new Request('https://edge.example.test/', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  const send = async (body, token = 'operator') => {
    const { status, body: jsonBody } = await sendRaw(body, token);
    return { status, body: jsonBody };
  };
  return { calls, logs, send, sendRaw };
}

const valid = { target_user_id: target, reason: 'Lost laptop', redirect_to: redirect, email: 'attacker@example.test' };

describe('user-password-reset', () => {
  test('checks the operator first, then sends the email to the address the database returned', async () => {
    const app = load();
    const result = await app.send(valid);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, email_sent: true, sessions_ended: 2, password_reset_intent_id: 'intent-1' });
    expect(JSON.parse(JSON.stringify(app.calls))).toEqual([
      ['Bearer operator', 'force_password_reset_v1', { p_args: { target_user_id: target, reason: 'Lost laptop' } }],
      ['service', 'email', 'person@example.test', { redirectTo: redirect }],
      ['service', 'complete_password_reset_v1', { p_intent_id: 'intent-1', p_email_sent: true, p_error_code: null }],
    ]);
  });

  test.each([
    ['42501', 403, 'password_reset_forbidden'],
    ['PT429', 429, 'password_reset_rate_limited'],
    ['PT401', 401, 'session_revoked'],
    ['22023', 409, 'active_user_required'],
  ])('refusal %s sends nothing and never uses the service key', async (code, status, expected) => {
    const app = load({ requestError: { code } });
    const result = await app.send(valid);
    expect(result).toEqual({ status, body: { ok: false, error: { code: expected } } });
    expect(app.calls).toHaveLength(1);
  });

  test.each([
    [{ sendError: { code: 'over_email_send_rate_limit' } }, 'over_email_send_rate_limit'],
    [{ sendError: { status: 500 } }, 'auth_500'],
    [{ sendThrows: true }, 'auth_unavailable'],
  ])('records and reports a failed email (%j)', async (options, errorCode) => {
    const app = load(options);
    const result = await app.send(valid);
    expect(result.body).toMatchObject({ ok: true, email_sent: false, error_code: errorCode });
    expect(app.calls.at(-1)[2]).toMatchObject({ p_email_sent: false, p_error_code: errorCode });
  });

  test('does not claim success when the result could not be recorded', async () => {
    const app = load({ completeError: { code: '23503' } });
    const cid = '11111111-2222-4333-8444-555555555555';
    const result = await app.sendRaw(valid, 'operator', { 'x-correlation-id': cid });
    expect({ status: result.status, body: result.body }).toEqual({
      status: 502,
      body: { ok: false, error: { code: 'password_reset_not_recorded' } },
    });
    expect(result.headers.get('x-correlation-id')).toBe(cid);
    expect(result.headers.get('traceparent')).toMatch(new RegExp(`^00-${cid.replaceAll('-', '')}-[0-9a-f]{16}-01$`));
    expect(app.logs).toEqual([
      {
        level: 'error',
        event: 'user_password_reset_not_recorded',
        context: {
          service: 'user-password-reset',
          correlation_id: cid,
          trace_id: cid.replaceAll('-', ''),
          span_id: '00f067aa0ba902b7',
          password_reset_intent_id: 'intent-1',
          target_user_id: target,
          error_code: '23503',
        },
      },
    ]);
    expect(JSON.stringify(app.logs)).not.toContain('person@example.test');
  });

  test.each([
    [{ ...valid, target_user_id: 'x' }, 400, 'target_user_id_required'],
    [{ ...valid, reason: ' ' }, 400, 'reason_required'],
  ])('refuses invalid input before any call (%j)', async (body, status, code) => {
    const app = load();
    expect(await app.send(body)).toEqual({ status, body: { ok: false, error: { code } } });
    expect(app.calls).toEqual([]);
  });

  test('ignores caller redirect_to and pins redirect to CONSOLE_V2_ORIGIN for tenant/platform scopes', async () => {
    for (const scopeType of ['tenant', 'platform']) {
      const app = load({ scopeType });
      const result = await app.send({ ...valid, redirect_to: 'https://attacker.example/auth/callback' });
      expect(result.status).toBe(200);
      expect(app.calls[1]).toEqual(['service', 'email', 'person@example.test', { redirectTo: redirect }]);
    }
  });

  test.each(['client', 'sender'])('routes %s password resets to PORTAL_ORIGIN and ignores Console V2 redirect_to', async (scopeType) => {
    const app = load({ scopeType });
    const result = await app.send({ ...valid, redirect_to: redirect });
    expect(result.status).toBe(200);
    expect(app.calls[1]).toEqual(['service', 'email', 'person@example.test', { redirectTo: portalRedirect }]);
  });

  test.each([
    ['missing CONSOLE_V2_ORIGIN and PORTAL_ORIGIN', { CONSOLE_V2_ORIGIN: '', PORTAL_ORIGIN: '' }],
    ['non-HTTPS CONSOLE_V2_ORIGIN', { CONSOLE_V2_ORIGIN: 'http://console.example.test', PORTAL_ORIGIN: portalOrigin }],
    ['missing PORTAL_ORIGIN with valid CONSOLE_V2_ORIGIN', { CONSOLE_V2_ORIGIN: consoleOrigin, PORTAL_ORIGIN: '' }],
    ['non-HTTPS PORTAL_ORIGIN with valid CONSOLE_V2_ORIGIN', { CONSOLE_V2_ORIGIN: consoleOrigin, PORTAL_ORIGIN: 'http://portal.example.test' }],
  ])('fails closed before calling force_password_reset_v1 when callback configuration is incomplete (%s)', async (_label, envOverrides) => {
    const app = load({ envOverrides });
    expect(await app.send(valid)).toEqual({ status: 503, body: { ok: false, error: { code: 'password_reset_configuration_unavailable' } } });
    expect(app.calls).toEqual([]);
  });

  test('needs a bearer token', async () => {
    const app = load();
    expect((await app.send(valid, '')).status).toBe(401);
    expect(app.calls).toEqual([]);
  });
});
