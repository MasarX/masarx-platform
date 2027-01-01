const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ts = require('typescript');
const { webcrypto } = require('crypto');
const root = path.resolve(__dirname, '../../../supabase/functions');
const compiledCache = new Map();
const ID = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';
const HOSTED = 'https://landing.example.test';
const LOCAL = 'http://127.0.0.1:5199';
const facades = [
  ['marketing-lead-intake', 'MARKETING_CORS_ALLOW_ORIGINS'],
  ['public-shipment-tracking', 'PUBLIC_TRACKING_CORS_ALLOW_ORIGINS'],
  ['tenant-signup-intake', 'TENANT_SIGNUP_CORS_ALLOW_ORIGINS'],
  ['driver-signup-intake', 'DRIVER_SIGNUP_CORS_ALLOW_ORIGINS'],
  ['driver-application-status', 'DRIVER_SIGNUP_CORS_ALLOW_ORIGINS'],
];

// Execute real entrypoints and local modules; only environment, Supabase client,
// and fetch boundaries are substituted. No native JWT verification is claimed.
function loadHandler(name, { env = {}, createResult = {}, approvalResult = {}, policy = {},
  entryResult = { ok: true, organization_id: ID, organization_slug: 'owned-entry-org' } } = {}) {
  const environment = {
    EDGE_SUPABASE_URL: 'https://db.example.test',
    EDGE_SUPABASE_ANON_KEY: 'fixture.anon.jwt',
    EDGE_SUPABASE_SECRET_KEY: 'sb_secret_fixture',
    MARKETING_CORS_ALLOW_ORIGINS: HOSTED,
    API_GATEWAY_CORS_ALLOW_ORIGINS: HOSTED,
    MARKETING_IP_HASH_SALT: 'fixture-salt',
    ...env,
  };
  const calls = [];
  const clients = [];
  const rpc = async (name, input) => {
    calls.push({ kind: 'rpc', name, input });
    if (name === 'marketplace_public_entry_resolve_v1') return { data: entryResult, error: null };
    if (name === 'tenant_signup_policy_v1' || name === 'marketplace_compliance_policy_v1') {
      return { data: { enabled: true, turnstile: { required: false }, onboarding: { invite_redirect_to: 'https://console.example.test/invite' }, ...policy }, error: null };
    }
    if (name === 'marketplace_participant_request_get_v1') return { data: { id: ID, status: 'pending', requested_participant_type_key: 'freelancer_driver', email: 'person@example.test', full_name: 'Person', organization_name: 'Example' }, error: null };
    if (name === 'tenant_signup_request_create_v1') return { data: { ok: true, id: ID, ...createResult }, error: null };
    if (name === 'tenant_signup_review_apply_v1') return { data: { ok: true, status: 'approved', ...approvalResult }, error: null };
    if (['marketplace_participant_request_create_v1', 'marketplace_application_status_by_token_v1',
      'driver_application_rate_limit_v1', 'public_tracking_session_v1', 'public_tracking_lookup_v1'].includes(name)) {
      return { data: { ok: true, id: ID, status: 'pending' }, error: null };
    }
    throw new Error('Unexpected RPC: ' + name);
  };
  const serviceClient = {
    rpc,
    from: table => {
      const query = { select: () => query, eq: () => query, maybeSingle: async () => {
        calls.push({ kind: 'table', table });
        return { data: { id: ID, status: 'pending', email: 'person@example.test', full_name: 'Person', organization_name: 'Example' }, error: null };
      } };
      return query;
    },
    auth: { admin: {
      inviteUserByEmail: async (email, options) => {
        calls.push({ kind: 'invite', email, options });
        return { data: { user: { id: ID } }, error: null };
      },
    } },
  };
  let handler;
  const errorLogs = [];
  const sandbox = vm.createContext({
    Request, Response, Headers, URL, URLSearchParams, TextEncoder, TextDecoder,
    AbortController, AbortSignal, performance, crypto: webcrypto, setTimeout, clearTimeout, btoa, atob,
    console: { log() {}, warn() {}, error(line) { errorLogs.push(line); } },
    Deno: { env: { get: key => environment[key] }, serve: fn => { handler = fn; } },
    fetch: async (url, options = {}) => {
      calls.push({ kind: 'fetch', url: String(url), options });
      if (String(url) === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
        return Response.json({ success: true, hostname: '', metadata: { result_with_testing_key: true } });
      }
      if (String(url).startsWith('https://db.example.test/rest/v1/rpc/')) {
        return Response.json({ ok: true, id: ID });
      }
      throw new Error('Unexpected network request');
    },
  });
  const cache = new Map();
  function load(filename) {
    const resolved = path.resolve(filename);
    if (!resolved.startsWith(root + path.sep)) throw new Error('Unexpected module path');
    if (cache.has(resolved)) return cache.get(resolved).exports;
    const module = { exports: {} };
    cache.set(resolved, module);
    if (!compiledCache.has(resolved)) compiledCache.set(resolved, ts.transpileModule(fs.readFileSync(resolved, 'utf8'), {
      fileName: resolved.replace(/\.mjs$/, '.ts'),
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText);
    const compiled = compiledCache.get(resolved);
    const execute = vm.runInContext('(function(require,module,exports){\n' + compiled + '\n})', sandbox, { filename: resolved, timeout: 1000 });
    execute(specifier => {
      if (specifier === 'npm:@supabase/supabase-js@2.119.0') return {
        createClient: (...args) => { clients.push(args); return serviceClient; },
      };
      if (!specifier.startsWith('.')) throw new Error('Unexpected external module: ' + specifier);
      return load(path.resolve(path.dirname(resolved), specifier));
    }, module, module.exports);
    return module.exports;
  }
  load(path.join(root, name, 'index.ts'));
  if (typeof handler !== 'function') throw new Error('Production handler not registered');
  return { handler, calls, clients, load, serviceClient, errorLogs };
}

function request(name, { origin = HOSTED, base = 'https://edge.example.test', method = 'POST', headers = {}, body = {} } = {}) {
  const suffix = name === 'public-shipment-tracking' ? '/session' : '';
  return new Request(base + '/functions/v1/' + name + suffix, {
    method,
    headers: { ...(origin ? { origin } : {}), 'content-type': 'application/json', 'x-real-ip': '203.0.113.4', ...headers },
    ...(['POST', 'PUT', 'PATCH'].includes(method) ? { body: JSON.stringify({ email: 'person@example.test', company: 'Example', full_name: 'Person', organization_name: 'Example', token: ID, ...body }) } : {}),
  });
}

describe('request body limit', () => {
  const marketingJwt = ['e30', Buffer.from(JSON.stringify({ role: 'edge_marketing_role' })).toString('base64url'), 'fixture'].join('.');
  test.each([
    ...facades.map(([name, origins]) => [name, 65, { [origins]: HOSTED }]),
    ['tenant-signup-review', 17, {}],
    ['marketplace-participant-review', 17, {}],
    ['tenant-signup-console-request', 17, {}],
    ['tenant-user-invite', 17, {}],
  ])('%s answers 413 to a %i KB body before any database or network call', async (name, kilobytes, env) => {
    const app = loadHandler(name, { env: { MARKETING_DB_JWT: marketingJwt, ...env } });
    const response = await app.handler(request(name, {
      headers: { authorization: 'Bearer fixture.user.jwt' },
      body: { notes: 'x'.repeat(kilobytes * 1024) },
    }));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'payload_too_large' } });
    expect(app.calls).toEqual([]);
  });
});

