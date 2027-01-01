const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ts = require('typescript');

const requestId = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';
const correlationId = '550e8400-e29b-41d4-a716-446655440627';
const reviewerId = '22222222-2222-4222-8222-222222222222';

function loadHandler() {
  const source = fs.readFileSync(
    path.resolve(__dirname, '../../../supabase/functions/tenant-signup-review/index.ts'),
    'utf8',
  );
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  let handler;
  const approveTenantSignupRequest = jest.fn(async () => ({
    ok: true,
    status: 'approved',
    organization_id: '33333333-3333-4333-8333-333333333333',
    user_id: '44444444-4444-4444-8444-444444444444',
  }));
  const userRpc = jest.fn(async () => ({ data: { user_id: reviewerId } }));
  const createClient = jest.fn((_url, _key, config) => ({
    rpc: config.global.headers.Authorization ? userRpc : jest.fn(),
  }));
  const shared = {
    withEdgeResponseContext: handler => handler,
    createEdgeResponseContext: req => ({
      correlationId: req.headers.get('x-correlation-id') || correlationId,
      json: (status, body) => new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
      empty: status => new Response(null, { status }),
    }),
    extractToken: req => req.headers.get('authorization')?.replace(/^Bearer /, '') || '',
    parseRequestBody: async req => ({ json: await req.json() }),
    readEnv: key => ({
      EDGE_SUPABASE_URL: 'https://db.example.test',
      EDGE_SUPABASE_ANON_KEY: 'synthetic-anon',
      EDGE_SUPABASE_SECRET_KEY: 'sb_secret_fixture',
    })[key] || '',
  };
  const cors = {
    AUTHENTICATED_BROWSER_CORS_HEADERS: ['authorization', 'content-type'],
    resolveCorsPolicy: () => ({
      headers: {},
      isCorsRequest: false,
      allowed: true,
    }),
  };
  const signup = {
    approveTenantSignupRequest,
    asString: value => typeof value === 'string' ? value.trim() : '',
    loadTenantSignupPolicy: jest.fn(),
    normalizeHostedRedirectUrl: value => value,
  };

  vm.runInNewContext(`(function(require,exports){${compiled}\n})`, {
    Request,
    Response,
    Deno: { serve: fn => { handler = fn; } },
  })(specifier => {
    if (specifier.startsWith('npm:')) return { createClient };
    if (specifier === './_shared/mod.mjs') return shared;
    if (specifier === './_shared/cors.mjs') return cors;
    if (specifier === './_shared/tenant_signup.ts') return signup;
    throw new Error(`Unexpected import: ${specifier}`);
  }, {});

  return {
    approveTenantSignupRequest,
    send: payload => handler(new Request('https://edge.example.test/review', {
      method: 'POST',
      headers: {
        authorization: 'Bearer synthetic-reviewer',
        'content-type': 'application/json',
        'x-correlation-id': correlationId,
      },
      body: JSON.stringify(payload),
    })),
  };
}

describe('tenant signup review approval handler', () => {
  test('completes an approved decision and passes the response correlation ID to provisioning', async () => {
    const app = loadHandler();

    const response = await app.send({
      request_id: requestId,
      decision: 'approved',
      reason: 'Approved by handler regression test',
      invite_redirect_to: 'https://example.com/auth/callback',
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      decision: 'approved',
      result: { ok: true, status: 'approved' },
    });
    expect(app.approveTenantSignupRequest).toHaveBeenCalledWith(expect.objectContaining({
      requestId,
      reviewerUserId: reviewerId,
      correlationId,
      decisionReason: 'Approved by handler regression test',
    }));
  });
});