describe('driver public entry routing', () => {
  test.each([null, [], 'scalar', false, {ok:false}, {ok:true}, {ok:true,organization_id:'bad',organization_slug:'owned'}])('rejects malformed or denied entry %j', async entryResult => {
    const app=loadHandler('driver-signup-intake',{entryResult});
    const response=await app.handler(request('driver-signup-intake',{body:{entry_key:'owned-entry'}}));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({error:{code:'public_entry_not_allowed'}});
    expect(app.calls.some(c=>c.name==='marketplace_participant_request_create_v1')).toBe(false);
  });
  test.each(['organization_id','requested_organization_id','organization_slug'])('rejects conflicting %s', async key=>{
    const app=loadHandler('driver-signup-intake');
    const response=await app.handler(request('driver-signup-intake',{body:{entry_key:'owned-entry',[key]:'foreign'}}));
    expect(response.status).toBe(403);
    expect(app.calls.some(c=>c.name==='marketplace_participant_request_create_v1')).toBe(false);
  });
  test('uses mapped tenant for compliance and pending sink without provisioning',async()=>{
    const app=loadHandler('driver-signup-intake');
    const response=await app.handler(request('driver-signup-intake',{body:{entry_key:'owned-entry'}}));
    expect(response.status).toBe(200);
    expect(app.calls).toContainEqual({kind:'rpc',name:'marketplace_public_entry_resolve_v1',
      input:{p_entry_key:'owned-entry',p_participant_type_key:'freelancer_driver'}});
    expect(app.calls).toContainEqual({kind:'rpc',name:'marketplace_compliance_policy_v1',
      input:{p_context:{participant_type_key:'freelancer_driver',organization_id:ID}}});
    expect(app.calls.find(c=>c.name==='marketplace_participant_request_create_v1').input)
      .toMatchObject({p_requested_organization_id:ID,p_organization_slug:'owned-entry-org',p_requested_by_user_id:null});
    expect(app.calls.some(c=>c.kind==='invite')).toBe(false);
  });
  test('valid entry still reaches mandatory Turnstile denial',async()=>{
    const app=loadHandler('driver-signup-intake',{policy:{turnstile:{required:true}}});
    const response=await app.handler(request('driver-signup-intake',{body:{entry_key:'owned-entry'}}));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({error:{code:'turnstile_required'}});
    expect(app.calls.some(c=>c.name==='marketplace_participant_request_create_v1')).toBe(false);
  });
});

describe('driver status sanitized failure diagnostics', () => {
  const ATTEMPT = '0b0e7f5e-52ef-4f3a-9d0f-3f0f3f6c2a11';
  test.each([
    [true, 'email', 'rejected'],
    [true, 'phone', 'approved'],
    [true, 'employee_or_contractor_id', 'pending'],
    [true, 'PRIVATE_customer_contact', 'pending'],
    ['true', 'email', 'pending'],
  ])('driver intake answers a match like a new application (%s,%s,%s)', async (deduped, reason, status) => {
    const app = loadHandler('driver-signup-intake', { env: {
      DRIVER_SIGNUP_CORS_ALLOW_ORIGINS: HOSTED,
      DRIVER_SIGNUP_IP_HASH_SALT: 'fixture-driver-salt',
    } });
    const originalRpc = app.serviceClient.rpc;
    const createCalls = [];
    app.serviceClient.rpc = async (name, input) => {
      if (name !== 'marketplace_participant_request_create_v1') return originalRpc(name, input);
      createCalls.push(input);
      return { data: { ok: true, id: ID, status, deduped, attempt_id: ATTEMPT,
        dedupe_reason: reason, application_status_token: 'fixture-status-token' }, error: null };
    };
    const response = await app.handler(request('driver-signup-intake'));
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(HOSTED);
    expect(await response.json()).toMatchObject({ ok: true, id: ATTEMPT, status: 'pending', deduped: false,
      dedupe_reason: '', application_status_token: '' });
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]).toMatchObject({ p_requested_participant_type_key: 'freelancer_driver',
      p_requested_organization_id: ID, p_requested_by_user_id: null, p_turnstile_verified: false });
    expect(createCalls[0].p_ip_hash).toMatch(/^[a-f0-9]{64}$/);
  });

  test('driver intake returns the id and status token of a new application', async () => {
    const app = loadHandler('driver-signup-intake');
    const originalRpc = app.serviceClient.rpc;
    app.serviceClient.rpc = async (name, input) => name !== 'marketplace_participant_request_create_v1'
      ? originalRpc(name, input)
      : { data: { ok: true, id: ID, status: 'pending', application_status_token: 'fixture-status-token' }, error: null };
    const response = await app.handler(request('driver-signup-intake'));
    expect(await response.json()).toMatchObject({ ok: true, id: ID, status: 'pending', deduped: false,
      dedupe_reason: '', application_status_token: 'fixture-status-token' });
  });

  test.each([
    [{data:null,error:{code:'42501',message:'PRIVATE',details:'PRIVATE'}},400,'rpc_error','42501','absent',false,false],
    [{data:null,error:{code:'PRIVATE',message:'PRIVATE'}},400,'rpc_error','unclassified','absent',false,false],
    [{data:[],error:null},400,'result_contract','unclassified','array',false,false],
    [{data:{ok:true,status:'PRIVATE'},error:null},400,'result_contract','unclassified','object',true,false],
    [{data:{ok:false,error:{code:'request_not_found'}},error:null},404,'result_contract','unclassified','object',false,false],
  ])('classifies failure without disclosing RPC data (case %#)', async (rpcResult,status,category,code,shape,ok,allowed) => {
    const app=loadHandler('driver-application-status');
    app.serviceClient.rpc=async(name)=>name==='driver_application_rate_limit_v1'?{data:{ok:true},error:null}:rpcResult;
    const response=await app.handler(request('driver-application-status'));
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ok:false,error:{code:status===404?'request_not_found':'request_failed'}});
    expect(app.errorLogs).toHaveLength(1);
    expect(app.errorLogs[0]).not.toContain('PRIVATE');
    expect(app.errorLogs[0]).not.toContain(ID);
    expect(JSON.parse(app.errorLogs[0])).toMatchObject({event:'driver_application_status_readback_failed',
      failure_category:category,rpc_error_code:code,result_shape:shape,result_ok:ok,status_allowed:allowed});
  });
  test('successful pending status stays200 without a failure log', async () => {
    const app=loadHandler('driver-application-status');
    const response=await app.handler(request('driver-application-status'));
    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe('pending');
    expect(app.errorLogs).toEqual([]);
  });
});

describe.each(facades)('%s browser-only CORS entrypoint', (name, envKey) => {
  test.each([
    ['missing origin', { origin: '' }, {}, 403, 'origin_required'],
    ['credential origin', { origin: (['https',":","/","/",'u',":",'p',"@",'landing.example.test'].join("")) }, {}, 403, 'origin_not_allowed'],
    ['path origin', { origin: HOSTED + '/path' }, {}, 403, 'origin_not_allowed'],
    ['denied origin', { origin: 'https://evil.example.test' }, {}, 403, 'origin_not_allowed'],
    ['HTTP hosted config', {}, { [envKey]: 'http://landing.example.test' }, 500, 'server_misconfigured'],
    ['wildcard config', {}, { [envKey]: '*' }, 500, 'server_misconfigured'],
    ['credential config', {}, { [envKey]: (['https',":","/","/",'u',":",'p',"@",'landing.example.test'].join("")) }, 500, 'server_misconfigured'],
    ['path config', {}, { [envKey]: HOSTED + '/path' }, 500, 'server_misconfigured'],
    ['invalid config', {}, { [envKey]: 'not-an-origin' }, 500, 'server_misconfigured'],
    ['missing config', {}, { MARKETING_CORS_ALLOW_ORIGINS: '', [envKey]: '' }, 500, 'server_misconfigured'],
    ['local Origin spoof', { origin: LOCAL }, { PUBLIC_EDGE_LOCAL_QA_ENABLED: '1', PUBLIC_EDGE_LOCAL_CORS_ALLOW_ORIGINS: LOCAL }, 403, 'origin_not_allowed'],
    ['local Host spoof', { origin: LOCAL, headers: { host: '127.0.0.1', 'x-forwarded-host': 'localhost' } }, { PUBLIC_EDGE_LOCAL_QA_ENABLED: '1', PUBLIC_EDGE_LOCAL_CORS_ALLOW_ORIGINS: LOCAL }, 403, 'origin_not_allowed'],
    ['local flag absent', { origin: LOCAL, base: 'http://127.0.0.1:54321' }, { PUBLIC_EDGE_LOCAL_CORS_ALLOW_ORIGINS: LOCAL }, 403, 'origin_not_allowed'],
    ['unlisted local origin', { origin: 'http://127.0.0.1:5299', base: 'http://127.0.0.1:54321' }, { PUBLIC_EDGE_LOCAL_QA_ENABLED: '1', PUBLIC_EDGE_LOCAL_CORS_ALLOW_ORIGINS: LOCAL }, 403, 'origin_not_allowed'],
    ['malformed hosted not rescued locally', { origin: LOCAL, base: 'http://127.0.0.1:54321' }, { [envKey]: '*', PUBLIC_EDGE_LOCAL_QA_ENABLED: '1', PUBLIC_EDGE_LOCAL_CORS_ALLOW_ORIGINS: LOCAL }, 500, 'server_misconfigured'],
    ['preflight method', { method: 'OPTIONS', headers: { 'access-control-request-method': 'DELETE' } }, {}, 403, 'method_not_allowed'],
    ['preflight header', { method: 'OPTIONS', headers: { 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-unapproved' } }, {}, 403, 'headers_not_allowed'],
  ])('rejects %s before business effects', async (_label, options, env, status, code) => {
    const app = loadHandler(name, { env });
    const response = await app.handler(request(name, options));
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ ok: false, error: { code } });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(app.calls).toEqual([]);
    expect(app.clients).toEqual([]);
  });

  test.each([
    ['hosted', HOSTED, 'https://edge.example.test', {}],
    ['leased local', LOCAL, 'http://127.0.0.1:54321', { PUBLIC_EDGE_LOCAL_QA_ENABLED: '1', PUBLIC_EDGE_LOCAL_CORS_ALLOW_ORIGINS: LOCAL }],
  ])('accepts configured %s preflight', async (_label, origin, base, env) => {
    const app = loadHandler(name, { env });
    const response = await app.handler(request(name, { origin, base, method: 'OPTIONS', headers: {
      'access-control-request-method': 'POST', 'access-control-request-headers': 'accept, content-type, apikey',
    } }));
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe(origin);
    expect(response.headers.get('vary')).toContain('Access-Control-Request-Headers');
    expect(app.calls).toEqual([]);
  });

  test('accepted hosted POST retains current RPC and service-key/API-schema path', async () => {
    const dedicatedToken = ['e30', Buffer.from(JSON.stringify({ role: 'edge_marketing_role' })).toString('base64url'), 'fixture'].join('.');
    const app = loadHandler(name, name === 'marketing-lead-intake' ? { env: { MARKETING_DB_JWT: dedicatedToken } } : {});
    const response = await app.handler(request(name));
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(HOSTED);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await response.json()).ok).toBe(true);
    if (name === 'marketing-lead-intake') {
      const call = app.calls.find(call => call.kind === 'fetch');
      expect(call.url).toContain('/marketing_lead_request_create_v1');
      expect(call.options.headers.authorization).toBe(`Bearer ${dedicatedToken}`);
    } else {
      expect(app.clients[0][2]).toMatchObject({ db: { schema: 'api' }, global: { headers: { apikey: 'sb_secret_fixture' } } });
      expect(app.calls.some(call => call.kind === 'rpc')).toBe(true);
    }
  });
});

describe('local fallback authority and tenant response contract', () => {
  test.each(['marketing-lead-intake', 'public-shipment-tracking', 'tenant-signup-intake'])(
    '%s cannot use local IP/salt fallback for accepted hosted origin on loopback URL', async name => {
      const app = loadHandler(name, { env: { MARKETING_IP_HASH_SALT: '', PUBLIC_EDGE_LOCAL_QA_ENABLED: '1', PUBLIC_EDGE_LOCAL_CORS_ALLOW_ORIGINS: LOCAL } });
      const response = await app.handler(request(name, { base: 'http://127.0.0.1:54321', headers: { 'x-real-ip': '' } }));
      expect(response.status).toBe(500);
      expect((await response.json()).error.code).toBe('server_misconfigured');
      expect(app.calls.filter(call => call.kind === 'fetch')).toEqual([]);
    },
  );

  test('marketing exact local test tuple still avoids Siteverify', async () => {
    const name = 'marketing-lead-intake';
    const app = loadHandler(name, { env: { MARKETING_IP_HASH_SALT: '', PUBLIC_EDGE_LOCAL_QA_ENABLED: '1', PUBLIC_EDGE_LOCAL_CORS_ALLOW_ORIGINS: LOCAL } });
    const response = await app.handler(request(name, { origin: LOCAL, base: 'http://127.0.0.1:54321', headers: { 'x-real-ip': '' }, body: { turnstile_token: 'EXAMPLE_PASSWORD' } }));
    expect(response.status).toBe(200);
    expect(app.calls.filter(call => call.kind === 'fetch')).toHaveLength(1);
    expect(app.calls[0].url).toContain('/marketing_lead_request_create_v1');
  });

  test.each([
    ['default manual', {}, {}, 'under_review', false],
    ['explicit status', { status: 'pending' }, {}, 'pending', false],
    ['successful auto approval', { status: 'pending', auto_approve: true }, { ok: true, status: 'approved' }, 'pending', false],
    ['unsuccessful auto approval', { status: 'pending', auto_approve: true }, { ok: false }, 'pending', false],
  ])('%s returns canonical queue status in both projections', async (_label, createResult, approvalResult, status, applied) => {
    const app = loadHandler('tenant-signup-intake', { createResult, approvalResult });
    const response = await app.handler(request('tenant-signup-intake'));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status, queue_status: status, auto_approve_applied: applied });
  });
});

describe('tenant signup status receipts', () => {
  const name = 'tenant-signup-intake';
  const attempt = '0b0e7f5e-52ef-4f3a-9d0f-3f0f3f6c2a11';
  const statusRequest = (request_id, token, bearer, extra = {}) => new Request('https://edge.example.test/functions/v1/' + name, {
    method: 'POST',
    headers: { origin: HOSTED, 'content-type': 'application/json', 'x-real-ip': '203.0.113.4',
      ...(bearer ? { authorization: 'Bearer ' + bearer } : {}) },
    body: JSON.stringify({ action: 'status', request_id, token, ...extra }),
  });

  test('isolates verified accounts behind one Portal address and retains anonymous IP limits', async () => {
    const { handler, serviceClient } = loadHandler(name);
    const users = [webcrypto.randomUUID(), webcrypto.randomUUID()];
    serviceClient.auth.getUser = async bearer => ({ data: { user: {
      id: users[bearer === 'second' ? 1 : 0], email: 'applicant@example.test', email_confirmed_at: '2026-01-01T00:00:00Z',
    } } });
    const used = new Set();
    const original = serviceClient.rpc;
    serviceClient.rpc = async (rpc, input) => {
      if (rpc !== 'tenant_signup_status_v1') return original(rpc, input);
      expect(input.p_ip_hash).toMatch(/^[a-f0-9]{64}$/);
      if (used.has(input.p_ip_hash)) return { data: { ok: false, error: { code: 'rate_limited' } } };
      used.add(input.p_ip_hash);
      return { data: { ok: true, status: 'pending' } };
    };
    const read = async (bearer, ip) => {
      const req = statusRequest(ID, webcrypto.randomUUID() + '.' + webcrypto.randomUUID(), bearer);
      if (ip) req.headers.set('x-real-ip', ip);
      return (await handler(req)).status;
    };
    expect(await read('first')).toBe(200);
    expect(await read('first-renewed', '203.0.113.5')).toBe(429);
    expect(await read('second')).toBe(200);
    expect(await read()).toBe(200);
    expect(await read('fixture.anon.jwt')).toBe(429);
    expect(await read(undefined, '203.0.113.5')).toBe(200);
  });

  test.each([false, true])('binds only the public reference and filters the live status (duplicate=%s)', async deduped => {
    const { handler, serviceClient, errorLogs } = loadHandler(name, {
      createResult: { id: ID, deduped, status: deduped ? 'approved' : 'pending', attempt_id: attempt },
    });
    const original = serviceClient.rpc;
    const reference = deduped ? attempt : ID;
    const owner = webcrypto.randomUUID();
    const user = { id: owner, email: 'PERSON@example.test', email_confirmed_at: '2026-01-01T00:00:00Z' };
    serviceClient.auth.getUser = jest.fn(async bearer => {
      if (bearer === 'expired') return { error: { message: 'expired' }, data: { user: null } };
      if (bearer === 'unconfirmed') return { data: { user: { ...user, email_confirmed_at: null } } };
      if (bearer === 'unrelated') return { data: { user: { ...user, email: 'other@example.test' } } };
      return { data: { user } };
    });
    const receipt = webcrypto.randomUUID();
    let saved;
    let status = 'pending';
    serviceClient.rpc = jest.fn(async (rpc, input) => {
      if (rpc === 'tenant_signup_status_issue_v1') {
        saved = input;
        return { data: receipt };
      }
      if (rpc === 'tenant_signup_status_v1') {
        if (input.p_receipt_id !== receipt || input.p_digest !== saved.p_digest || input.p_request_id !== saved.p_request_id) {
          return { data: { ok: false, error: { code: 'invalid_receipt' } } };
        }
        return { data: { ok: true, status: input.p_request_id === ID && input.p_auth_user_id === owner &&
          input.p_owner_digest === saved.p_owner_digest ? status : 'pending', email: 'private@example.test' } };
      }
      return original(rpc, input);
    });
    const body = await (await handler(request(name, { body: { include_status_token: true } }))).json();
    expect(body).toMatchObject({ request_id: reference, status: 'pending', status_token: expect.any(String) });
    expect(saved).toEqual({ p_request_id: reference, p_owner_digest: expect.stringMatching(/^[a-f0-9]{64}$/), p_digest: expect.stringMatching(/^[a-f0-9]{64}$/), p_ip_hash: expect.any(String) });
    const token = body.status_token;
    expect(token.split('.')[0]).toBe(receipt);
    status = 'approved';
    for (const proof of [undefined, 'fixture.anon.jwt', 'expired', 'unconfirmed', 'unrelated']) {
      const response = await handler(statusRequest(reference, token, proof));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, request_id: reference, status: 'pending' });
      const args = serviceClient.rpc.mock.calls.at(-1)[1];
      if (proof === 'unrelated') expect(args.p_owner_digest).not.toBe(saved.p_owner_digest);
      else expect(args).toMatchObject({ p_auth_user_id: null, p_owner_digest: null });
    }
    const spoofed = await handler(statusRequest(reference, token, undefined, { email: user.email, auth_user_id: owner }));
    expect(spoofed.status).toBe(403);
    for (status of ['pending', 'approved', 'rejected', 'reversed']) {
      const response = await handler(statusRequest(reference, token, 'owner'));
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        ok: true, status: deduped ? 'pending' : status === 'reversed' ? 'rejected' : status, request_id: reference,
        correlation_id: expect.any(String), trace_id: expect.any(String),
      });
    }
    for (const [id, value] of [[reference, undefined], [reference, reference], [reference, receipt + '.' + webcrypto.randomUUID()],
      [deduped ? ID : attempt, token]]) {
      const response = await handler(statusRequest(id, value, 'owner'));
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ ok: false, error: { code: 'invalid_receipt' } });
    }
    expect(JSON.stringify([serviceClient.rpc.mock.calls, errorLogs])).not.toContain(token.split('.')[1]);
    expect(JSON.stringify([serviceClient.rpc.mock.calls, errorLogs])).not.toContain(user.email);
    expect(serviceClient.rpc.mock.calls.filter(([rpc]) => rpc === 'tenant_signup_request_create_v1')).toHaveLength(1);
  });

  test.each([
    [{ data: { ok: false, error: { code: 'rate_limited' } } }, 429, 'rate_limited'],
    [{ error: { message: 'private' } }, 503, 'status_unavailable'],
    [{ data: { ok: true, status: 'private' } }, 503, 'status_unavailable'],
  ])('keeps lookup failures safe (%j)', async (result, code, reason) => {
    const { handler, serviceClient, errorLogs } = loadHandler(name, { policy: { turnstile: { required: true } } });
    const original = serviceClient.rpc;
    serviceClient.rpc = (rpc, args) => rpc === 'tenant_signup_status_v1' ? result : original(rpc, args);
    const response = await handler(statusRequest(ID, webcrypto.randomUUID() + '.' + webcrypto.randomUUID()));
    expect(response.status).toBe(code);
    const body = await response.json();
    expect(body).toMatchObject({ ok: false, error: { code: reason } });
    expect(JSON.stringify([body, errorLogs])).not.toContain('private');
  });
});

describe('tenant signup matches', () => {
  const ATTEMPT = '0b0e7f5e-52ef-4f3a-9d0f-3f0f3f6c2a11';
  test.each(['pending', 'approved', 'rejected'])('a match with a request that is %s reads like a new one', async (status) => {
    const app = loadHandler('tenant-signup-intake', { createResult: { status, deduped: true, attempt_id: ATTEMPT } });
    const response = await app.handler(request('tenant-signup-intake'));
    const fresh = await loadHandler('tenant-signup-intake', { createResult: { status: 'pending', id: ATTEMPT } })
      .handler(request('tenant-signup-intake'));
    const responseBody = await response.json();
    const freshBody = await fresh.json();
    delete responseBody.correlation_id;
    delete responseBody.trace_id;
    delete freshBody.correlation_id;
    delete freshBody.trace_id;
    expect(responseBody).toEqual(freshBody);
  });
  test('a match still gets a reference while the database is on the prior release', async () => {
    const app = loadHandler('tenant-signup-intake', { createResult: { status: 'pending', deduped: true } });
    const body = await (await app.handler(request('tenant-signup-intake'))).json();
    expect(body.request_id).toMatch(/^[a-f0-9-]{36}$/);
    expect(body.request_id).not.toBe(ID);
  });
});

describe('metrics handler explicit enablement (native JWT gate not simulated)', () => {
  const token = (role, overrides = {}) => 'fixture.' + Buffer.from(JSON.stringify({
    role, aud: 'authenticated', sub: 'edge-function', exp: Math.floor(Date.now() / 1000) + 3600, ...overrides,
  })).toString('base64url') + '.fixture';
  test.each([undefined, '', '0', 'true', 'yes'])('flag %s is default off before business auth', async flag => {
    const app = loadHandler('metrics-echo-test', { env: { METRICS_ECHO_TEST_ENABLED: flag } });
    expect((await app.handler(request('metrics-echo-test', { method: 'GET' }))).status).toBe(404);
    expect(app.calls).toEqual([]);
  });
  test.each([['GET', 204], ['POST', 200]])('enabled authenticated %s retains behavior', async (method, status) => {
    const app = loadHandler('metrics-echo-test', { env: { METRICS_ECHO_TEST_ENABLED: '1' } });
    const response = await app.handler(request('metrics-echo-test', { method, headers: { authorization: 'Bearer ' + token('edge_api_caller_role') } }));
    expect(response.status).toBe(status);
    if (method === 'POST') expect(await response.json()).toMatchObject({ ok: true, received: { company: 'Example' } });
  });
  test.each([['', 401], ['authenticated', 403]])('enabled unauthorized role %s remains denied', async (role, status) => {
    const app = loadHandler('metrics-echo-test', { env: { METRICS_ECHO_TEST_ENABLED: '1' } });
    expect((await app.handler(request('metrics-echo-test', { method: 'GET', headers: role ? { authorization: 'Bearer ' + token(role) } : {} }))).status).toBe(status);
  });

  test.each([
    ['missing expiry', {}, { exp: undefined }, 401],
    ['expired', {}, { exp: 0 }, 401],
    ['non-numeric expiry', {}, { exp: 'invalid' }, 401],
    ['future activation', {}, { nbf: 9999999999 }, 401],
    ['non-numeric activation', {}, { nbf: 'invalid' }, 401],
    ['missing audience', {}, { aud: undefined }, 403],
    ['wrong audience', {}, { aud: 'other' }, 403],
    ['missing subject', {}, { sub: undefined }, 403],
    ['wrong subject', {}, { sub: 'other' }, 403],
    ['service wrong audience', { role: 'service_role' }, { aud: 'other' }, 403],
    ['service wrong subject', { role: 'service_role' }, { sub: 'other' }, 403],
  ])('rejects %s before metrics business response', async (_name, options, claims, status) => {
    const app = loadHandler('metrics-echo-test', { env: { METRICS_ECHO_TEST_ENABLED: '1' } });
    const response = await app.handler(request('metrics-echo-test', {
      method: 'POST', headers: { authorization: 'Bearer ' + token(options.role || 'edge_api_caller_role', claims) },
    }));
    expect(response.status).toBe(status);
    expect(await response.json()).not.toHaveProperty('received');
    expect(app.calls).toEqual([]);
  });
  test.each([
    ['edge_api_caller_role', { aud: ['other', 'authenticated'], nbf: 0 }],
    ['service_role', { aud: undefined, sub: undefined }],
    ['service_role', { aud: 'authenticated', sub: 'edge-function' }],
  ])('preserves valid current shared-policy claims for %s (case %#)', async (role, claims) => {
    const app = loadHandler('metrics-echo-test', { env: { METRICS_ECHO_TEST_ENABLED: '1' } });
    const response = await app.handler(request('metrics-echo-test', {
      method: 'GET', headers: { authorization: 'Bearer ' + token(role, claims) },
    }));
    expect(response.status).toBe(204);
  });

});

describe('hosted invite redirect enforcement through current callers', () => {
  test.each([
    ['https://console.example.test/invite#fragment', 'https://console.example.test/invite'],
    ['http://console.example.test/invite', ''],
    ['https://localhost/invite', ''],
    ['https://internal.local/invite', ''],
    ['javascript:alert(1)', ''],
  ])('normalizes or rejects %s', (input, expected) => {
    const app = loadHandler('tenant-signup-intake');
    const helper = app.load(path.join(root, '_shared/tenant_signup.ts'));
    expect(helper.normalizeHostedRedirectUrl(input)).toBe(expected);
  });

  test.each(['tenant', 'marketplace'])('%s approval rejects HTTP before auth provisioning', async kind => {
    const app = loadHandler('tenant-signup-intake', { policy: { onboarding: { invite_redirect_to: 'http://console.example.test/invite' } } });
    const helper = app.load(path.join(root, '_shared/' + (kind === 'tenant' ? 'tenant_signup.ts' : 'marketplace_signup.ts')));
    const serviceClient = app.serviceClient;
    const approve = kind === 'tenant' ? helper.approveTenantSignupRequest : helper.approveMarketplaceParticipantRequest;
    expect(await approve({ serviceClient, requestId: ID, reviewerUserId: null })).toMatchObject({
      ok: false, error: { code: 'invite_redirect_required' },
    });
    expect(app.calls.some(call => call.kind === 'invite')).toBe(false);
    expect(app.calls.some(call => call.name?.endsWith('review_apply_v1'))).toBe(false);
  });

  test('review override rejects HTTP before reviewer or service client access', async () => {
    const app = loadHandler('tenant-signup-review');
    const response = await app.handler(request('tenant-signup-review', {
      headers: { authorization: 'Bearer fixture-review-token' },
      body: { request_id: ID, decision: 'approved', invite_redirect_to: 'http://console.example.test/invite' },
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'invalid_invite_redirect_to' } });
    expect(app.clients).toEqual([]);
    expect(app.calls).toEqual([]);
  });
});
